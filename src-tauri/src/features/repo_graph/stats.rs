use std::collections::BTreeMap;
use std::path::Path;

use git2::{Commit, Delta, DiffFindOptions, DiffOptions, Patch, Repository, RevparseMode, Tree};

use crate::contracts::{AppError, ChangedFileSummary, ChangedModuleSummary, FileChangeStatus};

/// Lightweight delta counts attached to each `CommitNode` in `get_graph_snapshot`.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CommitDeltaStats {
    pub additions: u32,
    pub deletions: u32,
    pub changed_files_count: u32,
}

/// Detailed module/file breakdown used by `get_commit_detail` and `get_range_detail`.
pub(crate) struct TreeDiffSummary {
    pub modules: Vec<ChangedModuleSummary>,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files_count: u32,
}

/// Resolve a commit OID or revspec (`HEAD`, `main`, `HEAD~1`, short OID, etc.).
#[tracing::instrument(skip_all, fields(spec = %spec))]
pub(crate) fn resolve_commit<'repo>(
    repo: &'repo Repository,
    spec: &str,
) -> Result<Commit<'repo>, AppError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidRevision(
            "revision specification is empty".to_string(),
        ));
    }

    let obj = repo
        .revparse_single(trimmed)
        .map_err(|err| AppError::InvalidRevision(format!("{trimmed}: {err}")))?;
    obj.peel_to_commit()
        .map_err(|err| AppError::InvalidRevision(format!("{trimmed}: {err}")))
}

/// Resolve two endpoints for range comparison (`base_oid`, `head_oid`) or a `base..head` / `base...head` revspec.
#[tracing::instrument(skip_all, fields(base_spec = %base_spec, head_spec = %head_spec))]
pub(crate) fn resolve_range<'repo>(
    repo: &'repo Repository,
    base_spec: &str,
    head_spec: &str,
) -> Result<(Commit<'repo>, Commit<'repo>), AppError> {
    let base_trimmed = base_spec.trim();
    let head_trimmed = head_spec.trim();

    if head_trimmed.is_empty() && base_trimmed.contains("..") {
        let revspec = repo
            .revparse(base_trimmed)
            .map_err(|err| AppError::InvalidRevision(format!("{base_trimmed}: {err}")))?;
        let from = revspec
            .from()
            .ok_or_else(|| AppError::InvalidRevision(format!("{base_trimmed}: missing base")))?
            .peel_to_commit()
            .map_err(|err| AppError::InvalidRevision(format!("{base_trimmed}: {err}")))?;
        let to = revspec
            .to()
            .ok_or_else(|| AppError::InvalidRevision(format!("{base_trimmed}: missing head")))?
            .peel_to_commit()
            .map_err(|err| AppError::InvalidRevision(format!("{base_trimmed}: {err}")))?;

        if revspec.mode().contains(RevparseMode::MERGE_BASE) {
            let merge_base_oid = repo
                .merge_base(from.id(), to.id())
                .map_err(|err| AppError::InvalidRevision(format!("{base_trimmed}: {err}")))?;
            let merge_base = repo
                .find_commit(merge_base_oid)
                .map_err(|err| AppError::GitError(err.to_string()))?;
            return Ok((merge_base, to));
        }

        if revspec.mode().contains(RevparseMode::RANGE) {
            return Ok((from, to));
        }
    }

    let base_commit = resolve_commit(repo, base_trimmed)?;
    let head_commit = resolve_commit(repo, head_trimmed)?;
    Ok((base_commit, head_commit))
}

/// Fast delta calculation for DAG snapshot rows (avoids rename detection and caps huge diffs).
#[tracing::instrument(
    skip_all,
    fields(
        changed_files = tracing::field::Empty,
        additions = tracing::field::Empty,
        deletions = tracing::field::Empty
    )
)]
pub(crate) fn compute_commit_stats_fast(
    repo: &Repository,
    commit: &Commit<'_>,
) -> Result<CommitDeltaStats, AppError> {
    const MAX_FILES_FOR_LINE_STATS: usize = 64;
    const MAX_BLOB_BYTES_FOR_SNAPSHOT: i64 = 256 * 1024;

    let new_tree = commit
        .tree()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    let old_tree = if commit.parent_count() > 0 {
        Some(
            commit
                .parent(0)
                .and_then(|parent| parent.tree())
                .map_err(|err| AppError::GitError(err.to_string()))?,
        )
    } else {
        None
    };

    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true)
        .max_size(MAX_BLOB_BYTES_FOR_SNAPSHOT);

    let diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let delta_count = diff.deltas().len();
    let changed_files_count = u32::try_from(delta_count).unwrap_or(u32::MAX);

    let (additions, deletions) = if delta_count == 0 || delta_count > MAX_FILES_FOR_LINE_STATS {
        (0, 0)
    } else {
        let stats = diff
            .stats()
            .map_err(|err| AppError::GitError(err.to_string()))?;
        (
            u32::try_from(stats.insertions()).unwrap_or(u32::MAX),
            u32::try_from(stats.deletions()).unwrap_or(u32::MAX),
        )
    };

    let span = tracing::Span::current();
    span.record("changed_files", changed_files_count);
    span.record("additions", additions);
    span.record("deletions", deletions);

    Ok(CommitDeltaStats {
        additions,
        deletions,
        changed_files_count,
    })
}

/// Compute exact module-grouped file summaries for a single commit or a 2-tree range.
#[tracing::instrument(
    skip_all,
    fields(
        files_count = tracing::field::Empty,
        modules_count = tracing::field::Empty,
        additions = tracing::field::Empty,
        deletions = tracing::field::Empty
    )
)]
pub(crate) fn compute_tree_diff_summary(
    repo: &Repository,
    old_tree: Option<&Tree<'_>>,
    new_tree: Option<&Tree<'_>>,
) -> Result<TreeDiffSummary, AppError> {
    let mut opts = DiffOptions::new();
    opts.ignore_submodules(true);

    let mut diff = repo
        .diff_tree_to_tree(old_tree, new_tree, Some(&mut opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut find_opts = DiffFindOptions::new();
    find_opts.renames(true);
    diff.find_similar(Some(&mut find_opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let delta_count = diff.deltas().len();
    let mut grouped: BTreeMap<String, Vec<ChangedFileSummary>> = BTreeMap::new();
    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;

    for idx in 0..delta_count {
        let Some(delta) = diff.get_delta(idx) else {
            continue;
        };
        let status = map_delta_status(delta.status());
        let (path, old_path) = extract_delta_paths(&delta, status);
        let (module_path, file_name) = split_module_and_file(&path);

        let (additions, deletions, is_binary) = match Patch::from_diff(&diff, idx)
            .map_err(|err| AppError::GitError(err.to_string()))?
        {
            Some(patch) => {
                let binary = patch.delta().flags().is_binary();
                if binary {
                    (0, 0, true)
                } else {
                    let (_context, adds, dels) = patch
                        .line_stats()
                        .map_err(|err| AppError::GitError(err.to_string()))?;
                    (
                        u32::try_from(adds).unwrap_or(u32::MAX),
                        u32::try_from(dels).unwrap_or(u32::MAX),
                        false,
                    )
                }
            }
            None => {
                let binary = delta.flags().is_binary()
                    || delta.old_file().is_binary()
                    || delta.new_file().is_binary();
                (0, 0, binary)
            }
        };

        total_additions = total_additions.saturating_add(additions);
        total_deletions = total_deletions.saturating_add(deletions);

        grouped
            .entry(module_path.clone())
            .or_default()
            .push(ChangedFileSummary {
                path,
                old_path,
                file_name,
                module_path,
                status,
                additions,
                deletions,
                is_binary,
            });
    }

    let modules: Vec<ChangedModuleSummary> = grouped
        .into_iter()
        .map(|(module_path, mut files)| {
            files.sort_by(|a, b| a.path.cmp(&b.path));
            let mod_additions = files
                .iter()
                .fold(0u32, |acc, file| acc.saturating_add(file.additions));
            let mod_deletions = files
                .iter()
                .fold(0u32, |acc, file| acc.saturating_add(file.deletions));
            ChangedModuleSummary {
                module_path,
                files,
                additions: mod_additions,
                deletions: mod_deletions,
            }
        })
        .collect();

    let changed_files_count = u32::try_from(delta_count).unwrap_or(u32::MAX);

    let span = tracing::Span::current();
    span.record("files_count", changed_files_count);
    span.record("modules_count", modules.len());
    span.record("additions", total_additions);
    span.record("deletions", total_deletions);

    Ok(TreeDiffSummary {
        modules,
        additions: total_additions,
        deletions: total_deletions,
        changed_files_count,
    })
}

fn map_delta_status(delta: Delta) -> FileChangeStatus {
    match delta {
        Delta::Added | Delta::Copied | Delta::Untracked => FileChangeStatus::Added,
        Delta::Deleted => FileChangeStatus::Deleted,
        Delta::Renamed => FileChangeStatus::Renamed,
        _ => FileChangeStatus::Modified,
    }
}

fn extract_delta_paths(
    delta: &git2::DiffDelta<'_>,
    status: FileChangeStatus,
) -> (String, Option<String>) {
    let old_file_path = delta
        .old_file()
        .path()
        .map(|p| p.to_string_lossy().replace('\\', "/"));
    let new_file_path = delta
        .new_file()
        .path()
        .map(|p| p.to_string_lossy().replace('\\', "/"));

    let path = match status {
        FileChangeStatus::Deleted => old_file_path.clone().or(new_file_path).unwrap_or_default(),
        _ => new_file_path
            .or_else(|| old_file_path.clone())
            .unwrap_or_default(),
    };

    let old_path = match status {
        FileChangeStatus::Renamed => old_file_path.filter(|old| old != &path),
        _ => None,
    };

    (path, old_path)
}

fn split_module_and_file(path: &str) -> (String, String) {
    let p = Path::new(path);
    let file_name = p
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string());
    let module_path = p
        .parent()
        .map(|parent| parent.to_string_lossy().replace('\\', "/"))
        .filter(|parent| !parent.is_empty())
        .unwrap_or_else(|| ".".to_string());
    (module_path, file_name)
}
