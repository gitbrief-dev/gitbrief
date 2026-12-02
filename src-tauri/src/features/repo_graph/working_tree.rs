use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use git2::build::CheckoutBuilder;
use git2::{
    Branch, Delta, DiffDelta, ErrorCode, IndexAddOption, Repository, Status, StatusEntry,
    StatusOptions,
};

use crate::contracts::{
    AppError, CommitNode, FileChangeStatus, WorkingTreeFile, WorkingTreeStatus,
};
use crate::features::repo_graph::dag::build_commit_node;
use crate::features::repo_graph::refs::collect_refs_for_oid;
use crate::features::repo_graph::stats::{compute_tree_diff_summary, CommitDeltaStats};
use crate::features::repo_graph::{discover_repository, resolve_head_branch};

#[tracing::instrument(
    skip_all,
    fields(
        files_count = tracing::field::Empty,
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty
    )
)]
pub(crate) fn get_working_tree_status_impl(repo_path: &str) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    build_working_tree_status(&repo, &root)
}

#[tracing::instrument(
    skip_all,
    fields(
        files_count = tracing::field::Empty,
        staged_count = tracing::field::Empty,
        unstaged_count = tracing::field::Empty,
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty
    )
)]
pub(crate) fn build_working_tree_status(
    repo: &Repository,
    canonical_root: &Path,
) -> Result<WorkingTreeStatus, AppError> {
    if repo.is_bare() {
        return Err(AppError::GitError(
            "cannot inspect working tree status on a bare repository".into(),
        ));
    }

    let mut opts = default_status_options();
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut files = Vec::with_capacity(statuses.len());
    for entry in statuses.iter() {
        if let Some(item) = map_status_entry(repo, canonical_root, &entry) {
            files.push(item);
        }
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));

    let staged_count = u32::try_from(files.iter().filter(|f| f.staged).count()).unwrap_or(u32::MAX);
    let unstaged_count =
        u32::try_from(files.iter().filter(|f| f.unstaged).count()).unwrap_or(u32::MAX);

    let head_branch = resolve_head_branch(repo);
    let (ahead, behind) = compute_ahead_behind(repo);
    let (remote_name, remote_url) = resolve_remote_info(repo);

    let span = tracing::Span::current();
    span.record("files_count", files.len());
    span.record("staged_count", staged_count);
    span.record("unstaged_count", unstaged_count);
    span.record("ahead", ahead);
    span.record("behind", behind);

    Ok(WorkingTreeStatus {
        repo_path: canonical_root.to_string_lossy().into_owned(),
        head_branch,
        ahead,
        behind,
        remote_name,
        remote_url,
        files,
        staged_count,
        unstaged_count,
    })
}

fn default_status_options() -> StatusOptions {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .renames_from_rewrites(true)
        .exclude_submodules(true);
    opts
}

fn map_status_entry(
    repo: &Repository,
    canonical_root: &Path,
    entry: &StatusEntry<'_>,
) -> Option<WorkingTreeFile> {
    let st = entry.status();
    let staged = st.intersects(
        Status::INDEX_NEW
            | Status::INDEX_MODIFIED
            | Status::INDEX_DELETED
            | Status::INDEX_RENAMED
            | Status::INDEX_TYPECHANGE,
    );
    let untracked = st.contains(Status::WT_NEW);
    let unstaged = st.intersects(
        Status::WT_NEW
            | Status::WT_MODIFIED
            | Status::WT_DELETED
            | Status::WT_TYPECHANGE
            | Status::WT_RENAMED
            | Status::CONFLICTED,
    );

    if !staged && !unstaged {
        return None;
    }

    let head_to_index = entry.head_to_index();
    let index_to_workdir = entry.index_to_workdir();

    let path = extract_entry_path(entry, st, head_to_index.as_ref(), index_to_workdir.as_ref())?;
    let (status, old_path) =
        determine_file_status(st, &path, head_to_index.as_ref(), index_to_workdir.as_ref());
    let is_binary = detect_entry_binary(
        repo,
        canonical_root,
        &path,
        head_to_index.as_ref(),
        index_to_workdir.as_ref(),
    );

    Some(WorkingTreeFile {
        path,
        old_path,
        status,
        staged,
        unstaged,
        untracked,
        is_binary,
    })
}

fn extract_entry_path(
    entry: &StatusEntry<'_>,
    st: Status,
    head_to_index: Option<&DiffDelta<'_>>,
    index_to_workdir: Option<&DiffDelta<'_>>,
) -> Option<String> {
    if let Some(delta) = index_to_workdir {
        let p = if st.contains(Status::WT_DELETED) {
            delta.old_file().path().or_else(|| delta.new_file().path())
        } else {
            delta.new_file().path().or_else(|| delta.old_file().path())
        };
        if let Some(path) = p {
            return Some(path_to_slash_string(path));
        }
    }

    if let Some(delta) = head_to_index {
        let p = if st.contains(Status::INDEX_DELETED) {
            delta.old_file().path().or_else(|| delta.new_file().path())
        } else {
            delta.new_file().path().or_else(|| delta.old_file().path())
        };
        if let Some(path) = p {
            return Some(path_to_slash_string(path));
        }
    }

    entry.path().ok().map(|s| s.replace('\\', "/"))
}

fn determine_file_status(
    st: Status,
    path: &str,
    head_to_index: Option<&DiffDelta<'_>>,
    index_to_workdir: Option<&DiffDelta<'_>>,
) -> (FileChangeStatus, Option<String>) {
    if st.contains(Status::WT_RENAMED) {
        let old = index_to_workdir
            .and_then(|d| d.old_file().path())
            .map(path_to_slash_string)
            .filter(|old| old != path);
        if old.is_some() {
            return (FileChangeStatus::Renamed, old);
        }
    }

    if st.contains(Status::INDEX_RENAMED) {
        let old = head_to_index
            .and_then(|d| d.old_file().path())
            .map(path_to_slash_string)
            .filter(|old| old != path);
        if old.is_some() {
            return (FileChangeStatus::Renamed, old);
        }
    }

    if st.contains(Status::WT_NEW) || st.contains(Status::INDEX_NEW) {
        return (FileChangeStatus::Added, None);
    }

    if st.contains(Status::INDEX_DELETED) || st.contains(Status::WT_DELETED) {
        return (FileChangeStatus::Deleted, None);
    }

    if let Some(delta) = index_to_workdir.or(head_to_index) {
        return match delta.status() {
            Delta::Added | Delta::Untracked => (FileChangeStatus::Added, None),
            Delta::Deleted => (FileChangeStatus::Deleted, None),
            Delta::Renamed => {
                let old = delta
                    .old_file()
                    .path()
                    .map(path_to_slash_string)
                    .filter(|old| old != path);
                (FileChangeStatus::Renamed, old)
            }
            _ => (FileChangeStatus::Modified, None),
        };
    }

    (FileChangeStatus::Modified, None)
}

fn detect_entry_binary(
    repo: &Repository,
    canonical_root: &Path,
    rel_path: &str,
    head_to_index: Option<&DiffDelta<'_>>,
    index_to_workdir: Option<&DiffDelta<'_>>,
) -> bool {
    if head_to_index.is_some_and(|d| d.flags().is_binary())
        || index_to_workdir.is_some_and(|d| d.flags().is_binary())
    {
        return true;
    }

    let disk_path = canonical_root.join(rel_path);
    if let Ok(meta) = fs::symlink_metadata(&disk_path) {
        if meta.is_file() {
            if let Ok(file) = File::open(&disk_path) {
                let mut buf = [0u8; 8000];
                let mut reader = file.take(8000);
                if let Ok(n) = reader.read(&mut buf) {
                    return buf[..n].contains(&0);
                }
            }
        }
    }

    for delta in [index_to_workdir, head_to_index].into_iter().flatten() {
        for oid in [delta.new_file().id(), delta.old_file().id()] {
            if !oid.is_zero() {
                if let Ok(blob) = repo.find_blob(oid) {
                    if blob.is_binary() {
                        return true;
                    }
                }
            }
        }
    }

    false
}

fn path_to_slash_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[tracing::instrument(skip_all, fields(action = "stage_file", success = tracing::field::Empty))]
pub(crate) fn stage_file_impl(repo_path: &str, path: &str) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let rel_path = normalize_repo_rel_path(path)?;
    let full_path = ensure_within_repo(&root, &rel_path)?;

    let mut opts = default_status_options();
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut rename_old_path: Option<String> = None;
    for entry in statuses.iter() {
        if let Some(delta) = entry.index_to_workdir() {
            if entry.status().contains(Status::WT_RENAMED) {
                let new_p = delta.new_file().path().map(path_to_slash_string);
                if new_p.as_deref() == Some(rel_path.as_str()) {
                    rename_old_path = delta.old_file().path().map(path_to_slash_string);
                    break;
                }
            }
        }
    }

    let mut index = repo
        .index()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    if full_path.symlink_metadata().is_ok() {
        index
            .add_path(Path::new(&rel_path))
            .map_err(|err| AppError::GitError(err.to_string()))?;
        if let Some(old_rel) = rename_old_path {
            if old_rel != rel_path {
                let _ = index.remove_path(Path::new(&old_rel));
            }
        }
    } else if index.get_path(Path::new(&rel_path), 0).is_some() {
        index
            .remove_path(Path::new(&rel_path))
            .map_err(|err| AppError::GitError(err.to_string()))?;
    } else {
        tracing::Span::current().record("success", false);
        return Err(AppError::GitError(format!(
            "path not found in working tree or index: {rel_path}"
        )));
    }

    index
        .write()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let status = build_working_tree_status(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(skip_all, fields(action = "unstage_file", success = tracing::field::Empty))]
pub(crate) fn unstage_file_impl(
    repo_path: &str,
    path: &str,
) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let rel_path = normalize_repo_rel_path(path)?;
    let _ = ensure_within_repo(&root, &rel_path)?;

    let mut opts = default_status_options();
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut paths_to_reset = vec![rel_path.clone()];
    for entry in statuses.iter() {
        if entry.status().contains(Status::INDEX_RENAMED) {
            if let Some(delta) = entry.head_to_index() {
                let new_p = delta.new_file().path().map(path_to_slash_string);
                if new_p.as_deref() == Some(rel_path.as_str()) {
                    if let Some(old_p) = delta.old_file().path().map(path_to_slash_string) {
                        if old_p != rel_path {
                            paths_to_reset.push(old_p);
                        }
                    }
                    break;
                }
            }
        }
    }

    match repo.head() {
        Ok(head) => {
            let head_obj = head
                .peel_to_commit()
                .map_err(|err| AppError::GitError(err.to_string()))?
                .into_object();
            let pathspecs: Vec<&str> = paths_to_reset.iter().map(String::as_str).collect();
            repo.reset_default(Some(&head_obj), pathspecs)
                .map_err(|err| AppError::GitError(err.to_string()))?;
        }
        Err(err) if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound => {
            let mut index = repo
                .index()
                .map_err(|e| AppError::GitError(e.to_string()))?;
            for p in &paths_to_reset {
                if index.get_path(Path::new(p), 0).is_some() {
                    index
                        .remove_path(Path::new(p))
                        .map_err(|e| AppError::GitError(e.to_string()))?;
                }
            }
            index
                .write()
                .map_err(|e| AppError::GitError(e.to_string()))?;
        }
        Err(err) => {
            tracing::Span::current().record("success", false);
            return Err(AppError::GitError(err.to_string()));
        }
    }

    let status = build_working_tree_status(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(skip_all, fields(action = "stage_all", success = tracing::field::Empty))]
pub(crate) fn stage_all_impl(repo_path: &str) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let mut index = repo
        .index()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    index
        .add_all(["*"], IndexAddOption::DEFAULT, None)
        .map_err(|err| AppError::GitError(err.to_string()))?;
    index
        .update_all(["*"], None)
        .map_err(|err| AppError::GitError(err.to_string()))?;
    index
        .write()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let status = build_working_tree_status(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(skip_all, fields(action = "unstage_all", success = tracing::field::Empty))]
pub(crate) fn unstage_all_impl(repo_path: &str) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    match repo.head() {
        Ok(head) => {
            let head_obj = head
                .peel_to_commit()
                .map_err(|err| AppError::GitError(err.to_string()))?
                .into_object();
            repo.reset(&head_obj, git2::ResetType::Mixed, None)
                .map_err(|err| AppError::GitError(err.to_string()))?;
        }
        Err(err) if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound => {
            let mut index = repo
                .index()
                .map_err(|e| AppError::GitError(e.to_string()))?;
            index
                .clear()
                .map_err(|e| AppError::GitError(e.to_string()))?;
            index
                .write()
                .map_err(|e| AppError::GitError(e.to_string()))?;
        }
        Err(err) => {
            tracing::Span::current().record("success", false);
            return Err(AppError::GitError(err.to_string()));
        }
    }

    let status = build_working_tree_status(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(skip_all, fields(action = "discard_file_changes", success = tracing::field::Empty))]
pub(crate) fn discard_file_changes_impl(
    repo_path: &str,
    path: &str,
) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let rel_path = normalize_repo_rel_path(path)?;
    let full_path = ensure_within_repo(&root, &rel_path)?;

    let mut opts = default_status_options();
    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut matched: Option<(Status, Option<String>)> = None;
    for entry in statuses.iter() {
        let st = entry.status();
        let entry_path = extract_entry_path(
            &entry,
            st,
            entry.head_to_index().as_ref(),
            entry.index_to_workdir().as_ref(),
        );
        if entry_path.as_deref() == Some(rel_path.as_str()) {
            let old = entry
                .index_to_workdir()
                .and_then(|d| d.old_file().path().map(path_to_slash_string));
            matched = Some((st, old));
            break;
        }
    }

    let Some((st, old_workdir_path)) = matched else {
        tracing::Span::current().record("success", false);
        return Err(AppError::GitError(format!(
            "no working tree changes found for '{rel_path}'"
        )));
    };

    if st.contains(Status::WT_NEW) {
        remove_untracked_within_repo(&root, &full_path, &rel_path)?;
    } else if st.contains(Status::WT_RENAMED) {
        if !st.intersects(Status::INDEX_NEW | Status::INDEX_RENAMED) {
            remove_untracked_within_repo(&root, &full_path, &rel_path)?;
        }
        if let Some(old_rel) = old_workdir_path {
            let mut cb = CheckoutBuilder::new();
            cb.force().path(&old_rel);
            repo.checkout_index(None, Some(&mut cb))
                .map_err(|err| AppError::GitError(err.to_string()))?;
        }
    } else if st.intersects(
        Status::WT_MODIFIED | Status::WT_DELETED | Status::WT_TYPECHANGE | Status::CONFLICTED,
    ) {
        let mut cb = CheckoutBuilder::new();
        cb.force().path(&rel_path);
        repo.checkout_index(None, Some(&mut cb))
            .map_err(|err| AppError::GitError(err.to_string()))?;
    } else {
        tracing::Span::current().record("success", false);
        return Err(AppError::GitError(format!(
            "file '{rel_path}' has only staged changes; unstage before discarding"
        )));
    }

    let status = build_working_tree_status(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

fn remove_untracked_within_repo(
    canonical_root: &Path,
    full_path: &Path,
    rel_path: &str,
) -> Result<(), AppError> {
    let checked = ensure_within_repo(canonical_root, rel_path)?;
    debug_assert_eq!(checked, full_path);

    let meta = fs::symlink_metadata(&checked).map_err(|err| AppError::IoError(err.to_string()))?;
    if meta.is_dir() && !meta.file_type().is_symlink() {
        fs::remove_dir_all(&checked).map_err(|err| AppError::IoError(err.to_string()))?;
    } else {
        fs::remove_file(&checked).map_err(|err| AppError::IoError(err.to_string()))?;
    }
    Ok(())
}

#[tracing::instrument(
    skip_all,
    fields(
        amend = amend,
        changed_files_count = tracing::field::Empty,
        additions = tracing::field::Empty,
        deletions = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub(crate) fn create_commit_impl(
    repo_path: &str,
    message: &str,
    amend: bool,
) -> Result<CommitNode, AppError> {
    let trimmed_msg = message.trim();
    if trimmed_msg.is_empty() {
        return Err(AppError::GitError(
            "commit message must not be empty".into(),
        ));
    }

    let (repo, _root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let sig = repo.signature().map_err(|err| {
        AppError::GitError(format!(
            "git author identity (user.name / user.email) is not configured: {err}"
        ))
    })?;

    let commit_oid = if amend {
        let head = repo.head().map_err(|err| {
            if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound {
                AppError::GitError("cannot amend: repository has no commits yet".into())
            } else {
                AppError::GitError(err.to_string())
            }
        })?;
        let head_commit = head
            .peel_to_commit()
            .map_err(|err| AppError::GitError(err.to_string()))?;
        let mut index = repo
            .index()
            .map_err(|err| AppError::GitError(err.to_string()))?;
        let tree_oid = index
            .write_tree()
            .map_err(|err| AppError::GitError(err.to_string()))?;
        let tree = repo
            .find_tree(tree_oid)
            .map_err(|err| AppError::GitError(err.to_string()))?;
        head_commit
            .amend(
                Some("HEAD"),
                Some(&sig),
                Some(&sig),
                None,
                Some(trimmed_msg),
                Some(&tree),
            )
            .map_err(|err| AppError::GitError(err.to_string()))?
    } else {
        match repo.head() {
            Ok(head) => {
                let head_commit = head
                    .peel_to_commit()
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                let head_tree = head_commit
                    .tree()
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                let staged_diff = repo
                    .diff_tree_to_index(Some(&head_tree), None, None)
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                if staged_diff.deltas().len() == 0 {
                    return Err(AppError::GitError("no staged changes to commit".into()));
                }
                let mut index = repo
                    .index()
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                let tree_oid = index
                    .write_tree()
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                let tree = repo
                    .find_tree(tree_oid)
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                repo.commit(
                    Some("HEAD"),
                    &sig,
                    &sig,
                    trimmed_msg,
                    &tree,
                    &[&head_commit],
                )
                .map_err(|err| AppError::GitError(err.to_string()))?
            }
            Err(err)
                if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound =>
            {
                let mut index = repo
                    .index()
                    .map_err(|e| AppError::GitError(e.to_string()))?;
                if index.is_empty() {
                    return Err(AppError::GitError("no staged changes to commit".into()));
                }
                let tree_oid = index
                    .write_tree()
                    .map_err(|e| AppError::GitError(e.to_string()))?;
                let tree = repo
                    .find_tree(tree_oid)
                    .map_err(|e| AppError::GitError(e.to_string()))?;
                repo.commit(Some("HEAD"), &sig, &sig, trimmed_msg, &tree, &[])
                    .map_err(|e| AppError::GitError(e.to_string()))?
            }
            Err(err) => return Err(AppError::GitError(err.to_string())),
        }
    };

    let commit = repo
        .find_commit(commit_oid)
        .map_err(|err| AppError::GitError(err.to_string()))?;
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
    let attached_refs = collect_refs_for_oid(&repo, commit_oid)?;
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
    span.record("changed_files_count", node.changed_files_count);
    span.record("additions", node.additions);
    span.record("deletions", node.deletions);
    span.record("success", true);

    Ok(node)
}

pub(crate) fn compute_ahead_behind(repo: &Repository) -> (u32, u32) {
    let Ok(head) = repo.head() else {
        return (0, 0);
    };
    if !head.is_branch() {
        return (0, 0);
    }
    let Some(local_oid) = head.target() else {
        return (0, 0);
    };
    let branch = Branch::wrap(head);
    let Ok(upstream) = branch.upstream() else {
        return (0, 0);
    };
    let Some(upstream_oid) = upstream.get().target() else {
        return (0, 0);
    };
    match repo.graph_ahead_behind(local_oid, upstream_oid) {
        Ok((ahead, behind)) => (
            u32::try_from(ahead).unwrap_or(u32::MAX),
            u32::try_from(behind).unwrap_or(u32::MAX),
        ),
        Err(_) => (0, 0),
    }
}

pub(crate) fn resolve_remote_info(repo: &Repository) -> (Option<String>, Option<String>) {
    let Ok(remotes) = repo.remotes() else {
        return (None, None);
    };

    let mut preferred: Option<String> = None;
    for idx in 0..remotes.len() {
        let Ok(Some(name)) = remotes.get(idx) else {
            continue;
        };
        if name == "origin" {
            preferred = Some(name.to_string());
            break;
        }
        if preferred.is_none() {
            preferred = Some(name.to_string());
        }
    }

    let Some(remote_name) = preferred else {
        return (None, None);
    };

    let remote_url = repo.find_remote(&remote_name).ok().and_then(|r| {
        r.url()
            .ok()
            .or_else(|| r.pushurl().ok().flatten())
            .map(ToOwned::to_owned)
    });

    (Some(remote_name), remote_url)
}

pub(crate) fn ensure_not_bare(repo: &Repository) -> Result<(), AppError> {
    if repo.is_bare() {
        return Err(AppError::GitError(
            "operation is not supported on a bare repository".into(),
        ));
    }
    Ok(())
}

fn normalize_repo_rel_path(raw: &str) -> Result<String, AppError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(AppError::GitError("file path must not be empty".into()));
    }
    let replaced = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for comp in Path::new(&replaced).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| AppError::GitError("invalid UTF-8 file path".into()))?;
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::GitError(format!(
                    "path escapes repository boundary: {raw}"
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(AppError::GitError("file path must not be empty".into()));
    }
    Ok(parts.join("/"))
}

fn ensure_within_repo(canonical_root: &Path, rel_path: &str) -> Result<PathBuf, AppError> {
    let target = canonical_root.join(rel_path);
    let mut cur = canonical_root.to_path_buf();
    let segments: Vec<&str> = rel_path.split('/').collect();

    for (idx, seg) in segments.iter().enumerate() {
        cur.push(seg);
        let is_last = idx + 1 == segments.len();
        if let Ok(meta) = fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() && !is_last {
                return Err(AppError::GitError(format!(
                    "path traverses symlink inside repository: {rel_path}"
                )));
            }
        }
    }

    if let Some(parent) = target.parent() {
        if parent.exists() {
            let canon_parent = parent
                .canonicalize()
                .map_err(|err| AppError::IoError(err.to_string()))?;
            if !canon_parent.starts_with(canonical_root) {
                return Err(AppError::GitError(format!(
                    "path escapes repository boundary: {rel_path}"
                )));
            }
        }
    }

    Ok(target)
}
