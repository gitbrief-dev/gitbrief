use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;

use serde::Deserialize;

use crate::contracts::{
    AppError, ClosePrRequest, GhContextItem, GhItemKind, MergePrMethod, MergePrRequest,
    PrActionResult, PrReviewVerdict, SubmitPrReviewRequest,
};

pub(crate) trait GhRunner: Send + Sync {
    fn run(&self, repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure>;
}

#[derive(Debug, Default)]
pub(crate) struct SystemGhRunner;

impl GhRunner for SystemGhRunner {
    fn run(&self, repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
        run_gh_command_detailed(repo_path, args)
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
}

#[derive(Debug, Deserialize)]
struct RawGhAuthor {
    login: Option<String>,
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
    let mut items = Vec::new();
    let mut pr_count = 0usize;
    let mut issue_count = 0usize;

    if let GhExecOutcome::Stdout(pr_json) = run_gh_command(
        repo_path,
        &[
            "pr",
            "list",
            "--limit",
            "25",
            "--state",
            "open",
            "--json",
            "number,title,headRefName,baseRefName,url,state",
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

    if let GhExecOutcome::Stdout(issue_json) = run_gh_command(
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
    let num_str = pr_number.to_string();
    let json = run_gh_command_detailed(
        repo_path,
        &[
            "pr",
            "view",
            &num_str,
            "--json",
            "number,headRefName,baseRefName,headRefOid,baseRefOid",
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
        .map(|item| GhContextItem {
            number: item.number,
            kind: GhItemKind::PullRequest,
            title: item.title,
            head_ref: normalize_non_empty(item.head_ref_name),
            base_ref: normalize_non_empty(item.base_ref_name),
            url: normalize_non_empty(item.url),
            state: item.state,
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
        })
        .collect())
}

pub(crate) fn parse_gh_pr_view(json: &str) -> Result<GhPrView, AppError> {
    let raw: RawGhPrView = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh pr view JSON: {err}")))?;
    Ok(GhPrView {
        number: raw.number,
        head_ref_name: normalize_non_empty(raw.head_ref_name),
        base_ref_name: normalize_non_empty(raw.base_ref_name),
        head_ref_oid: normalize_non_empty(raw.head_ref_oid),
        base_ref_oid: normalize_non_empty(raw.base_ref_oid),
    })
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

fn run_gh_command(repo_path: &Path, args: &[&str]) -> GhExecOutcome {
    run_gh_command_with_runner(&SystemGhRunner, repo_path, args)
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

fn format_gh_action_error(action_label: &str, pr_number: u32, failure: &GhCliFailure) -> AppError {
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
            format!("PR #{pr_number} の{action_label}に失敗しました: {reason}")
        }
        GhCliFailure::InvalidOutput(detail) => {
            format!("PR #{pr_number} の GitHub CLI 応答を解析できませんでした: {detail}")
        }
    };
    AppError::GitError(msg)
}

#[tracing::instrument(
    skip_all,
    fields(
        subcommand = args.first().copied().unwrap_or(""),
        success = tracing::field::Empty,
        failure_kind = tracing::field::Empty
    )
)]
fn run_gh_command_detailed(repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
    let span = tracing::Span::current();
    let output = match Command::new("gh")
        .args(args)
        .current_dir(repo_path)
        .env("GH_PROMPT_DISABLED", "1")
        .output()
    {
        Ok(output) => output,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            tracing::debug!("gh CLI not found in PATH");
            span.record("success", false);
            span.record("failure_kind", "not_found");
            return Err(GhCliFailure::NotFound);
        }
        Err(err) => {
            tracing::warn!(error = %err, "failed to spawn gh CLI");
            span.record("success", false);
            span.record("failure_kind", "spawn_failed");
            return Err(GhCliFailure::CommandFailed {
                exit_code: None,
                reason: err.to_string(),
            });
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let err_text = if stderr.trim().is_empty() {
            stdout.as_ref()
        } else {
            stderr.as_ref()
        };
        let err_lower = err_text.to_lowercase();
        let failure = classify_gh_failure(output.status.code(), err_text, &err_lower);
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

fn classify_gh_failure(exit_code: Option<i32>, stderr: &str, stderr_lower: &str) -> GhCliFailure {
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
    if stderr_lower.contains("could not resolve to a pullrequest")
        || stderr_lower.contains("no pull requests found")
        || stderr_lower.contains("not found")
    {
        return GhCliFailure::PrNotFound;
    }

    let summary = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("unknown gh error")
        .chars()
        .take(200)
        .collect();
    GhCliFailure::CommandFailed {
        exit_code,
        reason: summary,
    }
}
