use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RepoSummary {
    pub path: String,
    pub name: String,
    pub head_branch: Option<String>,
    pub is_dirty: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum RefKind {
    LocalBranch,
    RemoteBranch,
    Tag,
    Stash,
    Worktree,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RefItem {
    pub name: String,
    pub short_name: String,
    pub kind: RefKind,
    pub target_oid: String,
    pub is_head: bool,
    pub lane_hint: Option<u32>,
    /// ISO-8601 UTC timestamp of the target commit for recency sorting.
    #[serde(default)]
    pub committed_at: Option<String>,
    /// True when this branch matches the repository's resolved default branch.
    #[serde(default)]
    pub is_default_branch: bool,
    /// True when a local branch has a configured upstream whose remote-tracking ref no longer exists.
    #[serde(default)]
    pub upstream_gone: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CommitNode {
    pub oid: String,
    pub short_oid: String,
    pub message_subject: String,
    pub message_body: String,
    pub author_name: String,
    pub author_email: String,
    /// ISO-8601 UTC timestamp
    pub committed_at: String,
    pub parent_oids: Vec<String>,
    pub refs: Vec<RefItem>,
    pub lane: u32,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct GraphSnapshot {
    pub repo: RepoSummary,
    pub refs: Vec<RefItem>,
    pub commits: Vec<CommitNode>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ChangedFileSummary {
    pub path: String,
    pub old_path: Option<String>,
    pub file_name: String,
    pub module_path: String,
    pub status: FileChangeStatus,
    pub additions: u32,
    pub deletions: u32,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ChangedModuleSummary {
    pub module_path: String,
    pub files: Vec<ChangedFileSummary>,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CommitDetail {
    pub commit: CommitNode,
    pub modules: Vec<ChangedModuleSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RangeDetail {
    pub base_oid: String,
    pub head_oid: String,
    pub modules: Vec<ChangedModuleSummary>,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CloneRequest {
    pub url: String,
    pub destination_dir: String,
    pub folder_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct WorkingTreeFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileChangeStatus,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct WorkingTreeStatus {
    pub repo_path: String,
    pub head_branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub remote_name: Option<String>,
    pub remote_url: Option<String>,
    pub files: Vec<WorkingTreeFile>,
    pub staged_count: u32,
    pub unstaged_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct GitSyncResult {
    pub action: String,
    pub summary: String,
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct WorktreeStatusEntry {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub head_oid: String,
    pub is_main: bool,
    pub is_current: bool,
    pub is_dirty: bool,
    pub is_prunable: bool,
    pub is_merged: bool,
    pub can_delete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupWorktreesRequest {
    pub repo_path: String,
    pub worktree_paths: Vec<String>,
    pub prune_only: bool,
    pub force: bool,
    pub delete_branches: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CleanupWorktreesResult {
    pub removed_paths: Vec<String>,
    pub pruned_count: u32,
    pub deleted_branches: Vec<String>,
    pub skipped: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct AutoFetchResult {
    pub ahead: u32,
    pub behind: u32,
    pub refs_fingerprint: String,
}
