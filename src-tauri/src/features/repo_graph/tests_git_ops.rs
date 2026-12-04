use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use git2::Repository;

use super::*;
use crate::contracts::{AppError, CloneRequest, FileChangeStatus, RefKind};
use crate::features::repo_graph::git_cmd::redact_url_credentials;
use crate::git_env::git_command;

static OPS_TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let id = OPS_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-git-ops-test-{prefix}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        Self { path: dir }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn configure_repo_identity(repo_path: &Path) {
    let repo = Repository::open(repo_path).expect("open repo for identity");
    let mut cfg = repo.config().expect("open config");
    cfg.set_str("user.name", "GitOps Tester")
        .expect("set user.name");
    cfg.set_str("user.email", "gitops@gitbrief.dev")
        .expect("set user.email");
}

fn init_bare_remote(path: &Path) {
    Repository::init_bare(path).expect("init bare repo");
    let status = git_command()
        .args(["symbolic-ref", "HEAD", "refs/heads/main"])
        .current_dir(path)
        .status()
        .expect("set bare HEAD to main");
    assert!(status.success());
}

fn init_unborn_repo(path: &Path) {
    Repository::init(path).expect("init repo");
    let status = git_command()
        .args(["symbolic-ref", "HEAD", "refs/heads/main"])
        .current_dir(path)
        .status()
        .expect("set HEAD to main");
    assert!(status.success());
    configure_repo_identity(path);
}

#[test]
fn redact_url_credentials_masks_userinfo() {
    assert_eq!(
        redact_url_credentials("fatal: https://alice:s3cr3t@github.com/org/repo.git failed"),
        "fatal: https://***@github.com/org/repo.git failed"
    );
    assert_eq!(
        redact_url_credentials("https://github.com/org/repo.git"),
        "https://github.com/org/repo.git"
    );
}

#[test]
fn clone_repository_validates_inputs_and_clones_bare_remote() {
    let workspace = TempDirGuard::new("clone-ws");
    let bare_path = workspace.path.join("remote-origin.git");
    init_bare_remote(&bare_path);

    let seed_path = workspace.path.join("seed");
    init_unborn_repo(&seed_path);
    fs::write(seed_path.join("README.md"), "# Seed\n").unwrap();
    stage_all_sync(seed_path.to_string_lossy().into_owned()).unwrap();
    create_commit_sync(
        seed_path.to_string_lossy().into_owned(),
        "chore: initial commit".into(),
        false,
    )
    .unwrap();
    let status = git_command()
        .args(["remote", "add", "origin", &bare_path.to_string_lossy()])
        .current_dir(&seed_path)
        .status()
        .unwrap();
    assert!(status.success());
    git_push_sync(seed_path.to_string_lossy().into_owned()).expect("push seed to bare");

    let dest_dir = workspace.path.join("clones");
    fs::create_dir_all(&dest_dir).unwrap();

    // Default folder name derived by stripping .git
    let cloned = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: dest_dir.to_string_lossy().into_owned(),
        folder_name: None,
    })
    .expect("clone default folder");
    assert_eq!(cloned.name, "remote-origin");
    assert_eq!(cloned.head_branch.as_deref(), Some("main"));
    assert!(!cloned.is_dirty);
    assert!(dest_dir.join("remote-origin/README.md").exists());

    // Custom folder name
    let custom = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: dest_dir.to_string_lossy().into_owned(),
        folder_name: Some("custom-dir".into()),
    })
    .expect("clone custom folder");
    assert_eq!(custom.name, "custom-dir");

    // Non-empty existing target rejected
    let non_empty_err = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: dest_dir.to_string_lossy().into_owned(),
        folder_name: Some("custom-dir".into()),
    });
    assert!(matches!(non_empty_err, Err(AppError::GitError(_))));

    // Path traversal folder_name rejected
    let traversal_err = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: dest_dir.to_string_lossy().into_owned(),
        folder_name: Some("../escape".into()),
    });
    assert!(matches!(traversal_err, Err(AppError::GitError(_))));

    // Missing destination_dir rejected
    let missing_dest = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: workspace.path.join("nope").to_string_lossy().into_owned(),
        folder_name: None,
    });
    assert!(matches!(missing_dest, Err(AppError::GitError(_))));

    // Nonexistent remote URL returns stderr in GitError
    let bad_url = clone_repository_sync(CloneRequest {
        url: workspace
            .path
            .join("missing.git")
            .to_string_lossy()
            .into_owned(),
        destination_dir: dest_dir.to_string_lossy().into_owned(),
        folder_name: Some("should-fail".into()),
    });
    assert!(matches!(bad_url, Err(AppError::GitError(_))));
}

#[test]
fn working_tree_stage_unstage_discard_and_commit_lifecycle() {
    let guard = TempDirGuard::new("wt-lifecycle");
    init_unborn_repo(&guard.path);
    let repo_str = guard.path_str();

    // Unborn HEAD: create untracked file, stage, unstage, discard
    fs::write(guard.path.join("first.txt"), "hello\n").unwrap();
    let st = get_working_tree_status_sync(repo_str.clone()).unwrap();
    assert_eq!(st.files.len(), 1);
    assert!(st.files[0].untracked);
    assert!(!st.files[0].staged);
    assert_eq!(st.staged_count, 0);
    assert_eq!(st.unstaged_count, 1);

    // Stage on unborn HEAD
    let st = stage_file_sync(repo_str.clone(), "first.txt".into()).unwrap();
    assert!(st.files[0].staged);
    assert!(!st.files[0].untracked);
    assert_eq!(st.staged_count, 1);
    assert_eq!(st.unstaged_count, 0);

    // Unstage on unborn HEAD removes from index
    let st = unstage_file_sync(repo_str.clone(), "first.txt".into()).unwrap();
    assert!(st.files[0].untracked);
    assert!(!st.files[0].staged);
    assert_eq!(st.staged_count, 0);
    assert_eq!(st.unstaged_count, 1);

    // Commit without staged changes fails
    let empty_stage_commit = create_commit_sync(repo_str.clone(), "chore: empty".into(), false);
    assert!(matches!(empty_stage_commit, Err(AppError::GitError(_))));

    // Stage and commit initial commit on unborn HEAD
    stage_all_sync(repo_str.clone()).unwrap();
    let blank_msg = create_commit_sync(repo_str.clone(), "   \n ".into(), false);
    assert!(matches!(blank_msg, Err(AppError::GitError(_))));

    let c1 = create_commit_sync(repo_str.clone(), "feat: initial file".into(), false)
        .expect("initial commit");
    assert_eq!(c1.message_subject, "feat: initial file");
    assert!(c1.parent_oids.is_empty());
    assert_eq!(c1.changed_files_count, 1);
    assert_eq!(c1.additions, 1);

    // Partial staging: stage first change, then edit again -> staged: true, unstaged: true
    fs::write(guard.path.join("first.txt"), "hello\nline2\n").unwrap();
    stage_file_sync(repo_str.clone(), "first.txt".into()).unwrap();
    fs::write(guard.path.join("first.txt"), "hello\nline2\nline3\n").unwrap();

    // Also add untracked text + binary file
    fs::write(guard.path.join("temp.txt"), "throwaway\n").unwrap();
    fs::write(guard.path.join("bin.dat"), [0x00, 0x01, 0x02, 0xFF]).unwrap();

    let st = get_working_tree_status_sync(repo_str.clone()).unwrap();
    let first = st.files.iter().find(|f| f.path == "first.txt").unwrap();
    assert!(first.staged);
    assert!(first.unstaged);
    assert!(!first.untracked);
    assert_eq!(first.status, FileChangeStatus::Modified);

    let bin = st.files.iter().find(|f| f.path == "bin.dat").unwrap();
    assert!(bin.is_binary);
    assert!(bin.untracked);

    // Discard tracked unstaged change restores index content (line2, without line3)
    let st = discard_file_changes_sync(repo_str.clone(), "first.txt".into()).unwrap();
    let content = fs::read_to_string(guard.path.join("first.txt")).unwrap();
    assert_eq!(content, "hello\nline2\n");
    let first = st.files.iter().find(|f| f.path == "first.txt").unwrap();
    assert!(first.staged);
    assert!(!first.unstaged);

    // Discard untracked file deletes it safely
    discard_file_changes_sync(repo_str.clone(), "temp.txt".into()).unwrap();
    assert!(!guard.path.join("temp.txt").exists());
    discard_file_changes_sync(repo_str.clone(), "bin.dat".into()).unwrap();
    assert!(!guard.path.join("bin.dat").exists());

    // Path traversal blocked on stage / unstage / discard
    assert!(matches!(
        stage_file_sync(repo_str.clone(), "../outside.txt".into()),
        Err(AppError::GitError(_))
    ));
    assert!(matches!(
        unstage_file_sync(repo_str.clone(), "/etc/passwd".into()),
        Err(AppError::GitError(_))
    ));
    assert!(matches!(
        discard_file_changes_sync(repo_str.clone(), "sub/../../escape.txt".into()),
        Err(AppError::GitError(_))
    ));

    // Commit staged modification and amend it
    let c2 = create_commit_sync(repo_str.clone(), "feat: second commit".into(), false).unwrap();
    assert_eq!(c2.parent_oids, vec![c1.oid.clone()]);

    fs::write(guard.path.join("amended.txt"), "extra\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    let c2_amended =
        create_commit_sync(repo_str.clone(), "feat: second amended".into(), true).unwrap();
    assert_ne!(c2_amended.oid, c2.oid);
    assert_eq!(c2_amended.message_subject, "feat: second amended");
    assert_eq!(c2_amended.parent_oids, vec![c1.oid]);
    assert_eq!(c2_amended.changed_files_count, 2);

    // Deleted file staged by stage_all and unstaged by unstage_all
    fs::remove_file(guard.path.join("amended.txt")).unwrap();
    let st = stage_all_sync(repo_str.clone()).unwrap();
    let del = st.files.iter().find(|f| f.path == "amended.txt").unwrap();
    assert_eq!(del.status, FileChangeStatus::Deleted);
    assert!(del.staged);

    let st = unstage_all_sync(repo_str.clone()).unwrap();
    let del = st.files.iter().find(|f| f.path == "amended.txt").unwrap();
    assert!(!del.staged);
    assert!(del.unstaged);

    // Discard deleted tracked file recreates it
    discard_file_changes_sync(repo_str, "amended.txt".into()).unwrap();
    assert!(guard.path.join("amended.txt").exists());
}

#[test]
fn branches_checkout_tags_and_stashes_work_end_to_end() {
    let guard = TempDirGuard::new("branch-tag-stash");
    init_unborn_repo(&guard.path);
    let repo_str = guard.path_str();

    fs::write(guard.path.join("app.txt"), "v1\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    let c1 = create_commit_sync(repo_str.clone(), "chore: base".into(), false).unwrap();

    // Create branch without checkout at c1, and another with checkout
    let summary_no_co = create_branch_sync(
        repo_str.clone(),
        "branch/at-base".into(),
        Some(c1.oid.clone()),
        false,
    )
    .unwrap();
    assert_eq!(summary_no_co.head_branch.as_deref(), Some("main"));

    let summary = create_branch_sync(repo_str.clone(), "feat/ui".into(), None, true).unwrap();
    assert_eq!(summary.head_branch.as_deref(), Some("feat/ui"));

    fs::write(guard.path.join("app.txt"), "v2-feat\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    let feat_commit =
        create_commit_sync(repo_str.clone(), "feat: ui update".into(), false).unwrap();

    // Create lightweight and annotated tags
    create_tag_sync(
        repo_str.clone(),
        "v0.1.0-light".into(),
        Some(c1.oid.clone()),
        None,
    )
    .unwrap();
    create_tag_sync(
        repo_str.clone(),
        "v0.2.0".into(),
        Some(feat_commit.oid.clone()),
        Some("Release 0.2.0".into()),
    )
    .unwrap();

    let snap = get_graph_snapshot_sync(repo_str.clone(), 20).unwrap();
    assert!(snap
        .refs
        .iter()
        .any(|r| r.kind == RefKind::Tag && r.short_name == "v0.1.0-light"));
    assert!(snap
        .refs
        .iter()
        .any(|r| r.kind == RefKind::Tag && r.short_name == "v0.2.0"));

    // Cannot delete currently checked out branch
    assert!(matches!(
        delete_branch_sync(repo_str.clone(), "feat/ui".into(), true),
        Err(AppError::GitError(_))
    ));

    // Dirty conflict prevents checkout
    fs::write(guard.path.join("app.txt"), "dirty conflict\n").unwrap();
    let dirty_checkout = checkout_ref_sync(repo_str.clone(), "main".into());
    assert!(matches!(dirty_checkout, Err(AppError::GitError(_))));

    // Discard dirty conflict on feat/ui, switch to main, then test merged & unmerged deletes
    discard_file_changes_sync(repo_str.clone(), "app.txt".into()).unwrap();
    let summary = checkout_ref_sync(repo_str.clone(), "main".into()).unwrap();
    assert_eq!(summary.head_branch.as_deref(), Some("main"));

    // Merged branch (branch/at-base) deletes cleanly with force = false
    delete_branch_sync(repo_str.clone(), "branch/at-base".into(), false).unwrap();

    // Unmerged branch delete fails without force, succeeds with force
    assert!(matches!(
        delete_branch_sync(repo_str.clone(), "feat/ui".into(), false),
        Err(AppError::GitError(_))
    ));
    delete_branch_sync(repo_str.clone(), "feat/ui".into(), true).unwrap();

    // Checkout tag & OID (detached HEAD)
    let tag_sum = checkout_ref_sync(repo_str.clone(), "refs/tags/v0.2.0".into()).unwrap();
    assert!(tag_sum
        .head_branch
        .as_deref()
        .is_some_and(|b| b.starts_with("HEAD@")));

    let oid_sum = checkout_ref_sync(repo_str.clone(), c1.short_oid.clone()).unwrap();
    assert_eq!(oid_sum.head_branch, Some(format!("HEAD@{}", c1.short_oid)));

    // Switch back to main and test stash save -> apply (keeps stash) -> drop -> save -> pop (removes stash)
    checkout_ref_sync(repo_str.clone(), "main".into()).unwrap();
    assert!(matches!(
        stash_save_sync(repo_str.clone(), None, false),
        Err(AppError::GitError(_))
    ));
    fs::write(guard.path.join("app.txt"), "v1-stashed\n").unwrap();
    fs::write(guard.path.join("scratch.txt"), "wip\n").unwrap();
    let st = stash_save_sync(repo_str.clone(), Some("WIP main".into()), true).unwrap();
    assert!(st.files.is_empty());
    assert!(!guard.path.join("scratch.txt").exists());
    assert_eq!(
        fs::read_to_string(guard.path.join("app.txt")).unwrap(),
        "v1\n"
    );

    let st = stash_apply_sync(repo_str.clone(), 0, false).unwrap();
    assert!(st.files.iter().any(|f| f.path == "scratch.txt"));
    assert_eq!(
        fs::read_to_string(guard.path.join("app.txt")).unwrap(),
        "v1-stashed\n"
    );
    let snap = get_graph_snapshot_sync(repo_str.clone(), 20).unwrap();
    assert_eq!(
        snap.refs
            .iter()
            .filter(|r| r.kind == RefKind::Stash)
            .count(),
        1
    );

    stash_drop_sync(repo_str.clone(), 0).unwrap();
    let snap = get_graph_snapshot_sync(repo_str.clone(), 20).unwrap();
    assert_eq!(
        snap.refs
            .iter()
            .filter(|r| r.kind == RefKind::Stash)
            .count(),
        0
    );

    // Save again and pop
    stash_save_sync(repo_str.clone(), None, true).unwrap();
    let st = stash_apply_sync(repo_str.clone(), 0, true).unwrap();
    assert!(st.files.iter().any(|f| f.path == "scratch.txt"));
    let snap = get_graph_snapshot_sync(repo_str.clone(), 20).unwrap();
    assert_eq!(
        snap.refs
            .iter()
            .filter(|r| r.kind == RefKind::Stash)
            .count(),
        0
    );

    // Dropping missing stash errors
    assert!(matches!(
        stash_drop_sync(repo_str, 5),
        Err(AppError::InvalidRevision(_))
    ));
}

#[test]
fn remote_fetch_pull_push_and_remote_branch_checkout_with_ahead_behind() {
    let ws = TempDirGuard::new("remote-sync");
    let bare_path = ws.path.join("upstream.git");
    init_bare_remote(&bare_path);

    // Clone A: initial repo pushed to bare remote
    let repo_a_path = ws.path.join("repo-a");
    init_unborn_repo(&repo_a_path);
    let repo_a = repo_a_path.to_string_lossy().into_owned();
    let status = git_command()
        .args(["remote", "add", "origin", &bare_path.to_string_lossy()])
        .current_dir(&repo_a_path)
        .status()
        .unwrap();
    assert!(status.success());

    fs::write(repo_a_path.join("shared.txt"), "base\n").unwrap();
    stage_all_sync(repo_a.clone()).unwrap();
    create_commit_sync(repo_a.clone(), "chore: init".into(), false).unwrap();

    // First push sets upstream automatically (-u origin HEAD)
    let push_res = git_push_sync(repo_a.clone()).expect("initial push with -u");
    assert_eq!(push_res.action, "push");
    assert_eq!(push_res.ahead, 0);
    assert_eq!(push_res.behind, 0);

    // Clone B from bare remote
    let clones_dir = ws.path.join("clones");
    fs::create_dir_all(&clones_dir).unwrap();
    let clone_b_summary = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: clones_dir.to_string_lossy().into_owned(),
        folder_name: Some("repo-b".into()),
    })
    .unwrap();
    let repo_b = clone_b_summary.path.clone();
    configure_repo_identity(Path::new(&repo_b));

    // Clone A makes 1 local commit -> ahead = 1, behind = 0
    fs::write(repo_a_path.join("a.txt"), "from A\n").unwrap();
    stage_all_sync(repo_a.clone()).unwrap();
    create_commit_sync(repo_a.clone(), "feat: from A".into(), false).unwrap();

    let st_a = get_working_tree_status_sync(repo_a.clone()).unwrap();
    assert_eq!(st_a.ahead, 1);
    assert_eq!(st_a.behind, 0);
    assert_eq!(st_a.remote_name.as_deref(), Some("origin"));
    assert!(st_a.remote_url.is_some());

    // Push from A -> ahead = 0
    let push_res = git_push_sync(repo_a.clone()).unwrap();
    assert_eq!(push_res.ahead, 0);
    assert_eq!(push_res.behind, 0);

    // Clone B fetches -> behind = 1, then pulls -> behind = 0
    let fetch_b = git_fetch_sync(repo_b.clone()).unwrap();
    assert_eq!(fetch_b.ahead, 0);
    assert_eq!(fetch_b.behind, 1);

    let pull_b = git_pull_sync(repo_b.clone()).unwrap();
    assert_eq!(pull_b.ahead, 0);
    assert_eq!(pull_b.behind, 0);
    assert!(Path::new(&repo_b).join("a.txt").exists());

    // Clone B creates a new branch, commits, and pushes it
    create_branch_sync(repo_b.clone(), "feat/remote-work".into(), None, true).unwrap();
    fs::write(Path::new(&repo_b).join("b.txt"), "from B\n").unwrap();
    stage_all_sync(repo_b.clone()).unwrap();
    create_commit_sync(repo_b.clone(), "feat: from B".into(), false).unwrap();
    git_push_sync(repo_b.clone()).unwrap();

    // Clone A fetches and checks out refs/remotes/origin/feat/remote-work -> creates local tracking branch
    git_fetch_sync(repo_a.clone()).unwrap();
    let co_remote = checkout_ref_sync(
        repo_a.clone(),
        "refs/remotes/origin/feat/remote-work".into(),
    )
    .unwrap();
    assert_eq!(co_remote.head_branch.as_deref(), Some("feat/remote-work"));
    assert!(repo_a_path.join("b.txt").exists());

    // Second checkout of same remote ref switches cleanly to existing local branch
    checkout_ref_sync(repo_a.clone(), "main".into()).unwrap();
    let co_remote_again = checkout_ref_sync(
        repo_a.clone(),
        "refs/remotes/origin/feat/remote-work".into(),
    )
    .unwrap();
    assert_eq!(
        co_remote_again.head_branch.as_deref(),
        Some("feat/remote-work")
    );

    // Diverged pull (--ff-only) rejects cleanly
    fs::write(repo_a_path.join("diverge_a.txt"), "A\n").unwrap();
    stage_all_sync(repo_a.clone()).unwrap();
    create_commit_sync(repo_a.clone(), "feat: diverge A".into(), false).unwrap();

    fs::write(Path::new(&repo_b).join("diverge_b.txt"), "B\n").unwrap();
    stage_all_sync(repo_b.clone()).unwrap();
    create_commit_sync(repo_b.clone(), "feat: diverge B".into(), false).unwrap();
    git_push_sync(repo_b).unwrap();

    let ff_fail = git_pull_sync(repo_a);
    assert!(matches!(ff_fail, Err(AppError::GitError(_))));
}

#[test]
fn worktree_list_safety_guards_remove_and_cleanup_work_end_to_end() {
    let ws = TempDirGuard::new("wt-cleanup");
    let main_path = ws.path.join("main-repo");
    init_unborn_repo(&main_path);
    let main_str = main_path.to_string_lossy().into_owned();

    fs::write(main_path.join("README.md"), "base\n").unwrap();
    stage_all_sync(main_str.clone()).unwrap();
    create_commit_sync(main_str.clone(), "chore: base".into(), false).unwrap();

    // 1. Create branches for worktrees:
    //    - wt-merged: points to main (is_merged = true)
    //    - wt-unmerged: extra commit (is_merged = false)
    //    - wt-dirty: extra commit + uncommitted file (is_dirty = true)
    //    - wt-prunable: deleted from disk (is_prunable = true)
    //    - wt-current: opened as repo_path to verify is_current guard
    let merged_wt_path = ws.path.join("wt-merged");
    let unmerged_wt_path = ws.path.join("wt-unmerged");
    let dirty_wt_path = ws.path.join("wt-dirty");
    let prunable_wt_path = ws.path.join("wt-prunable");
    let current_wt_path = ws.path.join("wt-current");

    for (wt_path, branch) in [
        (&merged_wt_path, "feat/wt-merged"),
        (&unmerged_wt_path, "feat/wt-unmerged"),
        (&dirty_wt_path, "feat/wt-dirty"),
        (&prunable_wt_path, "feat/wt-prunable"),
        (&current_wt_path, "feat/wt-current"),
    ] {
        let status = git_command()
            .args([
                "worktree",
                "add",
                "-b",
                branch,
                &wt_path.to_string_lossy(),
                "main",
            ])
            .current_dir(&main_path)
            .status()
            .unwrap();
        assert!(status.success(), "failed to add worktree {branch}");
        configure_repo_identity(wt_path);
    }

    // Add an unmerged commit inside wt-unmerged
    let unmerged_str = unmerged_wt_path.to_string_lossy().into_owned();
    fs::write(unmerged_wt_path.join("unmerged.txt"), "wip\n").unwrap();
    stage_all_sync(unmerged_str.clone()).unwrap();
    create_commit_sync(unmerged_str.clone(), "feat: unmerged work".into(), false).unwrap();

    // Add an unmerged commit + dirty untracked file inside wt-dirty
    let dirty_str = dirty_wt_path.to_string_lossy().into_owned();
    fs::write(dirty_wt_path.join("dirty_committed.txt"), "c\n").unwrap();
    stage_all_sync(dirty_str.clone()).unwrap();
    create_commit_sync(dirty_str.clone(), "feat: dirty base".into(), false).unwrap();
    fs::write(dirty_wt_path.join("dirty_untracked.txt"), "dirty\n").unwrap();

    // Remove wt-prunable directory from disk directly to make it prunable
    fs::remove_dir_all(&prunable_wt_path).unwrap();

    // Inspect worktrees from main repo
    let entries = list_worktrees_sync(main_str.clone()).expect("list worktrees from main");
    assert_eq!(entries.len(), 6);

    let main_entry = entries.iter().find(|e| e.name == "main-repo").unwrap();
    assert!(main_entry.is_main);
    assert!(main_entry.is_current);
    assert!(!main_entry.can_delete);
    assert_eq!(main_entry.branch.as_deref(), Some("main"));

    let merged_entry = entries.iter().find(|e| e.name == "wt-merged").unwrap();
    assert!(!merged_entry.is_main);
    assert!(!merged_entry.is_current);
    assert!(!merged_entry.is_dirty);
    assert!(merged_entry.is_merged);
    assert!(!merged_entry.is_prunable);
    assert!(merged_entry.can_delete);

    let unmerged_entry = entries.iter().find(|e| e.name == "wt-unmerged").unwrap();
    assert!(!unmerged_entry.is_dirty);
    assert!(!unmerged_entry.is_merged);
    assert!(unmerged_entry.can_delete);

    let dirty_entry = entries.iter().find(|e| e.name == "wt-dirty").unwrap();
    assert!(dirty_entry.is_dirty);
    assert!(dirty_entry.can_delete);

    let prunable_entry = entries.iter().find(|e| e.name == "wt-prunable").unwrap();
    assert!(prunable_entry.is_prunable);
    assert!(prunable_entry.can_delete);

    // Inspect from wt-current: main is is_main=true/is_current=false, wt-current is is_main=false/is_current=true
    let current_str = current_wt_path.to_string_lossy().into_owned();
    let entries_from_linked = list_worktrees_sync(current_str.clone()).expect("list from linked");
    let main_from_linked = entries_from_linked
        .iter()
        .find(|e| e.name == "main-repo")
        .unwrap();
    assert!(main_from_linked.is_main);
    assert!(!main_from_linked.is_current);
    assert!(!main_from_linked.can_delete);

    let cur_from_linked = entries_from_linked
        .iter()
        .find(|e| e.name == "wt-current")
        .unwrap();
    assert!(!cur_from_linked.is_main);
    assert!(cur_from_linked.is_current);
    assert!(!cur_from_linked.can_delete);

    // Safety guard: remove_worktree refuses main & current even with force=true
    assert!(matches!(
        remove_worktree_sync(current_str.clone(), main_entry.path.clone(), true, true),
        Err(AppError::GitError(_))
    ));
    assert!(matches!(
        remove_worktree_sync(
            current_str.clone(),
            cur_from_linked.path.clone(),
            true,
            true
        ),
        Err(AppError::GitError(_))
    ));
    assert!(main_path.exists());
    assert!(current_wt_path.exists());

    // Safety guard: dirty worktree rejected when force=false
    assert!(matches!(
        remove_worktree_sync(main_str.clone(), dirty_entry.path.clone(), false, false),
        Err(AppError::GitError(_))
    ));
    assert!(dirty_wt_path.exists());

    // Unmerged clean worktree with force=false, delete_branch=true removes dir but skips unmerged branch
    let unmerged_res =
        remove_worktree_sync(main_str.clone(), unmerged_entry.path.clone(), false, true)
            .expect("remove unmerged wt");
    assert_eq!(
        unmerged_res.removed_paths,
        vec![unmerged_entry.path.clone()]
    );
    assert!(unmerged_res.deleted_branches.is_empty());
    assert_eq!(
        unmerged_res.skipped,
        vec!["branch:feat/wt-unmerged".to_string()]
    );
    assert!(!unmerged_wt_path.exists());

    // Batch cleanup with prune_only=true removes only prunable metadata
    let prune_res = cleanup_worktrees_sync(CleanupWorktreesRequest {
        repo_path: main_str.clone(),
        worktree_paths: vec![],
        prune_only: true,
        force: false,
        delete_branches: false,
    })
    .expect("prune only");
    assert_eq!(prune_res.pruned_count, 1);
    assert!(prune_res.removed_paths.is_empty());

    // Batch cleanup from wt-current attempting to delete main, current, dirty, merged, and nonexistent
    let batch_res = cleanup_worktrees_sync(CleanupWorktreesRequest {
        repo_path: current_str.clone(),
        worktree_paths: vec![
            main_entry.path.clone(),
            cur_from_linked.path.clone(),
            dirty_entry.path.clone(),
            merged_entry.path.clone(),
            ws.path.join("missing-wt").to_string_lossy().into_owned(),
        ],
        prune_only: false,
        force: false,
        delete_branches: true,
    })
    .expect("batch cleanup");

    assert_eq!(batch_res.removed_paths, vec![merged_entry.path.clone()]);
    assert_eq!(
        batch_res.deleted_branches,
        vec!["feat/wt-merged".to_string()]
    );
    assert!(batch_res.skipped.contains(&main_entry.path));
    assert!(batch_res.skipped.contains(&cur_from_linked.path));
    assert!(batch_res.skipped.contains(&dirty_entry.path));
    assert!(main_path.exists());
    assert!(current_wt_path.exists());
    assert!(dirty_wt_path.exists());
    assert!(!merged_wt_path.exists());

    // Finally force-remove the dirty worktree and its unmerged branch
    let force_res = remove_worktree_sync(main_str, dirty_entry.path.clone(), true, true)
        .expect("force remove dirty");
    assert_eq!(force_res.removed_paths, vec![dirty_entry.path.clone()]);
    assert_eq!(
        force_res.deleted_branches,
        vec!["feat/wt-dirty".to_string()]
    );
    assert!(!dirty_wt_path.exists());
}

#[test]
fn repo_cleanup_scan_and_delete_enforces_protection_guards_and_handles_merged_gone_stale() {
    use crate::contracts::{
        BranchCleanupCategory, BranchProtectionReason, DefaultBranchSource,
        DeleteLocalBranchesRequest, ProtectionRuleSource,
    };

    let ws = TempDirGuard::new("repo-cleanup-full");
    let bare_path = ws.path.join("origin.git");
    init_bare_remote(&bare_path);

    let repo_path = ws.path.join("workspace");
    let repo_str = repo_path.to_string_lossy().into_owned();
    init_unborn_repo(&repo_path);

    fs::write(repo_path.join("README.md"), "# Cleanup Test\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "chore: init".into(), false).unwrap();

    assert!(git_command()
        .args(["remote", "add", "origin", &bare_path.to_string_lossy()])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());
    assert!(git_command()
        .args(["push", "-u", "origin", "main"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());
    assert!(git_command()
        .args(["remote", "set-head", "origin", "main"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Protected branches by fallback defaults: develop, release/v1.0
    create_branch_sync(repo_str.clone(), "develop".into(), None, false).unwrap();
    create_branch_sync(repo_str.clone(), "release/v1.0".into(), None, false).unwrap();

    // Merged branch (clean, safe to delete with -d)
    create_branch_sync(repo_str.clone(), "feat/merged-clean".into(), None, false).unwrap();

    // Active worktree branch (merged into main, but checked out in linked worktree -> protected)
    let active_wt = ws.path.join("wt-active");
    assert!(git_command()
        .args([
            "worktree",
            "add",
            "-b",
            "feat/active-wt-branch",
            &active_wt.to_string_lossy(),
            "main",
        ])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Linked worktree on a protected branch pattern (`release/v2.0`) to verify worktree.rs guard
    let protected_wt = ws.path.join("wt-release");
    assert!(git_command()
        .args([
            "worktree",
            "add",
            "-b",
            "release/v2.0",
            &protected_wt.to_string_lossy(),
            "main",
        ])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Gone branch (simulates squash-merge on remote: pushed, remote branch deleted, fetched with --prune)
    create_branch_sync(repo_str.clone(), "feat/squashed-gone".into(), None, true).unwrap();
    fs::write(repo_path.join("squash.txt"), "squash payload\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "feat: squash commit".into(), false).unwrap();
    assert!(git_command()
        .args(["push", "-u", "origin", "feat/squashed-gone"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Also push a branch that will become a stale remote ref (deleted on bare remote without local prune)
    create_branch_sync(
        repo_str.clone(),
        "feat/remote-stale-only".into(),
        None,
        false,
    )
    .unwrap();
    assert!(git_command()
        .args(["push", "origin", "feat/remote-stale-only"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());
    delete_branch_sync(repo_str.clone(), "feat/remote-stale-only".into(), true).unwrap();

    // Switch back to main
    checkout_ref_sync(repo_str.clone(), "main".into()).unwrap();

    // Delete feat/squashed-gone on bare remote and prune so local sees `[gone]`
    assert!(git_command()
        .args(["branch", "-D", "feat/squashed-gone"])
        .current_dir(&bare_path)
        .status()
        .unwrap()
        .success());
    assert!(git_command()
        .args(["fetch", "--prune", "origin"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Now delete feat/remote-stale-only on bare remote WITHOUT fetching so dry-run detects it
    assert!(git_command()
        .args(["branch", "-D", "feat/remote-stale-only"])
        .current_dir(&bare_path)
        .status()
        .unwrap()
        .success());

    // Stale branch (committed > 30 days ago, unmerged)
    create_branch_sync(repo_str.clone(), "feat/stale-old".into(), None, true).unwrap();
    fs::write(repo_path.join("old.txt"), "old work\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    assert!(git_command()
        .args(["commit", "-m", "wip: old commit"])
        .env("GIT_AUTHOR_DATE", "2024-01-15T12:00:00Z")
        .env("GIT_COMMITTER_DATE", "2024-01-15T12:00:00Z")
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());
    checkout_ref_sync(repo_str.clone(), "main".into()).unwrap();

    // 1. Scan repository cleanup candidates
    let scan = scan_repo_cleanup_sync(repo_str.clone(), Some(30)).expect("scan cleanup");
    assert_eq!(scan.protection.default_branch.as_deref(), Some("main"));
    assert_eq!(
        scan.protection.default_branch_source,
        DefaultBranchSource::OriginHead
    );
    assert_eq!(
        scan.protection.protection_source,
        ProtectionRuleSource::FallbackDefaults
    );
    assert!(scan.protection.fallback_notice.is_some());

    let find_branch = |name: &str| {
        scan.branches
            .iter()
            .find(|b| b.name == name)
            .unwrap_or_else(|| panic!("missing branch {name}"))
    };

    let b_main = find_branch("main");
    assert!(!b_main.can_delete);
    assert!(!b_main.default_selected);
    assert_eq!(b_main.category, BranchCleanupCategory::Protected);
    assert!(b_main
        .protection_reasons
        .contains(&BranchProtectionReason::CurrentHead));
    assert!(b_main
        .protection_reasons
        .contains(&BranchProtectionReason::DefaultBranch));
    assert!(b_main
        .protection_reasons
        .contains(&BranchProtectionReason::ProtectedRule));

    let b_dev = find_branch("develop");
    assert!(!b_dev.can_delete);
    assert!(b_dev
        .protection_reasons
        .contains(&BranchProtectionReason::ProtectedRule));

    let b_rel = find_branch("release/v1.0");
    assert!(!b_rel.can_delete);
    assert!(b_rel
        .protection_reasons
        .contains(&BranchProtectionReason::ProtectedRule));

    let b_wt = find_branch("feat/active-wt-branch");
    assert!(!b_wt.can_delete);
    assert!(b_wt.in_worktree);
    assert!(b_wt
        .protection_reasons
        .contains(&BranchProtectionReason::ActiveWorktree));

    let b_merged = find_branch("feat/merged-clean");
    assert!(b_merged.can_delete);
    assert!(b_merged.default_selected);
    assert_eq!(b_merged.category, BranchCleanupCategory::Merged);

    let b_gone = find_branch("feat/squashed-gone");
    assert!(b_gone.can_delete);
    assert!(b_gone.is_gone);
    assert!(!b_gone.is_merged);
    assert!(b_gone.default_selected);
    assert_eq!(b_gone.category, BranchCleanupCategory::Gone);

    let b_stale = find_branch("feat/stale-old");
    assert!(b_stale.can_delete);
    assert!(b_stale.is_stale);
    assert!(!b_stale.default_selected);
    assert_eq!(b_stale.category, BranchCleanupCategory::Stale);

    assert_eq!(scan.stale_remote_refs.len(), 1);
    assert_eq!(
        scan.stale_remote_refs[0].ref_name,
        "origin/feat/remote-stale-only"
    );

    // 2. Attempt batch delete including ALL protected branches + injection flags EVEN WITH force=true
    let del_res = delete_local_branches_sync(DeleteLocalBranchesRequest {
        repo_path: repo_str.clone(),
        branch_names: vec![
            "main".into(),
            "develop".into(),
            "release/v1.0".into(),
            "feat/active-wt-branch".into(),
            "-D".into(),
            "HEAD".into(),
            "feat/merged-clean".into(),
            "feat/squashed-gone".into(),
        ],
        force_gone: true,
        force_unmerged: true,
    })
    .expect("delete local branches");

    assert_eq!(
        del_res.deleted,
        vec![
            "feat/merged-clean".to_string(),
            "feat/squashed-gone".to_string()
        ]
    );
    let skipped_targets: Vec<&str> = del_res.skipped.iter().map(|s| s.target.as_str()).collect();
    for protected_name in [
        "main",
        "develop",
        "release/v1.0",
        "feat/active-wt-branch",
        "-D",
        "HEAD",
    ] {
        assert!(
            skipped_targets.contains(&protected_name),
            "expected {protected_name} to be rejected in skipped: {:?}",
            del_res.skipped
        );
    }

    // Verify protected branches still exist in git
    let repo_after = Repository::open(&repo_path).expect("reopen repo");
    for must_exist in ["main", "develop", "release/v1.0", "feat/active-wt-branch"] {
        assert!(
            repo_after
                .find_branch(must_exist, git2::BranchType::Local)
                .is_ok(),
            "protected branch {must_exist} must never be deleted"
        );
    }
    assert!(repo_after
        .find_branch("feat/merged-clean", git2::BranchType::Local)
        .is_err());
    assert!(repo_after
        .find_branch("feat/squashed-gone", git2::BranchType::Local)
        .is_err());

    // 3. Stale unmerged branch refuses deletion when force_unmerged=false, succeeds when true
    let stale_skip = delete_local_branches_sync(DeleteLocalBranchesRequest {
        repo_path: repo_str.clone(),
        branch_names: vec!["feat/stale-old".into()],
        force_gone: true,
        force_unmerged: false,
    })
    .expect("stale without force");
    assert!(stale_skip.deleted.is_empty());
    assert_eq!(stale_skip.skipped.len(), 1);

    let stale_del = delete_local_branches_sync(DeleteLocalBranchesRequest {
        repo_path: repo_str.clone(),
        branch_names: vec!["feat/stale-old".into()],
        force_gone: false,
        force_unmerged: true,
    })
    .expect("stale with force");
    assert_eq!(stale_del.deleted, vec!["feat/stale-old".to_string()]);

    // 4. Prune remote tracking refs removes stale origin/feat/remote-stale-only
    let prune_res =
        prune_remote_refs_sync(repo_str.clone(), Some("origin".into())).expect("prune remote refs");
    assert_eq!(prune_res.pruned_count, 1);
    assert_eq!(
        prune_res.pruned_refs,
        vec!["origin/feat/remote-stale-only".to_string()]
    );

    // 5. Removing worktree on a protected branch (`release/v2.0`) with delete_branch=true must STILL keep `release/v2.0`
    let wt_remove = remove_worktree_sync(
        repo_str.clone(),
        protected_wt.to_string_lossy().into_owned(),
        true,
        true,
    )
    .expect("remove protected-branch worktree");
    assert_eq!(wt_remove.removed_paths.len(), 1);
    assert!(wt_remove.deleted_branches.is_empty());
    assert_eq!(wt_remove.skipped, vec!["branch:release/v2.0".to_string()]);
    let repo_final = Repository::open(&repo_path).expect("reopen final");
    assert!(repo_final
        .find_branch("release/v2.0", git2::BranchType::Local)
        .is_ok());
}

#[test]
fn drop_stashes_drops_in_descending_order_and_checks_oid() {
    use crate::contracts::{DropStashesRequest, StashDropTarget};

    let ws = TempDirGuard::new("drop-stashes-order");
    let repo_path = ws.path.join("repo");
    let repo_str = repo_path.to_string_lossy().into_owned();
    init_unborn_repo(&repo_path);

    fs::write(repo_path.join("file.txt"), "base\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "chore: init".into(), false).unwrap();

    for label in ["stash-A", "stash-B", "stash-C"] {
        fs::write(repo_path.join("file.txt"), format!("{label}\n")).unwrap();
        stash_save_sync(repo_str.clone(), Some(label.into()), false).expect("save stash");
    }

    let scan_before = scan_repo_cleanup_sync(repo_str.clone(), Some(30)).expect("scan stashes");
    assert_eq!(scan_before.stashes.len(), 3);
    // Index 0 = stash-C (newest), 1 = stash-B, 2 = stash-A (oldest)
    assert!(scan_before.stashes[0].message.contains("stash-C"));
    assert!(scan_before.stashes[1].message.contains("stash-B"));
    assert!(scan_before.stashes[2].message.contains("stash-A"));

    // OID mismatch guard skips dropping
    let mismatch_res = drop_stashes_sync(DropStashesRequest {
        repo_path: repo_str.clone(),
        targets: vec![StashDropTarget {
            index: 0,
            expected_oid: Some("0000000000000000000000000000000000000000".into()),
        }],
    })
    .expect("mismatch drop");
    assert!(mismatch_res.dropped_indices.is_empty());
    assert_eq!(mismatch_res.skipped.len(), 1);

    // Pass indices [0, 2] in ASCENDING order + duplicate 2 + invalid 99;
    // backend must drop index 2 first, then index 0, preserving stash-B.
    let drop_res = drop_stashes_sync(DropStashesRequest {
        repo_path: repo_str.clone(),
        targets: vec![
            StashDropTarget {
                index: 0,
                expected_oid: Some(scan_before.stashes[0].oid.clone()),
            },
            StashDropTarget {
                index: 2,
                expected_oid: Some(scan_before.stashes[2].oid.clone()),
            },
            StashDropTarget {
                index: 2,
                expected_oid: Some(scan_before.stashes[2].oid.clone()),
            },
            StashDropTarget {
                index: 99,
                expected_oid: None,
            },
        ],
    })
    .expect("drop stashes");

    assert_eq!(drop_res.dropped_indices, vec![0, 2]);
    assert_eq!(drop_res.skipped.len(), 1);
    assert_eq!(drop_res.skipped[0].target, "stash@{99}");

    let scan_after = scan_repo_cleanup_sync(repo_str, Some(30)).expect("scan after drop");
    assert_eq!(scan_after.stashes.len(), 1);
    assert!(
        scan_after.stashes[0].message.contains("stash-B"),
        "expected only stash-B to survive, got: {}",
        scan_after.stashes[0].message
    );
}

#[test]
fn repo_cleanup_scan_handles_400_branches_quickly() {
    use std::io::Write;
    use std::process::Stdio;

    let ws = TempDirGuard::new("cleanup-400-branches");
    let repo_path = ws.path.join("large-branches");
    let repo_str = repo_path.to_string_lossy().into_owned();
    init_unborn_repo(&repo_path);

    fs::write(repo_path.join("README.md"), "# 400 Branches\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "chore: init".into(), false).unwrap();

    let head_oid = Repository::open(&repo_path)
        .unwrap()
        .head()
        .unwrap()
        .peel_to_commit()
        .unwrap()
        .id()
        .to_string();

    let mut update_ref = git_command()
        .args(["update-ref", "--stdin"])
        .current_dir(&repo_path)
        .stdin(Stdio::piped())
        .spawn()
        .expect("spawn update-ref");
    {
        let stdin = update_ref.stdin.as_mut().expect("stdin");
        for i in 0..400 {
            writeln!(stdin, "create refs/heads/feat/bulk-{i:04} {head_oid}").unwrap();
        }
    }
    assert!(update_ref.wait().unwrap().success());

    let started = std::time::Instant::now();
    let scan = scan_repo_cleanup_sync(repo_str, Some(30)).expect("scan 400 branches");
    let elapsed = started.elapsed();

    assert_eq!(scan.branches.len(), 401);
    assert_eq!(
        scan.branches
            .iter()
            .filter(|b| b.default_selected && b.can_delete)
            .count(),
        400
    );
    assert!(
        elapsed.as_secs() < 5,
        "400-branch scan should stay fast, took {:?}",
        elapsed
    );
}

#[test]
fn delete_local_branches_deletes_default_merged_branch_while_checked_out_on_older_feature() {
    use crate::contracts::DeleteLocalBranchesRequest;

    let ws = TempDirGuard::new("cleanup-older-head-merged");
    let repo_path = ws.path.join("repo");
    let repo_str = repo_path.to_string_lossy().into_owned();
    init_unborn_repo(&repo_path);

    // Base commit on main
    fs::write(repo_path.join("base.txt"), "base\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "chore: base".into(), false).unwrap();

    // Branch off an older feature branch (will remain behind main)
    create_branch_sync(repo_str.clone(), "feat/older-work".into(), None, false).unwrap();

    // Create a newer branch, commit, and merge it into main
    create_branch_sync(repo_str.clone(), "feat/merged-after".into(), None, true).unwrap();
    fs::write(repo_path.join("merged.txt"), "merged feature\n").unwrap();
    stage_all_sync(repo_str.clone()).unwrap();
    create_commit_sync(repo_str.clone(), "feat: merged work".into(), false).unwrap();

    checkout_ref_sync(repo_str.clone(), "main".into()).unwrap();
    assert!(git_command()
        .args(["merge", "--no-ff", "-m", "merge feat", "feat/merged-after"])
        .current_dir(&repo_path)
        .status()
        .unwrap()
        .success());

    // Now checkout the older feature branch (so HEAD does NOT contain feat/merged-after)
    checkout_ref_sync(repo_str.clone(), "feat/older-work".into()).unwrap();

    // Deleting feat/merged-after with force_gone=false, force_unmerged=false must succeed
    // because it is merged into default branch `main`, while HEAD (`feat/older-work`) & `main` stay protected.
    let res = delete_local_branches_sync(DeleteLocalBranchesRequest {
        repo_path: repo_str.clone(),
        branch_names: vec![
            "feat/merged-after".into(),
            "feat/older-work".into(),
            "main".into(),
        ],
        force_gone: false,
        force_unmerged: false,
    })
    .expect("delete merged while on older feature");

    assert_eq!(res.deleted, vec!["feat/merged-after".to_string()]);
    assert_eq!(res.skipped.len(), 2);

    let repo_after = Repository::open(&repo_path).expect("reopen repo");
    assert!(repo_after
        .find_branch("feat/merged-after", git2::BranchType::Local)
        .is_err());
    assert!(repo_after
        .find_branch("feat/older-work", git2::BranchType::Local)
        .is_ok());
    assert!(repo_after
        .find_branch("main", git2::BranchType::Local)
        .is_ok());
}

#[test]
fn auto_fetch_updates_remote_refs_only_and_respects_exclusions_and_busy_sync() {
    use super::auto_fetch::{auto_fetch_sync, sync_lock};
    let ws = TempDirGuard::new("auto-fetch");
    let remote = ws.path.join("shared.git");
    init_bare_remote(&remote);
    let writer = ws.path.join("writer");
    init_unborn_repo(&writer);
    let git = |dir: &Path, args: &[&str]| {
        let out = git_command().current_dir(dir).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    assert!(auto_fetch_sync(writer.to_str().unwrap()).unwrap().is_none());
    fs::write(writer.join("tracked"), "initial").unwrap();
    git(&writer, &["add", "tracked"]);
    git(&writer, &["commit", "-m", "initial"]);
    git(&writer, &["push", remote.to_str().unwrap(), "main"]);
    let reader = ws.path.join("reader");
    git(&ws.path, &["clone", remote.to_str().unwrap(), "reader"]);
    let path = reader.to_str().unwrap();
    git(
        &reader,
        &["remote", "add", "second", remote.to_str().unwrap()],
    );
    git(
        &reader,
        &["remote", "add", "excluded", remote.to_str().unwrap()],
    );
    git(
        &reader,
        &["config", "remote.excluded.skipDefaultUpdate", "true"],
    );
    git(
        &reader,
        &["remote", "add", "custom", remote.to_str().unwrap()],
    );
    git(
        &reader,
        &[
            "config",
            "remote.custom.fetch",
            "+refs/heads/main:refs/heads/local-only",
        ],
    );
    fs::write(reader.join("tracked"), "staged").unwrap();
    git(&reader, &["add", "tracked"]);
    fs::write(reader.join("tracked"), "in progress").unwrap();
    let head = git(&reader, &["rev-parse", "HEAD"]);
    let index = git(&reader, &["write-tree"]);
    fs::write(writer.join("new"), "incoming").unwrap();
    git(&writer, &["add", "new"]);
    git(&writer, &["commit", "-m", "incoming"]);
    git(&writer, &["push", remote.to_str().unwrap(), "main"]);
    let lock = sync_lock(&git2::Repository::open(&reader).unwrap()).unwrap();
    let guard = lock.lock().unwrap();
    assert!(auto_fetch_sync(path).unwrap().is_none());
    drop(guard);
    let result = auto_fetch_sync(path).unwrap().unwrap();
    assert_eq!((result.ahead, result.behind), (0, 1));
    let incoming = git(&writer, &["rev-parse", "HEAD"]);
    for name in ["origin/main", "second/main"] {
        assert_eq!(git(&reader, &["rev-parse", name]), incoming);
    }
    assert!(git(&reader, &["branch", "-r", "--list", "excluded/*"]).is_empty());
    assert!(git(&reader, &["branch", "--list", "local-only"]).is_empty());
    assert_eq!(git(&reader, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&reader, &["write-tree"]), index);
    assert_eq!(
        fs::read_to_string(reader.join("tracked")).unwrap(),
        "in progress"
    );
    assert!(!reader.join("new").exists());
    let snapshot = get_graph_snapshot_sync(path.into(), 100).unwrap();
    assert!(snapshot.commits.iter().any(|c| c.oid == incoming));
    assert_eq!(
        auto_fetch_sync(path).unwrap().unwrap().refs_fingerprint,
        result.refs_fingerprint
    );
}

#[test]
fn format_sync_summary_condenses_massive_pull_fetch_and_push_outputs() {
    use crate::features::repo_graph::branch_sync::{format_sync_summary, SyncActionKind};
    use crate::features::repo_graph::git_cmd::GitCmdOutput;

    // Massive pull diffstat with 200 file lines and trailing create/delete mode lines
    let mut massive_pull_stdout = String::from("Updating a1b2c3d..e4f5a6b\nFast-forward\n");
    for i in 0..200 {
        massive_pull_stdout.push_str(&format!(
            " src/module_{i:03}/file_{i:03}.rs | 12 ++++++----\n"
        ));
    }
    massive_pull_stdout.push_str(" 42 files changed, 1280 insertions(+), 340 deletions(-)\n");
    for i in 0..20 {
        massive_pull_stdout.push_str(&format!(" create mode 100644 src/new_{i:03}.rs\n"));
    }
    let summary = format_sync_summary(
        SyncActionKind::Pull,
        "Pull 完了: 最新を取得しました",
        &GitCmdOutput {
            stdout: massive_pull_stdout,
            stderr: "From https://alice:secret@github.com/org/repo\n".into(),
        },
    );
    assert_eq!(summary, "Pull 完了: 42件のファイルを更新 (+1280 -340)");
    assert!(!summary.contains('\n'));
    assert!(!summary.contains("secret"));

    // Pull with insertions only, deletions only, and mode-only (0/0)
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Pull,
            "Pull 完了",
            &GitCmdOutput {
                stdout: " a.txt | 7 +++++++\n 1 file changed, 7 insertions(+)\n".into(),
                stderr: String::new(),
            },
        ),
        "Pull 完了: 1件のファイルを更新 (+7 -0)"
    );
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Pull,
            "Pull 完了",
            &GitCmdOutput {
                stdout: " a.txt | 19 -------------------\n 3 files changed, 19 deletions(-)\n"
                    .into(),
                stderr: String::new(),
            },
        ),
        "Pull 完了: 3件のファイルを更新 (+0 -19)"
    );
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Pull,
            "Pull 完了",
            &GitCmdOutput {
                stdout: " 2 files changed, 0 insertions(+), 0 deletions(-)\n".into(),
                stderr: String::new(),
            },
        ),
        "Pull 完了: 2件のファイルを更新"
    );

    // Pull already up to date
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Pull,
            "Pull 完了",
            &GitCmdOutput {
                stdout: "Already up to date.\n".into(),
                stderr: "From https://token:s3cr3t@github.com/org/repo\n".into(),
            },
        ),
        "Pull 完了: すでに最新です (Already up to date)"
    );

    // Pull fast-forward without diffstat (--no-stat)
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Pull,
            "Pull 完了",
            &GitCmdOutput {
                stdout: "Updating 1111111..2222222\nFast-forward\n".into(),
                stderr: String::new(),
            },
        ),
        "Pull 完了: 最新へ更新しました (1111111..2222222)"
    );

    // Massive fetch stderr with 80 updated/new refs and 5 pruned refs
    let mut massive_fetch_stderr = String::from("From https://alice:s3cr3t@github.com/org/repo\n");
    for i in 0..80 {
        massive_fetch_stderr.push_str(&format!(
            " * [new branch]      feat/branch-{i:03} -> origin/feat/branch-{i:03}\n"
        ));
    }
    for i in 0..5 {
        massive_fetch_stderr.push_str(&format!(
            " - [deleted]         (none)     -> origin/old-{i:03}\n"
        ));
    }
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Fetch,
            "Fetch 完了: リモートは最新です",
            &GitCmdOutput {
                stdout: String::new(),
                stderr: massive_fetch_stderr,
            },
        ),
        "Fetch 完了: 80件の参照を更新・5件を削除しました"
    );
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Fetch,
            "Fetch 完了: リモートは最新です",
            &GitCmdOutput {
                stdout: String::new(),
                stderr: String::new(),
            },
        ),
        "Fetch 完了: リモートは最新です"
    );

    // Push up-to-date and GitHub PR banner with single ref update
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Push,
            "Push 完了",
            &GitCmdOutput {
                stdout: String::new(),
                stderr: "Everything up-to-date\n".into(),
            },
        ),
        "Push 完了: すでに最新です (Everything up-to-date)"
    );
    assert_eq!(
        format_sync_summary(
            SyncActionKind::Push,
            "Push 完了",
            &GitCmdOutput {
                stdout: String::new(),
                stderr: concat!(
                    "remote: \n",
                    "remote: Create a pull request for 'feat/pull-fix' on GitHub:\n",
                    "remote:   https://github.com/org/repo/pull/new/feat/pull-fix\n",
                    "To https://github.com/org/repo.git\n",
                    " * [new branch]      HEAD -> feat/pull-fix\n",
                )
                .into(),
            },
        ),
        "Push 完了: feat/pull-fix をリモートへ反映しました"
    );

    // Unexpected long output with credentials gets redacted, collapsed to 1 line, and bounded
    let long_weird = format!(
        "Notice from https://alice:s3cr3t@example.com/org/repo.git {}\nsecond line\nthird line",
        "x".repeat(200)
    );
    let bounded = format_sync_summary(
        SyncActionKind::Pull,
        "Pull 完了",
        &GitCmdOutput {
            stdout: long_weird,
            stderr: String::new(),
        },
    );
    assert!(!bounded.contains('\n'));
    assert!(!bounded.contains("s3cr3t"));
    assert!(bounded.contains("https://***@example.com/org/repo.git"));
    assert!(bounded.ends_with('…'));
    assert!(bounded.chars().count() <= 140);
}

#[test]
fn git_pull_with_many_changed_files_returns_concise_single_line_summary() {
    let ws = TempDirGuard::new("pull-massive-summary");
    let bare_path = ws.path.join("origin.git");
    init_bare_remote(&bare_path);

    let repo_a_path = ws.path.join("repo-a");
    init_unborn_repo(&repo_a_path);
    let repo_a = repo_a_path.to_string_lossy().into_owned();
    assert!(git_command()
        .args(["remote", "add", "origin", &bare_path.to_string_lossy()])
        .current_dir(&repo_a_path)
        .status()
        .unwrap()
        .success());

    fs::write(repo_a_path.join("README.md"), "# Seed\n").unwrap();
    stage_all_sync(repo_a.clone()).unwrap();
    create_commit_sync(repo_a.clone(), "chore: init".into(), false).unwrap();
    git_push_sync(repo_a.clone()).unwrap();

    let clones_dir = ws.path.join("clones");
    fs::create_dir_all(&clones_dir).unwrap();
    let clone_b = clone_repository_sync(CloneRequest {
        url: bare_path.to_string_lossy().into_owned(),
        destination_dir: clones_dir.to_string_lossy().into_owned(),
        folder_name: Some("repo-b".into()),
    })
    .unwrap();
    let repo_b = clone_b.path;

    // Push 40 newly added files from repo A
    for idx in 0..40 {
        fs::write(
            repo_a_path.join(format!("bulk_file_{idx:02}.txt")),
            format!("line for file {idx}\n"),
        )
        .unwrap();
    }
    stage_all_sync(repo_a.clone()).unwrap();
    create_commit_sync(repo_a.clone(), "feat: add 40 bulk files".into(), false).unwrap();
    git_push_sync(repo_a).unwrap();

    // Pull into repo B: summary must be concise single-line without raw file listing
    let pull_res = git_pull_sync(repo_b.clone()).unwrap();
    assert_eq!(pull_res.action, "pull");
    assert_eq!(pull_res.ahead, 0);
    assert_eq!(pull_res.behind, 0);
    assert!(!pull_res.summary.contains('\n'));
    assert_eq!(pull_res.summary, "Pull 完了: 40件のファイルを更新 (+40 -0)");
    assert!(!pull_res.summary.contains("bulk_file_00.txt"));
    assert!(!pull_res.summary.contains("bulk_file_39.txt"));

    // Subsequent pull when already up to date
    let up_to_date = git_pull_sync(repo_b).unwrap();
    assert_eq!(
        up_to_date.summary,
        "Pull 完了: すでに最新です (Already up to date)"
    );
}
