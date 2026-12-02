pub mod contracts;
pub mod features;

use tauri_specta::{collect_commands, Builder};

use crate::features::{
    ai_providers::list_ai_providers,
    briefing::{ask_review_question, generate_briefing},
    diff_engine::get_module_diff,
    repo_graph::{get_commit_detail, get_graph_snapshot, open_repository},
    voice::transcribe_audio,
};

pub fn build_specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
        open_repository,
        get_graph_snapshot,
        get_commit_detail,
        get_module_diff,
        list_ai_providers,
        generate_briefing,
        ask_review_question,
        transcribe_audio,
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = build_specta_builder();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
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
