mod branch_sync;
mod clone;
mod dag;
mod git_cmd;
mod refs;
mod stash;
mod stats;
mod working_tree;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_git_ops;

use std::path::{Path, PathBuf};

use git2::{Repository, StatusOptions};

use crate::contracts::{
    AppError, CloneRequest, CommitDetail, CommitNode, GitSyncResult, GraphSnapshot, RangeDetail,
    RepoSummary, WorkingTreeStatus,
};
use crate::features::repo_graph::dag::{assign_lanes, build_commit_node, walk_dag_commits};
use crate::features::repo_graph::refs::{bind_ref_lanes, collect_refs, collect_refs_for_oid};
use crate::features::repo_graph::stats::{
    compute_tree_diff_summary, resolve_commit, resolve_range, CommitDeltaStats,
};

/// Walking Skeleton: open a local Git repository via libgit2 and return its summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(repo_path = %repo_path))]
pub fn open_repository(repo_path: String) -> Result<RepoSummary, AppError> {
    let (repo, root) = discover_repository(&repo_path)?;
    build_repo_summary(&repo, &root)
}

/// Phase 1 (Worker A): return branch/tag refs and DAG commits with lane assignments.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        limit = limit,
        refs_count = tracing::field::Empty,
        commits_count = tracing::field::Empty,
        has_more = tracing::field::Empty
    )
)]
pub fn get_graph_snapshot(repo_path: String, limit: u32) -> Result<GraphSnapshot, AppError> {
    let (mut repo, root) = discover_repository(&repo_path)?;
    let summary = build_repo_summary(&repo, &root)?;

    let mut collected_refs = collect_refs(&mut repo, &root)?;
    let (mut commits, has_more) = walk_dag_commits(&repo, &collected_refs.walk_roots, limit)?;
    let oid_to_lane = assign_lanes(&mut commits);
    let mut refs_by_oid = bind_ref_lanes(&repo, &mut collected_refs.items, &oid_to_lane);

    for commit in &mut commits {
        if let Some(attached) = refs_by_oid.remove(&commit.oid) {
            commit.refs = attached;
        }
    }

    let span = tracing::Span::current();
    span.record("refs_count", collected_refs.items.len());
    span.record("commits_count", commits.len());
    span.record("has_more", has_more);

    Ok(GraphSnapshot {
        repo: summary,
        refs: collected_refs.items,
        commits,
        has_more,
    })
}

/// Phase 1 (Worker A): return commit metadata and changed modules/files summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        oid = %oid,
        modules_count = tracing::field::Empty,
        files_count = tracing::field::Empty
    )
)]
pub fn get_commit_detail(repo_path: String, oid: String) -> Result<CommitDetail, AppError> {
    let (repo, _root) = discover_repository(&repo_path)?;
    let commit = resolve_commit(&repo, &oid)?;

    let commit_tree = commit
        .tree()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    let parent_tree = if commit.parent_count() > 0 {
        Some(
            commit
                .parent(0)
                .and_then(|parent| parent.tree())
                .map_err(|err| AppError::GitError(err.to_string()))?,
        )
    } else {
        None
    };

    let diff_summary = compute_tree_diff_summary(&repo, parent_tree.as_ref(), Some(&commit_tree))?;
    let attached_refs = collect_refs_for_oid(&repo, commit.id())?;
    let node = build_commit_node(
        &commit,
        CommitDeltaStats {
            additions: diff_summary.additions,
            deletions: diff_summary.deletions,
            changed_files_count: diff_summary.changed_files_count,
        },
        attached_refs,
        0,
    );

    let span = tracing::Span::current();
    span.record("modules_count", diff_summary.modules.len());
    span.record("files_count", node.changed_files_count);

    Ok(CommitDetail {
        commit: node,
        modules: diff_summary.modules,
    })
}

/// Phase 1 (Worker A): return 2-point range comparison (`base..head`) modules/files summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        base_oid = %base_oid,
        head_oid = %head_oid,
        modules_count = tracing::field::Empty,
        files_count = tracing::field::Empty
    )
)]
pub fn get_range_detail(
    repo_path: String,
    base_oid: String,
    head_oid: String,
) -> Result<RangeDetail, AppError> {
    let (repo, _root) = discover_repository(&repo_path)?;
    let (base_commit, head_commit) = resolve_range(&repo, &base_oid, &head_oid)?;

    let base_tree = base_commit
        .tree()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    let head_tree = head_commit
        .tree()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let diff_summary = compute_tree_diff_summary(&repo, Some(&base_tree), Some(&head_tree))?;

    let span = tracing::Span::current();
    span.record("modules_count", diff_summary.modules.len());
    span.record("files_count", diff_summary.changed_files_count);

    Ok(RangeDetail {
        base_oid: base_commit.id().to_string(),
        head_oid: head_commit.id().to_string(),
        modules: diff_summary.modules,
        additions: diff_summary.additions,
        deletions: diff_summary.deletions,
        changed_files_count: diff_summary.changed_files_count,
    })
}

#[tracing::instrument(skip_all)]
pub(crate) fn discover_repository(repo_path: &str) -> Result<(Repository, PathBuf), AppError> {
    if repo_path.trim().is_empty() {
        return Err(AppError::RepoNotFound("repository path is empty".into()));
    }
    let repo = Repository::discover(repo_path)
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    let root = repo.workdir().unwrap_or_else(|| repo.path());
    let canonical = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    Ok((repo, canonical))
}

#[tracing::instrument(skip_all)]
pub(crate) fn build_repo_summary(
    repo: &Repository,
    canonical_root: &Path,
) -> Result<RepoSummary, AppError> {
    let name = extract_repo_name(canonical_root);
    let head_branch = resolve_head_branch(repo);
    let is_dirty = check_is_dirty(repo)?;

    Ok(RepoSummary {
        path: canonical_root.to_string_lossy().into_owned(),
        name,
        head_branch,
        is_dirty,
    })
}

fn extract_repo_name(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

pub(crate) fn resolve_head_branch(repo: &Repository) -> Option<String> {
    match repo.head() {
        Ok(head) => {
            if head.is_branch() {
                head.shorthand().ok().map(ToOwned::to_owned)
            } else {
                head.target()
                    .map(|oid| format!("HEAD@{}", &oid.to_string()[..7]))
            }
        }
        Err(_) => None,
    }
}

fn check_is_dirty(repo: &Repository) -> Result<bool, AppError> {
    if repo.is_bare() {
        return Ok(false);
    }
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(false)
        .exclude_submodules(true);
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;
    Ok(!statuses.is_empty())
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(action = "clone_repository", success = tracing::field::Empty)
)]
pub fn clone_repository(request: CloneRequest) -> Result<RepoSummary, AppError> {
    let res = clone::clone_repository_impl(request);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "get_working_tree_status",
        files_count = tracing::field::Empty,
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn get_working_tree_status(repo_path: String) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::get_working_tree_status_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("files_count", status.files.len());
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "stage_file",
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn stage_file(repo_path: String, path: String) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::stage_file_impl(&repo_path, &path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "unstage_file",
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn unstage_file(repo_path: String, path: String) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::unstage_file_impl(&repo_path, &path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "stage_all",
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn stage_all(repo_path: String) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::stage_all_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "unstage_all",
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn unstage_all(repo_path: String) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::unstage_all_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "discard_file_changes",
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn discard_file_changes(
    repo_path: String,
    path: String,
) -> Result<WorkingTreeStatus, AppError> {
    let res = working_tree::discard_file_changes_impl(&repo_path, &path);
    let span = tracing::Span::current();
    if let Ok(ref status) = res {
        span.record("staged_count", status.staged_count);
        span.record("unstaged_count", status.unstaged_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "create_commit",
        amend = amend,
        changed_files_count = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn create_commit(
    repo_path: String,
    message: String,
    amend: bool,
) -> Result<CommitNode, AppError> {
    let res = working_tree::create_commit_impl(&repo_path, &message, amend);
    let span = tracing::Span::current();
    if let Ok(ref node) = res {
        span.record("changed_files_count", node.changed_files_count);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(action = "checkout_ref", success = tracing::field::Empty)
)]
pub fn checkout_ref(repo_path: String, ref_name: String) -> Result<RepoSummary, AppError> {
    let res = branch_sync::checkout_ref_impl(&repo_path, &ref_name);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "create_branch",
        checkout = checkout,
        success = tracing::field::Empty
    )
)]
pub fn create_branch(
    repo_path: String,
    branch_name: String,
    start_point: Option<String>,
    checkout: bool,
) -> Result<RepoSummary, AppError> {
    let res =
        branch_sync::create_branch_impl(&repo_path, &branch_name, start_point.as_deref(), checkout);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "delete_branch",
        force = force,
        success = tracing::field::Empty
    )
)]
pub fn delete_branch(
    repo_path: String,
    branch_name: String,
    force: bool,
) -> Result<RepoSummary, AppError> {
    let res = branch_sync::delete_branch_impl(&repo_path, &branch_name, force);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "create_tag",
        annotated = message.as_deref().is_some_and(|s| !s.trim().is_empty()),
        success = tracing::field::Empty
    )
)]
pub fn create_tag(
    repo_path: String,
    tag_name: String,
    target_oid: Option<String>,
    message: Option<String>,
) -> Result<RepoSummary, AppError> {
    let res = branch_sync::create_tag_impl(
        &repo_path,
        &tag_name,
        target_oid.as_deref(),
        message.as_deref(),
    );
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "git_fetch",
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn git_fetch(repo_path: String) -> Result<GitSyncResult, AppError> {
    let res = branch_sync::git_fetch_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref sync) = res {
        span.record("ahead", sync.ahead);
        span.record("behind", sync.behind);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "git_pull",
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn git_pull(repo_path: String) -> Result<GitSyncResult, AppError> {
    let res = branch_sync::git_pull_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref sync) = res {
        span.record("ahead", sync.ahead);
        span.record("behind", sync.behind);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "git_push",
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub fn git_push(repo_path: String) -> Result<GitSyncResult, AppError> {
    let res = branch_sync::git_push_impl(&repo_path);
    let span = tracing::Span::current();
    if let Ok(ref sync) = res {
        span.record("ahead", sync.ahead);
        span.record("behind", sync.behind);
    }
    span.record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "stash_save",
        include_untracked = include_untracked,
        success = tracing::field::Empty
    )
)]
pub fn stash_save(
    repo_path: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<WorkingTreeStatus, AppError> {
    let res = stash::stash_save_impl(&repo_path, message.as_deref(), include_untracked);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "stash_apply",
        stash_index = stash_index,
        pop = pop,
        success = tracing::field::Empty
    )
)]
pub fn stash_apply(
    repo_path: String,
    stash_index: u32,
    pop: bool,
) -> Result<WorkingTreeStatus, AppError> {
    let res = stash::stash_apply_impl(&repo_path, stash_index, pop);
    tracing::Span::current().record("success", res.is_ok());
    res
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        action = "stash_drop",
        stash_index = stash_index,
        success = tracing::field::Empty
    )
)]
pub fn stash_drop(repo_path: String, stash_index: u32) -> Result<RepoSummary, AppError> {
    let res = stash::stash_drop_impl(&repo_path, stash_index);
    tracing::Span::current().record("success", res.is_ok());
    res
}
