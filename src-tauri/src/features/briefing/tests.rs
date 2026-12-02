use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use git2::{Repository, Signature};

use crate::contracts::{
    AiProviderKind, AppError, BriefingRequest, CodeAnchor, DiffRowKind, DiffTarget, EffortLevel,
    FileChangeStatus, FullFileDiff, GhItemKind, MinimapMarker, ModuleDiffStream, ProviderStatus,
    SendFixRequest, SplitDiffRow, VoiceReviewRequest,
};
use crate::features::ai_providers::{AiProvider, ProviderPromptRequest, ProviderPromptResponse};

use super::gh::{
    parse_gh_issue_list, parse_gh_item_detail, parse_gh_pr_list, parse_gh_pr_view, GhCliFailure,
    GhPrView,
};
use super::prompt::{
    briefing_json_schema, build_briefing_prompts, extract_anchor_context,
    parse_review_briefing_response, parse_voice_review_reply, summarize_module_diff,
};
use super::{
    ask_review_question_with_provider, generate_briefing_with_provider,
    resolve_pr_diff_target_sync, resolve_pr_diff_target_with_gh, send_fix_to_agent_with_provider,
};
use crate::contracts::DiffRequest;
use crate::features::diff_engine::get_module_diff_sync;

#[derive(Clone)]
struct MockAiProvider {
    kind: AiProviderKind,
    response_text: String,
    response_session_id: Option<String>,
    captured_requests: Arc<Mutex<Vec<ProviderPromptRequest>>>,
}

impl MockAiProvider {
    fn new(response_text: impl Into<String>, response_session_id: Option<&str>) -> Self {
        Self {
            kind: AiProviderKind::Agy,
            response_text: response_text.into(),
            response_session_id: response_session_id.map(str::to_string),
            captured_requests: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl AiProvider for MockAiProvider {
    fn kind(&self) -> AiProviderKind {
        self.kind
    }

    fn check_status(&self) -> Result<ProviderStatus, AppError> {
        unreachable!("not used in briefing unit tests")
    }

    fn execute_prompt(
        &self,
        request: &ProviderPromptRequest,
    ) -> Result<ProviderPromptResponse, AppError> {
        self.captured_requests
            .lock()
            .expect("lock poisoned")
            .push(request.clone());
        Ok(ProviderPromptResponse {
            text: self.response_text.clone(),
            session_id: self.response_session_id.clone(),
        })
    }
}

fn create_temp_repo_with_working_change() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("create temp dir");
    init_git_repo(dir.path());
    dir
}

fn init_git_repo(root: &Path) {
    let repo = Repository::init(root).expect("init repo");
    let file_path = root.join("src/auth.rs");
    fs::create_dir_all(file_path.parent().expect("parent")).expect("mkdir");
    fs::write(
        &file_path,
        "pub fn verify_token(token: &str) -> bool {\n    !token.is_empty()\n}\n",
    )
    .expect("write initial file");

    let mut index = repo.index().expect("index");
    index.add_path(Path::new("src/auth.rs")).expect("add path");
    index.write().expect("write index");
    let tree_oid = index.write_tree().expect("write tree");
    let tree = repo.find_tree(tree_oid).expect("find tree");
    let sig = Signature::now("Test User", "test@example.com").expect("sig");
    repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
        .expect("initial commit");

    // Leave an uncommitted working tree edit for DiffTarget::WorkingTree
    fs::write(
        &file_path,
        "pub fn verify_token(token: &str) -> bool {\n    let trimmed = token.trim();\n    trimmed.len() >= 8\n}\n",
    )
    .expect("write modified file");
}

// Note: use std::env::temp_dir wrapper instead of adding a `tempfile` dev-dependency.
mod tempfile {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub fn tempdir() -> std::io::Result<TempDir> {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-briefing-test-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir)?;
        Ok(TempDir(dir))
    }
}

fn sample_diff_stream() -> ModuleDiffStream {
    ModuleDiffStream {
        target: DiffTarget::WorkingTree,
        files: vec![FullFileDiff {
            path: "src/auth.rs".to_string(),
            old_path: None,
            module_path: "src".to_string(),
            file_name: "auth.rs".to_string(),
            status: FileChangeStatus::Modified,
            is_binary: false,
            old_line_count: 3,
            new_line_count: 4,
            additions: 2,
            deletions: 1,
            hidden_lines: 0,
            rows: vec![
                SplitDiffRow {
                    row_index: 0,
                    kind: DiffRowKind::Context,
                    left_line_no: Some(1),
                    right_line_no: Some(1),
                    left_text: "pub fn verify_token(token: &str) -> bool {".to_string(),
                    right_text: "pub fn verify_token(token: &str) -> bool {".to_string(),
                    left_tokens: vec![],
                    right_tokens: vec![],
                },
                SplitDiffRow {
                    row_index: 1,
                    kind: DiffRowKind::Modify,
                    left_line_no: Some(2),
                    right_line_no: Some(2),
                    left_text: "    !token.is_empty()".to_string(),
                    right_text: "    let trimmed = token.trim();".to_string(),
                    left_tokens: vec![],
                    right_tokens: vec![],
                },
                SplitDiffRow {
                    row_index: 2,
                    kind: DiffRowKind::Insert,
                    left_line_no: None,
                    right_line_no: Some(3),
                    left_text: String::new(),
                    right_text: "    trimmed.len() >= 8".to_string(),
                    left_tokens: vec![],
                    right_tokens: vec![],
                },
                SplitDiffRow {
                    row_index: 3,
                    kind: DiffRowKind::Context,
                    left_line_no: Some(3),
                    right_line_no: Some(4),
                    left_text: "}".to_string(),
                    right_text: "}".to_string(),
                    left_tokens: vec![],
                    right_tokens: vec![],
                },
            ],
        }],
        total_rows: 4,
        total_additions: 2,
        total_deletions: 1,
        minimap: Vec::<MinimapMarker>::new(),
    }
}

#[test]
fn parses_gh_pr_and_issue_lists() {
    let pr_json = r#"[
        {
            "number": 42,
            "title": "Add Whisper voice review",
            "headRefName": "feat/voice-review",
            "baseRefName": "main",
            "url": "https://github.com/org/repo/pull/42",
            "state": "OPEN"
        },
        {
            "number": 43,
            "title": "Draft fix",
            "headRefName": "",
            "baseRefName": "   ",
            "url": "",
            "state": "OPEN"
        }
    ]"#;
    let prs = parse_gh_pr_list(pr_json).expect("parse prs");
    assert_eq!(prs.len(), 2);
    assert_eq!(prs[0].number, 42);
    assert_eq!(prs[0].kind, GhItemKind::PullRequest);
    assert_eq!(prs[0].head_ref.as_deref(), Some("feat/voice-review"));
    assert_eq!(prs[0].base_ref.as_deref(), Some("main"));
    assert_eq!(
        prs[0].url.as_deref(),
        Some("https://github.com/org/repo/pull/42")
    );
    assert_eq!(prs[0].state, "OPEN");
    assert_eq!(prs[1].head_ref, None);
    assert_eq!(prs[1].base_ref, None);
    assert_eq!(prs[1].url, None);

    let issue_json = r#"[
        {
            "number": 10,
            "title": "Support mixed JP/EN voice recognition",
            "url": "https://github.com/org/repo/issues/10",
            "state": "OPEN"
        },
        {
            "number": 11,
            "title": "Issue without url",
            "state": "OPEN"
        }
    ]"#;
    let issues = parse_gh_issue_list(issue_json).expect("parse issues");
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0].number, 10);
    assert_eq!(issues[0].kind, GhItemKind::Issue);
    assert_eq!(issues[0].head_ref, None);
    assert_eq!(issues[0].base_ref, None);
    assert_eq!(
        issues[0].url.as_deref(),
        Some("https://github.com/org/repo/issues/10")
    );
    assert_eq!(issues[1].url, None);
}

#[test]
fn parses_gh_pr_view_json() {
    let json = r#"{
        "number": 42,
        "headRefName": "feat/pr-diff",
        "baseRefName": "main",
        "headRefOid": "1111111111111111111111111111111111111111",
        "baseRefOid": "2222222222222222222222222222222222222222"
    }"#;
    let view = parse_gh_pr_view(json).expect("parse pr view");
    assert_eq!(view.number, 42);
    assert_eq!(view.head_ref_name.as_deref(), Some("feat/pr-diff"));
    assert_eq!(view.base_ref_name.as_deref(), Some("main"));
    assert_eq!(
        view.head_ref_oid.as_deref(),
        Some("1111111111111111111111111111111111111111")
    );
    assert_eq!(
        view.base_ref_oid.as_deref(),
        Some("2222222222222222222222222222222222222222")
    );

    let minimal = r#"{"number": 7, "headRefName": "", "baseRefName": null}"#;
    let parsed_min = parse_gh_pr_view(minimal).expect("parse minimal pr view");
    assert_eq!(parsed_min.number, 7);
    assert_eq!(parsed_min.head_ref_name, None);
    assert_eq!(parsed_min.base_ref_name, None);
    assert_eq!(parsed_min.head_ref_oid, None);
    assert_eq!(parsed_min.base_ref_oid, None);

    assert!(parse_gh_pr_view("not-json").is_err());
}

#[test]
fn parses_gh_view_detail_with_nullable_comments() {
    let json = r#"{
        "number": 42,
        "title": "Harden token check",
        "body": "Ensure whitespace-only tokens fail.",
        "comments": [
            {"author": {"login": "alice"}, "body": "Please add min length check."},
            {"author": null, "body": "   "},
            {"author": null, "body": "Looks good overall."}
        ]
    }"#;

    let detail = parse_gh_item_detail(json, GhItemKind::PullRequest).expect("parse detail");
    assert_eq!(detail.number, 42);
    assert_eq!(detail.comments.len(), 2);
    assert_eq!(detail.comments[0].author, "alice");
    assert_eq!(detail.comments[1].author, "unknown");
}

#[test]
fn briefing_json_schema_is_valid_json() {
    let schema: serde_json::Value =
        serde_json::from_str(&briefing_json_schema()).expect("valid schema json");
    assert_eq!(schema["type"], "object");
    assert!(schema["properties"]["key_changes"].is_object());
}

#[test]
fn parses_structured_briefing_from_raw_and_fenced_json_and_fallback() {
    let request = BriefingRequest {
        repo_path: "/tmp/repo".into(),
        target: DiffTarget::WorkingTree,
        issue_number: None,
        pr_number: Some(42),
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::High,
    };

    let fenced = r#"Here is the briefing:
```json
{
  "title": "トークン検証の厳格化",
  "source_label": "PR #42",
  "goal": "空白のみのトークンを拒否し、最小文字数チェックを導入しました。",
  "key_changes": [
    {
      "summary": "trim 後の長さチェックを追加",
      "anchor": { "file_path": "src/auth.rs", "start_line": 2, "end_line": 3 }
    }
  ],
  "what_to_verify": ["8文字未満のトークンが false になること"]
}
```"#;

    let parsed = parse_review_briefing_response(fenced, &request, "PR #42", Some("sess-1".into()))
        .expect("parse fenced json");
    assert_eq!(parsed.title, "トークン検証の厳格化");
    assert_eq!(parsed.key_changes.len(), 1);
    assert_eq!(
        parsed.key_changes[0]
            .anchor
            .as_ref()
            .expect("anchor")
            .start_line,
        2
    );
    assert_eq!(parsed.session_id.as_deref(), Some("sess-1"));

    let plain_fallback =
        parse_review_briefing_response("非JSONの説明テキスト", &request, "PR #42", None)
            .expect("fallback parse");
    assert_eq!(plain_fallback.goal, "非JSONの説明テキスト");
    assert_eq!(plain_fallback.source_label, "PR #42");
    assert!(plain_fallback.key_changes.is_empty());
}

#[test]
fn parses_voice_review_reply_and_fallback() {
    let json = r#"{"answer": "trim() のあとに長さを確認しています。", "suggested_fix_summary": "定数 MIN_TOKEN_LEN を切り出す"}"#;
    let reply = parse_voice_review_reply(json, Some("sess-2".into())).expect("parse reply");
    assert_eq!(reply.answer, "trim() のあとに長さを確認しています。");
    assert_eq!(
        reply.suggested_fix_summary.as_deref(),
        Some("定数 MIN_TOKEN_LEN を切り出す")
    );
    assert_eq!(reply.session_id.as_deref(), Some("sess-2"));

    let fallback = parse_voice_review_reply("直接のテキスト回答です", None).expect("fallback");
    assert_eq!(fallback.answer, "直接のテキスト回答です");
    assert_eq!(fallback.suggested_fix_summary, None);
}

#[test]
fn summarizes_diff_and_extracts_anchor_context() {
    let stream = sample_diff_stream();
    let summary = summarize_module_diff(&stream, 2000);
    assert!(summary.contains("src/auth.rs"));
    assert!(summary.contains("trimmed.len() >= 8"));

    let anchor = CodeAnchor {
        file_path: "src/auth.rs".into(),
        start_line: 2,
        end_line: 3,
    };
    let excerpt = extract_anchor_context(&stream, &anchor, 1).expect("anchor excerpt");
    assert!(excerpt.contains("L2 (new):     let trimmed = token.trim();"));
    assert!(excerpt.contains("+ L3:     trimmed.len() >= 8"));
}

#[test]
fn build_briefing_prompt_includes_diff_and_bounds_huge_diffs() {
    let mut rows = Vec::new();
    for line in 1..=2000_u32 {
        rows.push(SplitDiffRow {
            row_index: line - 1,
            kind: if line % 20 == 0 {
                DiffRowKind::Insert
            } else {
                DiffRowKind::Context
            },
            left_line_no: None,
            right_line_no: Some(line),
            left_text: String::new(),
            right_text: format!("let value_{line} = \"{}\";", "x".repeat(60)),
            left_tokens: vec![],
            right_tokens: vec![],
        });
    }
    let huge_stream = ModuleDiffStream {
        target: DiffTarget::WorkingTree,
        files: vec![FullFileDiff {
            path: "src/large.rs".into(),
            old_path: None,
            module_path: "src".into(),
            file_name: "large.rs".into(),
            status: FileChangeStatus::Modified,
            is_binary: false,
            old_line_count: 0,
            new_line_count: 2000,
            additions: 100,
            deletions: 0,
            hidden_lines: 0,
            rows,
        }],
        total_rows: 2000,
        total_additions: 100,
        total_deletions: 0,
        minimap: vec![],
    };

    let req = BriefingRequest {
        repo_path: "/tmp/repo".into(),
        target: DiffTarget::WorkingTree,
        issue_number: None,
        pr_number: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::Medium,
    };
    let (_sys, user_prompt) =
        build_briefing_prompts(&req, None, None, &huge_stream, "Working Tree");
    assert!(user_prompt.len() < 30_000);
    assert!(user_prompt.contains("truncated to fit prompt budget"));
}

#[test]
fn generates_briefing_asks_question_and_sends_fix_with_mock_provider() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    let briefing_provider = MockAiProvider::new(
        r#"{"title":"Auth改善","source_label":"Working Tree","goal":"トークン検証を強化","key_changes":[{"summary":"長さ判定を追加","anchor":{"file_path":"src/auth.rs","start_line":2,"end_line":3}}],"what_to_verify":["短いトークンを弾くこと"]}"#,
        Some("session-brief-1"),
    );

    let briefing = generate_briefing_with_provider(
        BriefingRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::WorkingTree,
            issue_number: None,
            pr_number: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &briefing_provider,
    )
    .expect("generate briefing");

    assert_eq!(briefing.title, "Auth改善");
    assert_eq!(briefing.session_id.as_deref(), Some("session-brief-1"));
    {
        let reqs = briefing_provider.captured_requests.lock().expect("lock");
        assert!(!reqs[0].allow_edits);
        assert!(reqs[0].json_schema.is_some());
        assert!(reqs[0].prompt.contains("src/auth.rs"));
        assert!(reqs[0].prompt.contains("trimmed.len() >= 8"));
    }

    let question_provider = MockAiProvider::new(
        r#"{"answer":"前後の空白を無視しつつ8文字以上を要求しています。","suggested_fix_summary":"MIN_LENGTH 定数を定義"}"#,
        Some("session-brief-1"),
    );
    let reply = ask_review_question_with_provider(
        VoiceReviewRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::WorkingTree,
            anchor: Some(CodeAnchor {
                file_path: "src/auth.rs".into(),
                start_line: 2,
                end_line: 3,
            }),
            prompt: "この長さ条件は何文字ですか？".into(),
            session_id: Some("session-brief-1".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Medium,
        },
        &question_provider,
    )
    .expect("ask question");

    assert_eq!(reply.session_id.as_deref(), Some("session-brief-1"));
    assert!(reply.suggested_fix_summary.is_some());
    {
        let reqs = question_provider.captured_requests.lock().expect("lock");
        assert!(!reqs[0].allow_edits);
        assert_eq!(reqs[0].session_id.as_deref(), Some("session-brief-1"));
        assert!(reqs[0].prompt.contains("L2-L3"));
    }

    let fix_provider = MockAiProvider::new(
        "src/auth.rs に定数 MIN_LENGTH を追加しました。",
        Some("session-fix-2"),
    );
    let fix_result = send_fix_to_agent_with_provider(
        SendFixRequest {
            repo_path,
            target: DiffTarget::WorkingTree,
            anchor: Some(CodeAnchor {
                file_path: "src/auth.rs".into(),
                start_line: 2,
                end_line: 3,
            }),
            instruction: "8 を定数にしてください".into(),
            session_id: Some("session-brief-1".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &fix_provider,
    )
    .expect("send fix");

    assert!(fix_result.applied);
    assert_eq!(fix_result.session_id.as_deref(), Some("session-fix-2"));
    {
        let reqs = fix_provider.captured_requests.lock().expect("lock");
        assert!(reqs[0].allow_edits);
        assert!(reqs[0].json_schema.is_none());
        assert_eq!(reqs[0].session_id.as_deref(), Some("session-brief-1"));
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn setup_bare_and_clone_with_pr() -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    String,
    String,
    String,
) {
    let root = tempfile::tempdir().expect("tempdir");
    let bare_path = root.path().join("remote.git");
    let seed_path = root.path().join("seed");
    let clone_path = root.path().join("local-clone");

    fs::create_dir_all(&bare_path).expect("mkdir bare");
    fs::create_dir_all(&seed_path).expect("mkdir seed");

    run_git(&bare_path, &["init", "--bare", "--initial-branch=main"]);
    run_git(&seed_path, &["init", "--initial-branch=main"]);
    run_git(&seed_path, &["config", "user.name", "Test User"]);
    run_git(&seed_path, &["config", "user.email", "test@example.com"]);

    fs::write(seed_path.join("shared.rs"), "pub fn base() -> i32 { 1 }\n").expect("write shared");
    run_git(&seed_path, &["add", "."]);
    run_git(&seed_path, &["commit", "-m", "base commit"]);
    let merge_base_oid = run_git(&seed_path, &["rev-parse", "HEAD"]);
    run_git(
        &seed_path,
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run_git(&seed_path, &["push", "-u", "origin", "main"]);

    // Clone locally BEFORE main advances or PR refs are pushed, so local clone lacks them.
    let clone_status = std::process::Command::new("git")
        .args([
            "clone",
            bare_path.to_str().unwrap(),
            clone_path.to_str().unwrap(),
        ])
        .output()
        .expect("git clone");
    assert!(clone_status.status.success(), "git clone failed");

    // Create PR branch from merge_base_oid in seed and push to refs/pull/42/head on bare remote.
    run_git(&seed_path, &["checkout", "-b", "feat/pr-42"]);
    fs::write(seed_path.join("pr_only.rs"), "pub fn pr() -> i32 { 42 }\n").expect("write pr_only");
    run_git(&seed_path, &["add", "."]);
    run_git(&seed_path, &["commit", "-m", "pr 42 change"]);
    let pr_head_oid = run_git(&seed_path, &["rev-parse", "HEAD"]);
    run_git(&seed_path, &["push", "origin", "HEAD:refs/pull/42/head"]);

    // Advance main on bare remote after PR branched off so merge_base != main_tip.
    run_git(&seed_path, &["checkout", "main"]);
    fs::write(
        seed_path.join("main_only.rs"),
        "pub fn main_only() -> i32 { 99 }\n",
    )
    .expect("write main_only");
    run_git(&seed_path, &["add", "."]);
    run_git(&seed_path, &["commit", "-m", "advance main"]);
    let main_tip_oid = run_git(&seed_path, &["rev-parse", "HEAD"]);
    run_git(&seed_path, &["push", "origin", "main"]);

    (
        root,
        bare_path,
        clone_path,
        merge_base_oid,
        main_tip_oid,
        pr_head_oid,
    )
}

#[test]
fn resolve_pr_diff_target_fetches_missing_pr_and_base_refs_and_uses_merge_base() {
    let (_root, _bare_path, clone_path, merge_base_oid, main_tip_oid, pr_head_oid) =
        setup_bare_and_clone_with_pr();
    let repo = Repository::open(&clone_path).expect("open clone");

    // Precondition: neither main_tip_oid nor pr_head_oid exists in local clone yet.
    assert!(repo.revparse_single(&main_tip_oid).is_err());
    assert!(repo.revparse_single(&pr_head_oid).is_err());

    let target = resolve_pr_diff_target_with_gh(
        &repo,
        &clone_path,
        42,
        Ok(GhPrView {
            number: 42,
            head_ref_name: Some("feat/pr-42".to_string()),
            base_ref_name: Some("main".to_string()),
            head_ref_oid: Some(pr_head_oid.clone()),
            base_ref_oid: Some(main_tip_oid.clone()),
        }),
    )
    .expect("resolve pr diff target");

    match &target {
        DiffTarget::Range { base_oid, head_oid } => {
            assert_eq!(base_oid, &merge_base_oid);
            assert_eq!(head_oid, &pr_head_oid);
        }
        other => panic!("expected DiffTarget::Range, got {other:?}"),
    }

    // Verify fetched PR ref exists locally and get_module_diff shows only PR files.
    assert!(repo.revparse_single("refs/remotes/origin/pr/42").is_ok());
    let stream = get_module_diff_sync(DiffRequest {
        repo_path: clone_path.to_string_lossy().into_owned(),
        target,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("diff for resolved PR target");
    let paths: Vec<&str> = stream.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, vec!["pr_only.rs"]);
}

#[test]
fn resolve_pr_diff_target_falls_back_to_local_pr_refs_when_gh_unavailable() {
    let (_root, _bare_path, clone_path, merge_base_oid, _main_tip_oid, pr_head_oid) =
        setup_bare_and_clone_with_pr();
    let repo = Repository::open(&clone_path).expect("open clone");

    // Even when `gh` is unauthenticated/unavailable, bare remote + refs/pull/42/head resolves.
    let target =
        resolve_pr_diff_target_with_gh(&repo, &clone_path, 42, Err(GhCliFailure::NotAuthenticated))
            .expect("fallback resolve pr diff target");

    match target {
        DiffTarget::Range { base_oid, head_oid } => {
            assert_eq!(base_oid, merge_base_oid);
            assert_eq!(head_oid, pr_head_oid);
        }
        other => panic!("expected DiffTarget::Range, got {other:?}"),
    }

    // Also verify purely local refs/remotes/origin/pr/<n> resolution when remote fetch fails.
    run_git(
        &clone_path,
        &[
            "remote",
            "set-url",
            "origin",
            "/nonexistent/gitbrief-remote.git",
        ],
    );
    let target_local_only =
        resolve_pr_diff_target_with_gh(&repo, &clone_path, 42, Err(GhCliFailure::NotFound))
            .expect("local-only pr ref fallback");
    match target_local_only {
        DiffTarget::Range { base_oid, head_oid } => {
            assert_eq!(base_oid, merge_base_oid);
            assert_eq!(head_oid, pr_head_oid);
        }
        other => panic!("expected DiffTarget::Range, got {other:?}"),
    }
}

#[test]
fn resolve_pr_diff_target_returns_clear_japanese_errors_when_unresolvable() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().into_owned();
    let repo = Repository::open(temp.path()).expect("open temp repo");

    let zero_err = resolve_pr_diff_target_sync(repo_path.clone(), 0).expect_err("pr 0 rejected");
    assert!(matches!(zero_err, AppError::InvalidRevision(_)));

    let missing_repo_err = resolve_pr_diff_target_sync("/nonexistent/gitbrief/repo".into(), 12)
        .expect_err("missing repo rejected");
    assert!(matches!(missing_repo_err, AppError::RepoNotFound(_)));

    let unauth_err =
        resolve_pr_diff_target_with_gh(&repo, temp.path(), 12, Err(GhCliFailure::NotAuthenticated))
            .expect_err("unauthenticated error");
    assert!(unauth_err.to_string().contains("gh auth login"));

    let not_found_err =
        resolve_pr_diff_target_with_gh(&repo, temp.path(), 99, Err(GhCliFailure::NotFound))
            .expect_err("gh missing error");
    assert!(not_found_err.to_string().contains("PR #99"));

    let pr_not_found_err =
        resolve_pr_diff_target_with_gh(&repo, temp.path(), 999, Err(GhCliFailure::PrNotFound))
            .expect_err("pr not found error");
    assert!(pr_not_found_err.to_string().contains("PR #999"));

    let unresolvable_oid_err = resolve_pr_diff_target_with_gh(
        &repo,
        temp.path(),
        55,
        Ok(GhPrView {
            number: 55,
            head_ref_name: Some("feat/missing".into()),
            base_ref_name: Some("main".into()),
            head_ref_oid: Some("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".into()),
            base_ref_oid: Some("cafebabecafebabecafebabecafebabecafebabe".into()),
        }),
    )
    .expect_err("missing commit oids error");
    assert!(unresolvable_oid_err.to_string().contains("PR #55"));
}
