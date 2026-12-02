use serde::{Deserialize, Serialize};
use specta::Type;

use crate::contracts::diff::DiffTarget;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderKind {
    /// Antigravity CLI (`agy`) — default Gemini provider
    Agy,
    /// Claude Code CLI (`claude`)
    Claude,
    /// OpenAI Codex CLI (`codex`)
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum EffortLevel {
    Low,
    Medium,
    High,
    #[serde(rename = "xhigh")]
    XHigh,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ProviderAuthStatus {
    Ready,
    LoginRequired,
    CliNotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ModelOption {
    pub id: String,
    pub label: String,
    pub supported_efforts: Vec<EffortLevel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ProviderStatus {
    pub provider: AiProviderKind,
    pub status: ProviderAuthStatus,
    pub cli_version: Option<String>,
    pub models: Vec<ModelOption>,
    pub default_model_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CodeAnchor {
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct BriefingRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub issue_number: Option<u32>,
    pub pr_number: Option<u32>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct BriefingHighlight {
    pub summary: String,
    pub anchor: Option<CodeAnchor>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ReviewBriefing {
    pub title: String,
    pub source_label: String,
    pub goal: String,
    pub key_changes: Vec<BriefingHighlight>,
    pub what_to_verify: Vec<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VoiceReviewRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub anchor: Option<CodeAnchor>,
    pub prompt: String,
    pub session_id: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VoiceReviewReply {
    pub answer: String,
    pub suggested_fix_summary: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct TranscriptionResult {
    pub text: String,
    pub language: Option<String>,
    pub duration_ms: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum GhItemKind {
    PullRequest,
    Issue,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct GhContextItem {
    pub number: u32,
    pub kind: GhItemKind,
    pub title: String,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
    pub url: Option<String>,
    pub state: String,
    pub author_login: Option<String>,
    pub is_bot_author: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SendFixRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub anchor: Option<CodeAnchor>,
    pub instruction: String,
    pub session_id: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SendFixResult {
    pub summary: String,
    pub session_id: Option<String>,
    pub applied: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum VoiceModelState {
    Ready,
    Downloading,
    NotDownloaded,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VoiceModelStatus {
    pub model_id: String,
    pub state: VoiceModelState,
    pub model_path: Option<String>,
    pub downloaded_bytes: u32,
    pub total_bytes: u32,
    pub progress_pct: u32,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct BriefingScopeOptions {
    pub include_pr_overview: bool,
    pub include_file_guide: bool,
    pub include_hunk_walkthrough: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BriefingGenerationMode {
    OnDemand,
    EagerAll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BriefingGranularity {
    #[default]
    ByFile,
    ByCommit,
    ByPullRequest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BriefingScenario {
    #[default]
    PrReview,
    CatchUpRange,
    ReleaseNotes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum OverviewChangeCategory {
    NewFeature,
    BugFix,
    Improvement,
    BreakingOrNote,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct OverviewHighlightItem {
    pub category: OverviewChangeCategory,
    pub title: String,
    pub detail: String,
    pub related_ref: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum FileStepPriority {
    MustReview,
    Related,
    SkipRecommended,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RecommendedFileStep {
    pub step_index: u32,
    pub file_path: String,
    pub priority: FileStepPriority,
    pub reason: String,
    pub default_skip: bool,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RecommendedCommitStep {
    pub step_index: u32,
    pub oid: String,
    pub short_oid: String,
    pub message_subject: String,
    pub priority: FileStepPriority,
    pub reason: String,
    pub default_skip: bool,
    pub changed_files_count: u32,
    pub additions: u32,
    pub deletions: u32,
    pub pr_number: Option<u32>,
    pub unit_target: Option<DiffTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PrOverviewRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub issue_number: Option<u32>,
    pub pr_number: Option<u32>,
    pub scope: BriefingScopeOptions,
    pub mode: BriefingGenerationMode,
    pub granularity: BriefingGranularity,
    pub scenario: BriefingScenario,
    pub range_label: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PrOverviewBriefing {
    pub title: String,
    pub source_label: String,
    pub scope_badge: String,
    pub who_and_problem: String,
    pub overall_approach: String,
    pub granularity: BriefingGranularity,
    pub scenario: BriefingScenario,
    pub granularity_note: Option<String>,
    pub highlights: Vec<OverviewHighlightItem>,
    pub file_order: Vec<RecommendedFileStep>,
    pub commit_order: Vec<RecommendedCommitStep>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CallPathStep {
    pub label: String,
    pub kind: String,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct HunkWalkthroughGuide {
    pub index: u32,
    pub title: String,
    pub anchor: CodeAnchor,
    pub role: String,
    pub before_behavior: String,
    pub business_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FileWalkthroughContextSummary {
    pub file_path: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FileWalkthroughRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub file_path: String,
    pub issue_number: Option<u32>,
    pub pr_number: Option<u32>,
    pub include_hunk_walkthrough: bool,
    pub pr_goal_context: String,
    pub reviewed_contexts: Vec<FileWalkthroughContextSummary>,
    pub session_id: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FileWalkthroughBriefing {
    pub file_path: String,
    pub file_role: String,
    pub call_path: Vec<CallPathStep>,
    pub hunks: Vec<HunkWalkthroughGuide>,
    pub context_takeaway: String,
    pub session_id: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VoiceRecordingStartResult {
    pub recording_id: String,
    pub device_name: Option<String>,
    pub sample_rate: u32,
    pub channels: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VoiceWaveformPayload {
    pub recording_id: String,
    pub bars: Vec<u32>,
    pub elapsed_ms: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum PrReviewVerdict {
    Approve,
    RequestChanges,
    Comment,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SubmitPrReviewRequest {
    pub repo_path: String,
    pub pr_number: u32,
    pub verdict: PrReviewVerdict,
    pub body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum MergePrMethod {
    Merge,
    Squash,
    Rebase,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct MergePrRequest {
    pub repo_path: String,
    pub pr_number: u32,
    pub method: MergePrMethod,
    pub delete_branch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ClosePrRequest {
    pub repo_path: String,
    pub pr_number: u32,
    pub comment: Option<String>,
    pub delete_branch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PrActionResult {
    pub action: String,
    pub pr_number: u32,
    pub summary: String,
    pub head_ref: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum GhDiffSide {
    Left,
    Right,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PostPrInlineCommentRequest {
    pub repo_path: String,
    pub pr_number: u32,
    pub file_path: String,
    pub start_line: u32,
    pub end_line: u32,
    pub side: GhDiffSide,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PostPrInlineCommentResult {
    pub comment_id: Option<String>,
    pub pr_number: u32,
    pub url: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum VoiceDraftKind {
    CodeComment,
    PrReply,
    AiQuestion,
    CommitMessage,
    PrDescription,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RefineVoiceDraftRequest {
    pub repo_path: String,
    pub raw_text: String,
    pub kind: VoiceDraftKind,
    pub file_path: Option<String>,
    pub anchor: Option<CodeAnchor>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub available_model_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RefineVoiceDraftResult {
    pub refined_text: String,
    pub used_model_id: String,
    pub used_effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CommitWalkthroughRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub commit_oid: String,
    pub unit_target: Option<DiffTarget>,
    pub unit_label: Option<String>,
    pub pr_number: Option<u32>,
    pub issue_number: Option<u32>,
    pub include_file_guide: bool,
    pub include_hunk_walkthrough: bool,
    pub pr_goal_context: String,
    pub reviewed_commits: Vec<String>,
    pub session_id: Option<String>,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CommitWalkthroughBriefing {
    pub commit_oid: String,
    pub short_oid: String,
    pub message_subject: String,
    pub why_this_commit: String,
    pub what_changed: String,
    pub file_order: Vec<RecommendedFileStep>,
    pub context_takeaway: String,
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
    pub session_id: Option<String>,
}
