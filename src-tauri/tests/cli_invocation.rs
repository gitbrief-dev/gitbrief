//! Runs the real `gitbrief` binary the way a person or an AI agent asks it how it is used,
//! and checks that it answers on the terminal instead of opening the desktop window.

use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const ANSWER_DEADLINE: Duration = Duration::from_secs(20);

const BOT_TOKEN_ENV: &str = "GITBRIEF_ASKPASS_TOKEN";
const DUMMY_BOT_TOKEN: &str = "dummy-bot-token-for-tests";

fn run_gitbrief(args: &[&str]) -> Output {
    run_gitbrief_with_bot_token(args, None)
}

/// Starts `gitbrief` with no display it could draw on, so an invocation that still
/// tried to open the window fails at once instead of showing it on the desktop.
/// Pointing Wayland at a socket that does not exist matters: with the variable merely
/// unset, GTK falls back to the default `wayland-0` socket of a running session.
fn run_gitbrief_with_bot_token(args: &[&str], bot_token: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_gitbrief"));
    command
        .args(args)
        .env_remove("DISPLAY")
        .env("WAYLAND_DISPLAY", "gitbrief-test-no-display")
        .env_remove(BOT_TOKEN_ENV);
    if let Some(token) = bot_token {
        command.env(BOT_TOKEN_ENV, token);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("gitbrief binary starts");

    let started = Instant::now();
    while child.try_wait().expect("gitbrief can be polled").is_none() {
        if started.elapsed() > ANSWER_DEADLINE {
            let _ = child.kill();
            let _ = child.wait();
            panic!("gitbrief {args:?} kept running instead of answering and exiting");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    child
        .wait_with_output()
        .expect("gitbrief output is readable")
}

fn stdout_of(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr_of(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn asking_for_help_prints_the_usage_and_exits_successfully() {
    for flag in ["--help", "-h", "help"] {
        let output = run_gitbrief(&[flag]);
        assert_eq!(output.status.code(), Some(0), "exit status of `{flag}`");
        let usage = stdout_of(&output);
        assert!(usage.contains("使い方:"), "usage of `{flag}`: {usage}");
        assert!(usage.contains("gitbrief agent-auth <操作>"));
        assert_eq!(stderr_of(&output), "");
    }
}

#[test]
fn asking_for_the_version_prints_it_and_exits_successfully() {
    for flag in ["--version", "-V", "version"] {
        let output = run_gitbrief(&[flag]);
        assert_eq!(output.status.code(), Some(0), "exit status of `{flag}`");
        assert_eq!(
            stdout_of(&output),
            format!("gitbrief {}\n", env!("CARGO_PKG_VERSION"))
        );
    }
}

#[test]
fn an_unknown_argument_is_rejected_with_a_pointer_to_help() {
    let output = run_gitbrief(&["status"]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(stdout_of(&output), "");
    assert_eq!(
        stderr_of(&output),
        "不明な引数です: status\n使い方は gitbrief --help で確認できます。\n"
    );
}

#[test]
fn bot_integration_help_still_answers_on_the_terminal() {
    let output = run_gitbrief(&["agent-auth", "--help"]);
    assert_eq!(output.status.code(), Some(0));
    assert!(stdout_of(&output).starts_with("Usage: gitbrief agent-auth"));
}

#[test]
fn git_credential_prompts_are_still_answered_while_a_bot_token_is_handed_over() {
    let username = run_gitbrief_with_bot_token(
        &["Username for 'https://github.com': "],
        Some(DUMMY_BOT_TOKEN),
    );
    assert_eq!(username.status.code(), Some(0));
    assert_eq!(stdout_of(&username), "x-access-token\n");

    let password = run_gitbrief_with_bot_token(
        &["Password for 'https://x-access-token@github.com': "],
        Some(DUMMY_BOT_TOKEN),
    );
    assert_eq!(password.status.code(), Some(0));
    assert_eq!(stdout_of(&password), format!("{DUMMY_BOT_TOKEN}\n"));
}

#[test]
fn asking_for_help_while_a_bot_token_is_handed_over_never_prints_the_token() {
    let output = run_gitbrief_with_bot_token(&["--help"], Some(DUMMY_BOT_TOKEN));
    assert_eq!(output.status.code(), Some(0));
    let usage = stdout_of(&output);
    assert!(usage.contains("使い方:"), "usage: {usage}");
    assert!(!usage.contains(DUMMY_BOT_TOKEN));
}
