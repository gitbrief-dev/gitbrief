use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use git2::{BranchType, Reference, Repository};
use serde::Deserialize;

use crate::contracts::{
    AppError, BranchCleanupCategory, BranchProtectionReason, CleanupBranchEntry,
    CleanupProtectionPolicy, CleanupSkippedItem, CleanupStashEntry, DefaultBranchSource,
    DeleteLocalBranchesRequest, DeleteLocalBranchesResult, DropStashesRequest, DropStashesResult,
    ProtectionRuleSource, PruneRemoteRefsResult, RepoCleanupScanResult, StaleRemoteRefEntry,
};
use crate::features::repo_graph::dag::format_unix_utc;
use crate::features::repo_graph::discover_repository;
use crate::features::repo_graph::git_cmd::{
    run_git, DEFAULT_GIT_LOCAL_TIMEOUT, DEFAULT_GIT_NETWORK_TIMEOUT,
};
use crate::features::repo_graph::working_tree::{ensure_not_bare, resolve_remote_info};
use crate::features::repo_graph::worktree::{
    list_worktrees_impl, normalize_worktree_path, parse_git_worktree_porcelain,
};
use crate::git_env::strip_git_local_env;

pub(crate) const DEFAULT_STALE_DAYS: u32 = 30;
const MIN_STALE_DAYS: u32 = 1;
const MAX_STALE_DAYS: u32 = 3650;
const GH_PROTECTION_TIMEOUT: Duration = Duration::from_secs(6);
const REMOTE_PRUNE_DRY_RUN_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RULESET_DETAIL_FETCHES: usize = 5;

pub(crate) const FALLBACK_PROTECTED_PATTERNS: &[&str] = &["main", "master", "develop", "release/*"];

const FALLBACK_PROTECTION_NOTICE: &str =
    "GitHub の保護ブランチ設定を取得できなかったため、既定の保護ルール (main / master / develop / release/*) を適用しています";

#[derive(Debug, Clone)]
struct RulesetRule {
    include: Vec<String>,
    exclude: Vec<String>,
}

#[derive(Debug, Clone)]
struct ResolvedProtectionRules {
    policy: CleanupProtectionPolicy,
    exact_or_glob_patterns: Vec<String>,
    ruleset_rules: Vec<RulesetRule>,
}

#[derive(Debug, Clone)]
pub(crate) struct BranchProtectionGuard {
    head_branch: Option<String>,
    worktree_branches: HashMap<String, String>,
    resolved: ResolvedProtectionRules,
}

#[derive(Debug, Clone)]
struct RawLocalBranch {
    name: String,
    target_oid: String,
    committer_unix: i64,
    upstream: Option<String>,
    is_gone: bool,
    is_head_marker: bool,
    subject: String,
}

#[derive(Debug, Clone)]
struct GhProtectionFetch {
    default_branch: Option<String>,
    protected_patterns: Vec<String>,
    ruleset_rules: Vec<RulesetRule>,
    branches_api_succeeded: bool,
    rulesets_api_succeeded: bool,
}

#[derive(Debug, Deserialize)]
struct GhProtectedBranchItem {
    name: String,
}

#[derive(Debug, Deserialize)]
struct GhRulesetItem {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    enforcement: Option<String>,
    #[serde(default)]
    conditions: Option<GhRulesetConditions>,
    #[serde(default)]
    rules: Option<Vec<GhRulesetRuleEntry>>,
}

#[derive(Debug, Deserialize)]
struct GhRulesetConditions {
    #[serde(default)]
    ref_name: Option<GhRulesetRefName>,
}

#[derive(Debug, Deserialize)]
struct GhRulesetRefName {
    #[serde(default)]
    include: Vec<String>,
    #[serde(default)]
    exclude: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct GhRulesetRuleEntry {
    #[serde(rename = "type", default)]
    rule_type: String,
}

#[derive(Debug, Deserialize)]
struct GhRepoViewDefaultBranch {
    #[serde(rename = "defaultBranchRef")]
    default_branch_ref: Option<GhBranchRefName>,
}

#[derive(Debug, Deserialize)]
struct GhBranchRefName {
    name: String,
}

impl BranchProtectionGuard {
    pub(crate) fn load(repo: &Repository, repo_root: &Path) -> Result<Self, AppError> {
        let head_branch = current_head_branch(repo);
        let worktree_branches = collect_active_worktree_branches(repo_root, true)?;
        let (remote_name, remote_url) = resolve_remote_info(repo);
        let local_default = resolve_local_default_branch(repo, remote_name.as_deref());
        let gh_fetch = fetch_github_protection_if_applicable(
            repo_root,
            remote_url.as_deref(),
            local_default.is_none(),
        );
        let resolved =
            resolve_protection_rules(repo, head_branch.as_deref(), local_default, gh_fetch);
        Ok(Self {
            head_branch,
            worktree_branches,
            resolved,
        })
    }

    pub(crate) fn policy(&self) -> &CleanupProtectionPolicy {
        &self.resolved.policy
    }

    pub(crate) fn default_branch(&self) -> Option<&str> {
        self.resolved.policy.default_branch.as_deref()
    }

    pub(crate) fn worktree_path_for(&self, branch_name: &str) -> Option<&str> {
        self.worktree_branches.get(branch_name).map(String::as_str)
    }

    pub(crate) fn protection_reasons(&self, branch_name: &str) -> Vec<BranchProtectionReason> {
        let mut reasons = Vec::new();
        if self.head_branch.as_deref() == Some(branch_name) {
            reasons.push(BranchProtectionReason::CurrentHead);
        }
        if self.resolved.policy.default_branch.as_deref() == Some(branch_name) {
            reasons.push(BranchProtectionReason::DefaultBranch);
        }
        if self.resolved.matches_protected_rule(branch_name) {
            reasons.push(BranchProtectionReason::ProtectedRule);
        }
        if self.worktree_branches.contains_key(branch_name) {
            reasons.push(BranchProtectionReason::ActiveWorktree);
        }
        reasons
    }
    /// Validates and enforces protection guards for a single branch using this preloaded guard.
    pub(crate) fn ensure_deletable(&self, branch_name: &str) -> Result<String, AppError> {
        let validated = validate_local_branch_name(branch_name)?;
        let reasons = self.protection_reasons(&validated);
        if !reasons.is_empty() {
            let summary = format_protection_summary(&reasons);
            return Err(AppError::GitError(format!(
                "保護対象ブランチ '{validated}' は削除できません（{summary}）"
            )));
        }
        Ok(validated)
    }
}

impl ResolvedProtectionRules {
    fn matches_protected_rule(&self, branch_name: &str) -> bool {
        if self
            .exact_or_glob_patterns
            .iter()
            .any(|pattern| matches_protection_pattern(pattern, branch_name))
        {
            return true;
        }
        self.ruleset_rules.iter().any(|rule| {
            let included = rule
                .include
                .iter()
                .any(|pat| matches_protection_pattern(pat, branch_name));
            if !included {
                return false;
            }
            let excluded = rule
                .exclude
                .iter()
                .any(|pat| matches_protection_pattern(pat, branch_name));
            !excluded
        })
    }
}

#[tracing::instrument(
    skip_all,
    fields(
        stale_days = stale_days.unwrap_or(DEFAULT_STALE_DAYS),
        branches_count = tracing::field::Empty,
        stale_remote_refs_count = tracing::field::Empty,
        worktrees_count = tracing::field::Empty,
        stashes_count = tracing::field::Empty
    )
)]
pub(crate) fn scan_repo_cleanup_impl(
    repo_path: &str,
    stale_days: Option<u32>,
) -> Result<RepoCleanupScanResult, AppError> {
    let stale_days_threshold = stale_days
        .unwrap_or(DEFAULT_STALE_DAYS)
        .clamp(MIN_STALE_DAYS, MAX_STALE_DAYS);

    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let head_branch = current_head_branch(&repo);
    let (remote_name, remote_url) = resolve_remote_info(&repo);
    let local_default = resolve_local_default_branch(&repo, remote_name.as_deref());

    // Run network-bound lookups (GitHub branch protection + remote prune dry-run) in parallel
    // with bounded timeouts so offline/slow networks never block or fail local cleanup scans.
    let (gh_fetch, remote_prune_outcome, raw_branches, worktrees, stashes) =
        std::thread::scope(|scope| {
            let root_ref = &root;
            let remote_url_ref = remote_url.as_deref();
            let need_gh_default = local_default.is_none();
            let gh_handle = scope.spawn(move || {
                fetch_github_protection_if_applicable(root_ref, remote_url_ref, need_gh_default)
            });

            let remote_name_ref = remote_name.as_deref();
            let remote_handle = scope.spawn(move || match remote_name_ref {
                Some(remote) => scan_stale_remote_refs(root_ref, remote),
                None => Ok(Vec::new()),
            });

            let raw_branches = collect_local_branches_fast(root_ref)?;
            let worktrees = list_worktrees_impl(repo_path)?;
            let stashes = list_stashes_fast(root_ref)?;

            let gh_fetch = gh_handle.join().unwrap_or(GhProtectionFetch {
                default_branch: None,
                protected_patterns: Vec::new(),
                ruleset_rules: Vec::new(),
                branches_api_succeeded: false,
                rulesets_api_succeeded: false,
            });
            let remote_prune_outcome = remote_handle.join().unwrap_or_else(|_| {
                Err("リモート追跡参照の確認中に内部エラーが発生しました".into())
            });

            Ok::<_, AppError>((
                gh_fetch,
                remote_prune_outcome,
                raw_branches,
                worktrees,
                stashes,
            ))
        })?;

    let resolved = resolve_protection_rules(&repo, head_branch.as_deref(), local_default, gh_fetch);
    let worktree_branches = worktree_branch_map_from_entries(&worktrees, &root);
    let guard = BranchProtectionGuard {
        head_branch: head_branch.clone(),
        worktree_branches,
        resolved,
    };

    let merged_branches =
        collect_merged_local_branches(&repo, &root, guard.default_branch(), remote_name.as_deref());

    let now_unix = current_unix_timestamp();
    let mut branches = Vec::with_capacity(raw_branches.len());
    for raw in raw_branches {
        let is_head = raw.is_head_marker || head_branch.as_deref() == Some(raw.name.as_str());
        let is_default = guard.default_branch() == Some(raw.name.as_str());
        let worktree_path = guard.worktree_path_for(&raw.name).map(ToString::to_string);
        let in_worktree = worktree_path.is_some();
        let protection_reasons = guard.protection_reasons(&raw.name);
        let can_delete = protection_reasons.is_empty();
        let protection_summary = if protection_reasons.is_empty() {
            None
        } else {
            Some(format_protection_summary(&protection_reasons))
        };

        let is_merged = merged_branches.contains(&raw.name);
        let diff_secs = (now_unix - raw.committer_unix).max(0);
        let days_since_commit = u32::try_from(diff_secs / 86_400).unwrap_or(u32::MAX);
        let is_stale = days_since_commit >= stale_days_threshold;

        let category = if !can_delete {
            BranchCleanupCategory::Protected
        } else if is_merged {
            BranchCleanupCategory::Merged
        } else if raw.is_gone {
            BranchCleanupCategory::Gone
        } else if is_stale {
            BranchCleanupCategory::Stale
        } else {
            BranchCleanupCategory::Active
        };

        let default_selected = can_delete && (is_merged || raw.is_gone);
        let short_oid = raw.target_oid.chars().take(7).collect();

        branches.push(CleanupBranchEntry {
            name: raw.name,
            target_oid: raw.target_oid,
            short_oid,
            last_commit_at: format_unix_utc(raw.committer_unix),
            last_commit_subject: raw.subject,
            days_since_commit,
            upstream: raw.upstream,
            is_head,
            is_default,
            is_merged,
            is_gone: raw.is_gone,
            is_stale,
            in_worktree,
            worktree_path,
            category,
            protection_reasons,
            protection_summary,
            can_delete,
            default_selected,
        });
    }

    sort_cleanup_branches(&mut branches);

    let (stale_remote_refs, remote_scan_error) = match remote_prune_outcome {
        Ok(entries) => (entries, None),
        Err(err) => (Vec::new(), Some(err)),
    };

    let span = tracing::Span::current();
    span.record("branches_count", branches.len());
    span.record("stale_remote_refs_count", stale_remote_refs.len());
    span.record("worktrees_count", worktrees.len());
    span.record("stashes_count", stashes.len());

    Ok(RepoCleanupScanResult {
        repo_path: root.to_string_lossy().into_owned(),
        stale_days_threshold,
        remote_name,
        protection: guard.policy().clone(),
        branches,
        stale_remote_refs,
        remote_scan_error,
        worktrees,
        stashes,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        targets_count = request.branch_names.len(),
        force_gone = request.force_gone,
        force_unmerged = request.force_unmerged,
        deleted_count = tracing::field::Empty,
        skipped_count = tracing::field::Empty
    )
)]
pub(crate) fn delete_local_branches_impl(
    request: DeleteLocalBranchesRequest,
) -> Result<DeleteLocalBranchesResult, AppError> {
    let (repo, root) = discover_repository(&request.repo_path)?;
    ensure_not_bare(&repo)?;

    let guard = BranchProtectionGuard::load(&repo, &root)?;
    let (remote_name, _) = resolve_remote_info(&repo);
    let raw_branches = collect_local_branches_fast(&root)?;
    let raw_by_name: HashMap<String, RawLocalBranch> = raw_branches
        .into_iter()
        .map(|entry| (entry.name.clone(), entry))
        .collect();
    let merged_branches =
        collect_merged_local_branches(&repo, &root, guard.default_branch(), remote_name.as_deref());

    let mut seen = HashSet::new();
    let mut deleted = Vec::new();
    let mut skipped = Vec::new();

    for raw_target in &request.branch_names {
        let validated = match validate_local_branch_name(raw_target) {
            Ok(name) => name,
            Err(err) => {
                let target_label = raw_target.trim().to_string();
                if seen.insert(target_label.clone()) {
                    skipped.push(CleanupSkippedItem {
                        target: target_label,
                        reason: err.to_string(),
                    });
                }
                continue;
            }
        };

        if !seen.insert(validated.clone()) {
            continue;
        }

        // Mandatory backend protection guard: cannot be bypassed even with force flags.
        let reasons = guard.protection_reasons(&validated);
        if !reasons.is_empty() {
            let summary = format_protection_summary(&reasons);
            skipped.push(CleanupSkippedItem {
                target: validated,
                reason: format!("保護対象のため削除拒否（{summary}）"),
            });
            continue;
        }

        let Some(branch_meta) = raw_by_name.get(&validated) else {
            skipped.push(CleanupSkippedItem {
                target: validated,
                reason: "ローカルブランチが存在しません".into(),
            });
            continue;
        };

        if repo.find_branch(&validated, BranchType::Local).is_err() {
            skipped.push(CleanupSkippedItem {
                target: validated,
                reason: "ローカルブランチが存在しません".into(),
            });
            continue;
        }

        // `is_merged` is verified against the repository's default branch (local + remote).
        // `git branch -d` checks reachability against current HEAD, which fails with
        // "not fully merged" whenever the user is checked out on an older feature branch.
        // Because mandatory protection guards have already passed and default-branch merge
        // status is verified, use `-D` for verified merged branches.
        let is_merged = merged_branches.contains(&validated);
        let use_force = if is_merged {
            true
        } else if branch_meta.is_gone {
            request.force_gone || request.force_unmerged
        } else {
            request.force_unmerged
        };

        let flag = if use_force { "-D" } else { "-d" };
        match run_git(
            Some(&root),
            &["branch", flag, "--", &validated],
            DEFAULT_GIT_LOCAL_TIMEOUT,
            "cleanup-delete-branch",
        ) {
            Ok(_) => deleted.push(validated),
            Err(err) => {
                let err_str = err.to_string();
                let reason = if !use_force && err_str.contains("not fully merged") {
                    if branch_meta.is_gone {
                        "リモート削除済み (gone) ですが未マージ扱いのため、gone 強制削除を有効にしてください"
                            .into()
                    } else {
                        "未マージのためスキップ（未マージ強制削除をオンにすると削除できます）"
                            .into()
                    }
                } else {
                    err_str
                };
                skipped.push(CleanupSkippedItem {
                    target: validated,
                    reason,
                });
            }
        }
    }

    let summary = format!(
        "ローカルブランチ削除 {} 件・スキップ {} 件",
        deleted.len(),
        skipped.len()
    );

    let span = tracing::Span::current();
    span.record("deleted_count", deleted.len());
    span.record("skipped_count", skipped.len());

    Ok(DeleteLocalBranchesResult {
        deleted,
        skipped,
        summary,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        pruned_count = tracing::field::Empty
    )
)]
pub(crate) fn prune_remote_refs_impl(
    repo_path: &str,
    remote_name: Option<&str>,
) -> Result<PruneRemoteRefsResult, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let target_remote = match remote_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => validate_remote_name(&repo, explicit)?,
        None => resolve_remote_info(&repo)
            .0
            .ok_or_else(|| AppError::GitError("リモートが設定されていません".into()))?,
    };

    let before_refs = collect_remote_tracking_refs(&repo, &target_remote);

    run_git(
        Some(&root),
        &["fetch", "--prune", "--", &target_remote],
        DEFAULT_GIT_NETWORK_TIMEOUT,
        "cleanup-prune-remote",
    )?;

    let (updated_repo, _) = discover_repository(repo_path)?;
    let after_refs = collect_remote_tracking_refs(&updated_repo, &target_remote);

    let mut pruned_refs: Vec<String> = before_refs.difference(&after_refs).cloned().collect();
    pruned_refs.sort();

    let pruned_count = u32::try_from(pruned_refs.len()).unwrap_or(u32::MAX);
    let summary = if pruned_count == 0 {
        format!("リモート '{target_remote}' に削除対象の追跡参照はありませんでした（最新状態へ同期済み）")
    } else {
        format!("リモート '{target_remote}' の古い追跡参照を {pruned_count} 件整理しました")
    };

    tracing::Span::current().record("pruned_count", pruned_count);

    Ok(PruneRemoteRefsResult {
        remote_name: target_remote,
        pruned_refs,
        pruned_count,
        summary,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        targets_count = request.targets.len(),
        dropped_count = tracing::field::Empty,
        skipped_count = tracing::field::Empty
    )
)]
pub(crate) fn drop_stashes_impl(
    request: DropStashesRequest,
) -> Result<DropStashesResult, AppError> {
    let (repo, root) = discover_repository(&request.repo_path)?;
    ensure_not_bare(&repo)?;

    let current_stashes = list_stashes_fast(&root)?;
    let current_by_idx: HashMap<u32, String> = current_stashes
        .into_iter()
        .map(|entry| (entry.index, entry.oid))
        .collect();

    // Deduplicate targets by index while preserving first expected OID.
    let mut unique_targets: BTreeMap<u32, Option<String>> = BTreeMap::new();
    for target in request.targets {
        unique_targets.entry(target.index).or_insert_with(|| {
            target
                .expected_oid
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    }

    let mut dropped_indices = Vec::new();
    let mut skipped = Vec::new();

    // Drop strictly in descending index order so remaining lower indices never shift.
    for (index, expected_oid) in unique_targets.into_iter().rev() {
        let stash_label = format!("stash@{{{index}}}");
        let Some(actual_oid) = current_by_idx.get(&index) else {
            skipped.push(CleanupSkippedItem {
                target: stash_label,
                reason: "指定された Stash が存在しません".into(),
            });
            continue;
        };

        if let Some(expected) = expected_oid.as_deref() {
            if actual_oid != expected {
                skipped.push(CleanupSkippedItem {
                    target: stash_label,
                    reason: "Stash の状態がスキャン時から変化しているためスキップしました（再読込してください）"
                        .into(),
                });
                continue;
            }
        }

        match run_git(
            Some(&root),
            &["stash", "drop", &stash_label],
            DEFAULT_GIT_LOCAL_TIMEOUT,
            "cleanup-stash-drop",
        ) {
            Ok(_) => dropped_indices.push(index),
            Err(err) => skipped.push(CleanupSkippedItem {
                target: stash_label,
                reason: err.to_string(),
            }),
        }
    }

    dropped_indices.sort_unstable();
    let summary = format!(
        "Stash を {} 件削除しました{}",
        dropped_indices.len(),
        if skipped.is_empty() {
            String::new()
        } else {
            format!("（スキップ {} 件）", skipped.len())
        }
    );

    let span = tracing::Span::current();
    span.record("dropped_count", dropped_indices.len());
    span.record("skipped_count", skipped.len());

    Ok(DropStashesResult {
        dropped_indices,
        skipped,
        summary,
    })
}

pub(crate) fn validate_local_branch_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    let short = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
    if short.is_empty()
        || short.starts_with('-')
        || short == "HEAD"
        || short.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(AppError::GitError(format!("不正なブランチ名です: '{raw}'")));
    }
    let full = format!("refs/heads/{short}");
    if !Reference::is_valid_name(&full) {
        return Err(AppError::GitError(format!(
            "不正なブランチ名です: '{short}'"
        )));
    }
    Ok(short.to_string())
}

fn validate_remote_name(repo: &Repository, raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(AppError::GitError(format!("不正なリモート名です: '{raw}'")));
    }
    let remotes = repo
        .remotes()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    let exists = (0..remotes.len()).any(|i| remotes.get(i).ok().flatten() == Some(trimmed));
    if !exists {
        return Err(AppError::GitError(format!(
            "リモート '{trimmed}' が見つかりません"
        )));
    }
    Ok(trimmed.to_string())
}

fn current_head_branch(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    if !head.is_branch() {
        return None;
    }
    head.shorthand().ok().map(ToString::to_string)
}

fn resolve_local_default_branch(repo: &Repository, remote_name: Option<&str>) -> Option<String> {
    let mut candidates = Vec::new();
    if let Some(remote) = remote_name {
        candidates.push(remote.to_string());
    }
    if !candidates.iter().any(|r| r == "origin") {
        candidates.push("origin".to_string());
    }

    for remote in candidates {
        let sym_ref = format!("refs/remotes/{remote}/HEAD");
        if let Ok(reference) = repo.find_reference(&sym_ref) {
            if let Ok(Some(target)) = reference.symbolic_target() {
                let prefix = format!("refs/remotes/{remote}/");
                if let Some(branch) = target.strip_prefix(&prefix) {
                    if !branch.is_empty() {
                        return Some(branch.to_string());
                    }
                }
            }
        }
    }
    None
}

fn resolve_protection_rules(
    repo: &Repository,
    head_branch: Option<&str>,
    local_default: Option<String>,
    gh_fetch: GhProtectionFetch,
) -> ResolvedProtectionRules {
    let (default_branch, default_branch_source) = if let Some(branch) = local_default {
        (Some(branch), DefaultBranchSource::OriginHead)
    } else if let Some(branch) = gh_fetch.default_branch.filter(|b| !b.trim().is_empty()) {
        (Some(branch), DefaultBranchSource::GitHubApi)
    } else if repo.find_branch("main", BranchType::Local).is_ok() {
        (Some("main".to_string()), DefaultBranchSource::FallbackName)
    } else if repo.find_branch("master", BranchType::Local).is_ok() {
        (
            Some("master".to_string()),
            DefaultBranchSource::FallbackName,
        )
    } else if let Some(head) = head_branch {
        (Some(head.to_string()), DefaultBranchSource::CurrentHead)
    } else {
        (None, DefaultBranchSource::FallbackName)
    };

    let full_github_api_ok = gh_fetch.branches_api_succeeded && gh_fetch.rulesets_api_succeeded;
    let partial_github_data =
        !gh_fetch.protected_patterns.is_empty() || !gh_fetch.ruleset_rules.is_empty();

    if full_github_api_ok {
        let exact_or_glob_patterns = dedup_preserve_order(gh_fetch.protected_patterns);
        let mut display_patterns = exact_or_glob_patterns.clone();
        let mut ruleset_rules = Vec::with_capacity(gh_fetch.ruleset_rules.len());
        for rule in gh_fetch.ruleset_rules {
            let resolved_include = resolve_ruleset_tokens(&rule.include, default_branch.as_deref());
            let resolved_exclude = resolve_ruleset_tokens(&rule.exclude, default_branch.as_deref());
            for pat in &resolved_include {
                if !display_patterns.contains(pat) {
                    display_patterns.push(pat.clone());
                }
            }
            if !resolved_include.is_empty() {
                ruleset_rules.push(RulesetRule {
                    include: resolved_include,
                    exclude: resolved_exclude,
                });
            }
        }
        let policy = CleanupProtectionPolicy {
            default_branch,
            default_branch_source,
            protection_source: ProtectionRuleSource::GitHubApi,
            protected_patterns: display_patterns,
            fallback_notice: None,
        };
        ResolvedProtectionRules {
            policy,
            exact_or_glob_patterns,
            ruleset_rules,
        }
    } else {
        // Fail-safe: if either GitHub Branch Protection or Rulesets API could not be retrieved,
        // always enforce the built-in fallback protection patterns (merged with any partial
        // GitHub protection rules that were successfully fetched) and surface a clear notice.
        let mut exact_or_glob_patterns: Vec<String> = FALLBACK_PROTECTED_PATTERNS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        if partial_github_data {
            exact_or_glob_patterns.extend(gh_fetch.protected_patterns);
        }
        let exact_or_glob_patterns = dedup_preserve_order(exact_or_glob_patterns);
        let mut display_patterns = exact_or_glob_patterns.clone();
        let mut ruleset_rules = Vec::new();
        if partial_github_data {
            for rule in gh_fetch.ruleset_rules {
                let resolved_include =
                    resolve_ruleset_tokens(&rule.include, default_branch.as_deref());
                let resolved_exclude =
                    resolve_ruleset_tokens(&rule.exclude, default_branch.as_deref());
                for pat in &resolved_include {
                    if !display_patterns.contains(pat) {
                        display_patterns.push(pat.clone());
                    }
                }
                if !resolved_include.is_empty() {
                    ruleset_rules.push(RulesetRule {
                        include: resolved_include,
                        exclude: resolved_exclude,
                    });
                }
            }
        }
        let policy = CleanupProtectionPolicy {
            default_branch,
            default_branch_source,
            protection_source: ProtectionRuleSource::FallbackDefaults,
            protected_patterns: display_patterns,
            fallback_notice: Some(FALLBACK_PROTECTION_NOTICE.to_string()),
        };
        ResolvedProtectionRules {
            policy,
            exact_or_glob_patterns,
            ruleset_rules,
        }
    }
}

fn resolve_ruleset_tokens(raw_patterns: &[String], default_branch: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    for raw in raw_patterns {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "~DEFAULT_BRANCH" {
            if let Some(def) = default_branch {
                out.push(def.to_string());
            }
        } else if trimmed == "~ALL" {
            out.push("*".to_string());
        } else {
            let stripped = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
            if !stripped.is_empty() {
                out.push(stripped.to_string());
            }
        }
    }
    out
}

fn is_queryable_remote_url(remote_url: Option<&str>) -> bool {
    let Some(raw) = remote_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if raw.starts_with('/')
        || raw.starts_with("./")
        || raw.starts_with("../")
        || raw.starts_with("file://")
    {
        return false;
    }
    // Windows drive-letter local path (e.g. C:\repo)
    if raw.len() >= 2 && raw.as_bytes()[1] == b':' && raw.as_bytes()[0].is_ascii_alphabetic() {
        return false;
    }
    raw.contains("://") || raw.contains('@')
}

fn fetch_github_protection_if_applicable(
    repo_root: &Path,
    remote_url: Option<&str>,
    also_fetch_default_branch: bool,
) -> GhProtectionFetch {
    if !is_queryable_remote_url(remote_url) {
        return GhProtectionFetch {
            default_branch: None,
            protected_patterns: Vec::new(),
            ruleset_rules: Vec::new(),
            branches_api_succeeded: false,
            rulesets_api_succeeded: false,
        };
    }

    let default_branch = if also_fetch_default_branch {
        run_gh_bounded(
            repo_root,
            &["repo", "view", "--json", "defaultBranchRef"],
            GH_PROTECTION_TIMEOUT,
        )
        .ok()
        .and_then(|stdout| parse_github_default_branch_json(&stdout))
    } else {
        None
    };

    let branches_res = run_gh_bounded(
        repo_root,
        &[
            "api",
            "repos/{owner}/{repo}/branches?protected=true&per_page=100",
        ],
        GH_PROTECTION_TIMEOUT,
    );

    let rulesets_res = run_gh_bounded(
        repo_root,
        &[
            "api",
            "repos/{owner}/{repo}/rulesets?includes_parents=true&per_page=100",
        ],
        GH_PROTECTION_TIMEOUT,
    );

    let mut branches_api_succeeded = false;
    let mut rulesets_api_succeeded = false;
    let mut protected_patterns = Vec::new();
    let mut ruleset_rules = Vec::new();

    if let Ok(stdout) = branches_res {
        if let Some(names) = parse_github_protected_branches_json(&stdout) {
            branches_api_succeeded = true;
            protected_patterns.extend(names);
        }
    }

    if let Ok(stdout) = rulesets_res {
        if let Some((parsed_rules, detail_ids)) = parse_github_rulesets_json(&stdout) {
            rulesets_api_succeeded = true;
            ruleset_rules.extend(parsed_rules);

            for id in detail_ids.into_iter().take(MAX_RULESET_DETAIL_FETCHES) {
                let endpoint = format!("repos/{{owner}}/{{repo}}/rulesets/{id}");
                if let Ok(detail_json) =
                    run_gh_bounded(repo_root, &["api", &endpoint], GH_PROTECTION_TIMEOUT)
                {
                    if let Some(rule) = parse_github_ruleset_detail_json(&detail_json) {
                        ruleset_rules.push(rule);
                    }
                } else {
                    // Detail fetch failure means ruleset conditions are incomplete -> fail-safe.
                    rulesets_api_succeeded = false;
                }
            }
        }
    }

    GhProtectionFetch {
        default_branch,
        protected_patterns,
        ruleset_rules,
        branches_api_succeeded,
        rulesets_api_succeeded,
    }
}

fn run_gh_bounded(repo_root: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new("gh");
    strip_git_local_env(&mut cmd);
    cmd.args(args)
        .current_dir(repo_root)
        .env("GH_PROMPT_DISABLED", "1")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|err| err.to_string())?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = std::thread::spawn(move || read_pipe(stdout_pipe));
    let stderr_handle = std::thread::spawn(move || read_pipe(stderr_pipe));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err("gh api timed out".into());
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(err.to_string());
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    if !status.success() {
        return Err(if stderr.trim().is_empty() {
            format!("gh exited with {status}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

fn read_pipe<R: Read>(pipe: Option<R>) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut buf = Vec::new();
    let _ = reader.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

pub(crate) fn parse_github_default_branch_json(json: &str) -> Option<String> {
    let parsed: GhRepoViewDefaultBranch = serde_json::from_str(json).ok()?;
    parsed
        .default_branch_ref
        .map(|r| r.name.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn parse_github_protected_branches_json(json: &str) -> Option<Vec<String>> {
    let items: Vec<GhProtectedBranchItem> = serde_json::from_str(json).ok()?;
    Some(
        items
            .into_iter()
            .map(|item| item.name.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
    )
}

/// Parses `GET /repos/{owner}/{repo}/rulesets` response.
/// Returns inline rules plus IDs of active branch rulesets whose details need a follow-up fetch.
fn parse_github_rulesets_json(json: &str) -> Option<(Vec<RulesetRule>, Vec<u64>)> {
    let items: Vec<GhRulesetItem> = serde_json::from_str(json).ok()?;
    let mut rules = Vec::new();
    let mut detail_ids = Vec::new();

    for item in items {
        if item.target.as_deref() != Some("branch") {
            continue;
        }
        if item.enforcement.as_deref() != Some("active") {
            continue;
        }
        if let Some(extracted) = extract_protective_ruleset(&item) {
            rules.push(extracted);
        } else if item.conditions.is_none() || item.rules.is_none() {
            if let Some(id) = item.id {
                detail_ids.push(id);
            }
        }
    }
    Some((rules, detail_ids))
}

fn parse_github_ruleset_detail_json(json: &str) -> Option<RulesetRule> {
    let item: GhRulesetItem = serde_json::from_str(json).ok()?;
    if item.target.as_deref() != Some("branch") || item.enforcement.as_deref() != Some("active") {
        return None;
    }
    extract_protective_ruleset(&item)
}

fn extract_protective_ruleset(item: &GhRulesetItem) -> Option<RulesetRule> {
    let ref_name = item.conditions.as_ref()?.ref_name.as_ref()?;
    if ref_name.include.is_empty() {
        return None;
    }

    let targets_all = ref_name.include.iter().any(|pat| pat.trim() == "~ALL");
    let rules = item.rules.as_ref()?;
    let blocks_deletion = rules.iter().any(|r| r.rule_type == "deletion");
    let has_pr_or_push_guard = rules.iter().any(|r| {
        matches!(
            r.rule_type.as_str(),
            "deletion" | "non_fast_forward" | "pull_request" | "required_status_checks"
        )
    });

    // Avoid marking every feature branch protected when an org/repo ruleset targets `~ALL`
    // solely for branch naming conventions or commit signing without a deletion block.
    if targets_all && !blocks_deletion {
        return None;
    }
    if !has_pr_or_push_guard {
        return None;
    }

    Some(RulesetRule {
        include: ref_name.include.clone(),
        exclude: ref_name.exclude.clone(),
    })
}

/// Glob matcher matching GitHub branch protection / ruleset patterns (`*`, `**`, `?`).
/// Uses iterative DP (O(N*M)) to avoid catastrophic backtracking.
pub(crate) fn matches_protection_pattern(pattern: &str, branch_name: &str) -> bool {
    let clean_pat = pattern.trim();
    let clean_pat = clean_pat.strip_prefix("refs/heads/").unwrap_or(clean_pat);
    if clean_pat.is_empty() {
        return false;
    }

    let p: Vec<char> = clean_pat.chars().collect();
    let s: Vec<char> = branch_name.chars().collect();
    let n = s.len();

    let mut dp = vec![false; n + 1];
    dp[0] = true;

    for &pch in &p {
        let mut next = vec![false; n + 1];
        if pch == '*' {
            next[0] = dp[0];
            for si in 0..n {
                next[si + 1] = dp[si + 1] || next[si];
            }
        } else {
            for si in 0..n {
                if pch == '?' || pch == s[si] {
                    next[si + 1] = dp[si];
                }
            }
        }
        dp = next;
    }

    dp[n]
}

fn collect_active_worktree_branches(
    repo_root: &Path,
    exclude_current_root: bool,
) -> Result<HashMap<String, String>, AppError> {
    let parsed = parse_git_worktree_porcelain(repo_root)?;
    let norm_current = normalize_worktree_path(repo_root);
    let mut map = HashMap::new();
    for wt in parsed {
        let norm = normalize_worktree_path(&wt.path);
        if exclude_current_root && norm == norm_current {
            continue;
        }
        if let Some(branch) = wt.branch {
            map.entry(branch)
                .or_insert_with(|| norm.to_string_lossy().into_owned());
        }
    }
    Ok(map)
}

fn worktree_branch_map_from_entries(
    entries: &[crate::contracts::WorktreeStatusEntry],
    repo_root: &Path,
) -> HashMap<String, String> {
    let norm_current = normalize_worktree_path(repo_root);
    let mut map = HashMap::new();
    for wt in entries {
        let norm = normalize_worktree_path(Path::new(&wt.path));
        if wt.is_current || norm == norm_current {
            continue;
        }
        if let Some(branch) = wt.branch.as_deref() {
            map.entry(branch.to_string())
                .or_insert_with(|| wt.path.clone());
        }
    }
    map
}

fn collect_local_branches_fast(repo_root: &Path) -> Result<Vec<RawLocalBranch>, AppError> {
    let out = run_git(
        Some(repo_root),
        &[
            "for-each-ref",
            "--format=%(refname:short)%1f%(objectname)%1f%(committerdate:unix)%1f%(upstream:short)%1f%(upstream:track)%1f%(HEAD)%1f%(contents:subject)%00",
            "refs/heads",
        ],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "cleanup-list-branches",
    )?;
    Ok(parse_for_each_ref_branches(&out.stdout))
}

fn parse_for_each_ref_branches(stdout: &str) -> Vec<RawLocalBranch> {
    let mut branches = Vec::new();
    for raw_record in stdout.split('\0') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(7, '\x1f');
        let Some(name) = fields.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let target_oid = fields.next().unwrap_or("").trim().to_string();
        let committer_unix = fields
            .next()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);
        let upstream = fields
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let track = fields.next().unwrap_or("");
        let head_marker = fields.next().unwrap_or("").trim();
        let subject = fields.next().unwrap_or("").trim().to_string();

        branches.push(RawLocalBranch {
            name: name.to_string(),
            target_oid,
            committer_unix,
            upstream,
            is_gone: track.contains("gone"),
            is_head_marker: head_marker == "*",
            subject,
        });
    }
    branches
}

fn collect_merged_local_branches(
    repo: &Repository,
    repo_root: &Path,
    default_branch: Option<&str>,
    remote_name: Option<&str>,
) -> HashSet<String> {
    let mut base_oids = Vec::new();
    if let Some(def) = default_branch {
        let local_ref = format!("refs/heads/{def}");
        if let Ok(oid) = repo
            .find_reference(&local_ref)
            .and_then(|r| r.peel_to_commit())
            .map(|c| c.id().to_string())
        {
            if !base_oids.contains(&oid) {
                base_oids.push(oid);
            }
        }
        if let Some(remote) = remote_name {
            let remote_ref = format!("refs/remotes/{remote}/{def}");
            if let Ok(oid) = repo
                .find_reference(&remote_ref)
                .and_then(|r| r.peel_to_commit())
                .map(|c| c.id().to_string())
            {
                if !base_oids.contains(&oid) {
                    base_oids.push(oid);
                }
            }
        }
    }

    if base_oids.is_empty() {
        if let Ok(oid) = repo
            .head()
            .and_then(|h| h.peel_to_commit())
            .map(|c| c.id().to_string())
        {
            base_oids.push(oid);
        }
    }

    let mut merged = HashSet::new();
    for oid in base_oids {
        if let Ok(out) = run_git(
            Some(repo_root),
            &["branch", "--merged", &oid, "--format=%(refname:short)"],
            DEFAULT_GIT_LOCAL_TIMEOUT,
            "cleanup-merged-branches",
        ) {
            for line in out.stdout.lines() {
                let name = line.trim();
                if !name.is_empty() {
                    merged.insert(name.to_string());
                }
            }
        }
    }
    merged
}

fn scan_stale_remote_refs(
    repo_root: &Path,
    remote_name: &str,
) -> Result<Vec<StaleRemoteRefEntry>, String> {
    let out = run_git(
        Some(repo_root),
        &["remote", "prune", "--dry-run", "--", remote_name],
        REMOTE_PRUNE_DRY_RUN_TIMEOUT,
        "cleanup-remote-prune-dry-run",
    )
    .map_err(|err| format!("リモート '{remote_name}' の参照確認に失敗しました: {err}"))?;

    let combined = if out.stdout.contains("[would prune]") {
        out.stdout.as_str()
    } else {
        out.stderr.as_str()
    };
    Ok(parse_remote_prune_dry_run(remote_name, combined))
}

pub(crate) fn parse_remote_prune_dry_run(
    remote_name: &str,
    output: &str,
) -> Vec<StaleRemoteRefEntry> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let remote_prefix = format!("{remote_name}/");

    for line in output.lines() {
        let Some((_, rest)) = line.split_once("[would prune]") else {
            continue;
        };
        let raw_ref = rest.trim();
        if raw_ref.is_empty() {
            continue;
        }
        let normalized = raw_ref
            .strip_prefix("refs/remotes/")
            .unwrap_or(raw_ref)
            .to_string();
        if !seen.insert(normalized.clone()) {
            continue;
        }
        let short_name = normalized
            .strip_prefix(&remote_prefix)
            .unwrap_or(&normalized)
            .to_string();
        entries.push(StaleRemoteRefEntry {
            remote_name: remote_name.to_string(),
            ref_name: normalized,
            short_name,
        });
    }

    entries.sort_by(|a, b| a.short_name.cmp(&b.short_name));
    entries
}

fn collect_remote_tracking_refs(repo: &Repository, remote_name: &str) -> HashSet<String> {
    let mut refs = HashSet::new();
    let pattern = format!("refs/remotes/{remote_name}/*");
    let head_ref = format!("refs/remotes/{remote_name}/HEAD");
    if let Ok(iter) = repo.references_glob(&pattern) {
        for reference in iter.flatten() {
            if let Ok(name) = reference.name() {
                if name == head_ref {
                    continue;
                }
                let short = name.strip_prefix("refs/remotes/").unwrap_or(name);
                refs.insert(short.to_string());
            }
        }
    }
    refs
}

fn list_stashes_fast(repo_root: &Path) -> Result<Vec<CleanupStashEntry>, AppError> {
    let out = run_git(
        Some(repo_root),
        &["stash", "list", "--format=%gd%x1f%H%x1f%ct%x1f%gs%x00"],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "cleanup-stash-list",
    )?;
    Ok(parse_stash_list(&out.stdout))
}

pub(crate) fn parse_stash_list(stdout: &str) -> Vec<CleanupStashEntry> {
    let mut entries = Vec::new();
    for raw_record in stdout.split('\0') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(4, '\x1f');
        let Some(ref_label) = fields.next().map(str::trim) else {
            continue;
        };
        let Some(index) = parse_stash_index(ref_label) else {
            continue;
        };
        let oid = fields.next().unwrap_or("").trim().to_string();
        let short_oid = oid.chars().take(7).collect();
        let unix_ts = fields
            .next()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .unwrap_or(0);
        let message = fields.next().unwrap_or("").trim().to_string();

        entries.push(CleanupStashEntry {
            index,
            oid,
            short_oid,
            created_at: format_unix_utc(unix_ts),
            message,
        });
    }
    entries.sort_by_key(|entry| entry.index);
    entries
}

fn parse_stash_index(label: &str) -> Option<u32> {
    let inner = label.strip_prefix("stash@{")?.strip_suffix('}')?;
    inner.parse::<u32>().ok()
}

pub(crate) fn format_protection_summary(reasons: &[BranchProtectionReason]) -> String {
    reasons
        .iter()
        .map(|reason| match reason {
            BranchProtectionReason::CurrentHead => "現在の HEAD",
            BranchProtectionReason::DefaultBranch => "デフォルトブランチ",
            BranchProtectionReason::ProtectedRule => "保護ブランチ",
            BranchProtectionReason::ActiveWorktree => "ワークツリーで使用中",
        })
        .collect::<Vec<_>>()
        .join(" / ")
}

fn sort_cleanup_branches(branches: &mut [CleanupBranchEntry]) {
    branches.sort_by(|a, b| {
        category_sort_rank(a.category)
            .cmp(&category_sort_rank(b.category))
            .then_with(|| {
                if a.category == BranchCleanupCategory::Protected {
                    (b.is_head, b.is_default).cmp(&(a.is_head, a.is_default))
                } else {
                    b.days_since_commit.cmp(&a.days_since_commit)
                }
            })
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn category_sort_rank(category: BranchCleanupCategory) -> u8 {
    match category {
        BranchCleanupCategory::Merged => 0,
        BranchCleanupCategory::Gone => 1,
        BranchCleanupCategory::Stale => 2,
        BranchCleanupCategory::Active => 3,
        BranchCleanupCategory::Protected => 4,
    }
}

fn dedup_preserve_order(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn current_unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_protection_pattern_handles_exact_and_wildcards() {
        assert!(matches_protection_pattern("main", "main"));
        assert!(!matches_protection_pattern("main", "main-dev"));
        assert!(matches_protection_pattern("refs/heads/main", "main"));
        assert!(matches_protection_pattern("release/*", "release/v1.0"));
        assert!(matches_protection_pattern(
            "release/*",
            "release/v1.0/hotfix"
        ));
        assert!(matches_protection_pattern("release/**", "release/v2/rc1"));
        assert!(!matches_protection_pattern("release/*", "feat/release"));
        assert!(matches_protection_pattern("v?.0", "v1.0"));
        assert!(!matches_protection_pattern("v?.0", "v10.0"));
        assert!(!matches_protection_pattern("", "main"));
    }

    #[test]
    fn parse_github_protected_branches_and_rulesets_respect_deletion_rules() {
        let branches_json = r#"[{"name":"main"},{"name":"production"}]"#;
        let parsed = parse_github_protected_branches_json(branches_json).expect("parse branches");
        assert_eq!(parsed, vec!["main", "production"]);

        let rulesets_json = r#"[
            {
                "id": 1,
                "target": "branch",
                "enforcement": "active",
                "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH", "refs/heads/release/*"], "exclude": ["refs/heads/release/sandbox"]}},
                "rules": [{"type": "deletion"}, {"type": "non_fast_forward"}]
            },
            {
                "id": 2,
                "target": "branch",
                "enforcement": "active",
                "conditions": {"ref_name": {"include": ["~ALL"], "exclude": []}},
                "rules": [{"type": "branch_name_pattern"}]
            },
            {
                "id": 3,
                "target": "branch",
                "enforcement": "disabled",
                "conditions": {"ref_name": {"include": ["refs/heads/staging"], "exclude": []}},
                "rules": [{"type": "deletion"}]
            },
            {
                "id": 4,
                "target": "branch",
                "enforcement": "active"
            }
        ]"#;

        let (rules, detail_ids) =
            parse_github_rulesets_json(rulesets_json).expect("parse rulesets");
        assert_eq!(rules.len(), 1);
        assert_eq!(
            rules[0].include,
            vec!["~DEFAULT_BRANCH", "refs/heads/release/*"]
        );
        assert_eq!(rules[0].exclude, vec!["refs/heads/release/sandbox"]);
        assert_eq!(detail_ids, vec![4]);

        // Verify ruleset include/exclude semantics directly
        let resolved = ResolvedProtectionRules {
            policy: CleanupProtectionPolicy {
                default_branch: Some("main".into()),
                default_branch_source: DefaultBranchSource::OriginHead,
                protection_source: ProtectionRuleSource::GitHubApi,
                protected_patterns: vec!["main".into(), "release/*".into()],
                fallback_notice: None,
            },
            exact_or_glob_patterns: vec!["production".into()],
            ruleset_rules: vec![RulesetRule {
                include: resolve_ruleset_tokens(&rules[0].include, Some("main")),
                exclude: resolve_ruleset_tokens(&rules[0].exclude, Some("main")),
            }],
        };
        assert!(resolved.matches_protected_rule("main"));
        assert!(resolved.matches_protected_rule("production"));
        assert!(resolved.matches_protected_rule("release/v1.0"));
        assert!(!resolved.matches_protected_rule("release/sandbox"));
        assert!(!resolved.matches_protected_rule("feat/other"));
    }

    #[test]
    fn parse_remote_prune_dry_run_extracts_stale_refs() {
        let sample = "\
Pruning origin
URL: https://example.com/org/repo.git
 * [would prune] origin/feat/old-pr
 * [would prune] origin/fix/bug-123
 * [would prune] origin/feat/old-pr
";
        let refs = parse_remote_prune_dry_run("origin", sample);
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].ref_name, "origin/feat/old-pr");
        assert_eq!(refs[0].short_name, "feat/old-pr");
        assert_eq!(refs[1].ref_name, "origin/fix/bug-123");
        assert_eq!(refs[1].short_name, "fix/bug-123");
    }

    #[test]
    fn parse_for_each_ref_detects_gone_and_head() {
        let sample = "main\x1f1111111111\x1f1730000000\x1forigin/main\x1f\x1f*\x1fchore: init\0\nfeat/squashed\x1f2222222222\x1f1720000000\x1forigin/feat/squashed\x1f[gone]\x1f \x1ffeat: squash me\0\n";
        let branches = parse_for_each_ref_branches(sample);
        assert_eq!(branches.len(), 2);
        assert!(branches[0].is_head_marker);
        assert!(!branches[0].is_gone);
        assert!(!branches[1].is_head_marker);
        assert!(branches[1].is_gone);
        assert_eq!(
            branches[1].upstream.as_deref(),
            Some("origin/feat/squashed")
        );
    }

    #[test]
    fn validate_local_branch_name_blocks_injection_and_invalid_names() {
        assert_eq!(
            validate_local_branch_name("feat/ok-123").expect("valid"),
            "feat/ok-123"
        );
        assert_eq!(
            validate_local_branch_name("refs/heads/fix/sub").expect("strip prefix"),
            "fix/sub"
        );
        assert!(validate_local_branch_name("-D").is_err());
        assert!(validate_local_branch_name("--force").is_err());
        assert!(validate_local_branch_name("HEAD").is_err());
        assert!(validate_local_branch_name("").is_err());
        assert!(validate_local_branch_name("bad name").is_err());
        assert!(validate_local_branch_name("a..b").is_err());
    }

    #[test]
    fn is_queryable_remote_url_skips_local_paths() {
        assert!(!is_queryable_remote_url(None));
        assert!(!is_queryable_remote_url(Some("/tmp/bare-remote.git")));
        assert!(!is_queryable_remote_url(Some("file:///tmp/bare.git")));
        assert!(!is_queryable_remote_url(Some("../remote.git")));
        assert!(is_queryable_remote_url(Some(
            "https://github.com/example-org/example-repo.git"
        )));
        assert!(is_queryable_remote_url(Some(
            "git@github.com:example-org/example-repo.git"
        )));
    }

    #[test]
    fn partial_github_api_failure_falls_back_safely_with_notice() {
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-cleanup-policy-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let repo = Repository::init(&dir).expect("init temp repo");

        // Case 1: branches API succeeded with `[]`, rulesets API failed -> must NOT drop defaults
        let resolved_empty_partial = resolve_protection_rules(
            &repo,
            Some("main"),
            Some("main".into()),
            GhProtectionFetch {
                default_branch: None,
                protected_patterns: vec![],
                ruleset_rules: vec![],
                branches_api_succeeded: true,
                rulesets_api_succeeded: false,
            },
        );
        assert_eq!(
            resolved_empty_partial.policy.protection_source,
            ProtectionRuleSource::FallbackDefaults
        );
        assert!(resolved_empty_partial.policy.fallback_notice.is_some());
        assert!(resolved_empty_partial.matches_protected_rule("develop"));
        assert!(resolved_empty_partial.matches_protected_rule("release/v1.0"));

        // Case 2: branches API returned custom `"production"`, rulesets API failed -> keep custom + defaults
        let resolved_custom_partial = resolve_protection_rules(
            &repo,
            Some("main"),
            Some("main".into()),
            GhProtectionFetch {
                default_branch: None,
                protected_patterns: vec!["production".into()],
                ruleset_rules: vec![],
                branches_api_succeeded: true,
                rulesets_api_succeeded: false,
            },
        );
        assert_eq!(
            resolved_custom_partial.policy.protection_source,
            ProtectionRuleSource::FallbackDefaults
        );
        assert!(resolved_custom_partial.policy.fallback_notice.is_some());
        assert!(resolved_custom_partial.matches_protected_rule("production"));
        assert!(resolved_custom_partial.matches_protected_rule("release/v2.0"));

        // Case 3: both APIs succeeded -> GitHubApi authoritative without fallback notice
        let resolved_full = resolve_protection_rules(
            &repo,
            Some("main"),
            Some("main".into()),
            GhProtectionFetch {
                default_branch: None,
                protected_patterns: vec!["main".into(), "production".into()],
                ruleset_rules: vec![],
                branches_api_succeeded: true,
                rulesets_api_succeeded: true,
            },
        );
        assert_eq!(
            resolved_full.policy.protection_source,
            ProtectionRuleSource::GitHubApi
        );
        assert!(resolved_full.policy.fallback_notice.is_none());
        assert!(resolved_full.matches_protected_rule("production"));
        assert!(!resolved_full.matches_protected_rule("develop"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
