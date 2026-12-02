use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use git2::Repository;

use super::*;
use crate::contracts::{AppError, CloneRequest, FileChangeStatus, RefKind};
use crate::features::repo_graph::git_cmd::redact_url_credentials;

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
    let status = Command::new("git")
        .args(["symbolic-ref", "HEAD", "refs/heads/main"])
        .current_dir(path)
        .status()
        .expect("set bare HEAD to main");
    assert!(status.success());
}

fn init_unborn_repo(path: &Path) {
    Repository::init(path).expect("init repo");
    let status = Command::new("git")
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
    let status = Command::new("git")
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
    let status = Command::new("git")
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
        let status = Command::new("git")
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
