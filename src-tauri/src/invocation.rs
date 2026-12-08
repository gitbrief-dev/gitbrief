//! Decides what a `gitbrief` process was started for, before any GUI initialization.
//!
//! Only an invocation without arguments opens the window. Every other invocation
//! answers on the terminal and exits, so that asking the binary how it is used
//! never starts a second copy of the desktop app.

use std::io::Write;

use crate::features::agent_auth::ASKPASS_TOKEN_ENV;

const EXIT_OK: i32 = 0;
const EXIT_USAGE_ERROR: i32 = 2;
const LAUNCHER_PROCESS_SERIAL_PREFIX: &str = "-psn_";

#[derive(Debug, PartialEq, Eq)]
pub enum Invocation<'a> {
    Gui,
    AgentAuth(&'a [String]),
    Askpass(&'a [String]),
    Help,
    Version,
    UnknownArgument(&'a str),
}

/// Classifies the arguments that follow the program name of the current process.
pub fn classify_process_invocation(args: &[String]) -> Invocation<'_> {
    classify(args, std::env::var_os(ASKPASS_TOKEN_ENV).is_some())
}

fn classify(args: &[String], askpass_token_present: bool) -> Invocation<'_> {
    let Some(first) = args.first().map(String::as_str) else {
        return Invocation::Gui;
    };
    if first == "agent-auth" {
        return Invocation::AgentAuth(&args[1..]);
    }
    // macOS can append a process serial number (`-psn_0_12345`) when Finder opens an app
    // bundle. The person asked for the window and typed no argument.
    if first.starts_with(LAUNCHER_PROCESS_SERIAL_PREFIX) {
        return Invocation::Gui;
    }
    match first {
        "-h" | "--help" | "help" => Invocation::Help,
        "-V" | "--version" | "version" => Invocation::Version,
        // Git starts its askpass program with the prompt text as the only argument, so
        // while a bot token is handed over any other argument is a credential prompt.
        _ if askpass_token_present => Invocation::Askpass(args),
        other => Invocation::UnknownArgument(other),
    }
}

pub fn print_help(stdout: &mut dyn Write) -> i32 {
    let _ = writeln!(
        stdout,
        "GitBrief {version}  Git クライアント\n\
         \n\
         使い方:\n\
         \x20 gitbrief                    アプリの画面を開く\n\
         \x20 gitbrief agent-auth <操作>  Bot 連携の操作（画面は開かない）\n\
         \x20 gitbrief --help             この説明を表示して終了\n\
         \x20 gitbrief --version          バージョンを表示して終了\n\
         \n\
         すでに起動しているときは画面を増やさず、開いている画面を使います。\n\
         Bot 連携の操作の一覧は gitbrief agent-auth --help で確認できます。",
        version = env!("CARGO_PKG_VERSION")
    );
    EXIT_OK
}

pub fn print_version(stdout: &mut dyn Write) -> i32 {
    let _ = writeln!(stdout, "gitbrief {}", env!("CARGO_PKG_VERSION"));
    EXIT_OK
}

pub fn report_unknown_argument(argument: &str, stderr: &mut dyn Write) -> i32 {
    let _ = writeln!(
        stderr,
        "不明な引数です: {argument}\n使い方は gitbrief --help で確認できます。"
    );
    EXIT_USAGE_ERROR
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn no_arguments_open_the_gui() {
        assert_eq!(classify(&[], false), Invocation::Gui);
        assert_eq!(classify(&[], true), Invocation::Gui);
    }

    #[test]
    fn a_process_serial_number_added_by_the_macos_launcher_opens_the_gui() {
        assert_eq!(classify(&args(&["-psn_0_12345"]), false), Invocation::Gui);
    }

    #[test]
    fn help_and_version_requests_never_open_the_gui() {
        for flag in ["-h", "--help", "help"] {
            assert_eq!(classify(&args(&[flag]), false), Invocation::Help);
        }
        for flag in ["-V", "--version", "version"] {
            assert_eq!(classify(&args(&[flag]), false), Invocation::Version);
        }
    }

    #[test]
    fn unknown_arguments_are_rejected_instead_of_opening_the_gui() {
        let unknown = args(&["status", "--json"]);
        assert_eq!(
            classify(&unknown, false),
            Invocation::UnknownArgument("status")
        );
    }

    #[test]
    fn agent_auth_keeps_its_own_arguments_even_while_a_bot_token_is_present() {
        let invocation = args(&["agent-auth", "hook", "--client", "agy"]);
        let expected = args(&["hook", "--client", "agy"]);
        assert_eq!(
            classify(&invocation, false),
            Invocation::AgentAuth(&expected)
        );
        assert_eq!(
            classify(&invocation, true),
            Invocation::AgentAuth(&expected)
        );
    }

    #[test]
    fn credential_prompts_are_answered_only_while_a_bot_token_is_present() {
        let prompt = args(&["Password for 'https://x-access-token@github.com': "]);
        assert_eq!(classify(&prompt, true), Invocation::Askpass(&prompt));
        assert_eq!(
            classify(&prompt, false),
            Invocation::UnknownArgument(prompt[0].as_str())
        );
    }

    #[test]
    fn help_and_version_requests_never_reveal_the_bot_token() {
        assert_eq!(classify(&args(&["--help"]), true), Invocation::Help);
        assert_eq!(classify(&args(&["--version"]), true), Invocation::Version);
    }

    #[test]
    fn help_lists_every_way_to_start_the_binary() {
        let mut out = Vec::new();
        assert_eq!(print_help(&mut out), 0);
        let text = String::from_utf8(out).expect("help is UTF-8");
        assert!(text.starts_with(&format!("GitBrief {}", env!("CARGO_PKG_VERSION"))));
        for line in [
            "  gitbrief                    アプリの画面を開く",
            "  gitbrief agent-auth <操作>  Bot 連携の操作（画面は開かない）",
            "  gitbrief --help             この説明を表示して終了",
            "  gitbrief --version          バージョンを表示して終了",
        ] {
            assert!(text.contains(line), "missing help line: {line}");
        }
    }

    #[test]
    fn version_prints_the_package_version() {
        let mut out = Vec::new();
        assert_eq!(print_version(&mut out), 0);
        assert_eq!(
            String::from_utf8(out).expect("version is UTF-8"),
            format!("gitbrief {}\n", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn unknown_argument_points_to_help_and_fails() {
        let mut err = Vec::new();
        assert_eq!(report_unknown_argument("status", &mut err), 2);
        assert_eq!(
            String::from_utf8(err).expect("error is UTF-8"),
            "不明な引数です: status\n使い方は gitbrief --help で確認できます。\n"
        );
    }
}
