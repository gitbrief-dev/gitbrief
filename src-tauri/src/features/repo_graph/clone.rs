use std::fs;
use std::path::{Path, PathBuf};

use crate::contracts::{AppError, CloneRequest, RepoSummary};
use crate::features::repo_graph::git_cmd::{run_git, DEFAULT_GIT_NETWORK_TIMEOUT};
use crate::features::repo_graph::{build_repo_summary, discover_repository};

#[tracing::instrument(
    skip_all,
    fields(
        has_custom_folder = request.folder_name.as_deref().is_some_and(|s| !s.trim().is_empty()),
        success = tracing::field::Empty
    )
)]
pub(crate) fn clone_repository_impl(request: CloneRequest) -> Result<RepoSummary, AppError> {
    let url = validate_clone_url(&request.url)?;
    let canon_dest = validate_destination_dir(&request.destination_dir)?;
    let folder = resolve_folder_name(url, request.folder_name.as_deref())?;
    let target = validate_clone_target(&canon_dest, &folder)?;

    let target_str = target.to_string_lossy().into_owned();
    if let Err(err) = run_git(
        None,
        &["clone", "--", url, &target_str],
        DEFAULT_GIT_NETWORK_TIMEOUT,
        "clone",
    ) {
        tracing::Span::current().record("success", false);
        return Err(err);
    }

    let (repo, root) = discover_repository(&target_str)?;
    let summary = build_repo_summary(&repo, &root)?;
    tracing::Span::current().record("success", true);
    Ok(summary)
}

fn validate_clone_url(raw: &str) -> Result<&str, AppError> {
    let url = raw.trim();
    if url.is_empty() {
        return Err(AppError::GitError("clone URL must not be empty".into()));
    }
    if url.contains('\0') || url.contains('\n') || url.contains('\r') {
        return Err(AppError::GitError(
            "clone URL contains invalid control characters".into(),
        ));
    }
    Ok(url)
}

fn validate_destination_dir(raw: &str) -> Result<PathBuf, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::GitError(
            "destination directory must not be empty".into(),
        ));
    }
    if trimmed.contains('\0') {
        return Err(AppError::GitError(
            "destination directory contains invalid null byte".into(),
        ));
    }

    let dest = Path::new(trimmed);
    if !dest.exists() {
        return Err(AppError::GitError(format!(
            "destination directory does not exist: {}",
            dest.display()
        )));
    }
    if !dest.is_dir() {
        return Err(AppError::GitError(format!(
            "destination path is not a directory: {}",
            dest.display()
        )));
    }

    dest.canonicalize()
        .map_err(|err| AppError::IoError(format!("failed to resolve destination directory: {err}")))
}

fn resolve_folder_name(url: &str, custom: Option<&str>) -> Result<String, AppError> {
    if let Some(raw) = custom.map(str::trim).filter(|s| !s.is_empty()) {
        validate_single_folder_segment(raw)?;
        return Ok(raw.to_string());
    }

    let trimmed = url.trim_end_matches(['/', '\\']);
    let last_segment = trimmed.rsplit(['/', '\\', ':']).next().unwrap_or("").trim();
    let without_git = last_segment.strip_suffix(".git").unwrap_or(last_segment);
    validate_single_folder_segment(without_git).map_err(|_| {
        AppError::GitError(
            "could not derive a valid folder name from clone URL; please specify folder_name"
                .into(),
        )
    })?;
    Ok(without_git.to_string())
}

fn validate_single_folder_segment(segment: &str) -> Result<(), AppError> {
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.contains('/')
        || segment.contains('\\')
        || segment.contains('\0')
    {
        return Err(AppError::GitError(format!(
            "invalid target folder name: '{segment}'"
        )));
    }
    Ok(())
}

fn validate_clone_target(canon_dest: &Path, folder: &str) -> Result<PathBuf, AppError> {
    let target = canon_dest.join(folder);
    if target.parent() != Some(canon_dest) {
        return Err(AppError::GitError(format!(
            "target folder '{folder}' escapes destination directory"
        )));
    }

    if target.symlink_metadata().is_ok() {
        if !target.is_dir() {
            return Err(AppError::GitError(format!(
                "target path already exists and is not a directory: {}",
                target.display()
            )));
        }
        let mut entries = fs::read_dir(&target).map_err(|err| {
            AppError::IoError(format!("failed to inspect target directory: {err}"))
        })?;
        if entries
            .next()
            .transpose()
            .map_err(|err| AppError::IoError(err.to_string()))?
            .is_some()
        {
            return Err(AppError::GitError(format!(
                "target directory already exists and is not empty: {}",
                target.display()
            )));
        }
    }

    Ok(target)
}
