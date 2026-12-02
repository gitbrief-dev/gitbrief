use crate::contracts::{
    AppError, BriefingRequest, GhContextItem, ReviewBriefing, SendFixRequest, SendFixResult,
    VoiceReviewReply, VoiceReviewRequest,
};

/// Phase 2 (Worker F): fetch open PRs and Issues from `gh` CLI for the given repository.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn list_pr_issues(repo_path: String) -> Result<Vec<GhContextItem>, AppError> {
    let _ = repo_path;
    Err(AppError::NotImplemented(
        "list_pr_issues will be implemented in Phase 2 (briefing)".into(),
    ))
}

/// Phase 2 (Worker F): gather Issue/PR context and generate a structured reviewer briefing.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn generate_briefing(request: BriefingRequest) -> Result<ReviewBriefing, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "generate_briefing will be implemented in Phase 2 (briefing)".into(),
    ))
}

/// Phase 2 (Worker F): answer an anchored review question or turn spoken feedback into an actionable fix plan.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn ask_review_question(request: VoiceReviewRequest) -> Result<VoiceReviewReply, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "ask_review_question will be implemented in Phase 2 (briefing)".into(),
    ))
}

/// Phase 2 (Worker F): forward a review note/fix instruction to the selected CLI agent to edit the working tree.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn send_fix_to_agent(request: SendFixRequest) -> Result<SendFixResult, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "send_fix_to_agent will be implemented in Phase 2 (briefing)".into(),
    ))
}
