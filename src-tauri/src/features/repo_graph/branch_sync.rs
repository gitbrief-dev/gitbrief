use git2::{Branch, BranchType, ErrorCode, Reference, ReferenceType, Repository};

use crate::contracts::{AppError, GitSyncResult, RepoSummary};
use crate::features::repo_graph::git_cmd::{
    redact_url_credentials, run_git, GitCmdOutput, DEFAULT_GIT_LOCAL_TIMEOUT,
    DEFAULT_GIT_NETWORK_TIMEOUT,
};
use crate::features::repo_graph::stats::resolve_commit;
use crate::features::repo_graph::working_tree::{
    compute_ahead_behind, ensure_not_bare, resolve_remote_info,
};
use crate::features::repo_graph::{build_repo_summary, discover_repository};

#[tracing::instrument(
    skip_all,
    fields(
        target_kind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub(crate) fn checkout_ref_impl(repo_path: &str, ref_name: &str) -> Result<RepoSummary, AppError> {
    let trimmed = ref_name.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidRevision(
            "reference name must not be empty".into(),
        ));
    }
    if trimmed.starts_with('-') {
        return Err(AppError::InvalidRevision(format!(
            "invalid reference name: '{trimmed}'"
        )));
    }

    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    let span = tracing::Span::current();

    if !trimmed.starts_with("refs/remotes/") && !trimmed.starts_with("refs/tags/") {
        let local_name = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
        if repo.find_branch(local_name, BranchType::Local).is_ok() {
            span.record("target_kind", "local_branch");
            run_git(
                Some(&root),
                &["checkout", local_name],
                DEFAULT_GIT_LOCAL_TIMEOUT,
                "checkout",
            )?;
            let (updated_repo, updated_root) = discover_repository(repo_path)?;
            span.record("success", true);
            return build_repo_summary(&updated_repo, &updated_root);
        }
    }

    if !trimmed.starts_with("refs/heads/") && !trimmed.starts_with("refs/tags/") {
        let remote_short = trimmed.strip_prefix("refs/remotes/").unwrap_or(trimmed);
        let full_remote = format!("refs/remotes/{remote_short}");
        if let Ok(remote_ref) = repo.find_reference(&full_remote) {
            if remote_ref.kind() == Some(ReferenceType::Symbolic) {
                return Err(AppError::InvalidRevision(format!(
                    "cannot checkout symbolic remote reference '{trimmed}'"
                )));
            }
            if let Some((_remote, local_branch)) = split_remote_branch(&repo, remote_short) {
                if local_branch.is_empty() || local_branch == "HEAD" {
                    return Err(AppError::InvalidRevision(format!(
                        "invalid remote branch name '{trimmed}'"
                    )));
                }
                span.record("target_kind", "remote_branch");
                if repo.find_branch(&local_branch, BranchType::Local).is_ok() {
                    run_git(
                        Some(&root),
                        &["checkout", &local_branch],
                        DEFAULT_GIT_LOCAL_TIMEOUT,
                        "checkout",
                    )?;
                } else {
                    run_git(
                        Some(&root),
                        &["checkout", "-b", &local_branch, "--track", remote_short],
                        DEFAULT_GIT_LOCAL_TIMEOUT,
                        "checkout",
                    )?;
                }
                let (updated_repo, updated_root) = discover_repository(repo_path)?;
                span.record("success", true);
                return build_repo_summary(&updated_repo, &updated_root);
            }
        }
    }

    if !trimmed.starts_with("refs/heads/") && !trimmed.starts_with("refs/remotes/") {
        let tag_short = trimmed.strip_prefix("refs/tags/").unwrap_or(trimmed);
        let full_tag = format!("refs/tags/{tag_short}");
        if repo.find_reference(&full_tag).is_ok() {
            span.record("target_kind", "tag");
            run_git(
                Some(&root),
                &["checkout", "--detach", &full_tag],
                DEFAULT_GIT_LOCAL_TIMEOUT,
                "checkout",
            )?;
            let (updated_repo, updated_root) = discover_repository(repo_path)?;
            span.record("success", true);
            return build_repo_summary(&updated_repo, &updated_root);
        }
    }

    let commit = resolve_commit(&repo, trimmed)?;
    let oid_str = commit.id().to_string();
    span.record("target_kind", "commit_oid");
    run_git(
        Some(&root),
        &["checkout", "--detach", &oid_str],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "checkout",
    )?;

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    span.record("success", true);
    build_repo_summary(&updated_repo, &updated_root)
}

fn split_remote_branch(repo: &Repository, remote_short: &str) -> Option<(String, String)> {
    let remotes = repo.remotes().ok()?;
    let mut names: Vec<&str> = (0..remotes.len())
        .filter_map(|i| remotes.get(i).ok().flatten())
        .collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.len()));

    for remote in names {
        if let Some(branch) = remote_short
            .strip_prefix(remote)
            .and_then(|rest| rest.strip_prefix('/'))
        {
            return Some((remote.to_string(), branch.to_string()));
        }
    }

    let (remote, branch) = remote_short.split_once('/')?;
    Some((remote.to_string(), branch.to_string()))
}

#[tracing::instrument(
    skip_all,
    fields(
        checkout = checkout,
        has_start_point = start_point.is_some_and(|s| !s.trim().is_empty()),
        success = tracing::field::Empty
    )
)]
pub(crate) fn create_branch_impl(
    repo_path: &str,
    branch_name: &str,
    start_point: Option<&str>,
    checkout: bool,
) -> Result<RepoSummary, AppError> {
    let name = validate_branch_name(branch_name)?;
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    if repo.find_branch(name, BranchType::Local).is_ok() {
        return Err(AppError::GitError(format!(
            "branch '{name}' already exists"
        )));
    }

    let target_commit = match start_point.map(str::trim).filter(|s| !s.is_empty()) {
        Some(spec) => resolve_commit(&repo, spec)?,
        None => resolve_head_commit(&repo, "cannot create branch on unborn HEAD")?,
    };

    if checkout {
        let oid_str = target_commit.id().to_string();
        run_git(
            Some(&root),
            &["checkout", "-b", name, &oid_str],
            DEFAULT_GIT_LOCAL_TIMEOUT,
            "create-branch",
        )?;
    } else {
        repo.branch(name, &target_commit, false)
            .map_err(|err| AppError::GitError(err.to_string()))?;
    }

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    tracing::Span::current().record("success", true);
    build_repo_summary(&updated_repo, &updated_root)
}

#[tracing::instrument(skip_all, fields(force = force, success = tracing::field::Empty))]
pub(crate) fn delete_branch_impl(
    repo_path: &str,
    branch_name: &str,
    force: bool,
) -> Result<RepoSummary, AppError> {
    let trimmed = branch_name.trim();
    let short = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
    if short.is_empty() || short.starts_with('-') {
        return Err(AppError::GitError(format!(
            "invalid branch name: '{branch_name}'"
        )));
    }

    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    if let Ok(head) = repo.head() {
        if head.is_branch() && head.shorthand() == Ok(short) {
            return Err(AppError::GitError(format!(
                "cannot delete currently checked out branch '{short}'"
            )));
        }
    }

    if repo.find_branch(short, BranchType::Local).is_err() {
        return Err(AppError::GitError(format!(
            "local branch '{short}' does not exist"
        )));
    }

    let flag = if force { "-D" } else { "-d" };
    run_git(
        Some(&root),
        &["branch", flag, "--", short],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "delete-branch",
    )?;

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    tracing::Span::current().record("success", true);
    build_repo_summary(&updated_repo, &updated_root)
}

#[tracing::instrument(
    skip_all,
    fields(
        annotated = message.is_some_and(|s| !s.trim().is_empty()),
        has_target_oid = target_oid.is_some_and(|s| !s.trim().is_empty()),
        success = tracing::field::Empty
    )
)]
pub(crate) fn create_tag_impl(
    repo_path: &str,
    tag_name: &str,
    target_oid: Option<&str>,
    message: Option<&str>,
) -> Result<RepoSummary, AppError> {
    let name = validate_tag_name(tag_name)?;
    let (repo, root) = discover_repository(repo_path)?;

    let full_ref = format!("refs/tags/{name}");
    if repo.find_reference(&full_ref).is_ok() {
        return Err(AppError::GitError(format!("tag '{name}' already exists")));
    }

    let target_commit = match target_oid.map(str::trim).filter(|s| !s.is_empty()) {
        Some(spec) => resolve_commit(&repo, spec)?,
        None => resolve_head_commit(&repo, "cannot create tag on unborn HEAD")?,
    };

    if let Some(msg) = message.map(str::trim).filter(|s| !s.is_empty()) {
        let sig = repo.signature().map_err(|err| {
            AppError::GitError(format!(
                "git tagger identity (user.name / user.email) is not configured: {err}"
            ))
        })?;
        repo.tag(name, target_commit.as_object(), &sig, msg, false)
            .map_err(|err| AppError::GitError(err.to_string()))?;
    } else {
        repo.tag_lightweight(name, target_commit.as_object(), false)
            .map_err(|err| AppError::GitError(err.to_string()))?;
    }

    tracing::Span::current().record("success", true);
    build_repo_summary(&repo, &root)
}

#[tracing::instrument(
    skip_all,
    fields(
        action = "fetch",
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub(crate) fn git_fetch_impl(repo_path: &str) -> Result<GitSyncResult, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let sync = crate::features::repo_graph::sync_lock(&repo)?;
    let _guard = sync.lock().unwrap_or_else(|e| e.into_inner());
    if resolve_remote_info(&repo).0.is_none() {
        return Err(AppError::GitError("no git remote configured".into()));
    }

    let out = run_git(
        Some(&root),
        &["fetch", "--prune", "--tags"],
        DEFAULT_GIT_NETWORK_TIMEOUT,
        "fetch",
    )?;

    let (updated_repo, _root) = discover_repository(repo_path)?;
    let (ahead, behind) = compute_ahead_behind(&updated_repo);

    let span = tracing::Span::current();
    span.record("ahead", ahead);
    span.record("behind", behind);
    span.record("success", true);

    Ok(GitSyncResult {
        action: "fetch".to_string(),
        summary: format_sync_summary("Fetched remotes (--prune --tags)", &out),
        ahead,
        behind,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        action = "pull",
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub(crate) fn git_pull_impl(repo_path: &str) -> Result<GitSyncResult, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let sync = crate::features::repo_graph::sync_lock(&repo)?;
    let _guard = sync.lock().unwrap_or_else(|e| e.into_inner());
    ensure_not_bare(&repo)?;
    if resolve_remote_info(&repo).0.is_none() {
        return Err(AppError::GitError("no git remote configured".into()));
    }

    let out = run_git(
        Some(&root),
        &["pull", "--ff-only"],
        DEFAULT_GIT_NETWORK_TIMEOUT,
        "pull",
    )?;

    let (updated_repo, _root) = discover_repository(repo_path)?;
    let (ahead, behind) = compute_ahead_behind(&updated_repo);

    let span = tracing::Span::current();
    span.record("ahead", ahead);
    span.record("behind", behind);
    span.record("success", true);

    Ok(GitSyncResult {
        action: "pull".to_string(),
        summary: format_sync_summary("Pulled latest changes (fast-forward only)", &out),
        ahead,
        behind,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        action = "push",
        set_upstream = tracing::field::Empty,
        ahead = tracing::field::Empty,
        behind = tracing::field::Empty,
        success = tracing::field::Empty
    )
)]
pub(crate) fn git_push_impl(repo_path: &str) -> Result<GitSyncResult, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let sync = crate::features::repo_graph::sync_lock(&repo)?;
    let _guard = sync.lock().unwrap_or_else(|e| e.into_inner());
    ensure_not_bare(&repo)?;

    let head = repo.head().map_err(|err| {
        if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound {
            AppError::GitError("cannot push: repository has no commits yet".into())
        } else {
            AppError::GitError(err.to_string())
        }
    })?;
    if !head.is_branch() {
        return Err(AppError::GitError(
            "cannot push from detached HEAD; checkout a branch first".into(),
        ));
    }

    let has_upstream = Branch::wrap(head).upstream().is_ok();
    tracing::Span::current().record("set_upstream", !has_upstream);

    let out = if has_upstream {
        run_git(Some(&root), &["push"], DEFAULT_GIT_NETWORK_TIMEOUT, "push")?
    } else {
        let (remote_name, _) = resolve_remote_info(&repo);
        let remote = remote_name
            .ok_or_else(|| AppError::GitError("no git remote configured for push".into()))?;
        run_git(
            Some(&root),
            &["push", "-u", &remote, "HEAD"],
            DEFAULT_GIT_NETWORK_TIMEOUT,
            "push",
        )?
    };

    let (updated_repo, _root) = discover_repository(repo_path)?;
    let (ahead, behind) = compute_ahead_behind(&updated_repo);

    let span = tracing::Span::current();
    span.record("ahead", ahead);
    span.record("behind", behind);
    span.record("success", true);

    Ok(GitSyncResult {
        action: "push".to_string(),
        summary: format_sync_summary("Pushed branch to remote", &out),
        ahead,
        behind,
    })
}

fn resolve_head_commit<'repo>(
    repo: &'repo Repository,
    unborn_message: &str,
) -> Result<git2::Commit<'repo>, AppError> {
    let head = repo.head().map_err(|err| {
        if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound {
            AppError::GitError(unborn_message.into())
        } else {
            AppError::GitError(err.to_string())
        }
    })?;
    head.peel_to_commit()
        .map_err(|err| AppError::GitError(err.to_string()))
}

fn validate_branch_name(raw: &str) -> Result<&str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed == "HEAD" {
        return Err(AppError::GitError(format!("invalid branch name: '{raw}'")));
    }
    let full = format!("refs/heads/{trimmed}");
    if !Reference::is_valid_name(&full) {
        return Err(AppError::GitError(format!(
            "invalid branch name: '{trimmed}'"
        )));
    }
    Ok(trimmed)
}

fn validate_tag_name(raw: &str) -> Result<&str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed == "HEAD" {
        return Err(AppError::GitError(format!("invalid tag name: '{raw}'")));
    }
    let full = format!("refs/tags/{trimmed}");
    if !Reference::is_valid_name(&full) {
        return Err(AppError::GitError(format!("invalid tag name: '{trimmed}'")));
    }
    Ok(trimmed)
}

fn format_sync_summary(default_msg: &str, out: &GitCmdOutput) -> String {
    let combined = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else if !out.stderr.trim().is_empty() {
        out.stderr.trim()
    } else {
        default_msg
    };
    redact_url_credentials(combined)
}
