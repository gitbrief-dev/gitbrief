use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use crate::contracts::{AiProviderKind, AppError, EffortLevel};

use super::ProviderPromptRequest;

#[derive(Debug, Clone)]
pub(crate) struct CliOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub(crate) enum CliRunError {
    NotFound,
    Io(String),
}

pub(crate) struct CliInvocation<'a> {
    pub provider: AiProviderKind,
    pub command_kind: &'static str,
    pub binary: &'a str,
    pub args: &'a [String],
    pub input: Option<&'a str>,
    pub current_dir: Option<&'a Path>,
}

pub(crate) trait CommandRunner: Send + Sync {
    fn run(&self, invocation: &CliInvocation<'_>) -> Result<CliOutput, CliRunError>;
}

#[derive(Debug, Default)]
pub(crate) struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    #[tracing::instrument(
        skip_all,
        fields(
            provider = provider_label(invocation.provider),
            command_kind = invocation.command_kind,
            exit_code = tracing::field::Empty,
            duration_ms = tracing::field::Empty
        )
    )]
    fn run(&self, invocation: &CliInvocation<'_>) -> Result<CliOutput, CliRunError> {
        let resolved = resolve_binary(invocation.binary).ok_or(CliRunError::NotFound)?;

        let started = Instant::now();
        let mut command = Command::new(&resolved);
        command
            .args(invocation.args)
            .stdin(if invocation.input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(dir) = invocation.current_dir {
            command.current_dir(dir);
        }

        let mut child = command.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CliRunError::NotFound
            } else {
                CliRunError::Io(err.to_string())
            }
        })?;

        if let (Some(input), Some(mut stdin)) = (invocation.input, child.stdin.take()) {
            if let Err(err) = stdin.write_all(input.as_bytes()) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CliRunError::Io(err.to_string()));
            }
        }
        let output = child
            .wait_with_output()
            .map_err(|e| CliRunError::Io(e.to_string()))?;

        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let exit_code = output.status.code();
        let span = tracing::Span::current();
        span.record("exit_code", exit_code.unwrap_or(-1));
        span.record("duration_ms", duration_ms);

        Ok(CliOutput {
            exit_code,
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}

pub(crate) fn resolve_binary(binary: &str) -> Option<PathBuf> {
    let candidate = Path::new(binary);
    if candidate.components().count() > 1 {
        return candidate.is_file().then(|| candidate.to_path_buf());
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let full = dir.join(binary);
            if full.is_file() {
                return Some(full);
            }
        }
    }

    // GUI apps launched outside a login shell often lack user-local bin dirs in PATH.
    fallback_bin_dirs()
        .into_iter()
        .map(|dir| dir.join(binary))
        .find(|path| path.is_file())
}

fn fallback_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".npm-global/bin"));
        dirs.push(home.join(".cargo/bin"));
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs
}

pub(crate) fn provider_label(kind: AiProviderKind) -> &'static str {
    match kind {
        AiProviderKind::Agy => "agy",
        AiProviderKind::Claude => "claude",
        AiProviderKind::Codex => "codex",
    }
}

pub(crate) fn effort_label(effort: EffortLevel) -> &'static str {
    match effort {
        EffortLevel::Low => "low",
        EffortLevel::Medium => "medium",
        EffortLevel::High => "high",
        EffortLevel::XHigh => "xhigh",
        EffortLevel::Max => "max",
    }
}

pub(crate) fn all_efforts() -> Vec<EffortLevel> {
    vec![
        EffortLevel::Low,
        EffortLevel::Medium,
        EffortLevel::High,
        EffortLevel::XHigh,
        EffortLevel::Max,
    ]
}

pub(crate) fn compose_prompt(system_prompt: Option<&str>, prompt: &str) -> String {
    match system_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sys) => format!("{sys}\n\n{prompt}"),
        None => prompt.to_string(),
    }
}

pub(crate) fn validate_execute_request(request: &ProviderPromptRequest) -> Result<(), AppError> {
    if request.prompt.trim().is_empty() {
        return Err(AppError::ProviderUnavailable(
            "Prompt must not be empty".to_string(),
        ));
    }
    if request.repo_path.trim().is_empty() {
        return Err(AppError::RepoNotFound(
            "Repository path must not be empty".to_string(),
        ));
    }
    let repo = Path::new(&request.repo_path);
    if !repo.is_dir() {
        return Err(AppError::RepoNotFound(format!(
            "Repository directory does not exist: {}",
            request.repo_path
        )));
    }
    Ok(())
}

pub(crate) fn parse_version_line(stdout: &str) -> Option<String> {
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToOwned::to_owned)
}

pub(crate) fn looks_like_auth_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "not logged in",
        "authentication_failed",
        "auth login",
        "unauthenticated",
        "unauthorized",
        "login required",
        "sign in",
        "failed to authenticate",
        "token expired",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(crate) fn sanitize_error_snippet(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("unknown CLI error");
    const MAX_LEN: usize = 240;
    if first_line.chars().count() <= MAX_LEN {
        first_line.to_string()
    } else {
        let truncated: String = first_line.chars().take(MAX_LEN).collect();
        format!("{truncated}...")
    }
}
