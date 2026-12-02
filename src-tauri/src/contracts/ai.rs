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
