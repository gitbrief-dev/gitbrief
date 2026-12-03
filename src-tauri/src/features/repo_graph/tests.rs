use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use git2::{IndexAddOption, Oid, Repository, Signature};

use super::*;
use crate::contracts::{AppError, FileChangeStatus, RefKind};
use crate::features::repo_graph::dag::format_unix_utc;

static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempRepoGuard {
    path: PathBuf,
}

impl TempRepoGuard {
    fn new(prefix: &str) -> Self {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-repo-graph-test-{prefix}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self { path: dir }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for TempRepoGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn write_and_stage_bytes(repo: &Repository, rel_path: &str, bytes: &[u8]) {
    let workdir = repo.workdir().expect("repo has workdir");
    let full_path = workdir.join(rel_path);
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&full_path, bytes).expect("write test file");

    let mut index = repo.index().expect("open index");
    index
        .add_all(["*"], IndexAddOption::DEFAULT, None)
        .expect("stage files");
    index.write().expect("write index");
}

fn remove_and_stage(repo: &Repository, rel_path: &str) {
    let workdir = repo.workdir().expect("repo has workdir");
    let full_path = workdir.join(rel_path);
    if full_path.exists() {
        fs::remove_file(&full_path).expect("remove file");
    }
    let mut index = repo.index().expect("open index");
    index
        .remove_path(Path::new(rel_path))
        .expect("stage removal");
    index.write().expect("write index");
}

fn commit_index(
    repo: &Repository,
    message: &str,
    parents: &[&git2::Commit<'_>],
    timestamp_sec: i64,
) -> Oid {
    let mut index = repo.index().expect("open index");
    let tree_oid = index.write_tree().expect("write tree");
    let tree = repo.find_tree(tree_oid).expect("find tree");
    let time = git2::Time::new(timestamp_sec, 0);
    let sig = Signature::new("Test User", "test@gitbrief.dev", &time).expect("signature");
    repo.commit(Some("HEAD"), &sig, &sig, message, &tree, parents)
        .expect("create commit")
}

fn init_test_repo(guard: &TempRepoGuard) -> Repository {
    let repo = Repository::init(&guard.path).expect("init repo");
    {
        let mut config = repo.config().expect("open config");
        config.set_str("user.name", "Test User").expect("set name");
        config
            .set_str("user.email", "test@gitbrief.dev")
            .expect("set email");
    }
    repo
}

#[test]
fn open_repository_discovers_current_repo() {
    let summary = open_repository_sync(env!("CARGO_MANIFEST_DIR").to_string())
        .expect("should open current git repository");
    assert!(!summary.path.is_empty());
    assert!(!summary.name.is_empty());
}

#[test]
fn open_repository_returns_error_for_nonexistent_path() {
    let result = open_repository_sync("/nonexistent/path/for/gitbrief/test".to_string());
    assert!(matches!(result, Err(AppError::RepoNotFound(_))));

    let empty = open_repository_sync("   ".to_string());
    assert!(matches!(empty, Err(AppError::RepoNotFound(_))));
}

#[test]
fn format_unix_utc_handles_known_epochs() {
    assert_eq!(format_unix_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(format_unix_utc(1_730_000_000), "2024-10-27T03:33:20Z");
    assert_eq!(format_unix_utc(-86_400), "1969-12-31T00:00:00Z");
}

#[test]
fn get_graph_snapshot_handles_empty_unborn_repo() {
    let guard = TempRepoGuard::new("empty");
    let _repo = init_test_repo(&guard);

    let snapshot = get_graph_snapshot_sync(guard.path_str(), 100).expect("snapshot on unborn repo");
    assert!(snapshot.commits.is_empty());
    assert!(!snapshot.has_more);
    assert!(snapshot.repo.head_branch.is_none());
}

#[test]
fn get_graph_snapshot_collects_branches_merge_tags_and_respects_limit() {
    let guard = TempRepoGuard::new("dag-merge");
    let repo = init_test_repo(&guard);
    let mut ts = 1_730_000_000_i64;

    write_and_stage_bytes(&repo, "README.md", b"# Hello\n");
    let c0_oid = commit_index(&repo, "chore: init", &[], ts);
    let c0 = repo.find_commit(c0_oid).unwrap();
    repo.branch("main", &c0, true).unwrap();
    repo.set_head("refs/heads/main").unwrap();

    // Branch feat/alpha from c0
    repo.branch("feat/alpha", &c0, true).unwrap();
    repo.set_head("refs/heads/feat/alpha").unwrap();
    ts += 60;
    write_and_stage_bytes(&repo, "src/alpha.rs", b"pub fn a() -> u32 { 1 }\n");
    let feat1_oid = commit_index(&repo, "feat: alpha step 1", &[&c0], ts);
    let feat1 = repo.find_commit(feat1_oid).unwrap();

    ts += 60;
    write_and_stage_bytes(
        &repo,
        "src/alpha.rs",
        b"pub fn a() -> u32 { 1 }\npub fn b() -> u32 { 2 }\n",
    );
    let feat2_oid = commit_index(&repo, "feat: alpha step 2", &[&feat1], ts);
    let feat2 = repo.find_commit(feat2_oid).unwrap();

    // Advance main independently
    repo.set_head("refs/heads/main").unwrap();
    ts += 60;
    write_and_stage_bytes(&repo, "src/main.rs", b"fn main() {}\n");
    let main1_oid = commit_index(&repo, "feat: main work", &[&c0], ts);
    let main1 = repo.find_commit(main1_oid).unwrap();

    // Merge feat/alpha into main
    ts += 60;
    write_and_stage_bytes(
        &repo,
        "src/alpha.rs",
        b"pub fn a() -> u32 { 1 }\npub fn b() -> u32 { 2 }\n",
    );
    let merge_oid = commit_index(&repo, "merge: feat/alpha into main", &[&main1, &feat2], ts);

    // Lightweight tag + annotated tag + simulated remote branch + symbolic remote HEAD
    let merge_commit = repo.find_commit(merge_oid).unwrap();
    repo.tag_lightweight("v0.1.0-light", merge_commit.as_object(), false)
        .unwrap();
    let tag_sig = Signature::new("Tagger", "tag@gitbrief.dev", &git2::Time::new(ts, 0)).unwrap();
    repo.tag(
        "v0.1.0",
        merge_commit.as_object(),
        &tag_sig,
        "Release v0.1.0",
        false,
    )
    .unwrap();
    repo.reference("refs/remotes/origin/main", main1_oid, true, "remote main")
        .unwrap();
    repo.reference_symbolic(
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
        true,
        "symbolic remote head",
    )
    .unwrap();

    // Full snapshot
    let snapshot = get_graph_snapshot_sync(guard.path_str(), 50).expect("snapshot");
    assert!(!snapshot.has_more);
    assert_eq!(snapshot.commits.len(), 5);
    assert_eq!(snapshot.repo.head_branch.as_deref(), Some("main"));

    // Topological order: merge commit first, root commit last
    assert_eq!(snapshot.commits[0].oid, merge_oid.to_string());
    assert_eq!(snapshot.commits[0].parent_oids.len(), 2);
    assert_eq!(snapshot.commits.last().unwrap().oid, c0_oid.to_string());

    // Side branch commits should run on a distinct lane from main's lane
    let merge_lane = snapshot.commits[0].lane;
    let feat2_node = snapshot
        .commits
        .iter()
        .find(|c| c.oid == feat2_oid.to_string())
        .unwrap();
    let feat1_node = snapshot
        .commits
        .iter()
        .find(|c| c.oid == feat1_oid.to_string())
        .unwrap();
    assert_ne!(feat2_node.lane, merge_lane);
    assert_eq!(feat1_node.lane, feat2_node.lane);

    // Refs verification: LocalBranch is_head, RemoteBranch excludes symbolic HEAD, annotated Tag peeled
    let main_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::LocalBranch && r.short_name == "main")
        .expect("main ref");
    assert!(main_ref.is_head);
    assert_eq!(main_ref.lane_hint, Some(merge_lane));

    let feat_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::LocalBranch && r.short_name == "feat/alpha")
        .expect("feat/alpha ref");
    assert!(!feat_ref.is_head);
    assert_eq!(feat_ref.lane_hint, Some(feat2_node.lane));

    assert!(snapshot
        .refs
        .iter()
        .any(|r| r.kind == RefKind::RemoteBranch && r.short_name == "origin/main"));
    assert!(!snapshot
        .refs
        .iter()
        .any(|r| r.kind == RefKind::RemoteBranch && r.name == "refs/remotes/origin/HEAD"));

    let annotated_tag = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::Tag && r.short_name == "v0.1.0")
        .expect("annotated tag");
    assert_eq!(annotated_tag.target_oid, merge_oid.to_string());
    assert_eq!(annotated_tag.lane_hint, Some(merge_lane));

    assert!(snapshot
        .refs
        .iter()
        .any(|r| r.kind == RefKind::Tag && r.short_name == "v0.1.0-light"));

    // Limit / has_more verification
    let paged = get_graph_snapshot_sync(guard.path_str(), 2).expect("paged snapshot");
    assert_eq!(paged.commits.len(), 2);
    assert!(paged.has_more);
}

#[test]
fn get_graph_snapshot_collects_stashes_and_worktrees() {
    let guard = TempRepoGuard::new("stash-worktree");
    let mut repo = init_test_repo(&guard);
    let ts = 1_730_000_000_i64;

    write_and_stage_bytes(&repo, "README.md", b"# Base\n");
    let base_oid = commit_index(&repo, "chore: base", &[], ts);
    {
        let base_commit = repo.find_commit(base_oid).unwrap();
        repo.branch("main", &base_commit, true).unwrap();
    }
    repo.set_head("refs/heads/main").unwrap();

    // Create a stash
    fs::write(guard.path.join("README.md"), b"# Base\nWIP stash line\n").unwrap();
    let stash_sig = Signature::new(
        "Test User",
        "test@gitbrief.dev",
        &git2::Time::new(ts + 30, 0),
    )
    .unwrap();
    let stash_oid = repo
        .stash_save(&stash_sig, "WIP on main", None)
        .expect("save stash");

    // Create a linked worktree outside repo dir (cleaned up by wt_guard)
    let wt_guard = TempRepoGuard::new("linked-wt");
    let wt_path = wt_guard.path.join("wt-feature");
    let base_commit = repo.find_commit(base_oid).unwrap();
    repo.branch("wt-branch", &base_commit, true).unwrap();
    let mut wt_opts = git2::WorktreeAddOptions::new();
    let wt_ref = repo.find_reference("refs/heads/wt-branch").unwrap();
    wt_opts.reference(Some(&wt_ref));
    repo.worktree("wt-feature", &wt_path, Some(&wt_opts))
        .expect("create linked worktree");

    let snapshot = get_graph_snapshot_sync(guard.path_str(), 50).expect("snapshot with stash & wt");

    let stash_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::Stash)
        .expect("stash ref");
    assert_eq!(stash_ref.short_name, "stash@{0}");
    assert_eq!(stash_ref.target_oid, stash_oid.to_string());
    assert_eq!(stash_ref.lane_hint, Some(0));

    let worktree_refs: Vec<_> = snapshot
        .refs
        .iter()
        .filter(|r| r.kind == RefKind::Worktree)
        .collect();
    assert!(worktree_refs.len() >= 2);
    assert!(worktree_refs.iter().any(|r| r.short_name == "wt-feature"));
    assert!(worktree_refs.iter().any(|r| r.is_head));

    // Also inspect the stash commit directly via get_commit_detail
    let stash_detail =
        get_commit_detail_sync(guard.path_str(), stash_oid.to_string()).expect("stash detail");
    assert_eq!(stash_detail.commit.oid, stash_oid.to_string());
    assert!(!stash_detail.modules.is_empty());
}

#[test]
fn get_commit_detail_and_range_detail_cover_modules_renames_deletes_and_binary() {
    let guard = TempRepoGuard::new("detail-range");
    let repo = init_test_repo(&guard);
    let mut ts = 1_730_000_000_i64;

    // Commit 1 (root)
    write_and_stage_bytes(&repo, "README.md", b"line1\nline2\n");
    write_and_stage_bytes(
        &repo,
        "src/core/old_name.rs",
        b"pub fn keep() {}\npub fn old() {}\n",
    );
    write_and_stage_bytes(&repo, "src/core/to_delete.rs", b"delete me\n");
    let c1_oid = commit_index(&repo, "chore: root commit", &[], ts);
    let c1 = repo.find_commit(c1_oid).unwrap();
    repo.branch("main", &c1, true).unwrap();
    repo.branch("feat/diff", &c1, true).unwrap();
    repo.set_head("refs/heads/feat/diff").unwrap();

    // Commit 2 on feat/diff: root file edit, rename, delete, binary add
    ts += 60;
    write_and_stage_bytes(&repo, "README.md", b"line1\nline2 modified\nline3 added\n");
    remove_and_stage(&repo, "src/core/old_name.rs");
    write_and_stage_bytes(
        &repo,
        "src/core/new_name.rs",
        b"pub fn keep() {}\npub fn old() {}\npub fn extra() {}\n",
    );
    remove_and_stage(&repo, "src/core/to_delete.rs");
    write_and_stage_bytes(&repo, "assets/icon.bin", &[0x00, 0x01, 0x02, 0xFF, 0x00]);
    let c2_oid = commit_index(&repo, "feat: multi-module changes", &[&c1], ts);

    // Root commit detail
    let root_detail =
        get_commit_detail_sync(guard.path_str(), c1_oid.to_string()).expect("root detail");
    assert_eq!(root_detail.commit.parent_oids.len(), 0);
    assert_eq!(root_detail.commit.changed_files_count, 3);
    assert!(root_detail.modules.iter().any(|m| m.module_path == "."));
    assert!(root_detail
        .modules
        .iter()
        .any(|m| m.module_path == "src/core"));

    // Commit 2 detail (supports short OID too)
    let short_c2 = c2_oid.to_string()[..7].to_string();
    let c2_detail = get_commit_detail_sync(guard.path_str(), short_c2).expect("c2 detail");
    assert_eq!(c2_detail.commit.oid, c2_oid.to_string());
    assert_eq!(c2_detail.commit.changed_files_count, 4);

    let root_mod = c2_detail
        .modules
        .iter()
        .find(|m| m.module_path == ".")
        .expect("root module");
    assert_eq!(root_mod.additions, 2);
    assert_eq!(root_mod.deletions, 1);
    assert_eq!(root_mod.files[0].status, FileChangeStatus::Modified);

    let core_mod = c2_detail
        .modules
        .iter()
        .find(|m| m.module_path == "src/core")
        .expect("src/core module");
    let renamed = core_mod
        .files
        .iter()
        .find(|f| f.path == "src/core/new_name.rs")
        .expect("renamed file");
    assert_eq!(renamed.status, FileChangeStatus::Renamed);
    assert_eq!(renamed.old_path.as_deref(), Some("src/core/old_name.rs"));

    let deleted = core_mod
        .files
        .iter()
        .find(|f| f.path == "src/core/to_delete.rs")
        .expect("deleted file");
    assert_eq!(deleted.status, FileChangeStatus::Deleted);
    assert_eq!(deleted.deletions, 1);

    let assets_mod = c2_detail
        .modules
        .iter()
        .find(|m| m.module_path == "assets")
        .expect("assets module");
    assert!(assets_mod.files[0].is_binary);
    assert_eq!(assets_mod.files[0].status, FileChangeStatus::Added);

    // Range detail with branch names
    let range_by_branch = get_range_detail_sync(
        guard.path_str(),
        "main".to_string(),
        "feat/diff".to_string(),
    )
    .expect("range by branch");
    assert_eq!(range_by_branch.base_oid, c1_oid.to_string());
    assert_eq!(range_by_branch.head_oid, c2_oid.to_string());
    assert_eq!(range_by_branch.changed_files_count, 4);

    // Range detail with revspec `main..feat/diff`
    let range_by_revspec = get_range_detail_sync(
        guard.path_str(),
        "main..feat/diff".to_string(),
        "".to_string(),
    )
    .expect("range by revspec");
    assert_eq!(range_by_revspec.base_oid, c1_oid.to_string());
    assert_eq!(range_by_revspec.head_oid, c2_oid.to_string());
    assert_eq!(range_by_revspec.changed_files_count, 4);

    // Error cases
    let invalid_commit = get_commit_detail_sync(guard.path_str(), "nonexistent-ref".to_string());
    assert!(matches!(invalid_commit, Err(AppError::InvalidRevision(_))));

    let invalid_range = get_range_detail_sync(
        guard.path_str(),
        "main".to_string(),
        "missing-branch".to_string(),
    );
    assert!(matches!(invalid_range, Err(AppError::InvalidRevision(_))));
}

#[test]
fn get_graph_snapshot_scales_past_1000_commits() {
    let guard = TempRepoGuard::new("scale-1050");
    let repo = init_test_repo(&guard);
    let mut ts = 1_730_000_000_i64;
    let mut parent_oid: Option<Oid> = None;

    for i in 0..1050 {
        ts += 60;
        let blob_oid = repo
            .blob(format!("pub fn step_{i}() -> u32 {{ {i} }}\n").as_bytes())
            .expect("create blob");
        let mut builder = repo.treebuilder(None).expect("create treebuilder");
        builder
            .insert("lib.rs", blob_oid, 0o100644)
            .expect("insert blob");
        let tree_oid = builder.write().expect("write tree");
        let tree = repo.find_tree(tree_oid).expect("find tree");

        let time = git2::Time::new(ts, 0);
        let sig = Signature::new("Scale User", "scale@gitbrief.dev", &time).unwrap();
        let parent_commit = parent_oid.map(|oid| repo.find_commit(oid).unwrap());
        let parents: Vec<&git2::Commit<'_>> = parent_commit.iter().collect();
        let oid = repo
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                &format!("chore: step {i}"),
                &tree,
                &parents,
            )
            .expect("commit");
        parent_oid = Some(oid);
    }

    let snapshot = get_graph_snapshot_sync(guard.path_str(), 1000).expect("snapshot 1000");
    assert_eq!(snapshot.commits.len(), 1000);
    assert!(snapshot.has_more);
    assert_eq!(snapshot.commits[0].changed_files_count, 1);
    assert_eq!(snapshot.commits[0].additions, 1);
    assert_eq!(snapshot.commits[0].deletions, 1);
}

#[test]
fn open_repository_and_snapshot_detect_untracked_file_as_dirty() {
    let guard = TempRepoGuard::new("dirty-untracked");
    let repo = init_test_repo(&guard);
    let ts = 1_730_000_000_i64;

    write_and_stage_bytes(&repo, "README.md", b"# Clean\n");
    commit_index(&repo, "chore: init", &[], ts);

    let clean_summary = open_repository_sync(guard.path_str()).expect("clean summary");
    assert!(!clean_summary.is_dirty);

    // Untracked file must flip is_dirty to true in both open_repository and get_graph_snapshot.
    fs::write(guard.path.join("untracked_note.txt"), b"draft\n").expect("write untracked");

    let dirty_summary = open_repository_sync(guard.path_str()).expect("dirty summary");
    assert!(dirty_summary.is_dirty);

    let dirty_snap = get_graph_snapshot_sync(guard.path_str(), 20).expect("dirty snapshot");
    assert!(dirty_snap.repo.is_dirty);
}

#[test]
fn commit_graph_git_log_walker_matches_revwalk_on_multi_branch_dag() {
    let guard = TempRepoGuard::new("commit-graph-parity");
    let repo = init_test_repo(&guard);
    let mut ts = 1_730_000_000_i64;

    write_and_stage_bytes(&repo, "README.md", b"# Base\n");
    let c0_oid = commit_index(&repo, "chore: base", &[], ts);
    let c0 = repo.find_commit(c0_oid).unwrap();
    repo.branch("main", &c0, true).unwrap();
    repo.branch("feat/side", &c0, true).unwrap();

    repo.set_head("refs/heads/feat/side").unwrap();
    ts += 60;
    write_and_stage_bytes(&repo, "side.rs", b"pub fn side() {}\n");
    let side_oid = commit_index(&repo, "feat: side\n\nDetailed body line", &[&c0], ts);
    let side = repo.find_commit(side_oid).unwrap();

    repo.set_head("refs/heads/main").unwrap();
    ts += 60;
    write_and_stage_bytes(&repo, "main.rs", b"fn main() {}\n");
    let main_oid = commit_index(&repo, "feat: main", &[&c0], ts);
    let main_c = repo.find_commit(main_oid).unwrap();

    ts += 60;
    write_and_stage_bytes(&repo, "side.rs", b"pub fn side() {}\n");
    commit_index(&repo, "merge: side into main", &[&main_c, &side], ts);

    let status = crate::git_env::git_command()
        .args(["commit-graph", "write", "--reachable"])
        .current_dir(&guard.path)
        .status()
        .expect("write commit-graph");
    assert!(status.success());
    assert!(crate::features::repo_graph::dag::has_commit_graph(&repo));

    let mut mut_repo = Repository::open(&guard.path).unwrap();
    let collected =
        crate::features::repo_graph::refs::collect_refs(&mut mut_repo, &guard.path).unwrap();

    let (fast_commits, fast_more, ..) =
        crate::features::repo_graph::dag::walk_dag_commits_via_git_log(
            &mut_repo,
            &collected.walk_roots,
            10,
        )
        .expect("git log walk")
        .expect("commit-graph git log output");
    let (rev_commits, rev_more) = crate::features::repo_graph::dag::walk_dag_commits_revwalk(
        &mut_repo,
        &collected.walk_roots,
        10,
    )
    .expect("revwalk");

    assert_eq!(fast_more, rev_more);
    assert_eq!(fast_commits.len(), rev_commits.len());
    for (a, b) in fast_commits.iter().zip(rev_commits.iter()) {
        assert_eq!(a.oid, b.oid);
        assert_eq!(a.parent_oids, b.parent_oids);
        assert_eq!(a.message_subject, b.message_subject);
        assert_eq!(a.message_body, b.message_body);
        assert_eq!(a.committed_at, b.committed_at);
        assert_eq!(a.additions, b.additions);
        assert_eq!(a.deletions, b.deletions);
        assert_eq!(a.changed_files_count, b.changed_files_count);
    }

    // Verify full snapshot with limit < total triggers has_more=true via commit-graph path.
    let paged = get_graph_snapshot_sync(guard.path_str(), 2).expect("paged snapshot");
    assert_eq!(paged.commits.len(), 2);
    assert!(paged.has_more);
}

#[test]
fn graph_snapshot_omits_message_body_while_commit_detail_preserves_it() {
    let guard = TempRepoGuard::new("snapshot-body-omit");
    let repo = init_test_repo(&guard);
    let full_msg =
        "feat: add lean graph snapshot\n\nDetailed body text kept only in commit detail.";
    write_and_stage_bytes(&repo, "README.md", b"hello\n");
    let oid = commit_index(&repo, full_msg, &[], 1_700_000_000);
    repo.branch("main", &repo.find_commit(oid).unwrap(), true)
        .unwrap();
    repo.set_head("refs/heads/main").unwrap();

    let snapshot = get_graph_snapshot_sync(guard.path_str(), 10).expect("snapshot");
    assert_eq!(snapshot.commits.len(), 1);
    assert_eq!(
        snapshot.commits[0].message_subject,
        "feat: add lean graph snapshot"
    );
    assert!(
        snapshot.commits[0].message_body.is_empty(),
        "graph snapshot should omit commit bodies to keep resident memory low"
    );

    let detail = get_commit_detail_sync(guard.path_str(), oid.to_string()).expect("commit detail");
    assert_eq!(
        detail.commit.message_body,
        "Detailed body text kept only in commit detail."
    );
}

#[test]
fn collect_refs_populates_metadata_and_sorts_by_priority_and_recency() {
    let guard = TempRepoGuard::new("refs-metadata-sort");
    let repo = init_test_repo(&guard);
    let base_ts = 1_730_000_000_i64;

    // 1. Create base commit on main (oldest)
    write_and_stage_bytes(&repo, "README.md", b"# Base\n");
    let main_oid = commit_index(&repo, "chore: base", &[], base_ts);
    let main_commit = repo.find_commit(main_oid).unwrap();
    repo.branch("main", &main_commit, true).unwrap();
    repo.branch("develop", &main_commit, true).unwrap();
    repo.branch("a-oldest-branch", &main_commit, true).unwrap();

    // Configure origin remote & symbolic origin/HEAD -> origin/main
    repo.remote("origin", "https://example.com/demo/repo.git")
        .unwrap();
    repo.reference("refs/remotes/origin/main", main_oid, true, "remote main")
        .unwrap();
    repo.reference_symbolic(
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
        true,
        "origin head",
    )
    .unwrap();

    // 2. Newer commit on m-newest-branch
    repo.set_head("refs/heads/main").unwrap();
    repo.branch("m-newest-branch", &main_commit, true).unwrap();
    repo.set_head("refs/heads/m-newest-branch").unwrap();
    write_and_stage_bytes(&repo, "newest.txt", b"newest\n");
    let newest_oid = commit_index(&repo, "feat: newest", &[&main_commit], base_ts + 3_600);
    let newest_commit = repo.find_commit(newest_oid).unwrap();
    repo.reference(
        "refs/remotes/origin/m-newest-branch",
        newest_oid,
        true,
        "remote newest",
    )
    .unwrap();

    // 3. Middle commit on z-head-branch (current HEAD!)
    repo.branch("z-head-branch", &main_commit, true).unwrap();
    repo.set_head("refs/heads/z-head-branch").unwrap();
    write_and_stage_bytes(&repo, "head.txt", b"head\n");
    let head_oid = commit_index(&repo, "feat: head", &[&main_commit], base_ts + 1_800);
    let head_commit = repo.find_commit(head_oid).unwrap();

    // 4. Upstream gone vs present branches
    repo.branch("gone-branch", &main_commit, true).unwrap();
    repo.branch("tracked-branch", &newest_commit, true).unwrap();
    {
        let mut config = repo.config().unwrap();
        config
            .set_str("branch.gone-branch.remote", "origin")
            .unwrap();
        config
            .set_str("branch.gone-branch.merge", "refs/heads/gone-branch")
            .unwrap();
        config
            .set_str("branch.tracked-branch.remote", "origin")
            .unwrap();
        config
            .set_str("branch.tracked-branch.merge", "refs/heads/m-newest-branch")
            .unwrap();
    }

    // 5. Tags at different timestamps
    repo.tag_lightweight("v0.1.0", main_commit.as_object(), false)
        .unwrap();
    repo.tag_lightweight("v0.2.0", head_commit.as_object(), false)
        .unwrap();

    let snapshot = get_graph_snapshot_sync(guard.path_str(), 50).expect("snapshot");
    let local_names: Vec<&str> = snapshot
        .refs
        .iter()
        .filter(|r| r.kind == RefKind::LocalBranch)
        .map(|r| r.short_name.as_str())
        .collect();

    // HEAD first -> default (main) -> primary (develop) -> recency desc (m-newest/tracked before a-oldest/gone)
    assert_eq!(local_names[0], "z-head-branch");
    assert_eq!(local_names[1], "main");
    assert_eq!(local_names[2], "develop");
    assert!(
        local_names
            .iter()
            .position(|&n| n == "m-newest-branch")
            .unwrap()
            < local_names
                .iter()
                .position(|&n| n == "a-oldest-branch")
                .unwrap(),
        "newer branch should appear before older alphabetically-earlier branch: {local_names:?}"
    );

    let main_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::LocalBranch && r.short_name == "main")
        .unwrap();
    assert!(main_ref.is_default_branch);
    assert_eq!(
        main_ref.committed_at.as_deref(),
        Some(format_unix_utc(base_ts).as_str())
    );

    let gone_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::LocalBranch && r.short_name == "gone-branch")
        .unwrap();
    assert!(gone_ref.upstream_gone);

    let tracked_ref = snapshot
        .refs
        .iter()
        .find(|r| r.kind == RefKind::LocalBranch && r.short_name == "tracked-branch")
        .unwrap();
    assert!(!tracked_ref.upstream_gone);

    // Remote branches sorted newest first
    let remote_names: Vec<&str> = snapshot
        .refs
        .iter()
        .filter(|r| r.kind == RefKind::RemoteBranch)
        .map(|r| r.short_name.as_str())
        .collect();
    assert_eq!(remote_names, vec!["origin/m-newest-branch", "origin/main"]);

    // Tags sorted newest first
    let tag_names: Vec<&str> = snapshot
        .refs
        .iter()
        .filter(|r| r.kind == RefKind::Tag)
        .map(|r| r.short_name.as_str())
        .collect();
    assert_eq!(tag_names, vec!["v0.2.0", "v0.1.0"]);
}
