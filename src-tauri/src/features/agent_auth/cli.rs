use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::engine::general_purpose::{
    STANDARD as BASE64_STANDARD, STANDARD_NO_PAD as BASE64_STANDARD_NO_PAD,
    URL_SAFE as BASE64_URL_SAFE, URL_SAFE_NO_PAD as BASE64_URL_SAFE_NO_PAD,
};
use base64::Engine;

use crate::contracts::{AgentCliClient, AppError};

use super::github_api::{
    acquire_installation_token, AgentAuthContext, GitHubAppApi, ReqwestGitHubAppApi,
};
use super::integrations::{parse_client_flag, split_shell_segments};
use super::store::{
    global_token_cache, redact_secrets, AgentAuthPaths, AgentBotConfig, DefaultAgentAuthPaths,
    SecretStore, SystemSecretStore, TokenCache,
};
use super::{
    build_bot_child_env, get_agent_bot_status_with_deps, parse_github_owner_repo,
    resolve_current_executable_path, resolve_repo_remote_and_slug, test_agent_bot_token_with_deps,
};

pub(crate) const ASKPASS_TOKEN_ENV: &str = "GITBRIEF_ASKPASS_TOKEN";

enum RunCommandSpec {
    Shell(String),
    Argv(Vec<String>),
}

pub fn run_headless_cli(args: &[String]) -> i32 {
    let paths = DefaultAgentAuthPaths;
    let secret_store = SystemSecretStore::new(&paths);
    let cache = global_token_cache();
    let api = ReqwestGitHubAppApi::new();
    let exe_path = resolve_current_executable_path();

    let mut stdout = io::stdout();
    let mut stderr = io::stderr();

    run_headless_cli_with_deps(
        args,
        &|| read_all_stdin(),
        &paths,
        &secret_store,
        cache,
        &api,
        &exe_path,
        &mut stdout,
        &mut stderr,
    )
}

pub fn run_headless_askpass(args: &[String]) -> i32 {
    let prompt = args.first().map(String::as_str).unwrap_or("");
    let token = std::env::var(ASKPASS_TOKEN_ENV).ok();
    let mut stdout = io::stdout();
    let mut stderr = io::stderr();
    execute_askpass(prompt, token.as_deref(), &mut stdout, &mut stderr)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_headless_cli_with_deps(
    args: &[String],
    read_stdin: &dyn Fn() -> Result<String, AppError>,
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let Some(subcmd) = args.first().map(String::as_str) else {
        let _ = writeln!(stdout, "{}", cli_usage());
        return 0;
    };

    match subcmd {
        "-h" | "--help" | "help" => {
            let _ = writeln!(stdout, "{}", cli_usage());
            0
        }
        "status" => cmd_status(
            &args[1..],
            paths,
            secret_store,
            api,
            exe_path,
            stdout,
            stderr,
        ),
        "hook" => cmd_hook(
            &args[1..],
            read_stdin,
            paths,
            secret_store,
            exe_path,
            stdout,
            stderr,
        ),
        "run" => cmd_run(
            &args[1..],
            paths,
            secret_store,
            cache,
            api,
            exe_path,
            stdout,
            stderr,
        ),
        "askpass" => {
            let prompt = args.get(1).map(String::as_str).unwrap_or("");
            let token = std::env::var(ASKPASS_TOKEN_ENV).ok();
            execute_askpass(prompt, token.as_deref(), stdout, stderr)
        }
        "test" => cmd_test(&args[1..], paths, secret_store, cache, api, stdout, stderr),
        other => {
            let _ = writeln!(
                stderr,
                "未知の agent-auth サブコマンドです: '{other}'\n{}",
                cli_usage()
            );
            2
        }
    }
}

fn cli_usage() -> &'static str {
    "Usage: gitbrief agent-auth <status [--json] | hook [--client agy|claude|codex] | run [--cwd <dir>] [--cmd-b64 <b64> | -- <cmd...>] | askpass [<prompt>] | test --repo <path>>"
}

fn cmd_status(
    args: &[String],
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let as_json = args.iter().any(|a| a == "--json");
    match get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false) {
        Ok(status) => {
            if as_json {
                match serde_json::to_string_pretty(&status) {
                    Ok(json) => {
                        let _ = writeln!(stdout, "{json}");
                    }
                    Err(err) => {
                        let _ = writeln!(stderr, "JSON シリアライズに失敗しました: {err}");
                        return 1;
                    }
                }
            } else {
                let _ = writeln!(
                    stdout,
                    "configured: {}\napp_id: {}\nbot_actor: {}\nviewer: {}\npolicy: {:?}",
                    status.configured,
                    status.app_id.as_deref().unwrap_or("-"),
                    status.bot_actor_login.as_deref().unwrap_or("-"),
                    status.viewer_login.as_deref().unwrap_or("-"),
                    status.policy
                );
                for hook in &status.cli_hooks {
                    let _ = writeln!(
                        stdout,
                        "hook [{}]: {} ({})",
                        hook.label,
                        if hook.hook_installed {
                            "installed"
                        } else {
                            "not installed"
                        },
                        hook.config_path
                    );
                }
            }
            0
        }
        Err(err) => {
            let _ = writeln!(stderr, "{err}");
            1
        }
    }
}

fn cmd_hook(
    args: &[String],
    read_stdin: &dyn Fn() -> Result<String, AppError>,
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    exe_path: &str,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let mut explicit_client: Option<AgentCliClient> = None;
    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--client" {
            let Some(val) = args.get(idx + 1) else {
                let _ = writeln!(stderr, "--client の値を指定してください。");
                return 2;
            };
            match parse_client_flag(val) {
                Ok(c) => explicit_client = Some(c),
                Err(err) => {
                    let _ = writeln!(stderr, "{err}");
                    return 2;
                }
            }
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--client=") {
            match parse_client_flag(val) {
                Ok(c) => explicit_client = Some(c),
                Err(err) => {
                    let _ = writeln!(stderr, "{err}");
                    return 2;
                }
            }
            idx += 1;
            continue;
        }
        idx += 1;
    }

    let stdin_data = match read_stdin() {
        Ok(data) => data,
        Err(err) => {
            let _ = writeln!(stderr, "{err}");
            write_hook_passthrough(stdout, explicit_client);
            return 0;
        }
    };

    let parsed = serde_json::from_str::<serde_json::Value>(&stdin_data).unwrap_or_default();
    let client =
        explicit_client.unwrap_or_else(|| super::integrations::detect_client_from_payload(&parsed));
    let Some(command) = super::integrations::extract_command_from_payload(&parsed, client) else {
        write_hook_passthrough(stdout, Some(client));
        return 0;
    };
    if super::integrations::classify_shell_command(&command)
        == super::integrations::CommandInterception::Ignore
    {
        write_hook_passthrough(stdout, Some(client));
        return 0;
    }
    let cwd = parsed
        .pointer("/tool_input/workdir")
        .or_else(|| parsed.pointer("/toolCall/args/Cwd"))
        .or_else(|| parsed.get("cwd"))
        .and_then(|s| s.as_str())
        .map(Path::new);
    let global = AgentBotConfig::load(paths).unwrap_or_default();
    let mut config = match resolve_run_owner_repo(cwd, &RunCommandSpec::Shell(command.clone())) {
        Ok((owner, _)) => super::accounts::AccountPaths::for_owner(paths, &owner)
            .and_then(|account| AgentBotConfig::load(&account))
            .unwrap_or_default(),
        Err(_) => global.clone(),
    };
    config.policy = global.policy;
    let key_available = config
        .app_id
        .as_deref()
        .and_then(|id| {
            secret_store
                .load_private_key(id, config.key_storage)
                .ok()
                .flatten()
        })
        .is_some();
    let output = super::integrations::evaluate_hook_command(
        client,
        &command,
        exe_path,
        cwd,
        &config,
        key_available,
    );
    let serialized = serde_json::to_string(&output)
        .unwrap_or_else(|_| super::integrations::format_passthrough_response(client).to_string());
    let _ = writeln!(stdout, "{serialized}");
    0
}

fn write_hook_passthrough(stdout: &mut dyn Write, client: Option<AgentCliClient>) {
    let payload = match client {
        Some(c) => super::integrations::format_passthrough_response(c),
        None => serde_json::json!({}),
    };
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
    let _ = writeln!(stdout, "{serialized}");
}

fn cmd_test(
    args: &[String],
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let mut repo_path: Option<String> = None;
    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--repo" {
            repo_path = args.get(idx + 1).cloned();
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--repo=") {
            repo_path = Some(val.to_string());
            idx += 1;
            continue;
        }
        if !arg.starts_with('-') && repo_path.is_none() {
            repo_path = Some(arg.to_string());
        }
        idx += 1;
    }

    let target = repo_path.unwrap_or_else(|| ".".to_string());
    match test_agent_bot_token_with_deps(paths, secret_store, cache, api, &target) {
        Ok(res) => {
            if let Ok(json) = serde_json::to_string_pretty(&res) {
                let _ = writeln!(stdout, "{json}");
            }
            if res.ok {
                0
            } else {
                1
            }
        }
        Err(err) => {
            let _ = writeln!(stderr, "{err}");
            1
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn cmd_run(
    args: &[String],
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let (explicit_cwd, cmd_spec) = match parse_run_args(args) {
        Ok(parsed) => parsed,
        Err(msg) => {
            let _ = writeln!(stderr, "{msg}");
            return 2;
        }
    };

    let (owner, repo) = match resolve_run_owner_repo(explicit_cwd.as_deref(), &cmd_spec) {
        Ok(pair) => pair,
        Err(err) => {
            let _ = writeln!(stderr, "{err}");
            return 1;
        }
    };

    let ctx = AgentAuthContext {
        paths,
        secret_store,
        cache,
        api,
    };
    let (first_token, _) = match acquire_installation_token(&ctx, &owner, &repo, false) {
        Ok(val) => val,
        Err(err) => {
            let _ = writeln!(stderr, "{err}");
            return 1;
        }
    };

    let first_exec = execute_child_with_bot_env(
        &cmd_spec,
        explicit_cwd.as_deref(),
        exe_path,
        &first_token.token,
    );

    let final_exec = match first_exec {
        Ok(out) if out.exit_code != 0 && is_cli_auth_401(&out.stderr, &out.stdout) => {
            let Ok((refreshed, _)) = acquire_installation_token(&ctx, &owner, &repo, true) else {
                write_redacted_outputs(&out, &[first_token.token.as_str()], stdout, stderr);
                return out.exit_code;
            };
            let retry_exec = execute_child_with_bot_env(
                &cmd_spec,
                explicit_cwd.as_deref(),
                exe_path,
                &refreshed.token,
            );
            match retry_exec {
                Ok(retry_out) => {
                    write_redacted_outputs(
                        &retry_out,
                        &[first_token.token.as_str(), refreshed.token.as_str()],
                        stdout,
                        stderr,
                    );
                    return retry_out.exit_code;
                }
                Err(err) => {
                    let safe = redact_secrets(
                        &err.to_string(),
                        &[first_token.token.as_str(), refreshed.token.as_str()],
                    );
                    let _ = writeln!(stderr, "{safe}");
                    return 1;
                }
            }
        }
        Ok(out) => out,
        Err(err) => {
            let safe = redact_secrets(&err.to_string(), &[first_token.token.as_str()]);
            let _ = writeln!(stderr, "{safe}");
            return 1;
        }
    };

    write_redacted_outputs(&final_exec, &[first_token.token.as_str()], stdout, stderr);
    final_exec.exit_code
}

pub(crate) fn execute_askpass(
    prompt: &str,
    token: Option<&str>,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) -> i32 {
    let lower = prompt.to_ascii_lowercase();
    if lower.contains("username") {
        let _ = writeln!(stdout, "x-access-token");
        return 0;
    }

    match token.map(str::trim).filter(|s| !s.is_empty()) {
        Some(secret) => {
            let _ = writeln!(stdout, "{secret}");
            0
        }
        None => {
            let _ = writeln!(
                stderr,
                "GitBrief askpass token ({ASKPASS_TOKEN_ENV}) が設定されていません。"
            );
            1
        }
    }
}

fn parse_run_args(args: &[String]) -> Result<(Option<PathBuf>, RunCommandSpec), String> {
    let mut cwd: Option<PathBuf> = None;
    let mut cmd_b64: Option<String> = None;
    let mut passthrough: Option<Vec<String>> = None;

    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--" {
            let rest = args[idx + 1..].to_vec();
            if rest.is_empty() {
                return Err("`--` の後に実行するコマンドを指定してください。".to_string());
            }
            passthrough = Some(rest);
            break;
        }
        if arg == "--cwd" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--cwd のディレクトリを指定してください。".to_string())?;
            cwd = Some(PathBuf::from(val));
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--cwd=") {
            cwd = Some(PathBuf::from(val));
            idx += 1;
            continue;
        }
        if arg == "--cmd-b64" {
            let val = args
                .get(idx + 1)
                .ok_or_else(|| "--cmd-b64 の値を指定してください。".to_string())?;
            cmd_b64 = Some(val.clone());
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--cmd-b64=") {
            cmd_b64 = Some(val.to_string());
            idx += 1;
            continue;
        }
        return Err(format!("不明なオプションです: '{arg}'\n{}", cli_usage()));
    }

    if let Some(argv) = passthrough {
        return Ok((cwd, RunCommandSpec::Argv(argv)));
    }
    if let Some(encoded) = cmd_b64 {
        let decoded = decode_cmd_b64(&encoded)?;
        return Ok((cwd, RunCommandSpec::Shell(decoded)));
    }
    Err(format!(
        "--cmd-b64 <b64> または -- <cmd...> のいずれかを指定してください。\n{}",
        cli_usage()
    ))
}

fn decode_cmd_b64(encoded: &str) -> Result<String, String> {
    let trimmed = encoded.trim();
    let bytes = BASE64_URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| BASE64_URL_SAFE.decode(trimmed))
        .or_else(|_| BASE64_STANDARD.decode(trimmed))
        .or_else(|_| BASE64_STANDARD_NO_PAD.decode(trimmed))
        .map_err(|_| "--cmd-b64 の Base64 デコードに失敗しました。".to_string())?;
    let cmd = String::from_utf8(bytes)
        .map_err(|_| "--cmd-b64 のコマンド文字列が UTF-8 ではありません。".to_string())?;
    if cmd.trim().is_empty() {
        return Err("実行コマンドが空です。".to_string());
    }
    Ok(cmd)
}

fn resolve_run_owner_repo(
    explicit_cwd: Option<&Path>,
    cmd_spec: &RunCommandSpec,
) -> Result<(String, String), AppError> {
    if let Some(pair) = extract_repo_slug_from_gh_args(cmd_spec) {
        return Ok(pair);
    }
    let mut candidate_dirs: Vec<PathBuf> = Vec::new();
    let base_dir = explicit_cwd
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));

    for hint_dir in extract_dir_hints_from_command(cmd_spec) {
        if hint_dir.is_absolute() {
            candidate_dirs.push(hint_dir);
        } else {
            candidate_dirs.push(base_dir.join(hint_dir));
        }
    }
    candidate_dirs.push(base_dir);

    let mut last_err: Option<AppError> = None;
    for dir in candidate_dirs {
        match resolve_repo_remote_and_slug(&dir) {
            Ok((_root, _remote, owner, repo)) => return Ok((owner, repo)),
            Err(err) => last_err = Some(err),
        }
    }

    Err(last_err.unwrap_or_else(|| {
        AppError::RepoNotFound("対象の GitHub リポジトリを解決できませんでした。".to_string())
    }))
}

fn extract_dir_hints_from_command(cmd_spec: &RunCommandSpec) -> Vec<PathBuf> {
    let segments = match cmd_spec {
        RunCommandSpec::Shell(script) => split_shell_segments(script),
        RunCommandSpec::Argv(argv) => vec![argv.clone()],
    };
    let mut dirs = Vec::new();
    for seg in segments {
        let Some(first) = seg.first() else {
            continue;
        };
        let bin = Path::new(first)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(first.as_str());
        if bin == "cd" {
            if let Some(target) = seg.get(1) {
                dirs.push(PathBuf::from(target));
            }
        } else if bin == "git" {
            let mut idx = 1;
            while idx + 1 < seg.len() {
                if seg[idx] == "-C" {
                    dirs.push(PathBuf::from(&seg[idx + 1]));
                    idx += 2;
                } else {
                    break;
                }
            }
        }
    }
    dirs
}

fn extract_repo_slug_from_gh_args(cmd_spec: &RunCommandSpec) -> Option<(String, String)> {
    let segments = match cmd_spec {
        RunCommandSpec::Shell(script) => split_shell_segments(script),
        RunCommandSpec::Argv(argv) => vec![argv.clone()],
    };
    for seg in segments {
        let Some(first) = seg.first() else {
            continue;
        };
        let bin = Path::new(first)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(first.as_str());
        if bin != "gh" {
            continue;
        }
        let mut idx = 1;
        while idx < seg.len() {
            let arg = seg[idx].as_str();
            if (arg == "-R" || arg == "--repo") && idx + 1 < seg.len() {
                if let Some(pair) = parse_owner_repo_or_url(&seg[idx + 1]) {
                    return Some(pair);
                }
                idx += 2;
                continue;
            }
            if let Some(val) = arg.strip_prefix("--repo=") {
                if let Some(pair) = parse_owner_repo_or_url(val) {
                    return Some(pair);
                }
            }
            if arg.starts_with("repos/") || arg.starts_with("/repos/") {
                let trimmed = arg.trim_start_matches('/');
                let parts: Vec<&str> = trimmed.split('/').collect();
                if parts.len() >= 3
                    && parts[0] == "repos"
                    && !parts[1].contains('{')
                    && !parts[2].contains('{')
                {
                    return Some((parts[1].to_string(), parts[2].to_string()));
                }
            }
            idx += 1;
        }
    }
    None
}

fn parse_owner_repo_or_url(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if let Ok(pair) = parse_github_owner_repo(trimmed) {
        return Some(pair);
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty() {
        return Some((parts[0].to_string(), parts[1].to_string()));
    }
    None
}

struct ChildExecOutput {
    exit_code: i32,
    stdout: String,
    stderr: String,
}

fn execute_child_with_bot_env(
    cmd_spec: &RunCommandSpec,
    cwd: Option<&Path>,
    exe_path: &str,
    token: &str,
) -> Result<ChildExecOutput, AppError> {
    let mut cmd = match cmd_spec {
        RunCommandSpec::Shell(script) => {
            #[cfg(unix)]
            {
                let mut c = Command::new("sh");
                c.args(["-c", script]);
                c
            }
            #[cfg(windows)]
            {
                let mut c = Command::new("cmd");
                c.args(["/C", script]);
                c
            }
        }
        RunCommandSpec::Argv(argv) => {
            let mut c = Command::new(&argv[0]);
            c.args(&argv[1..]);
            c
        }
    };

    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let existing_cfg_count = std::env::var("GIT_CONFIG_COUNT").ok();
    for (k, v) in build_bot_child_env(exe_path, token, existing_cfg_count.as_deref()) {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = cmd
        .output()
        .map_err(|err| AppError::IoError(format!("子プロセスの起動に失敗しました: {err}")))?;

    Ok(ChildExecOutput {
        exit_code: output.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

pub(crate) fn is_cli_auth_401(stderr: &str, stdout: &str) -> bool {
    let combined = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    combined.contains("401")
        || combined.contains("bad credentials")
        || combined.contains("invalid username or token")
        || combined.contains("authentication failed")
}

fn write_redacted_outputs(
    out: &ChildExecOutput,
    secrets: &[&str],
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
) {
    if !out.stdout.is_empty() {
        let safe = redact_secrets(&out.stdout, secrets);
        let _ = write!(stdout, "{safe}");
    }
    if !out.stderr.is_empty() {
        let safe = redact_secrets(&out.stderr, secrets);
        let _ = write!(stderr, "{safe}");
    }
}

fn read_all_stdin() -> Result<String, AppError> {
    let mut buf = Vec::new();
    io::stdin()
        .read_to_end(&mut buf)
        .map_err(|err| AppError::IoError(format!("標準入力の読み込みに失敗しました: {err}")))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}
