mod audio;
mod model;
mod whisper;

#[cfg(test)]
mod tests;

use std::fs;
use std::path::Path;

use tauri::Emitter;

use crate::contracts::{
    AppError, TranscriptionResult, VoiceModelStatus, VoiceRecordingStartResult,
};

use self::audio::{
    decode_base64_wav, encode_16k_mono_pcm16_wav, global_recorder, CapturedRecording,
    VOICE_WAVEFORM_EVENT,
};
use self::model::{
    ensure_voice_model_ready, global_coordinator, prepare_voice_model_with_app,
    resolve_voice_model_path,
};

pub use self::whisper::WhisperVoiceAdapter;

/// Release idle voice model context and stale download coordinator status.
pub(crate) fn release_idle_voice_resources() -> bool {
    global_coordinator().clear_idle_state();
    WhisperVoiceAdapter::release_cached_context()
}

/// Abstraction for local speech-to-text engines with code-symbol initial_prompt.
pub trait VoiceAdapter: Send + Sync {
    fn transcribe_wav_bytes(
        &self,
        wav_bytes: &[u8],
        initial_prompt: Option<&str>,
    ) -> Result<TranscriptionResult, AppError>;
}

/// Inspect local voice recognition model availability in app data directory.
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

/// Download the quantized voice recognition model on demand with progress events.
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
    crate::run_blocking(move || {
        let res = transcribe_audio_sync(&app, audio_path, initial_prompt);
        let _ = crate::memory::maybe_trim_after_heavy_command();
        res
    })
    .await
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
    crate::run_blocking(move || {
        let res = transcribe_audio_base64_sync(&app, wav_base64, initial_prompt);
        let _ = crate::memory::maybe_trim_after_heavy_command();
        res
    })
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
#[tracing::instrument(
    skip_all,
    fields(
        sample_rate = tracing::field::Empty,
        channels = tracing::field::Empty,
        has_device_name = tracing::field::Empty
    )
)]
pub async fn start_voice_recording(
    app: tauri::AppHandle,
) -> Result<VoiceRecordingStartResult, AppError> {
    crate::run_blocking(move || start_voice_recording_sync(&app)).await
}

pub(crate) fn start_voice_recording_sync(
    app: &tauri::AppHandle,
) -> Result<VoiceRecordingStartResult, AppError> {
    let app_handle = app.clone();
    let started = global_recorder().start_recording_with_emitter(move |payload| {
        if let Err(err) = app_handle.emit(VOICE_WAVEFORM_EVENT, payload) {
            tracing::warn!(error = %err, "failed to emit voice recording waveform");
        }
    })?;

    let span = tracing::Span::current();
    span.record("sample_rate", started.sample_rate);
    span.record("channels", started.channels);
    span.record("has_device_name", started.device_name.is_some());
    Ok(started)
}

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
pub async fn stop_and_transcribe_voice(
    app: tauri::AppHandle,
    recording_id: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    crate::run_blocking(move || {
        let res = stop_and_transcribe_voice_sync(&app, recording_id, initial_prompt);
        let _ = crate::memory::maybe_trim_after_heavy_command();
        res
    })
    .await
}

pub(crate) fn stop_and_transcribe_voice_sync(
    app: &tauri::AppHandle,
    recording_id: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let captured = global_recorder().stop_recording(&recording_id)?;
    let wav_bytes = encode_16k_mono_pcm16_wav(&captured.samples_16k_mono)?;
    let model_path = ensure_voice_model_ready(app)?;
    let adapter = WhisperVoiceAdapter::new(model_path);
    transcribe_captured_with_adapter(&adapter, &captured, &wav_bytes, initial_prompt.as_deref())
}

pub(crate) fn transcribe_captured_with_adapter(
    adapter: &dyn VoiceAdapter,
    captured: &CapturedRecording,
    wav_bytes: &[u8],
    initial_prompt: Option<&str>,
) -> Result<TranscriptionResult, AppError> {
    let span = tracing::Span::current();
    span.record("wav_bytes", wav_bytes.len());
    let mut result = transcribe_with_adapter(adapter, wav_bytes, initial_prompt)?;
    if result.duration_ms == 0 {
        result.duration_ms = captured.duration_ms;
    }
    span.record("audio_duration_ms", result.duration_ms);
    Ok(result)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(has_recording_id = recording_id.is_some()))]
pub async fn cancel_voice_recording(recording_id: Option<String>) -> Result<(), AppError> {
    crate::run_blocking(move || cancel_voice_recording_sync(recording_id)).await
}

pub(crate) fn cancel_voice_recording_sync(recording_id: Option<String>) -> Result<(), AppError> {
    global_recorder().cancel_recording(recording_id.as_deref())
}
