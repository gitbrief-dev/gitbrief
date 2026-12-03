use std::collections::HashSet;
use std::path::{Path, PathBuf};

use git2::{Oid, Repository};

use crate::contracts::{
    AppError, CleanupWorktreesRequest, CleanupWorktreesResult, WorktreeStatusEntry,
};
use crate::features::repo_graph::discover_repository;
use crate::features::repo_graph::git_cmd::{run_git, DEFAULT_GIT_LOCAL_TIMEOUT};

#[derive(Debug, Clone)]
pub(crate) struct ParsedWorktree {
    pub path: PathBuf,
    pub head_oid: Option<Oid>,
    pub head_oid_raw: String,
    pub branch: Option<String>,
    pub is_bare: bool,
    pub is_prunable: bool,
}

#[tracing::instrument(skip_all, fields(worktrees_count = tracing::field::Empty))]
pub(crate) fn parse_git_worktree_porcelain(
    repo_root: &Path,
) -> Result<Vec<ParsedWorktree>, AppError> {
    let output = run_git(
        Some(repo_root),
        &["worktree", "list", "--porcelain"],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "worktree-list",
    )?;
    let parsed = parse_porcelain_text(&output.stdout);
    tracing::Span::current().record("worktrees_count", parsed.len());
    Ok(parsed)
}

pub(crate) fn parse_porcelain_text(text: &str) -> Vec<ParsedWorktree> {
    let mut result = Vec::new();
    let mut current_path: Option<PathBuf> = None;
    let mut current_oid_raw = String::new();
    let mut current_oid: Option<Oid> = None;
    let mut current_branch: Option<String> = None;
    let mut is_bare = false;
    let mut is_prunable = false;

    for line in text.lines().chain(std::iter::once("")) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if let Some(path) = current_path.take() {
                result.push(ParsedWorktree {
                    path,
                    head_oid: current_oid.take(),
                    head_oid_raw: std::mem::take(&mut current_oid_raw),
                    branch: current_branch.take(),
                    is_bare,
                    is_prunable,
                });
            }
            current_oid = None;
            current_oid_raw.clear();
            current_branch = None;
            is_bare = false;
            is_prunable = false;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("worktree ") {
            current_path = Some(PathBuf::from(rest));
        } else if let Some(rest) = trimmed.strip_prefix("HEAD ") {
            current_oid_raw = rest.to_string();
            current_oid = Oid::from_str(rest).ok().filter(|oid| !oid.is_zero());
        } else if let Some(rest) = trimmed.strip_prefix("branch ") {
            let short = rest.strip_prefix("refs/heads/").unwrap_or(rest);
            current_branch = Some(short.to_string());
        } else if trimmed == "bare" {
            is_bare = true;
        } else if trimmed == "prunable" || trimmed.starts_with("prunable ") {
            is_prunable = true;
        }
    }

    result
}

#[tracing::instrument(skip_all, fields(worktrees_count = tracing::field::Empty))]
pub(crate) fn list_worktrees_impl(repo_path: &str) -> Result<Vec<WorktreeStatusEntry>, AppError> {
    let (repo, current_root) = discover_repository(repo_path)?;
    let parsed_entries = parse_git_worktree_porcelain(&current_root)?;

    let head_commit_oid = repo
        .head()
        .ok()
        .and_then(|head| head.peel_to_commit().ok())
        .map(|commit| commit.id());

    let mut entries = Vec::with_capacity(parsed_entries.len());
    for (idx, parsed) in parsed_entries.into_iter().enumerate() {
        let is_main = idx == 0;
        let normalized_path = normalize_worktree_path(&parsed.path);
        let path_str = normalized_path.to_string_lossy().into_owned();
        let name = dir_basename(&normalized_path, &path_str);
        let is_current = normalized_path == current_root;
        let is_prunable = parsed.is_prunable || !normalized_path.exists();

        let is_dirty = if parsed.is_bare || is_prunable {
            false
        } else {
            check_worktree_dirty(&normalized_path)
        };

        let is_merged = if parsed.is_bare {
            false
        } else {
            match (head_commit_oid, parsed.head_oid) {
                (Some(head_oid), Some(wt_oid)) => {
                    wt_oid == head_oid
                        || repo.graph_descendant_of(head_oid, wt_oid).unwrap_or(false)
                }
                _ => false,
            }
        };

        let can_delete = !is_main && !is_current && !parsed.is_bare;

        entries.push(WorktreeStatusEntry {
            path: path_str,
            name,
            branch: parsed.branch,
            head_oid: parsed.head_oid_raw,
            is_main,
            is_current,
            is_dirty,
            is_prunable,
            is_merged,
            can_delete,
        });
    }

    tracing::Span::current().record("worktrees_count", entries.len());
    Ok(entries)
}

#[tracing::instrument(
    skip_all,
    fields(
        force = force,
        delete_branch = delete_branch,
        removed_count = tracing::field::Empty,
        pruned_count = tracing::field::Empty
    )
)]
pub(crate) fn remove_worktree_impl(
    repo_path: &str,
    worktree_path: &str,
    force: bool,
    delete_branch: bool,
) -> Result<CleanupWorktreesResult, AppError> {
    let trimmed = worktree_path.trim();
    if trimmed.is_empty() {
        return Err(AppError::GitError(
            "削除対象のワークツリーパスが空です".into(),
        ));
    }

    let (repo, current_root) = discover_repository(repo_path)?;
    let entries = list_worktrees_impl(repo_path)?;
    let entry = find_matching_worktree(&entries, trimmed).ok_or_else(|| {
        AppError::GitError(format!("指定されたワークツリーが見つかりません: {trimmed}"))
    })?;

    if entry.is_main {
        return Err(AppError::GitError(
            "メインワークツリーは削除できません".into(),
        ));
    }
    if entry.is_current {
        return Err(AppError::GitError(
            "現在開いているワークツリーは削除できません".into(),
        ));
    }
    if !entry.can_delete {
        return Err(AppError::GitError(
            "このワークツリーは削除対象外です".into(),
        ));
    }
    if entry.is_dirty && !force {
        return Err(AppError::GitError(
            "未コミットの変更が残っているため削除できません（強制削除を指定してください）".into(),
        ));
    }

    let mut removed_paths = Vec::new();
    let mut pruned_count = 0u32;
    let mut deleted_branches = Vec::new();
    let mut skipped = Vec::new();

    if entry.is_prunable {
        let before_prunable = entries.iter().filter(|e| e.is_prunable).count();
        pruned_count = run_worktree_prune_and_count(&current_root, repo_path, before_prunable)?;
    } else {
        remove_single_worktree_dir(&current_root, &entry.path, force)?;
        removed_paths.push(entry.path.clone());
    }

    if delete_branch {
        if let Some(branch_name) = entry.branch.as_deref() {
            match try_delete_worktree_branch(&current_root, &repo, branch_name, force) {
                Ok(()) => deleted_branches.push(branch_name.to_string()),
                Err(_) => skipped.push(format!("branch:{branch_name}")),
            }
        }
    }

    let summary = build_cleanup_summary(&removed_paths, pruned_count, &deleted_branches, &skipped);
    let span = tracing::Span::current();
    span.record("removed_count", removed_paths.len());
    span.record("pruned_count", pruned_count);

    Ok(CleanupWorktreesResult {
        removed_paths,
        pruned_count,
        deleted_branches,
        skipped,
        summary,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        targets_count = request.worktree_paths.len(),
        prune_only = request.prune_only,
        force = request.force,
        delete_branches = request.delete_branches,
        removed_count = tracing::field::Empty,
        pruned_count = tracing::field::Empty,
        skipped_count = tracing::field::Empty
    )
)]
pub(crate) fn cleanup_worktrees_impl(
    request: CleanupWorktreesRequest,
) -> Result<CleanupWorktreesResult, AppError> {
    let (repo, current_root) = discover_repository(&request.repo_path)?;
    let entries = list_worktrees_impl(&request.repo_path)?;
    let prunable_before = entries.iter().filter(|e| e.is_prunable).count();

    if request.prune_only {
        let pruned_count =
            run_worktree_prune_and_count(&current_root, &request.repo_path, prunable_before)?;
        let summary = build_cleanup_summary(&[], pruned_count, &[], &[]);
        let span = tracing::Span::current();
        span.record("removed_count", 0usize);
        span.record("pruned_count", pruned_count);
        span.record("skipped_count", 0usize);
        return Ok(CleanupWorktreesResult {
            removed_paths: Vec::new(),
            pruned_count,
            deleted_branches: Vec::new(),
            skipped: Vec::new(),
            summary,
        });
    }

    let mut removed_paths = Vec::new();
    let mut deleted_branches = Vec::new();
    let mut skipped = Vec::new();
    let mut seen_targets = HashSet::new();
    let mut branches_to_delete = Vec::new();

    for raw_target in &request.worktree_paths {
        let trimmed = raw_target.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(entry) = find_matching_worktree(&entries, trimmed) else {
            if seen_targets.insert(trimmed.to_string()) {
                skipped.push(trimmed.to_string());
            }
            continue;
        };

        if !seen_targets.insert(entry.path.clone()) {
            continue;
        }

        if entry.is_main || entry.is_current || !entry.can_delete {
            skipped.push(entry.path.clone());
            continue;
        }

        if entry.is_prunable {
            if request.delete_branches {
                if let Some(branch_name) = entry.branch.as_deref() {
                    branches_to_delete.push(branch_name.to_string());
                }
            }
            continue;
        }

        if entry.is_dirty && !request.force {
            skipped.push(entry.path.clone());
            continue;
        }

        if remove_single_worktree_dir(&current_root, &entry.path, request.force).is_err() {
            skipped.push(entry.path.clone());
            continue;
        }
        removed_paths.push(entry.path.clone());

        if request.delete_branches {
            if let Some(branch_name) = entry.branch.as_deref() {
                branches_to_delete.push(branch_name.to_string());
            }
        }
    }

    let pruned_count =
        run_worktree_prune_and_count(&current_root, &request.repo_path, prunable_before)?;

    // Load protection guard ONCE after all worktree removals/prune to avoid N+1 `gh api` calls.
    if !branches_to_delete.is_empty() {
        match crate::features::repo_graph::cleanup::BranchProtectionGuard::load(
            &repo,
            &current_root,
        ) {
            Ok(guard) => {
                let mut seen_branches = HashSet::new();
                for branch_name in branches_to_delete {
                    if !seen_branches.insert(branch_name.clone()) {
                        continue;
                    }
                    match try_delete_worktree_branch_with_guard(
                        &current_root,
                        &guard,
                        &branch_name,
                        request.force,
                    ) {
                        Ok(()) => deleted_branches.push(branch_name),
                        Err(_) => skipped.push(format!("branch:{branch_name}")),
                    }
                }
            }
            Err(_) => {
                for branch_name in branches_to_delete {
                    skipped.push(format!("branch:{branch_name}"));
                }
            }
        }
    }
    let summary = build_cleanup_summary(&removed_paths, pruned_count, &deleted_branches, &skipped);

    let span = tracing::Span::current();
    span.record("removed_count", removed_paths.len());
    span.record("pruned_count", pruned_count);
    span.record("skipped_count", skipped.len());

    Ok(CleanupWorktreesResult {
        removed_paths,
        pruned_count,
        deleted_branches,
        skipped,
        summary,
    })
}

fn check_worktree_dirty(wt_path: &Path) -> bool {
    match run_git(
        Some(wt_path),
        &["status", "--porcelain"],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "worktree-status",
    ) {
        Ok(out) => !out.stdout.trim().is_empty(),
        Err(_) => true,
    }
}

fn remove_single_worktree_dir(
    repo_root: &Path,
    wt_path: &str,
    force: bool,
) -> Result<(), AppError> {
    let args: &[&str] = if force {
        &["worktree", "remove", "--force", "--", wt_path]
    } else {
        &["worktree", "remove", "--", wt_path]
    };
    run_git(
        Some(repo_root),
        args,
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "worktree-remove",
    )?;
    Ok(())
}

fn run_worktree_prune_and_count(
    repo_root: &Path,
    repo_path: &str,
    prunable_before: usize,
) -> Result<u32, AppError> {
    if prunable_before == 0 {
        return Ok(0);
    }
    run_git(
        Some(repo_root),
        &["worktree", "prune"],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "worktree-prune",
    )?;
    let remaining_prunable = list_worktrees_impl(repo_path)
        .map(|entries| entries.iter().filter(|e| e.is_prunable).count())
        .unwrap_or(0);
    let pruned = prunable_before.saturating_sub(remaining_prunable);
    Ok(u32::try_from(pruned).unwrap_or(u32::MAX))
}

fn try_delete_worktree_branch(
    repo_root: &Path,
    repo: &Repository,
    branch_name: &str,
    force: bool,
) -> Result<(), AppError> {
    let guard = crate::features::repo_graph::cleanup::BranchProtectionGuard::load(repo, repo_root)?;
    try_delete_worktree_branch_with_guard(repo_root, &guard, branch_name, force)
}

fn try_delete_worktree_branch_with_guard(
    repo_root: &Path,
    guard: &crate::features::repo_graph::cleanup::BranchProtectionGuard,
    branch_name: &str,
    force: bool,
) -> Result<(), AppError> {
    let validated = guard.ensure_deletable(branch_name)?;

    let flag = if force { "-D" } else { "-d" };
    run_git(
        Some(repo_root),
        &["branch", flag, "--", &validated],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "worktree-delete-branch",
    )?;
    Ok(())
}

fn find_matching_worktree<'a>(
    entries: &'a [WorktreeStatusEntry],
    raw_target: &str,
) -> Option<&'a WorktreeStatusEntry> {
    let norm_target = normalize_worktree_path(Path::new(raw_target));
    let norm_target_str = norm_target.to_string_lossy();
    entries
        .iter()
        .find(|entry| entry.path == raw_target || entry.path == norm_target_str.as_ref())
}

pub(crate) fn normalize_worktree_path(path: &Path) -> PathBuf {
    if let Ok(canon) = path.canonicalize() {
        return canon;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Ok(canon_parent) = parent.canonicalize() {
            return canon_parent.join(name);
        }
    }
    path.to_path_buf()
}

pub(crate) fn dir_basename(path: &Path, fallback: &str) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn build_cleanup_summary(
    removed_paths: &[String],
    pruned_count: u32,
    deleted_branches: &[String],
    skipped: &[String],
) -> String {
    format!(
        "ワークツリー削除 {} 件・Prune {} 件・ブランチ削除 {} 件・スキップ {} 件",
        removed_paths.len(),
        pruned_count,
        deleted_branches.len(),
        skipped.len()
    )
}
