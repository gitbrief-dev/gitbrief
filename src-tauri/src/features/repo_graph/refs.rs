use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use git2::{BranchType, Oid, ReferenceType, Repository};

use crate::contracts::{AppError, RefItem, RefKind};
use crate::features::repo_graph::dag::format_unix_utc;
use crate::features::repo_graph::worktree::{dir_basename, parse_git_worktree_porcelain};

/// Collected repository references and root commit OIDs for DAG traversal.
pub(crate) struct CollectedRefs {
    pub items: Vec<RefItem>,
    pub walk_roots: Vec<Oid>,
}

/// Collect local branches, remote branches, tags, stashes, and worktrees as `RefItem`s.
#[tracing::instrument(
    skip_all,
    fields(
        refs_count = tracing::field::Empty,
        local_count = tracing::field::Empty,
        remote_count = tracing::field::Empty,
        tag_count = tracing::field::Empty,
        stash_count = tracing::field::Empty,
        worktree_count = tracing::field::Empty
    )
)]
pub(crate) fn collect_refs(
    repo: &mut Repository,
    repo_root: &Path,
) -> Result<CollectedRefs, AppError> {
    let head_ref_name = resolve_head_ref_name(repo);
    let default_branch_name = resolve_default_branch_name(repo);
    let head_oid = repo
        .head()
        .ok()
        .and_then(|head| head.peel_to_commit().ok())
        .map(|commit| commit.id());

    let mut items = Vec::new();
    let mut walk_roots = Vec::new();

    if let Some(oid) = head_oid {
        walk_roots.push(oid);
    }

    // Collect remote branches first so local branch `upstream_gone` checks use an O(1) lookup.
    let mut remote_ref_names = HashSet::new();
    let remote_count = collect_branches(
        repo,
        BranchType::Remote,
        None,
        default_branch_name.as_deref(),
        &mut remote_ref_names,
        &mut items,
        &mut walk_roots,
    )?;
    let local_count = collect_branches(
        repo,
        BranchType::Local,
        head_ref_name.as_deref(),
        default_branch_name.as_deref(),
        &mut remote_ref_names,
        &mut items,
        &mut walk_roots,
    )?;
    let tag_count = collect_tags(repo, &mut items, &mut walk_roots)?;
    let worktree_count = collect_worktrees(repo, repo_root, &mut items, &mut walk_roots)?;
    let stash_count = collect_stashes(repo, &mut items)?;

    sort_ref_items(&mut items);

    let span = tracing::Span::current();
    span.record("refs_count", items.len());
    span.record("local_count", local_count);
    span.record("remote_count", remote_count);
    span.record("tag_count", tag_count);
    span.record("stash_count", stash_count);
    span.record("worktree_count", worktree_count);

    Ok(CollectedRefs { items, walk_roots })
}

/// Collect only branches and tags pointing to `target_oid` without spawning worktree subprocesses.
#[tracing::instrument(skip_all, fields(refs_count = tracing::field::Empty))]
pub(crate) fn collect_refs_for_oid(
    repo: &Repository,
    target_oid: Oid,
) -> Result<Vec<RefItem>, AppError> {
    let head_ref_name = resolve_head_ref_name(repo);
    let default_branch_name = resolve_default_branch_name(repo);
    let committed_at = repo
        .find_commit(target_oid)
        .ok()
        .map(|c| format_unix_utc(c.time().seconds()));
    let mut items = Vec::new();

    let refs = repo
        .references()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    for entry in refs {
        let reference = entry.map_err(|err| AppError::GitError(err.to_string()))?;
        let Ok(full_name) = reference.name() else {
            continue;
        };

        if let Some(short) = full_name.strip_prefix("refs/heads/") {
            if reference.target() == Some(target_oid) {
                items.push(RefItem {
                    name: full_name.to_string(),
                    short_name: short.to_string(),
                    kind: RefKind::LocalBranch,
                    target_oid: target_oid.to_string(),
                    is_head: head_ref_name.as_deref() == Some(full_name),
                    lane_hint: None,
                    committed_at: committed_at.clone(),
                    is_default_branch: default_branch_name.as_deref() == Some(short),
                    upstream_gone: is_branch_upstream_gone_direct(repo, full_name),
                });
            }
        } else if let Some(short) = full_name.strip_prefix("refs/remotes/") {
            if reference.kind() != Some(ReferenceType::Symbolic)
                && reference.target() == Some(target_oid)
            {
                items.push(RefItem {
                    name: full_name.to_string(),
                    short_name: short.to_string(),
                    kind: RefKind::RemoteBranch,
                    target_oid: target_oid.to_string(),
                    is_head: false,
                    lane_hint: None,
                    committed_at: committed_at.clone(),
                    is_default_branch: is_remote_default_branch(
                        short,
                        default_branch_name.as_deref(),
                    ),
                    upstream_gone: false,
                });
            }
        } else if let Some(short) = full_name.strip_prefix("refs/tags/") {
            let matches_oid = if reference.target() == Some(target_oid) {
                true
            } else {
                reference
                    .peel_to_commit()
                    .map(|c| c.id() == target_oid)
                    .unwrap_or(false)
            };
            if matches_oid {
                items.push(RefItem {
                    name: full_name.to_string(),
                    short_name: short.to_string(),
                    kind: RefKind::Tag,
                    target_oid: target_oid.to_string(),
                    is_head: false,
                    lane_hint: None,
                    committed_at: committed_at.clone(),
                    is_default_branch: false,
                    upstream_gone: false,
                });
            }
        }
    }

    sort_ref_items(&mut items);
    tracing::Span::current().record("refs_count", items.len());
    Ok(items)
}

/// Populate `lane_hint` on collected refs and attach matching refs to each `CommitNode` OID.
#[tracing::instrument(skip_all, fields(refs_count = items.len(), commits_count = oid_to_lane.len()))]
pub(crate) fn bind_ref_lanes(
    repo: &Repository,
    items: &mut [RefItem],
    oid_to_lane: &HashMap<String, u32>,
) -> HashMap<String, Vec<RefItem>> {
    let mut by_oid: HashMap<String, Vec<RefItem>> = HashMap::new();

    for item in items.iter_mut() {
        if let Some(&lane) = oid_to_lane.get(&item.target_oid) {
            item.lane_hint = Some(lane);
        } else if item.kind == RefKind::Stash {
            item.lane_hint = resolve_stash_base_lane(repo, &item.target_oid, oid_to_lane);
        }

        by_oid
            .entry(item.target_oid.clone())
            .or_default()
            .push(item.clone());
    }

    for group in by_oid.values_mut() {
        sort_ref_items(group);
    }

    by_oid
}

fn resolve_stash_base_lane(
    repo: &Repository,
    stash_oid: &str,
    oid_to_lane: &HashMap<String, u32>,
) -> Option<u32> {
    let oid = Oid::from_str(stash_oid).ok()?;
    let commit = repo.find_commit(oid).ok()?;
    let base_oid = commit.parent_id(0).ok()?.to_string();
    oid_to_lane.get(&base_oid).copied()
}

fn resolve_head_ref_name(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    if head.is_branch() {
        head.name().ok().map(ToOwned::to_owned)
    } else {
        None
    }
}

pub(crate) fn resolve_default_branch_name(repo: &Repository) -> Option<String> {
    if let Ok(origin_head) = repo.find_reference("refs/remotes/origin/HEAD") {
        if let Ok(Some(target)) = origin_head.symbolic_target() {
            if let Some(name) = target.strip_prefix("refs/remotes/origin/") {
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
        }
    }
    for candidate in ["main", "master"] {
        if repo
            .find_reference(&format!("refs/heads/{candidate}"))
            .is_ok()
        {
            return Some(candidate.to_string());
        }
    }
    for candidate in ["main", "master"] {
        if repo
            .find_reference(&format!("refs/remotes/origin/{candidate}"))
            .is_ok()
        {
            return Some(candidate.to_string());
        }
    }
    None
}

fn is_remote_default_branch(short_name: &str, default_branch_name: Option<&str>) -> bool {
    let Some(default_name) = default_branch_name else {
        return false;
    };
    short_name
        .strip_prefix("origin/")
        .is_some_and(|rest| rest == default_name)
}

fn is_branch_upstream_gone(
    repo: &Repository,
    local_full_name: &str,
    remote_ref_names: &HashSet<String>,
) -> bool {
    let Ok(upstream_buf) = repo.branch_upstream_name(local_full_name) else {
        return false;
    };
    let Ok(upstream_ref) = upstream_buf.as_str() else {
        return false;
    };
    if upstream_ref.starts_with("refs/remotes/") {
        !remote_ref_names.contains(upstream_ref)
    } else {
        repo.find_reference(upstream_ref).is_err()
    }
}

fn is_branch_upstream_gone_direct(repo: &Repository, local_full_name: &str) -> bool {
    let Ok(upstream_buf) = repo.branch_upstream_name(local_full_name) else {
        return false;
    };
    let Ok(upstream_ref) = upstream_buf.as_str() else {
        return false;
    };
    repo.find_reference(upstream_ref).is_err()
}

fn collect_branches(
    repo: &Repository,
    branch_type: BranchType,
    head_ref_name: Option<&str>,
    default_branch_name: Option<&str>,
    remote_ref_names: &mut HashSet<String>,
    items: &mut Vec<RefItem>,
    walk_roots: &mut Vec<Oid>,
) -> Result<usize, AppError> {
    let kind = match branch_type {
        BranchType::Local => RefKind::LocalBranch,
        BranchType::Remote => RefKind::RemoteBranch,
    };

    let branches = repo
        .branches(Some(branch_type))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut count = 0usize;
    for entry in branches {
        let (branch, _) = entry.map_err(|err| AppError::GitError(err.to_string()))?;
        let reference = branch.get();
        if branch_type == BranchType::Remote && reference.kind() == Some(ReferenceType::Symbolic) {
            continue;
        }

        let Ok(full_name) = reference.name() else {
            continue;
        };
        let Ok(commit) = reference.peel_to_commit() else {
            continue;
        };
        let short_name = branch
            .name()
            .ok()
            .flatten()
            .unwrap_or(full_name)
            .to_string();

        if branch_type == BranchType::Remote {
            remote_ref_names.insert(full_name.to_string());
        }

        let target_oid = commit.id();
        let committed_at = Some(format_unix_utc(commit.time().seconds()));
        let is_default_branch = match branch_type {
            BranchType::Local => default_branch_name == Some(short_name.as_str()),
            BranchType::Remote => is_remote_default_branch(&short_name, default_branch_name),
        };
        let upstream_gone = match branch_type {
            BranchType::Local => is_branch_upstream_gone(repo, full_name, remote_ref_names),
            BranchType::Remote => false,
        };
        walk_roots.push(target_oid);

        items.push(RefItem {
            name: full_name.to_string(),
            short_name,
            kind,
            target_oid: target_oid.to_string(),
            is_head: head_ref_name == Some(full_name),
            lane_hint: None,
            committed_at,
            is_default_branch,
            upstream_gone,
        });
        count += 1;
    }

    Ok(count)
}

fn collect_tags(
    repo: &Repository,
    items: &mut Vec<RefItem>,
    walk_roots: &mut Vec<Oid>,
) -> Result<usize, AppError> {
    let refs = repo
        .references_glob("refs/tags/*")
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut count = 0usize;
    for entry in refs {
        let reference = entry.map_err(|err| AppError::GitError(err.to_string()))?;
        let Ok(full_name) = reference.name() else {
            continue;
        };
        let Ok(commit) = reference.peel_to_commit() else {
            continue;
        };
        let short_name = full_name
            .strip_prefix("refs/tags/")
            .unwrap_or(full_name)
            .to_string();
        let target_oid = commit.id();
        let committed_at = Some(format_unix_utc(commit.time().seconds()));
        walk_roots.push(target_oid);

        items.push(RefItem {
            name: full_name.to_string(),
            short_name,
            kind: RefKind::Tag,
            target_oid: target_oid.to_string(),
            is_head: false,
            lane_hint: None,
            committed_at,
            is_default_branch: false,
            upstream_gone: false,
        });
        count += 1;
    }

    Ok(count)
}

fn collect_stashes(repo: &mut Repository, items: &mut Vec<RefItem>) -> Result<usize, AppError> {
    let mut stashes = Vec::new();
    repo.stash_foreach(|index, _message, oid| {
        stashes.push((index, *oid));
        true
    })
    .map_err(|err| AppError::GitError(err.to_string()))?;

    let count = stashes.len();
    for (index, oid) in stashes {
        let committed_at = repo
            .find_commit(oid)
            .ok()
            .map(|c| format_unix_utc(c.time().seconds()));
        items.push(RefItem {
            name: format!("refs/stash@{{{index}}}"),
            short_name: format!("stash@{{{index}}}"),
            kind: RefKind::Stash,
            target_oid: oid.to_string(),
            is_head: false,
            lane_hint: None,
            committed_at,
            is_default_branch: false,
            upstream_gone: false,
        });
    }

    Ok(count)
}

#[tracing::instrument(skip_all, fields(worktree_count = tracing::field::Empty))]
fn collect_worktrees(
    repo: &Repository,
    repo_root: &Path,
    items: &mut Vec<RefItem>,
    walk_roots: &mut Vec<Oid>,
) -> Result<usize, AppError> {
    let canonical_root = repo_root
        .canonicalize()
        .unwrap_or_else(|_| repo_root.to_path_buf());
    let mut worktrees: BTreeMap<PathBuf, (String, Oid, Option<String>)> = BTreeMap::new();

    if let Ok(names) = repo.worktrees() {
        for idx in 0..names.len() {
            let Ok(Some(name)) = names.get(idx) else {
                continue;
            };
            let Ok(wt) = repo.find_worktree(name) else {
                continue;
            };
            if wt.is_prunable(None).unwrap_or(false) || !wt.path().exists() {
                continue;
            }
            let wt_path = wt
                .path()
                .canonicalize()
                .unwrap_or_else(|_| wt.path().to_path_buf());
            if let Ok(wt_repo) = Repository::open(&wt_path) {
                if let Ok(head) = wt_repo.head() {
                    if let Ok(commit) = head.peel_to_commit() {
                        let short_name = dir_basename(&wt_path, name);
                        let committed_at = Some(format_unix_utc(commit.time().seconds()));
                        worktrees.insert(wt_path, (short_name, commit.id(), committed_at));
                    }
                }
            }
        }
    }

    // Supplement with `git worktree list --porcelain` only when linked worktrees exist
    // (or the repository itself is a linked worktree), avoiding subprocess spawn on normal repos.
    if !worktrees.is_empty() || repo.is_worktree() {
        if let Ok(entries) = parse_git_worktree_porcelain(&canonical_root) {
            for entry in entries {
                if entry.is_bare || entry.is_prunable || !entry.path.exists() {
                    continue;
                }
                let Some(head_oid) = entry.head_oid else {
                    continue;
                };
                let wt_path = entry
                    .path
                    .canonicalize()
                    .unwrap_or_else(|_| entry.path.clone());
                worktrees.entry(wt_path.clone()).or_insert_with(|| {
                    let fallback = wt_path.to_string_lossy().into_owned();
                    let committed_at = repo
                        .find_commit(head_oid)
                        .ok()
                        .map(|c| format_unix_utc(c.time().seconds()));
                    (dir_basename(&wt_path, &fallback), head_oid, committed_at)
                });
            }
        }
    }

    // Only surface worktree refs when linked worktrees actually exist (or current repo is a linked worktree).
    if worktrees.len() <= 1 && !repo.is_worktree() {
        tracing::Span::current().record("worktree_count", 0usize);
        return Ok(0);
    }

    let mut count = 0usize;
    for (wt_path, (short_name, oid, committed_at)) in worktrees {
        walk_roots.push(oid);
        items.push(RefItem {
            name: wt_path.to_string_lossy().into_owned(),
            short_name,
            kind: RefKind::Worktree,
            target_oid: oid.to_string(),
            is_head: wt_path == canonical_root,
            lane_hint: None,
            committed_at,
            is_default_branch: false,
            upstream_gone: false,
        });
        count += 1;
    }

    tracing::Span::current().record("worktree_count", count);
    Ok(count)
}

fn ref_kind_rank(kind: RefKind) -> u8 {
    match kind {
        RefKind::LocalBranch => 0,
        RefKind::Worktree => 1,
        RefKind::RemoteBranch => 2,
        RefKind::Tag => 3,
        RefKind::Stash => 4,
    }
}

fn primary_branch_rank(item: &RefItem) -> u8 {
    if item.is_default_branch {
        0
    } else if matches!(item.short_name.as_str(), "main" | "master" | "develop") {
        1
    } else {
        2
    }
}

fn parse_stash_index(item: &RefItem) -> u32 {
    let source = if item.name.contains("stash@{") {
        item.name.as_str()
    } else {
        item.short_name.as_str()
    };
    source
        .split_once("stash@{")
        .and_then(|(_, rest)| rest.split_once('}'))
        .and_then(|(digits, _)| digits.parse::<u32>().ok())
        .unwrap_or(u32::MAX)
}

pub(crate) fn sort_ref_items(items: &mut [RefItem]) {
    items.sort_by(|a, b| {
        (!a.is_head)
            .cmp(&(!b.is_head))
            .then_with(|| ref_kind_rank(a.kind).cmp(&ref_kind_rank(b.kind)))
            .then_with(|| match a.kind {
                RefKind::LocalBranch => primary_branch_rank(a)
                    .cmp(&primary_branch_rank(b))
                    .then_with(|| b.committed_at.cmp(&a.committed_at))
                    .then_with(|| a.short_name.cmp(&b.short_name))
                    .then_with(|| a.name.cmp(&b.name)),
                RefKind::RemoteBranch => b
                    .committed_at
                    .cmp(&a.committed_at)
                    .then_with(|| (!a.is_default_branch).cmp(&(!b.is_default_branch)))
                    .then_with(|| a.short_name.cmp(&b.short_name))
                    .then_with(|| a.name.cmp(&b.name)),
                RefKind::Tag => b
                    .committed_at
                    .cmp(&a.committed_at)
                    .then_with(|| b.short_name.cmp(&a.short_name))
                    .then_with(|| a.name.cmp(&b.name)),
                RefKind::Stash => parse_stash_index(a)
                    .cmp(&parse_stash_index(b))
                    .then_with(|| b.committed_at.cmp(&a.committed_at)),
                RefKind::Worktree => b
                    .committed_at
                    .cmp(&a.committed_at)
                    .then_with(|| a.short_name.cmp(&b.short_name))
                    .then_with(|| a.name.cmp(&b.name)),
            })
    });
}
