use crate::contracts::{
    AiProviderKind, AppError, BriefingRequest, ProviderStatus, ReviewBriefing, VoiceReviewReply,
    VoiceReviewRequest,
};

/// Abstraction implemented by subscription-authenticated official CLI adapters (`agy`, `claude`, `codex`).
pub trait AiProvider: Send + Sync {
    fn kind(&self) -> AiProviderKind;
    fn check_status(&self) -> Result<ProviderStatus, AppError>;
    fn generate_briefing(&self, request: &BriefingRequest) -> Result<ReviewBriefing, AppError>;
    fn ask_review_question(
        &self,
        request: &VoiceReviewRequest,
    ) -> Result<VoiceReviewReply, AppError>;
}

/// Phase 2 (Worker E): detect installed CLIs (`agy`, `claude`, `codex`), subscription auth readiness, and available models.
#[tauri::command]
#[specta::specta]
pub fn list_ai_providers() -> Result<Vec<ProviderStatus>, AppError> {
    Err(AppError::NotImplemented(
        "list_ai_providers will be implemented in Phase 2 (ai_providers)".into(),
    ))
}
