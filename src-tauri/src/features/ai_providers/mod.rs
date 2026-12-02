use crate::contracts::{AiProviderKind, AppError, EffortLevel, ProviderStatus};

#[derive(Debug, Clone)]
pub struct ProviderPromptRequest {
    pub repo_path: String,
    pub model_id: String,
    pub effort: EffortLevel,
    pub prompt: String,
    pub system_prompt: Option<String>,
    pub session_id: Option<String>,
    pub json_schema: Option<String>,
    pub allow_edits: bool,
}

#[derive(Debug, Clone)]
pub struct ProviderPromptResponse {
    pub text: String,
    pub session_id: Option<String>,
}

/// Abstraction implemented by subscription-authenticated official CLI adapters (`agy`, `claude`, `codex`).
pub trait AiProvider: Send + Sync {
    fn kind(&self) -> AiProviderKind;
    fn check_status(&self) -> Result<ProviderStatus, AppError>;
    fn execute_prompt(
        &self,
        request: &ProviderPromptRequest,
    ) -> Result<ProviderPromptResponse, AppError>;
}

pub fn create_provider(kind: AiProviderKind) -> Box<dyn AiProvider> {
    let _ = kind;
    unimplemented!("Phase 2 (ai_providers) will construct provider adapters")
}

/// Phase 2 (Worker E): detect installed CLIs (`agy`, `claude`, `codex`), subscription auth readiness, and available models.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn list_ai_providers() -> Result<Vec<ProviderStatus>, AppError> {
    Err(AppError::NotImplemented(
        "list_ai_providers will be implemented in Phase 2 (ai_providers)".into(),
    ))
}
