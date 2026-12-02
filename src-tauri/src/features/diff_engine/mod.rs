use crate::contracts::{AppError, DiffRequest, ModuleDiffStream};

/// Phase 1 (Worker B): compute full-module, zero-hidden-line Split/Unified diffs with minimap markers.
#[tauri::command]
#[specta::specta]
pub fn get_module_diff(request: DiffRequest) -> Result<ModuleDiffStream, AppError> {
    let _ = request;
    Err(AppError::NotImplemented(
        "get_module_diff will be implemented in Phase 1 (diff_engine)".into(),
    ))
}
