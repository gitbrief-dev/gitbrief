use std::ffi::c_int;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, Once, OnceLock};
use std::time::Instant;

use whisper_rs::{
    get_lang_str, install_logging_hooks, FullParams, SamplingStrategy, WhisperContext,
    WhisperContextParameters,
};

use crate::contracts::{AppError, TranscriptionResult};
use crate::features::voice::audio::decode_wav_to_16k_mono;
use crate::features::voice::VoiceAdapter;

const MAX_INITIAL_PROMPT_CHARS: usize = 512;

struct CachedWhisperContext {
    model_path: PathBuf,
    ctx: WhisperContext,
}

static WHISPER_CONTEXT_CACHE: OnceLock<Mutex<Option<CachedWhisperContext>>> = OnceLock::new();
static WHISPER_LOGGING_ONCE: Once = Once::new();

#[derive(Debug, Clone)]
pub struct WhisperVoiceAdapter {
    model_path: PathBuf,
}

impl WhisperVoiceAdapter {
    pub fn new(model_path: impl Into<PathBuf>) -> Self {
        Self {
            model_path: model_path.into(),
        }
    }

    pub fn model_path(&self) -> &Path {
        &self.model_path
    }
}

impl VoiceAdapter for WhisperVoiceAdapter {
    #[tracing::instrument(
        skip_all,
        fields(
            wav_bytes = wav_bytes.len(),
            has_initial_prompt = initial_prompt.is_some(),
            audio_duration_ms = tracing::field::Empty
        )
    )]
    fn transcribe_wav_bytes(
        &self,
        wav_bytes: &[u8],
        initial_prompt: Option<&str>,
    ) -> Result<TranscriptionResult, AppError> {
        let decoded = decode_wav_to_16k_mono(wav_bytes)?;
        tracing::Span::current().record("audio_duration_ms", decoded.duration_ms);

        run_whisper_inference(
            &self.model_path,
            &decoded.samples_16k_mono,
            decoded.duration_ms,
            initial_prompt,
        )
    }
}

#[tracing::instrument(
    skip_all,
    fields(
        sample_count = samples_16k_mono.len(),
        audio_duration_ms = duration_ms,
        has_initial_prompt = initial_prompt.is_some(),
        inference_ms = tracing::field::Empty,
        segment_count = tracing::field::Empty,
        detected_language = tracing::field::Empty
    )
)]
fn run_whisper_inference(
    model_path: &Path,
    samples_16k_mono: &[f32],
    duration_ms: u32,
    initial_prompt: Option<&str>,
) -> Result<TranscriptionResult, AppError> {
    if !model_path.is_file() {
        return Err(AppError::IoError(format!(
            "Whisper model file does not exist: {}",
            model_path.display()
        )));
    }
    if samples_16k_mono.is_empty() {
        return Err(AppError::IoError(
            "Cannot transcribe empty PCM audio buffer".into(),
        ));
    }

    WHISPER_LOGGING_ONCE.call_once(install_logging_hooks);

    let cache = WHISPER_CONTEXT_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache
        .lock()
        .map_err(|_| AppError::IoError("Whisper context cache lock was poisoned".into()))?;

    let needs_reload = guard
        .as_ref()
        .map(|cached| cached.model_path != model_path)
        .unwrap_or(true);
    if needs_reload {
        let ctx = WhisperContext::new_with_params(model_path, WhisperContextParameters::default())
            .map_err(|err| {
                AppError::IoError(format!(
                    "Failed to load Whisper model {}: {err}",
                    model_path.display()
                ))
            })?;
        *guard = Some(CachedWhisperContext {
            model_path: model_path.to_path_buf(),
            ctx,
        });
    }

    let ctx = &guard
        .as_ref()
        .expect("cached WhisperContext must exist after load")
        .ctx;

    let mut state = ctx.create_state().map_err(|err| {
        AppError::IoError(format!("Failed to create Whisper inference state: {err}"))
    })?;

    let sanitized_prompt = sanitize_initial_prompt(initial_prompt);
    let params = build_full_params(sanitized_prompt.as_deref());

    let started = Instant::now();
    state
        .full(params, samples_16k_mono)
        .map_err(|err| AppError::IoError(format!("Whisper inference failed: {err}")))?;
    let inference_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;

    let mut segment_count = 0usize;
    let mut combined = String::new();
    for segment in state.as_iter() {
        segment_count += 1;
        if let Ok(piece) = segment.to_str_lossy() {
            combined.push_str(piece.as_ref());
        }
    }

    let lang_id = state.full_lang_id_from_state();
    let language = if lang_id >= 0 {
        get_lang_str(lang_id).map(str::to_string)
    } else {
        None
    };

    let span = tracing::Span::current();
    span.record("inference_ms", inference_ms);
    span.record("segment_count", segment_count);
    if let Some(ref lang) = language {
        span.record("detected_language", lang.as_str());
    }

    Ok(TranscriptionResult {
        text: combined.trim().to_string(),
        language,
        duration_ms,
    })
}

pub(crate) fn sanitize_initial_prompt(prompt: Option<&str>) -> Option<String> {
    let raw = prompt?;
    let cleaned: String = raw
        .chars()
        .filter(|&c| c != '\0')
        .take(MAX_INITIAL_PROMPT_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn build_full_params<'a>(initial_prompt: Option<&'a str>) -> FullParams<'a, 'static> {
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 5 });
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8) as c_int)
        .unwrap_or(4);
    params.set_n_threads(threads);
    // Allow mixed-language (e.g. Japanese + English technical identifiers) auto-detection.
    params.set_language(None);
    params.set_translate(false);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_debug_mode(false);
    if let Some(prompt) = initial_prompt {
        params.set_initial_prompt(prompt);
    }
    params
}
