mod audio;
mod model;
mod whisper;

#[cfg(test)]
mod tests;

use std::fs;
use std::path::Path;

use crate::contracts::{
    AppError, TranscriptionResult, VoiceModelStatus, VoiceRecordingStartResult,
};

use self::audio::decode_base64_wav;
use self::model::{
    ensure_voice_model_ready, global_coordinator, prepare_voice_model_with_app,
    resolve_voice_model_path,
};

pub use self::whisper::WhisperVoiceAdapter;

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
#[tracing::instrument(skip_all, fields(state = tracing::field::Empty, progress_pct = tracing::field::Empty))]
pub async fn get_voice_model_status(app: tauri::AppHandle) -> Result<VoiceModelStatus, AppError> {
    crate::run_blocking(move || get_voice_model_status_sync(&app)).await
}

pub(crate) fn get_voice_model_status_sync(
    app: &tauri::AppHandle,
) -> Result<VoiceModelStatus, AppError> {
    let model_path = resolve_voice_model_path(app)?;
    let status = global_coordinator().inspect_status(&model_path);
    let span = tracing::Span::current();
    span.record("state", tracing::field::debug(status.state));
    span.record("progress_pct", status.progress_pct);
    Ok(status)
}

/// Phase 2 (Worker F): download the quantized Whisper model on demand with progress events.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(state = tracing::field::Empty, progress_pct = tracing::field::Empty))]
pub async fn prepare_voice_model(app: tauri::AppHandle) -> Result<VoiceModelStatus, AppError> {
    crate::run_blocking(move || prepare_voice_model_sync(&app)).await
}

pub(crate) fn prepare_voice_model_sync(
    app: &tauri::AppHandle,
) -> Result<VoiceModelStatus, AppError> {
    let status = prepare_voice_model_with_app(app)?;
    let span = tracing::Span::current();
    span.record("state", tracing::field::debug(status.state));
    span.record("progress_pct", status.progress_pct);
    Ok(status)
}

/// Phase 2 (Worker F): transcribe recorded PCM/WAV audio file locally with optional code-symbol hint prompt.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        has_initial_prompt = initial_prompt.as_deref().is_some_and(|s| !s.trim().is_empty()),
        wav_bytes = tracing::field::Empty,
        audio_duration_ms = tracing::field::Empty
    )
)]
pub async fn transcribe_audio(
    app: tauri::AppHandle,
    audio_path: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    crate::run_blocking(move || transcribe_audio_sync(&app, audio_path, initial_prompt)).await
}

pub(crate) fn transcribe_audio_sync(
    app: &tauri::AppHandle,
    audio_path: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let path = Path::new(&audio_path);
    let wav_bytes = fs::read(path).map_err(|err| {
        AppError::IoError(format!(
            "Failed to read audio file {}: {err}",
            path.display()
        ))
    })?;
    tracing::Span::current().record("wav_bytes", wav_bytes.len());

    let model_path = ensure_voice_model_ready(app)?;
    let adapter = WhisperVoiceAdapter::new(model_path);
    let result = transcribe_with_adapter(&adapter, &wav_bytes, initial_prompt.as_deref())?;
    tracing::Span::current().record("audio_duration_ms", result.duration_ms);
    Ok(result)
}

/// Phase 2 (Worker F): transcribe base64-encoded WAV audio captured in WebView locally.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        has_initial_prompt = initial_prompt.as_deref().is_some_and(|s| !s.trim().is_empty()),
        wav_bytes = tracing::field::Empty,
        audio_duration_ms = tracing::field::Empty
    )
)]
pub async fn transcribe_audio_base64(
    app: tauri::AppHandle,
    wav_base64: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    crate::run_blocking(move || transcribe_audio_base64_sync(&app, wav_base64, initial_prompt))
        .await
}

pub(crate) fn transcribe_audio_base64_sync(
    app: &tauri::AppHandle,
    wav_base64: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let wav_bytes = decode_base64_wav(&wav_base64)?;
    tracing::Span::current().record("wav_bytes", wav_bytes.len());

    let model_path = ensure_voice_model_ready(app)?;
    let adapter = WhisperVoiceAdapter::new(model_path);
    let result = transcribe_with_adapter(&adapter, &wav_bytes, initial_prompt.as_deref())?;
    tracing::Span::current().record("audio_duration_ms", result.duration_ms);
    Ok(result)
}

pub(crate) fn transcribe_with_adapter(
    adapter: &dyn VoiceAdapter,
    wav_bytes: &[u8],
    initial_prompt: Option<&str>,
) -> Result<TranscriptionResult, AppError> {
    adapter.transcribe_wav_bytes(wav_bytes, initial_prompt)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn start_voice_recording(
    app: tauri::AppHandle,
) -> Result<VoiceRecordingStartResult, AppError> {
    let _ = app;
    Err(AppError::NotImplemented(
        "start_voice_recording is not implemented yet".to_string(),
    ))
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        has_initial_prompt = initial_prompt.as_deref().is_some_and(|s| !s.trim().is_empty())
    )
)]
pub async fn stop_and_transcribe_voice(
    app: tauri::AppHandle,
    recording_id: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let _ = (app, recording_id, initial_prompt);
    Err(AppError::NotImplemented(
        "stop_and_transcribe_voice is not implemented yet".to_string(),
    ))
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(has_recording_id = recording_id.is_some()))]
pub async fn cancel_voice_recording(recording_id: Option<String>) -> Result<(), AppError> {
    let _ = recording_id;
    Err(AppError::NotImplemented(
        "cancel_voice_recording is not implemented yet".to_string(),
    ))
}
