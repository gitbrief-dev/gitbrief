mod cli_path;
pub mod contracts;
pub mod features;
pub(crate) mod git_env;
pub mod invocation;
pub mod memory;
pub mod observability;
mod single_instance;

use tauri::{Manager, WebviewWindowBuilder};
use tauri_specta::{collect_commands, Builder};

use crate::contracts::{AppError, ManifestSetupReadyPayload, VoiceWaveformPayload};
use crate::features::{
    agent_auth::{
        cancel_github_app_manifest_setup, connect_shared_bot, create_pull_request_as_bot,
        disconnect_agent_bot, get_account_bot_status, get_agent_bot_status,
        install_agent_cli_hooks, list_bot_accounts, list_organization_bot_candidates,
        open_agent_installation, push_branch_as_bot, refresh_agent_bot_status,
        register_github_app_manual, set_agent_hook_policy, start_github_app_manifest_setup,
        test_agent_bot_token, uninstall_agent_cli_hooks,
    },
    ai_providers::list_ai_providers,
    briefing::{
        ask_review_question, close_pull_request, generate_briefing, generate_commit_walkthrough,
        generate_file_walkthrough, generate_pr_overview, list_pr_issues, load_issue_discussions,
        load_issue_reading_overview, load_linked_review_issue, load_linked_review_pr,
        load_pr_reading_documents, merge_pull_request, open_review_url, post_pr_inline_comment,
        refine_voice_draft, resolve_commit_diff_target, resolve_pr_diff_target, send_fix_to_agent,
        submit_pr_review, summarize_review_documents,
    },
    diff_engine::get_module_diff,
    repo_graph::{
        auto_fetch_repository, checkout_ref, cleanup_worktrees, clone_repository, create_branch,
        create_commit, create_tag, delete_branch, delete_local_branches, discard_file_changes,
        drop_stashes, get_commit_detail, get_graph_snapshot, get_range_detail,
        get_working_tree_status, git_fetch, git_pull, git_push, list_worktrees, open_repository,
        prune_remote_refs, remove_worktree, scan_repo_cleanup, stage_all, stage_file, stash_apply,
        stash_drop, stash_save, unstage_all, unstage_file,
    },
    voice::{
        cancel_voice_recording, get_voice_model_status, prepare_voice_model, start_voice_recording,
        stop_and_transcribe_voice, transcribe_audio, transcribe_audio_base64,
    },
};
use crate::memory::release_idle_memory;

pub(crate) async fn run_blocking<T, F>(task: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    let span = tracing::Span::current();
    tauri::async_runtime::spawn_blocking(move || {
        let _entered = span.enter();
        task()
    })
    .await
    .map_err(|err| AppError::IoError(format!("Background task join failed: {err}")))?
}

pub fn build_specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .typ::<VoiceWaveformPayload>()
        .typ::<ManifestSetupReadyPayload>()
        .commands(collect_commands![
            open_repository,
            clone_repository,
            get_graph_snapshot,
            get_commit_detail,
            get_range_detail,
            get_working_tree_status,
            stage_file,
            unstage_file,
            stage_all,
            unstage_all,
            discard_file_changes,
            create_commit,
            checkout_ref,
            create_branch,
            delete_branch,
            create_tag,
            auto_fetch_repository,
            git_fetch,
            git_pull,
            git_push,
            stash_save,
            stash_apply,
            stash_drop,
            list_worktrees,
            remove_worktree,
            cleanup_worktrees,
            scan_repo_cleanup,
            delete_local_branches,
            prune_remote_refs,
            drop_stashes,
            get_module_diff,
            list_ai_providers,
            list_pr_issues,
            load_pr_reading_documents,
            load_linked_review_issue,
            load_issue_reading_overview,
            load_linked_review_pr,
            load_issue_discussions,
            summarize_review_documents,
            open_review_url,
            resolve_pr_diff_target,
            resolve_commit_diff_target,
            generate_briefing,
            generate_pr_overview,
            generate_commit_walkthrough,
            generate_file_walkthrough,
            ask_review_question,
            send_fix_to_agent,
            submit_pr_review,
            merge_pull_request,
            close_pull_request,
            post_pr_inline_comment,
            refine_voice_draft,
            get_voice_model_status,
            prepare_voice_model,
            transcribe_audio,
            transcribe_audio_base64,
            start_voice_recording,
            stop_and_transcribe_voice,
            cancel_voice_recording,
            get_agent_bot_status,
            get_account_bot_status,
            list_bot_accounts,
            list_organization_bot_candidates,
            connect_shared_bot,
            open_agent_installation,
            refresh_agent_bot_status,
            start_github_app_manifest_setup,
            cancel_github_app_manifest_setup,
            register_github_app_manual,
            disconnect_agent_bot,
            test_agent_bot_token,
            install_agent_cli_hooks,
            uninstall_agent_cli_hooks,
            set_agent_hook_policy,
            push_branch_as_bot,
            create_pull_request_as_bot,
            release_idle_memory,
        ])
}

fn apply_platform_titlebar<'a, R: tauri::Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    let builder = builder.theme(Some(tauri::Theme::Dark));
    #[cfg(target_os = "linux")]
    {
        builder.decorations(false)
    }
    #[cfg(target_os = "macos")]
    {
        builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        builder
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    memory::configure_process_memory_before_gui();
    memory::install_compact_async_runtime();

    let default_data_dir = dirs::data_local_dir().map(|dir| dir.join("dev.gitbrief.app"));
    let _observability = observability::init(default_data_dir.as_deref(), "gitbrief");
    let builder = build_specta_builder();

    let mut app_builder = tauri::Builder::default();
    if single_instance::is_enforced() {
        // Registered before every other plugin so that a second launch hands over to the
        // running app and exits before any window is created.
        app_builder = app_builder.plugin(tauri_plugin_single_instance::init(
            |app, _argv, _working_dir| single_instance::reveal_running_window(app),
        ));
    }

    app_builder
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            memory::configure_webkit_before_window_creation();
            let window_configs = app.config().app.windows.clone();
            for window_config in &window_configs {
                let window_builder = apply_platform_titlebar(WebviewWindowBuilder::from_config(
                    app.handle(),
                    window_config,
                )?);
                let window = window_builder.build()?;
                memory::configure_webview(&window);
            }
            if let Ok(app_data_dir) = app.path().app_data_dir() {
                tracing::debug!(app_data_dir = %app_data_dir.display(), "tauri setup ready");
            }
            builder.mount_events(app);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running GitBrief Tauri application");
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use specta_typescript::Typescript;

    use super::build_specta_builder;

    #[test]
    fn export_bindings() {
        let out_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/generated/bindings.ts");
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).expect("failed to create src/generated directory");
        }
        build_specta_builder()
            .export(Typescript::default(), &out_path)
            .expect("failed to export TypeScript bindings");
    }

    #[test]
    fn run_blocking_executes_on_background_thread_and_preserves_error() {
        let caller_thread = std::thread::current().id();
        let worker_thread = tauri::async_runtime::block_on(async {
            super::run_blocking(|| Ok(std::thread::current().id())).await
        })
        .expect("run_blocking should return worker thread id");
        assert_ne!(worker_thread, caller_thread);

        let err = tauri::async_runtime::block_on(async {
            super::run_blocking::<(), _>(|| Err(super::AppError::NotImplemented("stub".into())))
                .await
        })
        .expect_err("run_blocking should propagate AppError");
        assert!(matches!(err, super::AppError::NotImplemented(_)));
    }
}
