use std::fs;
use std::path::Path;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Map, Value};

use crate::contracts::{AgentCliClient, AppError, CliHookStatus, HookExecutionPolicy};

use super::store::{write_file_restricted_0600, AgentAuthPaths, AgentBotConfig};

const AGY_HOOK_NAME: &str = "gitbrief-agent-auth";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InterceptKind {
    GitPush,
    GhPrCreate,
    GhApiCreatePull,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommandInterception {
    Ignore,
    Intercept(InterceptKind),
}

pub(crate) fn client_label(client: AgentCliClient) -> &'static str {
    match client {
        AgentCliClient::Agy => "Gemini / Antigravity (agy)",
        AgentCliClient::Claude => "Claude Code (claude)",
        AgentCliClient::Codex => "OpenAI Codex CLI (codex)",
    }
}

pub(crate) fn client_flag_name(client: AgentCliClient) -> &'static str {
    match client {
        AgentCliClient::Agy => "agy",
        AgentCliClient::Claude => "claude",
        AgentCliClient::Codex => "codex",
    }
}

pub(crate) fn parse_client_flag(raw: &str) -> Result<AgentCliClient, AppError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "agy" | "gemini" | "antigravity" => Ok(AgentCliClient::Agy),
        "claude" | "claude-code" => Ok(AgentCliClient::Claude),
        "codex" => Ok(AgentCliClient::Codex),
        other => Err(AppError::InvalidRevision(format!(
            "未知の CLI クライアント種別です: '{other}'（agy / claude / codex を指定してください）"
        ))),
    }
}

pub(crate) fn all_cli_clients() -> [AgentCliClient; 3] {
    [
        AgentCliClient::Agy,
        AgentCliClient::Claude,
        AgentCliClient::Codex,
    ]
}

pub(crate) fn build_managed_hook_command(exe_path: &str, client: AgentCliClient) -> String {
    format!(
        "{} agent-auth hook --client {}",
        shell_quote_arg(exe_path),
        client_flag_name(client)
    )
}

pub(crate) fn shell_quote_arg(arg: &str) -> String {
    if !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '\\' | '.' | '_' | '-' | ':'))
    {
        return arg.to_string();
    }
    let escaped = arg.replace('\'', "'\\''");
    format!("'{escaped}'")
}

pub(crate) fn is_managed_hook_command(cmd: &str) -> bool {
    let tokens = split_simple_words(cmd);
    tokens
        .windows(2)
        .any(|pair| pair[0] == "agent-auth" && pair[1] == "hook")
}

pub(crate) fn inspect_all_cli_hooks(paths: &dyn AgentAuthPaths) -> Vec<CliHookStatus> {
    all_cli_clients()
        .into_iter()
        .map(|client| inspect_cli_hook(paths, client))
        .collect()
}

pub(crate) fn inspect_cli_hook(
    paths: &dyn AgentAuthPaths,
    client: AgentCliClient,
) -> CliHookStatus {
    let label = client_label(client).to_string();
    let Ok(config_path) = paths.cli_config_path(client) else {
        return CliHookStatus {
            client,
            label,
            config_path: String::new(),
            config_exists: false,
            hook_installed: false,
            managed_command: None,
        };
    };

    let config_exists = config_path.exists();
    let managed_command = if config_exists {
        read_json_object_if_exists(&config_path)
            .ok()
            .and_then(|root| find_managed_command(&root, client))
    } else {
        None
    };

    CliHookStatus {
        client,
        label,
        config_path: config_path.to_string_lossy().into_owned(),
        config_exists,
        hook_installed: managed_command.is_some(),
        managed_command,
    }
}

pub(crate) fn install_cli_hook(
    paths: &dyn AgentAuthPaths,
    client: AgentCliClient,
    exe_path: &str,
) -> Result<(), AppError> {
    let config_path = paths.cli_config_path(client)?;
    let mut root = read_json_object_if_exists(&config_path)?;
    let managed_cmd = build_managed_hook_command(exe_path, client);

    match client {
        AgentCliClient::Agy => {
            let entry = json!({
                "PreToolUse": [
                    {
                        "matcher": "run_command",
                        "hooks": [
                            {
                                "type": "command",
                                "command": managed_cmd
                            }
                        ]
                    }
                ]
            });
            root.insert(AGY_HOOK_NAME.to_string(), entry);
        }
        AgentCliClient::Claude => {
            upsert_pre_tool_use_hook(&mut root, "Bash", &managed_cmd)?;
        }
        AgentCliClient::Codex => {
            upsert_pre_tool_use_hook(&mut root, "^Bash$", &managed_cmd)?;
        }
    }

    write_json_object(&config_path, &root)
}

pub(crate) fn uninstall_cli_hook(
    paths: &dyn AgentAuthPaths,
    client: AgentCliClient,
) -> Result<(), AppError> {
    let config_path = paths.cli_config_path(client)?;
    if !config_path.exists() {
        return Ok(());
    }
    let mut root = read_json_object_if_exists(&config_path)?;
    let changed = match client {
        AgentCliClient::Agy => {
            let mut removed = root.remove(AGY_HOOK_NAME).is_some();
            if remove_managed_pre_tool_use_hooks(&mut root) {
                removed = true;
            }
            removed
        }
        AgentCliClient::Claude | AgentCliClient::Codex => {
            remove_managed_pre_tool_use_hooks(&mut root)
        }
    };

    if changed {
        write_json_object(&config_path, &root)?;
    }
    Ok(())
}

fn read_json_object_if_exists(path: &Path) -> Result<Map<String, Value>, AppError> {
    if !path.exists() {
        return Ok(Map::new());
    }
    let raw = fs::read_to_string(path).map_err(|err| {
        AppError::IoError(format!(
            "CLI 設定ファイルの読み込みに失敗しました ({}): {err}",
            path.display()
        ))
    })?;
    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: Value = serde_json::from_str(&raw).map_err(|err| {
        AppError::IoError(format!(
            "CLI 設定ファイルの JSON が破損しているため安全のため更新を中止しました ({}): {err}",
            path.display()
        ))
    })?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(AppError::IoError(format!(
            "CLI 設定ファイルのルートが JSON オブジェクトではありません ({})",
            path.display()
        ))),
    }
}

fn write_json_object(path: &Path, root: &Map<String, Value>) -> Result<(), AppError> {
    let mut pretty = serde_json::to_string_pretty(&Value::Object(root.clone())).map_err(|err| {
        AppError::IoError(format!(
            "CLI 設定 JSON のシリアライズに失敗しました ({}): {err}",
            path.display()
        ))
    })?;
    pretty.push('\n');
    write_file_restricted_0600(path, pretty.as_bytes())
}

fn upsert_pre_tool_use_hook(
    root: &mut Map<String, Value>,
    matcher: &str,
    managed_cmd: &str,
) -> Result<(), AppError> {
    let hooks_val = root
        .entry("hooks".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let hooks_obj = hooks_val.as_object_mut().ok_or_else(|| {
        AppError::IoError(
            "設定ファイル内の 'hooks' フィールドがオブジェクトではありません。".to_string(),
        )
    })?;

    let pre_tool_val = hooks_obj
        .entry("PreToolUse".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    let pre_tool_arr = pre_tool_val.as_array_mut().ok_or_else(|| {
        AppError::IoError(
            "設定ファイル内の 'hooks.PreToolUse' フィールドが配列ではありません。".to_string(),
        )
    })?;

    let new_handler = json!({
        "type": "command",
        "command": managed_cmd
    });

    let mut updated_existing = false;
    let mut retained = Vec::with_capacity(pre_tool_arr.len() + 1);
    for mut group_val in std::mem::take(pre_tool_arr) {
        let is_matching_group = group_val
            .get("matcher")
            .and_then(|v| v.as_str())
            .is_some_and(|m| m == matcher);

        if let Some(group_hooks) = group_val.get_mut("hooks").and_then(|v| v.as_array_mut()) {
            let had_managed = group_hooks.iter().any(|item| {
                item.get("command")
                    .and_then(|c| c.as_str())
                    .is_some_and(is_managed_hook_command)
            });

            group_hooks.retain(|item| {
                !item
                    .get("command")
                    .and_then(|c| c.as_str())
                    .is_some_and(is_managed_hook_command)
            });

            if had_managed && is_matching_group && !updated_existing {
                group_hooks.push(new_handler.clone());
                updated_existing = true;
            }

            if !group_hooks.is_empty() {
                retained.push(group_val);
            }
        } else {
            retained.push(group_val);
        }
    }

    if !updated_existing {
        retained.push(json!({
            "matcher": matcher,
            "hooks": [new_handler]
        }));
    }

    *pre_tool_arr = retained;
    Ok(())
}

fn remove_managed_pre_tool_use_hooks(root: &mut Map<String, Value>) -> bool {
    let Some(hooks_obj) = root.get_mut("hooks").and_then(|v| v.as_object_mut()) else {
        return false;
    };
    let Some(pre_tool_arr) = hooks_obj
        .get_mut("PreToolUse")
        .and_then(|v| v.as_array_mut())
    else {
        return false;
    };

    let mut changed = false;
    let mut retained = Vec::with_capacity(pre_tool_arr.len());
    for mut group_val in std::mem::take(pre_tool_arr) {
        if let Some(group_hooks) = group_val.get_mut("hooks").and_then(|v| v.as_array_mut()) {
            let before = group_hooks.len();
            group_hooks.retain(|item| {
                !item
                    .get("command")
                    .and_then(|c| c.as_str())
                    .is_some_and(is_managed_hook_command)
            });
            if group_hooks.len() != before {
                changed = true;
            }
            if !group_hooks.is_empty() {
                retained.push(group_val);
            }
        } else {
            retained.push(group_val);
        }
    }
    *pre_tool_arr = retained;
    changed
}

fn find_managed_command(root: &Map<String, Value>, client: AgentCliClient) -> Option<String> {
    match client {
        AgentCliClient::Agy => {
            let hook_obj = root.get(AGY_HOOK_NAME)?.as_object()?;
            if hook_obj.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
                return None;
            }
            let pre_tool = hook_obj.get("PreToolUse")?.as_array()?;
            find_managed_in_pre_tool_array(pre_tool, Some("run_command"))
        }
        AgentCliClient::Claude => {
            let pre_tool = root.get("hooks")?.get("PreToolUse")?.as_array()?;
            find_managed_in_pre_tool_array(pre_tool, Some("Bash"))
        }
        AgentCliClient::Codex => {
            let pre_tool = root.get("hooks")?.get("PreToolUse")?.as_array()?;
            find_managed_in_pre_tool_array(pre_tool, Some("^Bash$"))
        }
    }
}

fn find_managed_in_pre_tool_array(
    pre_tool: &[Value],
    expected_matcher: Option<&str>,
) -> Option<String> {
    for group in pre_tool {
        if let Some(expected) = expected_matcher {
            if group.get("matcher").and_then(|v| v.as_str()) != Some(expected) {
                continue;
            }
        }
        let Some(hooks) = group.get("hooks").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in hooks {
            if let Some(cmd) = item.get("command").and_then(|v| v.as_str()) {
                if is_managed_hook_command(cmd) {
                    return Some(cmd.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
pub(crate) fn evaluate_hook_stdin(
    stdin_json: &str,
    explicit_client: Option<AgentCliClient>,
    exe_path: &str,
    config: &AgentBotConfig,
    bot_key_available: bool,
) -> Value {
    let parsed: Value = match serde_json::from_str(stdin_json) {
        Ok(val) => val,
        Err(_) => {
            return explicit_client
                .map(format_passthrough_response)
                .unwrap_or_else(|| json!({}));
        }
    };

    let client = explicit_client.unwrap_or_else(|| detect_client_from_payload(&parsed));
    let Some(command) = extract_command_from_payload(&parsed, client) else {
        return format_passthrough_response(client);
    };

    evaluate_hook_command(client, &command, exe_path, None, config, bot_key_available)
}

pub(crate) fn evaluate_hook_command(
    client: AgentCliClient,
    command: &str,
    exe_path: &str,
    cwd: Option<&std::path::Path>,
    config: &AgentBotConfig,
    bot_key_available: bool,
) -> Value {
    let interception = classify_shell_command(command);
    if interception == CommandInterception::Ignore {
        return format_passthrough_response(client);
    }

    match config.policy {
        HookExecutionPolicy::BlockAiPush => {
            let reason = "GitBrief ポリシー (block_ai_push) により AI CLI からの直接の git push / PR 作成をブロックしました。GitBrief アプリ上の「Bot Push / Bot PR作成」から実行するか、ポリシーを auto_rewrite に切り替えてください。";
            format_deny_response(client, reason)
        }
        HookExecutionPolicy::AutoRewrite => {
            if config.app_id.is_none() || !bot_key_available {
                return format_passthrough_response(client);
            }
            let b64 = URL_SAFE_NO_PAD.encode(command.as_bytes());
            let working_dir = cwd
                .map(|p| format!(" --cwd {}", shell_quote_arg(&p.to_string_lossy())))
                .unwrap_or_default();
            let rewritten = format!(
                "{} agent-auth run{working_dir} --cmd-b64 {b64}",
                shell_quote_arg(exe_path)
            );
            format_allow_rewrite_response(client, &rewritten)
        }
    }
}

pub(crate) fn format_passthrough_response(client: AgentCliClient) -> Value {
    match client {
        AgentCliClient::Agy => json!({
            "decision": "allow"
        }),
        AgentCliClient::Claude | AgentCliClient::Codex => json!({}),
    }
}

fn format_allow_rewrite_response(client: AgentCliClient, rewritten_cmd: &str) -> Value {
    match client {
        AgentCliClient::Agy => json!({
            "decision": "allow",
            "overwrite": {
                "CommandLine": rewritten_cmd
            }
        }),
        AgentCliClient::Claude | AgentCliClient::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "updatedInput": {
                    "command": rewritten_cmd
                }
            }
        }),
    }
}

fn format_deny_response(client: AgentCliClient, reason: &str) -> Value {
    match client {
        AgentCliClient::Agy => json!({
            "decision": "deny",
            "reason": reason
        }),
        AgentCliClient::Claude | AgentCliClient::Codex => json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason
            }
        }),
    }
}

pub(super) fn detect_client_from_payload(payload: &Value) -> AgentCliClient {
    if payload.get("toolCall").is_some() {
        AgentCliClient::Agy
    } else {
        AgentCliClient::Claude
    }
}

pub(super) fn extract_command_from_payload(
    payload: &Value,
    client: AgentCliClient,
) -> Option<String> {
    let raw = match client {
        AgentCliClient::Agy => payload
            .get("toolCall")
            .and_then(|tc| tc.get("args"))
            .and_then(|args| {
                args.get("CommandLine")
                    .or_else(|| args.get("commandLine"))
                    .or_else(|| args.get("command"))
            })
            .and_then(|v| v.as_str()),
        AgentCliClient::Claude | AgentCliClient::Codex => payload
            .get("tool_input")
            .and_then(|input| input.get("command"))
            .and_then(|v| v.as_str()),
    };
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn classify_shell_command(command: &str) -> CommandInterception {
    let segments = split_shell_segments(command);
    if segments.iter().any(|seg| segment_is_agent_auth_run(seg)) {
        return CommandInterception::Ignore;
    }

    for seg in &segments {
        match classify_segment(seg) {
            CommandInterception::Ignore => {}
            intercept => return intercept,
        }
    }
    CommandInterception::Ignore
}

fn segment_is_agent_auth_run(tokens: &[String]) -> bool {
    let stripped = strip_env_and_wrappers(tokens);
    stripped.len() >= 3 && stripped[1] == "agent-auth" && stripped[2] == "run"
}

fn classify_segment(tokens: &[String]) -> CommandInterception {
    let args = strip_env_and_wrappers(tokens);
    let Some(first) = args.first() else {
        return CommandInterception::Ignore;
    };

    let bin = Path::new(first)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(first.as_str());

    match bin {
        "git" => classify_git_tokens(&args[1..]),
        "gh" => classify_gh_tokens(&args[1..]),
        "sh" | "bash" | "zsh" => classify_subshell_c(&args[1..]),
        _ => CommandInterception::Ignore,
    }
}

fn classify_subshell_c(args: &[String]) -> CommandInterception {
    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "-c" || arg == "-lc" || arg == "-ec" {
            if let Some(script) = args.get(idx + 1) {
                return classify_shell_command(script);
            }
            return CommandInterception::Ignore;
        }
        if !arg.starts_with('-') {
            break;
        }
        idx += 1;
    }
    CommandInterception::Ignore
}

fn strip_env_and_wrappers(tokens: &[String]) -> &[String] {
    let mut idx = 0;
    while idx < tokens.len() {
        let tok = tokens[idx].as_str();
        if is_env_assignment(tok) {
            idx += 1;
            continue;
        }
        if tok == "env" {
            idx += 1;
            while idx < tokens.len() {
                let next = tokens[idx].as_str();
                if next == "-u" || next == "--unset" || next == "-C" || next == "--chdir" {
                    idx += 2;
                } else if next.starts_with('-') || is_env_assignment(next) {
                    idx += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        if tok == "time" || tok == "nohup" {
            idx += 1;
            continue;
        }
        if tok == "command" {
            let next = tokens.get(idx + 1).map(String::as_str);
            if next == Some("-v") || next == Some("-V") {
                return &[];
            }
            idx += 1;
            if tokens.get(idx).map(String::as_str) == Some("--") {
                idx += 1;
            }
            continue;
        }
        break;
    }
    &tokens[idx..]
}

fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn classify_git_tokens(args: &[String]) -> CommandInterception {
    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if matches!(
            arg,
            "-C" | "-c"
                | "--git-dir"
                | "--work-tree"
                | "--namespace"
                | "--super-prefix"
                | "--config-env"
                | "--exec-path"
        ) {
            idx += 2;
            continue;
        }
        if arg.starts_with('-') {
            if arg == "--help" || arg == "-h" {
                return CommandInterception::Ignore;
            }
            idx += 1;
            continue;
        }
        if arg == "push" {
            let has_help = args[idx + 1..].iter().any(|a| a == "--help" || a == "-h");
            if has_help {
                return CommandInterception::Ignore;
            }
            return CommandInterception::Intercept(InterceptKind::GitPush);
        }
        return CommandInterception::Ignore;
    }
    CommandInterception::Ignore
}

fn classify_gh_tokens(args: &[String]) -> CommandInterception {
    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if matches!(arg, "-R" | "--repo" | "--hostname") {
            idx += 2;
            continue;
        }
        if arg.starts_with('-') {
            if arg == "--help" || arg == "-h" {
                return CommandInterception::Ignore;
            }
            idx += 1;
            continue;
        }
        if arg == "pr" {
            return match args.get(idx + 1).map(String::as_str) {
                Some("create") => {
                    let has_help = args[idx + 2..].iter().any(|a| a == "--help" || a == "-h");
                    if has_help {
                        CommandInterception::Ignore
                    } else {
                        CommandInterception::Intercept(InterceptKind::GhPrCreate)
                    }
                }
                _ => CommandInterception::Ignore,
            };
        }
        if arg == "api" {
            return classify_gh_api_tokens(&args[idx + 1..]);
        }
        return CommandInterception::Ignore;
    }
    CommandInterception::Ignore
}

fn classify_gh_api_tokens(args: &[String]) -> CommandInterception {
    let mut explicit_method: Option<String> = None;
    let mut has_implicit_post_field = false;
    let mut endpoint: Option<&str> = None;

    let mut idx = 0;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--help" || arg == "-h" {
            return CommandInterception::Ignore;
        }
        if arg == "-X" || arg == "--method" {
            if let Some(m) = args.get(idx + 1) {
                explicit_method = Some(m.to_ascii_uppercase());
            }
            idx += 2;
            continue;
        }
        if let Some(m) = arg
            .strip_prefix("--method=")
            .or_else(|| arg.strip_prefix("-X"))
        {
            if !m.is_empty() {
                explicit_method = Some(m.to_ascii_uppercase());
            }
            idx += 1;
            continue;
        }
        if matches!(arg, "-f" | "--field" | "-F" | "--raw-field" | "--input") {
            has_implicit_post_field = true;
            idx += 2;
            continue;
        }
        if arg.starts_with("--field=")
            || arg.starts_with("--raw-field=")
            || arg.starts_with("--input=")
            || arg.starts_with("-f")
            || arg.starts_with("-F")
        {
            has_implicit_post_field = true;
            idx += 1;
            continue;
        }
        if matches!(
            arg,
            "-H" | "--header"
                | "-q"
                | "--jq"
                | "-t"
                | "--template"
                | "--cache"
                | "-p"
                | "--preview"
                | "--hostname"
        ) {
            idx += 2;
            continue;
        }
        if arg.starts_with('-') {
            idx += 1;
            continue;
        }
        if endpoint.is_none() {
            endpoint = Some(arg);
        }
        idx += 1;
    }

    let method = explicit_method
        .as_deref()
        .unwrap_or(if has_implicit_post_field {
            "POST"
        } else {
            "GET"
        });
    if method != "POST" {
        return CommandInterception::Ignore;
    }

    let Some(raw_ep) = endpoint else {
        return CommandInterception::Ignore;
    };
    if is_pulls_creation_endpoint(raw_ep) {
        CommandInterception::Intercept(InterceptKind::GhApiCreatePull)
    } else {
        CommandInterception::Ignore
    }
}

fn is_pulls_creation_endpoint(raw: &str) -> bool {
    let without_scheme = raw
        .trim()
        .strip_prefix("https://api.github.com/")
        .or_else(|| raw.trim().strip_prefix("http://api.github.com/"))
        .unwrap_or_else(|| raw.trim());
    let path_only = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_matches('/');
    let parts: Vec<&str> = path_only.split('/').collect();
    parts.len() == 4
        && parts[0] == "repos"
        && !parts[1].is_empty()
        && !parts[2].is_empty()
        && parts[3] == "pulls"
}

pub(crate) fn split_shell_segments(input: &str) -> Vec<Vec<String>> {
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current_tokens: Vec<String> = Vec::new();
    let mut current_word = String::new();
    let mut has_word = false;

    let mut pending_heredocs: Vec<String> = Vec::new();
    let mut expect_heredoc_delim = false;

    let chars: Vec<char> = input.chars().collect();
    let mut idx = 0;
    let mut in_single = false;
    let mut in_double = false;

    let flush_word = |word: &mut String,
                      has_w: &mut bool,
                      tokens: &mut Vec<String>,
                      expect_delim: &mut bool,
                      heredocs: &mut Vec<String>| {
        if *has_w {
            let taken = std::mem::take(word);
            *has_w = false;
            if *expect_delim {
                *expect_delim = false;
                if !taken.is_empty() {
                    heredocs.push(taken);
                }
            } else {
                tokens.push(taken);
            }
        }
    };

    let flush_segment = |tokens: &mut Vec<String>, segs: &mut Vec<Vec<String>>| {
        if !tokens.is_empty() {
            segs.push(std::mem::take(tokens));
        }
    };

    while idx < chars.len() {
        let ch = chars[idx];

        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current_word.push(ch);
            }
            has_word = true;
            idx += 1;
            continue;
        }

        if in_double {
            if ch == '\\' && idx + 1 < chars.len() {
                let next = chars[idx + 1];
                if matches!(next, '"' | '\\' | '$' | '`') {
                    current_word.push(next);
                    idx += 2;
                } else if next == '\n' {
                    idx += 2;
                } else {
                    current_word.push(ch);
                    current_word.push(next);
                    idx += 2;
                }
                has_word = true;
                continue;
            }
            if ch == '"' {
                in_double = false;
            } else {
                current_word.push(ch);
            }
            has_word = true;
            idx += 1;
            continue;
        }

        match ch {
            '\'' => {
                in_single = true;
                has_word = true;
                idx += 1;
            }
            '"' => {
                in_double = true;
                has_word = true;
                idx += 1;
            }
            '\\' if idx + 1 < chars.len() => {
                let next = chars[idx + 1];
                if next != '\n' {
                    current_word.push(next);
                    has_word = true;
                }
                idx += 2;
            }
            '#' if !has_word => {
                while idx < chars.len() && chars[idx] != '\n' {
                    idx += 1;
                }
            }
            '<' if idx + 1 < chars.len() && chars[idx + 1] == '<' => {
                flush_word(
                    &mut current_word,
                    &mut has_word,
                    &mut current_tokens,
                    &mut expect_heredoc_delim,
                    &mut pending_heredocs,
                );
                idx += 2;
                if idx < chars.len() && chars[idx] == '-' {
                    idx += 1;
                }
                if idx < chars.len() && chars[idx] == '<' {
                    // here-string <<<
                    idx += 1;
                } else {
                    expect_heredoc_delim = true;
                }
            }
            '\n' => {
                flush_word(
                    &mut current_word,
                    &mut has_word,
                    &mut current_tokens,
                    &mut expect_heredoc_delim,
                    &mut pending_heredocs,
                );
                flush_segment(&mut current_tokens, &mut segments);
                idx += 1;
                if !pending_heredocs.is_empty() {
                    let delims = std::mem::take(&mut pending_heredocs);
                    for delim in delims {
                        while idx < chars.len() {
                            let line_start = idx;
                            while idx < chars.len() && chars[idx] != '\n' {
                                idx += 1;
                            }
                            let line: String = chars[line_start..idx].iter().collect();
                            if idx < chars.len() && chars[idx] == '\n' {
                                idx += 1;
                            }
                            if line.trim() == delim {
                                break;
                            }
                        }
                    }
                }
            }
            ';' | '|' | '&' | '(' | ')' => {
                flush_word(
                    &mut current_word,
                    &mut has_word,
                    &mut current_tokens,
                    &mut expect_heredoc_delim,
                    &mut pending_heredocs,
                );
                flush_segment(&mut current_tokens, &mut segments);
                if (ch == '|' || ch == '&') && idx + 1 < chars.len() && chars[idx + 1] == ch {
                    idx += 2;
                } else {
                    idx += 1;
                }
            }
            c if c.is_whitespace() => {
                flush_word(
                    &mut current_word,
                    &mut has_word,
                    &mut current_tokens,
                    &mut expect_heredoc_delim,
                    &mut pending_heredocs,
                );
                idx += 1;
            }
            other => {
                current_word.push(other);
                has_word = true;
                idx += 1;
            }
        }
    }

    flush_word(
        &mut current_word,
        &mut has_word,
        &mut current_tokens,
        &mut expect_heredoc_delim,
        &mut pending_heredocs,
    );
    flush_segment(&mut current_tokens, &mut segments);
    segments
}

fn split_simple_words(input: &str) -> Vec<String> {
    split_shell_segments(input).into_iter().flatten().collect()
}
