use std::fs;
use std::path::Path;

use git2::{Delta, Diff, DiffDelta, DiffFindOptions, DiffOptions, ErrorCode, FileMode, Repository};

use crate::contracts::{AppError, DiffRequest, DiffTarget, FileChangeStatus};

/// Raw loaded file pair extracted from a `git2::DiffDelta` before line diffing.
#[derive(Debug)]
pub(crate) struct LoadedFileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub module_path: String,
    pub file_name: String,
    pub status: FileChangeStatus,
    pub content: FilePayload,
}

#[derive(Debug)]
pub(crate) enum FilePayload {
    Binary,
    Text { old_text: String, new_text: String },
}

pub(crate) fn target_kind_label(target: &DiffTarget) -> &'static str {
    match target {
        DiffTarget::Commit { .. } => "commit",
        DiffTarget::Range { .. } => "range",
        DiffTarget::WorkingTree => "working_tree",
    }
}

/// Stream changed files one by one so each file's raw `old_text`/`new_text` can be diffed
/// and immediately dropped instead of holding every changed file's source text in RAM at once.
#[tracing::instrument(
    skip_all,
    fields(
        target_kind = target_kind_label(&request.target),
        matched_files = tracing::field::Empty,
        binary_files = tracing::field::Empty,
    )
)]
pub(crate) fn for_each_changed_file<F>(
    request: &DiffRequest,
    mut on_file: F,
) -> Result<(), AppError>
where
    F: FnMut(LoadedFileDiff),
{
    crate::memory::configure_libgit2_limits();
    let repo = Repository::discover(&request.repo_path)
        .map_err(|err| AppError::RepoNotFound(format!("{}: {err}", request.repo_path)))?;

    let module_filter = normalize_filter(request.module_filter.as_deref());
    let file_filter = normalize_filter(request.file_filter.as_deref());
    let diff = build_target_diff(&repo, &request.target, file_filter, module_filter)?;

    let mut matched_files = 0usize;
    let mut binary_count = 0usize;

    for delta in diff.deltas() {
        let Some(status) = map_delta_status(delta.status()) else {
            continue;
        };

        let (path, old_path) = extract_delta_paths(&delta, status)?;
        let (module_path, file_name) = split_module_and_name(&path);

        if let Some(filter) = file_filter {
            if path != filter {
                continue;
            }
        }
        if let Some(filter) = module_filter {
            if module_path != filter {
                continue;
            }
        }

        let payload = load_delta_payload(&repo, &request.target, &delta, status)?;
        if matches!(payload, FilePayload::Binary) {
            binary_count += 1;
        }
        matched_files += 1;

        on_file(LoadedFileDiff {
            path,
            old_path,
            module_path,
            file_name,
            status,
            content: payload,
        });
    }

    let span = tracing::Span::current();
    span.record("matched_files", matched_files);
    span.record("binary_files", binary_count);

    Ok(())
}

#[tracing::instrument(
    skip_all,
    fields(
        target_kind = target_kind_label(target),
        has_file_filter = file_filter.is_some(),
        has_module_filter = module_filter.is_some(),
        used_find_similar = file_filter.is_none()
    )
)]
fn build_target_diff<'repo>(
    repo: &'repo Repository,
    target: &DiffTarget,
    file_filter: Option<&str>,
    module_filter: Option<&str>,
) -> Result<Diff<'repo>, AppError> {
    let mut diff_opts = DiffOptions::new();
    diff_opts.ignore_submodules(true);

    if let Some(file) = file_filter {
        diff_opts.pathspec(file).disable_pathspec_match(true);
    } else if let Some(module) = module_filter {
        if module != "." {
            diff_opts
                .pathspec(format!("{module}/"))
                .disable_pathspec_match(true);
        }
    }

    let mut diff = match target {
        DiffTarget::Commit { oid } => {
            let commit = resolve_object(repo, oid)?
                .peel_to_commit()
                .map_err(|err| AppError::InvalidRevision(format!("{oid}: {err}")))?;
            let new_tree = commit.tree().map_err(git_err)?;
            let old_tree = if commit.parent_count() > 0 {
                Some(commit.parent(0).map_err(git_err)?.tree().map_err(git_err)?)
            } else {
                None
            };
            repo.diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut diff_opts))
                .map_err(git_err)?
        }
        DiffTarget::Range { base_oid, head_oid } => {
            let base_tree = resolve_object(repo, base_oid)?
                .peel_to_tree()
                .map_err(|err| AppError::InvalidRevision(format!("{base_oid}: {err}")))?;
            let head_tree = resolve_object(repo, head_oid)?
                .peel_to_tree()
                .map_err(|err| AppError::InvalidRevision(format!("{head_oid}: {err}")))?;
            repo.diff_tree_to_tree(Some(&base_tree), Some(&head_tree), Some(&mut diff_opts))
                .map_err(git_err)?
        }
        DiffTarget::WorkingTree => {
            if repo.is_bare() {
                return Err(AppError::GitError(
                    "Cannot compute working tree diff on a bare repository".into(),
                ));
            }
            diff_opts
                .include_untracked(true)
                .recurse_untracked_dirs(true)
                .show_untracked_content(true);

            let head_tree = resolve_head_tree_optional(repo)?;
            repo.diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut diff_opts))
                .map_err(git_err)?
        }
    };

    if file_filter.is_none() {
        let mut find_opts = DiffFindOptions::new();
        find_opts.renames(true);
        diff.find_similar(Some(&mut find_opts)).map_err(git_err)?;
    }

    Ok(diff)
}

fn resolve_object<'repo>(
    repo: &'repo Repository,
    rev: &str,
) -> Result<git2::Object<'repo>, AppError> {
    let trimmed = rev.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidRevision(
            "Revision string must not be empty".into(),
        ));
    }
    repo.revparse_single(trimmed)
        .map_err(|err| AppError::InvalidRevision(format!("{trimmed}: {err}")))
}

fn resolve_head_tree_optional(repo: &Repository) -> Result<Option<git2::Tree<'_>>, AppError> {
    match repo.head() {
        Ok(head) => Ok(Some(head.peel_to_tree().map_err(git_err)?)),
        Err(err) if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound => {
            Ok(None)
        }
        Err(err) => Err(git_err(err)),
    }
}

fn map_delta_status(delta: Delta) -> Option<FileChangeStatus> {
    match delta {
        Delta::Added | Delta::Untracked => Some(FileChangeStatus::Added),
        Delta::Deleted => Some(FileChangeStatus::Deleted),
        Delta::Renamed => Some(FileChangeStatus::Renamed),
        Delta::Modified | Delta::Typechange | Delta::Conflicted => Some(FileChangeStatus::Modified),
        Delta::Unmodified | Delta::Ignored | Delta::Unreadable | Delta::Copied => None,
    }
}

fn extract_delta_paths(
    delta: &DiffDelta<'_>,
    status: FileChangeStatus,
) -> Result<(String, Option<String>), AppError> {
    let old_rel = delta.old_file().path().map(path_to_slash_string);
    let new_rel = delta.new_file().path().map(path_to_slash_string);

    match status {
        FileChangeStatus::Deleted => {
            let path = old_rel
                .or(new_rel)
                .ok_or_else(|| AppError::GitError("Deleted delta missing file path".into()))?;
            Ok((path, None))
        }
        FileChangeStatus::Renamed => {
            let path = new_rel
                .ok_or_else(|| AppError::GitError("Renamed delta missing new path".into()))?;
            Ok((path, old_rel))
        }
        FileChangeStatus::Added | FileChangeStatus::Modified => {
            let path = new_rel
                .or(old_rel)
                .ok_or_else(|| AppError::GitError("Delta missing file path".into()))?;
            Ok((path, None))
        }
    }
}

fn load_delta_payload(
    repo: &Repository,
    target: &DiffTarget,
    delta: &DiffDelta<'_>,
    status: FileChangeStatus,
) -> Result<FilePayload, AppError> {
    let old_bytes = if status == FileChangeStatus::Added {
        Vec::new()
    } else {
        read_diff_file_blob(repo, &delta.old_file())?
    };

    let new_bytes = if status == FileChangeStatus::Deleted {
        Vec::new()
    } else if matches!(target, DiffTarget::WorkingTree) {
        read_working_tree_file(repo, &delta.new_file())?
    } else {
        read_diff_file_blob(repo, &delta.new_file())?
    };

    if delta.flags().is_binary() || is_binary_bytes(&old_bytes) || is_binary_bytes(&new_bytes) {
        return Ok(FilePayload::Binary);
    }

    Ok(FilePayload::Text {
        old_text: decode_text_lossy(old_bytes),
        new_text: decode_text_lossy(new_bytes),
    })
}

fn read_diff_file_blob(repo: &Repository, file: &git2::DiffFile<'_>) -> Result<Vec<u8>, AppError> {
    let oid = file.id();
    if oid.is_zero() {
        return Ok(Vec::new());
    }
    if file.mode() == FileMode::Commit {
        return Ok(format!("Subproject commit {oid}\n").into_bytes());
    }
    let blob = repo.find_blob(oid).map_err(git_err)?;
    Ok(blob.content().to_vec())
}

fn read_working_tree_file(
    repo: &Repository,
    file: &git2::DiffFile<'_>,
) -> Result<Vec<u8>, AppError> {
    if file.mode() == FileMode::Commit {
        return Ok(format!("Subproject commit {}\n", file.id()).into_bytes());
    }

    let workdir = repo
        .workdir()
        .ok_or_else(|| AppError::GitError("Repository has no working directory".into()))?;
    let Some(rel_path) = file.path() else {
        return read_diff_file_blob(repo, file);
    };

    let full_path = workdir.join(rel_path);
    match fs::symlink_metadata(&full_path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let link_target = fs::read_link(&full_path).map_err(io_err)?;
            Ok(link_target.to_string_lossy().into_owned().into_bytes())
        }
        Ok(meta) if meta.file_type().is_file() => fs::read(&full_path).map_err(io_err),
        Ok(_) => {
            // Directory (e.g. nested git repo/submodule entry)
            Ok(format!("Subproject commit {}\n", file.id()).into_bytes())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => read_diff_file_blob(repo, file),
        Err(err) => Err(io_err(err)),
    }
}

/// Standard Git binary heuristic: NUL byte within the first 8,000 bytes.
fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|&b| b == 0)
}

fn decode_text_lossy(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

fn path_to_slash_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn split_module_and_name(path: &str) -> (String, String) {
    match path.rsplit_once('/') {
        Some((parent, name)) if !parent.is_empty() => (parent.to_string(), name.to_string()),
        Some((_, name)) => (".".to_string(), name.to_string()),
        None => (".".to_string(), path.to_string()),
    }
}

fn normalize_filter(filter: Option<&str>) -> Option<&str> {
    filter
        .map(|s| {
            let trimmed = s.trim();
            if trimmed == "/" {
                "."
            } else {
                trimmed.trim_end_matches('/')
            }
        })
        .filter(|s| !s.is_empty())
}

fn git_err(err: git2::Error) -> AppError {
    AppError::GitError(err.to_string())
}

fn io_err(err: std::io::Error) -> AppError {
    AppError::IoError(err.to_string())
}
