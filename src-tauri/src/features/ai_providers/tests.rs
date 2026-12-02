use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::contracts::{AiProviderKind, AppError, EffortLevel, ProviderAuthStatus};

use super::agy::build_agy_args;
use super::claude::build_claude_args;
use super::cli_runner::{CliInvocation, CliOutput, CliRunError, CommandRunner};
use super::codex::build_codex_args;
use super::parser::{
    parse_agy_models, parse_agy_stream_json, parse_claude_auth_status, parse_claude_stream_json,
    parse_codex_jsonl, parse_codex_login_status,
};
use super::{
    create_provider, create_provider_with_runner, list_ai_providers_with_runner,
    resolve_fast_refinement_model, ProviderPromptRequest,
};

#[derive(Debug, Clone)]
struct RecordedCall {
    binary: String,
    args: Vec<String>,
    current_dir: Option<PathBuf>,
    schema_file_contents: Option<String>,
}

type MockResponse = Result<CliOutput, CliRunError>;
type RoutedResponse = ((AiProviderKind, &'static str), MockResponse);

struct MockCommandRunner {
    responses: Mutex<VecDeque<MockResponse>>,
    routes: Mutex<Vec<RoutedResponse>>,
    calls: Mutex<Vec<RecordedCall>>,
}

impl MockCommandRunner {
    fn new(responses: Vec<MockResponse>) -> Self {
        Self {
            responses: Mutex::new(VecDeque::from(responses)),
            routes: Mutex::new(Vec::new()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn routed(routes: Vec<RoutedResponse>) -> Self {
        Self {
            responses: Mutex::new(VecDeque::new()),
            routes: Mutex::new(routes),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().expect("mock calls lock poisoned").clone()
    }
}

impl CommandRunner for MockCommandRunner {
    fn run(&self, invocation: &CliInvocation<'_>) -> Result<CliOutput, CliRunError> {
        let schema_file_contents = invocation
            .args
            .windows(2)
            .find(|pair| pair[0] == "--output-schema")
            .and_then(|pair| std::fs::read_to_string(&pair[1]).ok());

        self.calls
            .lock()
            .expect("mock calls lock poisoned")
            .push(RecordedCall {
                binary: invocation.binary.to_string(),
                args: invocation.args.to_vec(),
                current_dir: invocation.current_dir.map(Path::to_path_buf),
                schema_file_contents,
            });

        {
            let mut routes = self.routes.lock().expect("mock routes lock poisoned");
            if let Some(pos) = routes.iter().position(|((provider, kind), _)| {
                *provider == invocation.provider && *kind == invocation.command_kind
            }) {
                return routes.remove(pos).1;
            }
        }

        self.responses
            .lock()
            .expect("mock responses lock poisoned")
            .pop_front()
            .expect("mock runner had fewer responses than calls")
    }
}

fn sample_request(repo_path: &Path) -> ProviderPromptRequest {
    ProviderPromptRequest {
        repo_path: repo_path.to_string_lossy().into_owned(),
        model_id: "gemini-4-neon-high".to_string(),
        effort: EffortLevel::High,
        prompt: "Explain this diff".to_string(),
        system_prompt: None,
        session_id: None,
        json_schema: None,
        allow_edits: false,
    }
}

#[test]
fn parses_agy_models_output_with_tabs_and_noise() {
    let fixture = "\
Fetching available models...\n\
\n\
gemini-4-neon-high\tGemini 4 Neon (High)\n\
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n\
gemini-4-neon-high\tGemini 4 Neon (High)\n\
malformed-line-without-tab\n\
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n";

    let models = parse_agy_models(fixture);
    assert_eq!(models.len(), 3);
    assert_eq!(models[0].id, "gemini-4-neon-high");
    assert_eq!(models[0].label, "Gemini 4 Neon (High)");
    assert_eq!(models[0].supported_efforts, vec![EffortLevel::High]);
    assert_eq!(models[1].id, "gemini-4-neon-xhigh");
    assert_eq!(models[2].id, "claude-sonnet-5-5-medium");
}

#[test]
fn parses_agy_stream_json_result_and_fallback_deltas() {
    let fixture = r#"{"event":"init","conversation_id":"conv-agy-123","init":{"model":"gemini-4-neon-low"}}
{"event":"step_update","step_update":{"conversation_id":"conv-agy-123","step_index":0,"state":"DONE","step_type":"user_input"}}
{"event":"step_update","step_update":{"conversation_id":"conv-agy-123","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Goal: "}}
{"event":"step_update","step_update":{"conversation_id":"conv-agy-123","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"Refactor."}}
{"event":"result","result":{"conversation_id":"conv-agy-123","status":"SUCCESS","response":"Goal: Refactor.\n"}}"#;

    let parsed = parse_agy_stream_json(fixture, Some(0), "").expect("agy stream should parse");
    assert_eq!(parsed.text, "Goal: Refactor.");
    assert_eq!(parsed.session_id.as_deref(), Some("conv-agy-123"));

    let delta_only = r#"{"event":"step_update","step_update":{"conversation_id":"conv-agy-456","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Partial answer"}}"#;
    let parsed_delta =
        parse_agy_stream_json(delta_only, Some(0), "").expect("delta fallback should parse");
    assert_eq!(parsed_delta.text, "Partial answer");
    assert_eq!(parsed_delta.session_id.as_deref(), Some("conv-agy-456"));
}

#[test]
fn parses_agy_stream_json_error_with_login_guidance() {
    let fixture = r#"{"event":"result","result":{"conversation_id":"conv-err","status":"ERROR","response":"Unauthenticated: please sign in"}}"#;
    let err = parse_agy_stream_json(fixture, Some(1), "").expect_err("auth error must fail");
    match err {
        AppError::ProviderUnavailable(msg) => {
            assert!(msg.contains("agy"), "expected agy guidance: {msg}");
        }
        other => panic!("unexpected error variant: {other:?}"),
    }
}

#[test]
fn parses_claude_auth_status_and_stream_json() {
    let ready_json = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"secret@example.com","orgName":"SecretOrg"}"#;
    assert!(parse_claude_auth_status(ready_json));

    let logged_out_json = r#"{"loggedIn":false}"#;
    assert!(!parse_claude_auth_status(logged_out_json));
    assert!(!parse_claude_auth_status("not-json"));

    let stream_fixture = r#"{"type":"system","subtype":"init","session_id":"claude-sess-1"}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Reviewed lines 10-20."}]},"session_id":"claude-sess-1"}
{"type":"result","subtype":"success","is_error":false,"result":"Reviewed lines 10-20.","session_id":"claude-sess-1"}"#;

    let parsed =
        parse_claude_stream_json(stream_fixture, Some(0), "").expect("claude stream should parse");
    assert_eq!(parsed.text, "Reviewed lines 10-20.");
    assert_eq!(parsed.session_id.as_deref(), Some("claude-sess-1"));

    let structured_fixture = r#"{"type":"result","subtype":"success","is_error":false,"result":"","structured_output":{"goal":"Ship Phase 2"},"session_id":"claude-sess-2"}"#;
    let structured = parse_claude_stream_json(structured_fixture, Some(0), "")
        .expect("structured output should parse");
    assert_eq!(structured.text, r#"{"goal":"Ship Phase 2"}"#);
    assert_eq!(structured.session_id.as_deref(), Some("claude-sess-2"));

    let auth_err_fixture = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Failed to authenticate"}]},"session_id":"claude-sess-3","error":"authentication_failed","is_api_error_message":true}
{"type":"result","is_error":true,"result":"Failed to authenticate","session_id":"claude-sess-3"}"#;
    let err = parse_claude_stream_json(auth_err_fixture, Some(0), "")
        .expect_err("auth error must return ProviderUnavailable");
    match err {
        AppError::ProviderUnavailable(msg) => {
            assert!(msg.contains("claude auth login"), "unexpected msg: {msg}");
        }
        other => panic!("unexpected error variant: {other:?}"),
    }
}

#[test]
fn parses_codex_login_and_jsonl_events() {
    assert!(parse_codex_login_status(
        Some(0),
        "Logged in using ChatGPT\n",
        ""
    ));
    assert!(!parse_codex_login_status(Some(1), "Not logged in\n", ""));
    assert!(!parse_codex_login_status(Some(0), "Something else\n", ""));

    // Includes a real-world non-fatal metadata warning item before agent_message.
    let fixture = r#"{"type":"thread.started","thread_id":"codex-thread-99"}
{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `gpt-5.4` not found. Defaulting to fallback metadata."}}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Everything looks safe."}}
{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":12}}"#;

    let parsed = parse_codex_jsonl(fixture, Some(0), "").expect("codex jsonl should parse");
    assert_eq!(parsed.text, "Everything looks safe.");
    assert_eq!(parsed.session_id.as_deref(), Some("codex-thread-99"));

    let failed_fixture = r#"{"type":"thread.started","thread_id":"codex-thread-100"}
{"type":"turn.started"}
{"type":"turn.failed","error":{"message":"The model is not supported."}}"#;
    let err =
        parse_codex_jsonl(failed_fixture, Some(1), "").expect_err("turn.failed must return error");
    match err {
        AppError::ProviderUnavailable(msg) => {
            assert!(msg.contains("The model is not supported"), "msg: {msg}");
        }
        other => panic!("unexpected error variant: {other:?}"),
    }
}

#[test]
fn builds_expected_cli_args_for_all_providers() {
    let temp = std::env::temp_dir();

    let mut agy_req = sample_request(&temp);
    agy_req.effort = EffortLevel::XHigh;
    agy_req.system_prompt = Some("System rule".to_string());
    agy_req.session_id = Some("conv-1".to_string());
    agy_req.json_schema = Some(r#"{"type":"object"}"#.to_string());
    agy_req.allow_edits = false;

    let agy_args = build_agy_args(&agy_req);
    assert_eq!(
        agy_args,
        vec![
            "--output-format",
            "stream-json",
            "--disable-slash-commands",
            "--sandbox",
            "--model",
            "gemini-4-neon-high",
            "--json-schema",
            r#"{"type":"object"}"#,
            "-r",
            "conv-1",
            "-p=Use only the supplied review context. Answer directly without tools, shell commands, or workspace exploration. Identify any missing information in your answer.\n\nSystem rule\n\nExplain this diff",
        ]
    );

    agy_req.allow_edits = true;
    let agy_edit_args = build_agy_args(&agy_req);
    assert!(agy_edit_args
        .windows(2)
        .any(|w| w == ["--mode", "accept-edits"]));

    let mut claude_req = sample_request(&temp);
    claude_req.model_id = "claude-sonnet-4-5".to_string();
    claude_req.effort = EffortLevel::Max;
    claude_req.system_prompt = Some("Be concise".to_string());
    claude_req.session_id = Some("sess-c1".to_string());
    claude_req.json_schema = Some(r#"{"type":"object"}"#.to_string());
    claude_req.prompt = "-leading-dash prompt".to_string();
    claude_req.allow_edits = true;

    let claude_args = build_claude_args(&claude_req);
    assert_eq!(
        claude_args,
        vec![
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--effort",
            "max",
            "--permission-mode",
            "acceptEdits",
            "--model",
            "claude-sonnet-4-5",
            "--system-prompt",
            "Be concise",
            "--json-schema",
            r#"{"type":"object"}"#,
            "-r",
            "sess-c1",
            "--",
            "-leading-dash prompt",
        ]
    );

    let mut codex_req = sample_request(&temp);
    codex_req.model_id = "gpt-5.4".to_string();
    codex_req.effort = EffortLevel::Max;
    codex_req.allow_edits = false;
    let schema_path = Path::new("/tmp/schema.json");
    let codex_ro_args = build_codex_args(&codex_req, Some(schema_path));
    assert_eq!(
        codex_ro_args,
        vec![
            "exec",
            "--json",
            "-c",
            "model=\"gpt-5.4\"",
            "-c",
            "model_reasoning_effort=\"max\"",
            "--skip-git-repo-check",
            "-C",
            &temp.to_string_lossy(),
            "--sandbox",
            "read-only",
            "--output-schema",
            "/tmp/schema.json",
            "Explain this diff",
        ]
    );

    codex_req.allow_edits = true;
    let codex_edit_args = build_codex_args(&codex_req, None);
    assert!(codex_edit_args.iter().any(|a| a == "workspace-write"));

    codex_req.session_id = Some("codex-thread-77".to_string());
    let codex_resume_args = build_codex_args(&codex_req, Some(schema_path));
    assert_eq!(
        codex_resume_args,
        vec![
            "exec",
            "--skip-git-repo-check",
            "-C",
            &temp.to_string_lossy(),
            "--sandbox",
            "workspace-write",
            "resume",
            "--json",
            "-c",
            "model=\"gpt-5.4\"",
            "-c",
            "model_reasoning_effort=\"max\"",
            "--output-schema",
            "/tmp/schema.json",
            "codex-thread-77",
            "Explain this diff",
        ]
    );
}

#[test]
fn list_ai_providers_orders_providers_and_reports_auth_states() {
    let runner = Arc::new(MockCommandRunner::routed(vec![
        // agy --version & agy models -> Ready
        (
            (AiProviderKind::Agy, "version"),
            Ok(CliOutput {
                exit_code: Some(0),
                stdout: "1.5.21\n".to_string(),
                stderr: String::new(),
            }),
        ),
        (
            (AiProviderKind::Agy, "models"),
            Ok(CliOutput {
                exit_code: Some(0),
                stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n".to_string(),
                stderr: "Fetching available models...\n".to_string(),
            }),
        ),
        // claude --version & claude auth status -> LoginRequired
        (
            (AiProviderKind::Claude, "version"),
            Ok(CliOutput {
                exit_code: Some(0),
                stdout: "2.1.325 (Claude Code)\n".to_string(),
                stderr: String::new(),
            }),
        ),
        (
            (AiProviderKind::Claude, "auth_status"),
            Ok(CliOutput {
                exit_code: Some(0),
                stdout: r#"{"loggedIn":false,"email":"hidden@example.com"}"#.to_string(),
                stderr: String::new(),
            }),
        ),
        ((AiProviderKind::Claude, "models"), Ok(CliOutput {
            exit_code: Some(0), stdout: r#"{"response":{"request_id":"catalog","response":{"models":[{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus","supportedEffortLevels":["high"]}]}}}"#.into(), stderr: String::new(),
        })),
        // codex --version -> CliNotFound
        (
            (AiProviderKind::Codex, "version"),
            Err(CliRunError::NotFound),
        ),
    ]));

    let statuses = list_ai_providers_with_runner(runner).expect("list_ai_providers should succeed");
    assert_eq!(statuses.len(), 3);

    assert_eq!(statuses[0].provider, AiProviderKind::Agy);
    assert_eq!(statuses[0].status, ProviderAuthStatus::Ready);
    assert_eq!(statuses[0].cli_version.as_deref(), Some("1.5.21"));
    assert_eq!(
        statuses[0].default_model_id.as_deref(),
        Some("gemini-4-neon-high")
    );
    assert_eq!(statuses[0].models.len(), 1);

    assert_eq!(statuses[1].provider, AiProviderKind::Claude);
    assert_eq!(statuses[1].status, ProviderAuthStatus::LoginRequired);
    assert_eq!(
        statuses[1].cli_version.as_deref(),
        Some("2.1.325 (Claude Code)")
    );
    assert!(!statuses[1].models.is_empty());

    assert_eq!(statuses[2].provider, AiProviderKind::Codex);
    assert_eq!(statuses[2].status, ProviderAuthStatus::CliNotFound);
    assert!(statuses[2].cli_version.is_none());
    assert!(statuses[2].models.is_empty());
}

struct ParallelRendezvousRunner {
    state: Mutex<(usize, bool)>,
    cv: Condvar,
}

impl ParallelRendezvousRunner {
    fn new() -> Self {
        Self {
            state: Mutex::new((0, false)),
            cv: Condvar::new(),
        }
    }

    fn wait_for_all_four_concurrent_calls(&self) {
        let mut guard = self.state.lock().expect("rendezvous lock poisoned");
        guard.0 += 1;
        if guard.0 >= 4 {
            guard.1 = true;
            self.cv.notify_all();
            return;
        }
        let deadline = Duration::from_secs(2);
        while !guard.1 {
            let (next, timeout) = self
                .cv
                .wait_timeout(guard, deadline)
                .expect("rendezvous condvar poisoned");
            guard = next;
            assert!(
                !timeout.timed_out(),
                "expected agy(version), agy(models), claude(version), and codex(version) to run concurrently (seen={})",
                guard.0
            );
        }
    }
}

impl CommandRunner for ParallelRendezvousRunner {
    fn run(&self, invocation: &CliInvocation<'_>) -> Result<CliOutput, CliRunError> {
        match (invocation.provider, invocation.command_kind) {
            (AiProviderKind::Agy, "version") => {
                self.wait_for_all_four_concurrent_calls();
                Ok(CliOutput {
                    exit_code: Some(0),
                    stdout: "1.6.0\n".to_string(),
                    stderr: String::new(),
                })
            }
            (AiProviderKind::Agy, "models") => {
                self.wait_for_all_four_concurrent_calls();
                // Finish slightly after Claude/Codex to verify deterministic [Agy, Claude, Codex] ordering.
                std::thread::sleep(Duration::from_millis(20));
                Ok(CliOutput {
                    exit_code: Some(0),
                    stdout: "gemini-4-neon-high\tGemini 4 Neon\n".to_string(),
                    stderr: String::new(),
                })
            }
            (AiProviderKind::Claude, "version") => {
                self.wait_for_all_four_concurrent_calls();
                Ok(CliOutput {
                    exit_code: Some(0),
                    stdout: "2.2.0\n".to_string(),
                    stderr: String::new(),
                })
            }
            (AiProviderKind::Claude, "auth_status") => Ok(CliOutput {
                exit_code: Some(0),
                stdout: r#"{"loggedIn":true}"#.to_string(),
                stderr: String::new(),
            }),
            (AiProviderKind::Codex, "version") => {
                self.wait_for_all_four_concurrent_calls();
                Ok(CliOutput {
                    exit_code: Some(0),
                    stdout: "0.9.0\n".to_string(),
                    stderr: String::new(),
                })
            }
            (AiProviderKind::Codex, "auth_status") => Ok(CliOutput {
                exit_code: Some(0),
                stdout: "Logged in using ChatGPT\n".to_string(),
                stderr: String::new(),
            }),
            (_, "models") => Ok(CliOutput {
                exit_code: Some(0),
                stdout: String::new(),
                stderr: String::new(),
            }),
            other => panic!("unexpected command invocation: {other:?}"),
        }
    }
}

#[test]
fn list_ai_providers_runs_providers_and_agy_checks_in_parallel_and_preserves_order() {
    let runner = Arc::new(ParallelRendezvousRunner::new());
    let statuses = list_ai_providers_with_runner(runner)
        .expect("parallel provider status check should succeed");

    assert_eq!(statuses.len(), 3);
    assert_eq!(statuses[0].provider, AiProviderKind::Agy);
    assert_eq!(statuses[0].status, ProviderAuthStatus::Ready);
    assert_eq!(statuses[1].provider, AiProviderKind::Claude);
    assert_eq!(statuses[1].status, ProviderAuthStatus::Ready);
    assert_eq!(statuses[2].provider, AiProviderKind::Codex);
    assert_eq!(statuses[2].status, ProviderAuthStatus::Ready);
}

#[test]
fn list_ai_providers_propagates_io_error_from_parallel_workers() {
    let runner = Arc::new(MockCommandRunner::routed(vec![
        ((AiProviderKind::Agy, "version"), Err(CliRunError::NotFound)),
        ((AiProviderKind::Agy, "models"), Err(CliRunError::NotFound)),
        (
            (AiProviderKind::Claude, "version"),
            Err(CliRunError::Io("spawn failed".to_string())),
        ),
        (
            (AiProviderKind::Codex, "version"),
            Err(CliRunError::NotFound),
        ),
    ]));

    let err = list_ai_providers_with_runner(runner).expect_err("io error must propagate");
    assert!(matches!(err, AppError::IoError(msg) if msg.contains("spawn failed")));
}

#[test]
fn codex_execute_writes_and_cleans_up_temp_schema_file() {
    let temp = std::env::temp_dir();
    let runner = Arc::new(MockCommandRunner::new(vec![Ok(CliOutput {
        exit_code: Some(0),
        stdout: r#"{"type":"thread.started","thread_id":"t-1"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Fixed"}}
{"type":"turn.completed"}"#
            .to_string(),
        stderr: String::new(),
    })]));

    let provider = create_provider_with_runner(AiProviderKind::Codex, Arc::clone(&runner) as _);
    let mut req = sample_request(&temp);
    req.model_id = "gpt-5.4".to_string();
    req.json_schema = Some(r#"{"type":"object","required":["summary"]}"#.to_string());

    let response = provider
        .execute_prompt(&req)
        .expect("codex execute should succeed");
    assert_eq!(response.text, "Fixed");
    assert_eq!(response.session_id.as_deref(), Some("t-1"));

    let calls = runner.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].binary, "codex");
    assert_eq!(calls[0].current_dir.as_deref(), Some(temp.as_path()));
    assert_eq!(
        calls[0].schema_file_contents.as_deref(),
        Some(r#"{"type":"object","required":["summary"]}"#)
    );

    let schema_arg_path = calls[0]
        .args
        .windows(2)
        .find(|w| w[0] == "--output-schema")
        .map(|w| PathBuf::from(&w[1]))
        .expect("expected --output-schema flag");
    assert!(
        !schema_arg_path.exists(),
        "temporary schema file should be cleaned up on drop"
    );
}

#[test]
fn execute_validates_repo_path_and_handles_missing_cli() {
    let provider = create_provider(AiProviderKind::Agy);
    let mut bad_repo = sample_request(Path::new("/nonexistent/gitbrief/repo/path"));
    bad_repo.prompt = "hello".to_string();
    let err = provider
        .execute_prompt(&bad_repo)
        .expect_err("nonexistent repo path must error");
    assert!(matches!(err, AppError::RepoNotFound(_)));

    let runner = Arc::new(MockCommandRunner::new(vec![Err(CliRunError::NotFound)]));
    let claude = create_provider_with_runner(AiProviderKind::Claude, runner);
    let req = sample_request(&std::env::temp_dir());
    let err = claude
        .execute_prompt(&req)
        .expect_err("missing CLI must return ProviderUnavailable");
    assert!(matches!(err, AppError::ProviderUnavailable(_)));
}

#[test]
fn resolve_fast_refinement_model_picks_lightweight_candidates_and_low_effort() {
    // Agy: prefers gemini-4-hydrogen-low even when gemini-4-neon-high is selected.
    let agy_models = vec![
        "gemini-4-neon-high".to_string(),
        "gemini-4-hydrogen-medium".to_string(),
        "gemini-4-hydrogen-low".to_string(),
    ];
    let (model, effort) =
        resolve_fast_refinement_model(AiProviderKind::Agy, "gemini-4-neon-high", &agy_models);
    assert_eq!(model, "gemini-4-hydrogen-low");
    assert_eq!(effort, EffortLevel::Low);

    // Agy fallback to flash / default when hydrogen is absent or available list is empty.
    let (agy_flash, agy_flash_effort) = resolve_fast_refinement_model(
        AiProviderKind::Agy,
        "gemini-4-neon-high",
        &["gemini-4-neon-high".into(), "gemini-2.5-flash".into()],
    );
    assert_eq!(agy_flash, "gemini-2.5-flash");
    assert_eq!(agy_flash_effort, EffortLevel::Low);

    let (agy_empty_default, _) = resolve_fast_refinement_model(AiProviderKind::Agy, "   ", &[]);
    assert_eq!(agy_empty_default, "gemini-4-hydrogen-low");

    let (agy_fallback, _) = resolve_fast_refinement_model(AiProviderKind::Agy, "custom-model", &[]);
    assert_eq!(agy_fallback, "custom-model");

    // Claude: prefers haiku over sonnet/opus and defaults to "haiku" when list is empty.
    let (claude_model, claude_effort) = resolve_fast_refinement_model(
        AiProviderKind::Claude,
        "claude-opus-4-5",
        &[
            "claude-opus-4-5".into(),
            "claude-sonnet-4-5".into(),
            "claude-haiku-4-5".into(),
        ],
    );
    assert_eq!(claude_model, "claude-haiku-4-5");
    assert_eq!(claude_effort, EffortLevel::Low);

    let (claude_empty, claude_empty_effort) =
        resolve_fast_refinement_model(AiProviderKind::Claude, "claude-opus-4-5", &[]);
    assert_eq!(claude_empty, "haiku");
    assert_eq!(claude_empty_effort, EffortLevel::Low);

    // Codex: prefers mini/nano/codex lightweight candidates and always fixes EffortLevel::Low.
    let (codex_mini, codex_mini_effort) = resolve_fast_refinement_model(
        AiProviderKind::Codex,
        "gpt-5.4",
        &["gpt-5.4".into(), "gpt-5.4-mini".into()],
    );
    assert_eq!(codex_mini, "gpt-5.4-mini");
    assert_eq!(codex_mini_effort, EffortLevel::Low);

    let (codex_codex, _) = resolve_fast_refinement_model(
        AiProviderKind::Codex,
        "gpt-5.4",
        &["gpt-5.4".into(), "gpt-5.3-codex".into()],
    );
    assert_eq!(codex_codex, "gpt-5.3-codex");

    let (codex_empty, codex_empty_effort) =
        resolve_fast_refinement_model(AiProviderKind::Codex, "", &[]);
    assert_eq!(codex_empty, "codex");
    assert_eq!(codex_empty_effort, EffortLevel::Low);
}
