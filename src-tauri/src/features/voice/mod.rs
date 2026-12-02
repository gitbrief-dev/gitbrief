use crate::contracts::{AppError, TranscriptionResult};

/// Abstraction for local speech-to-text engines (default: whisper.cpp with code-symbol initial_prompt).
pub trait VoiceAdapter: Send + Sync {
    fn transcribe_wav_bytes(
        &self,
        wav_bytes: &[u8],
        initial_prompt: Option<&str>,
    ) -> Result<TranscriptionResult, AppError>;
}

/// Phase 2 (Worker F): transcribe recorded PCM/WAV audio locally with optional code-symbol hint prompt.
#[tauri::command]
#[specta::specta]
pub fn transcribe_audio(
    audio_path: String,
    initial_prompt: Option<String>,
) -> Result<TranscriptionResult, AppError> {
    let _ = (audio_path, initial_prompt);
    Err(AppError::NotImplemented(
        "transcribe_audio will be implemented in Phase 2 (voice)".into(),
    ))
}
