use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use git2::{
    Blob, Commit, Delta, DiffFindOptions, DiffOptions, ObjectType, Oid, Patch, Repository,
    RevparseMode, Tree,
};
use similar::{ChangeTag, TextDiff};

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

#[derive(Debug, Clone, Copy)]
enum ChangedBlob {
    Added(Oid),
    Deleted(Oid),
    Modified(Oid, Oid),
    ModeOnly,
}

/// Fast delta calculation for DAG snapshot rows.
/// Reuses cached `Tree`/`Blob` objects and diffs only changed blob pairs in memory,
/// avoiding per-commit `libgit2` config snapshots and `.gitattributes` lookups.
pub(crate) fn compute_commit_stats_fast<'repo>(
    repo: &'repo Repository,
    commit: &Commit<'repo>,
    parent_commit: Option<&Commit<'repo>>,
    tree_cache: &mut HashMap<Oid, Tree<'repo>>,
    blob_cache: &mut HashMap<Oid, Blob<'repo>>,
) -> Result<CommitDeltaStats, AppError> {
    const MAX_FILES_FOR_LINE_STATS: usize = 64;
    const MAX_BLOB_BYTES_FOR_SNAPSHOT: usize = 256 * 1024;
    const MAX_BLOB_CACHE_ENTRIES: usize = 128;

    let new_tree_oid = commit.tree_id();
    let old_tree_oid = parent_commit.map(Commit::tree_id);

    if old_tree_oid == Some(new_tree_oid) {
        return Ok(CommitDeltaStats::default());
    }

    let mut changed_blobs = Vec::new();
    collect_tree_deltas_cached(
        repo,
        old_tree_oid,
        Some(new_tree_oid),
        tree_cache,
        &mut changed_blobs,
    )?;

    let changed_files_count = u32::try_from(changed_blobs.len()).unwrap_or(u32::MAX);
    if changed_blobs.is_empty() || changed_blobs.len() > MAX_FILES_FOR_LINE_STATS {
        return Ok(CommitDeltaStats {
            additions: 0,
            deletions: 0,
            changed_files_count,
        });
    }

    let mut additions = 0u32;
    let mut deletions = 0u32;

    for item in changed_blobs {
        if blob_cache.len() >= MAX_BLOB_CACHE_ENTRIES {
            blob_cache.clear();
        }
        match item {
            ChangedBlob::Added(new_oid) => {
                ensure_blob_cached(repo, blob_cache, new_oid)?;
                let bytes = blob_cache[&new_oid].content();
                if bytes.len() <= MAX_BLOB_BYTES_FOR_SNAPSHOT && !is_binary_bytes(bytes) {
                    additions = additions.saturating_add(count_lines(bytes));
                }
            }
            ChangedBlob::Deleted(old_oid) => {
                ensure_blob_cached(repo, blob_cache, old_oid)?;
                let bytes = blob_cache[&old_oid].content();
                if bytes.len() <= MAX_BLOB_BYTES_FOR_SNAPSHOT && !is_binary_bytes(bytes) {
                    deletions = deletions.saturating_add(count_lines(bytes));
                }
            }
            ChangedBlob::Modified(old_oid, new_oid) => {
                ensure_blob_cached(repo, blob_cache, old_oid)?;
                ensure_blob_cached(repo, blob_cache, new_oid)?;
                let old_bytes = blob_cache[&old_oid].content();
                let new_bytes = blob_cache[&new_oid].content();
                if old_bytes.len() <= MAX_BLOB_BYTES_FOR_SNAPSHOT
                    && new_bytes.len() <= MAX_BLOB_BYTES_FOR_SNAPSHOT
                    && !is_binary_bytes(old_bytes)
                    && !is_binary_bytes(new_bytes)
                {
                    let (adds, dels) = diff_line_counts(old_bytes, new_bytes);
                    additions = additions.saturating_add(adds);
                    deletions = deletions.saturating_add(dels);
                }
            }
            ChangedBlob::ModeOnly => {}
        }
    }

    Ok(CommitDeltaStats {
        additions,
        deletions,
        changed_files_count,
    })
}

fn ensure_blob_cached<'repo>(
    repo: &'repo Repository,
    blob_cache: &mut HashMap<Oid, Blob<'repo>>,
    blob_oid: Oid,
) -> Result<(), AppError> {
    if let std::collections::hash_map::Entry::Vacant(entry) = blob_cache.entry(blob_oid) {
        let blob = repo
            .find_blob(blob_oid)
            .map_err(|err| AppError::GitError(err.to_string()))?;
        entry.insert(blob);
    }
    Ok(())
}

fn ensure_tree_cached<'repo>(
    repo: &'repo Repository,
    tree_cache: &mut HashMap<Oid, Tree<'repo>>,
    tree_oid: Oid,
) -> Result<(), AppError> {
    if let std::collections::hash_map::Entry::Vacant(entry) = tree_cache.entry(tree_oid) {
        let tree = repo
            .find_tree(tree_oid)
            .map_err(|err| AppError::GitError(err.to_string()))?;
        entry.insert(tree);
    }
    Ok(())
}

fn collect_tree_deltas_cached<'repo>(
    repo: &'repo Repository,
    old_tree_oid: Option<Oid>,
    new_tree_oid: Option<Oid>,
    tree_cache: &mut HashMap<Oid, Tree<'repo>>,
    out: &mut Vec<ChangedBlob>,
) -> Result<(), AppError> {
    if old_tree_oid == new_tree_oid {
        return Ok(());
    }

    if let Some(old_oid) = old_tree_oid {
        ensure_tree_cached(repo, tree_cache, old_oid)?;
    }
    if let Some(new_oid) = new_tree_oid {
        ensure_tree_cached(repo, tree_cache, new_oid)?;
    }

    let mut sub_pairs: Vec<(Option<Oid>, Option<Oid>)> = Vec::new();
    let mut added_subtrees: Vec<Oid> = Vec::new();
    let mut deleted_subtrees: Vec<Oid> = Vec::new();

    {
        let old_tree = old_tree_oid.map(|oid| &tree_cache[&oid]);
        let new_tree = new_tree_oid.map(|oid| &tree_cache[&oid]);

        match (old_tree, new_tree) {
            (Some(old_t), Some(new_t)) => {
                for new_entry in new_t.iter() {
                    let name = new_entry.name_bytes();
                    let new_kind = new_entry.kind();
                    if new_kind == Some(ObjectType::Commit) {
                        continue;
                    }

                    match old_t.get_name_bytes(name) {
                        None => match new_kind {
                            Some(ObjectType::Blob) => out.push(ChangedBlob::Added(new_entry.id())),
                            Some(ObjectType::Tree) => added_subtrees.push(new_entry.id()),
                            _ => {}
                        },
                        Some(old_entry) => {
                            let old_kind = old_entry.kind();
                            if old_kind == Some(ObjectType::Commit) {
                                continue;
                            }
                            if old_entry.id() == new_entry.id()
                                && old_entry.filemode() == new_entry.filemode()
                            {
                                continue;
                            }

                            match (old_kind, new_kind) {
                                (Some(ObjectType::Tree), Some(ObjectType::Tree)) => {
                                    if old_entry.id() != new_entry.id() {
                                        sub_pairs
                                            .push((Some(old_entry.id()), Some(new_entry.id())));
                                    }
                                }
                                (Some(ObjectType::Blob), Some(ObjectType::Blob)) => {
                                    if old_entry.id() == new_entry.id() {
                                        out.push(ChangedBlob::ModeOnly);
                                    } else {
                                        out.push(ChangedBlob::Modified(
                                            old_entry.id(),
                                            new_entry.id(),
                                        ));
                                    }
                                }
                                _ => {
                                    match old_kind {
                                        Some(ObjectType::Blob) => {
                                            out.push(ChangedBlob::Deleted(old_entry.id()))
                                        }
                                        Some(ObjectType::Tree) => {
                                            deleted_subtrees.push(old_entry.id())
                                        }
                                        _ => {}
                                    }
                                    match new_kind {
                                        Some(ObjectType::Blob) => {
                                            out.push(ChangedBlob::Added(new_entry.id()))
                                        }
                                        Some(ObjectType::Tree) => {
                                            added_subtrees.push(new_entry.id())
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }
                }

                for old_entry in old_t.iter() {
                    let old_kind = old_entry.kind();
                    if old_kind == Some(ObjectType::Commit) {
                        continue;
                    }
                    if new_t.get_name_bytes(old_entry.name_bytes()).is_none() {
                        match old_kind {
                            Some(ObjectType::Blob) => {
                                out.push(ChangedBlob::Deleted(old_entry.id()))
                            }
                            Some(ObjectType::Tree) => deleted_subtrees.push(old_entry.id()),
                            _ => {}
                        }
                    }
                }
            }
            (None, Some(new_t)) => {
                for entry in new_t.iter() {
                    match entry.kind() {
                        Some(ObjectType::Blob) => out.push(ChangedBlob::Added(entry.id())),
                        Some(ObjectType::Tree) => added_subtrees.push(entry.id()),
                        _ => {}
                    }
                }
            }
            (Some(old_t), None) => {
                for entry in old_t.iter() {
                    match entry.kind() {
                        Some(ObjectType::Blob) => out.push(ChangedBlob::Deleted(entry.id())),
                        Some(ObjectType::Tree) => deleted_subtrees.push(entry.id()),
                        _ => {}
                    }
                }
            }
            (None, None) => {}
        }
    }

    for tree_oid in added_subtrees {
        collect_tree_deltas_cached(repo, None, Some(tree_oid), tree_cache, out)?;
    }
    for tree_oid in deleted_subtrees {
        collect_tree_deltas_cached(repo, Some(tree_oid), None, tree_cache, out)?;
    }
    for (sub_old, sub_new) in sub_pairs {
        collect_tree_deltas_cached(repo, sub_old, sub_new, tree_cache, out)?;
    }

    Ok(())
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|&b| b == 0)
}

fn count_lines(bytes: &[u8]) -> u32 {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
    let total = newlines + usize::from(!bytes.ends_with(b"\n"));
    u32::try_from(total).unwrap_or(u32::MAX)
}

fn diff_line_counts(old_bytes: &[u8], new_bytes: &[u8]) -> (u32, u32) {
    if old_bytes == new_bytes {
        return (0, 0);
    }

    let min_len = old_bytes.len().min(new_bytes.len());
    let first_diff = old_bytes[..min_len]
        .iter()
        .zip(&new_bytes[..min_len])
        .position(|(a, b)| a != b)
        .unwrap_or(min_len);

    // Snap common prefix back to the start of the differing line.
    let prefix_end = old_bytes[..first_diff]
        .iter()
        .rposition(|&b| b == b'\n')
        .map_or(0, |pos| pos + 1);

    let old_rem = &old_bytes[prefix_end..];
    let new_rem = &new_bytes[prefix_end..];

    let max_suffix = old_rem.len().min(new_rem.len());
    let raw_suffix = old_rem
        .iter()
        .rev()
        .zip(new_rem.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a == b)
        .count();

    let suffix_len = if raw_suffix == 0 {
        0
    } else {
        let old_at_boundary =
            raw_suffix == old_rem.len() || old_rem[old_rem.len() - raw_suffix - 1] == b'\n';
        let new_at_boundary =
            raw_suffix == new_rem.len() || new_rem[new_rem.len() - raw_suffix - 1] == b'\n';
        if old_at_boundary && new_at_boundary {
            raw_suffix
        } else {
            let tail = &old_rem[old_rem.len() - raw_suffix..];
            tail.iter()
                .position(|&b| b == b'\n')
                .map_or(0, |nl_pos| raw_suffix - (nl_pos + 1))
        }
    };

    let old_mid = &old_rem[..old_rem.len() - suffix_len];
    let new_mid = &new_rem[..new_rem.len() - suffix_len];

    if old_mid.is_empty() {
        return (count_lines(new_mid), 0);
    }
    if new_mid.is_empty() {
        return (0, count_lines(old_mid));
    }

    let old_str = String::from_utf8_lossy(old_mid);
    let new_str = String::from_utf8_lossy(new_mid);
    let diff = TextDiff::from_lines(&*old_str, &*new_str);
    let mut adds = 0u32;
    let mut dels = 0u32;
    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Insert => adds = adds.saturating_add(1),
            ChangeTag::Delete => dels = dels.saturating_add(1),
            ChangeTag::Equal => {}
        }
    }
    (adds, dels)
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
