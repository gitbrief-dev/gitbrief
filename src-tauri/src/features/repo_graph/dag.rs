use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::process::Stdio;
use std::time::{Duration, Instant};

use git2::{Commit, Oid, Repository, Sort};

use crate::contracts::{AppError, CommitNode, RefItem};
use crate::features::repo_graph::stats::{compute_commit_stats_fast, CommitDeltaStats};
use crate::git_env::git_command;

const GUARANTEED_STATS_COMMITS: usize = 32;
const STATS_TIME_BUDGET: Duration = Duration::from_millis(50);

pub(crate) fn has_commit_graph(repo: &Repository) -> bool {
    let info_dir = repo.path().join("objects").join("info");
    info_dir.join("commit-graph").is_file() || info_dir.join("commit-graphs").is_dir()
}

/// Walk commits in topological + timestamp descending order up to `limit`.
#[tracing::instrument(
    skip_all,
    fields(
        limit = limit,
        roots_count = walk_roots.len(),
        via_commit_graph = tracing::field::Empty,
        commits_count = tracing::field::Empty,
        has_more = tracing::field::Empty,
        stats_computed_commits = tracing::field::Empty,
        stats_skipped_commits = tracing::field::Empty,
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
        span.record("via_commit_graph", false);
        span.record("commits_count", 0usize);
        span.record("has_more", false);
        span.record("stats_computed_commits", 0usize);
        span.record("stats_skipped_commits", 0usize);
        span.record("total_changed_files", 0u64);
        span.record("tree_cache_size", 0usize);
        return Ok((Vec::new(), false));
    }

    if limit > 0 && has_commit_graph(repo) {
        if let Some((
            commits,
            has_more,
            stats_computed,
            stats_skipped,
            total_files,
            tree_cache_len,
        )) = walk_dag_commits_via_git_log(repo, walk_roots, limit)?
        {
            let span = tracing::Span::current();
            span.record("via_commit_graph", true);
            span.record("commits_count", commits.len());
            span.record("has_more", has_more);
            span.record("stats_computed_commits", stats_computed);
            span.record("stats_skipped_commits", stats_skipped);
            span.record("total_changed_files", total_files);
            span.record("tree_cache_size", tree_cache_len);
            return Ok((commits, has_more));
        }
    }

    tracing::Span::current().record("via_commit_graph", false);
    walk_dag_commits_revwalk(repo, walk_roots, limit)
}

type DagWalkOutput = (Vec<CommitNode>, bool, usize, usize, u64, usize);

pub(crate) fn walk_dag_commits_via_git_log(
    repo: &Repository,
    walk_roots: &[Oid],
    limit: u32,
) -> Result<Option<DagWalkOutput>, AppError> {
    let max_items = limit as usize;
    let max_fetch = max_items.saturating_add(1);

    let mut seen_roots = HashSet::with_capacity(walk_roots.len());
    let mut stdin_payload = String::with_capacity(walk_roots.len() * 42);
    for &oid in walk_roots {
        if seen_roots.insert(oid) {
            stdin_payload.push_str(&oid.to_string());
            stdin_payload.push('\n');
        }
    }
    if stdin_payload.is_empty() {
        return Ok(Some((Vec::new(), false, 0, 0, 0, 0)));
    }

    let mut cmd = git_command();
    cmd.arg("--git-dir")
        .arg(repo.path())
        .args([
            "log",
            "--stdin",
            "--date-order",
            "--max-count",
            &max_fetch.to_string(),
            "-z",
            "--format=%H%x1f%P%x1f%at%x1f%an%x1f%ae%x1f%s",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        return Ok(None);
    };
    if let Some(mut stdin) = child.stdin.take() {
        if stdin.write_all(stdin_payload.as_bytes()).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
    }
    let Ok(output) = child.wait_with_output() else {
        return Ok(None);
    };
    if !output.status.success() {
        return Ok(None);
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    let mut records: Vec<&str> = raw.split('\0').filter(|s| !s.is_empty()).collect();
    let has_more = records.len() > max_items;
    if has_more {
        records.truncate(max_items);
    }

    let mut commits = Vec::with_capacity(records.len());
    let mut tree_cache = HashMap::with_capacity(GUARANTEED_STATS_COMMITS * 3 + 16);
    let mut blob_cache = HashMap::with_capacity(128);
    let mut commit_cache: HashMap<Oid, Commit<'_>> = HashMap::with_capacity(64);
    let mut stats_computed_commits = 0usize;
    let mut stats_skipped_commits = 0usize;
    let mut total_changed_files = 0u64;
    let mut budget_exhausted = false;
    let stats_started = Instant::now();

    for record in records {
        let mut parts = record.splitn(6, '\x1f');
        let (Some(oid_str), Some(parents_str), Some(at_str), Some(an), Some(ae), Some(subj)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Ok(None);
        };

        let oid_trimmed = oid_str.trim();
        let Ok(commit_oid) = Oid::from_str(oid_trimmed) else {
            return Ok(None);
        };
        let parent_oids: Vec<String> = parents_str.split_whitespace().map(str::to_string).collect();

        if !budget_exhausted
            && stats_computed_commits >= GUARANTEED_STATS_COMMITS
            && stats_started.elapsed() >= STATS_TIME_BUDGET
        {
            budget_exhausted = true;
            commit_cache.clear();
            blob_cache.clear();
        }

        let stats = if !budget_exhausted {
            let commit = match commit_cache.remove(&commit_oid) {
                Some(c) => c,
                None => repo
                    .find_commit(commit_oid)
                    .map_err(|err| AppError::GitError(err.to_string()))?,
            };
            let parent_commit = if let Some(first_parent) = parent_oids.first() {
                let p0_oid = Oid::from_str(first_parent)
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                let p0 = match commit_cache.entry(p0_oid) {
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

            let computed = compute_commit_stats_fast(
                repo,
                &commit,
                parent_commit,
                &mut tree_cache,
                &mut blob_cache,
            )?;
            stats_computed_commits += 1;
            computed
        } else {
            stats_skipped_commits += 1;
            CommitDeltaStats::default()
        };

        total_changed_files += u64::from(stats.changed_files_count);
        let short_oid = oid_trimmed.chars().take(7).collect();
        let timestamp = at_str.trim().parse::<i64>().unwrap_or(0);
        let author_name = if an.is_empty() {
            "Unknown".to_string()
        } else {
            an.to_string()
        };

        commits.push(CommitNode {
            oid: oid_trimmed.to_string(),
            short_oid,
            message_subject: subj.trim_end_matches(['\r', '\n']).to_string(),
            // Commit bodies are loaded on demand via `get_commit_detail` to keep graph snapshots lean.
            message_body: String::new(),
            author_name,
            author_email: ae.to_string(),
            committed_at: format_unix_utc(timestamp),
            parent_oids,
            refs: Vec::new(),
            lane: 0,
            additions: stats.additions,
            deletions: stats.deletions,
            changed_files_count: stats.changed_files_count,
        });
    }

    Ok(Some((
        commits,
        has_more,
        stats_computed_commits,
        stats_skipped_commits,
        total_changed_files,
        tree_cache.len(),
    )))
}

pub(crate) fn walk_dag_commits_revwalk(
    repo: &Repository,
    walk_roots: &[Oid],
    limit: u32,
) -> Result<(Vec<CommitNode>, bool), AppError> {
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
    let mut stats_computed_commits = 0usize;
    let mut stats_skipped_commits = 0usize;
    let mut budget_exhausted = false;
    let stats_started = Instant::now();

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

        if !budget_exhausted
            && stats_computed_commits >= GUARANTEED_STATS_COMMITS
            && stats_started.elapsed() >= STATS_TIME_BUDGET
        {
            budget_exhausted = true;
            pending_commits.clear();
            blob_cache.clear();
        }

        let stats = if !budget_exhausted {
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

            let computed = compute_commit_stats_fast(
                repo,
                &commit,
                parent_commit,
                &mut tree_cache,
                &mut blob_cache,
            )?;
            stats_computed_commits += 1;
            computed
        } else {
            stats_skipped_commits += 1;
            CommitDeltaStats::default()
        };

        total_changed_files += u64::from(stats.changed_files_count);
        let mut node = build_commit_node(&commit, stats, Vec::new(), 0);
        // Commit bodies are loaded on demand via `get_commit_detail` to keep graph snapshots lean.
        node.message_body.clear();
        commits.push(node);
    }

    let span = tracing::Span::current();
    span.record("commits_count", commits.len());
    span.record("has_more", has_more);
    span.record("stats_computed_commits", stats_computed_commits);
    span.record("stats_skipped_commits", stats_skipped_commits);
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
