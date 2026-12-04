#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use gitbrief_lib::features::agent_auth;
use gitbrief_lib::invocation::{self, Invocation};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let exit_code = match invocation::classify_process_invocation(&args) {
        Invocation::Gui => return gitbrief_lib::run(),
        Invocation::AgentAuth(rest) => agent_auth::run_headless_cli(rest),
        Invocation::Askpass(prompt) => agent_auth::run_headless_askpass(prompt),
        Invocation::Help => invocation::print_help(&mut std::io::stdout()),
        Invocation::Version => invocation::print_version(&mut std::io::stdout()),
        Invocation::UnknownArgument(argument) => {
            invocation::report_unknown_argument(argument, &mut std::io::stderr())
        }
    };
    std::process::exit(exit_code);
}
