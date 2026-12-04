//! Keeps the installed app to one window: starting it again brings the running
//! window forward instead of opening another copy.
//!
//! Development builds, and builds started with `GITBRIEF_ALLOW_MULTIPLE_INSTANCES`,
//! stay independent so a build under test can run next to the installed app.

use std::ffi::OsStr;

use tauri::{AppHandle, Manager, Runtime};

const ALLOW_MULTIPLE_INSTANCES_ENV: &str = "GITBRIEF_ALLOW_MULTIPLE_INSTANCES";

pub(crate) fn is_enforced() -> bool {
    is_enforced_for(
        cfg!(debug_assertions),
        std::env::var_os(ALLOW_MULTIPLE_INSTANCES_ENV).as_deref(),
    )
}

fn is_enforced_for(development_build: bool, allow_multiple_instances: Option<&OsStr>) -> bool {
    let multiple_instances_requested =
        allow_multiple_instances.is_some_and(|value| !value.is_empty() && value != "0");
    !development_build && !multiple_instances_requested
}

/// Runs in the already running app when someone starts it a second time.
pub(crate) fn reveal_running_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.webview_windows().into_values().next() else {
        // Expected when the second launch arrives while this one is still starting up.
        tracing::info!("second launch handed over before a window exists; nothing to reveal");
        return;
    };
    tracing::info!("second launch handed over; revealing the running window");
    // A compositor may refuse to raise a window that the user did not just interact
    // with, so every step is attempted and the second launch never opens another window.
    if let Err(error) = window.unminimize() {
        tracing::warn!(%error, "could not restore the running window from minimized");
    }
    if let Err(error) = window.show() {
        tracing::warn!(%error, "could not show the running window");
    }
    if let Err(error) = window.set_focus() {
        tracing::warn!(%error, "could not bring the running window forward");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_builds_keep_a_single_window_by_default() {
        assert!(is_enforced_for(false, None));
    }

    #[test]
    fn development_builds_run_next_to_the_installed_app() {
        assert!(!is_enforced_for(true, None));
    }

    #[test]
    fn a_build_under_test_can_ask_to_run_next_to_the_installed_app() {
        assert!(!is_enforced_for(false, Some(OsStr::new("1"))));
        assert!(!is_enforced_for(false, Some(OsStr::new("true"))));
    }

    #[test]
    fn an_empty_or_zero_request_does_not_allow_multiple_instances() {
        assert!(is_enforced_for(false, Some(OsStr::new(""))));
        assert!(is_enforced_for(false, Some(OsStr::new("0"))));
    }
}
