use std::path::Path;

use git2::{Repository, StatusOptions};

use crate::contracts::{AppError, CommitDetail, GraphSnapshot, RangeDetail, RepoSummary};

/// Walking Skeleton: open a local Git repository via libgit2 and return its summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(repo_path = %repo_path))]
pub fn open_repository(repo_path: String) -> Result<RepoSummary, AppError> {
    let repo = Repository::discover(&repo_path)
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;

    let root = repo.workdir().unwrap_or_else(|| repo.path());
    let canonical = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let name = extract_repo_name(&canonical);
    let head_branch = resolve_head_branch(&repo);
    let is_dirty = check_is_dirty(&repo)?;

    Ok(RepoSummary {
        path: canonical.to_string_lossy().into_owned(),
        name,
        head_branch,
        is_dirty,
    })
}

/// Phase 1 (Worker A): return branch/tag refs and DAG commits with lane assignments.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(limit = limit))]
pub fn get_graph_snapshot(repo_path: String, limit: u32) -> Result<GraphSnapshot, AppError> {
    let _ = (repo_path, limit);
    Err(AppError::NotImplemented(
        "get_graph_snapshot will be implemented in Phase 1 (repo_graph)".into(),
    ))
}

/// Phase 1 (Worker A): return commit metadata and changed modules/files summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(oid = %oid))]
pub fn get_commit_detail(repo_path: String, oid: String) -> Result<CommitDetail, AppError> {
    let _ = (repo_path, oid);
    Err(AppError::NotImplemented(
        "get_commit_detail will be implemented in Phase 1 (repo_graph)".into(),
    ))
}

/// Phase 1 (Worker A): return 2-point range comparison (`base..head`) modules/files summary.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(base_oid = %base_oid, head_oid = %head_oid))]
pub fn get_range_detail(
    repo_path: String,
    base_oid: String,
    head_oid: String,
) -> Result<RangeDetail, AppError> {
    let _ = (repo_path, base_oid, head_oid);
    Err(AppError::NotImplemented(
        "get_range_detail will be implemented in Phase 1 (repo_graph)".into(),
    ))
}

fn extract_repo_name(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn resolve_head_branch(repo: &Repository) -> Option<String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_repository_discovers_current_repo() {
        let summary = open_repository(env!("CARGO_MANIFEST_DIR").to_string())
            .expect("should open current git repository");
        assert!(!summary.path.is_empty());
        assert!(!summary.name.is_empty());
    }

    #[test]
    fn open_repository_returns_error_for_nonexistent_path() {
        let result = open_repository("/nonexistent/path/for/gitbrief/test".to_string());
        assert!(matches!(result, Err(AppError::RepoNotFound(_))));
    }
}
