use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::contracts::AppError;
use crate::git_env::git_command;

pub(crate) const DEFAULT_GIT_LOCAL_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const DEFAULT_GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(180);

pub(crate) struct GitCmdOutput {
    pub stdout: String,
    pub stderr: String,
}

#[tracing::instrument(
    skip_all,
    fields(
        action = action,
        timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
        success = tracing::field::Empty
    )
)]
pub(crate) fn run_git(
    cwd: Option<&Path>,
    args: &[&str],
    timeout: Duration,
    action: &str,
) -> Result<GitCmdOutput, AppError> {
    let mut cmd = git_command();
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.args(args);
    run_command(cmd, timeout, action)
}

pub(super) fn run_background_fetch(
    cwd: &Path,
    excluded: &[&str],
    timeout: Duration,
) -> Result<GitCmdOutput, AppError> {
    let mut cmd = git_command();
    for name in excluded {
        cmd.args([
            "-c",
            &format!("remote.{name}.skipDefaultUpdate=true"),
            "-c",
            &format!("remote.{name}.skipFetchAll=true"),
        ]);
    }
    cmd.current_dir(cwd)
        .args([
            "-c",
            "credential.interactive=false",
            "fetch",
            "--all",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
        ])
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GCM_INTERACTIVE", "never");
    run_command(cmd, timeout, "auto-fetch")
}

fn run_command(
    mut cmd: Command,
    timeout: Duration,
    action: &str,
) -> Result<GitCmdOutput, AppError> {
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|err| {
        tracing::Span::current().record("success", false);
        AppError::GitError(format!("failed to invoke git {action}: {err}"))
    })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = std::thread::spawn(move || read_pipe(stdout_pipe));
    let stderr_handle = std::thread::spawn(move || read_pipe(stderr_pipe));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    tracing::Span::current().record("success", false);
                    return Err(AppError::GitError(format!(
                        "git {action} timed out after {}s",
                        timeout.as_secs()
                    )));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                tracing::Span::current().record("success", false);
                return Err(AppError::GitError(format!(
                    "failed waiting for git {action}: {err}"
                )));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();

    if !status.success() {
        tracing::Span::current().record("success", false);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git {action} exited with status {}", status)
        };
        return Err(AppError::GitError(redact_url_credentials(&detail)));
    }

    tracing::Span::current().record("success", true);
    Ok(GitCmdOutput { stdout, stderr })
}

fn read_pipe<R: Read>(pipe: Option<R>) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut buf = Vec::new();
    let _ = reader.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

pub(crate) fn redact_url_credentials(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(scheme_idx) = rest.find("://") {
        let prefix_end = scheme_idx + 3;
        result.push_str(&rest[..prefix_end]);
        rest = &rest[prefix_end..];

        let authority_end = rest
            .find(['/', ' ', '\t', '\r', '\n'])
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if let Some(at_idx) = authority.rfind('@') {
            result.push_str("***@");
            result.push_str(&authority[at_idx + 1..]);
        } else {
            result.push_str(authority);
        }
        rest = &rest[authority_end..];
    }

    result.push_str(rest);
    result
}
