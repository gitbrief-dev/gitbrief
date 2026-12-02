use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;

use serde::Deserialize;

use crate::contracts::{AppError, GhContextItem, GhItemKind};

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
    let num_str = pr_number.to_string();
    let outcome = run_gh_command(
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
    let num_str = issue_number.to_string();
    let outcome = run_gh_command(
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
    match run_gh_command_detailed(repo_path, args) {
        Ok(stdout) => GhExecOutcome::Stdout(stdout),
        Err(_) => GhExecOutcome::Unavailable,
    }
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
        let stderr_lower = stderr.to_lowercase();
        let failure = classify_gh_failure(output.status.code(), &stderr, &stderr_lower);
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
