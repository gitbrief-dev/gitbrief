#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("agent-auth") {
        let code = gitbrief_lib::features::agent_auth::run_headless_cli(&args[2..]);
        std::process::exit(code);
    }
    if args.len() >= 2 && std::env::var_os("GITBRIEF_ASKPASS_TOKEN").is_some() {
        let code = gitbrief_lib::features::agent_auth::run_headless_askpass(&args[1..]);
        std::process::exit(code);
    }
    gitbrief_lib::run()
}
