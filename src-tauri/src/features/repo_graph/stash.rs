use git2::{ErrorCode, Repository};

use crate::contracts::{AppError, RepoSummary, WorkingTreeStatus};
use crate::features::repo_graph::git_cmd::{run_git, DEFAULT_GIT_LOCAL_TIMEOUT};
use crate::features::repo_graph::working_tree::{build_working_tree_status, ensure_not_bare};
use crate::features::repo_graph::{build_repo_summary, discover_repository};

#[tracing::instrument(
    skip_all,
    fields(
        include_untracked = include_untracked,
        has_message = message.is_some_and(|s| !s.trim().is_empty()),
        success = tracing::field::Empty
    )
)]
pub(crate) fn stash_save_impl(
    repo_path: &str,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<WorkingTreeStatus, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;

    if let Err(err) = repo.head() {
        if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound {
            return Err(AppError::GitError(
                "cannot stash changes on unborn HEAD without commits".into(),
            ));
        }
        return Err(AppError::GitError(err.to_string()));
    }

    let current_status = build_working_tree_status(&repo, &root)?;
    let has_stashable = if include_untracked {
        !current_status.files.is_empty()
    } else {
        current_status.files.iter().any(|f| !f.untracked)
    };
    if !has_stashable {
        return Err(AppError::GitError(
            "no local changes to save in stash".into(),
        ));
    }

    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    let trimmed_msg = message.map(str::trim).filter(|s| !s.is_empty());
    if let Some(msg) = trimmed_msg {
        args.push("-m");
        args.push(msg);
    }

    run_git(Some(&root), &args, DEFAULT_GIT_LOCAL_TIMEOUT, "stash-save")?;

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    let status = build_working_tree_status(&updated_repo, &updated_root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(
    skip_all,
    fields(
        stash_index = stash_index,
        pop = pop,
        success = tracing::field::Empty
    )
)]
pub(crate) fn stash_apply_impl(
    repo_path: &str,
    stash_index: u32,
    pop: bool,
) -> Result<WorkingTreeStatus, AppError> {
    let (mut repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;
    ensure_stash_exists(&mut repo, stash_index)?;

    let stash_ref = format!("stash@{{{stash_index}}}");
    let subcmd = if pop { "pop" } else { "apply" };
    run_git(
        Some(&root),
        &["stash", subcmd, &stash_ref],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        if pop { "stash-pop" } else { "stash-apply" },
    )?;

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    let status = build_working_tree_status(&updated_repo, &updated_root)?;
    tracing::Span::current().record("success", true);
    Ok(status)
}

#[tracing::instrument(
    skip_all,
    fields(
        stash_index = stash_index,
        success = tracing::field::Empty
    )
)]
pub(crate) fn stash_drop_impl(repo_path: &str, stash_index: u32) -> Result<RepoSummary, AppError> {
    let (mut repo, root) = discover_repository(repo_path)?;
    ensure_not_bare(&repo)?;
    ensure_stash_exists(&mut repo, stash_index)?;

    let stash_ref = format!("stash@{{{stash_index}}}");
    run_git(
        Some(&root),
        &["stash", "drop", &stash_ref],
        DEFAULT_GIT_LOCAL_TIMEOUT,
        "stash-drop",
    )?;

    let (updated_repo, updated_root) = discover_repository(repo_path)?;
    tracing::Span::current().record("success", true);
    build_repo_summary(&updated_repo, &updated_root)
}

fn ensure_stash_exists(repo: &mut Repository, stash_index: u32) -> Result<(), AppError> {
    let target_idx = stash_index as usize;
    let mut found = false;
    repo.stash_foreach(|idx, _msg, _oid| {
        if idx == target_idx {
            found = true;
            false
        } else {
            true
        }
    })
    .map_err(|err| AppError::GitError(err.to_string()))?;

    if !found {
        return Err(AppError::InvalidRevision(format!(
            "stash@{{{stash_index}}} does not exist"
        )));
    }
    Ok(())
}
