mod agy;
mod claude;
mod cli_runner;
mod codex;
mod parser;

#[cfg(test)]
mod tests;

use std::sync::Arc;

use crate::contracts::{AiProviderKind, AppError, EffortLevel, ProviderStatus};

use self::agy::AgyProvider;
use self::claude::ClaudeProvider;
use self::cli_runner::{CommandRunner, SystemCommandRunner};
use self::codex::CodexProvider;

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
    create_provider_with_runner(kind, Arc::new(SystemCommandRunner))
}

pub(crate) fn create_provider_with_runner(
    kind: AiProviderKind,
    runner: Arc<dyn CommandRunner>,
) -> Box<dyn AiProvider> {
    match kind {
        AiProviderKind::Agy => Box::new(AgyProvider::new(runner)),
        AiProviderKind::Claude => Box::new(ClaudeProvider::new(runner)),
        AiProviderKind::Codex => Box::new(CodexProvider::new(runner)),
    }
}

/// Phase 2 (Worker E): detect installed CLIs (`agy`, `claude`, `codex`), subscription auth readiness, and available models.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(providers_count = tracing::field::Empty))]
pub async fn list_ai_providers() -> Result<Vec<ProviderStatus>, AppError> {
    crate::run_blocking(list_ai_providers_sync).await
}

pub(crate) fn list_ai_providers_sync() -> Result<Vec<ProviderStatus>, AppError> {
    let runner: Arc<dyn CommandRunner> = Arc::new(SystemCommandRunner);
    list_ai_providers_with_runner(runner)
}

pub(crate) fn list_ai_providers_with_runner(
    runner: Arc<dyn CommandRunner>,
) -> Result<Vec<ProviderStatus>, AppError> {
    let parent_span = tracing::Span::current();
    let (agy_res, claude_res, codex_res) = std::thread::scope(|scope| {
        let agy_span = parent_span.clone();
        let agy_runner = Arc::clone(&runner);
        let agy_handle = scope.spawn(move || {
            let _entered = agy_span.enter();
            create_provider_with_runner(AiProviderKind::Agy, agy_runner).check_status()
        });

        let claude_span = parent_span.clone();
        let claude_runner = Arc::clone(&runner);
        let claude_handle = scope.spawn(move || {
            let _entered = claude_span.enter();
            create_provider_with_runner(AiProviderKind::Claude, claude_runner).check_status()
        });

        let codex_res = create_provider_with_runner(AiProviderKind::Codex, runner).check_status();

        let agy_res = agy_handle.join().unwrap_or_else(|_| {
            Err(AppError::IoError(
                "agy provider status thread panicked".to_string(),
            ))
        });
        let claude_res = claude_handle.join().unwrap_or_else(|_| {
            Err(AppError::IoError(
                "claude provider status thread panicked".to_string(),
            ))
        });

        (agy_res, claude_res, codex_res)
    });

    let statuses = vec![agy_res?, claude_res?, codex_res?];
    tracing::Span::current().record("providers_count", statuses.len());
    Ok(statuses)
}
