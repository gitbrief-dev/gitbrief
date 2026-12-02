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

#[derive(Debug, Deserialize)]
struct RawGhPrListItem {
    number: u32,
    title: String,
    #[serde(rename = "headRefName")]
    head_ref_name: Option<String>,
    state: String,
}

#[derive(Debug, Deserialize)]
struct RawGhIssueListItem {
    number: u32,
    title: String,
    state: String,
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
            "--json",
            "number,title,headRefName,state",
            "--limit",
            "15",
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
            "--json",
            "number,title,state",
            "--limit",
            "15",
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

pub(crate) fn parse_gh_pr_list(json: &str) -> Result<Vec<GhContextItem>, AppError> {
    let raw: Vec<RawGhPrListItem> = serde_json::from_str(json)
        .map_err(|err| AppError::IoError(format!("Invalid gh pr list JSON: {err}")))?;
    Ok(raw
        .into_iter()
        .map(|item| GhContextItem {
            number: item.number,
            kind: GhItemKind::PullRequest,
            title: item.title,
            head_ref: item.head_ref_name.filter(|s| !s.trim().is_empty()),
            base_ref: None,
            url: None,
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
            url: None,
            state: item.state,
        })
        .collect())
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
    let output = match Command::new("gh")
        .args(args)
        .current_dir(repo_path)
        .env("GH_PROMPT_DISABLED", "1")
        .output()
    {
        Ok(output) => output,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            tracing::debug!("gh CLI not found in PATH");
            return GhExecOutcome::Unavailable;
        }
        Err(err) => {
            tracing::warn!(error = %err, "failed to spawn gh CLI");
            return GhExecOutcome::Unavailable;
        }
    };

    if !output.status.success() {
        let stderr_lower = String::from_utf8_lossy(&output.stderr).to_lowercase();
        let reason = if stderr_lower.contains("auth login") || stderr_lower.contains("not logged") {
            "gh_not_authenticated"
        } else if stderr_lower.contains("no git remotes")
            || stderr_lower.contains("not a git repository")
            || stderr_lower.contains("none of the git remotes")
        {
            "gh_no_remote"
        } else {
            "gh_command_failed"
        };
        tracing::debug!(
            reason = reason,
            exit_code = output.status.code(),
            "gh CLI returned non-zero status"
        );
        return GhExecOutcome::Unavailable;
    }

    match String::from_utf8(output.stdout) {
        Ok(stdout) => GhExecOutcome::Stdout(stdout),
        Err(err) => {
            tracing::warn!(error = %err, "gh CLI output was not valid UTF-8");
            GhExecOutcome::Unavailable
        }
    }
}
