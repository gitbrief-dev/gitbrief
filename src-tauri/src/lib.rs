pub mod contracts;
pub mod features;
pub mod observability;

use tauri::Manager;
use tauri_specta::{collect_commands, Builder};

use crate::features::{
    ai_providers::list_ai_providers,
    briefing::{
        ask_review_question, generate_briefing, list_pr_issues, resolve_pr_diff_target,
        send_fix_to_agent,
    },
    diff_engine::get_module_diff,
    repo_graph::{
        checkout_ref, clone_repository, create_branch, create_commit, create_tag, delete_branch,
        discard_file_changes, get_commit_detail, get_graph_snapshot, get_range_detail,
        get_working_tree_status, git_fetch, git_pull, git_push, open_repository, stage_all,
        stage_file, stash_apply, stash_drop, stash_save, unstage_all, unstage_file,
    },
    voice::{
        get_voice_model_status, prepare_voice_model, transcribe_audio, transcribe_audio_base64,
    },
};

pub fn build_specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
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
        git_fetch,
        git_pull,
        git_push,
        stash_save,
        stash_apply,
        stash_drop,
        get_module_diff,
        list_ai_providers,
        list_pr_issues,
        resolve_pr_diff_target,
        generate_briefing,
        ask_review_question,
        send_fix_to_agent,
        get_voice_model_status,
        prepare_voice_model,
        transcribe_audio,
        transcribe_audio_base64,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let default_data_dir = dirs::data_local_dir().map(|dir| dir.join("dev.gitbrief.app"));
    let _observability = observability::init(default_data_dir.as_deref(), "gitbrief");
    let builder = build_specta_builder();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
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
}
