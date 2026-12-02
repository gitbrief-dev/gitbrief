use std::io::{ErrorKind, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::contracts::{
    AppError, ClosePrRequest, GhContextItem, GhDiffSide, GhItemKind, MergePrMethod, MergePrRequest,
    PostPrInlineCommentRequest, PostPrInlineCommentResult, PrActionResult, PrReviewVerdict,
    SubmitPrReviewRequest,
};

pub(crate) trait GhRunner: Send + Sync {
    fn run(&self, repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure>;

    fn run_with_stdin(
        &self,
        repo_path: &Path,
        args: &[&str],
        stdin_data: &str,
    ) -> Result<String, GhCliFailure> {
        let _ = stdin_data;
        self.run(repo_path, args)
    }
}

#[derive(Debug, Default)]
pub(crate) struct SystemGhRunner;

impl GhRunner for SystemGhRunner {
    fn run(&self, repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
        run_gh_command_detailed(repo_path, args)
    }

    fn run_with_stdin(
        &self,
        repo_path: &Path,
        args: &[&str],
        stdin_data: &str,
    ) -> Result<String, GhCliFailure> {
        run_gh_command_with_input(repo_path, args, Some(stdin_data))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct GhComment {
    pub author: String,
    pub body: String,
}

#[derive(Debug, Clone)]
pub(crate) struct GhItemDetail {
    pub number: u32,
    pub kind: GhItemKind,
    pub title: String,
    pub body: String,
    pub comments: Vec<GhComment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GhPrView {
    pub number: u32,
    pub head_ref_name: Option<String>,
    pub base_ref_name: Option<String>,
    pub head_ref_oid: Option<String>,
    pub base_ref_oid: Option<String>,
    pub author_login: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GhCliFailure {
    NotFound,
    NotAuthenticated,
    NoRemote,
    PrNotFound,
    CommandFailed {
        exit_code: Option<i32>,
        reason: String,
    },
    InvalidOutput(String),
}

#[derive(Debug, Deserialize)]
struct RawGhPrListItem {
    number: u32,
    title: String,
    #[serde(default, rename = "headRefName")]
    head_ref_name: Option<String>,
    #[serde(default, rename = "baseRefName")]
    base_ref_name: Option<String>,
    #[serde(default)]
    url: Option<String>,
    state: String,
    #[serde(default)]
    author: Option<RawGhAuthor>,
}

#[derive(Debug, Deserialize)]
struct RawGhIssueListItem {
    number: u32,
    title: String,
    #[serde(default)]
    url: Option<String>,
    state: String,
}

#[derive(Debug, Deserialize)]
struct RawGhPrView {
    number: u32,
    #[serde(default, rename = "headRefName")]
    head_ref_name: Option<String>,
    #[serde(default, rename = "baseRefName")]
    base_ref_name: Option<String>,
    #[serde(default, rename = "headRefOid")]
    head_ref_oid: Option<String>,
    #[serde(default, rename = "baseRefOid")]
    base_ref_oid: Option<String>,
    #[serde(default)]
    author: Option<RawGhAuthor>,
}

#[derive(Debug, Deserialize)]
struct RawGhAuthor {
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    is_bot: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct RawGhComment {
    author: Option<RawGhAuthor>,
    body: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawGhDetail {
    number: u32,
    title: String,
    body: Option<String>,
    #[serde(default)]
    comments: Vec<RawGhComment>,
}

#[derive(Debug, Deserialize)]
struct RawGhPrActionMeta {
    #[serde(default, rename = "headRefName")]
    head_ref_name: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Debug, Serialize)]
struct GhCreatePrInlineCommentPayload<'a> {
    body: &'a str,
    commit_id: &'a str,
    path: &'a str,
    line: u32,
    side: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_side: Option<&'static str>,
}

#[derive(Debug, Deserialize)]
struct RawGhInlineCommentResponse {
    #[serde(default, deserialize_with = "deserialize_optional_id_string")]
    id: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
}

fn deserialize_optional_id_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value: Option<serde_json::Value> = Option::deserialize(deserializer)?;
    match value {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::Number(num)) => Ok(Some(num.to_string())),
        Some(serde_json::Value::String(s)) => Ok(normalize_non_empty(Some(s))),
        Some(other) => Err(serde::de::Error::custom(format!(
            "unexpected comment id JSON type: {other}"
        ))),
    }
}

#[derive(Debug)]
enum GhExecOutcome {
    Stdout(String),
    Unavailable,
}

/// Fetch open/recent PRs and Issues via `gh` CLI, degrading gracefully to an empty list
/// when `gh` is missing, unauthenticated, or the repository has no GitHub remote.
#[tracing::instrument(
    skip_all,
    fields(
        pr_count = tracing::field::Empty,
        issue_count = tracing::field::Empty
    )
)]
pub(crate) fn fetch_pr_and_issues(repo_path: &Path) -> Result<Vec<GhContextItem>, AppError> {
    fetch_pr_and_issues_with_runner(repo_path, &SystemGhRunner)
}

#[tracing::instrument(
    skip_all,
    fields(
        pr_count = tracing::field::Empty,
        issue_count = tracing::field::Empty
    )
)]
pub(crate) fn fetch_pr_and_issues_with_runner(
    repo_path: &Path,
    runner: &dyn GhRunner,
) -> Result<Vec<GhContextItem>, AppError> {
    let mut items = Vec::new();
    let mut pr_count = 0usize;
    let mut issue_count = 0usize;

    if let GhExecOutcome::Stdout(pr_json) = run_gh_command_with_runner(
        runner,
        repo_path,
        &[
            "pr",
            "list",
            "--limit",
            "25",
            "--state",
            "open",
            "--json",
            "number,title,headRefName,baseRefName,url,state,author",
        ],
    ) {
        match parse_gh_pr_list(&pr_json) {
            Ok(prs) => {
                pr_count = prs.len();
                items.extend(prs);
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to parse gh pr list JSON");
            }
        }
    }

    if let GhExecOutcome::Stdout(issue_json) = run_gh_command_with_runner(
        runner,
        repo_path,
        &[
            "issue",
            "list",
            "--limit",
            "25",
            "--state",
            "open",
            "--json",
            "number,title,url,state",
        ],
    ) {
        match parse_gh_issue_list(&issue_json) {
            Ok(issues) => {
                issue_count = issues.len();
                items.extend(issues);
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to parse gh issue list JSON");
            }
        }
    }

    let span = tracing::Span::current();
    span.record("pr_count", pr_count);
    span.record("issue_count", issue_count);

    Ok(items)
}

#[tracing::instrument(skip_all, fields(kind = "pull_request", number = pr_number, found = tracing::field::Empty))]
pub(crate) fn fetch_pr_detail(repo_path: &Path, pr_number: u32) -> Option<GhItemDetail> {
    fetch_pr_detail_with_runner(repo_path, pr_number, &SystemGhRunner)
}

#[tracing::instrument(skip_all, fields(kind = "pull_request", number = pr_number, found = tracing::field::Empty))]
pub(crate) fn fetch_pr_detail_with_runner(
    repo_path: &Path,
    pr_number: u32,
    runner: &dyn GhRunner,
) -> Option<GhItemDetail> {
    let num_str = pr_number.to_string();
    let outcome = run_gh_command_with_runner(
        runner,
        repo_path,
        &[
            "pr",
            "view",
            &num_str,
            "--json",
            "number,title,body,comments",
        ],
    );
    let detail = match outcome {
        GhExecOutcome::Stdout(json) => parse_gh_item_detail(&json, GhItemKind::PullRequest).ok(),
        GhExecOutcome::Unavailable => None,
    };
    tracing::Span::current().record("found", detail.is_some());
    detail
}

#[tracing::instrument(skip_all, fields(kind = "issue", number = issue_number, found = tracing::field::Empty))]
pub(crate) fn fetch_issue_detail(repo_path: &Path, issue_number: u32) -> Option<GhItemDetail> {
    fetch_issue_detail_with_runner(repo_path, issue_number, &SystemGhRunner)
}

#[tracing::instrument(skip_all, fields(kind = "issue", number = issue_number, found = tracing::field::Empty))]
pub(crate) fn fetch_issue_detail_with_runner(
    repo_path: &Path,
    issue_number: u32,
    runner: &dyn GhRunner,
) -> Option<GhItemDetail> {
    let num_str = issue_number.to_string();
    let outcome = run_gh_command_with_runner(
        runner,
        repo_path,
        &[
            "issue",
            "view",
            &num_str,
            "--json",
            "number,title,body,comments",
        ],
    );
    let detail = match outcome {
        GhExecOutcome::Stdout(json) => parse_gh_item_detail(&json, GhItemKind::Issue).ok(),
        GhExecOutcome::Unavailable => None,
    };
    tracing::Span::current().record("found", detail.is_some());
    detail
}

#[tracing::instrument(skip_all, fields(pr_number = pr_number, found = tracing::field::Empty))]
pub(crate) fn fetch_pr_view(repo_path: &Path, pr_number: u32) -> Result<GhPrView, GhCliFailure> {
    fetch_pr_view_with_runner(repo_path, pr_number, &SystemGhRunner)
}

#[tracing::instrument(skip_all, fields(pr_number = pr_number, found = tracing::field::Empty))]
pub(crate) fn fetch_pr_view_with_runner(
    repo_path: &Path,
    pr_number: u32,
    runner: &dyn GhRunner,
) -> Result<GhPrView, GhCliFailure> {
    let num_str = pr_number.to_string();
    let json = runner.run(
        repo_path,
        &[
            "pr",
            "view",
            &num_str,
            "--json",
            "number,headRefName,baseRefName,headRefOid,baseRefOid,author",
        ],
    )?;
    let view =
        parse_gh_pr_view(&json).map_err(|err| GhCliFailure::InvalidOutput(err.to_string()))?;
    tracing::Span::current().record("found", true);
    Ok(view)
}

pub(crate) fn parse_gh_pr_list(json: &str) -> Result<Vec<GhContextItem>, AppError> {
    let raw: Vec<RawGhPrListItem> = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh pr list JSON: {err}")))?;
    Ok(raw
        .into_iter()
        .map(|item| {
            let (author_login, is_bot_author) = extract_gh_author(item.author);
            GhContextItem {
                number: item.number,
                kind: GhItemKind::PullRequest,
                title: item.title,
                head_ref: normalize_non_empty(item.head_ref_name),
                base_ref: normalize_non_empty(item.base_ref_name),
                url: normalize_non_empty(item.url),
                state: item.state,
                author_login,
                is_bot_author,
            }
        })
        .collect())
}

pub(crate) fn parse_gh_issue_list(json: &str) -> Result<Vec<GhContextItem>, AppError> {
    let raw: Vec<RawGhIssueListItem> = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh issue list JSON: {err}")))?;
    Ok(raw
        .into_iter()
        .map(|item| GhContextItem {
            number: item.number,
            kind: GhItemKind::Issue,
            title: item.title,
            head_ref: None,
            base_ref: None,
            url: normalize_non_empty(item.url),
            state: item.state,
            author_login: None,
            is_bot_author: false,
        })
        .collect())
}

pub(crate) fn parse_gh_pr_view(json: &str) -> Result<GhPrView, AppError> {
    let raw: RawGhPrView = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh pr view JSON: {err}")))?;
    let (author_login, _) = extract_gh_author(raw.author);
    Ok(GhPrView {
        number: raw.number,
        head_ref_name: normalize_non_empty(raw.head_ref_name),
        base_ref_name: normalize_non_empty(raw.base_ref_name),
        head_ref_oid: normalize_non_empty(raw.head_ref_oid),
        base_ref_oid: normalize_non_empty(raw.base_ref_oid),
        author_login,
    })
}

fn extract_gh_author(author: Option<RawGhAuthor>) -> (Option<String>, bool) {
    let Some(author) = author else {
        return (None, false);
    };
    let is_bot_flag = author.is_bot == Some(true);
    let login = normalize_non_empty(author.login);
    let is_bot_login = login.as_deref().is_some_and(is_bot_login_name);
    (login, is_bot_flag || is_bot_login)
}

fn is_bot_login_name(login: &str) -> bool {
    let lower = login.trim().to_ascii_lowercase();
    lower.ends_with("[bot]") || lower.starts_with("app/")
}

fn normalize_non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn parse_gh_item_detail(json: &str, kind: GhItemKind) -> Result<GhItemDetail, AppError> {
    let raw: RawGhDetail = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh view JSON: {err}")))?;
    let comments = raw
        .comments
        .into_iter()
        .filter_map(|comment| {
            let body = comment.body.unwrap_or_default();
            let trimmed = body.trim();
            if trimmed.is_empty() {
                return None;
            }
            let author = comment
                .author
                .and_then(|a| a.login)
                .filter(|login| !login.trim().is_empty())
                .unwrap_or_else(|| "unknown".to_string());
            Some(GhComment {
                author,
                body: trimmed.to_string(),
            })
        })
        .collect();

    Ok(GhItemDetail {
        number: raw.number,
        kind,
        title: raw.title,
        body: raw.body.unwrap_or_default().trim().to_string(),
        comments,
    })
}

fn run_gh_command_with_runner(
    runner: &dyn GhRunner,
    repo_path: &Path,
    args: &[&str],
) -> GhExecOutcome {
    match runner.run(repo_path, args) {
        Ok(stdout) => GhExecOutcome::Stdout(stdout),
        Err(_) => GhExecOutcome::Unavailable,
    }
}

pub(crate) fn validate_pr_number(pr_number: u32) -> Result<(), AppError> {
    if pr_number == 0 {
        return Err(AppError::InvalidRevision(
            "PR番号には1以上の整数を指定してください。".to_string(),
        ));
    }
    Ok(())
}

fn run_pr_action_and_resolve_meta(
    repo_path: &Path,
    pr_number: u32,
    action_label: &str,
    action: &str,
    summary: String,
    args: &[&str],
    runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    let stdout = runner
        .run(repo_path, args)
        .map_err(|failure| format_gh_action_error(action_label, pr_number, &failure))?;
    let stdout_url = extract_http_url(&stdout);
    let (head_ref, view_url) = fetch_pr_action_meta(repo_path, pr_number, runner);

    Ok(PrActionResult {
        action: action.to_string(),
        pr_number,
        summary,
        head_ref,
        url: view_url.or(stdout_url),
    })
}

pub(crate) fn execute_submit_pr_review(
    repo_path: &Path,
    request: &SubmitPrReviewRequest,
    runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;

    let body = request.body.trim();
    let (flag, action, summary) = match request.verdict {
        PrReviewVerdict::Approve => (
            "--approve",
            "approve",
            format!("PR #{} を Approve しました。", request.pr_number),
        ),
        PrReviewVerdict::RequestChanges => {
            if body.is_empty() {
                return Err(AppError::GitError(
                    "変更要求（Request Changes）を提出するにはレビューコメント本文を入力してください。"
                        .to_string(),
                ));
            }
            (
                "--request-changes",
                "request_changes",
                format!(
                    "PR #{} に Request Changes を提出しました。",
                    request.pr_number
                ),
            )
        }
        PrReviewVerdict::Comment => {
            if body.is_empty() {
                return Err(AppError::GitError(
                    "コメントレビューを提出するにはコメント本文を入力してください。".to_string(),
                ));
            }
            (
                "--comment",
                "comment",
                format!(
                    "PR #{} にレビューコメントを投稿しました。",
                    request.pr_number
                ),
            )
        }
    };

    let num_str = request.pr_number.to_string();
    let mut args = vec!["pr", "review", &num_str, flag];
    if !body.is_empty() {
        args.push("--body");
        args.push(body);
    }

    run_pr_action_and_resolve_meta(
        repo_path,
        request.pr_number,
        "レビュー提出",
        action,
        summary,
        &args,
        runner,
    )
}

pub(crate) fn execute_merge_pull_request(
    repo_path: &Path,
    request: &MergePrRequest,
    runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;

    let (method_flag, action) = match request.method {
        MergePrMethod::Merge => ("--merge", "merge"),
        MergePrMethod::Squash => ("--squash", "squash"),
        MergePrMethod::Rebase => ("--rebase", "rebase"),
    };

    let num_str = request.pr_number.to_string();
    let mut args = vec!["pr", "merge", &num_str, method_flag];
    if request.delete_branch {
        args.push("--delete-branch");
    }

    let summary = if request.delete_branch {
        format!(
            "PR #{} をマージしました（{} / ブランチ削除）。",
            request.pr_number, action
        )
    } else {
        format!("PR #{} をマージしました（{}）。", request.pr_number, action)
    };

    run_pr_action_and_resolve_meta(
        repo_path,
        request.pr_number,
        "マージ",
        action,
        summary,
        &args,
        runner,
    )
}

pub(crate) fn execute_close_pull_request(
    repo_path: &Path,
    request: &ClosePrRequest,
    runner: &dyn GhRunner,
) -> Result<PrActionResult, AppError> {
    validate_pr_number(request.pr_number)?;

    let num_str = request.pr_number.to_string();
    let mut args = vec!["pr", "close", &num_str];
    let trimmed_comment = request
        .comment
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(comment) = trimmed_comment {
        args.push("--comment");
        args.push(comment);
    }
    if request.delete_branch {
        args.push("--delete-branch");
    }

    let summary = if request.delete_branch {
        format!(
            "PR #{} をクローズしました（ブランチ削除）。",
            request.pr_number
        )
    } else {
        format!("PR #{} をクローズしました。", request.pr_number)
    };

    run_pr_action_and_resolve_meta(
        repo_path,
        request.pr_number,
        "クローズ",
        "close",
        summary,
        &args,
        runner,
    )
}

/// Validate inline comment parameters and normalize repo-relative file path and body.
pub(crate) fn validate_post_pr_inline_comment_request(
    request: &PostPrInlineCommentRequest,
) -> Result<(String, String), AppError> {
    validate_pr_number(request.pr_number)?;

    if request.file_path.trim().is_empty() {
        return Err(AppError::InvalidRevision(
            "コメント対象のファイルパスを指定してください。".to_string(),
        ));
    }
    let normalized_path = normalize_repo_relative_path(&request.file_path);
    if normalized_path.is_empty() || normalized_path == "." {
        return Err(AppError::InvalidRevision(
            "コメント対象のファイルパスを指定してください。".to_string(),
        ));
    }

    if request.start_line == 0 || request.end_line < request.start_line {
        return Err(AppError::InvalidRevision(
            "行番号の範囲が不正です（開始行は1以上、終了行は開始行以上を指定してください）。"
                .to_string(),
        ));
    }

    let body = request.body.trim();
    if body.is_empty() {
        return Err(AppError::GitError(
            "インラインコメント本文を入力してください。".to_string(),
        ));
    }

    Ok((normalized_path, body.to_string()))
}

fn normalize_repo_relative_path(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    while let Some(stripped) = normalized
        .strip_prefix("./")
        .or_else(|| normalized.strip_prefix('/'))
    {
        normalized = stripped.to_string();
    }
    normalized
}

/// Post a GitHub PR inline review comment (or `suggestion` block) via `gh api --input -`.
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
pub(crate) fn execute_post_pr_inline_comment(
    repo_path: &Path,
    request: &PostPrInlineCommentRequest,
    runner: &dyn GhRunner,
) -> Result<PostPrInlineCommentResult, AppError> {
    let (normalized_path, body) = validate_post_pr_inline_comment_request(request)?;

    let pr_view =
        fetch_pr_view_with_runner(repo_path, request.pr_number, runner).map_err(|failure| {
            format_gh_action_error("インラインコメント投稿", request.pr_number, &failure)
        })?;
    let commit_id = pr_view.head_ref_oid.ok_or_else(|| {
        AppError::GitError(format!(
            "PR #{} の最新コミット SHA（headRefOid）を取得できませんでした。PR の状態を確認してください。",
            request.pr_number
        ))
    })?;

    let side = match request.side {
        GhDiffSide::Left => "LEFT",
        GhDiffSide::Right => "RIGHT",
    };
    let (start_line, start_side) = if request.start_line < request.end_line {
        (Some(request.start_line), Some(side))
    } else {
        (None, None)
    };
    let payload = GhCreatePrInlineCommentPayload {
        body: &body,
        commit_id: &commit_id,
        path: &normalized_path,
        line: request.end_line,
        side,
        start_line,
        start_side,
    };
    let stdin_json = serde_json::to_string(&payload).map_err(|err| {
        AppError::IoError(format!(
            "PR #{} のインラインコメント JSON 生成に失敗しました: {err}",
            request.pr_number
        ))
    })?;

    let endpoint = format!(
        "repos/{{owner}}/{{repo}}/pulls/{}/comments",
        request.pr_number
    );
    let stdout = runner
        .run_with_stdin(
            repo_path,
            &["api", "-X", "POST", &endpoint, "--input", "-"],
            &stdin_json,
        )
        .map_err(|failure| format_inline_comment_error(request.pr_number, &failure))?;

    let parsed: RawGhInlineCommentResponse = serde_json::from_str(&stdout).map_err(|err| {
        AppError::GitError(format!(
            "PR #{} のインラインコメント投稿応答を解析できませんでした: {err}",
            request.pr_number
        ))
    })?;
    let url = normalize_non_empty(parsed.html_url);
    let summary = build_inline_comment_summary(
        request.pr_number,
        &normalized_path,
        request.start_line,
        request.end_line,
        &body,
    );

    Ok(PostPrInlineCommentResult {
        comment_id: parsed.id,
        pr_number: request.pr_number,
        url,
        summary,
    })
}

fn build_inline_comment_summary(
    pr_number: u32,
    normalized_path: &str,
    start_line: u32,
    end_line: u32,
    body: &str,
) -> String {
    let has_suggestion = body.contains("```suggestion");
    let line_label = if start_line < end_line {
        format!("L{start_line}-L{end_line}")
    } else {
        format!("L{end_line}")
    };
    if has_suggestion {
        format!(
            "PR #{pr_number} ({normalized_path}:{line_label}) に修正提案（Suggestion）を投稿しました。"
        )
    } else {
        format!(
            "PR #{pr_number} ({normalized_path}:{line_label}) にインラインコメントを投稿しました。"
        )
    }
}

fn format_inline_comment_error(pr_number: u32, failure: &GhCliFailure) -> AppError {
    if let GhCliFailure::CommandFailed { reason, .. } = failure {
        let reason_lower = reason.to_lowercase();
        if reason_lower.contains("part of the diff")
            || reason_lower.contains("line could not be resolved")
            || reason_lower.contains("start_line")
        {
            return AppError::GitError(format!(
                "PR #{pr_number} にインラインコメントを投稿できませんでした（指定行が PR の差分に含まれていません。対象の行番号・側（LEFT/RIGHT）・PR が最新状態か確認してください）。"
            ));
        }
        if reason_lower.contains("path could not be resolved") {
            return AppError::GitError(format!(
                "PR #{pr_number} にインラインコメントを投稿できませんでした（指定したファイルが PR の差分に含まれていません）。PR 情報を再読み込みしてから再度お試しください。"
            ));
        }
        if reason_lower.contains("422")
            || reason_lower.contains("unprocessable")
            || reason_lower.contains("validation failed")
        {
            return AppError::GitError(format!(
                "PR #{pr_number} にインラインコメントを投稿できませんでした（GitHub が指定行または入力内容を受理できませんでした: HTTP 422）。PR を最新状態に更新し、対象の行が PR の差分範囲内か確認してください。"
            ));
        }
        if reason_lower.contains("403")
            || reason_lower.contains("forbidden")
            || reason_lower.contains("resource not accessible")
        {
            return AppError::GitError(format!(
                "PR #{pr_number} にインラインコメントを投稿できませんでした（リポジトリへの書き込み権限が不足しています）。`gh auth status` で権限を確認してください。"
            ));
        }
    }
    format_gh_action_error("インラインコメント投稿", pr_number, failure)
}

fn fetch_pr_action_meta(
    repo_path: &Path,
    pr_number: u32,
    runner: &dyn GhRunner,
) -> (Option<String>, Option<String>) {
    let num_str = pr_number.to_string();
    let Ok(json) = runner.run(
        repo_path,
        &["pr", "view", &num_str, "--json", "headRefName,url"],
    ) else {
        return (None, None);
    };
    let Ok(meta) = serde_json::from_str::<RawGhPrActionMeta>(&json) else {
        return (None, None);
    };
    (
        normalize_non_empty(meta.head_ref_name),
        normalize_non_empty(meta.url),
    )
}

fn extract_http_url(text: &str) -> Option<String> {
    text.split_whitespace().find_map(|token| {
        let candidate =
            token.trim_matches(|c: char| matches!(c, '.' | ',' | ')' | ']' | '"' | '\''));
        (candidate.starts_with("https://") || candidate.starts_with("http://"))
            .then(|| candidate.to_string())
    })
}

const SELF_APPROVE_GUIDANCE: &str = "自分が作成した PR は GitHub 仕様上自己 Approve できません。確認済みコメント付きでの Merge または次回からの Agent Bot 名義での PR 作成をご利用ください。";

fn is_self_approve_error(text_lower: &str) -> bool {
    text_lower.contains("can not approve your own pull request")
        || text_lower.contains("cannot approve your own pull request")
        || text_lower.contains("approve your own pull request")
        || text_lower.contains("approve your own pr")
        || text_lower.contains("author cannot approve")
        || text_lower.contains("author can not approve")
        || text_lower.contains("review cannot be created by pull request author")
        || text_lower.contains("review can not be created by pull request author")
}

pub(crate) fn format_gh_action_error(
    action_label: &str,
    pr_number: u32,
    failure: &GhCliFailure,
) -> AppError {
    let msg = match failure {
        GhCliFailure::NotFound => format!(
            "PR #{pr_number} の{action_label}を実行できませんでした。GitHub CLI (`gh`) が見つかりません。`gh` をインストールして `gh auth login` で認証してください。"
        ),
        GhCliFailure::NotAuthenticated => format!(
            "PR #{pr_number} の{action_label}を実行できませんでした（GitHub CLI が未認証です）。`gh auth login` でログインしてから再度お試しください。"
        ),
        GhCliFailure::NoRemote => format!(
            "PR #{pr_number} の{action_label}を実行できませんでした（GitHub リモートが見つかりません）。`origin` リモートの設定を確認してください。"
        ),
        GhCliFailure::PrNotFound => format!(
            "PR #{pr_number} が GitHub 上に見つかりませんでした。PR番号を確認してください。"
        ),
        GhCliFailure::CommandFailed { reason, .. } => {
            if reason.contains(SELF_APPROVE_GUIDANCE)
                || is_self_approve_error(&reason.to_ascii_lowercase())
            {
                format!("PR #{pr_number} の{action_label}に失敗しました: {SELF_APPROVE_GUIDANCE}")
            } else {
                format!("PR #{pr_number} の{action_label}に失敗しました: {reason}")
            }
        }
        GhCliFailure::InvalidOutput(detail) => {
            format!("PR #{pr_number} の GitHub CLI 応答を解析できませんでした: {detail}")
        }
    };
    AppError::GitError(msg)
}

fn run_gh_command_detailed(repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
    run_gh_command_with_input(repo_path, args, None)
}

#[tracing::instrument(
    skip_all,
    fields(
        subcommand = args.first().copied().unwrap_or(""),
        has_stdin = stdin_data.is_some(),
        success = tracing::field::Empty,
        failure_kind = tracing::field::Empty
    )
)]
fn run_gh_command_with_input(
    repo_path: &Path,
    args: &[&str],
    stdin_data: Option<&str>,
) -> Result<String, GhCliFailure> {
    let span = tracing::Span::current();
    let mut cmd = Command::new("gh");
    crate::git_env::strip_git_local_env(&mut cmd);
    cmd.args(args)
        .current_dir(repo_path)
        .env("GH_PROMPT_DISABLED", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut stdin_write_err: Option<std::io::Error> = None;
    let output = match stdin_data {
        Some(input) => {
            cmd.stdin(Stdio::piped());
            let mut child = match cmd.spawn() {
                Ok(child) => child,
                Err(err) => return Err(map_gh_spawn_error(&span, err)),
            };
            if let Some(mut stdin) = child.stdin.take() {
                if let Err(err) = stdin.write_all(input.as_bytes()) {
                    stdin_write_err = Some(err);
                }
            }
            match child.wait_with_output() {
                Ok(output) => output,
                Err(err) => return Err(map_gh_spawn_error(&span, err)),
            }
        }
        None => match cmd.stdin(Stdio::null()).output() {
            Ok(output) => output,
            Err(err) => return Err(map_gh_spawn_error(&span, err)),
        },
    };

    if output.status.success() {
        if let Some(err) = stdin_write_err {
            tracing::warn!(error = %err, "failed to write gh stdin");
            span.record("success", false);
            span.record("failure_kind", "stdin_write_failed");
            return Err(GhCliFailure::CommandFailed {
                exit_code: output.status.code(),
                reason: format!("failed to write gh stdin: {err}"),
            });
        }
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut err_text = merge_gh_error_output(stderr.as_ref(), stdout.as_ref());
        if err_text.is_empty() {
            if let Some(err) = stdin_write_err {
                err_text = format!("failed to write gh stdin: {err}");
            }
        }
        let err_lower = err_text.to_lowercase();
        let failure = classify_gh_failure(output.status.code(), &err_text, &err_lower);
        let reason_label = match &failure {
            GhCliFailure::NotAuthenticated => "gh_not_authenticated",
            GhCliFailure::NoRemote => "gh_no_remote",
            GhCliFailure::PrNotFound => "gh_pr_not_found",
            _ => "gh_command_failed",
        };
        tracing::debug!(
            reason = reason_label,
            exit_code = output.status.code(),
            "gh CLI returned non-zero status"
        );
        span.record("success", false);
        span.record("failure_kind", reason_label);
        return Err(failure);
    }

    match String::from_utf8(output.stdout) {
        Ok(stdout) => {
            span.record("success", true);
            Ok(stdout)
        }
        Err(err) => {
            tracing::warn!(error = %err, "gh CLI output was not valid UTF-8");
            span.record("success", false);
            span.record("failure_kind", "invalid_utf8");
            Err(GhCliFailure::InvalidOutput(format!(
                "gh CLI output was not valid UTF-8: {err}"
            )))
        }
    }
}

fn map_gh_spawn_error(span: &tracing::Span, err: std::io::Error) -> GhCliFailure {
    if err.kind() == ErrorKind::NotFound {
        tracing::debug!("gh CLI not found in PATH");
        span.record("success", false);
        span.record("failure_kind", "not_found");
        GhCliFailure::NotFound
    } else {
        tracing::warn!(error = %err, "failed to spawn gh CLI");
        span.record("success", false);
        span.record("failure_kind", "spawn_failed");
        GhCliFailure::CommandFailed {
            exit_code: None,
            reason: err.to_string(),
        }
    }
}

pub(crate) fn merge_gh_error_output(stderr: &str, stdout: &str) -> String {
    match (stderr.trim(), stdout.trim()) {
        ("", "") => String::new(),
        (err, "") => err.to_string(),
        ("", out) => out.to_string(),
        (err, out) => format!("{err}\n{out}"),
    }
}

fn extract_github_api_error_detail(text: &str) -> Option<String> {
    let val = text
        .find('{')
        .and_then(|idx| serde_json::from_str::<serde_json::Value>(&text[idx..]).ok())
        .or_else(|| {
            text.lines()
                .map(str::trim)
                .filter(|line| line.starts_with('{'))
                .find_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        })?;

    let top_msg = val
        .get("message")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut details = Vec::new();
    if let Some(errors) = val.get("errors").and_then(|v| v.as_array()) {
        for item in errors {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                details.push(s.to_string());
            } else if let Some(s) = item
                .get("message")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                details.push(s.to_string());
            }
        }
    }

    if !details.is_empty() {
        Some(details.join("; "))
    } else {
        top_msg.map(str::to_string)
    }
}

pub(crate) fn classify_gh_failure(
    exit_code: Option<i32>,
    stderr: &str,
    stderr_lower: &str,
) -> GhCliFailure {
    if stderr_lower.contains("auth login")
        || stderr_lower.contains("not logged")
        || stderr_lower.contains("gh_token")
        || stderr_lower.contains("authentication")
    {
        return GhCliFailure::NotAuthenticated;
    }
    if stderr_lower.contains("no git remotes")
        || stderr_lower.contains("not a git repository")
        || stderr_lower.contains("none of the git remotes")
    {
        return GhCliFailure::NoRemote;
    }

    if is_self_approve_error(stderr_lower) {
        return GhCliFailure::CommandFailed {
            exit_code,
            reason: SELF_APPROVE_GUIDANCE.to_string(),
        };
    }

    let is_validation_422 = stderr_lower.contains("422")
        || stderr_lower.contains("unprocessable")
        || stderr_lower.contains("part of the diff")
        || stderr_lower.contains("could not be resolved");
    if !is_validation_422
        && (stderr_lower.contains("could not resolve to a pullrequest")
            || stderr_lower.contains("no pull requests found")
            || stderr_lower.contains("not found"))
    {
        return GhCliFailure::PrNotFound;
    }

    let first_line = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("unknown gh error");

    let combined_reason = match extract_github_api_error_detail(stderr) {
        Some(api_detail) if first_line.starts_with('{') => api_detail,
        Some(api_detail) if !first_line.contains(&api_detail) => {
            format!("{first_line}: {api_detail}")
        }
        _ => first_line.to_string(),
    };

    if is_self_approve_error(&combined_reason.to_ascii_lowercase()) {
        return GhCliFailure::CommandFailed {
            exit_code,
            reason: SELF_APPROVE_GUIDANCE.to_string(),
        };
    }

    GhCliFailure::CommandFailed {
        exit_code,
        reason: combined_reason.chars().take(300).collect(),
    }
}
