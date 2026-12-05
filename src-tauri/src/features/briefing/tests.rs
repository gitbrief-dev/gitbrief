use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use git2::{Repository, Signature};

use crate::contracts::{
    AiProviderKind, AppError, BriefingGenerationMode, BriefingGranularity, BriefingRequest,
    BriefingScenario, BriefingScopeOptions, ClosePrRequest, CodeAnchor, CommitWalkthroughRequest,
    DiffRowKind, DiffTarget, EffortLevel, FileChangeStatus, FileStepPriority,
    FileWalkthroughContextSummary, FileWalkthroughRequest, FullFileDiff, GhDiffSide, GhItemKind,
    MergePrMethod, MergePrRequest, MinimapMarker, ModuleDiffStream, OverviewChangeCategory,
    PostPrInlineCommentRequest, PrOverviewRequest, PrReviewVerdict, ProviderStatus,
    RefineVoiceDraftRequest, SendFixRequest, SplitDiffRow, SubmitPrReviewRequest, VoiceDraftKind,
    VoiceReviewRequest,
};
use crate::features::ai_providers::{AiProvider, ProviderPromptRequest, ProviderPromptResponse};

use super::gh::{
    classify_gh_failure, fetch_pr_and_issues_with_runner, fetch_pr_view_with_runner,
    format_gh_action_error, merge_gh_error_output, parse_gh_issue_list, parse_gh_item_detail,
    parse_gh_pr_list, parse_gh_pr_view, GhCliFailure, GhPrView, GhRunner,
};
use super::prompt::{
    briefing_json_schema, build_briefing_prompts, build_commit_walkthrough_prompts,
    build_file_walkthrough_prompts, build_pr_overview_prompts, build_refine_voice_draft_prompts,
    commit_walkthrough_json_schema, extract_anchor_context, extract_file_hunks,
    file_walkthrough_json_schema, is_boilerplate_skip_file, parse_commit_walkthrough_response,
    parse_file_walkthrough_response, parse_pr_overview_response,
    parse_pr_overview_response_for_commits, parse_review_briefing_response,
    parse_voice_draft_refinement_response, parse_voice_review_reply, pr_overview_json_schema,
    pr_overview_json_schema_for, pr_overview_json_schema_for_granularity, summarize_module_diff,
    voice_draft_refinement_json_schema,
};
use super::{
    ask_review_question_with_provider, close_pull_request, close_pull_request_with_runner,
    collect_target_commits, collect_target_pr_units, generate_briefing_with_provider,
    generate_commit_walkthrough, generate_commit_walkthrough_with_deps, generate_file_walkthrough,
    generate_file_walkthrough_with_deps, generate_pr_overview, generate_pr_overview_with_deps,
    merge_pull_request, merge_pull_request_with_runner, post_pr_inline_comment,
    post_pr_inline_comment_with_runner, refine_voice_draft, refine_voice_draft_with_provider,
    resolve_pr_diff_target_sync, resolve_pr_diff_target_with_gh, send_fix_to_agent_with_provider,
    submit_pr_review, submit_pr_review_with_runner,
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
    assert_eq!(view.author_login, None);

    let minimal = r#"{"number": 7, "headRefName": "", "baseRefName": null}"#;
    let parsed_min = parse_gh_pr_view(minimal).expect("parse minimal pr view");
    assert_eq!(parsed_min.number, 7);
    assert_eq!(parsed_min.head_ref_name, None);
    assert_eq!(parsed_min.base_ref_name, None);
    assert_eq!(parsed_min.head_ref_oid, None);
    assert_eq!(parsed_min.base_ref_oid, None);
    assert_eq!(parsed_min.author_login, None);

    assert!(parse_gh_pr_view("not-json").is_err());
}

#[test]
fn parses_gh_pr_list_author_and_bot_detection() {
    let pr_json = r#"[
        {
            "number": 101,
            "title": "Bot PR via app prefix",
            "headRefName": "feat/bot-pr",
            "baseRefName": "main",
            "url": "https://github.com/org/repo/pull/101",
            "state": "OPEN",
            "author": {"login": "app/gitbrief-agent", "is_bot": false}
        },
        {
            "number": 102,
            "title": "Bot PR via [bot] suffix",
            "headRefName": "feat/bot-suffix",
            "baseRefName": "main",
            "state": "OPEN",
            "author": {"login": "gitbrief-agent[bot]", "is_bot": false}
        },
        {
            "number": 103,
            "title": "Bot PR via is_bot flag",
            "headRefName": "feat/bot-flag",
            "baseRefName": "main",
            "state": "OPEN",
            "author": {"login": "automation-actor", "is_bot": true}
        },
        {
            "number": 104,
            "title": "Human user PR",
            "headRefName": "feat/human-pr",
            "baseRefName": "main",
            "state": "OPEN",
            "author": {"login": "kkm-horikawa", "is_bot": false}
        },
        {
            "number": 105,
            "title": "Null author PR",
            "headRefName": "feat/null-author",
            "baseRefName": "main",
            "state": "OPEN",
            "author": null
        }
    ]"#;

    let prs = parse_gh_pr_list(pr_json).expect("parse pr list with authors");
    assert_eq!(prs.len(), 5);

    assert_eq!(prs[0].author_login.as_deref(), Some("app/gitbrief-agent"));
    assert!(prs[0].is_bot_author);

    assert_eq!(prs[1].author_login.as_deref(), Some("gitbrief-agent[bot]"));
    assert!(prs[1].is_bot_author);

    assert_eq!(prs[2].author_login.as_deref(), Some("automation-actor"));
    assert!(prs[2].is_bot_author);

    assert_eq!(prs[3].author_login.as_deref(), Some("kkm-horikawa"));
    assert!(!prs[3].is_bot_author);

    assert_eq!(prs[4].author_login, None);
    assert!(!prs[4].is_bot_author);

    let runner = MockGhRunner::new(vec![
        Ok(r#"[{"number":101,"title":"Bot PR","headRefName":"feat/bot","baseRefName":"main","state":"OPEN","author":{"login":"app/gitbrief-agent","is_bot":true}}]"#.into()),
        Ok("[]".into()),
    ]);
    let fetched = fetch_pr_and_issues_with_runner(Path::new("/tmp/repo"), &runner)
        .expect("fetch_pr_and_issues_with_runner succeeds");
    assert_eq!(fetched.len(), 1);
    assert_eq!(
        fetched[0].author_login.as_deref(),
        Some("app/gitbrief-agent")
    );
    assert!(fetched[0].is_bot_author);
    let calls = runner.calls();
    assert_eq!(
        calls[0].args,
        vec![
            "pr",
            "list",
            "--limit",
            "25",
            "--state",
            "open",
            "--json",
            "number,title,headRefName,baseRefName,url,state,author"
        ]
    );
}

#[test]
fn parses_gh_pr_view_author_and_requests_author_field() {
    for (raw_author, expected_login) in [
        (
            r#"{"login": "app/gitbrief-agent", "is_bot": true}"#,
            Some("app/gitbrief-agent"),
        ),
        (
            r#"{"login": "gitbrief-agent[bot]", "is_bot": false}"#,
            Some("gitbrief-agent[bot]"),
        ),
        (
            r#"{"login": "kkm-horikawa", "is_bot": false}"#,
            Some("kkm-horikawa"),
        ),
        (r#"null"#, None),
        (r#"{"login": "   ", "is_bot": false}"#, None),
    ] {
        let json = format!(
            r#"{{
                "number": 42,
                "headRefName": "feat/pr-author",
                "baseRefName": "main",
                "headRefOid": "1111111111111111111111111111111111111111",
                "baseRefOid": "2222222222222222222222222222222222222222",
                "author": {raw_author}
            }}"#
        );
        let view = parse_gh_pr_view(&json).expect("parse pr view with author");
        assert_eq!(view.author_login.as_deref(), expected_login);
    }

    let runner = MockGhRunner::new(vec![Ok(
        r#"{"number":42,"headRefName":"feat/bot","baseRefName":"main","author":{"login":"app/gitbrief-agent","is_bot":true}}"#.into(),
    )]);
    let view = fetch_pr_view_with_runner(Path::new("/tmp/repo"), 42, &runner)
        .expect("fetch_pr_view_with_runner succeeds");
    assert_eq!(view.author_login.as_deref(), Some("app/gitbrief-agent"));
    assert_eq!(
        runner.calls()[0].args,
        vec![
            "pr",
            "view",
            "42",
            "--json",
            "number,headRefName,baseRefName,headRefOid,baseRefOid,author"
        ]
    );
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
    let output = crate::git_env::git_command()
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
    let clone_status = crate::git_env::git_command()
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
            author_login: None,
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
            author_login: None,
        }),
    )
    .expect_err("missing commit oids error");
    assert!(unresolvable_oid_err.to_string().contains("PR #55"));
}

#[derive(Debug, Clone)]
struct RecordedGhCall {
    repo_path: PathBuf,
    args: Vec<String>,
    stdin: Option<String>,
}

#[test]
fn list_failure_is_distinct_from_an_empty_repository() {
    let repo = Path::new("/tmp/repo");
    let empty = MockGhRunner::new(vec![Ok("[]".into()), Ok("[]".into())]);
    assert!(fetch_pr_and_issues_with_runner(repo, &empty)
        .unwrap()
        .is_empty());
    for responses in [
        vec![Err(GhCliFailure::NotFound)],
        vec![Ok("[]".into()), Err(GhCliFailure::NotAuthenticated)],
        vec![Ok("[]".into()), Ok("invalid".into())],
    ] {
        assert!(fetch_pr_and_issues_with_runner(repo, &MockGhRunner::new(responses)).is_err());
    }
}

struct MockGhRunner {
    responses: Mutex<VecDeque<Result<String, GhCliFailure>>>,
    calls: Mutex<Vec<RecordedGhCall>>,
}

impl MockGhRunner {
    fn new(responses: Vec<Result<String, GhCliFailure>>) -> Self {
        Self {
            responses: Mutex::new(VecDeque::from(responses)),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<RecordedGhCall> {
        self.calls
            .lock()
            .expect("gh mock calls lock poisoned")
            .clone()
    }

    fn record_and_pop(
        &self,
        repo_path: &Path,
        args: &[&str],
        stdin: Option<&str>,
    ) -> Result<String, GhCliFailure> {
        self.calls
            .lock()
            .expect("gh mock calls lock poisoned")
            .push(RecordedGhCall {
                repo_path: repo_path.to_path_buf(),
                args: args.iter().map(|s| (*s).to_string()).collect(),
                stdin: stdin.map(str::to_string),
            });
        self.responses
            .lock()
            .expect("gh mock responses lock poisoned")
            .pop_front()
            .unwrap_or(Err(GhCliFailure::NotFound))
    }
}

impl GhRunner for MockGhRunner {
    fn run(&self, repo_path: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
        self.record_and_pop(repo_path, args, None)
    }

    fn run_with_stdin(
        &self,
        repo_path: &Path,
        args: &[&str],
        stdin_data: &str,
    ) -> Result<String, GhCliFailure> {
        self.record_and_pop(repo_path, args, Some(stdin_data))
    }
}

fn create_temp_repo_with_multi_file_and_multi_hunk_changes() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("create temp dir");
    let root = dir.path();
    let repo = Repository::init(root).expect("init repo");

    let mut auth_lines: Vec<String> = (1..=30)
        .map(|i| match i {
            2 => "    !token.is_empty()".to_string(),
            25 => "    let fallback_timeout = 30;".to_string(),
            _ => format!("// line {i}"),
        })
        .collect();
    auth_lines[0] = "pub fn verify_token(token: &str) -> bool {".to_string();
    auth_lines[29] = "}".to_string();

    let files = [
        ("src/auth.rs", auth_lines.join("\n") + "\n"),
        (
            "src/session.rs",
            "pub fn start_session() -> bool {\n    true\n}\n".to_string(),
        ),
        (
            "src/other.rs",
            "pub fn unrelated_helper() -> &'static str {\n    \"BEFORE_OTHER\"\n}\n".to_string(),
        ),
        (
            "Cargo.lock",
            "version = 3\n[[package]]\nname = \"demo\"\n".to_string(),
        ),
        ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n".to_string()),
        (
            "tests/fixtures/auth_fixture.json",
            "{\"ok\":true}\n".to_string(),
        ),
        (
            "src/__snapshots__/auth.snap",
            "// snapshot v1\n".to_string(),
        ),
    ];

    let mut index = repo.index().expect("index");
    for (rel, content) in &files {
        let full = root.join(rel);
        fs::create_dir_all(full.parent().expect("parent")).expect("mkdir");
        fs::write(&full, content).expect("write initial");
        index.add_path(Path::new(rel)).expect("stage initial");
    }
    index.write().expect("write index");
    let tree_oid = index.write_tree().expect("write tree");
    let tree = repo.find_tree(tree_oid).expect("find tree");
    let sig = Signature::now("Test User", "test@example.com").expect("sig");
    repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
        .expect("initial commit");

    // Modify files in working tree: auth.rs has two well-separated hunks (around L2-L3 and L25-L26)
    let mut updated_auth = auth_lines;
    updated_auth[1] = "    let trimmed = token.trim();".to_string();
    updated_auth.insert(2, "    trimmed.len() >= 8".to_string());
    // Index 25 shifted by 1 due to insert -> index 25 is original line 25
    updated_auth[25] = "    let fallback_timeout = 60;".to_string();

    fs::write(root.join("src/auth.rs"), updated_auth.join("\n") + "\n").expect("update auth.rs");
    fs::write(
        root.join("src/session.rs"),
        "pub fn start_session() -> bool {\n    validate_expiry()\n}\n",
    )
    .expect("update session.rs");
    fs::write(
        root.join("src/other.rs"),
        "pub fn unrelated_helper() -> &'static str {\n    \"AFTER_OTHER_SECRET_TOKEN\"\n}\n",
    )
    .expect("update other.rs");
    fs::write(
        root.join("Cargo.lock"),
        "version = 3\n[[package]]\nname = \"demo\"\nversion = \"0.2.0\"\n",
    )
    .expect("update Cargo.lock");
    fs::write(
        root.join("pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\nimporters: {}\n",
    )
    .expect("update pnpm-lock.yaml");
    fs::write(
        root.join("tests/fixtures/auth_fixture.json"),
        "{\"ok\":true,\"minLen\":8}\n",
    )
    .expect("update fixture");
    fs::write(root.join("src/__snapshots__/auth.snap"), "// snapshot v2\n").expect("update snap");

    dir
}

#[test]
fn pr_overview_json_schema_is_valid_json_and_defines_required_fields() {
    let schema: serde_json::Value =
        serde_json::from_str(&pr_overview_json_schema()).expect("valid pr_overview schema");
    assert_eq!(schema["type"], "object");
    let required = schema["required"].as_array().expect("required array");
    for field in [
        "title",
        "source_label",
        "scope_badge",
        "who_and_problem",
        "overall_approach",
        "file_order",
    ] {
        assert!(
            required.iter().any(|v| v == field),
            "missing required field {field}"
        );
    }
    let priority_enum = schema["properties"]["file_order"]["items"]["properties"]["priority"]
        ["enum"]
        .as_array()
        .expect("priority enum");
    assert_eq!(priority_enum.len(), 3);
}

#[test]
fn boilerplate_file_detector_identifies_locks_snapshots_and_fixtures() {
    assert!(is_boilerplate_skip_file("Cargo.lock"));
    assert!(is_boilerplate_skip_file("pnpm-lock.yaml"));
    assert!(is_boilerplate_skip_file("src/generated/bindings.ts"));
    assert!(is_boilerplate_skip_file(
        "src/__snapshots__/Button.test.tsx.snap"
    ));
    assert!(is_boilerplate_skip_file("tests/fixtures/pr_42.json"));
    assert!(!is_boilerplate_skip_file("src/features/briefing/mod.rs"));
    assert!(!is_boilerplate_skip_file("src/features/briefing/tests.rs"));
}

#[test]
fn pr_overview_merges_incomplete_ai_output_and_steers_boilerplate_to_skip() {
    let temp = create_temp_repo_with_multi_file_and_multi_hunk_changes();
    let repo_path = temp.path().to_string_lossy().to_string();

    let gh_runner = MockGhRunner::new(vec![
        Ok(r#"{
            "number": 8,
            "title": "レビュー案内を段階表示にして迷子を防ぐ",
            "body": "変更ファイルが多いPRでも利用者が順番に確認できるようにしたい。",
            "comments": []
        }"#
        .to_string()),
        Ok(r#"{
            "number": 8,
            "title": "大量ファイルPRのレビュー負荷軽減",
            "body": "全体から詳細へ順に追いやすくする。",
            "comments": []
        }"#
        .to_string()),
    ]);

    // AI marks Cargo.lock as must_review (wrong!), omits several files, and hallucinates src/ghost.rs.
    let ai_response = r#"```json
{
  "title": "PR全体の案内と確認順序の整理",
  "source_label": "PR #8",
  "scope_badge": "レビュー案内フロー",
  "who_and_problem": "変更数が多いPRを確認する責任者が、最初から細部に埋もれて判断に時間がかかる困りごとを解決します。",
  "overall_approach": "最初に利用者の目的と全体方針を示し、重要な業務ファイルから順に案内する流れに整えました。",
  "file_order": [
    {
      "file_path": "Cargo.lock",
      "priority": "must_review",
      "reason": "依存情報",
      "default_skip": false
    },
    {
      "file_path": "src/ghost.rs",
      "priority": "must_review",
      "reason": "存在しないファイル",
      "default_skip": false
    },
    {
      "file_path": "src/auth.rs",
      "priority": "must_review",
      "reason": "認証条件の中核ルールを更新しています",
      "default_skip": false
    }
  ]
}
```"#;
    let provider = MockAiProvider::new(ai_response, Some("sess-overview-42"));

    let request = PrOverviewRequest {
        repo_path,
        target: DiffTarget::WorkingTree,
        issue_number: Some(8),
        pr_number: Some(8),
        scope: BriefingScopeOptions {
            include_pr_overview: true,
            include_file_guide: true,
            include_hunk_walkthrough: true,
        },
        mode: BriefingGenerationMode::OnDemand,
        granularity: BriefingGranularity::ByFile,
        scenario: BriefingScenario::PrReview,
        range_label: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::High,
    };

    let overview = generate_pr_overview_with_deps(request, &provider, &gh_runner)
        .expect("pr overview should succeed");

    assert_eq!(overview.title, "PR全体の案内と確認順序の整理");
    assert_eq!(overview.source_label, "PR #8");
    assert_eq!(overview.scope_badge, "レビュー案内フロー");
    assert!(overview.who_and_problem.contains("責任者"));
    assert_eq!(overview.session_id.as_deref(), Some("sess-overview-42"));

    // Verify hallucinated path removed and all 7 real changed files present with 1-based step_index.
    assert_eq!(overview.file_order.len(), 7);
    assert!(!overview
        .file_order
        .iter()
        .any(|s| s.file_path == "src/ghost.rs"));
    for (idx, step) in overview.file_order.iter().enumerate() {
        assert_eq!(step.step_index, (idx + 1) as u32);
    }

    // MustReview file comes first, omitted non-boilerplate files come before skip_recommended.
    assert_eq!(overview.file_order[0].file_path, "src/auth.rs");
    assert_eq!(
        overview.file_order[0].priority,
        FileStepPriority::MustReview
    );
    assert!(!overview.file_order[0].default_skip);
    assert_eq!(overview.file_order[0].additions, 3);
    assert_eq!(overview.file_order[0].deletions, 2);

    let session_step = overview
        .file_order
        .iter()
        .find(|s| s.file_path == "src/session.rs")
        .expect("missing file completed");
    assert_eq!(session_step.priority, FileStepPriority::Related);
    assert!(!session_step.default_skip);

    for skip_path in [
        "Cargo.lock",
        "pnpm-lock.yaml",
        "tests/fixtures/auth_fixture.json",
        "src/__snapshots__/auth.snap",
    ] {
        let step = overview
            .file_order
            .iter()
            .find(|s| s.file_path == skip_path)
            .unwrap_or_else(|| panic!("expected boilerplate file {skip_path}"));
        assert_eq!(step.priority, FileStepPriority::SkipRecommended);
        assert!(step.default_skip, "{skip_path} should default_skip=true");
    }

    // Verify prompt rules: business language only (no raw runtime/engine names) and json_schema set.
    let captured = provider.captured_requests.lock().expect("lock");
    assert_eq!(captured.len(), 1);
    assert!(!captured[0].allow_edits);
    assert!(captured[0].json_schema.is_some());
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(
            !sys.contains(forbidden) && !captured[0].prompt.contains(forbidden),
            "prompt must not expose forbidden term {forbidden}"
        );
    }
    assert!(captured[0]
        .prompt
        .contains("レビュー案内を段階表示にして迷子を防ぐ"));
}

#[test]
fn pr_overview_falls_back_cleanly_on_plain_text_and_rejects_empty_response() {
    let temp = create_temp_repo_with_multi_file_and_multi_hunk_changes();
    let diff_stream = get_module_diff_sync(DiffRequest {
        repo_path: temp.path().to_string_lossy().into_owned(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("diff stream");

    let req = PrOverviewRequest {
        repo_path: temp.path().to_string_lossy().into_owned(),
        target: DiffTarget::WorkingTree,
        issue_number: None,
        pr_number: Some(8),
        scope: BriefingScopeOptions {
            include_pr_overview: true,
            include_file_guide: true,
            include_hunk_walkthrough: true,
        },
        mode: BriefingGenerationMode::EagerAll,
        granularity: BriefingGranularity::ByFile,
        scenario: BriefingScenario::PrReview,
        range_label: None,
        provider: AiProviderKind::Claude,
        model_id: "sonnet".into(),
        effort: EffortLevel::Medium,
    };

    let (sys, user) = build_pr_overview_prompts(&req, None, None, &diff_stream, "PR #8");
    assert!(!sys.is_empty());
    assert!(user.contains("一括生成"));

    let fallback = parse_pr_overview_response(
        "利用者が迷わない順に主要ファイルから確認する構成です。",
        &req,
        None,
        None,
        &diff_stream,
        "PR #8",
        Some("sess-fallback".into()),
    )
    .expect("plain fallback succeeds");

    assert_eq!(fallback.session_id.as_deref(), Some("sess-fallback"));
    assert_eq!(fallback.file_order.len(), 7);
    assert_eq!(
        fallback.file_order[0].priority,
        FileStepPriority::MustReview
    );
    assert!(fallback
        .file_order
        .iter()
        .filter(|s| s.file_path == "Cargo.lock" || s.file_path == "pnpm-lock.yaml")
        .all(|s| s.priority == FileStepPriority::SkipRecommended && s.default_skip));

    let empty_err =
        parse_pr_overview_response("   ", &req, None, None, &diff_stream, "PR #8", None)
            .expect_err("empty response must error");
    assert!(matches!(empty_err, AppError::ProviderUnavailable(_)));
}

#[test]
fn generate_pr_overview_async_command_runs_on_background_thread() {
    let err = tauri::async_runtime::block_on(generate_pr_overview(PrOverviewRequest {
        repo_path: "/nonexistent/gitbrief/repo".into(),
        target: DiffTarget::WorkingTree,
        issue_number: None,
        pr_number: None,
        scope: BriefingScopeOptions {
            include_pr_overview: true,
            include_file_guide: true,
            include_hunk_walkthrough: true,
        },
        mode: BriefingGenerationMode::OnDemand,
        granularity: BriefingGranularity::ByFile,
        scenario: BriefingScenario::PrReview,
        range_label: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::Low,
    }))
    .expect_err("nonexistent repo should fail via run_blocking");
    assert!(matches!(err, AppError::RepoNotFound(_)));
}

#[test]
fn file_walkthrough_json_schema_matches_include_hunks_flag() {
    let with_hunks: serde_json::Value =
        serde_json::from_str(&file_walkthrough_json_schema(true)).expect("schema with hunks");
    assert!(with_hunks["properties"]["hunks"].is_object());
    assert!(with_hunks["required"]
        .as_array()
        .expect("required")
        .iter()
        .any(|v| v == "hunks"));

    let without_hunks: serde_json::Value =
        serde_json::from_str(&file_walkthrough_json_schema(false)).expect("schema without hunks");
    assert!(without_hunks["properties"].get("hunks").is_none());
    assert!(!without_hunks["required"]
        .as_array()
        .expect("required")
        .iter()
        .any(|v| v == "hunks"));
}

#[test]
fn file_walkthrough_uses_single_file_filter_inherits_context_and_aligns_hunk_anchors() {
    let temp = create_temp_repo_with_multi_file_and_multi_hunk_changes();
    let repo_path = temp.path().to_string_lossy().to_string();

    // Verify extracted hunks on src/auth.rs directly first.
    let single_stream = get_module_diff_sync(DiffRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: Some("src/auth.rs".into()),
        ignore_whitespace: false,
    })
    .expect("single file diff");
    assert_eq!(single_stream.files.len(), 1);
    let extracted = extract_file_hunks(&single_stream.files[0]);
    assert_eq!(extracted.len(), 2);
    assert_eq!(extracted[0].index, 1);
    assert_eq!(extracted[0].start_line, 2);
    assert_eq!(extracted[0].end_line, 3);
    assert_eq!(extracted[1].index, 2);
    assert_eq!(extracted[1].start_line, 26);
    assert_eq!(extracted[1].end_line, 26);

    // AI returns an out-of-range anchor (9999) for hunk 2; backend must clamp/realign it to real diff lines.
    let ai_json = r#"{
  "file_role": "利用者が入力した合言葉の形式を整え、安全な長さかどうかを判定する役割を担います。",
  "call_path": [
    { "label": "ログイン画面の入力送信", "kind": "entry", "is_current": false },
    { "label": "認証チェック窓口 (auth.rs)", "kind": "current_file", "is_current": true }
  ],
  "hunks": [
    {
      "index": 1,
      "title": "入力前後の空白除去と最小文字数チェック",
      "anchor": { "file_path": "src/auth.rs", "start_line": 2, "end_line": 3 },
      "role": "余分な空白を取り除き、短い入力を弾きます。",
      "before_behavior": "空文字でなければ通過していました。",
      "business_reason": "空白だけの誤送信で不正な状態にならないようにするためです。"
    },
    {
      "index": 2,
      "title": "待機時間の既定値を延長",
      "anchor": { "file_path": "wrong/path.rs", "start_line": 9999, "end_line": 10005 },
      "role": "待機上限時間を安全な長さへ延ばします。",
      "before_behavior": "30秒でタイムアウトしていました。",
      "business_reason": "回線が混み合う時間帯でも途中失敗を減らすためです。"
    }
  ],
  "context_takeaway": "auth.rs は空白のみの入力を拒否し、待機時間の上限を引き上げました。"
}"#;

    let provider = MockAiProvider::new(ai_json, Some("sess-walk-2"));
    let gh_runner = MockGhRunner::new(vec![]);

    let walkthrough = generate_file_walkthrough_with_deps(
        FileWalkthroughRequest {
            repo_path,
            target: DiffTarget::WorkingTree,
            file_path: "src/auth.rs".into(),
            issue_number: Some(8),
            pr_number: Some(8),
            include_hunk_walkthrough: true,
            pr_goal_context: "ログイン時の誤入力防止と安定性向上".into(),
            reviewed_contexts: vec![FileWalkthroughContextSummary {
                file_path: "src/session.rs".into(),
                summary: "有効期限の確認へ切り替わりました。".into(),
            }],
            session_id: Some("sess-overview-42".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &provider,
        &gh_runner,
    )
    .expect("file walkthrough should succeed");

    assert_eq!(walkthrough.file_path, "src/auth.rs");
    assert_eq!(walkthrough.session_id.as_deref(), Some("sess-walk-2"));
    assert_eq!(walkthrough.call_path.len(), 2);
    assert!(walkthrough.call_path[1].is_current);
    assert_eq!(walkthrough.hunks.len(), 2);

    assert_eq!(walkthrough.hunks[0].index, 1);
    assert_eq!(walkthrough.hunks[0].anchor.file_path, "src/auth.rs");
    assert_eq!(walkthrough.hunks[0].anchor.start_line, 2);
    assert_eq!(walkthrough.hunks[0].anchor.end_line, 3);

    assert_eq!(walkthrough.hunks[1].index, 2);
    assert_eq!(walkthrough.hunks[1].anchor.file_path, "src/auth.rs");
    assert_eq!(walkthrough.hunks[1].anchor.start_line, 26);
    assert_eq!(walkthrough.hunks[1].anchor.end_line, 26);

    // Verify token-saving single-file diff, context inheritance, session_id, and business-language prompt.
    let captured = provider.captured_requests.lock().expect("lock");
    assert_eq!(captured.len(), 1);
    assert!(!captured[0].allow_edits);
    assert_eq!(captured[0].session_id.as_deref(), Some("sess-overview-42"));
    assert!(captured[0]
        .prompt
        .contains("ログイン時の誤入力防止と安定性向上"));
    assert!(captured[0]
        .prompt
        .contains("有効期限の確認へ切り替わりました。"));
    assert!(captured[0].prompt.contains("src/auth.rs"));
    assert!(
        !captured[0].prompt.contains("AFTER_OTHER_SECRET_TOKEN"),
        "prompt must only load the requested single file diff"
    );
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(
            !sys.contains(forbidden) && !captured[0].prompt.contains(forbidden),
            "walkthrough prompt must not contain {forbidden}"
        );
    }
    // pr_goal_context was provided, so no extra gh CLI call should be needed.
    assert!(gh_runner.calls().is_empty());
}

#[test]
fn file_walkthrough_omits_hunks_when_include_hunk_walkthrough_is_false() {
    let temp = create_temp_repo_with_multi_file_and_multi_hunk_changes();
    let repo_path = temp.path().to_string_lossy().to_string();

    let ai_json_with_extra_hunks = r#"{
  "file_role": "認証ルールを担当します。",
  "call_path": [{ "label": "入口" }],
  "hunks": [
    {
      "index": 1,
      "title": "不要なはずのHunk",
      "anchor": { "file_path": "src/auth.rs", "start_line": 2, "end_line": 3 },
      "role": "r",
      "before_behavior": "b",
      "business_reason": "br"
    }
  ],
  "context_takeaway": "auth.rs の役割を確認しました。"
}"#;

    let provider = MockAiProvider::new(ai_json_with_extra_hunks, None);
    let gh_runner = MockGhRunner::new(vec![]);

    let walkthrough = generate_file_walkthrough_with_deps(
        FileWalkthroughRequest {
            repo_path,
            target: DiffTarget::WorkingTree,
            file_path: "src/auth.rs".into(),
            issue_number: None,
            pr_number: None,
            include_hunk_walkthrough: false,
            pr_goal_context: "全体概要".into(),
            reviewed_contexts: vec![],
            session_id: Some("sess-keep".into()),
            provider: AiProviderKind::Codex,
            model_id: "gpt-5.4".into(),
            effort: EffortLevel::Medium,
        },
        &provider,
        &gh_runner,
    )
    .expect("file walkthrough without hunks succeeds");

    assert!(
        walkthrough.hunks.is_empty(),
        "hunks must be empty when include_hunk_walkthrough is false"
    );
    assert_eq!(walkthrough.session_id.as_deref(), Some("sess-keep"));
    assert!(walkthrough.call_path.iter().any(|step| step.is_current));
}

#[test]
fn file_walkthrough_falls_back_cleanly_on_plain_text_and_validates_inputs() {
    let temp = create_temp_repo_with_multi_file_and_multi_hunk_changes();
    let repo_path = temp.path().to_string_lossy().to_string();
    let stream = get_module_diff_sync(DiffRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::WorkingTree,
        module_filter: None,
        file_filter: Some("src/auth.rs".into()),
        ignore_whitespace: false,
    })
    .expect("single diff");
    let file_diff = &stream.files[0];
    let hunks = extract_file_hunks(file_diff);

    let req = FileWalkthroughRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::WorkingTree,
        file_path: "src/auth.rs".into(),
        issue_number: None,
        pr_number: None,
        include_hunk_walkthrough: true,
        pr_goal_context: String::new(),
        reviewed_contexts: vec![],
        session_id: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::Medium,
    };

    let (_sys, prompt) = build_file_walkthrough_prompts(&req, file_diff, &hunks, None);
    assert!(prompt.contains("Hunk #1"));
    assert!(prompt.contains("Hunk #2"));

    let fallback = parse_file_walkthrough_response(
        "利用者の認証入力を安全にチェックするための更新です。",
        &req,
        file_diff,
        &hunks,
        None,
    )
    .expect("fallback succeeds");
    assert_eq!(fallback.hunks.len(), 2);
    assert_eq!(fallback.hunks[0].anchor.start_line, 2);
    assert_eq!(fallback.hunks[1].anchor.start_line, 26);
    assert!(fallback.call_path.iter().any(|s| s.is_current));

    let provider = MockAiProvider::new("{}", None);
    let gh_runner = MockGhRunner::new(vec![]);
    let empty_path_err = generate_file_walkthrough_with_deps(
        FileWalkthroughRequest {
            file_path: "   ".into(),
            ..req.clone()
        },
        &provider,
        &gh_runner,
    )
    .expect_err("empty path rejected");
    assert!(matches!(empty_path_err, AppError::InvalidRevision(_)));

    let missing_file_err = generate_file_walkthrough_with_deps(
        FileWalkthroughRequest {
            file_path: "src/does_not_exist.rs".into(),
            ..req
        },
        &provider,
        &gh_runner,
    )
    .expect_err("missing diff file rejected");
    assert!(matches!(missing_file_err, AppError::InvalidRevision(_)));

    let async_err =
        tauri::async_runtime::block_on(generate_file_walkthrough(FileWalkthroughRequest {
            repo_path: "/nonexistent/gitbrief/repo".into(),
            target: DiffTarget::WorkingTree,
            file_path: "src/auth.rs".into(),
            issue_number: None,
            pr_number: None,
            include_hunk_walkthrough: false,
            pr_goal_context: String::new(),
            reviewed_contexts: vec![],
            session_id: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Low,
        }))
        .expect_err("async error propagates via run_blocking");
    assert!(matches!(async_err, AppError::RepoNotFound(_)));
}

#[test]
fn extract_file_hunks_handles_pure_deletions_and_caps_huge_hunk_counts() {
    let delete_only_file = FullFileDiff {
        path: "src/legacy.rs".into(),
        old_path: None,
        module_path: "src".into(),
        file_name: "legacy.rs".into(),
        status: FileChangeStatus::Modified,
        is_binary: false,
        old_line_count: 8,
        new_line_count: 6,
        additions: 0,
        deletions: 2,
        hidden_lines: 0,
        rows: vec![
            SplitDiffRow {
                row_index: 0,
                kind: DiffRowKind::Context,
                left_line_no: Some(4),
                right_line_no: Some(4),
                left_text: "// keep".into(),
                right_text: "// keep".into(),
                left_tokens: vec![],
                right_tokens: vec![],
            },
            SplitDiffRow {
                row_index: 1,
                kind: DiffRowKind::Delete,
                left_line_no: Some(5),
                right_line_no: None,
                left_text: "// removed 1".into(),
                right_text: String::new(),
                left_tokens: vec![],
                right_tokens: vec![],
            },
            SplitDiffRow {
                row_index: 2,
                kind: DiffRowKind::Delete,
                left_line_no: Some(6),
                right_line_no: None,
                left_text: "// removed 2".into(),
                right_text: String::new(),
                left_tokens: vec![],
                right_tokens: vec![],
            },
        ],
    };

    let delete_hunks = extract_file_hunks(&delete_only_file);
    assert_eq!(delete_hunks.len(), 1);
    assert_eq!(delete_hunks[0].start_line, 5);
    assert_eq!(delete_hunks[0].end_line, 6);

    // 16 separated changes (gap 10 > 7) should be capped to 12 in ascending order.
    let mut rows = Vec::new();
    for i in 1..=160_u32 {
        let is_change = i % 10 == 1;
        rows.push(SplitDiffRow {
            row_index: i - 1,
            kind: if is_change {
                DiffRowKind::Insert
            } else {
                DiffRowKind::Context
            },
            left_line_no: None,
            right_line_no: Some(i),
            left_text: String::new(),
            right_text: format!("line {i}"),
            left_tokens: vec![],
            right_tokens: vec![],
        });
    }
    let many_hunks_file = FullFileDiff {
        path: "src/many.rs".into(),
        old_path: None,
        module_path: "src".into(),
        file_name: "many.rs".into(),
        status: FileChangeStatus::Modified,
        is_binary: false,
        old_line_count: 144,
        new_line_count: 160,
        additions: 16,
        deletions: 0,
        hidden_lines: 0,
        rows,
    };
    let capped = extract_file_hunks(&many_hunks_file);
    assert_eq!(capped.len(), 12);
    assert!(capped
        .windows(2)
        .all(|w| w[0].index + 1 == w[1].index && w[0].start_line < w[1].start_line));
}

#[test]
fn submit_pr_review_builds_expected_gh_args_and_validates_body() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    // 1. Approve with empty body -> --approve without --body, resolved meta returned.
    let approve_runner = MockGhRunner::new(vec![
        Ok("✓ Approved pull request #42\n".into()),
        Ok(
            r#"{"headRefName":"feat/review-flow","url":"https://github.com/org/repo/pull/42"}"#
                .into(),
        ),
    ]);
    let approve_res = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            verdict: PrReviewVerdict::Approve,
            body: "   ".into(),
        },
        &approve_runner,
    )
    .expect("approve with empty body succeeds");

    assert_eq!(approve_res.action, "approve");
    assert_eq!(approve_res.pr_number, 42);
    assert_eq!(approve_res.head_ref.as_deref(), Some("feat/review-flow"));
    assert_eq!(
        approve_res.url.as_deref(),
        Some("https://github.com/org/repo/pull/42")
    );
    let approve_calls = approve_runner.calls();
    assert_eq!(
        approve_calls[0].repo_path,
        fs::canonicalize(temp.path()).expect("canonical temp path")
    );
    assert_eq!(
        approve_calls[0].args,
        vec!["pr", "review", "42", "--approve"]
    );

    // 2. RequestChanges with empty body -> rejected before invoking gh.
    let rc_empty_runner = MockGhRunner::new(vec![]);
    let rc_err = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            verdict: PrReviewVerdict::RequestChanges,
            body: "   ".into(),
        },
        &rc_empty_runner,
    )
    .expect_err("empty request changes body must be rejected");
    assert!(matches!(rc_err, AppError::GitError(msg) if msg.contains("Request Changes")));
    assert!(rc_empty_runner.calls().is_empty());

    // 3. RequestChanges with body -> --request-changes --body ...
    let rc_runner = MockGhRunner::new(vec![
        Ok("https://github.com/org/repo/pull/42#pullrequestreview-1\n".into()),
        Err(GhCliFailure::NotFound),
    ]);
    let rc_res = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            verdict: PrReviewVerdict::RequestChanges,
            body: "テストを追加してください".into(),
        },
        &rc_runner,
    )
    .expect("request changes succeeds");
    assert_eq!(rc_res.action, "request_changes");
    assert_eq!(
        rc_res.url.as_deref(),
        Some("https://github.com/org/repo/pull/42#pullrequestreview-1")
    );
    assert_eq!(
        rc_runner.calls()[0].args,
        vec![
            "pr",
            "review",
            "42",
            "--request-changes",
            "--body",
            "テストを追加してください"
        ]
    );

    // 4. Comment with empty body rejected, with body -> --comment --body ...
    let comment_empty = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            verdict: PrReviewVerdict::Comment,
            body: "".into(),
        },
        &rc_empty_runner,
    )
    .expect_err("empty comment rejected");
    assert!(matches!(comment_empty, AppError::GitError(_)));

    let comment_runner = MockGhRunner::new(vec![Ok(String::new()), Err(GhCliFailure::NotFound)]);
    let comment_res = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path,
            pr_number: 42,
            verdict: PrReviewVerdict::Comment,
            body: "確認しました".into(),
        },
        &comment_runner,
    )
    .expect("comment succeeds");
    assert_eq!(comment_res.action, "comment");
    assert_eq!(
        comment_runner.calls()[0].args,
        vec!["pr", "review", "42", "--comment", "--body", "確認しました"]
    );
}

#[test]
fn merge_pull_request_supports_all_methods_delete_branch_and_head_ref() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    for (method, expected_flag, expected_action, delete_branch) in [
        (MergePrMethod::Merge, "--merge", "merge", false),
        (MergePrMethod::Squash, "--squash", "squash", true),
        (MergePrMethod::Rebase, "--rebase", "rebase", false),
    ] {
        let runner = MockGhRunner::new(vec![
            Ok("✓ Merged pull request #15\n".into()),
            Ok(
                r#"{"headRefName":"feat/pr-15","url":"https://github.com/org/repo/pull/15"}"#
                    .into(),
            ),
        ]);
        let res = merge_pull_request_with_runner(
            MergePrRequest {
                repo_path: repo_path.clone(),
                pr_number: 15,
                method,
                delete_branch,
            },
            &runner,
        )
        .expect("merge succeeds");

        assert_eq!(res.action, expected_action);
        assert_eq!(res.pr_number, 15);
        assert_eq!(res.head_ref.as_deref(), Some("feat/pr-15"));
        assert_eq!(
            res.url.as_deref(),
            Some("https://github.com/org/repo/pull/15")
        );

        let mut expected_args = vec!["pr", "merge", "15", expected_flag];
        if delete_branch {
            expected_args.push("--delete-branch");
        }
        assert_eq!(runner.calls()[0].args, expected_args);
    }
}

#[test]
fn close_pull_request_passes_optional_comment_and_delete_branch() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    let runner_with_opts = MockGhRunner::new(vec![
        Ok("✓ Closed pull request #21\n".into()),
        Ok(r#"{"headRefName":"feat/old-21","url":"https://github.com/org/repo/pull/21"}"#.into()),
    ]);
    let res = close_pull_request_with_runner(
        ClosePrRequest {
            repo_path: repo_path.clone(),
            pr_number: 21,
            comment: Some("別PRで対応するためクローズします".into()),
            delete_branch: true,
        },
        &runner_with_opts,
    )
    .expect("close with comment succeeds");

    assert_eq!(res.action, "close");
    assert_eq!(res.head_ref.as_deref(), Some("feat/old-21"));
    assert_eq!(
        runner_with_opts.calls()[0].args,
        vec![
            "pr",
            "close",
            "21",
            "--comment",
            "別PRで対応するためクローズします",
            "--delete-branch"
        ]
    );

    let runner_minimal = MockGhRunner::new(vec![Ok(String::new()), Err(GhCliFailure::NotFound)]);
    let min_res = close_pull_request_with_runner(
        ClosePrRequest {
            repo_path,
            pr_number: 22,
            comment: Some("   ".into()),
            delete_branch: false,
        },
        &runner_minimal,
    )
    .expect("close without comment succeeds");
    assert_eq!(min_res.action, "close");
    assert_eq!(runner_minimal.calls()[0].args, vec!["pr", "close", "22"]);
}

#[test]
fn pr_actions_return_clear_japanese_errors_and_async_wrappers_validate_inputs() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    let unauth_runner = MockGhRunner::new(vec![Err(GhCliFailure::NotAuthenticated)]);
    let err = merge_pull_request_with_runner(
        MergePrRequest {
            repo_path: repo_path.clone(),
            pr_number: 77,
            method: MergePrMethod::Squash,
            delete_branch: false,
        },
        &unauth_runner,
    )
    .expect_err("unauth error");
    assert!(err.to_string().contains("gh auth login"));

    let not_found_runner = MockGhRunner::new(vec![Err(GhCliFailure::PrNotFound)]);
    let err_nf = close_pull_request_with_runner(
        ClosePrRequest {
            repo_path: repo_path.clone(),
            pr_number: 88,
            comment: None,
            delete_branch: false,
        },
        &not_found_runner,
    )
    .expect_err("pr not found");
    assert!(err_nf.to_string().contains("PR #88"));

    let cmd_fail_runner = MockGhRunner::new(vec![Err(GhCliFailure::CommandFailed {
        exit_code: Some(1),
        reason: "required status check pending".into(),
    })]);
    let err_cmd = submit_pr_review_with_runner(
        SubmitPrReviewRequest {
            repo_path,
            pr_number: 99,
            verdict: PrReviewVerdict::Approve,
            body: String::new(),
        },
        &cmd_fail_runner,
    )
    .expect_err("command failed");
    assert!(err_cmd.to_string().contains("PR #99"));
    assert!(err_cmd
        .to_string()
        .contains("required status check pending"));

    let expected_self_approve_guidance = "自分が作成した PR は GitHub 仕様上自己 Approve できません。確認済みコメント付きでの Merge または次回からの Agent Bot 名義での PR 作成をご利用ください。";
    for raw_err in [
        "GraphQL: Can not approve your own pull request (addPullRequestReview)",
        "failed to create review: Pull request author cannot approve their own pull request",
        "gh: Unprocessable Entity (HTTP 422)\n{\"message\":\"Unprocessable Entity\",\"errors\":[\"Review cannot be created by pull request author\"]}",
        "You cannot approve your own pull request",
    ] {
        let classified = classify_gh_failure(Some(1), raw_err, &raw_err.to_lowercase());
        assert!(
            matches!(&classified, GhCliFailure::CommandFailed { reason, .. } if reason.contains(expected_self_approve_guidance)),
            "expected self-approve guidance from classify_gh_failure for `{raw_err}`, got {classified:?}"
        );

        let formatted_from_classified = format_gh_action_error("レビュー提出", 42, &classified);
        assert!(
            matches!(&formatted_from_classified, AppError::GitError(msg) if msg.contains("PR #42") && msg.contains(expected_self_approve_guidance)),
            "unexpected formatted error: {formatted_from_classified}"
        );

        let formatted_from_raw = format_gh_action_error(
            "レビュー提出",
            42,
            &GhCliFailure::CommandFailed {
                exit_code: Some(1),
                reason: raw_err.to_string(),
            },
        );
        assert!(
            matches!(&formatted_from_raw, AppError::GitError(msg) if msg.contains("PR #42") && msg.contains(expected_self_approve_guidance)),
            "unexpected formatted raw error: {formatted_from_raw}"
        );

        let self_approve_runner = MockGhRunner::new(vec![Err(classified)]);
        let review_err = submit_pr_review_with_runner(
            SubmitPrReviewRequest {
                repo_path: temp.path().to_string_lossy().to_string(),
                pr_number: 42,
                verdict: PrReviewVerdict::Approve,
                body: String::new(),
            },
            &self_approve_runner,
        )
        .expect_err("self approve rejected with guidance");
        assert!(review_err.to_string().contains(expected_self_approve_guidance));
    }

    assert_eq!(
        classify_gh_failure(
            Some(1),
            "Could not resolve to a PullRequest",
            "could not resolve to a pullrequest"
        ),
        GhCliFailure::PrNotFound
    );
    assert_eq!(
        classify_gh_failure(
            Some(1),
            "not logged into any GitHub hosts",
            "not logged into any github hosts"
        ),
        GhCliFailure::NotAuthenticated
    );

    // Async wrappers through crate::run_blocking reject pr_number = 0 cleanly.
    let async_review_err =
        tauri::async_runtime::block_on(submit_pr_review(SubmitPrReviewRequest {
            repo_path: "/nonexistent".into(),
            pr_number: 0,
            verdict: PrReviewVerdict::Approve,
            body: String::new(),
        }))
        .expect_err("pr 0 rejected");
    assert!(matches!(async_review_err, AppError::InvalidRevision(_)));

    let async_merge_err = tauri::async_runtime::block_on(merge_pull_request(MergePrRequest {
        repo_path: "/nonexistent".into(),
        pr_number: 0,
        method: MergePrMethod::Merge,
        delete_branch: false,
    }))
    .expect_err("pr 0 rejected");
    assert!(matches!(async_merge_err, AppError::InvalidRevision(_)));

    let async_close_err = tauri::async_runtime::block_on(close_pull_request(ClosePrRequest {
        repo_path: "/nonexistent".into(),
        pr_number: 0,
        comment: None,
        delete_branch: false,
    }))
    .expect_err("pr 0 rejected");
    assert!(matches!(async_close_err, AppError::InvalidRevision(_)));

    let async_inline_err =
        tauri::async_runtime::block_on(post_pr_inline_comment(PostPrInlineCommentRequest {
            repo_path: "/nonexistent".into(),
            pr_number: 0,
            file_path: "src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "コメント".into(),
        }))
        .expect_err("pr 0 rejected");
    assert!(matches!(async_inline_err, AppError::InvalidRevision(_)));
}

#[test]
fn post_pr_inline_comment_single_line_right_normalizes_path_and_omits_start_line() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    let runner = MockGhRunner::new(vec![
        Ok(r#"{"number": 42, "headRefOid": "abc1234567890def"}"#.into()),
        Ok(
            r#"{"id": 987654321, "html_url": "https://github.com/org/repo/pull/42#discussion_r987654321"}"#
                .into(),
        ),
    ]);

    let result = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            file_path: "./src/auth.rs".into(),
            start_line: 3,
            end_line: 3,
            side: GhDiffSide::Right,
            body: "  境界チェックを確認してください  ".into(),
        },
        &runner,
    )
    .expect("single line inline comment succeeds");

    assert_eq!(result.comment_id.as_deref(), Some("987654321"));
    assert_eq!(result.pr_number, 42);
    assert_eq!(
        result.url.as_deref(),
        Some("https://github.com/org/repo/pull/42#discussion_r987654321")
    );
    assert!(result.summary.contains("src/auth.rs:L3"));
    assert!(result.summary.contains("インラインコメント"));

    let calls = runner.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(
        calls[0].repo_path,
        fs::canonicalize(temp.path()).expect("canonical temp path")
    );
    assert_eq!(
        calls[0].args,
        vec![
            "pr",
            "view",
            "42",
            "--json",
            "number,headRefName,baseRefName,headRefOid,baseRefOid,author"
        ]
    );
    assert_eq!(calls[0].stdin, None);

    assert_eq!(
        calls[1].args,
        vec![
            "api",
            "-X",
            "POST",
            "repos/{owner}/{repo}/pulls/42/comments",
            "--input",
            "-"
        ]
    );
    let payload_str = calls[1].stdin.as_deref().expect("stdin payload recorded");
    let payload: serde_json::Value = serde_json::from_str(payload_str).expect("valid json payload");
    assert_eq!(payload["body"], "境界チェックを確認してください");
    assert_eq!(payload["commit_id"], "abc1234567890def");
    assert_eq!(payload["path"], "src/auth.rs");
    assert_eq!(payload["line"], 3);
    assert_eq!(payload["side"], "RIGHT");
    assert!(payload.get("start_line").is_none());
    assert!(payload.get("start_side").is_none());

    // Leading slash path, string comment id, and minimal JSON response also work cleanly.
    let runner_str_id = MockGhRunner::new(vec![
        Ok(r#"{"number": 43, "headRefOid": "111222333"}"#.into()),
        Ok(r#"{"id": "comment-str-1", "html_url": ""}"#.into()),
    ]);
    let res2 = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path,
            pr_number: 43,
            file_path: "/src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "確認OK".into(),
        },
        &runner_str_id,
    )
    .expect("string id and leading slash succeed");
    assert_eq!(res2.comment_id.as_deref(), Some("comment-str-1"));
    assert_eq!(res2.url, None);
    let payload2: serde_json::Value =
        serde_json::from_str(runner_str_id.calls()[1].stdin.as_deref().expect("stdin"))
            .expect("json");
    assert_eq!(payload2["path"], "src/auth.rs");
}

#[test]
fn post_pr_inline_comment_supports_multiline_left_and_suggestion_with_leading_at() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    let suggestion_body = "@alice\nこちらへ置き換えると簡潔です。\n```suggestion\nlet trimmed = token.trim();\n!trimmed.is_empty()\n```";
    let runner = MockGhRunner::new(vec![
        Ok(r#"{"number": 77, "headRefOid": "feedface1234"}"#.into()),
        Ok(
            r#"{"id": 555, "html_url": "https://github.com/org/repo/pull/77#discussion_r555"}"#
                .into(),
        ),
    ]);

    let result = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 77,
            file_path: "src/auth.rs".into(),
            start_line: 10,
            end_line: 14,
            side: GhDiffSide::Left,
            body: suggestion_body.into(),
        },
        &runner,
    )
    .expect("multiline suggestion comment succeeds");

    assert_eq!(result.comment_id.as_deref(), Some("555"));
    assert!(result.summary.contains("src/auth.rs:L10-L14"));
    assert!(result.summary.contains("修正提案（Suggestion）"));

    let calls = runner.calls();
    assert_eq!(calls.len(), 2);
    // Ensure body with leading `@` and newlines is passed only on stdin, never as CLI args.
    assert!(!calls[1].args.iter().any(|arg| arg.contains("@alice")));
    assert!(!calls[1].args.iter().any(|arg| arg.contains("suggestion")));

    let payload: serde_json::Value =
        serde_json::from_str(calls[1].stdin.as_deref().expect("stdin")).expect("json");
    assert_eq!(payload["body"], suggestion_body);
    assert_eq!(payload["commit_id"], "feedface1234");
    assert_eq!(payload["path"], "src/auth.rs");
    assert_eq!(payload["line"], 14);
    assert_eq!(payload["side"], "LEFT");
    assert_eq!(payload["start_line"], 10);
    assert_eq!(payload["start_side"], "LEFT");

    // Multiline RIGHT side also populates start_side = "RIGHT".
    let runner_right = MockGhRunner::new(vec![
        Ok(r#"{"number": 78, "headRefOid": "deadbeef"}"#.into()),
        Ok(r#"{}"#.into()),
    ]);
    let res_right = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path,
            pr_number: 78,
            file_path: "src/auth.rs".into(),
            start_line: 2,
            end_line: 5,
            side: GhDiffSide::Right,
            body: "複数行コメント".into(),
        },
        &runner_right,
    )
    .expect("multiline right succeeds");
    assert_eq!(res_right.comment_id, None);
    assert_eq!(res_right.url, None);
    let payload_right: serde_json::Value =
        serde_json::from_str(runner_right.calls()[1].stdin.as_deref().expect("stdin"))
            .expect("json");
    assert_eq!(payload_right["line"], 5);
    assert_eq!(payload_right["side"], "RIGHT");
    assert_eq!(payload_right["start_line"], 2);
    assert_eq!(payload_right["start_side"], "RIGHT");
}

#[test]
fn post_pr_inline_comment_rejects_invalid_inputs_and_missing_head_oid() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();
    let empty_runner = MockGhRunner::new(vec![]);

    let zero_pr = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 0,
            file_path: "src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "ok".into(),
        },
        &empty_runner,
    )
    .expect_err("pr 0 rejected");
    assert!(matches!(zero_pr, AppError::InvalidRevision(_)));

    for bad_path in ["", "   ", "./", "/"] {
        let err = post_pr_inline_comment_with_runner(
            PostPrInlineCommentRequest {
                repo_path: repo_path.clone(),
                pr_number: 42,
                file_path: bad_path.into(),
                start_line: 1,
                end_line: 1,
                side: GhDiffSide::Right,
                body: "ok".into(),
            },
            &empty_runner,
        )
        .expect_err("empty file path rejected");
        assert!(matches!(err, AppError::InvalidRevision(_)));
    }

    let zero_start = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 0,
            end_line: 2,
            side: GhDiffSide::Right,
            body: "ok".into(),
        },
        &empty_runner,
    )
    .expect_err("start_line 0 rejected");
    assert!(matches!(zero_start, AppError::InvalidRevision(_)));

    let inverted_range = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 5,
            end_line: 3,
            side: GhDiffSide::Right,
            body: "ok".into(),
        },
        &empty_runner,
    )
    .expect_err("end_line < start_line rejected");
    assert!(matches!(inverted_range, AppError::InvalidRevision(_)));

    let empty_body = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "  \n\t ".into(),
        },
        &empty_runner,
    )
    .expect_err("empty body rejected");
    assert!(matches!(empty_body, AppError::GitError(_)));
    assert!(empty_runner.calls().is_empty());

    let missing_oid_runner =
        MockGhRunner::new(vec![Ok(r#"{"number": 42, "headRefOid": ""}"#.into())]);
    let missing_oid_err = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path,
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "ok".into(),
        },
        &missing_oid_runner,
    )
    .expect_err("missing headRefOid rejected");
    assert!(matches!(missing_oid_err, AppError::GitError(msg) if msg.contains("headRefOid")));
    assert_eq!(missing_oid_runner.calls().len(), 1);
}

#[test]
fn post_pr_inline_comment_maps_422_and_gh_failures_to_japanese_errors() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    for (raw_reason, expected_fragment) in [
        (
            "gh: Unprocessable Entity (HTTP 422): Line could not be resolved",
            "差分に含まれていません",
        ),
        (
            "pull_request_review_thread.line must be part of the diff",
            "差分に含まれていません",
        ),
        (
            "Path could not be resolved",
            "ファイルが PR の差分に含まれていません",
        ),
        ("gh: Validation Failed (HTTP 422)", "HTTP 422"),
    ] {
        let runner = MockGhRunner::new(vec![
            Ok(r#"{"number": 42, "headRefOid": "abc123"}"#.into()),
            Err(GhCliFailure::CommandFailed {
                exit_code: Some(1),
                reason: raw_reason.into(),
            }),
        ]);
        let err = post_pr_inline_comment_with_runner(
            PostPrInlineCommentRequest {
                repo_path: repo_path.clone(),
                pr_number: 42,
                file_path: "src/auth.rs".into(),
                start_line: 1,
                end_line: 1,
                side: GhDiffSide::Right,
                body: "確認してください".into(),
            },
            &runner,
        )
        .expect_err("422 failure should map to clear Japanese error");
        assert!(
            matches!(&err, AppError::GitError(msg) if msg.contains(expected_fragment)),
            "unexpected error for `{raw_reason}`: {err}"
        );
    }

    // Verify stderr+stdout combination and 422 classification end-to-end.
    let combined = merge_gh_error_output(
        "gh: Unprocessable Entity (HTTP 422)",
        r#"{"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","field":"line","code":"custom","message":"Line could not be resolved (not found in diff)"}]}"#,
    );
    let classified = classify_gh_failure(Some(1), &combined, &combined.to_lowercase());
    assert!(matches!(
        &classified,
        GhCliFailure::CommandFailed { reason, .. } if reason.contains("Line could not be resolved")
    ));
    let runner_classified = MockGhRunner::new(vec![
        Ok(r#"{"number": 42, "headRefOid": "abc123"}"#.into()),
        Err(classified),
    ]);
    let err_classified = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path: repo_path.clone(),
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 999,
            end_line: 999,
            side: GhDiffSide::Right,
            body: "行チェック".into(),
        },
        &runner_classified,
    )
    .expect_err("classified 422 converts cleanly");
    assert!(err_classified
        .to_string()
        .contains("差分に含まれていません"));

    let unauth_runner = MockGhRunner::new(vec![Err(GhCliFailure::NotAuthenticated)]);
    let unauth_err = post_pr_inline_comment_with_runner(
        PostPrInlineCommentRequest {
            repo_path,
            pr_number: 42,
            file_path: "src/auth.rs".into(),
            start_line: 1,
            end_line: 1,
            side: GhDiffSide::Right,
            body: "ok".into(),
        },
        &unauth_runner,
    )
    .expect_err("unauth error");
    assert!(unauth_err.to_string().contains("gh auth login"));
}

#[test]
fn voice_draft_refinement_schema_and_prompts_cover_all_kinds() {
    let schema: serde_json::Value =
        serde_json::from_str(&voice_draft_refinement_json_schema()).expect("valid schema json");
    assert_eq!(schema["type"], "object");
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["required"], serde_json::json!(["refined_text"]));
    assert_eq!(schema["properties"]["refined_text"]["type"], "string");

    for (kind, expected_marker) in [
        (VoiceDraftKind::CodeComment, "インラインレビューコメント"),
        (VoiceDraftKind::PrReply, "PR レビュー総評・返信"),
        (
            VoiceDraftKind::AiQuestion,
            "AI アシスタントへの質問・修正指示",
        ),
        (VoiceDraftKind::CommitMessage, "日本語コミットメッセージ"),
        (
            VoiceDraftKind::PrDescription,
            "Pull Request のタイトル・説明文",
        ),
    ] {
        let req = RefineVoiceDraftRequest {
            repo_path: "/tmp/repo".into(),
            raw_text: "えーと、トークンの長さ確認を整理したい".into(),
            kind,
            file_path: Some("src/auth.rs".into()),
            anchor: Some(CodeAnchor {
                file_path: "src/auth.rs".into(),
                start_line: 2,
                end_line: 4,
            }),
            provider: AiProviderKind::Agy,
            model_id: "gemini-4-neon-high".into(),
            available_model_ids: vec![],
        };
        let (sys, prompt) = build_refine_voice_draft_prompts(&req);
        assert!(sys.contains(expected_marker), "sys missing marker: {sys}");
        assert!(prompt.contains("src/auth.rs"));
        assert!(prompt.contains("L2-L4"));
        assert!(prompt.contains("えーと、トークンの長さ確認を整理したい"));
        for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
            assert!(
                !sys.contains(forbidden) && !prompt.contains(forbidden),
                "unexpected forbidden term `{forbidden}` in prompt"
            );
        }
    }
}

#[test]
fn refine_voice_draft_with_provider_selects_fast_model_handles_fallbacks_and_validates() {
    let temp = create_temp_repo_with_working_change();
    let repo_path = temp.path().to_string_lossy().to_string();

    // 1. CodeComment with JSON response + Agy lightweight model selection.
    let provider_json = MockAiProvider::new(
        r#"{"refined_text":"空文字や空白のみのトークンを拒否するチェックを追加してください。"}"#,
        Some("ignored-session"),
    );
    let code_comment_res = refine_voice_draft_with_provider(
        RefineVoiceDraftRequest {
            repo_path: repo_path.clone(),
            raw_text: "えーと、あのー、空文字や空白のみのトークンを弾くチェック入れてください"
                .into(),
            kind: VoiceDraftKind::CodeComment,
            file_path: Some("src/auth.rs".into()),
            anchor: Some(CodeAnchor {
                file_path: "src/auth.rs".into(),
                start_line: 2,
                end_line: 3,
            }),
            provider: AiProviderKind::Agy,
            model_id: "gemini-4-neon-high".into(),
            available_model_ids: vec![
                "gemini-4-neon-high".into(),
                "gemini-4-hydrogen-medium".into(),
                "gemini-4-hydrogen-low".into(),
            ],
        },
        &provider_json,
    )
    .expect("code comment refinement succeeds");

    assert_eq!(
        code_comment_res.refined_text,
        "空文字や空白のみのトークンを拒否するチェックを追加してください。"
    );
    assert_eq!(code_comment_res.used_model_id, "gemini-4-hydrogen-low");
    assert_eq!(code_comment_res.used_effort, EffortLevel::Low);

    let captured = provider_json
        .captured_requests
        .lock()
        .expect("lock")
        .clone();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].model_id, "gemini-4-hydrogen-low");
    assert_eq!(captured[0].effort, EffortLevel::Low);
    assert_eq!(captured[0].repo_path, repo_path);
    assert!(!captured[0].allow_edits);
    assert_eq!(captured[0].session_id, None);
    assert!(captured[0].json_schema.is_some());

    // 2. PrReply with plain-text fallback containing AI preamble + wrapper fence (and empty repo_path fallback).
    let provider_plain = MockAiProvider::new(
        "はい、以下のように整形しました。\n\n```markdown\n修正ありがとうございます。動作も問題ありませんでした。\n```",
        None,
    );
    let pr_reply_res = refine_voice_draft_with_provider(
        RefineVoiceDraftRequest {
            repo_path: "   ".into(),
            raw_text: "えっと、修正ありがとう。動作もオッケーでした".into(),
            kind: VoiceDraftKind::PrReply,
            file_path: None,
            anchor: None,
            provider: AiProviderKind::Claude,
            model_id: "claude-opus-4-5".into(),
            available_model_ids: vec!["claude-opus-4-5".into(), "claude-haiku-4-5".into()],
        },
        &provider_plain,
    )
    .expect("pr reply fallback refinement succeeds");

    assert_eq!(
        pr_reply_res.refined_text,
        "修正ありがとうございます。動作も問題ありませんでした。"
    );
    assert_eq!(pr_reply_res.used_model_id, "claude-haiku-4-5");
    assert_eq!(pr_reply_res.used_effort, EffortLevel::Low);
    let plain_req = provider_plain
        .captured_requests
        .lock()
        .expect("lock")
        .clone();
    assert!(!plain_req[0].repo_path.trim().is_empty());
    assert!(Path::new(&plain_req[0].repo_path).is_dir());

    // 3. CommitMessage with fenced JSON response + Codex lightweight model.
    let provider_commit = MockAiProvider::new(
        "```json\n{\"refined_text\":\"fix(auth): 空白のみのトークンを拒否するよう修正\\n\\ntrim後の文字数を確認するよう変更\"}\n```",
        None,
    );
    let commit_res = refine_voice_draft_with_provider(
        RefineVoiceDraftRequest {
            repo_path: repo_path.clone(),
            raw_text: "えーと、空白だけのトークンを拒否するように認証処理を直した".into(),
            kind: VoiceDraftKind::CommitMessage,
            file_path: None,
            anchor: None,
            provider: AiProviderKind::Codex,
            model_id: "gpt-5.4".into(),
            available_model_ids: vec!["gpt-5.4".into(), "gpt-5.4-mini".into()],
        },
        &provider_commit,
    )
    .expect("commit message refinement succeeds");

    assert_eq!(
        commit_res.refined_text,
        "fix(auth): 空白のみのトークンを拒否するよう修正\n\ntrim後の文字数を確認するよう変更"
    );
    assert_eq!(commit_res.used_model_id, "gpt-5.4-mini");
    assert_eq!(commit_res.used_effort, EffortLevel::Low);

    // 3b. PrDescription with Markdown structured JSON response & schema propagation.
    let provider_pr_desc = MockAiProvider::new(
        r###"{"refined_text":"## 変更概要\n- Agent Bot 名義での PR 作成に対応\n\n## 確認観点\n- 作成された PR を本人アカウントで Approve できること"}"###,
        None,
    );
    let pr_desc_res = refine_voice_draft_with_provider(
        RefineVoiceDraftRequest {
            repo_path: repo_path.clone(),
            raw_text: "えーと、Agent Bot 名義で PR を作れるようにしたので、確認観点として本人アカウントで Approve できるか見たい".into(),
            kind: VoiceDraftKind::PrDescription,
            file_path: None,
            anchor: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-4-neon-high".into(),
            available_model_ids: vec![
                "gemini-4-neon-high".into(),
                "gemini-4-hydrogen-low".into(),
            ],
        },
        &provider_pr_desc,
    )
    .expect("pr description refinement succeeds");
    assert_eq!(
        pr_desc_res.refined_text,
        "## 変更概要\n- Agent Bot 名義での PR 作成に対応\n\n## 確認観点\n- 作成された PR を本人アカウントで Approve できること"
    );
    let pr_desc_reqs = provider_pr_desc
        .captured_requests
        .lock()
        .expect("lock")
        .clone();
    assert_eq!(
        pr_desc_reqs[0].json_schema.as_deref(),
        Some(voice_draft_refinement_json_schema().as_str())
    );
    assert!(pr_desc_reqs[0]
        .prompt
        .contains("Pull Request のタイトル・説明文"));
    assert_eq!(
        parse_voice_draft_refinement_response(
            "はい、以下に整形しました。\n\n```markdown\n## 変更概要\n- Bot で PR 作成\n```",
            "元の発話"
        ),
        "## 変更概要\n- Bot で PR 作成"
    );

    // 4. Parser preserves suggestion code blocks and falls back safely on empty/preamble-only/broken-json outputs.
    assert_eq!(
        parse_voice_draft_refinement_response("```suggestion\nlet x = 1;\n```", "fallback text"),
        "```suggestion\nlet x = 1;\n```"
    );
    assert_eq!(
        parse_voice_draft_refinement_response("はい、承知しました。", "  元の発話テキスト  "),
        "元の発話テキスト"
    );
    assert_eq!(
        parse_voice_draft_refinement_response("{\"refined_text\": \"broken", "  元の発話  "),
        "元の発話"
    );
    assert_eq!(
        parse_voice_draft_refinement_response("   ", "  元の発話  "),
        "元の発話"
    );
    assert_eq!(
        parse_voice_draft_refinement_response("はい、確認しました。", "元の発話"),
        "はい、確認しました。"
    );

    // 5. Empty raw_text is rejected before calling provider (both sync helper and async command).
    let empty_provider = MockAiProvider::new("{}", None);
    let empty_err = refine_voice_draft_with_provider(
        RefineVoiceDraftRequest {
            repo_path,
            raw_text: "   \n\t ".into(),
            kind: VoiceDraftKind::AiQuestion,
            file_path: None,
            anchor: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-4-neon-high".into(),
            available_model_ids: vec![],
        },
        &empty_provider,
    )
    .expect_err("empty raw_text rejected");
    assert!(matches!(empty_err, AppError::IoError(_)));
    assert!(empty_provider
        .captured_requests
        .lock()
        .expect("lock")
        .is_empty());

    let async_empty_err =
        tauri::async_runtime::block_on(refine_voice_draft(RefineVoiceDraftRequest {
            repo_path: String::new(),
            raw_text: "   ".into(),
            kind: VoiceDraftKind::CodeComment,
            file_path: None,
            anchor: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-4-neon-high".into(),
            available_model_ids: vec![],
        }))
        .expect_err("async empty raw_text rejected");
    assert!(matches!(async_empty_err, AppError::IoError(_)));
}

fn commit_repo_files(
    repo: &Repository,
    root: &Path,
    files: &[(&str, &str)],
    message: &str,
    parent_oids: &[git2::Oid],
) -> String {
    let mut index = repo.index().expect("open index");
    for (rel, content) in files {
        let full = root.join(rel);
        fs::create_dir_all(full.parent().expect("parent dir")).expect("mkdir");
        fs::write(&full, content).expect("write file");
        index.add_path(Path::new(rel)).expect("stage file");
    }
    index.write().expect("write index");
    let tree_oid = index.write_tree().expect("write tree");
    let tree = repo.find_tree(tree_oid).expect("find tree");
    let sig = Signature::now("Test User", "test@example.com").expect("sig");
    let parents: Vec<git2::Commit<'_>> = parent_oids
        .iter()
        .map(|oid| repo.find_commit(*oid).expect("find parent"))
        .collect();
    let parent_refs: Vec<&git2::Commit<'_>> = parents.iter().collect();
    let oid = repo
        .commit(None, &sig, &sig, message, &tree, &parent_refs)
        .expect("create commit");
    repo.set_head_detached(oid).expect("update head");
    oid.to_string()
}

fn create_temp_repo_with_commit_series() -> (tempfile::TempDir, String, String, String, String) {
    let dir = tempfile::tempdir().expect("create temp dir");
    let root = dir.path();
    let repo = Repository::init(root).expect("init repo");

    let base_oid = commit_repo_files(
        &repo,
        root,
        &[
            ("README.md", "# Demo\n"),
            ("Cargo.lock", "version = 3\n"),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
        ],
        "chore: initial repository setup",
        &[],
    );
    let base_git_oid = git2::Oid::from_str(&base_oid).expect("parse base oid");

    let foundation_oid = commit_repo_files(
        &repo,
        root,
        &[
            (
                "src/auth.rs",
                "pub fn verify_token(token: &str) -> bool {\n    token.trim().len() >= 8\n}\n",
            ),
            (
                "src/session.rs",
                "pub fn is_session_valid() -> bool {\n    true\n}\n",
            ),
        ],
        "feat: 認証チェックの土台を追加\n\n入力検証とセッション確認の基本処理を追加します。",
        &[base_git_oid],
    );
    let foundation_git_oid = git2::Oid::from_str(&foundation_oid).expect("parse foundation oid");

    let lockfile_oid = commit_repo_files(
        &repo,
        root,
        &[
            (
                "Cargo.lock",
                "version = 3\n[[package]]\nname = \"demo\"\nversion = \"0.2.0\"\n",
            ),
            ("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n"),
        ],
        "chore: 依存ロックファイルを更新",
        &[foundation_git_oid],
    );
    let lockfile_git_oid = git2::Oid::from_str(&lockfile_oid).expect("parse lockfile oid");

    let feature_oid = commit_repo_files(
        &repo,
        root,
        &[
            (
                "src/ui/LoginView.tsx",
                "export function LoginView() {\n  return <main>ログインエラー案内</main>;\n}\n",
            ),
            (
                "src/auth.rs",
                "pub fn verify_token(token: &str) -> bool {\n    let trimmed = token.trim();\n    trimmed.len() >= 8\n}\n",
            ),
            (
                "tests/fixtures/login_fixture.json",
                "{\"error\":\"too_short\"}\n",
            ),
        ],
        "feat: 利用者画面へ入力エラー案内を追加",
        &[lockfile_git_oid],
    );

    (dir, base_oid, foundation_oid, lockfile_oid, feature_oid)
}

#[test]
fn collect_target_commits_enumerates_range_in_order_handles_root_and_caps_huge_history() {
    let (temp, base_oid, foundation_oid, lockfile_oid, feature_oid) =
        create_temp_repo_with_commit_series();
    let repo_path = temp.path().to_string_lossy().to_string();

    let range_commits = collect_target_commits(
        &repo_path,
        &DiffTarget::Range {
            base_oid: base_oid.clone(),
            head_oid: feature_oid.clone(),
        },
    )
    .expect("collect range commits");

    assert_eq!(range_commits.len(), 3);
    assert_eq!(range_commits[0].oid, foundation_oid);
    assert_eq!(range_commits[0].short_oid, foundation_oid[..7]);
    assert_eq!(
        range_commits[0].message_subject,
        "feat: 認証チェックの土台を追加"
    );
    assert!(range_commits[0].message_body.contains("入力検証"));
    assert_eq!(range_commits[0].changed_files_count, 2);
    assert_eq!(range_commits[0].additions, 6);
    assert_eq!(range_commits[0].deletions, 0);
    assert!(!range_commits[0].all_files_boilerplate);

    assert_eq!(range_commits[1].oid, lockfile_oid);
    assert_eq!(range_commits[1].changed_files_count, 2);
    assert!(range_commits[1].all_files_boilerplate);

    assert_eq!(range_commits[2].oid, feature_oid);
    assert_eq!(range_commits[2].changed_files_count, 3);
    assert!(!range_commits[2].all_files_boilerplate);

    // Single commit target (including root commit compared against empty tree).
    let root_commits = collect_target_commits(
        &repo_path,
        &DiffTarget::Commit {
            oid: base_oid.clone(),
        },
    )
    .expect("collect root commit");
    assert_eq!(root_commits.len(), 1);
    assert_eq!(root_commits[0].oid, base_oid);
    assert_eq!(root_commits[0].changed_files_count, 3);
    assert_eq!(root_commits[0].additions, 3);
    assert_eq!(root_commits[0].deletions, 0);

    // WorkingTree is rejected for commit enumeration.
    let wt_err = collect_target_commits(&repo_path, &DiffTarget::WorkingTree)
        .expect_err("working tree must be rejected");
    assert!(matches!(
        wt_err,
        AppError::InvalidRevision(msg)
            if msg == "コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
    ));

    // Safety cap at 60 commits on large history.
    let cap_dir = tempfile::tempdir().expect("create cap temp dir");
    let cap_root = cap_dir.path();
    let cap_repo = Repository::init(cap_root).expect("init cap repo");
    let first_oid = commit_repo_files(&cap_repo, cap_root, &[("seq.txt", "0\n")], "base", &[]);
    let mut prev_oid = git2::Oid::from_str(&first_oid).expect("oid");
    for idx in 1..=65 {
        let body = format!("{idx}\n");
        let msg = format!("step {idx}");
        let next = commit_repo_files(
            &cap_repo,
            cap_root,
            &[("seq.txt", &body)],
            &msg,
            &[prev_oid],
        );
        prev_oid = git2::Oid::from_str(&next).expect("oid");
    }
    let capped = collect_target_commits(
        &cap_root.to_string_lossy(),
        &DiffTarget::Range {
            base_oid: first_oid,
            head_oid: prev_oid.to_string(),
        },
    )
    .expect("capped range commits");
    assert_eq!(capped.len(), 60);
    assert_eq!(capped[0].message_subject, "step 1");
    assert_eq!(capped[59].message_subject, "step 60");
}

#[test]
fn pr_overview_json_schema_for_by_commit_defines_commit_order_and_omits_file_order() {
    let schema: serde_json::Value = serde_json::from_str(&pr_overview_json_schema_for_granularity(
        BriefingGranularity::ByCommit,
    ))
    .expect("valid by_commit pr_overview schema");
    assert_eq!(schema["type"], "object");
    let required = schema["required"].as_array().expect("required array");
    for field in [
        "title",
        "source_label",
        "scope_badge",
        "who_and_problem",
        "overall_approach",
        "commit_order",
    ] {
        assert!(
            required.iter().any(|v| v == field),
            "missing required field {field}"
        );
    }
    assert!(
        schema["properties"].get("file_order").is_none(),
        "ByCommit overview schema should omit file_order to save tokens"
    );
    let priority_enum = schema["properties"]["commit_order"]["items"]["properties"]["priority"]
        ["enum"]
        .as_array()
        .expect("priority enum");
    assert_eq!(priority_enum.len(), 3);
}

#[test]
fn pr_overview_by_commit_reconciles_oids_completes_missing_and_steers_lockfiles() {
    let (temp, base_oid, foundation_oid, lockfile_oid, feature_oid) =
        create_temp_repo_with_commit_series();
    let repo_path = temp.path().to_string_lossy().to_string();

    let gh_runner = MockGhRunner::new(vec![
        Ok(r#"{
            "number": 8,
            "title": "コミット単位で追えるレビュー体験を追加",
            "body": "複数コミットからなる PR を段階的に確認したい。",
            "comments": []
        }"#
        .to_string()),
        Ok(r#"{
            "number": 8,
            "title": "PR レビュー負荷軽減",
            "body": "コミットの流れで追いやすくする。",
            "comments": []
        }"#
        .to_string()),
    ]);

    let feature_short = &feature_oid[..7];
    let lockfile_short = &lockfile_oid[..7];

    // AI mistakenly puts lockfile commit as must_review, passes short_oid + duplicate + hallucinated OID, and drops foundation_oid.
    let ai_response = format!(
        r#"```json
{{
  "title": "認証改善と画面案内の段階的レビュー",
  "source_label": "PR #8",
  "scope_badge": "画面操作・裏側処理",
  "who_and_problem": "変更点が多い PR を確認する担当者が、どこから追うべきか迷う困りごとを解決します。",
  "overall_approach": "利用者画面の案内変更と認証の土台処理を順に確認し、依存ファイルは既定でスキップできるようにしました。",
  "commit_order": [
    {{
      "oid": "{lockfile_short}",
      "priority": "must_review",
      "reason": "ロックファイル",
      "default_skip": false
    }},
    {{
      "oid": "deadbeef1234",
      "priority": "must_review",
      "reason": "存在しないコミット",
      "default_skip": false
    }},
    {{
      "oid": "{feature_short}",
      "priority": "must_review",
      "reason": "利用者が最初に見る画面のエラー案内を追加しています",
      "default_skip": false
    }},
    {{
      "oid": "{feature_oid}",
      "priority": "related",
      "reason": "重複エントリは無視されるべき",
      "default_skip": true
    }}
  ]
}}
```"#
    );

    let provider = MockAiProvider::new(ai_response, Some("sess-commit-overview-1"));
    let overview = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path,
            target: DiffTarget::Range {
                base_oid,
                head_oid: feature_oid.clone(),
            },
            issue_number: Some(8),
            pr_number: Some(8),
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: true,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByCommit,
            scenario: BriefingScenario::PrReview,
            range_label: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &provider,
        &gh_runner,
    )
    .expect("ByCommit overview should succeed");

    assert_eq!(overview.granularity, BriefingGranularity::ByCommit);
    assert!(
        overview.file_order.is_empty(),
        "ByCommit overview must leave file_order empty to save tokens"
    );
    assert_eq!(overview.commit_order.len(), 3);
    assert_eq!(
        overview.session_id.as_deref(),
        Some("sess-commit-overview-1")
    );

    for (idx, step) in overview.commit_order.iter().enumerate() {
        assert_eq!(step.step_index, (idx + 1) as u32);
    }
    assert!(!overview
        .commit_order
        .iter()
        .any(|s| s.oid.starts_with("deadbeef")));

    // Step 1: feature_oid resolved from short_oid prefix, deduplicated, accurate diff stats.
    let s1 = &overview.commit_order[0];
    assert_eq!(s1.oid, feature_oid);
    assert_eq!(s1.short_oid, feature_short);
    assert_eq!(s1.message_subject, "feat: 利用者画面へ入力エラー案内を追加");
    assert_eq!(s1.priority, FileStepPriority::MustReview);
    assert!(!s1.default_skip);
    assert_eq!(s1.changed_files_count, 3);
    assert!(s1.additions >= 5);

    // Step 2: missing foundation_oid auto-completed with accurate stats.
    let s2 = &overview.commit_order[1];
    assert_eq!(s2.oid, foundation_oid);
    assert_eq!(s2.priority, FileStepPriority::Related);
    assert!(!s2.default_skip);
    assert_eq!(s2.changed_files_count, 2);
    assert_eq!(s2.additions, 6);
    assert_eq!(s2.deletions, 0);

    // Step 3: lockfile-only commit steered to SkipRecommended + default_skip=true despite AI's must_review.
    let s3 = &overview.commit_order[2];
    assert_eq!(s3.oid, lockfile_oid);
    assert_eq!(s3.priority, FileStepPriority::SkipRecommended);
    assert!(s3.default_skip);

    let captured = provider.captured_requests.lock().expect("lock");
    assert_eq!(captured.len(), 1);
    assert!(!captured[0].allow_edits);
    let schema_str = captured[0].json_schema.as_deref().expect("json schema");
    assert!(schema_str.contains("commit_order"));
    assert!(captured[0].prompt.contains(&foundation_oid));
    assert!(captured[0].prompt.contains(&feature_oid));
    assert!(captured[0]
        .prompt
        .contains("feat: 認証チェックの土台を追加"));
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(
            !sys.contains(forbidden) && !captured[0].prompt.contains(forbidden),
            "ByCommit prompt must not expose forbidden term {forbidden}"
        );
    }
}

#[test]
fn pr_overview_by_commit_rejects_working_tree_and_falls_back_cleanly() {
    let (temp, base_oid, foundation_oid, lockfile_oid, feature_oid) =
        create_temp_repo_with_commit_series();
    let repo_path = temp.path().to_string_lossy().to_string();

    let provider = MockAiProvider::new("{}", None);
    let gh_runner = MockGhRunner::new(vec![]);

    let wt_req = PrOverviewRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::WorkingTree,
        issue_number: None,
        pr_number: None,
        scope: BriefingScopeOptions {
            include_pr_overview: true,
            include_file_guide: true,
            include_hunk_walkthrough: false,
        },
        mode: BriefingGenerationMode::OnDemand,
        granularity: BriefingGranularity::ByCommit,
        scenario: BriefingScenario::PrReview,
        range_label: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::Medium,
    };

    let wt_err = generate_pr_overview_with_deps(wt_req, &provider, &gh_runner)
        .expect_err("WorkingTree + ByCommit must fail");
    assert!(matches!(
        wt_err,
        AppError::InvalidRevision(msg)
            if msg == "コミット単位で追うモードを使うには、PR・ブランチ範囲・コミットを選択してください。"
    ));
    assert!(
        provider.captured_requests.lock().expect("lock").is_empty(),
        "WorkingTree rejection must happen before calling AI provider"
    );

    // Plain-text fallback in ByCommit mode fills commit_order from real commits.
    let target = DiffTarget::Range {
        base_oid,
        head_oid: feature_oid.clone(),
    };
    let commits = collect_target_commits(&repo_path, &target).expect("collect commits");
    let diff_stream = get_module_diff_sync(DiffRequest {
        repo_path: repo_path.clone(),
        target: target.clone(),
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("diff stream");

    let req = PrOverviewRequest {
        repo_path,
        target,
        issue_number: None,
        pr_number: Some(8),
        scope: BriefingScopeOptions {
            include_pr_overview: true,
            include_file_guide: true,
            include_hunk_walkthrough: true,
        },
        mode: BriefingGenerationMode::OnDemand,
        granularity: BriefingGranularity::ByCommit,
        scenario: BriefingScenario::PrReview,
        range_label: None,
        provider: AiProviderKind::Claude,
        model_id: "sonnet".into(),
        effort: EffortLevel::Medium,
    };

    let fallback = parse_pr_overview_response_for_commits(
        "土台の認証処理から画面案内まで順番に確認する構成です。",
        &req,
        None,
        None,
        &diff_stream,
        &commits,
        "PR #8",
        Some("sess-commit-fallback".into()),
    )
    .expect("ByCommit plain fallback succeeds");

    assert!(fallback.file_order.is_empty());
    assert_eq!(fallback.commit_order.len(), 3);
    assert_eq!(fallback.commit_order[0].oid, foundation_oid);
    assert_eq!(
        fallback.commit_order[0].priority,
        FileStepPriority::MustReview
    );
    assert_eq!(fallback.commit_order[1].oid, feature_oid);
    assert_eq!(
        fallback.commit_order[1].priority,
        FileStepPriority::MustReview
    );
    assert_eq!(fallback.commit_order[2].oid, lockfile_oid);
    assert_eq!(
        fallback.commit_order[2].priority,
        FileStepPriority::SkipRecommended
    );
    assert!(fallback.commit_order[2].default_skip);

    let empty_err = parse_pr_overview_response_for_commits(
        "  \n ",
        &req,
        None,
        None,
        &diff_stream,
        &commits,
        "PR #8",
        None,
    )
    .expect_err("empty ByCommit overview response must error");
    assert!(matches!(empty_err, AppError::ProviderUnavailable(_)));
}

#[test]
fn commit_walkthrough_schema_generation_reconciliation_and_async_validation() {
    let schema: serde_json::Value =
        serde_json::from_str(&commit_walkthrough_json_schema()).expect("valid commit schema");
    assert_eq!(schema["type"], "object");
    let required = schema["required"].as_array().expect("required array");
    for field in [
        "why_this_commit",
        "what_changed",
        "file_order",
        "context_takeaway",
    ] {
        assert!(
            required.iter().any(|v| v == field),
            "missing required field {field}"
        );
    }

    let (temp, base_oid, foundation_oid, _lockfile_oid, feature_oid) =
        create_temp_repo_with_commit_series();
    let repo_path = temp.path().to_string_lossy().to_string();

    // AI marks fixture file as must_review, hallucinates src/ghost.rs, and omits src/auth.rs.
    let ai_json = r#"```json
{
  "why_this_commit": "前のコミットで作った入力検証を、利用者が画面上で分かりやすく受け取れるようにするために必要です。",
  "what_changed": "ログイン画面に短い入力時の案内メッセージを表示し、認証チェック前後の空白扱いを整えました。",
  "file_order": [
    {
      "file_path": "tests/fixtures/login_fixture.json",
      "priority": "must_review",
      "reason": "テスト用データ",
      "default_skip": false
    },
    {
      "file_path": "src/ghost.rs",
      "priority": "must_review",
      "reason": "存在しないファイル",
      "default_skip": false
    },
    {
      "file_path": "src/ui/LoginView.tsx",
      "priority": "must_review",
      "reason": "利用者へ表示する案内文を追加した中心ファイルです",
      "default_skip": false
    }
  ],
  "context_takeaway": "画面案内と認証側の空白処理が揃い、短い入力を分かりやすく防げるようになりました。"
}
```"#;

    let provider = MockAiProvider::new(ai_json, Some("sess-cw-2"));
    let gh_runner = MockGhRunner::new(vec![]);

    let walkthrough = generate_commit_walkthrough_with_deps(
        CommitWalkthroughRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::Range {
                base_oid: base_oid.clone(),
                head_oid: feature_oid.clone(),
            },
            commit_oid: feature_oid[..7].to_string(),
            unit_target: None,
            unit_label: None,
            pr_number: Some(8),
            issue_number: Some(8),
            include_file_guide: true,
            include_hunk_walkthrough: true,
            pr_goal_context: "ログイン時の分かりやすいエラー案内を実現する".into(),
            reviewed_commits: vec![format!(
                "{} (feat: 認証チェックの土台を追加): 8文字以上の検査土台を用意しました",
                &foundation_oid[..7]
            )],
            session_id: Some("sess-overview-1".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &provider,
        &gh_runner,
    )
    .expect("commit walkthrough succeeds");

    assert_eq!(walkthrough.commit_oid, feature_oid);
    assert_eq!(walkthrough.short_oid, feature_oid[..7]);
    assert_eq!(
        walkthrough.message_subject,
        "feat: 利用者画面へ入力エラー案内を追加"
    );
    assert!(walkthrough.why_this_commit.contains("入力検証"));
    assert!(walkthrough.what_changed.contains("ログイン画面"));
    assert!(walkthrough.context_takeaway.contains("画面案内"));
    assert_eq!(walkthrough.session_id.as_deref(), Some("sess-cw-2"));

    // Only the 3 files changed in feature_oid must be present (no Cargo.lock / src/session.rs / src/ghost.rs).
    assert_eq!(walkthrough.file_order.len(), 3);
    assert!(!walkthrough
        .file_order
        .iter()
        .any(|s| s.file_path == "src/ghost.rs" || s.file_path == "Cargo.lock"));
    assert_eq!(walkthrough.file_order[0].file_path, "src/ui/LoginView.tsx");
    assert_eq!(
        walkthrough.file_order[0].priority,
        FileStepPriority::MustReview
    );
    assert_eq!(walkthrough.file_order[1].file_path, "src/auth.rs");
    assert_eq!(
        walkthrough.file_order[1].priority,
        FileStepPriority::Related
    );
    assert_eq!(
        walkthrough.file_order[2].file_path,
        "tests/fixtures/login_fixture.json"
    );
    assert_eq!(
        walkthrough.file_order[2].priority,
        FileStepPriority::SkipRecommended
    );
    assert!(walkthrough.file_order[2].default_skip);

    assert!(
        gh_runner.calls().is_empty(),
        "gh should not be called when pr_goal_context is provided"
    );
    let captured = provider.captured_requests.lock().expect("lock");
    assert_eq!(captured.len(), 1);
    assert!(!captured[0].allow_edits);
    assert_eq!(captured[0].session_id.as_deref(), Some("sess-overview-1"));
    assert!(captured[0].json_schema.is_some());
    assert!(captured[0]
        .prompt
        .contains("ログイン時の分かりやすいエラー案内を実現する"));
    assert!(captured[0]
        .prompt
        .contains("8文字以上の検査土台を用意しました"));
    assert!(captured[0].prompt.contains("src/ui/LoginView.tsx"));
    assert!(!captured[0].prompt.contains("Cargo.lock"));
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(
            !sys.contains(forbidden) && !captured[0].prompt.contains(forbidden),
            "commit walkthrough prompt must not contain {forbidden}"
        );
    }

    // Fallback to gh_runner when pr_goal_context is empty.
    let gh_fallback_runner = MockGhRunner::new(vec![Ok(r#"{
        "number": 8,
        "title": "PRコンテキストから背景を補完",
        "body": "PR本文の説明です。",
        "comments": []
    }"#
    .to_string())]);
    let plain_provider = MockAiProvider::new(
        "このコミットでは認証入力の前処理と案内表示を整えました。",
        None,
    );
    let fallback_wt = generate_commit_walkthrough_with_deps(
        CommitWalkthroughRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::Range {
                base_oid,
                head_oid: feature_oid.clone(),
            },
            commit_oid: feature_oid.clone(),
            unit_target: None,
            unit_label: None,
            pr_number: Some(8),
            issue_number: None,
            include_file_guide: true,
            include_hunk_walkthrough: false,
            pr_goal_context: String::new(),
            reviewed_commits: vec![],
            session_id: Some("keep-sess".into()),
            provider: AiProviderKind::Codex,
            model_id: "gpt-5.4".into(),
            effort: EffortLevel::Medium,
        },
        &plain_provider,
        &gh_fallback_runner,
    )
    .expect("plain fallback commit walkthrough succeeds");
    assert_eq!(gh_fallback_runner.calls().len(), 1);
    assert_eq!(fallback_wt.session_id.as_deref(), Some("keep-sess"));
    assert_eq!(
        fallback_wt.what_changed,
        "このコミットでは認証入力の前処理と案内表示を整えました。"
    );
    assert_eq!(fallback_wt.file_order.len(), 3);
    assert_eq!(
        fallback_wt.file_order[0].priority,
        FileStepPriority::MustReview
    );
    assert!(fallback_wt.file_order[2].default_skip);

    // Empty provider response -> ProviderUnavailable; invalid/missing OID -> InvalidRevision.
    let single_stream = get_module_diff_sync(DiffRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::Commit {
            oid: feature_oid.clone(),
        },
        module_filter: None,
        file_filter: None,
        ignore_whitespace: false,
    })
    .expect("commit diff");
    let empty_req = CommitWalkthroughRequest {
        repo_path: repo_path.clone(),
        target: DiffTarget::Commit {
            oid: feature_oid.clone(),
        },
        commit_oid: feature_oid.clone(),
        unit_target: None,
        unit_label: None,
        pr_number: None,
        issue_number: None,
        include_file_guide: true,
        include_hunk_walkthrough: true,
        pr_goal_context: String::new(),
        reviewed_commits: vec![],
        session_id: None,
        provider: AiProviderKind::Agy,
        model_id: "gemini-2.5-pro".into(),
        effort: EffortLevel::Low,
    };
    let (_cw_sys, cw_prompt) = build_commit_walkthrough_prompts(
        &empty_req,
        &feature_oid,
        &feature_oid[..7],
        "feat: 利用者画面へ入力エラー案内を追加",
        "",
        &single_stream,
        None,
    );
    assert!(cw_prompt.contains(&feature_oid));

    let empty_resp_err = parse_commit_walkthrough_response(
        "   ",
        &empty_req,
        &feature_oid,
        &feature_oid[..7],
        "feat: 利用者画面へ入力エラー案内を追加",
        &single_stream,
        None,
    )
    .expect_err("empty commit walkthrough response must error");
    assert!(matches!(empty_resp_err, AppError::ProviderUnavailable(_)));

    let empty_oid_err = generate_commit_walkthrough_with_deps(
        CommitWalkthroughRequest {
            commit_oid: "   ".into(),
            ..empty_req.clone()
        },
        &plain_provider,
        &gh_runner,
    )
    .expect_err("empty commit_oid rejected");
    assert!(matches!(empty_oid_err, AppError::InvalidRevision(_)));

    let unknown_oid_err = generate_commit_walkthrough_with_deps(
        CommitWalkthroughRequest {
            commit_oid: "0000000000000000000000000000000000000000".into(),
            ..empty_req.clone()
        },
        &plain_provider,
        &gh_runner,
    )
    .expect_err("unknown commit_oid rejected");
    assert!(matches!(unknown_oid_err, AppError::InvalidRevision(_)));

    let async_repo_err =
        tauri::async_runtime::block_on(generate_commit_walkthrough(CommitWalkthroughRequest {
            repo_path: "/nonexistent/gitbrief/repo".into(),
            ..empty_req
        }))
        .expect_err("async missing repo fails");
    assert!(matches!(async_repo_err, AppError::RepoNotFound(_)));
}

#[test]
fn collect_target_pr_units_groups_merge_prs_extracts_squash_prs_and_falls_back_on_direct_commits() {
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path();
    let repo = Repository::init(root).expect("init repo");

    // 1. Base commit
    let base_oid = commit_repo_files(
        &repo,
        root,
        &[("README.md", "# GitBrief\n")],
        "chore: initial repo",
        &[],
    );
    let base_git_oid = git2::Oid::from_str(&base_oid).expect("base oid");

    // 2. Side branch with 2 commits, merged into main via Merge PR #12
    let side_1_oid = commit_repo_files(
        &repo,
        root,
        &[("src/api.rs", "pub fn fetch_items() -> usize { 1 }\n")],
        "feat: add fetch_items helper",
        &[base_git_oid],
    );
    let side_1_git = git2::Oid::from_str(&side_1_oid).expect("side 1 oid");
    let side_2_oid = commit_repo_files(
        &repo,
        root,
        &[
            ("src/api.rs", "pub fn fetch_items() -> usize {\n    42\n}\n"),
            ("src/ui.tsx", "export const View = () => <div />;\n"),
        ],
        "feat: render View component",
        &[side_1_git],
    );
    let side_2_git = git2::Oid::from_str(&side_2_oid).expect("side 2 oid");

    // Reset index back to base tree + side branch changes, and record merge commit with parents [base, side_2]
    let merge_12_oid = commit_repo_files(
        &repo,
        root,
        &[
            ("README.md", "# GitBrief\n"),
            ("src/api.rs", "pub fn fetch_items() -> usize {\n    42\n}\n"),
            ("src/ui.tsx", "export const View = () => <div />;\n"),
        ],
        "Merge pull request #12 from org/feat-view\n\n一覧表示とデータ取得を追加",
        &[base_git_oid, side_2_git],
    );
    let merge_12_git = git2::Oid::from_str(&merge_12_oid).expect("merge 12 oid");

    // 3. Direct commit referencing issue #8 without parens (must NOT be classified as Squash PR)
    let direct_oid = commit_repo_files(
        &repo,
        root,
        &[("docs/notes.md", "issue #8 memo\n")],
        "docs: update memo for #8",
        &[merge_12_git],
    );
    let direct_git = git2::Oid::from_str(&direct_oid).expect("direct oid");

    // 4. Squash-Merge PR commit (#15)
    let squash_15_oid = commit_repo_files(
        &repo,
        root,
        &[(
            "src/search.rs",
            "pub fn search(q: &str) -> bool { !q.is_empty() }\n",
        )],
        "feat: search (#15)",
        &[direct_git],
    );

    // Case A: Merge PR + direct + Squash PR range -> groups into 3 units (side_1 & side_2 NOT duplicated!)
    let (units_with_merge, eff_granularity, note) = collect_target_pr_units(
        &root.to_string_lossy(),
        &DiffTarget::Range {
            base_oid: base_oid.clone(),
            head_oid: squash_15_oid.clone(),
        },
    )
    .expect("collect merge + squash units");

    assert_eq!(eff_granularity, BriefingGranularity::ByPullRequest);
    assert_eq!(note, None, "Merge PR present should have no fallback note");
    assert_eq!(units_with_merge.len(), 3);

    assert_eq!(units_with_merge[0].oid, merge_12_oid);
    assert_eq!(units_with_merge[0].short_oid, "PR #12");
    assert_eq!(units_with_merge[0].pr_number, Some(12));
    assert_eq!(units_with_merge[0].changed_files_count, 2);
    assert_eq!(units_with_merge[0].additions, 4);
    assert!(matches!(
        &units_with_merge[0].unit_target,
        Some(DiffTarget::Range { base_oid: b, head_oid: h })
            if b == &base_oid && h == &merge_12_oid
    ));

    assert_eq!(units_with_merge[1].oid, direct_oid);
    assert_eq!(units_with_merge[1].pr_number, None);
    assert!(matches!(
        &units_with_merge[1].unit_target,
        Some(DiffTarget::Commit { oid }) if oid == &direct_oid
    ));

    assert_eq!(units_with_merge[2].oid, squash_15_oid);
    assert_eq!(units_with_merge[2].short_oid, "PR #15");
    assert_eq!(units_with_merge[2].pr_number, Some(15));
    assert!(matches!(
        &units_with_merge[2].unit_target,
        Some(DiffTarget::Commit { oid }) if oid == &squash_15_oid
    ));

    // Case B: Squash (#15) only range -> stays ByPullRequest with squash explanatory note.
    let (squash_only_units, squash_granularity, squash_note) = collect_target_pr_units(
        &root.to_string_lossy(),
        &DiffTarget::Range {
            base_oid: direct_oid.clone(),
            head_oid: squash_15_oid.clone(),
        },
    )
    .expect("collect squash-only units");

    assert_eq!(squash_granularity, BriefingGranularity::ByPullRequest);
    assert_eq!(
        squash_note.as_deref(),
        Some("スカッシュマージを含む履歴から PR ごとの変更単位を構成しました。")
    );
    assert_eq!(squash_only_units.len(), 1);
    assert_eq!(squash_only_units[0].short_oid, "PR #15");
    assert_eq!(squash_only_units[0].pr_number, Some(15));

    // Case C: Direct commits only (0 merges, 0 PR numbers) -> auto-fallback to ByCommit + granularity_note.
    let (direct_only_units, direct_granularity, direct_note) = collect_target_pr_units(
        &root.to_string_lossy(),
        &DiffTarget::Range {
            base_oid: merge_12_oid.clone(),
            head_oid: direct_oid.clone(),
        },
    )
    .expect("collect direct-only units");

    assert_eq!(direct_granularity, BriefingGranularity::ByCommit);
    assert_eq!(
        direct_note.as_deref(),
        Some(
            "この範囲には PR 単位の統合履歴が見つからなかったため、コミット単位で追う形式へ切り替えました（スカッシュ／直接コミット中心）。"
        )
    );
    assert_eq!(direct_only_units.len(), 1);
    assert_eq!(direct_only_units[0].pr_number, None);

    // Case D: WorkingTree is rejected cleanly.
    let wt_err = collect_target_pr_units(&root.to_string_lossy(), &DiffTarget::WorkingTree)
        .expect_err("WorkingTree must be rejected for ByPullRequest");
    assert!(matches!(wt_err, AppError::InvalidRevision(_)));

    // Case E: End-to-end ByPullRequest overview with Merge PR #12 + Squash PR #15 + direct commit.
    let pr_ai_json = r#"{
          "title": "PR単位での変更確認",
          "source_label": "PR範囲",
          "scope_badge": "画面・検索機能",
          "who_and_problem": "複数PRを順を追って確認したい利用者の負担を下げます。",
          "overall_approach": "PR #12 の土台から PR #15 の検索機能へ順に確認します。",
          "highlights": [
            {"category": "new_feature", "title": "PrReview時は無視される", "detail": "x", "related_ref": null}
          ],
          "commit_order": [
            {"oid": "PR #12", "priority": "must_review", "reason": "土台の一覧表示 PR です", "default_skip": false},
            {"oid": "PR #15", "priority": "must_review", "reason": "検索機能 PR です", "default_skip": false}
          ]
        }"#;
    let pr_provider = MockAiProvider::new(pr_ai_json, Some("sess-pr-e2e"));
    let pr_gh = MockGhRunner::new(vec![]);
    let pr_overview = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path: root.to_string_lossy().to_string(),
            target: DiffTarget::Range {
                base_oid: base_oid.clone(),
                head_oid: squash_15_oid,
            },
            issue_number: None,
            pr_number: None,
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: false,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByPullRequest,
            scenario: BriefingScenario::PrReview,
            range_label: Some("main..HEAD".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Medium,
        },
        &pr_provider,
        &pr_gh,
    )
    .expect("ByPullRequest e2e succeeds");

    assert_eq!(pr_overview.granularity, BriefingGranularity::ByPullRequest);
    assert_eq!(pr_overview.granularity_note, None);
    assert!(
        pr_overview.highlights.is_empty(),
        "PrReview scenario must keep highlights empty"
    );
    assert_eq!(pr_overview.commit_order.len(), 3);
    assert_eq!(pr_overview.commit_order[0].short_oid, "PR #12");
    assert_eq!(pr_overview.commit_order[0].pr_number, Some(12));
    assert!(matches!(
        &pr_overview.commit_order[0].unit_target,
        Some(DiffTarget::Range { base_oid: b, head_oid: h })
            if b == &base_oid && h == &merge_12_oid
    ));
    assert_eq!(pr_overview.commit_order[1].short_oid, "PR #15");
    assert_eq!(pr_overview.commit_order[1].pr_number, Some(15));
    assert_eq!(pr_overview.commit_order[2].oid, direct_oid);
    assert_eq!(pr_overview.commit_order[2].pr_number, None);

    // Plain-text fallback on ReleaseNotes keeps highlights safely empty.
    let plain_release_provider = MockAiProvider::new(
        "今回は一覧表示と検索機能を追加し、安定性を改善しました。",
        None,
    );
    let plain_release = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path: root.to_string_lossy().to_string(),
            target: DiffTarget::Range {
                base_oid,
                head_oid: direct_oid,
            },
            issue_number: None,
            pr_number: None,
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: false,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByPullRequest,
            scenario: BriefingScenario::ReleaseNotes,
            range_label: Some("v0.1.0 .. v0.2.0".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Low,
        },
        &plain_release_provider,
        &pr_gh,
    )
    .expect("plain fallback release notes succeeds");
    assert_eq!(plain_release.scenario, BriefingScenario::ReleaseNotes);
    assert!(plain_release.highlights.is_empty());
}

#[test]
fn pr_overview_by_pull_request_and_scenarios_cover_fallback_highlights_and_merged_gh_pr_lookup() {
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path();
    let repo = Repository::init(root).expect("init repo");
    let repo_path = root.to_string_lossy().to_string();

    let base_oid = commit_repo_files(
        &repo,
        root,
        &[("README.md", "v0.1.0\n")],
        "tag: v0.1.0",
        &[],
    );
    let base_git = git2::Oid::from_str(&base_oid).expect("oid");

    let c1_oid = commit_repo_files(
        &repo,
        root,
        &[("src/auth.rs", "pub fn login() -> bool { true }\n")],
        "feat: tighten login check",
        &[base_git],
    );
    let c1_git = git2::Oid::from_str(&c1_oid).expect("oid");

    let c2_oid = commit_repo_files(
        &repo,
        root,
        &[("src/fix.rs", "pub fn fix_crash() {}\n")],
        "fix: avoid panic on empty input",
        &[c1_git],
    );

    // 1. JSON schema checks for CatchUpRange & ReleaseNotes vs PrReview
    let release_schema: serde_json::Value = serde_json::from_str(&pr_overview_json_schema_for(
        BriefingGranularity::ByPullRequest,
        BriefingScenario::ReleaseNotes,
    ))
    .expect("release schema");
    assert!(release_schema["required"]
        .as_array()
        .expect("req")
        .iter()
        .any(|v| v == "highlights"));
    assert_eq!(
        release_schema["properties"]["highlights"]["items"]["properties"]["category"]["enum"]
            .as_array()
            .expect("cat enum")
            .len(),
        4
    );

    let review_schema: serde_json::Value = serde_json::from_str(&pr_overview_json_schema_for(
        BriefingGranularity::ByCommit,
        BriefingScenario::PrReview,
    ))
    .expect("review schema");
    assert!(review_schema["properties"].get("highlights").is_none());

    // 2. Direct commits only with ByPullRequest + ReleaseNotes -> auto-fallback to ByCommit + granularity_note + highlights parsed
    let release_ai_json = format!(
        r#"{{
          "title": "v0.1.0 から v0.2.0 への変更サマリー",
          "source_label": "v0.1.0 .. v0.2.0",
          "scope_badge": "ログイン・安定性向上",
          "who_and_problem": "前回リリース以降、ログイン時の安全性と異常入力時の安定性を改善しました。",
          "overall_approach": "認証チェックの強化と空入力時の不具合修正を順に行っています。",
          "highlights": [
            {{
              "category": "new_feature",
              "title": "ログイン確認処理を強化",
              "detail": "不正な状態を事前に防げるようになりました。",
              "related_ref": "{}"
            }},
            {{
              "category": "bug_fix",
              "title": "空入力時の停止を解消",
              "detail": "空の文字列が渡されても安全に継続できます。",
              "related_ref": "{}"
            }},
            {{
              "category": "breaking_or_note",
              "title": "",
              "detail": "タイトル空の無効項目は除外される",
              "related_ref": null
            }}
          ],
          "commit_order": [
            {{
              "oid": "{}",
              "priority": "must_review",
              "reason": "ログイン確認の新機能です",
              "default_skip": false
            }}
          ]
        }}"#,
        &c1_oid[..7],
        &c2_oid[..7],
        &c1_oid[..7]
    );
    let provider = MockAiProvider::new(release_ai_json, Some("sess-release-1"));
    let gh_runner = MockGhRunner::new(vec![]);

    let overview = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::Range {
                base_oid: base_oid.clone(),
                head_oid: c2_oid.clone(),
            },
            issue_number: None,
            pr_number: None,
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: false,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByPullRequest,
            scenario: BriefingScenario::ReleaseNotes,
            range_label: Some("v0.1.0 .. v0.2.0".into()),
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Medium,
        },
        &provider,
        &gh_runner,
    )
    .expect("release notes with ByPullRequest fallback succeeds");

    assert_eq!(overview.granularity, BriefingGranularity::ByCommit);
    assert_eq!(overview.scenario, BriefingScenario::ReleaseNotes);
    assert!(overview
        .granularity_note
        .as_deref()
        .is_some_and(|n| n.contains("コミット単位で追う形式へ切り替えました")));
    assert_eq!(overview.highlights.len(), 2);
    assert_eq!(
        overview.highlights[0].category,
        OverviewChangeCategory::NewFeature
    );
    assert_eq!(
        overview.highlights[1].category,
        OverviewChangeCategory::BugFix
    );
    assert_eq!(overview.commit_order.len(), 2);

    let captured = provider.captured_requests.lock().expect("lock");
    assert!(captured[0].prompt.contains("v0.1.0 .. v0.2.0"));
    assert!(captured[0].prompt.contains("リリース差分要約"));
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    assert!(sys.contains("前回リリースからの変更点サマリー"));
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(!sys.contains(forbidden) && !captured[0].prompt.contains(forbidden));
    }

    // 3. CatchUpRange + gh pr list --state merged lookup resolving squash PR without (#num) in subject
    let catch_up_json = r#"{
          "title": "直近のキャッチアップ要約",
          "source_label": "v0.1.0 .. HEAD",
          "scope_badge": "変更一覧キャッチアップ",
          "who_and_problem": "数日間の作業で認証強化と停止回避の 2 件の PR が完了しました。",
          "overall_approach": "PR #21 と PR #22 を中心に進んでいます。",
          "highlights": [
            {
              "category": "improvement",
              "title": "入力処理の堅牢化",
              "detail": "例外ケースを安全に処理します。",
              "related_ref": "PR #21"
            }
          ],
          "commit_order": [
            {
              "oid": "PR #21",
              "priority": "must_review",
              "reason": "最初の変更 PR です",
              "default_skip": false
            }
          ]
        }"#;
    let catch_up_provider = MockAiProvider::new(catch_up_json, None);
    let merged_gh_runner = MockGhRunner::new(vec![Ok(format!(
        r#"[
            {{"number": 21, "mergeCommit": {{"oid": "{c1_oid}"}}}},
            {{"number": 22, "mergeCommit": {{"oid": "{c2_oid}"}}}}
        ]"#
    ))]);

    let catch_up_overview = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path,
            target: DiffTarget::Range {
                base_oid,
                head_oid: c2_oid,
            },
            issue_number: None,
            pr_number: None,
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: false,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByPullRequest,
            scenario: BriefingScenario::CatchUpRange,
            range_label: Some("v0.1.0 .. HEAD".into()),
            provider: AiProviderKind::Claude,
            model_id: "sonnet".into(),
            effort: EffortLevel::High,
        },
        &catch_up_provider,
        &merged_gh_runner,
    )
    .expect("catch up overview with gh merged lookup succeeds");

    assert_eq!(
        catch_up_overview.granularity,
        BriefingGranularity::ByPullRequest
    );
    assert_eq!(catch_up_overview.scenario, BriefingScenario::CatchUpRange);
    assert_eq!(
        catch_up_overview.granularity_note.as_deref(),
        Some("スカッシュマージを含む履歴から PR ごとの変更単位を構成しました。")
    );
    assert_eq!(catch_up_overview.highlights.len(), 1);
    assert_eq!(
        catch_up_overview.highlights[0].category,
        OverviewChangeCategory::Improvement
    );
    assert_eq!(catch_up_overview.commit_order.len(), 2);
    assert_eq!(catch_up_overview.commit_order[0].short_oid, "PR #21");
    assert_eq!(catch_up_overview.commit_order[0].pr_number, Some(21));
    assert_eq!(catch_up_overview.commit_order[1].short_oid, "PR #22");
    assert_eq!(catch_up_overview.commit_order[1].pr_number, Some(22));

    let cu_reqs = catch_up_provider.captured_requests.lock().expect("lock");
    assert!(cu_reqs[0].prompt.contains("範囲キャッチアップ"));
    assert!(cu_reqs[0].prompt.contains("v0.1.0 .. HEAD"));
    assert!(cu_reqs[0]
        .system_prompt
        .as_deref()
        .unwrap_or("")
        .contains("数日ぶりに変更履歴を追う利用者"));

    // WorkingTree rejected for ByPullRequest
    let wt_err = generate_pr_overview_with_deps(
        PrOverviewRequest {
            repo_path: root.to_string_lossy().to_string(),
            target: DiffTarget::WorkingTree,
            issue_number: None,
            pr_number: None,
            scope: BriefingScopeOptions {
                include_pr_overview: true,
                include_file_guide: true,
                include_hunk_walkthrough: false,
            },
            mode: BriefingGenerationMode::OnDemand,
            granularity: BriefingGranularity::ByPullRequest,
            scenario: BriefingScenario::CatchUpRange,
            range_label: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::Low,
        },
        &catch_up_provider,
        &gh_runner,
    )
    .expect_err("WorkingTree rejected for ByPullRequest");
    assert!(matches!(wt_err, AppError::InvalidRevision(_)));
}

#[test]
fn commit_walkthrough_supports_merge_pr_unit_target_range_and_unit_label() {
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path();
    let repo = Repository::init(root).expect("init repo");
    let repo_path = root.to_string_lossy().to_string();

    let base_oid = commit_repo_files(
        &repo,
        root,
        &[("README.md", "# Base\n")],
        "chore: base",
        &[],
    );
    let base_git = git2::Oid::from_str(&base_oid).expect("base oid");

    let side_1_oid = commit_repo_files(
        &repo,
        root,
        &[(
            "src/feature.rs",
            "pub fn run() -> &'static str { \"ok\" }\n",
        )],
        "feat: add core feature logic",
        &[base_git],
    );
    let side_1_git = git2::Oid::from_str(&side_1_oid).expect("side 1");

    let side_2_oid = commit_repo_files(
        &repo,
        root,
        &[
            (
                "src/feature.rs",
                "pub fn run() -> &'static str { \"ready\" }\n",
            ),
            ("Cargo.lock", "version = 3\n"),
        ],
        "chore: wire feature and update lockfile",
        &[side_1_git],
    );
    let side_2_git = git2::Oid::from_str(&side_2_oid).expect("side 2");

    let merge_oid = commit_repo_files(
        &repo,
        root,
        &[
            ("README.md", "# Base\n"),
            (
                "src/feature.rs",
                "pub fn run() -> &'static str { \"ready\" }\n",
            ),
            ("Cargo.lock", "version = 3\n"),
        ],
        "Merge pull request #42 from org/feat-range",
        &[base_git, side_2_git],
    );

    let ai_json = r#"{
      "why_this_commit": "利用者が目的の操作を安全に実行できるようにする PR です。",
      "what_changed": "主要機能を追加し、関連設定を更新しました。",
      "file_order": [
        {
          "file_path": "Cargo.lock",
          "priority": "must_review",
          "reason": "依存ロック",
          "default_skip": false
        },
        {
          "file_path": "src/feature.rs",
          "priority": "must_review",
          "reason": "中心の処理です",
          "default_skip": false
        }
      ],
      "context_takeaway": "PR #42 により新機能が利用可能になりました。"
    }"#;
    let provider = MockAiProvider::new(ai_json, Some("sess-pr-unit-42"));
    let gh_runner = MockGhRunner::new(vec![]);

    let wt = generate_commit_walkthrough_with_deps(
        CommitWalkthroughRequest {
            repo_path,
            target: DiffTarget::Range {
                base_oid: base_oid.clone(),
                head_oid: merge_oid.clone(),
            },
            commit_oid: merge_oid.clone(),
            unit_target: Some(DiffTarget::Range {
                base_oid,
                head_oid: merge_oid.clone(),
            }),
            unit_label: Some("PR #42".into()),
            pr_number: Some(42),
            issue_number: None,
            include_file_guide: true,
            include_hunk_walkthrough: true,
            pr_goal_context: "PR群の横断キャッチアップ".into(),
            reviewed_commits: vec![],
            session_id: None,
            provider: AiProviderKind::Agy,
            model_id: "gemini-2.5-pro".into(),
            effort: EffortLevel::High,
        },
        &provider,
        &gh_runner,
    )
    .expect("commit walkthrough with unit_target range succeeds");

    assert_eq!(wt.commit_oid, merge_oid);
    assert_eq!(wt.short_oid, "PR #42");
    assert_eq!(
        wt.message_subject,
        "Merge pull request #42 from org/feat-range"
    );
    assert_eq!(wt.file_order.len(), 2);
    assert_eq!(wt.file_order[0].file_path, "src/feature.rs");
    assert_eq!(wt.file_order[0].priority, FileStepPriority::MustReview);
    assert_eq!(wt.file_order[1].file_path, "Cargo.lock");
    assert_eq!(wt.file_order[1].priority, FileStepPriority::SkipRecommended);
    assert!(wt.file_order[1].default_skip);

    let captured = provider.captured_requests.lock().expect("lock");
    assert!(captured[0].prompt.contains("PR #42"));
    assert!(captured[0].prompt.contains("feat: add core feature logic"));
    assert!(captured[0].prompt.contains("src/feature.rs"));
    let sys = captured[0].system_prompt.as_deref().unwrap_or("");
    assert!(sys.contains("対象 PR / 変更単位"));
    for forbidden in ["Whisper", "tokio", "GTK", "IPC"] {
        assert!(!sys.contains(forbidden) && !captured[0].prompt.contains(forbidden));
    }
}

/// Exercises the same structured request and parser as Brief Me against a disposable diff.
#[test]
#[ignore = "uses a local authenticated CLI; set GITBRIEF_TEST_PROVIDER and GITBRIEF_TEST_MODEL"]
fn live_briefing_from_local_cli() {
    let provider_id = std::env::var("GITBRIEF_TEST_PROVIDER").expect("provider");
    let kind =
        serde_json::from_value(serde_json::Value::String(provider_id)).expect("unknown provider");
    let provider = crate::features::ai_providers::create_provider(kind);
    let model_id = std::env::var("GITBRIEF_TEST_MODEL").expect("model");
    let status = provider.check_status().expect("CLI status");
    assert_eq!(status.status, crate::contracts::ProviderAuthStatus::Ready);
    let model = status
        .models
        .iter()
        .find(|m| m.id == model_id)
        .expect("model in CLI catalog");
    let temp = create_temp_repo_with_working_change();
    let result = generate_briefing_with_provider(
        BriefingRequest {
            repo_path: temp.path().to_string_lossy().into_owned(),
            target: DiffTarget::WorkingTree,
            issue_number: None,
            pr_number: None,
            provider: kind,
            model_id,
            effort: model
                .supported_efforts
                .first()
                .copied()
                .unwrap_or(EffortLevel::Medium),
        },
        provider.as_ref(),
    )
    .expect("structured briefing");
    assert!(!result.goal.trim().is_empty());
    assert!(!result.key_changes.is_empty());
}
