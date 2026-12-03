use serde::{Deserialize, Serialize};
use specta::Type;

use crate::contracts::WorktreeStatusEntry;

/// Source used to resolve the repository's default branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum DefaultBranchSource {
    OriginHead,
    GitHubApi,
    FallbackName,
    CurrentHead,
}

/// Source used to resolve protected branch rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ProtectionRuleSource {
    GitHubApi,
    FallbackDefaults,
}

/// Reason a local branch is protected from cleanup deletion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BranchProtectionReason {
    CurrentHead,
    DefaultBranch,
    ProtectedRule,
    ActiveWorktree,
}

/// Cleanup classification for a local branch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BranchCleanupCategory {
    Protected,
    Merged,
    Gone,
    Stale,
    Active,
}

/// Single local branch candidate returned by repository cleanup scan.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupBranchEntry {
    pub name: String,
    pub target_oid: String,
    pub short_oid: String,
    /// ISO-8601 UTC timestamp of the latest commit on this branch.
    pub last_commit_at: String,
    pub last_commit_subject: String,
    pub days_since_commit: u32,
    pub upstream: Option<String>,
    pub is_head: bool,
    pub is_default: bool,
    pub is_merged: bool,
    pub is_gone: bool,
    pub is_stale: bool,
    pub in_worktree: bool,
    pub worktree_path: Option<String>,
    pub category: BranchCleanupCategory,
    pub protection_reasons: Vec<BranchProtectionReason>,
    /// Human-readable localized summary of protection reasons, if protected.
    pub protection_summary: Option<String>,
    pub can_delete: bool,
    /// Suggested initial selection (`merged` or `gone`, never protected or stale).
    pub default_selected: bool,
}

/// Stale remote-tracking reference candidate missing on the remote server.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct StaleRemoteRefEntry {
    pub remote_name: String,
    pub ref_name: String,
    pub short_name: String,
}

/// Stash entry returned for cleanup inspection and selective drop.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupStashEntry {
    pub index: u32,
    pub oid: String,
    pub short_oid: String,
    /// ISO-8601 UTC timestamp.
    pub created_at: String,
    pub message: String,
}

/// Protection metadata resolved for the repository cleanup session.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupProtectionPolicy {
    pub default_branch: Option<String>,
    pub default_branch_source: DefaultBranchSource,
    pub protection_source: ProtectionRuleSource,
    pub protected_patterns: Vec<String>,
    pub fallback_notice: Option<String>,
}

/// Unified scan result for the Repository Cleanup modal.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RepoCleanupScanResult {
    pub repo_path: String,
    pub stale_days_threshold: u32,
    pub remote_name: Option<String>,
    pub protection: CleanupProtectionPolicy,
    pub branches: Vec<CleanupBranchEntry>,
    pub stale_remote_refs: Vec<StaleRemoteRefEntry>,
    pub remote_scan_error: Option<String>,
    pub worktrees: Vec<WorktreeStatusEntry>,
    pub stashes: Vec<CleanupStashEntry>,
}

/// Per-target skip or failure detail returned by batch cleanup operations.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupSkippedItem {
    pub target: String,
    pub reason: String,
}

/// Request to delete selected local branches with mandatory backend protection guards.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DeleteLocalBranchesRequest {
    pub repo_path: String,
    pub branch_names: Vec<String>,
    /// Allow `git branch -D` for branches whose upstream is verified `gone` (e.g. squash-merged).
    pub force_gone: bool,
    /// Allow `git branch -D` for non-merged, non-gone branches (explicit user opt-in).
    pub force_unmerged: bool,
}

/// Result of batch local branch deletion.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DeleteLocalBranchesResult {
    pub deleted: Vec<String>,
    pub skipped: Vec<CleanupSkippedItem>,
    pub summary: String,
}

/// Result of pruning stale remote-tracking references.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PruneRemoteRefsResult {
    pub remote_name: String,
    pub pruned_refs: Vec<String>,
    pub pruned_count: u32,
    pub summary: String,
}

/// Target stash entry to drop, optionally pinned by expected commit OID to prevent index drift races.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct StashDropTarget {
    pub index: u32,
    pub expected_oid: Option<String>,
}

/// Request to drop selected stashes safely in strictly descending index order.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DropStashesRequest {
    pub repo_path: String,
    pub targets: Vec<StashDropTarget>,
}

/// Result of batch stash drop.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DropStashesResult {
    pub dropped_indices: Vec<u32>,
    pub skipped: Vec<CleanupSkippedItem>,
    pub summary: String,
}
