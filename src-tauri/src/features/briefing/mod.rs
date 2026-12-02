mod gh;
mod prompt;

#[cfg(test)]
mod tests;

use std::path::Path;

use git2::Repository;

use crate::contracts::{
    AppError, BriefingRequest, DiffRequest, DiffTarget, GhContextItem, ModuleDiffStream,
    ReviewBriefing, SendFixRequest, SendFixResult, VoiceReviewReply, VoiceReviewRequest,
};
use crate::features::ai_providers::{create_provider, AiProvider, ProviderPromptRequest};
use crate::features::diff_engine::get_module_diff;

use self::gh::{fetch_issue_detail, fetch_pr_and_issues, fetch_pr_detail};
use self::prompt::{
    briefing_json_schema, build_briefing_prompts, build_review_question_prompts,
    build_send_fix_prompts, build_send_fix_result, default_source_label,
    parse_review_briefing_response, parse_voice_review_reply, voice_review_json_schema,
};

/// Phase 3: resolve a PR number to a concrete `DiffTarget` via local refs or `gh` CLI.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(pr_number = pr_number))]
pub fn resolve_pr_diff_target(repo_path: String, pr_number: u32) -> Result<DiffTarget, AppError> {
    let _ = (repo_path, pr_number);
    Err(AppError::GitError(
        "resolve_pr_diff_target not implemented yet".to_string(),
    ))
}

/// Phase 2 (Worker F): fetch open PRs and Issues from `gh` CLI for the given repository.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(items_count = tracing::field::Empty))]
pub fn list_pr_issues(repo_path: String) -> Result<Vec<GhContextItem>, AppError> {
    let repo_root = resolve_repo_root(&repo_path)?;
    let items = fetch_pr_and_issues(&repo_root)?;
    tracing::Span::current().record("items_count", items.len());
    Ok(items)
}

/// Phase 2 (Worker F): gather Issue/PR context and generate a structured reviewer briefing.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        has_pr = request.pr_number.is_some(),
        has_issue = request.issue_number.is_some(),
        diff_files = tracing::field::Empty,
        prompt_chars = tracing::field::Empty,
        key_changes_count = tracing::field::Empty
    )
)]
pub fn generate_briefing(request: BriefingRequest) -> Result<ReviewBriefing, AppError> {
    let provider = create_provider(request.provider);
    generate_briefing_with_provider(request, provider.as_ref())
}

/// Phase 2 (Worker F): answer an anchored review question or turn spoken feedback into an actionable fix plan.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        has_anchor = request.anchor.is_some(),
        has_session_id = request.session_id.is_some(),
        prompt_chars = tracing::field::Empty,
        has_suggested_fix = tracing::field::Empty
    )
)]
pub fn ask_review_question(request: VoiceReviewRequest) -> Result<VoiceReviewReply, AppError> {
    let provider = create_provider(request.provider);
    ask_review_question_with_provider(request, provider.as_ref())
}

/// Phase 2 (Worker F): forward a review note/fix instruction to the selected CLI agent to edit the working tree.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        has_anchor = request.anchor.is_some(),
        has_session_id = request.session_id.is_some(),
        prompt_chars = tracing::field::Empty,
        applied = tracing::field::Empty
    )
)]
pub fn send_fix_to_agent(request: SendFixRequest) -> Result<SendFixResult, AppError> {
    let provider = create_provider(request.provider);
    send_fix_to_agent_with_provider(request, provider.as_ref())
}

pub(crate) fn generate_briefing_with_provider(
    request: BriefingRequest,
    provider: &dyn AiProvider,
) -> Result<ReviewBriefing, AppError> {
    let repo_root = resolve_repo_root(&request.repo_path)?;
    let diff_stream = load_target_diff(&request.repo_path, &request.target, None)?;

    let pr_detail = request
        .pr_number
        .and_then(|num| fetch_pr_detail(&repo_root, num));
    let issue_detail = request
        .issue_number
        .and_then(|num| fetch_issue_detail(&repo_root, num));

    let source_label =
        default_source_label(&request.target, pr_detail.as_ref(), issue_detail.as_ref());

    let (system_prompt, prompt) = build_briefing_prompts(
        &request,
        pr_detail.as_ref(),
        issue_detail.as_ref(),
        &diff_stream,
        &source_label,
    );

    let span = tracing::Span::current();
    span.record("diff_files", diff_stream.files.len());
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: None,
        json_schema: Some(briefing_json_schema()),
        allow_edits: false,
    })?;

    let briefing = parse_review_briefing_response(
        &response.text,
        &request,
        &source_label,
        response.session_id,
    )?;
    span.record("key_changes_count", briefing.key_changes.len());
    Ok(briefing)
}

pub(crate) fn ask_review_question_with_provider(
    request: VoiceReviewRequest,
    provider: &dyn AiProvider,
) -> Result<VoiceReviewReply, AppError> {
    if request.prompt.trim().is_empty() {
        return Err(AppError::IoError(
            "Review question prompt must not be empty".into(),
        ));
    }

    let _ = resolve_repo_root(&request.repo_path)?;
    let diff_stream = load_target_diff(&request.repo_path, &request.target, None)?;
    let anchor_stream = match &request.anchor {
        Some(anchor) => load_target_diff(
            &request.repo_path,
            &request.target,
            Some(anchor.file_path.as_str()),
        )
        .ok(),
        None => None,
    };

    let (system_prompt, prompt) =
        build_review_question_prompts(&request, &diff_stream, anchor_stream.as_ref());

    let span = tracing::Span::current();
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: request.session_id.clone(),
        json_schema: Some(voice_review_json_schema()),
        allow_edits: false,
    })?;

    let reply =
        parse_voice_review_reply(&response.text, response.session_id.or(request.session_id))?;
    span.record("has_suggested_fix", reply.suggested_fix_summary.is_some());
    Ok(reply)
}

pub(crate) fn send_fix_to_agent_with_provider(
    request: SendFixRequest,
    provider: &dyn AiProvider,
) -> Result<SendFixResult, AppError> {
    if request.instruction.trim().is_empty() {
        return Err(AppError::IoError(
            "Fix instruction must not be empty".into(),
        ));
    }

    let _ = resolve_repo_root(&request.repo_path)?;
    let diff_stream = load_target_diff(&request.repo_path, &request.target, None)?;
    let anchor_stream = match &request.anchor {
        Some(anchor) => load_target_diff(
            &request.repo_path,
            &request.target,
            Some(anchor.file_path.as_str()),
        )
        .ok(),
        None => None,
    };

    let (system_prompt, prompt) =
        build_send_fix_prompts(&request, &diff_stream, anchor_stream.as_ref());

    let span = tracing::Span::current();
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: request.session_id.clone(),
        json_schema: None,
        allow_edits: true,
    })?;

    let result = build_send_fix_result(&response.text, response.session_id.or(request.session_id));
    span.record("applied", result.applied);
    Ok(result)
}

fn resolve_repo_root(repo_path: &str) -> Result<std::path::PathBuf, AppError> {
    let repo = Repository::discover(Path::new(repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    Ok(repo.workdir().unwrap_or_else(|| repo.path()).to_path_buf())
}

fn load_target_diff(
    repo_path: &str,
    target: &DiffTarget,
    file_filter: Option<&str>,
) -> Result<ModuleDiffStream, AppError> {
    get_module_diff(DiffRequest {
        repo_path: repo_path.to_string(),
        target: target.clone(),
        module_filter: None,
        file_filter: file_filter.map(str::to_string),
        ignore_whitespace: false,
    })
}
