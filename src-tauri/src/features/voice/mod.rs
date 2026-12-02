use crate::contracts::{AppError, TranscriptionResult, VoiceModelStatus};

/// Abstraction for local speech-to-text engines (default: whisper.cpp with code-symbol initial_prompt).
pub trait VoiceAdapter: Send + Sync {
    fn transcribe_wav_bytes(
        &self,
        wav_bytes: &[u8],
        initial_prompt: Option<&str>,
    ) -> Result<TranscriptionResult, AppError>;
}

/// Phase 2 (Worker F): inspect local Whisper model availability in app data directory.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn get_voice_model_status(app: tauri::AppHandle) -> Result<VoiceModelStatus, AppError> {
    let _ = app;
    Err(AppError::NotImplemented(
        "get_voice_model_status will be implemented in Phase 2 (voice)".into(),
    ))
}

/// Phase 2 (Worker F): download the quantized Whisper model on demand with progress events.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn prepare_voice_model(app: tauri::AppHandle) -> Result<VoiceModelStatus, AppError> {
    let _ = app;
    Err(AppError::NotImplemented(
        "prepare_voice_model will be implemented in Phase 2 (voice)".into(),
    ))
}

/// Phase 2 (Worker F): transcribe recorded PCM/WAV audio file locally with optional code-symbol hint prompt.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn transcribe_audio(
    app: tauri::AppHandle,
    audio_path: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let _ = (app, audio_path, initial_prompt);
    Err(AppError::NotImplemented(
        "transcribe_audio will be implemented in Phase 2 (voice)".into(),
    ))
}

/// Phase 2 (Worker F): transcribe base64-encoded WAV audio captured in WebView locally.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub fn transcribe_audio_base64(
    app: tauri::AppHandle,
    wav_base64: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let _ = (app, wav_base64, initial_prompt);
    Err(AppError::NotImplemented(
        "transcribe_audio_base64 will be implemented in Phase 2 (voice)".into(),
    ))
}
