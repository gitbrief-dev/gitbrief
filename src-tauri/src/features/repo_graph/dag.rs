use std::collections::{HashMap, HashSet};

use git2::{Commit, Oid, Repository, Sort};

use crate::contracts::{AppError, CommitNode, RefItem};
use crate::features::repo_graph::stats::{compute_commit_stats_fast, CommitDeltaStats};

/// Walk commits in topological + timestamp descending order up to `limit`.
#[tracing::instrument(
    skip_all,
    fields(
        limit = limit,
        roots_count = walk_roots.len(),
        commits_count = tracing::field::Empty,
        has_more = tracing::field::Empty,
        total_changed_files = tracing::field::Empty,
        tree_cache_size = tracing::field::Empty
    )
)]
pub(crate) fn walk_dag_commits(
    repo: &Repository,
    walk_roots: &[Oid],
    limit: u32,
) -> Result<(Vec<CommitNode>, bool), AppError> {
    if walk_roots.is_empty() {
        let span = tracing::Span::current();
        span.record("commits_count", 0usize);
        span.record("has_more", false);
        span.record("total_changed_files", 0u64);
        span.record("tree_cache_size", 0usize);
        return Ok((Vec::new(), false));
    }

    let mut walk = repo
        .revwalk()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::TIME)
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut seen_roots = HashSet::with_capacity(walk_roots.len());
    for &oid in walk_roots {
        if seen_roots.insert(oid) {
            walk.push(oid)
                .map_err(|err| AppError::GitError(err.to_string()))?;
        }
    }

    let max_items = limit as usize;
    let mut commits = Vec::with_capacity(max_items.min(1024));
    let mut tree_cache = HashMap::with_capacity(max_items.min(1024) * 3 + 16);
    let mut blob_cache = HashMap::with_capacity(128);
    let mut pending_commits: HashMap<Oid, Commit<'_>> = HashMap::with_capacity(32);
    let mut has_more = false;
    let mut total_changed_files = 0u64;

    for oid_result in walk {
        let oid = oid_result.map_err(|err| AppError::GitError(err.to_string()))?;
        if commits.len() >= max_items {
            has_more = true;
            break;
        }

        let commit = match pending_commits.remove(&oid) {
            Some(cached) => cached,
            None => repo
                .find_commit(oid)
                .map_err(|err| AppError::GitError(err.to_string()))?,
        };
        let parent_commit = if commit.parent_count() > 0 {
            let p0_oid = commit
                .parent_id(0)
                .map_err(|err| AppError::GitError(err.to_string()))?;
            let p0 = match pending_commits.entry(p0_oid) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let p0 = repo
                        .find_commit(p0_oid)
                        .map_err(|err| AppError::GitError(err.to_string()))?;
                    entry.insert(p0)
                }
            };
            Some(&*p0)
        } else {
            None
        };

        let stats = compute_commit_stats_fast(
            repo,
            &commit,
            parent_commit,
            &mut tree_cache,
            &mut blob_cache,
        )?;
        total_changed_files += u64::from(stats.changed_files_count);
        commits.push(build_commit_node(&commit, stats, Vec::new(), 0));
    }

    let span = tracing::Span::current();
    span.record("commits_count", commits.len());
    span.record("has_more", has_more);
    span.record("total_changed_files", total_changed_files);
    span.record("tree_cache_size", tree_cache.len());

    Ok((commits, has_more))
}

/// Assign deterministic branch lanes across a topologically sorted commit list.
#[tracing::instrument(
    skip_all,
    fields(
        commits_count = commits.len(),
        max_lane = tracing::field::Empty
    )
)]
pub(crate) fn assign_lanes(commits: &mut [CommitNode]) -> HashMap<String, u32> {
    let mut active_lanes: Vec<Option<String>> = Vec::new();
    let mut oid_to_lane = HashMap::with_capacity(commits.len());
    let mut max_lane = 0u32;

    for commit in commits.iter_mut() {
        let lane_idx = claim_commit_lane(&mut active_lanes, &commit.oid);
        let lane = u32::try_from(lane_idx).unwrap_or(u32::MAX);
        commit.lane = lane;
        if lane > max_lane {
            max_lane = lane;
        }

        reserve_parent_lanes(&mut active_lanes, lane_idx, &commit.parent_oids);
        oid_to_lane.insert(commit.oid.clone(), lane);
    }

    tracing::Span::current().record("max_lane", max_lane);
    oid_to_lane
}

fn claim_commit_lane(active_lanes: &mut Vec<Option<String>>, oid: &str) -> usize {
    let mut first_match: Option<usize> = None;

    for (idx, slot) in active_lanes.iter_mut().enumerate() {
        if slot.as_deref() == Some(oid) {
            if first_match.is_none() {
                first_match = Some(idx);
            }
            *slot = None;
        }
    }

    if let Some(idx) = first_match {
        return idx;
    }

    if let Some(free_idx) = active_lanes.iter().position(Option::is_none) {
        return free_idx;
    }

    active_lanes.push(None);
    active_lanes.len() - 1
}

fn reserve_parent_lanes(
    active_lanes: &mut Vec<Option<String>>,
    commit_lane: usize,
    parent_oids: &[String],
) {
    if let Some(first_parent) = parent_oids.first() {
        // Keep the first-parent line on the same lane until that parent node is visited.
        active_lanes[commit_lane] = Some(first_parent.clone());
    }

    for merge_parent in parent_oids.iter().skip(1) {
        let already_tracked = active_lanes
            .iter()
            .any(|slot| slot.as_deref() == Some(merge_parent.as_str()));
        if already_tracked {
            continue;
        }

        if let Some(free_slot) = active_lanes.iter_mut().find(|slot| slot.is_none()) {
            *free_slot = Some(merge_parent.clone());
        } else {
            active_lanes.push(Some(merge_parent.clone()));
        }
    }
}

pub(crate) fn build_commit_node(
    commit: &Commit<'_>,
    stats: CommitDeltaStats,
    refs: Vec<RefItem>,
    lane: u32,
) -> CommitNode {
    let oid = commit.id().to_string();
    let short_oid = oid.chars().take(7).collect();
    let message_subject = commit
        .summary()
        .ok()
        .flatten()
        .unwrap_or("")
        .trim_end_matches(['\r', '\n'])
        .to_string();
    let message_body = commit
        .body()
        .ok()
        .flatten()
        .unwrap_or("")
        .trim()
        .to_string();

    let author = commit.author();
    let author_name = author.name().unwrap_or("Unknown").to_string();
    let author_email = author.email().unwrap_or("").to_string();
    let committed_at = format_unix_utc(commit.time().seconds());
    let parent_oids = commit.parent_ids().map(|id| id.to_string()).collect();

    CommitNode {
        oid,
        short_oid,
        message_subject,
        message_body,
        author_name,
        author_email,
        committed_at,
        parent_oids,
        refs,
        lane,
        additions: stats.additions,
        deletions: stats.deletions,
        changed_files_count: stats.changed_files_count,
    }
}

/// Convert Unix epoch seconds into an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub(crate) fn format_unix_utc(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let rem = seconds.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}
