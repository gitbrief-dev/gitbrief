use std::collections::HashSet;

use serde::Deserialize;
use serde_json::Value;

use crate::contracts::{AppError, EffortLevel, ModelOption};

use super::cli_runner::{all_efforts, looks_like_auth_error, sanitize_error_snippet};
use super::ProviderPromptResponse;

#[derive(Debug, Deserialize)]
struct ClaudeAuthStatusPayload {
    #[serde(rename = "loggedIn")]
    logged_in: Option<bool>,
}

pub(crate) fn parse_efforts(value: Option<&Value>) -> Vec<EffortLevel> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| serde_json::from_value(item.get("effort").unwrap_or(item).clone()).ok())
        .collect()
}

pub(crate) fn agy_model_effort(id: &str) -> Option<EffortLevel> {
    let (_, suffix) = id.rsplit_once('-')?;
    serde_json::from_value(Value::String(suffix.into())).ok()
}

/// Parse `agy models` output (`<id>\t<Display Name>`) into `ModelOption` entries.
#[tracing::instrument(skip_all, fields(provider = "agy", models_count = tracing::field::Empty))]
pub(crate) fn parse_agy_models(stdout: &str) -> Vec<ModelOption> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    let efforts = all_efforts();

    for raw_line in stdout.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        let Some((raw_id, raw_label)) = line.split_once('\t') else {
            continue;
        };
        let id = raw_id.trim();
        let label = raw_label.trim();
        if id.is_empty() || label.is_empty() {
            continue;
        }
        if seen.insert(id.to_string()) {
            models.push(ModelOption {
                id: id.to_string(),
                label: label.to_string(),
                supported_efforts: agy_model_effort(id)
                    .map(|level| vec![level])
                    .unwrap_or_else(|| efforts.clone()),
            });
        }
    }

    tracing::Span::current().record("models_count", models.len());
    models
}

/// Parse `agy --output-format stream-json` NDJSON output.
#[tracing::instrument(
    skip_all,
    fields(
        provider = "agy",
        exit_code = exit_code.unwrap_or(-1),
        has_session_id = tracing::field::Empty
    )
)]
pub(crate) fn parse_agy_stream_json(
    stdout: &str,
    exit_code: Option<i32>,
    stderr: &str,
) -> Result<ProviderPromptResponse, AppError> {
    let mut session_id: Option<String> = None;
    let mut result_text: Option<String> = None;
    let mut delta_text = String::new();
    let mut error_message: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };

        update_session_id(&mut session_id, value.get("conversation_id"));
        update_session_id(&mut session_id, value.get("session_id"));

        let event = value.get("event").and_then(Value::as_str);

        if let Some(step) = value.get("step_update") {
            update_session_id(&mut session_id, step.get("conversation_id"));
            if step.get("step_type").and_then(Value::as_str) == Some("agent_response") {
                if let Some(delta) = step.get("text_delta").and_then(Value::as_str) {
                    delta_text.push_str(delta);
                }
            }
        }

        if let Some(res) = value.get("result") {
            update_session_id(&mut session_id, res.get("conversation_id"));
            let status = res
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if status.eq_ignore_ascii_case("error") || status.eq_ignore_ascii_case("failed") {
                error_message = extract_error_field(res);
            } else if let Some(resp) = extract_text_or_json(res, &["response", "text"]) {
                result_text = Some(resp);
            }
        }

        if event == Some("error") || (event.is_none() && value.get("error").is_some()) {
            if let Some(err) = extract_error_field(&value) {
                error_message = Some(err);
            }
        }
    }

    tracing::Span::current().record("has_session_id", session_id.is_some());

    if let Some(err) = error_message {
        if looks_like_auth_error(&err) || looks_like_auth_error(stderr) {
            return Err(AppError::ProviderUnavailable(
                "Antigravity CLI (agy) is not authenticated. Run 'agy' in your terminal to sign in."
                    .to_string(),
            ));
        }
        return Err(AppError::ProviderUnavailable(format!(
            "agy execution failed: {}",
            sanitize_error_snippet(&err)
        )));
    }

    let text = result_text
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let trimmed = delta_text.trim().to_string();
            (!trimmed.is_empty()).then_some(trimmed)
        });

    match text {
        Some(text) if exit_code.unwrap_or(0) == 0 || result_text_present(&text) => {
            if exit_code.is_some_and(|code| code != 0) && looks_like_auth_error(&text) {
                return Err(AppError::ProviderUnavailable(
                    "Antigravity CLI (agy) is not authenticated. Run 'agy' in your terminal to sign in."
                        .to_string(),
                ));
            }
            Ok(ProviderPromptResponse { text, session_id })
        }
        _ => {
            if looks_like_auth_error(stderr) || looks_like_auth_error(stdout) {
                return Err(AppError::ProviderUnavailable(
                    "Antigravity CLI (agy) is not authenticated. Run 'agy' in your terminal to sign in."
                        .to_string(),
                ));
            }
            let detail = if !stderr.trim().is_empty() {
                sanitize_error_snippet(stderr)
            } else {
                sanitize_error_snippet(stdout)
            };
            Err(AppError::ProviderUnavailable(format!(
                "agy returned no response (exit_code={:?}): {detail}",
                exit_code
            )))
        }
    }
}

/// Parse `claude auth status` JSON output without retaining PII fields such as `email` or `orgName`.
#[tracing::instrument(skip_all, fields(provider = "claude", logged_in = tracing::field::Empty))]
pub(crate) fn parse_claude_auth_status(stdout: &str) -> bool {
    let logged_in = serde_json::from_str::<ClaudeAuthStatusPayload>(stdout.trim())
        .ok()
        .and_then(|payload| payload.logged_in)
        .unwrap_or(false);
    tracing::Span::current().record("logged_in", logged_in);
    logged_in
}

/// Parse `claude -p --output-format stream-json --verbose` NDJSON output.
#[tracing::instrument(
    skip_all,
    fields(
        provider = "claude",
        exit_code = exit_code.unwrap_or(-1),
        has_session_id = tracing::field::Empty
    )
)]
pub(crate) fn parse_claude_stream_json(
    stdout: &str,
    exit_code: Option<i32>,
    stderr: &str,
) -> Result<ProviderPromptResponse, AppError> {
    let mut session_id: Option<String> = None;
    let mut assistant_chunks: Vec<String> = Vec::new();
    let mut result_text: Option<String> = None;
    let mut error_message: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };

        update_session_id(&mut session_id, value.get("session_id"));

        match value.get("type").and_then(Value::as_str) {
            Some("assistant") => {
                let is_api_err = value
                    .get("is_api_error_message")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let err_code = value.get("error").and_then(Value::as_str);
                let content_text = extract_claude_assistant_text(&value);
                if is_api_err || err_code.is_some() {
                    let msg = content_text
                        .or_else(|| err_code.map(ToOwned::to_owned))
                        .unwrap_or_else(|| "Claude assistant error".to_string());
                    error_message = Some(msg);
                } else if let Some(text) = content_text {
                    assistant_chunks.push(text);
                }
            }
            Some("result") => {
                let is_error = value
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let payload = extract_claude_result_text(&value);
                if is_error {
                    error_message = payload.or_else(|| extract_error_field(&value));
                } else if let Some(text) = payload {
                    result_text = Some(text);
                }
            }
            Some("error") => {
                if let Some(err) = extract_error_field(&value) {
                    error_message = Some(err);
                }
            }
            _ => {}
        }
    }

    tracing::Span::current().record("has_session_id", session_id.is_some());

    if let Some(err) = error_message {
        if looks_like_auth_error(&err) || looks_like_auth_error(stderr) {
            return Err(AppError::ProviderUnavailable(
                "Claude Code CLI authentication required. Run 'claude auth login' in your terminal."
                    .to_string(),
            ));
        }
        return Err(AppError::ProviderUnavailable(format!(
            "claude execution failed: {}",
            sanitize_error_snippet(&err)
        )));
    }

    let text = result_text
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let joined = assistant_chunks.join("\n").trim().to_string();
            (!joined.is_empty()).then_some(joined)
        });

    match text {
        Some(text) if exit_code.unwrap_or(0) == 0 => {
            Ok(ProviderPromptResponse { text, session_id })
        }
        Some(text) => Err(AppError::ProviderUnavailable(format!(
            "claude exited with {:?}: {}",
            exit_code,
            sanitize_error_snippet(&text)
        ))),
        None => {
            if looks_like_auth_error(stderr) || looks_like_auth_error(stdout) {
                return Err(AppError::ProviderUnavailable(
                    "Claude Code CLI authentication required. Run 'claude auth login' in your terminal."
                        .to_string(),
                ));
            }
            let detail = if !stderr.trim().is_empty() {
                sanitize_error_snippet(stderr)
            } else {
                sanitize_error_snippet(stdout)
            };
            Err(AppError::ProviderUnavailable(format!(
                "claude returned no response (exit_code={:?}): {detail}",
                exit_code
            )))
        }
    }
}

/// Parse `codex login status` result (`exit 0` and `"Logged in"`).
#[tracing::instrument(skip_all, fields(provider = "codex", logged_in = tracing::field::Empty))]
pub(crate) fn parse_codex_login_status(exit_code: Option<i32>, stdout: &str, stderr: &str) -> bool {
    let logged_in =
        exit_code == Some(0) && (stdout.contains("Logged in") || stderr.contains("Logged in"));
    tracing::Span::current().record("logged_in", logged_in);
    logged_in
}

/// Parse `codex exec --json` / `codex exec resume --json` JSONL output.
#[tracing::instrument(
    skip_all,
    fields(
        provider = "codex",
        exit_code = exit_code.unwrap_or(-1),
        has_session_id = tracing::field::Empty
    )
)]
pub(crate) fn parse_codex_jsonl(
    stdout: &str,
    exit_code: Option<i32>,
    stderr: &str,
) -> Result<ProviderPromptResponse, AppError> {
    let mut session_id: Option<String> = None;
    let mut agent_messages: Vec<String> = Vec::new();
    let mut turn_failed_error: Option<String> = None;
    let mut top_level_error: Option<String> = None;
    let mut item_error: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };

        match value.get("type").and_then(Value::as_str) {
            Some("thread.started") => {
                update_session_id(&mut session_id, value.get("thread_id"));
            }
            Some("item.completed") => {
                if let Some(item) = value.get("item") {
                    match item.get("type").and_then(Value::as_str) {
                        Some("agent_message") => {
                            if let Some(text) = item.get("text").and_then(Value::as_str) {
                                let trimmed = text.trim();
                                if !trimmed.is_empty() {
                                    agent_messages.push(trimmed.to_string());
                                }
                            }
                        }
                        Some("error") => {
                            if let Some(msg) = item.get("message").and_then(Value::as_str) {
                                // Codex may emit a non-fatal model metadata fallback warning as an error item.
                                item_error = Some(msg.to_string());
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("turn.failed") => {
                turn_failed_error = value
                    .get("error")
                    .and_then(|err| err.get("message"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .or_else(|| extract_error_field(&value));
            }
            Some("error") => {
                if let Some(msg) = value.get("message").and_then(Value::as_str) {
                    top_level_error = Some(msg.to_string());
                }
            }
            _ => {}
        }
    }

    tracing::Span::current().record("has_session_id", session_id.is_some());

    if let Some(err) = turn_failed_error {
        if looks_like_auth_error(&err) || looks_like_auth_error(stderr) {
            return Err(AppError::ProviderUnavailable(
                "Codex CLI authentication required. Run 'codex login' in your terminal."
                    .to_string(),
            ));
        }
        return Err(AppError::ProviderUnavailable(format!(
            "codex execution failed: {}",
            sanitize_error_snippet(&err)
        )));
    }

    if !agent_messages.is_empty() && exit_code.unwrap_or(0) == 0 {
        return Ok(ProviderPromptResponse {
            text: agent_messages.join("\n\n"),
            session_id,
        });
    }

    let detail = top_level_error
        .or(item_error)
        .unwrap_or_else(|| sanitize_error_snippet(stderr));
    if looks_like_auth_error(&detail) || looks_like_auth_error(stderr) {
        return Err(AppError::ProviderUnavailable(
            "Codex CLI authentication required. Run 'codex login' in your terminal.".to_string(),
        ));
    }

    Err(AppError::ProviderUnavailable(format!(
        "codex returned no response (exit_code={:?}): {}",
        exit_code,
        sanitize_error_snippet(&detail)
    )))
}

fn update_session_id(target: &mut Option<String>, candidate: Option<&Value>) {
    if target.is_some() {
        return;
    }
    if let Some(id) = candidate.and_then(Value::as_str).map(str::trim) {
        if !id.is_empty() {
            *target = Some(id.to_string());
        }
    }
}

fn extract_text_or_json(obj: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = obj.get(*key) {
            if let Some(s) = val.as_str() {
                if !s.trim().is_empty() {
                    return Some(s.to_string());
                }
            } else if !val.is_null() {
                if let Ok(serialized) = serde_json::to_string(val) {
                    return Some(serialized);
                }
            }
        }
    }
    None
}

fn extract_error_field(obj: &Value) -> Option<String> {
    if let Some(err) = obj.get("error") {
        if let Some(s) = err.as_str() {
            return Some(s.to_string());
        }
        if let Some(msg) = err.get("message").and_then(Value::as_str) {
            return Some(msg.to_string());
        }
    }
    for key in ["message", "response", "result"] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            if !s.trim().is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn extract_claude_assistant_text(value: &Value) -> Option<String> {
    let contents = value.get("message")?.get("content")?.as_array()?;
    let parts: Vec<&str> = contents
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .filter(|text| !text.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(""))
    }
}

fn extract_claude_result_text(value: &Value) -> Option<String> {
    if let Some(structured) = value.get("structured_output") {
        if !structured.is_null() {
            if let Ok(serialized) = serde_json::to_string(structured) {
                if !serialized.trim().is_empty() {
                    return Some(serialized);
                }
            }
        }
    }
    value
        .get("result")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn result_text_present(text: &str) -> bool {
    !text.trim().is_empty()
}
