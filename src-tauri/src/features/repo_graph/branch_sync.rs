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
        summary: format_sync_summary(
            SyncActionKind::Fetch,
            "Fetch 完了: リモートは最新です",
            &out,
        ),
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
        summary: format_sync_summary(SyncActionKind::Pull, "Pull 完了: 最新を取得しました", &out),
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
        summary: format_sync_summary(
            SyncActionKind::Push,
            "Push 完了: リモートへ反映しました",
            &out,
        ),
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

const MAX_SYNC_SUMMARY_CHARS: usize = 140;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyncActionKind {
    Fetch,
    Pull,
    Push,
}

pub(crate) fn format_sync_summary(
    action: SyncActionKind,
    default_msg: &str,
    out: &GitCmdOutput,
) -> String {
    let raw = match action {
        SyncActionKind::Pull => summarize_pull_output(default_msg, out),
        SyncActionKind::Fetch => summarize_fetch_output(default_msg, out),
        SyncActionKind::Push => summarize_push_output(default_msg, out),
    };
    sanitize_single_line(&raw, default_msg, MAX_SYNC_SUMMARY_CHARS)
}

fn summarize_pull_output(default_msg: &str, out: &GitCmdOutput) -> String {
    let combined_lines = || out.stdout.lines().chain(out.stderr.lines());

    if combined_lines().any(|line| {
        let trimmed = line.trim();
        trimmed.eq_ignore_ascii_case("already up to date.")
            || trimmed.eq_ignore_ascii_case("already up-to-date.")
    }) {
        return "Pull 完了: すでに最新です (Already up to date)".to_string();
    }

    if let Some((files, insertions, deletions)) = out
        .stdout
        .lines()
        .rev()
        .find_map(parse_diffstat_summary_line)
    {
        if insertions > 0 || deletions > 0 {
            return format!("Pull 完了: {files}件のファイルを更新 (+{insertions} -{deletions})");
        }
        return format!("Pull 完了: {files}件のファイルを更新");
    }

    if let Some(range) = out
        .stdout
        .lines()
        .find_map(|line| line.trim().strip_prefix("Updating ").map(str::trim))
        .filter(|range| !range.is_empty())
    {
        return format!("Pull 完了: 最新へ更新しました ({range})");
    }

    if out
        .stdout
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case("fast-forward"))
    {
        return "Pull 完了: 最新へ更新しました (Fast-forward)".to_string();
    }

    summarize_generic_first_line(default_msg, out)
}

fn summarize_fetch_output(default_msg: &str, out: &GitCmdOutput) -> String {
    if out.stdout.trim().is_empty() && out.stderr.trim().is_empty() {
        return default_msg.to_string();
    }

    let mut updated_refs: u32 = 0;
    let mut pruned_refs: u32 = 0;
    for line in out.stderr.lines().chain(out.stdout.lines()) {
        let trimmed = line.trim();
        if trimmed.is_empty() || is_git_transport_noise_line(trimmed) {
            continue;
        }
        if trimmed.contains(" -> ") {
            if trimmed.starts_with("- [deleted]") {
                pruned_refs = pruned_refs.saturating_add(1);
            } else {
                updated_refs = updated_refs.saturating_add(1);
            }
        }
    }

    match (updated_refs, pruned_refs) {
        (u, p) if u > 0 && p > 0 => {
            format!("Fetch 完了: {u}件の参照を更新・{p}件を削除しました")
        }
        (u, 0) if u > 0 => format!("Fetch 完了: {u}件の参照を更新しました"),
        (0, p) if p > 0 => format!("Fetch 完了: {p}件の不要なリモート参照を削除しました"),
        _ => "Fetch 完了: リモート情報を更新しました".to_string(),
    }
}

fn summarize_push_output(default_msg: &str, out: &GitCmdOutput) -> String {
    if out.stderr.lines().chain(out.stdout.lines()).any(|line| {
        let trimmed = line.trim();
        trimmed.eq_ignore_ascii_case("everything up-to-date")
            || trimmed.eq_ignore_ascii_case("everything up to date")
    }) {
        return "Push 完了: すでに最新です (Everything up-to-date)".to_string();
    }

    let mut pushed_refs: u32 = 0;
    let mut single_target: Option<&str> = None;
    for line in out.stderr.lines().chain(out.stdout.lines()) {
        let trimmed = line.trim();
        if trimmed.is_empty() || is_git_transport_noise_line(trimmed) {
            continue;
        }
        if let Some((_, rhs)) = trimmed.split_once(" -> ") {
            pushed_refs = pushed_refs.saturating_add(1);
            if pushed_refs == 1 {
                single_target = rhs.split_whitespace().next();
            } else {
                single_target = None;
            }
        }
    }

    if pushed_refs == 1 {
        if let Some(target) = single_target {
            return format!("Push 完了: {target} をリモートへ反映しました");
        }
    }
    if pushed_refs > 0 {
        return format!("Push 完了: {pushed_refs}件の参照をリモートへ反映しました");
    }

    summarize_generic_first_line(default_msg, out)
}

fn parse_diffstat_summary_line(line: &str) -> Option<(u32, u32, u32)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut parts = trimmed.split(',');
    let first = parts.next()?.trim();
    let files_str = first
        .strip_suffix(" files changed")
        .or_else(|| first.strip_suffix(" file changed"))?;
    let files = files_str.trim().parse::<u32>().ok()?;

    let mut insertions: u32 = 0;
    let mut deletions: u32 = 0;
    for part in parts {
        let segment = part.trim();
        if let Some(ins_str) = segment
            .strip_suffix(" insertions(+)")
            .or_else(|| segment.strip_suffix(" insertion(+)"))
        {
            insertions = ins_str.trim().parse::<u32>().ok()?;
        } else {
            let del_str = segment
                .strip_suffix(" deletions(-)")
                .or_else(|| segment.strip_suffix(" deletion(-)"))?;
            deletions = del_str.trim().parse::<u32>().ok()?;
        }
    }

    Some((files, insertions, deletions))
}

fn is_git_transport_noise_line(trimmed: &str) -> bool {
    trimmed.starts_with("From ")
        || trimmed.starts_with("To ")
        || trimmed.starts_with("remote:")
        || trimmed.starts_with("Enumerating objects:")
        || trimmed.starts_with("Counting objects:")
        || trimmed.starts_with("Compressing objects:")
        || trimmed.starts_with("Writing objects:")
        || trimmed.starts_with("Receiving objects:")
        || trimmed.starts_with("Resolving deltas:")
        || trimmed.starts_with("Unpacking objects:")
        || trimmed.starts_with("Total ")
        || trimmed.starts_with("POST git-")
        || trimmed.starts_with("Auto packing ")
}

fn summarize_generic_first_line(default_msg: &str, out: &GitCmdOutput) -> String {
    let first_meaningful = out
        .stdout
        .lines()
        .chain(out.stderr.lines())
        .map(str::trim)
        .find(|line| !line.is_empty() && !is_git_transport_noise_line(line));
    first_meaningful.unwrap_or(default_msg).to_string()
}

fn sanitize_single_line(raw: &str, fallback: &str, max_chars: usize) -> String {
    let redacted = redact_url_credentials(raw);
    let collapsed = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    let source = if collapsed.is_empty() {
        fallback.to_string()
    } else {
        collapsed
    };

    if source.chars().count() <= max_chars {
        return source;
    }

    let limit = max_chars.saturating_sub(1);
    let truncated: String = source.chars().take(limit).collect();
    format!("{truncated}…")
}
