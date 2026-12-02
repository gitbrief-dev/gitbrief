use crate::contracts::{
    AppError, BriefingRequest, ReviewBriefing, VoiceReviewReply, VoiceReviewRequest,
};

/// Phase 2 (Worker F): gather Issue/PR context and generate a structured reviewer briefing.
#[tauri::command]
#[specta::specta]
pub fn generate_briefing(request: BriefingRequest) -> Result<ReviewBriefing, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "generate_briefing will be implemented in Phase 2 (briefing)".into(),
    ))
}

/// Phase 2 (Worker F): answer an anchored review question or turn spoken feedback into an actionable fix plan.
#[tauri::command]
#[specta::specta]
pub fn ask_review_question(request: VoiceReviewRequest) -> Result<VoiceReviewReply, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "ask_review_question will be implemented in Phase 2 (briefing)".into(),
    ))
}
