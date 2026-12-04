pub(crate) mod gh;
mod pr_reading;
mod prompt;
pub use pr_reading::{
    load_issue_discussions, load_issue_reading_overview, load_linked_review_issue,
    load_linked_review_pr, load_pr_reading_documents, open_review_url, summarize_review_documents,
};

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use git2::{Commit, Delta, DiffFindOptions, DiffOptions, Oid, Repository, Sort};
use serde::Deserialize;

use crate::contracts::{
    AppError, BriefingGranularity, BriefingRequest, ClosePrRequest, CommitWalkthroughBriefing,
    CommitWalkthroughRequest, DiffRequest, DiffTarget, FileWalkthroughBriefing,
    FileWalkthroughRequest, GhContextItem, MergePrRequest, ModuleDiffStream,
    PostPrInlineCommentRequest, PostPrInlineCommentResult, PrActionResult, PrOverviewBriefing,
    PrOverviewRequest, RefineVoiceDraftRequest, RefineVoiceDraftResult, ReviewBriefing,
    SendFixRequest, SendFixResult, SubmitPrReviewRequest, VoiceReviewReply, VoiceReviewRequest,
};
use crate::features::ai_providers::{create_provider, AiProvider, ProviderPromptRequest};
use crate::features::diff_engine::get_module_diff_sync;

use self::gh::{
    execute_close_pull_request, execute_merge_pull_request, execute_post_pr_inline_comment,
    execute_submit_pr_review, fetch_issue_detail, fetch_issue_detail_with_runner,
    fetch_pr_and_issues, fetch_pr_detail, fetch_pr_detail_with_runner, fetch_pr_view,
    validate_post_pr_inline_comment_request, validate_pr_number, GhCliFailure, GhItemDetail,
    GhPrView, GhRunner, SystemGhRunner,
};
use self::prompt::{
    briefing_json_schema, build_briefing_prompts, build_commit_walkthrough_prompts_with_unit,
    build_file_walkthrough_prompts, build_pr_overview_prompts_for_commits,
    build_refine_voice_draft_prompts, build_review_question_prompts, build_send_fix_prompts,
    build_send_fix_result, commit_walkthrough_json_schema, default_source_label,
    extract_file_hunks, file_walkthrough_json_schema, is_boilerplate_skip_file,
    parse_commit_walkthrough_response, parse_file_walkthrough_response,
    parse_pr_overview_response_with_options, parse_review_briefing_response,
    parse_voice_draft_refinement_response, parse_voice_review_reply, pr_overview_json_schema_for,
    voice_draft_refinement_json_schema, voice_review_json_schema, TargetCommitInfo,
};

const MAX_RANGE_COMMITS: usize = 60;

/// Phase 3: resolve a PR number to a concrete `DiffTarget` via local refs or `gh` CLI.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(pr_number = pr_number))]
pub async fn resolve_pr_diff_target(
    repo_path: String,
    pr_number: u32,
) -> Result<DiffTarget, AppError> {
    crate::run_blocking(move || resolve_pr_diff_target_sync(repo_path, pr_number)).await
}

/// Resolve a commit OID to `DiffTarget::Commit`, fetching the PR ref or commit from remote if missing locally.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        has_pr_number = pr_number.is_some(),
        resolution_source = tracing::field::Empty
    )
)]
pub async fn resolve_commit_diff_target(
    repo_path: String,
    commit_oid: String,
    pr_number: Option<u32>,
) -> Result<DiffTarget, AppError> {
    crate::run_blocking(move || resolve_commit_diff_target_sync(repo_path, commit_oid, pr_number))
        .await
}

pub(crate) fn resolve_commit_diff_target_sync(
    repo_path: String,
    commit_oid: String,
    pr_number: Option<u32>,
) -> Result<DiffTarget, AppError> {
    let trimmed = commit_oid.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidRevision(
            "コミット OID を指定してください。".to_string(),
        ));
    }
    let repo = Repository::discover(Path::new(&repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    let repo_root = repo_git_path(&repo);
    let span = tracing::Span::current();

    if let Some(oid) = resolve_commit_oid(&repo, trimmed) {
        span.record("resolution_source", "local");
        return Ok(DiffTarget::Commit {
            oid: oid.to_string(),
        });
    }

    if let Some(remote) = select_remote_name(&repo) {
        if let Some(num) = pr_number.filter(|n| *n > 0) {
            if fetch_pr_head_ref(&repo_root, &remote, num) {
                if let Some(oid) = resolve_commit_oid(&repo, trimmed) {
                    span.record("resolution_source", "pr_ref_fetch");
                    return Ok(DiffTarget::Commit {
                        oid: oid.to_string(),
                    });
                }
            }
        }
        if is_safe_git_ref_name(trimmed) && run_git_fetch(&repo_root, &remote, trimmed) {
            if let Some(oid) = resolve_commit_oid(&repo, trimmed) {
                span.record("resolution_source", "direct_oid_fetch");
                return Ok(DiffTarget::Commit {
                    oid: oid.to_string(),
                });
            }
        }
    }

    Err(AppError::InvalidRevision(format!(
        "コミット `{trimmed}` をローカル Git オブジェクトへ解決できませんでした。リモートから fetch できる状態か確認してください。"
    )))
}

pub(crate) fn resolve_pr_diff_target_sync(
    repo_path: String,
    pr_number: u32,
) -> Result<DiffTarget, AppError> {
    if pr_number == 0 {
        return Err(AppError::InvalidRevision(
            "PR番号には1以上の整数を指定してください。".to_string(),
        ));
    }

    let repo = Repository::discover(Path::new(&repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    let repo_root = repo_git_path(&repo);
    let gh_result = fetch_pr_view(&repo_root, pr_number);
    resolve_pr_diff_target_with_gh(&repo, &repo_root, pr_number, gh_result)
}

/// Phase 2 (Worker F): fetch open PRs and Issues from `gh` CLI for the given repository.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(items_count = tracing::field::Empty))]
pub async fn list_pr_issues(repo_path: String) -> Result<Vec<GhContextItem>, AppError> {
    crate::run_blocking(move || list_pr_issues_sync(repo_path)).await
}

pub(crate) fn list_pr_issues_sync(repo_path: String) -> Result<Vec<GhContextItem>, AppError> {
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
pub async fn generate_briefing(request: BriefingRequest) -> Result<ReviewBriefing, AppError> {
    crate::run_blocking(move || generate_briefing_sync(request)).await
}

pub(crate) fn generate_briefing_sync(request: BriefingRequest) -> Result<ReviewBriefing, AppError> {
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
pub async fn ask_review_question(
    request: VoiceReviewRequest,
) -> Result<VoiceReviewReply, AppError> {
    crate::run_blocking(move || ask_review_question_sync(request)).await
}

pub(crate) fn ask_review_question_sync(
    request: VoiceReviewRequest,
) -> Result<VoiceReviewReply, AppError> {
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
pub async fn send_fix_to_agent(request: SendFixRequest) -> Result<SendFixResult, AppError> {
    crate::run_blocking(move || send_fix_to_agent_sync(request)).await
}

pub(crate) fn send_fix_to_agent_sync(request: SendFixRequest) -> Result<SendFixResult, AppError> {
    let provider = create_provider(request.provider);
    send_fix_to_agent_with_provider(request, provider.as_ref())
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        has_pr = request.pr_number.is_some(),
        has_issue = request.issue_number.is_some(),
        mode = ?request.mode,
        granularity = ?request.granularity,
        scenario = ?request.scenario,
        effective_granularity = tracing::field::Empty,
        diff_files = tracing::field::Empty,
        prompt_chars = tracing::field::Empty,
        file_order_count = tracing::field::Empty,
        commit_order_count = tracing::field::Empty,
        highlights_count = tracing::field::Empty
    )
)]
pub async fn generate_pr_overview(
    request: PrOverviewRequest,
) -> Result<PrOverviewBriefing, AppError> {
    crate::run_blocking(move || generate_pr_overview_sync(request)).await
}

pub(crate) fn generate_pr_overview_sync(
    request: PrOverviewRequest,
) -> Result<PrOverviewBriefing, AppError> {
    let provider = create_provider(request.provider);
    generate_pr_overview_with_deps(request, provider.as_ref(), &SystemGhRunner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        commit_oid = %request.commit_oid,
        has_unit_target = request.unit_target.is_some(),
        prompt_chars = tracing::field::Empty,
        file_order_count = tracing::field::Empty
    )
)]
pub async fn generate_commit_walkthrough(
    request: CommitWalkthroughRequest,
) -> Result<CommitWalkthroughBriefing, AppError> {
    crate::run_blocking(move || generate_commit_walkthrough_sync(request)).await
}

pub(crate) fn generate_commit_walkthrough_sync(
    request: CommitWalkthroughRequest,
) -> Result<CommitWalkthroughBriefing, AppError> {
    let provider = create_provider(request.provider);
    generate_commit_walkthrough_with_deps(request, provider.as_ref(), &SystemGhRunner)
}

pub(crate) fn generate_commit_walkthrough_with_deps(
    request: CommitWalkthroughRequest,
    provider: &dyn AiProvider,
    gh_runner: &dyn GhRunner,
) -> Result<CommitWalkthroughBriefing, AppError> {
    let trimmed_oid = request.commit_oid.trim();
    if trimmed_oid.is_empty() {
        return Err(AppError::InvalidRevision(
            "案内対象のコミット OID を指定してください。".into(),
        ));
    }

    let repo = Repository::discover(Path::new(&request.repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{}: {err}", request.repo_path)))?;
    let repo_root = repo_git_path(&repo);
    let commit = resolve_commit_by_rev(&repo, trimmed_oid)?;
    let full_oid = commit.id().to_string();
    let short_oid: String = full_oid.chars().take(7).collect();
    let display_short_oid = request
        .unit_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(short_oid);
    let (message_subject, message_body) = extract_commit_message_parts(&commit);

    let effective_diff_target = request
        .unit_target
        .clone()
        .unwrap_or_else(|| DiffTarget::Commit {
            oid: full_oid.clone(),
        });
    let diff_stream = load_target_diff(&request.repo_path, &effective_diff_target, None)?;
    let unit_commits = if matches!(effective_diff_target, DiffTarget::Range { .. }) {
        collect_target_commits(&request.repo_path, &effective_diff_target)?
    } else {
        Vec::new()
    };

    let fallback_gh_detail = fetch_fallback_gh_detail_if_missing(
        &repo_root,
        &request.pr_goal_context,
        request.pr_number,
        request.issue_number,
        gh_runner,
    );

    let (system_prompt, prompt) = build_commit_walkthrough_prompts_with_unit(
        &request,
        &full_oid,
        &display_short_oid,
        &message_subject,
        &message_body,
        &diff_stream,
        &unit_commits,
        fallback_gh_detail.as_ref(),
    );

    let span = tracing::Span::current();
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: request.session_id.clone(),
        json_schema: Some(commit_walkthrough_json_schema()),
        allow_edits: false,
    })?;

    let merged_session_id = response.session_id.or_else(|| request.session_id.clone());
    let walkthrough = parse_commit_walkthrough_response(
        &response.text,
        &request,
        &full_oid,
        &display_short_oid,
        &message_subject,
        &diff_stream,
        merged_session_id,
    )?;
    span.record("file_order_count", walkthrough.file_order.len());
    Ok(walkthrough)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        provider = ?request.provider,
        has_pr = request.pr_number.is_some(),
        has_issue = request.issue_number.is_some(),
        include_hunk_walkthrough = request.include_hunk_walkthrough,
        reviewed_contexts_count = request.reviewed_contexts.len(),
        has_session_id = request.session_id.is_some(),
        prompt_chars = tracing::field::Empty,
        hunks_count = tracing::field::Empty
    )
)]
pub async fn generate_file_walkthrough(
    request: FileWalkthroughRequest,
) -> Result<FileWalkthroughBriefing, AppError> {
    crate::run_blocking(move || generate_file_walkthrough_sync(request)).await
}

pub(crate) fn generate_file_walkthrough_sync(
    request: FileWalkthroughRequest,
) -> Result<FileWalkthroughBriefing, AppError> {
    let provider = create_provider(request.provider);
    generate_file_walkthrough_with_deps(request, provider.as_ref(), &SystemGhRunner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        pr_number = request.pr_number,
        verdict = ?request.verdict,
        body_chars = request.body.trim().chars().count()
    )
)]
pub async fn submit_pr_review(request: SubmitPrReviewRequest) -> Result<PrActionResult, AppError> {
    crate::run_blocking(move || submit_pr_review_sync(request)).await
}

pub(crate) fn submit_pr_review_sync(
    request: SubmitPrReviewRequest,
) -> Result<PrActionResult, AppError> {
    submit_pr_review_with_runner(request, &SystemGhRunner)
}

pub(crate) fn submit_pr_review_with_runner(
    request: SubmitPrReviewRequest,
    gh_runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;
    let repo_root = resolve_repo_root(&request.repo_path)?;
    execute_submit_pr_review(&repo_root, &request, gh_runner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        pr_number = request.pr_number,
        method = ?request.method,
        delete_branch = request.delete_branch
    )
)]
pub async fn merge_pull_request(request: MergePrRequest) -> Result<PrActionResult, AppError> {
    crate::run_blocking(move || merge_pull_request_sync(request)).await
}

pub(crate) fn merge_pull_request_sync(request: MergePrRequest) -> Result<PrActionResult, AppError> {
    merge_pull_request_with_runner(request, &SystemGhRunner)
}

pub(crate) fn merge_pull_request_with_runner(
    request: MergePrRequest,
    gh_runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;
    let repo_root = resolve_repo_root(&request.repo_path)?;
    execute_merge_pull_request(&repo_root, &request, gh_runner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        pr_number = request.pr_number,
        has_comment = request.comment.as_deref().is_some_and(|c| !c.trim().is_empty()),
        delete_branch = request.delete_branch
    )
)]
pub async fn close_pull_request(request: ClosePrRequest) -> Result<PrActionResult, AppError> {
    crate::run_blocking(move || close_pull_request_sync(request)).await
}

pub(crate) fn close_pull_request_sync(request: ClosePrRequest) -> Result<PrActionResult, AppError> {
    close_pull_request_with_runner(request, &SystemGhRunner)
}

pub(crate) fn close_pull_request_with_runner(
    request: ClosePrRequest,
    gh_runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;
    let repo_root = resolve_repo_root(&request.repo_path)?;
    execute_close_pull_request(&repo_root, &request, gh_runner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        pr_number = request.pr_number,
        start_line = request.start_line,
        end_line = request.end_line,
        is_multiline = request.end_line > request.start_line,
        side = ?request.side,
        has_suggestion = request.body.contains("```suggestion"),
        body_chars = request.body.trim().chars().count()
    )
)]
pub async fn post_pr_inline_comment(
    request: PostPrInlineCommentRequest,
) -> Result<PostPrInlineCommentResult, AppError> {
    crate::run_blocking(move || post_pr_inline_comment_sync(request)).await
}

pub(crate) fn post_pr_inline_comment_sync(
    request: PostPrInlineCommentRequest,
) -> Result<PostPrInlineCommentResult, AppError> {
    post_pr_inline_comment_with_runner(request, &SystemGhRunner)
}

pub(crate) fn post_pr_inline_comment_with_runner(
    request: PostPrInlineCommentRequest,
    gh_runner: &dyn GhRunner,
) -> Result<PostPrInlineCommentResult, AppError> {
    let _ = validate_post_pr_inline_comment_request(&request)?;
    let repo_root = resolve_repo_root(&request.repo_path)?;
    execute_post_pr_inline_comment(&repo_root, &request, gh_runner)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        kind = ?request.kind,
        provider = ?request.provider,
        raw_chars = request.raw_text.trim().chars().count(),
        has_anchor = request.anchor.is_some(),
        used_model_id = tracing::field::Empty,
        refined_chars = tracing::field::Empty
    )
)]
pub async fn refine_voice_draft(
    request: RefineVoiceDraftRequest,
) -> Result<RefineVoiceDraftResult, AppError> {
    crate::run_blocking(move || refine_voice_draft_sync(request)).await
}

pub(crate) fn refine_voice_draft_sync(
    request: RefineVoiceDraftRequest,
) -> Result<RefineVoiceDraftResult, AppError> {
    let provider = create_provider(request.provider);
    refine_voice_draft_with_provider(request, provider.as_ref())
}

pub(crate) fn refine_voice_draft_with_provider(
    request: RefineVoiceDraftRequest,
    provider: &dyn AiProvider,
) -> Result<RefineVoiceDraftResult, AppError> {
    let trimmed_raw = request.raw_text.trim();
    if trimmed_raw.is_empty() {
        return Err(AppError::IoError(
            "整形する音声テキストが空です。".to_string(),
        ));
    }

    let (used_model_id, used_effort) = crate::features::ai_providers::resolve_fast_refinement_model(
        request.provider,
        &request.model_id,
        &request.available_model_ids,
    );

    let effective_repo_path = if request.repo_path.trim().is_empty() {
        std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| std::env::temp_dir().to_string_lossy().into_owned())
    } else {
        request.repo_path.trim().to_string()
    };

    let (system_prompt, prompt) = build_refine_voice_draft_prompts(&request);
    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: effective_repo_path,
        model_id: used_model_id.clone(),
        effort: used_effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: None,
        json_schema: Some(voice_draft_refinement_json_schema()),
        allow_edits: false,
    })?;

    let refined_text = parse_voice_draft_refinement_response(&response.text, trimmed_raw);

    let span = tracing::Span::current();
    span.record("used_model_id", used_model_id.as_str());
    span.record("refined_chars", refined_text.chars().count());

    Ok(RefineVoiceDraftResult {
        refined_text,
        used_model_id,
        used_effort,
    })
}

pub(crate) fn generate_pr_overview_with_deps(
    request: PrOverviewRequest,
    provider: &dyn AiProvider,
    gh_runner: &dyn GhRunner,
) -> Result<PrOverviewBriefing, AppError> {
    if matches!(request.target, DiffTarget::WorkingTree) {
        match request.granularity {
            BriefingGranularity::ByCommit => {
                return Err(AppError::InvalidRevision(
                    "コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
                        .into(),
                ));
            }
            BriefingGranularity::ByPullRequest => {
                return Err(AppError::InvalidRevision(
                    "PR単位・コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
                        .into(),
                ));
            }
            BriefingGranularity::ByFile => {}
        }
    }

    let repo_root = resolve_repo_root(&request.repo_path)?;
    let pr_detail = request
        .pr_number
        .and_then(|num| fetch_pr_detail_with_runner(&repo_root, num, gh_runner));
    let issue_detail = request
        .issue_number
        .and_then(|num| fetch_issue_detail_with_runner(&repo_root, num, gh_runner));

    let (commits, effective_granularity, granularity_note) = match request.granularity {
        BriefingGranularity::ByFile => (Vec::new(), BriefingGranularity::ByFile, None),
        BriefingGranularity::ByCommit => (
            collect_target_commits(&request.repo_path, &request.target)?,
            BriefingGranularity::ByCommit,
            None,
        ),
        BriefingGranularity::ByPullRequest => collect_target_pr_units_internal(
            &request.repo_path,
            &request.target,
            Some((&repo_root, gh_runner)),
        )?,
    };
    let diff_stream = load_target_diff(&request.repo_path, &request.target, None)?;

    let source_label = if pr_detail.is_none() && issue_detail.is_none() {
        request
            .range_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_source_label(&request.target, None, None))
    } else {
        default_source_label(&request.target, pr_detail.as_ref(), issue_detail.as_ref())
    };

    let (system_prompt, prompt) = build_pr_overview_prompts_for_commits(
        &request,
        pr_detail.as_ref(),
        issue_detail.as_ref(),
        &diff_stream,
        &commits,
        effective_granularity,
        &source_label,
    );

    let span = tracing::Span::current();
    span.record(
        "effective_granularity",
        tracing::field::debug(effective_granularity),
    );
    span.record("diff_files", diff_stream.files.len());
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: None,
        json_schema: Some(pr_overview_json_schema_for(
            effective_granularity,
            request.scenario,
        )),
        allow_edits: false,
    })?;

    let overview = parse_pr_overview_response_with_options(
        &response.text,
        &request,
        pr_detail.as_ref(),
        issue_detail.as_ref(),
        &diff_stream,
        &commits,
        effective_granularity,
        granularity_note,
        &source_label,
        response.session_id,
    )?;
    span.record("file_order_count", overview.file_order.len());
    span.record("commit_order_count", overview.commit_order.len());
    span.record("highlights_count", overview.highlights.len());
    Ok(overview)
}

pub(crate) fn generate_file_walkthrough_with_deps(
    request: FileWalkthroughRequest,
    provider: &dyn AiProvider,
    gh_runner: &dyn GhRunner,
) -> Result<FileWalkthroughBriefing, AppError> {
    let normalized_file_path = request.file_path.trim().trim_start_matches("./");
    if normalized_file_path.is_empty() {
        return Err(AppError::InvalidRevision(
            "案内対象のファイルパスを指定してください。".to_string(),
        ));
    }

    let repo_root = resolve_repo_root(&request.repo_path)?;
    let diff_stream = load_target_diff(
        &request.repo_path,
        &request.target,
        Some(normalized_file_path),
    )?;

    let file_diff = diff_stream
        .files
        .iter()
        .find(|f| f.path == normalized_file_path)
        .or_else(|| diff_stream.files.first())
        .ok_or_else(|| {
            AppError::InvalidRevision(format!(
                "指定されたファイル `{normalized_file_path}` の変更差分が見つかりませんでした。"
            ))
        })?;

    let extracted_hunks = if request.include_hunk_walkthrough {
        extract_file_hunks(file_diff)
    } else {
        Vec::new()
    };

    let fallback_gh_detail = fetch_fallback_gh_detail_if_missing(
        &repo_root,
        &request.pr_goal_context,
        request.pr_number,
        request.issue_number,
        gh_runner,
    );

    let (system_prompt, prompt) = build_file_walkthrough_prompts(
        &request,
        file_diff,
        &extracted_hunks,
        fallback_gh_detail.as_ref(),
    );

    let span = tracing::Span::current();
    span.record("prompt_chars", prompt.len());

    let response = provider.execute_prompt(&ProviderPromptRequest {
        repo_path: request.repo_path.clone(),
        model_id: request.model_id.clone(),
        effort: request.effort,
        prompt,
        system_prompt: Some(system_prompt),
        session_id: request.session_id.clone(),
        json_schema: Some(file_walkthrough_json_schema(
            request.include_hunk_walkthrough,
        )),
        allow_edits: false,
    })?;

    let merged_session_id = response.session_id.or_else(|| request.session_id.clone());
    let walkthrough = parse_file_walkthrough_response(
        &response.text,
        &request,
        file_diff,
        &extracted_hunks,
        merged_session_id,
    )?;
    span.record("hunks_count", walkthrough.hunks.len());
    Ok(walkthrough)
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
    drop(diff_stream);
    crate::memory::maybe_trim_after_heavy_command();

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
    drop(anchor_stream);
    drop(diff_stream);
    crate::memory::maybe_trim_after_heavy_command();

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
    drop(anchor_stream);
    drop(diff_stream);
    crate::memory::maybe_trim_after_heavy_command();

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

#[tracing::instrument(
    skip_all,
    fields(
        pr_number = pr_number,
        resolution_source = tracing::field::Empty,
        used_merge_base = tracing::field::Empty
    )
)]
pub(crate) fn resolve_pr_diff_target_with_gh(
    repo: &Repository,
    repo_root: &Path,
    pr_number: u32,
    gh_result: Result<GhPrView, GhCliFailure>,
) -> Result<DiffTarget, AppError> {
    if pr_number == 0 {
        return Err(AppError::InvalidRevision(
            "PR番号には1以上の整数を指定してください。".to_string(),
        ));
    }

    let remote_name = select_remote_name(repo);
    let span = tracing::Span::current();

    match gh_result {
        Ok(view) => {
            let (base_oid, head_oid, used_mb) =
                resolve_pr_from_view(repo, repo_root, pr_number, remote_name.as_deref(), &view)?;
            span.record("resolution_source", "gh_pr_view");
            span.record("used_merge_base", used_mb);
            Ok(DiffTarget::Range {
                base_oid: base_oid.to_string(),
                head_oid: head_oid.to_string(),
            })
        }
        Err(gh_failure) => {
            if let Some((base_oid, head_oid, used_mb)) = resolve_pr_from_local_or_fetch(
                repo,
                repo_root,
                pr_number,
                remote_name.as_deref(),
                &gh_failure,
            ) {
                span.record("resolution_source", "local_ref_fallback");
                span.record("used_merge_base", used_mb);
                return Ok(DiffTarget::Range {
                    base_oid: base_oid.to_string(),
                    head_oid: head_oid.to_string(),
                });
            }

            Err(format_gh_pr_resolution_error(pr_number, &gh_failure))
        }
    }
}

#[tracing::instrument(skip_all, fields(pr_number = pr_number, has_remote = remote_name.is_some()))]
fn resolve_pr_from_view(
    repo: &Repository,
    repo_root: &Path,
    pr_number: u32,
    remote_name: Option<&str>,
    view: &GhPrView,
) -> Result<(Oid, Oid, bool), AppError> {
    let head_oid = resolve_pr_head_oid(repo, repo_root, pr_number, remote_name, view);
    let base_oid = resolve_pr_base_oid(repo, repo_root, remote_name, view);

    match (base_oid, head_oid) {
        (Some(base), Some(head)) => {
            let (final_base, used_mb) = resolve_merge_base_or_fallback(repo, base, head);
            Ok((final_base, head, used_mb))
        }
        _ => {
            let base_hint = view.base_ref_name.as_deref().unwrap_or("不明");
            let head_hint = view.head_ref_name.as_deref().unwrap_or("不明");
            let remote_hint = remote_name.unwrap_or("origin");
            Err(AppError::GitError(format!(
                "PR #{pr_number} のベース（{base_hint}）またはヘッド（{head_hint}）コミットをローカル Git オブジェクトへ解決できませんでした。リモート \"{remote_hint}\" から fetch できる状態か確認してください。"
            )))
        }
    }
}

#[tracing::instrument(skip_all, fields(pr_number = pr_number, resolved = tracing::field::Empty))]
fn resolve_pr_from_local_or_fetch(
    repo: &Repository,
    repo_root: &Path,
    pr_number: u32,
    remote_name: Option<&str>,
    gh_failure: &GhCliFailure,
) -> Option<(Oid, Oid, bool)> {
    let mut head_oid = resolve_local_pr_head_oid(repo, remote_name, pr_number);
    if head_oid.is_none() && *gh_failure != GhCliFailure::NoRemote {
        if let Some(remote) = remote_name {
            if fetch_pr_head_ref(repo_root, remote, pr_number) {
                head_oid = resolve_local_pr_head_oid(repo, Some(remote), pr_number);
            }
        }
    }

    let head = match head_oid {
        Some(oid) => oid,
        None => {
            tracing::Span::current().record("resolved", false);
            return None;
        }
    };

    let base = match resolve_fallback_base_oid(repo, repo_root, remote_name, head) {
        Some(oid) => oid,
        None => {
            tracing::Span::current().record("resolved", false);
            return None;
        }
    };

    let (final_base, used_mb) = resolve_merge_base_or_fallback(repo, base, head);
    tracing::Span::current().record("resolved", true);
    Some((final_base, head, used_mb))
}

fn resolve_pr_head_oid(
    repo: &Repository,
    repo_root: &Path,
    pr_number: u32,
    remote_name: Option<&str>,
    view: &GhPrView,
) -> Option<Oid> {
    if let Some(oid_str) = view.head_ref_oid.as_deref() {
        if let Some(oid) = resolve_commit_oid(repo, oid_str) {
            return Some(oid);
        }
    }

    if let Some(remote) = remote_name {
        let _ = fetch_pr_head_ref(repo_root, remote, pr_number);
        if let Some(oid_str) = view.head_ref_oid.as_deref() {
            if let Some(oid) = resolve_commit_oid(repo, oid_str) {
                return Some(oid);
            }
        }
        if let Some(oid) = resolve_local_pr_head_oid(repo, Some(remote), pr_number) {
            return Some(oid);
        }

        if let Some(head_ref) = view.head_ref_name.as_deref() {
            if fetch_branch_ref(repo_root, remote, head_ref) {
                if let Some(oid_str) = view.head_ref_oid.as_deref() {
                    if let Some(oid) = resolve_commit_oid(repo, oid_str) {
                        return Some(oid);
                    }
                }
                let remote_ref = format!("refs/remotes/{remote}/{head_ref}");
                if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                    return Some(oid);
                }
            }
        }

        if let Some(oid_str) = view.head_ref_oid.as_deref() {
            if is_safe_git_ref_name(oid_str) && run_git_fetch(repo_root, remote, oid_str) {
                if let Some(oid) = resolve_commit_oid(repo, oid_str) {
                    return Some(oid);
                }
            }
        }
    }

    if let Some(oid) = resolve_local_pr_head_oid(repo, remote_name, pr_number) {
        return Some(oid);
    }

    if let Some(head_ref) = view.head_ref_name.as_deref() {
        if let Some(remote) = remote_name {
            let remote_ref = format!("refs/remotes/{remote}/{head_ref}");
            if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                return Some(oid);
            }
        }
        let local_ref = format!("refs/heads/{head_ref}");
        if let Some(oid) = resolve_commit_oid(repo, &local_ref) {
            return Some(oid);
        }
    }

    None
}

fn resolve_pr_base_oid(
    repo: &Repository,
    repo_root: &Path,
    remote_name: Option<&str>,
    view: &GhPrView,
) -> Option<Oid> {
    if let Some(oid_str) = view.base_ref_oid.as_deref() {
        if let Some(oid) = resolve_commit_oid(repo, oid_str) {
            return Some(oid);
        }
    }

    if let Some(base_ref) = view.base_ref_name.as_deref() {
        if let Some(remote) = remote_name {
            let remote_ref = format!("refs/remotes/{remote}/{base_ref}");
            if view.base_ref_oid.is_none() {
                if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                    return Some(oid);
                }
            }

            if fetch_branch_ref(repo_root, remote, base_ref) {
                if let Some(oid_str) = view.base_ref_oid.as_deref() {
                    if let Some(oid) = resolve_commit_oid(repo, oid_str) {
                        return Some(oid);
                    }
                }
                if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                    return Some(oid);
                }
            }

            if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                return Some(oid);
            }
        }

        let origin_ref = format!("refs/remotes/origin/{base_ref}");
        if let Some(oid) = resolve_commit_oid(repo, &origin_ref) {
            return Some(oid);
        }
        let local_ref = format!("refs/heads/{base_ref}");
        if let Some(oid) = resolve_commit_oid(repo, &local_ref) {
            return Some(oid);
        }
    }

    resolve_default_base_candidates(repo, remote_name, None)
}

fn resolve_local_pr_head_oid(
    repo: &Repository,
    remote_name: Option<&str>,
    pr_number: u32,
) -> Option<Oid> {
    if let Some(remote) = remote_name {
        let remote_pr = format!("refs/remotes/{remote}/pr/{pr_number}");
        if let Some(oid) = resolve_commit_oid(repo, &remote_pr) {
            return Some(oid);
        }
    }
    let origin_pr = format!("refs/remotes/origin/pr/{pr_number}");
    if let Some(oid) = resolve_commit_oid(repo, &origin_pr) {
        return Some(oid);
    }
    let direct_pr = format!("refs/pull/{pr_number}/head");
    resolve_commit_oid(repo, &direct_pr)
}

fn resolve_fallback_base_oid(
    repo: &Repository,
    repo_root: &Path,
    remote_name: Option<&str>,
    head_oid: Oid,
) -> Option<Oid> {
    if let Some(oid) = resolve_default_base_candidates(repo, remote_name, Some(head_oid)) {
        return Some(oid);
    }

    if let Some(remote) = remote_name {
        for branch in ["main", "master"] {
            if fetch_branch_ref(repo_root, remote, branch) {
                let remote_ref = format!("refs/remotes/{remote}/{branch}");
                if let Some(oid) = resolve_commit_oid(repo, &remote_ref) {
                    return Some(oid);
                }
            }
        }
    }

    resolve_commit_oid(repo, "HEAD").filter(|oid| *oid != head_oid)
}

fn resolve_default_base_candidates(
    repo: &Repository,
    remote_name: Option<&str>,
    exclude_oid: Option<Oid>,
) -> Option<Oid> {
    let mut candidates = Vec::new();
    if let Some(remote) = remote_name {
        candidates.push(format!("refs/remotes/{remote}/HEAD"));
        candidates.push(format!("refs/remotes/{remote}/main"));
        candidates.push(format!("refs/remotes/{remote}/master"));
    }
    candidates.push("refs/remotes/origin/HEAD".to_string());
    candidates.push("refs/remotes/origin/main".to_string());
    candidates.push("refs/remotes/origin/master".to_string());
    candidates.push("refs/heads/main".to_string());
    candidates.push("refs/heads/master".to_string());

    for candidate in candidates {
        if let Some(oid) = resolve_commit_oid(repo, &candidate) {
            if exclude_oid.is_none_or(|excluded| excluded != oid) {
                return Some(oid);
            }
        }
    }
    None
}

fn resolve_merge_base_or_fallback(repo: &Repository, base: Oid, head: Oid) -> (Oid, bool) {
    match repo.merge_base(base, head) {
        Ok(mb) => (mb, true),
        Err(_) => (base, false),
    }
}

fn fetch_pr_head_ref(repo_root: &Path, remote: &str, pr_number: u32) -> bool {
    let refspec = format!("+refs/pull/{pr_number}/head:refs/remotes/{remote}/pr/{pr_number}");
    run_git_fetch(repo_root, remote, &refspec)
}

fn fetch_branch_ref(repo_root: &Path, remote: &str, branch: &str) -> bool {
    if !is_safe_git_ref_name(branch) {
        return false;
    }
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
    run_git_fetch(repo_root, remote, &refspec)
}

#[tracing::instrument(skip_all, fields(remote = remote, success = tracing::field::Empty))]
fn run_git_fetch(repo_root: &Path, remote: &str, refspec: &str) -> bool {
    let span = tracing::Span::current();
    if !is_safe_git_ref_name(remote)
        || refspec.trim().is_empty()
        || refspec.starts_with('-')
        || refspec.contains("..")
        || refspec.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        span.record("success", false);
        return false;
    }

    let output = crate::git_env::git_command()
        .arg("-C")
        .arg(repo_root)
        .args(["fetch", "--no-tags", "--", remote, refspec])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output();

    let ok = match output {
        Ok(out) => out.status.success(),
        Err(err) => {
            tracing::warn!(error = %err, "failed to spawn git fetch");
            false
        }
    };
    span.record("success", ok);
    ok
}

fn select_remote_name(repo: &Repository) -> Option<String> {
    if repo.find_remote("origin").is_ok() {
        return Some("origin".to_string());
    }
    if repo.find_remote("upstream").is_ok() {
        return Some("upstream".to_string());
    }
    let remotes = repo.remotes().ok()?;
    (0..remotes.len())
        .find_map(|i| remotes.get(i).ok().flatten())
        .map(str::to_string)
}

fn resolve_commit_oid(repo: &Repository, rev: &str) -> Option<Oid> {
    let trimmed = rev.trim();
    if trimmed.is_empty() {
        return None;
    }
    repo.revparse_single(trimmed)
        .ok()
        .and_then(|obj| obj.peel_to_commit().ok())
        .map(|commit| commit.id())
}

fn is_safe_git_ref_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn format_gh_pr_resolution_error(pr_number: u32, failure: &GhCliFailure) -> AppError {
    let msg = match failure {
        GhCliFailure::NotFound => format!(
            "PR #{pr_number} の差分ターゲットを取得できませんでした。GitHub CLI (`gh`) が見つからず、ローカルの `refs/remotes/origin/pr/{pr_number}` も存在しません。`gh` をインストールして `gh auth login` で認証してください。"
        ),
        GhCliFailure::NotAuthenticated => format!(
            "PR #{pr_number} の差分ターゲットを取得できませんでした（GitHub CLI が未認証です）。`gh auth login` でログインしてから再度お試しください。"
        ),
        GhCliFailure::NoRemote => format!(
            "PR #{pr_number} の差分ターゲットを取得できませんでした（GitHub リモートが見つかりません）。`origin` リモートの設定を確認してください。"
        ),
        GhCliFailure::PrNotFound => format!(
            "PR #{pr_number} が GitHub 上およびローカル参照に見つかりませんでした。PR番号を確認してください。"
        ),
        GhCliFailure::CommandFailed { reason, .. } => format!(
            "PR #{pr_number} の差分ターゲットを取得できませんでした: {reason}"
        ),
        GhCliFailure::InvalidOutput(detail) => format!(
            "PR #{pr_number} の GitHub CLI 応答を解析できませんでした: {detail}"
        ),
    };
    AppError::GitError(msg)
}

fn repo_git_path(repo: &Repository) -> PathBuf {
    repo.workdir().unwrap_or_else(|| repo.path()).to_path_buf()
}

fn resolve_repo_root(repo_path: &str) -> Result<PathBuf, AppError> {
    let repo = Repository::discover(Path::new(repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    Ok(repo_git_path(&repo))
}

fn fetch_fallback_gh_detail_if_missing(
    repo_root: &Path,
    pr_goal_context: &str,
    pr_number: Option<u32>,
    issue_number: Option<u32>,
    gh_runner: &dyn GhRunner,
) -> Option<GhItemDetail> {
    if !pr_goal_context.trim().is_empty() {
        return None;
    }
    pr_number
        .and_then(|num| fetch_pr_detail_with_runner(repo_root, num, gh_runner))
        .or_else(|| {
            issue_number.and_then(|num| fetch_issue_detail_with_runner(repo_root, num, gh_runner))
        })
}

#[derive(Debug, Deserialize)]
struct RawMergedPrMergeCommit {
    #[serde(default)]
    oid: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawMergedPrListItem {
    number: u32,
    #[serde(default, rename = "mergeCommit")]
    merge_commit: Option<RawMergedPrMergeCommit>,
}

#[tracing::instrument(skip_all, fields(commits_count = tracing::field::Empty, truncated = tracing::field::Empty))]
pub(crate) fn collect_target_commits(
    repo_path: &str,
    target: &DiffTarget,
) -> Result<Vec<TargetCommitInfo>, AppError> {
    if matches!(target, DiffTarget::WorkingTree) {
        return Err(AppError::InvalidRevision(
            "コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
                .into(),
        ));
    }

    let repo = Repository::discover(Path::new(repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    let (raw_commits, truncated) = walk_commits_in_target(&repo, target, false)?;

    let mut commits = Vec::with_capacity(raw_commits.len());
    for commit in &raw_commits {
        commits.push(build_target_commit_info(&repo, commit, None, None)?);
    }

    let span = tracing::Span::current();
    span.record("truncated", truncated);
    span.record("commits_count", commits.len());
    Ok(commits)
}

#[cfg(test)]
pub(crate) fn collect_target_pr_units(
    repo_path: &str,
    target: &DiffTarget,
) -> Result<(Vec<TargetCommitInfo>, BriefingGranularity, Option<String>), AppError> {
    collect_target_pr_units_internal(repo_path, target, None)
}

#[tracing::instrument(
    skip_all,
    fields(
        units_count = tracing::field::Empty,
        merge_count = tracing::field::Empty,
        pr_num_count = tracing::field::Empty,
        effective_granularity = tracing::field::Empty,
        truncated = tracing::field::Empty
    )
)]
fn collect_target_pr_units_internal(
    repo_path: &str,
    target: &DiffTarget,
    gh_context: Option<(&Path, &dyn GhRunner)>,
) -> Result<(Vec<TargetCommitInfo>, BriefingGranularity, Option<String>), AppError> {
    if matches!(target, DiffTarget::WorkingTree) {
        return Err(AppError::InvalidRevision(
            "PR単位・コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
                .into(),
        ));
    }

    let repo = Repository::discover(Path::new(repo_path))
        .map_err(|err| AppError::RepoNotFound(format!("{repo_path}: {err}")))?;
    let (raw_commits, truncated) = walk_commits_in_target(&repo, target, true)?;

    struct ClassifiedEntry<'repo> {
        commit: Commit<'repo>,
        is_merge: bool,
        first_parent_oid: Option<String>,
        subject_pr_number: Option<u32>,
    }

    let mut entries = Vec::with_capacity(raw_commits.len());
    let mut needs_gh_lookup = false;
    for commit in raw_commits {
        let is_merge = commit.parent_count() >= 2;
        let first_parent_oid = if commit.parent_count() > 0 {
            Some(
                commit
                    .parent_id(0)
                    .map_err(|err| AppError::GitError(err.to_string()))?
                    .to_string(),
            )
        } else {
            None
        };
        let (subject, _) = extract_commit_message_parts(&commit);
        let subject_pr_number = extract_pr_number_from_subject(&subject, is_merge);
        if subject_pr_number.is_none() {
            needs_gh_lookup = true;
        }
        entries.push(ClassifiedEntry {
            commit,
            is_merge,
            first_parent_oid,
            subject_pr_number,
        });
    }

    let merged_pr_map = if needs_gh_lookup {
        gh_context
            .map(|(root, runner)| fetch_merged_pr_oid_map(root, runner))
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let mut merge_count = 0usize;
    let mut pr_num_count = 0usize;
    let mut units = Vec::with_capacity(entries.len());

    for entry in entries {
        let oid = entry.commit.id().to_string();
        let pr_number = entry
            .subject_pr_number
            .or_else(|| merged_pr_map.get(&oid.to_ascii_lowercase()).copied());

        if entry.is_merge {
            merge_count += 1;
        }
        if pr_number.is_some() {
            pr_num_count += 1;
        }

        let unit_target = if entry.is_merge {
            match entry.first_parent_oid {
                Some(base_oid) => DiffTarget::Range {
                    base_oid,
                    head_oid: oid.clone(),
                },
                None => DiffTarget::Commit { oid: oid.clone() },
            }
        } else {
            DiffTarget::Commit { oid: oid.clone() }
        };

        let mut info =
            build_target_commit_info(&repo, &entry.commit, pr_number, Some(unit_target))?;
        if let Some(num) = pr_number {
            info.short_oid = format!("PR #{num}");
        }
        units.push(info);
    }

    let (effective_granularity, granularity_note) = if merge_count == 0 && pr_num_count == 0 {
        (
            BriefingGranularity::ByCommit,
            Some(
                "この範囲には PR 単位の統合履歴が見つからなかったため、コミット単位で追う形式へ切り替えました（スカッシュ／直接コミット中心）。"
                    .to_string(),
            ),
        )
    } else if merge_count == 0 {
        (
            BriefingGranularity::ByPullRequest,
            Some("スカッシュマージを含む履歴から PR ごとの変更単位を構成しました。".to_string()),
        )
    } else {
        (BriefingGranularity::ByPullRequest, None)
    };

    let span = tracing::Span::current();
    span.record("units_count", units.len());
    span.record("merge_count", merge_count);
    span.record("pr_num_count", pr_num_count);
    span.record(
        "effective_granularity",
        tracing::field::debug(effective_granularity),
    );
    span.record("truncated", truncated);

    Ok((units, effective_granularity, granularity_note))
}

fn walk_commits_in_target<'repo>(
    repo: &'repo Repository,
    target: &DiffTarget,
    first_parent_only: bool,
) -> Result<(Vec<Commit<'repo>>, bool), AppError> {
    match target {
        DiffTarget::Commit { oid } => {
            let commit = resolve_commit_by_rev(repo, oid)?;
            Ok((vec![commit], false))
        }
        DiffTarget::Range { base_oid, head_oid } => {
            let base_commit = resolve_commit_by_rev(repo, base_oid)?;
            let head_commit = resolve_commit_by_rev(repo, head_oid)?;

            let mut walk = repo
                .revwalk()
                .map_err(|err| AppError::GitError(err.to_string()))?;
            if first_parent_only {
                walk.simplify_first_parent()
                    .map_err(|err| AppError::GitError(err.to_string()))?;
            }
            walk.set_sorting(Sort::TOPOLOGICAL | Sort::REVERSE)
                .map_err(|err| AppError::GitError(err.to_string()))?;
            walk.push(head_commit.id())
                .map_err(|err| AppError::GitError(err.to_string()))?;
            walk.hide(base_commit.id())
                .map_err(|err| AppError::GitError(err.to_string()))?;

            let mut collected = Vec::new();
            let mut truncated = false;
            for oid_result in walk {
                if collected.len() >= MAX_RANGE_COMMITS {
                    truncated = true;
                    break;
                }
                let oid = oid_result.map_err(|err| AppError::GitError(err.to_string()))?;
                let commit = repo
                    .find_commit(oid)
                    .map_err(|err| AppError::GitError(err.to_string()))?;
                collected.push(commit);
            }
            Ok((collected, truncated))
        }
        DiffTarget::WorkingTree => Err(AppError::InvalidRevision(
            "コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
                .into(),
        )),
    }
}

fn parse_leading_u32(s: &str) -> Option<u32> {
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u32>().ok().filter(|&n| n > 0)
}

fn extract_parenthesized_pr_number(subject: &str) -> Option<u32> {
    let mut rest = subject;
    let mut found = None;
    while let Some(idx) = rest.find("(#") {
        let after = &rest[idx + 2..];
        let digit_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digit_len > 0 && after[digit_len..].starts_with(')') {
            if let Ok(num) = after[..digit_len].parse::<u32>() {
                if num > 0 {
                    found = Some(num);
                }
            }
        }
        rest = &rest[idx + 2..];
    }
    found
}

fn extract_pr_number_from_subject(subject: &str, is_merge: bool) -> Option<u32> {
    if is_merge {
        let lower = subject.to_ascii_lowercase();
        for prefix in ["merge pull request #", "merge pr #"] {
            if let Some(pos) = lower.find(prefix) {
                if let Some(num) = parse_leading_u32(&subject[pos + prefix.len()..]) {
                    return Some(num);
                }
            }
        }
    }
    extract_parenthesized_pr_number(subject)
}

fn fetch_merged_pr_oid_map(repo_root: &Path, gh_runner: &dyn GhRunner) -> HashMap<String, u32> {
    let Ok(json) = gh_runner.run(
        repo_root,
        &[
            "pr",
            "list",
            "--limit",
            "60",
            "--state",
            "merged",
            "--json",
            "number,mergeCommit",
        ],
    ) else {
        return HashMap::new();
    };

    let Ok(items) = serde_json::from_str::<Vec<RawMergedPrListItem>>(&json) else {
        return HashMap::new();
    };

    let mut map = HashMap::with_capacity(items.len());
    for item in items {
        if item.number == 0 {
            continue;
        }
        if let Some(oid) = item
            .merge_commit
            .and_then(|mc| mc.oid)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
        {
            map.insert(oid, item.number);
        }
    }
    map
}

fn resolve_commit_by_rev<'repo>(
    repo: &'repo Repository,
    rev: &str,
) -> Result<Commit<'repo>, AppError> {
    let trimmed = rev.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidRevision(
            "リビジョン指定が空です。".to_string(),
        ));
    }
    let obj = repo
        .revparse_single(trimmed)
        .map_err(|err| AppError::InvalidRevision(format!("{trimmed}: {err}")))?;
    obj.peel_to_commit()
        .map_err(|err| AppError::InvalidRevision(format!("{trimmed}: {err}")))
}

fn extract_commit_message_parts(commit: &Commit<'_>) -> (String, String) {
    let subject = commit
        .summary()
        .ok()
        .flatten()
        .unwrap_or("")
        .trim_end_matches(['\r', '\n'])
        .to_string();
    let body = commit
        .body()
        .ok()
        .flatten()
        .unwrap_or("")
        .trim()
        .to_string();
    (subject, body)
}

fn build_target_commit_info(
    repo: &Repository,
    commit: &Commit<'_>,
    pr_number: Option<u32>,
    unit_target: Option<DiffTarget>,
) -> Result<TargetCommitInfo, AppError> {
    let oid = commit.id().to_string();
    let short_oid: String = oid.chars().take(7).collect();
    let (message_subject, message_body) = extract_commit_message_parts(commit);

    let new_tree = commit
        .tree()
        .map_err(|err| AppError::GitError(err.to_string()))?;
    let old_tree = if commit.parent_count() > 0 {
        Some(
            commit
                .parent(0)
                .map_err(|err| AppError::GitError(err.to_string()))?
                .tree()
                .map_err(|err| AppError::GitError(err.to_string()))?,
        )
    } else {
        None
    };

    let mut diff_opts = DiffOptions::new();
    diff_opts.ignore_submodules(true);
    let mut diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut diff_opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut find_opts = DiffFindOptions::new();
    find_opts.renames(true);
    diff.find_similar(Some(&mut find_opts))
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let stats = diff
        .stats()
        .map_err(|err| AppError::GitError(err.to_string()))?;

    let mut changed_paths = Vec::new();
    for delta in diff.deltas() {
        if matches!(
            delta.status(),
            Delta::Unmodified | Delta::Ignored | Delta::Unreadable | Delta::Copied
        ) {
            continue;
        }
        let path = if delta.status() == Delta::Deleted {
            delta.old_file().path().or_else(|| delta.new_file().path())
        } else {
            delta.new_file().path().or_else(|| delta.old_file().path())
        };
        if let Some(p) = path {
            changed_paths.push(p.to_string_lossy().replace('\\', "/"));
        }
    }

    let all_files_boilerplate = !changed_paths.is_empty()
        && changed_paths
            .iter()
            .all(|path| is_boilerplate_skip_file(path));

    Ok(TargetCommitInfo {
        oid,
        short_oid,
        message_subject,
        message_body,
        changed_files_count: u32::try_from(stats.files_changed()).unwrap_or(u32::MAX),
        additions: u32::try_from(stats.insertions()).unwrap_or(u32::MAX),
        deletions: u32::try_from(stats.deletions()).unwrap_or(u32::MAX),
        changed_paths,
        all_files_boilerplate,
        pr_number,
        unit_target,
    })
}

fn load_target_diff(
    repo_path: &str,
    target: &DiffTarget,
    file_filter: Option<&str>,
) -> Result<ModuleDiffStream, AppError> {
    get_module_diff_sync(DiffRequest {
        repo_path: repo_path.to_string(),
        target: target.clone(),
        module_filter: None,
        file_filter: file_filter.map(str::to_string),
        ignore_whitespace: false,
    })
}

#[cfg(test)]
mod commit_diff_target_tests {
    use super::*;

    #[test]
    fn resolves_local_commit_by_full_and_short_oid_and_rejects_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let repo = Repository::init(dir.path()).unwrap();
        let sig = git2::Signature::now("Test Author", "test@example.com").unwrap();
        let tree_id = {
            let mut idx = repo.index().unwrap();
            idx.write_tree().unwrap()
        };
        let tree = repo.find_tree(tree_id).unwrap();
        let commit_oid = repo
            .commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
            .unwrap();
        let full_oid = commit_oid.to_string();
        let short_oid = &full_oid[..7];
        let repo_path = dir.path().to_string_lossy().into_owned();

        let resolved_full =
            resolve_commit_diff_target_sync(repo_path.clone(), full_oid.clone(), None).unwrap();
        assert!(matches!(resolved_full, DiffTarget::Commit { oid } if oid == full_oid));

        let resolved_short =
            resolve_commit_diff_target_sync(repo_path.clone(), short_oid.to_string(), Some(50))
                .unwrap();
        assert!(matches!(resolved_short, DiffTarget::Commit { oid } if oid == full_oid));

        assert!(matches!(
            resolve_commit_diff_target_sync(repo_path.clone(), "   ".into(), None),
            Err(AppError::InvalidRevision(_))
        ));
        assert!(matches!(
            resolve_commit_diff_target_sync(
                repo_path,
                "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into(),
                None,
            ),
            Err(AppError::InvalidRevision(_))
        ));
    }
}
