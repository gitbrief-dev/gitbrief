use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use git2::{IndexAddOption, Repository, Signature};

use crate::contracts::{
    AppError, DiffRequest, DiffRowKind, DiffTarget, FileChangeStatus, MinimapMarkerKind, TokenSpan,
};

use super::get_module_diff_sync;

struct TempRepo {
    dir: PathBuf,
    repo: Repository,
    next_ts: i64,
}

impl Drop for TempRepo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl TempRepo {
    fn new(label: &str) -> Self {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-diff-test-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp repo dir");
        let repo = Repository::init(&dir).expect("init temp repo");
        Self {
            dir,
            repo,
            next_ts: 1_730_000_000,
        }
    }

    fn path_str(&self) -> String {
        self.dir.to_string_lossy().into_owned()
    }

    fn write_file(&self, rel_path: &str, bytes: &[u8]) {
        let full_path = self.dir.join(rel_path);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(full_path, bytes).expect("write file");
    }

    fn remove_file(&self, rel_path: &str) {
        fs::remove_file(self.dir.join(rel_path)).expect("remove file");
    }

    fn stage_all(&self) {
        let mut index = self.repo.index().expect("open index");
        index
            .add_all(["*"], IndexAddOption::DEFAULT, None)
            .expect("stage all");
        index.write().expect("write index");
    }

    fn remove_from_index(&self, rel_path: &str) {
        let mut index = self.repo.index().expect("open index");
        index.remove_path(Path::new(rel_path)).expect("remove path");
        index.write().expect("write index");
    }

    fn commit(&mut self, message: &str) -> String {
        self.next_ts += 60;
        let mut index = self.repo.index().expect("open index");
        let tree_oid = index.write_tree().expect("write tree");
        let tree = self.repo.find_tree(tree_oid).expect("find tree");
        let time = git2::Time::new(self.next_ts, 0);
        let sig = Signature::new("Test User", "test@gitbrief.dev", &time).expect("sig");

        let parent_commit = self.repo.head().ok().and_then(|h| h.peel_to_commit().ok());
        let parents: Vec<&git2::Commit<'_>> = parent_commit.iter().collect();

        let oid = self
            .repo
            .commit(Some("HEAD"), &sig, &sig, message, &tree, &parents)
            .expect("commit");
        oid.to_string()
    }
}

fn concat_tokens(tokens: &[TokenSpan]) -> String {
    tokens.iter().map(|t| t.text.as_str()).collect()
}

#[test]
fn initial_commit_shows_full_added_file_without_hidden_lines() {
    let mut temp = TempRepo::new("initial-commit");
    temp.write_file("README.md", b"# Hello\nline two\nline three\n");
    temp.stage_all();
    let init_oid = temp.commit("chore: initial commit");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: init_oid },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("get_module_diff");

    assert_eq!(stream.files.len(), 1);
    let file = &stream.files[0];
    assert_eq!(file.path, "README.md");
    assert_eq!(file.old_path, None);
    assert_eq!(file.module_path, ".");
    assert_eq!(file.file_name, "README.md");
    assert_eq!(file.status, FileChangeStatus::Added);
    assert!(!file.is_binary);
    assert_eq!(file.old_line_count, 0);
    assert_eq!(file.new_line_count, 3);
    assert_eq!(file.additions, 3);
    assert_eq!(file.deletions, 0);
    assert_eq!(file.hidden_lines, 0);
    assert_eq!(file.rows.len(), 3);

    for (idx, row) in file.rows.iter().enumerate() {
        assert_eq!(row.row_index, idx as u32);
        assert_eq!(row.kind, DiffRowKind::Insert);
        assert_eq!(row.left_line_no, None);
        assert_eq!(row.right_line_no, Some((idx + 1) as u32));
        assert!(row.left_text.is_empty());
    }
    assert_eq!(stream.total_rows, 3);
    assert_eq!(stream.total_additions, 3);
    assert_eq!(stream.total_deletions, 0);
}

#[test]
fn commit_diff_handles_context_modify_insert_delete_and_word_tokens() {
    let mut temp = TempRepo::new("modify-insert-delete");
    let old_body = "\
fn compute(value: i32) -> i32 {
    let alpha = value + 1;
    let obsolete = alpha * 2;
    alpha + obsolete
}
";
    temp.write_file("src/core/calc.rs", old_body.as_bytes());
    temp.stage_all();
    temp.commit("init calc");

    let new_body = "\
fn compute(value: i32) -> i32 {
    let alpha = value + 42;
    let extra = alpha * 3;
    let bonus = 10;
    alpha + extra + bonus
}
";
    temp.write_file("src/core/calc.rs", new_body.as_bytes());
    temp.stage_all();
    let second_oid = temp.commit("update calc");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: second_oid },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("get_module_diff");

    assert_eq!(stream.files.len(), 1);
    let file = &stream.files[0];
    assert_eq!(file.status, FileChangeStatus::Modified);
    assert_eq!(file.hidden_lines, 0);
    assert_eq!(file.old_line_count, 5);
    assert_eq!(file.new_line_count, 6);

    // Full-line rendering preserves line 1 ("fn compute...") and line 5 ("}") as Context
    assert_eq!(file.rows.first().unwrap().kind, DiffRowKind::Context);
    assert_eq!(file.rows.first().unwrap().left_line_no, Some(1));
    assert_eq!(file.rows.first().unwrap().right_line_no, Some(1));
    assert_eq!(file.rows.last().unwrap().kind, DiffRowKind::Context);
    assert_eq!(file.rows.last().unwrap().left_line_no, Some(5));
    assert_eq!(file.rows.last().unwrap().right_line_no, Some(6));

    // Modify rows have word-level TokenSpans whose concatenation matches left/right_text
    let modify_rows: Vec<_> = file
        .rows
        .iter()
        .filter(|r| r.kind == DiffRowKind::Modify)
        .collect();
    assert!(!modify_rows.is_empty());
    for row in &modify_rows {
        assert!(row.left_line_no.is_some());
        assert!(row.right_line_no.is_some());
        assert_eq!(concat_tokens(&row.left_tokens), row.left_text);
        assert_eq!(concat_tokens(&row.right_tokens), row.right_text);
        assert!(row.left_tokens.iter().any(|t| t.changed));
        assert!(row.right_tokens.iter().any(|t| t.changed));
    }

    // Specific check on `let alpha = value + 1;` -> `let alpha = value + 42;`
    let alpha_row = modify_rows
        .iter()
        .find(|r| r.left_text.contains("let alpha"))
        .expect("alpha modify row");
    assert!(alpha_row
        .left_tokens
        .iter()
        .any(|t| t.changed && t.text == "1"));
    assert!(alpha_row
        .right_tokens
        .iter()
        .any(|t| t.changed && t.text == "42"));
    assert!(alpha_row
        .left_tokens
        .iter()
        .any(|t| !t.changed && t.text.contains("let alpha")));

    // Unpaired extra line should be Insert with left_line_no == None
    let insert_rows: Vec<_> = file
        .rows
        .iter()
        .filter(|r| r.kind == DiffRowKind::Insert)
        .collect();
    assert_eq!(insert_rows.len(), 1);
    assert_eq!(insert_rows[0].left_line_no, None);
    assert!(insert_rows[0].right_line_no.is_some());
}

#[test]
fn detects_renames_deletes_and_sorts_by_module_and_path_with_minimap() {
    let mut temp = TempRepo::new("rename-delete-minimap");
    let shared_code = "\
pub fn stable_helper(a: u32, b: u32) -> u32 {
    let sum = a + b;
    let doubled = sum * 2;
    let result = doubled + 1;
    result
}
";
    temp.write_file("src/alpha/old_helper.rs", shared_code.as_bytes());
    temp.write_file("src/zeta/removed.rs", b"pub fn bye() {}\n");
    temp.write_file("README.md", b"# Title\nbody\n");
    temp.stage_all();
    let base_oid = temp.commit("base commit");

    // Rename across directory with minor edit + delete + modify root file
    temp.remove_file("src/alpha/old_helper.rs");
    temp.remove_from_index("src/alpha/old_helper.rs");
    temp.remove_file("src/zeta/removed.rs");
    temp.remove_from_index("src/zeta/removed.rs");
    let renamed_code = "\
pub fn stable_helper(a: u32, b: u32) -> u32 {
    let sum = a + b;
    let doubled = sum * 2;
    let result = doubled + 99;
    result
}
";
    temp.write_file("src/beta/new_helper.rs", renamed_code.as_bytes());
    temp.write_file("README.md", b"# Title\nupdated body\nfooter\n");
    temp.stage_all();
    let head_oid = temp.commit("rename delete modify");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Range {
            base_oid: base_oid.clone(),
            head_oid: "HEAD".to_string(),
        },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("range diff");

    // Sorted by (module_path, path): "." < "src/beta" < "src/zeta"
    let paths: Vec<&str> = stream.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        paths,
        vec!["README.md", "src/beta/new_helper.rs", "src/zeta/removed.rs"]
    );

    let renamed = &stream.files[1];
    assert_eq!(renamed.status, FileChangeStatus::Renamed);
    assert_eq!(renamed.old_path.as_deref(), Some("src/alpha/old_helper.rs"));
    assert_eq!(renamed.module_path, "src/beta");

    let deleted = &stream.files[2];
    assert_eq!(deleted.status, FileChangeStatus::Deleted);
    assert_eq!(deleted.old_path, None);
    assert_eq!(deleted.rows.len(), 1);
    assert_eq!(deleted.rows[0].kind, DiffRowKind::Delete);
    assert_eq!(deleted.rows[0].right_line_no, None);

    // Global row_index must be continuous 0..total_rows
    let all_indices: Vec<u32> = stream
        .files
        .iter()
        .flat_map(|f| f.rows.iter().map(|r| r.row_index))
        .collect();
    let expected: Vec<u32> = (0..stream.total_rows).collect();
    assert_eq!(all_indices, expected);

    // Minimap must have 3 FileBoundary markers aligned with each file's first row
    let boundaries: Vec<_> = stream
        .minimap
        .iter()
        .filter(|m| m.kind == MinimapMarkerKind::FileBoundary)
        .collect();
    assert_eq!(boundaries.len(), 3);
    assert_eq!(boundaries[0].row_offset, 0);
    assert_eq!(boundaries[1].row_offset, stream.files[0].rows.len() as u32);
    assert_eq!(
        boundaries[2].row_offset,
        (stream.files[0].rows.len() + stream.files[1].rows.len()) as u32
    );

    // Every change marker must lie inside 0..total_rows and match the corresponding row kinds
    let flat_rows: Vec<_> = stream.files.iter().flat_map(|f| f.rows.iter()).collect();
    for marker in stream
        .minimap
        .iter()
        .filter(|m| m.kind != MinimapMarkerKind::FileBoundary)
    {
        assert!(marker.row_span >= 1);
        assert!(marker.row_offset + marker.row_span <= stream.total_rows);
        for idx in marker.row_offset..(marker.row_offset + marker.row_span) {
            let row = flat_rows[idx as usize];
            match marker.kind {
                MinimapMarkerKind::Add => assert_eq!(row.kind, DiffRowKind::Insert),
                MinimapMarkerKind::Del => assert_eq!(row.kind, DiffRowKind::Delete),
                MinimapMarkerKind::Modify => assert_eq!(row.kind, DiffRowKind::Modify),
                MinimapMarkerKind::FileBoundary => unreachable!(),
            }
        }
    }

    // Also test module_filter and file_filter
    let mod_filtered = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Range {
            base_oid: base_oid.clone(),
            head_oid: head_oid.clone(),
        },
        module_filter: Some("src/beta/".to_string()),
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("module filter");
    assert_eq!(mod_filtered.files.len(), 1);
    assert_eq!(mod_filtered.files[0].path, "src/beta/new_helper.rs");

    let file_filtered = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Range { base_oid, head_oid },
        module_filter: None,
        file_filter: Some("README.md".to_string()),
        ignore_whitespace: false,
    })
    .expect("file filter");
    assert_eq!(file_filtered.files.len(), 1);
    assert_eq!(file_filtered.files[0].path, "README.md");
}

#[test]
fn ignore_whitespace_treats_indentation_changes_as_context() {
    let mut temp = TempRepo::new("ignore-ws");
    temp.write_file("src/ws.rs", b"fn main() {\nprintln!(\"hi\");\n}\n");
    temp.stage_all();
    temp.commit("base");

    temp.write_file("src/ws.rs", b"fn main() {\n    println!( \"hi\" );\n}\n");
    temp.stage_all();
    let head = temp.commit("reindent");

    let exact = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: head.clone() },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("exact diff");
    assert_eq!(exact.total_additions, 1);
    assert_eq!(exact.total_deletions, 1);
    assert_eq!(exact.files[0].rows[1].kind, DiffRowKind::Modify);

    let ignored = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: head },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: true,
    })
    .expect("ignore ws diff");
    assert_eq!(ignored.total_additions, 0);
    assert_eq!(ignored.total_deletions, 0);
    assert!(ignored.files[0]
        .rows
        .iter()
        .all(|r| r.kind == DiffRowKind::Context));
    // Preserves actual text on both sides
    assert_eq!(ignored.files[0].rows[1].left_text, "println!(\"hi\");");
    assert_eq!(
        ignored.files[0].rows[1].right_text,
        "    println!( \"hi\" );"
    );
}

#[test]
fn working_tree_diff_handles_unborn_and_dirty_states() {
    let mut temp = TempRepo::new("working-tree");

    // Unborn repository with an untracked file
    temp.write_file("notes.txt", b"draft 1\ndraft 2\n");
    let unborn_stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("unborn working tree diff");
    assert_eq!(unborn_stream.files.len(), 1);
    assert_eq!(unborn_stream.files[0].status, FileChangeStatus::Added);
    assert_eq!(unborn_stream.files[0].rows.len(), 2);

    // Commit baseline
    temp.write_file("src/app.rs", b"let x = 1;\nlet y = 2;\n");
    temp.stage_all();
    temp.commit("initial");

    // Mix of unstaged modification + staged new file + untracked file + workdir deletion
    temp.write_file("src/app.rs", b"let x = 10;\nlet y = 2;\n");
    temp.write_file("src/staged.rs", b"pub fn staged() {}\n");
    temp.stage_all();
    temp.write_file("src/untracked.rs", b"pub fn untracked() {}\n");
    temp.remove_file("notes.txt");

    let dirty_stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("dirty working tree diff");

    let paths: Vec<(&str, FileChangeStatus)> = dirty_stream
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status))
        .collect();
    assert_eq!(
        paths,
        vec![
            ("notes.txt", FileChangeStatus::Deleted),
            ("src/app.rs", FileChangeStatus::Modified),
            ("src/staged.rs", FileChangeStatus::Added),
            ("src/untracked.rs", FileChangeStatus::Added),
        ]
    );
    assert_eq!(dirty_stream.files[1].rows[0].kind, DiffRowKind::Modify);
}

#[test]
fn binary_files_return_is_binary_true_with_empty_rows() {
    let mut temp = TempRepo::new("binary-file");
    temp.write_file("assets/logo.png", b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR");
    temp.write_file("src/lib.rs", b"pub fn ok() {}\n");
    temp.stage_all();
    let oid = temp.commit("add binary and text");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("binary diff");

    assert_eq!(stream.files.len(), 2);
    let bin_file = &stream.files[0];
    assert_eq!(bin_file.path, "assets/logo.png");
    assert!(bin_file.is_binary);
    assert!(bin_file.rows.is_empty());
    assert_eq!(bin_file.additions, 0);
    assert_eq!(bin_file.deletions, 0);
    assert_eq!(bin_file.hidden_lines, 0);

    // FileBoundary exists for binary file at row_offset 0, and next text file also starts at row_offset 0
    assert_eq!(stream.minimap[0].kind, MinimapMarkerKind::FileBoundary);
    assert_eq!(stream.minimap[0].file_path, "assets/logo.png");
    assert_eq!(stream.minimap[0].row_offset, 0);
    assert_eq!(stream.minimap[1].kind, MinimapMarkerKind::FileBoundary);
    assert_eq!(stream.minimap[1].file_path, "src/lib.rs");
    assert_eq!(stream.minimap[1].row_offset, 0);
    assert_eq!(stream.total_rows, 1);
}

#[test]
fn handles_invalid_repo_and_invalid_revisions() {
    let missing = get_module_diff_sync(DiffRequest {
        repo_path: "/nonexistent/gitbrief/repo/path".to_string(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    });
    assert!(matches!(missing, Err(AppError::RepoNotFound(_))));

    let mut temp = TempRepo::new("invalid-rev");
    temp.write_file("a.txt", b"hello\n");
    temp.stage_all();
    temp.commit("init");

    let bad_commit = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit {
            oid: "does-not-exist".to_string(),
        },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    });
    assert!(matches!(bad_commit, Err(AppError::InvalidRevision(_))));

    let bad_range = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Range {
            base_oid: "HEAD".to_string(),
            head_oid: "   ".to_string(),
        },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    });
    assert!(matches!(bad_range, Err(AppError::InvalidRevision(_))));
}

#[test]
fn large_file_over_12k_lines_completes_quickly_with_zero_hidden_lines() {
    let mut temp = TempRepo::new("large-12k");
    let base: String = (1..=12_000)
        .map(|ln| format!("const LINE_{ln}: usize = {ln};\n"))
        .collect();
    temp.write_file("src/diff/large_engine.rs", base.as_bytes());
    temp.stage_all();
    temp.commit("baseline 12k");

    let updated: String = (1..=12_200)
        .map(|ln| {
            if ln % 25 == 0 && ln <= 12_000 {
                format!(
                    "const LINE_{ln}: usize = {}; // modified token_{ln}\n",
                    ln * 2
                )
            } else {
                format!("const LINE_{ln}: usize = {ln};\n")
            }
        })
        .collect();
    temp.write_file("src/diff/large_engine.rs", updated.as_bytes());
    temp.stage_all();
    let head = temp.commit("update 12k");

    let start = Instant::now();
    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: head },
        module_filter: Some("src/diff".to_string()),
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("large diff");
    let elapsed = start.elapsed();

    assert_eq!(stream.files.len(), 1);
    let file = &stream.files[0];
    assert_eq!(file.hidden_lines, 0);
    assert_eq!(file.old_line_count, 12_000);
    assert_eq!(file.new_line_count, 12_200);
    assert_eq!(file.rows.len(), 12_200);
    assert_eq!(file.additions, 680);
    assert_eq!(file.deletions, 480);
    assert!(
        elapsed.as_secs_f64() < 2.0,
        "12k-line diff took too long: {elapsed:?}"
    );
}

#[test]
fn range_resolves_branch_names_and_pairs_shrinking_replace_block() {
    let mut temp = TempRepo::new("branch-range-shrink");
    let old_text = "\
line 1
old a
old b
old c
line 5
";
    temp.write_file("src/shrink.txt", old_text.as_bytes());
    temp.stage_all();
    let base_oid = temp.commit("base");

    {
        let base_commit = temp
            .repo
            .find_commit(git2::Oid::from_str(&base_oid).expect("oid"))
            .expect("commit");
        temp.repo
            .branch("base-branch", &base_commit, true)
            .expect("create base-branch");
    }

    let new_text = "\
line 1
new a
line 5
";
    temp.write_file("src/shrink.txt", new_text.as_bytes());
    temp.stage_all();
    temp.commit("shrink replace block");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Range {
            base_oid: "base-branch".to_string(),
            head_oid: "HEAD".to_string(),
        },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("branch range diff");

    assert_eq!(stream.files.len(), 1);
    let rows = &stream.files[0].rows;
    assert_eq!(rows.len(), 5);
    assert_eq!(rows[0].kind, DiffRowKind::Context);
    assert_eq!(rows[1].kind, DiffRowKind::Modify);
    assert_eq!(rows[2].kind, DiffRowKind::Delete);
    assert_eq!(rows[2].right_line_no, None);
    assert_eq!(rows[3].kind, DiffRowKind::Delete);
    assert_eq!(rows[3].right_line_no, None);
    assert_eq!(rows[4].kind, DiffRowKind::Context);
}

#[test]
fn clean_working_tree_returns_empty_stream() {
    let mut temp = TempRepo::new("clean-wt");
    temp.write_file("lib.rs", b"pub fn clean() {}\n");
    temp.stage_all();
    temp.commit("clean");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("clean working tree diff");

    assert!(stream.files.is_empty());
    assert_eq!(stream.total_rows, 0);
    assert_eq!(stream.total_additions, 0);
    assert_eq!(stream.total_deletions, 0);
    assert!(stream.minimap.is_empty());
}

#[test]
fn working_tree_diff_includes_mixed_staged_unstaged_and_untracked_without_hidden_lines() {
    let mut temp = TempRepo::new("mixed-wt");

    // 1. Unborn repo: both staged new file and untracked file must appear as Added
    temp.write_file("unborn_staged.rs", b"pub fn staged_init() {}\nline2\n");
    temp.stage_all();
    temp.write_file("unborn_untracked.rs", b"pub fn untracked_init() {}\n");

    let unborn = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("unborn mixed working tree");
    let unborn_paths: Vec<(&str, FileChangeStatus)> = unborn
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status))
        .collect();
    assert_eq!(
        unborn_paths,
        vec![
            ("unborn_staged.rs", FileChangeStatus::Added),
            ("unborn_untracked.rs", FileChangeStatus::Added),
        ]
    );
    assert!(unborn.files.iter().all(|f| f.hidden_lines == 0));

    // Commit baseline files
    temp.write_file(".gitignore", b"*.log\n");
    temp.write_file("src/staged_edit.rs", b"line 1\nline 2\nline 3\n");
    temp.write_file("src/unstaged_edit.rs", b"alpha 1\nalpha 2\nalpha 3\n");
    temp.write_file("src/both_edit.rs", b"v1\nkeep\n");
    temp.write_file("src/staged_del.rs", b"bye staged\n");
    temp.write_file("src/unstaged_del.rs", b"bye unstaged\n");
    temp.stage_all();
    temp.commit("baseline");

    // Stage: edit + new file + added-then-edited file + staged-then-re-edited file + staged delete
    temp.write_file("src/staged_edit.rs", b"line 1\nline 2 staged\nline 3\n");
    temp.write_file("src/both_edit.rs", b"v2 staged\nkeep\n");
    temp.write_file("src/staged_new.rs", b"pub fn staged_new() {}\nline 2\n");
    temp.write_file("src/staged_new_edited.rs", b"pub fn v1() {}\n");
    temp.remove_file("src/staged_del.rs");
    temp.remove_from_index("src/staged_del.rs");
    {
        let mut index = temp.repo.index().expect("open index");
        index
            .add_path(Path::new("src/staged_edit.rs"))
            .expect("stage staged_edit");
        index
            .add_path(Path::new("src/both_edit.rs"))
            .expect("stage both_edit");
        index
            .add_path(Path::new("src/staged_new.rs"))
            .expect("stage staged_new");
        index
            .add_path(Path::new("src/staged_new_edited.rs"))
            .expect("stage staged_new_edited");
        index.write().expect("write index");
    }

    // Unstaged edits, unstaged deletion, nested untracked file, and ignored file
    temp.write_file(
        "src/unstaged_edit.rs",
        b"alpha 1\nalpha 2 unstaged\nalpha 3\nextra line\n",
    );
    temp.write_file("src/both_edit.rs", b"v3 unstaged\nkeep\nadded\n");
    temp.write_file(
        "src/staged_new_edited.rs",
        b"pub fn v2_unstaged() {}\nline 2\n",
    );
    temp.remove_file("src/unstaged_del.rs");
    temp.write_file("src/untracked.rs", b"u1\nu2\nu3\n");
    temp.write_file("nested/new_mod/deep_untracked.rs", b"deep 1\ndeep 2\n");
    temp.write_file("ignored.log", b"should not appear\n");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("mixed working tree diff");

    let actual: Vec<(&str, FileChangeStatus)> = stream
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.status))
        .collect();
    assert_eq!(
        actual,
        vec![
            ("nested/new_mod/deep_untracked.rs", FileChangeStatus::Added),
            ("src/both_edit.rs", FileChangeStatus::Modified),
            ("src/staged_del.rs", FileChangeStatus::Deleted),
            ("src/staged_edit.rs", FileChangeStatus::Modified),
            ("src/staged_new.rs", FileChangeStatus::Added),
            ("src/staged_new_edited.rs", FileChangeStatus::Added),
            ("src/unstaged_del.rs", FileChangeStatus::Deleted),
            ("src/unstaged_edit.rs", FileChangeStatus::Modified),
            ("src/untracked.rs", FileChangeStatus::Added),
        ]
    );

    // Zero hidden lines across every file and continuous row_index
    for file in &stream.files {
        assert_eq!(file.hidden_lines, 0, "hidden lines in {}", file.path);
    }
    let row_indices: Vec<u32> = stream
        .files
        .iter()
        .flat_map(|f| f.rows.iter().map(|r| r.row_index))
        .collect();
    let expected_indices: Vec<u32> = (0..stream.total_rows).collect();
    assert_eq!(row_indices, expected_indices);

    // Verify staged_edit.rs line numbers and content (full context preserved)
    let staged_edit = stream
        .files
        .iter()
        .find(|f| f.path == "src/staged_edit.rs")
        .expect("staged_edit");
    assert_eq!(staged_edit.old_line_count, 3);
    assert_eq!(staged_edit.new_line_count, 3);
    assert_eq!(staged_edit.rows[0].kind, DiffRowKind::Context);
    assert_eq!(staged_edit.rows[0].left_line_no, Some(1));
    assert_eq!(staged_edit.rows[0].right_line_no, Some(1));
    assert_eq!(staged_edit.rows[1].kind, DiffRowKind::Modify);
    assert_eq!(staged_edit.rows[1].left_line_no, Some(2));
    assert_eq!(staged_edit.rows[1].right_line_no, Some(2));
    assert_eq!(staged_edit.rows[1].right_text, "line 2 staged");
    assert_eq!(staged_edit.rows[2].kind, DiffRowKind::Context);
    assert_eq!(staged_edit.rows[2].left_line_no, Some(3));
    assert_eq!(staged_edit.rows[2].right_line_no, Some(3));

    // Verify unstaged_edit.rs line numbers and inserted line
    let unstaged_edit = stream
        .files
        .iter()
        .find(|f| f.path == "src/unstaged_edit.rs")
        .expect("unstaged_edit");
    assert_eq!(unstaged_edit.old_line_count, 3);
    assert_eq!(unstaged_edit.new_line_count, 4);
    assert_eq!(unstaged_edit.rows[1].kind, DiffRowKind::Modify);
    assert_eq!(unstaged_edit.rows[1].right_text, "alpha 2 unstaged");
    assert_eq!(unstaged_edit.rows[3].kind, DiffRowKind::Insert);
    assert_eq!(unstaged_edit.rows[3].left_line_no, None);
    assert_eq!(unstaged_edit.rows[3].right_line_no, Some(4));
    assert_eq!(unstaged_edit.rows[3].right_text, "extra line");

    // Verify both_edit.rs compares HEAD (v1) against final working tree (v3 unstaged)
    let both_edit = stream
        .files
        .iter()
        .find(|f| f.path == "src/both_edit.rs")
        .expect("both_edit");
    assert_eq!(both_edit.rows[0].kind, DiffRowKind::Modify);
    assert_eq!(both_edit.rows[0].left_text, "v1");
    assert_eq!(both_edit.rows[0].right_text, "v3 unstaged");
    assert_eq!(both_edit.rows[2].kind, DiffRowKind::Insert);
    assert_eq!(both_edit.rows[2].right_line_no, Some(3));
    assert_eq!(both_edit.rows[2].right_text, "added");

    // Verify staged_new_edited.rs reflects working tree content with Added status
    let staged_new_edited = stream
        .files
        .iter()
        .find(|f| f.path == "src/staged_new_edited.rs")
        .expect("staged_new_edited");
    assert_eq!(staged_new_edited.new_line_count, 2);
    assert_eq!(
        staged_new_edited.rows[0].right_text,
        "pub fn v2_unstaged() {}"
    );
    assert_eq!(staged_new_edited.rows[1].right_line_no, Some(2));

    // Verify untracked files (root/src & nested dir) have Added status & 1-based line numbers
    let untracked = stream
        .files
        .iter()
        .find(|f| f.path == "src/untracked.rs")
        .expect("untracked");
    assert_eq!(untracked.status, FileChangeStatus::Added);
    assert_eq!(untracked.old_line_count, 0);
    assert_eq!(untracked.new_line_count, 3);
    assert_eq!(untracked.additions, 3);
    assert_eq!(untracked.deletions, 0);
    for (i, row) in untracked.rows.iter().enumerate() {
        assert_eq!(row.kind, DiffRowKind::Insert);
        assert_eq!(row.left_line_no, None);
        assert_eq!(row.right_line_no, Some((i + 1) as u32));
    }

    let deep_untracked = stream
        .files
        .iter()
        .find(|f| f.path == "nested/new_mod/deep_untracked.rs")
        .expect("deep_untracked");
    assert_eq!(deep_untracked.status, FileChangeStatus::Added);
    assert_eq!(deep_untracked.module_path, "nested/new_mod");
    assert_eq!(deep_untracked.rows.len(), 2);
    assert_eq!(deep_untracked.rows[0].right_line_no, Some(1));
    assert_eq!(deep_untracked.rows[1].right_line_no, Some(2));
}

#[test]
fn filters_handle_literal_bracket_paths_module_prefix_and_working_tree() {
    let mut temp = TempRepo::new("filter-pathspec");
    temp.write_file("app/jobs/[id]/page.tsx", b"export const v = 1;\n");
    temp.write_file("app/jobs_extra/other.tsx", b"export const x = 1;\n");
    temp.write_file("app/jobs/list.tsx", b"export const l = 1;\n");
    temp.write_file("app/jobs/nested/sub.tsx", b"export const s = 1;\n");
    temp.stage_all();
    temp.commit("base");

    temp.write_file("app/jobs/[id]/page.tsx", b"export const v = 2;\n");
    temp.write_file("app/jobs_extra/other.tsx", b"export const x = 2;\n");
    temp.write_file("app/jobs/list.tsx", b"export const l = 2;\n");
    temp.write_file("app/jobs/nested/sub.tsx", b"export const s = 2;\n");
    temp.stage_all();
    let commit_oid = temp.commit("update bracket and module files");

    // 1. file_filter with bracket characters `[id]` must match literally without glob misinterpretation.
    let single_file = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit {
            oid: commit_oid.clone(),
        },
        module_filter: None,
        file_filter: Some("app/jobs/[id]/page.tsx".to_string()),
        ignore_whitespace: false,
    })
    .expect("bracket file filter");
    assert_eq!(single_file.files.len(), 1);
    assert_eq!(single_file.files[0].path, "app/jobs/[id]/page.tsx");
    assert_eq!(single_file.files[0].additions, 1);

    // 2. module_filter must include direct module files only (not sibling prefix `app/jobs_extra` or deeper `app/jobs/nested`).
    let module_only = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: commit_oid },
        module_filter: Some("app/jobs".to_string()),
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("module filter");
    assert_eq!(module_only.files.len(), 1);
    assert_eq!(module_only.files[0].path, "app/jobs/list.tsx");

    // 3. WorkingTree with untracked file + file_filter
    temp.write_file("app/jobs/[id]/draft.tsx", b"export const d = 1;\n");
    let wt_single = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: Some("app/jobs/[id]/draft.tsx".to_string()),
        ignore_whitespace: false,
    })
    .expect("working tree untracked file filter");
    assert_eq!(wt_single.files.len(), 1);
    assert_eq!(wt_single.files[0].status, FileChangeStatus::Added);
    assert_eq!(wt_single.files[0].path, "app/jobs/[id]/draft.tsx");
}

#[test]
fn context_rows_omit_duplicate_right_text_when_identical() {
    let mut temp = TempRepo::new("context-dedup");
    temp.write_file("src/a.rs", b"fn a() {}\nfn b() {}\nfn c() {}\n");
    temp.stage_all();
    temp.commit("initial");

    temp.write_file("src/a.rs", b"fn a() {}\nfn b_changed() {}\nfn c() {}\n");
    temp.stage_all();
    let head = temp.commit("modify middle line");

    let stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path_str(),
        target: DiffTarget::Commit { oid: head },
        module_filter: None,
        file_filter: Some("src/a.rs".to_string()),
        ignore_whitespace: false,
    })
    .expect("context dedup diff");

    let rows = &stream.files[0].rows;
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].kind, DiffRowKind::Context);
    assert_eq!(rows[0].left_text, "fn a() {}");
    assert!(
        rows[0].right_text.is_empty(),
        "identical context line should omit duplicate right_text"
    );
    assert_eq!(rows[1].kind, DiffRowKind::Modify);
    assert_eq!(rows[1].left_text, "fn b() {}");
    assert_eq!(rows[1].right_text, "fn b_changed() {}");
    assert_eq!(rows[2].kind, DiffRowKind::Context);
    assert_eq!(rows[2].left_text, "fn c() {}");
    assert!(rows[2].right_text.is_empty());
}
