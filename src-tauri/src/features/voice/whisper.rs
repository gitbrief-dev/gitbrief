use std::ffi::{c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, Once, OnceLock};
use std::time::{Duration, Instant};

use whisper_rs::{
    get_lang_str, install_logging_hooks, FullParams, SamplingStrategy, WhisperContext,
    WhisperContextParameters,
};

use crate::contracts::{AppError, TranscriptionResult};
use crate::features::voice::audio::decode_wav_to_16k_mono;
use crate::features::voice::VoiceAdapter;

const MAX_INITIAL_PROMPT_CHARS: usize = 512;
const WHISPER_IDLE_EVICT_DURATION: Duration = Duration::from_secs(60);
const MIN_SPEECH_DURATION_MS: u32 = 120;
const SILENCE_RMS_THRESHOLD: f32 = 0.0008;
const SILENCE_PEAK_THRESHOLD: f32 = 0.003;
const MAX_INFERENCE_THREADS: usize = 6;
const MAX_SEGMENT_TOKENS: c_int = 256;
const NO_SPEECH_THRESHOLD: f32 = 0.6;
const SEGMENT_NO_SPEECH_DROP_THRESHOLD: f32 = 0.85;
const MIN_INFERENCE_TIMEOUT_SECS: u64 = 45;
const MAX_INFERENCE_TIMEOUT_SECS: u64 = 90;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct AudioEnergy {
    pub rms: f32,
    pub peak: f32,
}

struct InferenceDeadline {
    deadline: Instant,
    timed_out: AtomicBool,
}

unsafe extern "C" fn abort_on_inference_deadline(user_data: *mut c_void) -> bool {
    if user_data.is_null() {
        return false;
    }
    // SAFETY: `user_data` points to a stack-local `InferenceDeadline` whose lifetime
    // strictly encloses the synchronous `state.full(...)` call.
    let state = unsafe { &*(user_data as *const InferenceDeadline) };
    if Instant::now() >= state.deadline {
        state.timed_out.store(true, Ordering::Release);
        true
    } else {
        false
    }
}

struct CachedWhisperContext {
    model_path: PathBuf,
    ctx: WhisperContext,
    generation: u64,
}

static WHISPER_CONTEXT_CACHE: OnceLock<Mutex<Option<CachedWhisperContext>>> = OnceLock::new();
static WHISPER_USAGE_GEN: AtomicU64 = AtomicU64::new(0);
static WHISPER_LOGGING_ONCE: Once = Once::new();

/// Drop the cached voice recognition model context immediately if it is not currently in use.
pub(crate) fn release_cached_context() -> bool {
    let Some(cache) = WHISPER_CONTEXT_CACHE.get() else {
        return false;
    };
    let Ok(mut guard) = cache.try_lock() else {
        return false;
    };
    guard.take().is_some()
}

fn schedule_whisper_idle_eviction(expected_gen: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(WHISPER_IDLE_EVICT_DURATION).await;
        if WHISPER_USAGE_GEN.load(Ordering::Acquire) != expected_gen {
            return;
        }
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if WHISPER_USAGE_GEN.load(Ordering::Acquire) != expected_gen {
                return;
            }
            if let Some(cache) = WHISPER_CONTEXT_CACHE.get() {
                if let Ok(mut guard) = cache.try_lock() {
                    if guard
                        .as_ref()
                        .is_some_and(|cached| cached.generation == expected_gen)
                    {
                        *guard = None;
                        drop(guard);
                        let _ = crate::memory::trim_allocator_memory();
                    }
                }
            }
        })
        .await;
    });
}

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

    pub(crate) fn release_cached_context() -> bool {
        release_cached_context()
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
            "音声認識モデルファイルが存在しません: {}",
            model_path.display()
        )));
    }
    if samples_16k_mono.is_empty() {
        return Err(AppError::IoError(
            "空の音声バッファは文字起こしできません".into(),
        ));
    }
    if is_effectively_silent_or_too_short(samples_16k_mono, duration_ms) {
        let span = tracing::Span::current();
        span.record("inference_ms", 0_u64);
        span.record("segment_count", 0_usize);
        return Ok(TranscriptionResult {
            text: String::new(),
            language: None,
            duration_ms,
        });
    }

    WHISPER_LOGGING_ONCE.call_once(install_logging_hooks);

    let cache = WHISPER_CONTEXT_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache.lock().map_err(|_| {
        AppError::IoError("音声認識コンテキストのキャッシュロックが破損しました".into())
    })?;

    let usage_gen = WHISPER_USAGE_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let needs_reload = guard
        .as_ref()
        .map(|cached| cached.model_path != model_path)
        .unwrap_or(true);
    if needs_reload {
        let ctx = WhisperContext::new_with_params(model_path, WhisperContextParameters::default())
            .map_err(|err| {
                AppError::IoError(format!(
                    "音声認識モデルの読み込みに失敗しました {}: {err}",
                    model_path.display()
                ))
            })?;
        *guard = Some(CachedWhisperContext {
            model_path: model_path.to_path_buf(),
            ctx,
            generation: usage_gen,
        });
    } else if let Some(cached) = guard.as_mut() {
        cached.generation = usage_gen;
    }

    let ctx = &guard
        .as_ref()
        .expect("cached voice recognition context must exist after load")
        .ctx;

    let mut state = ctx.create_state().map_err(|err| {
        AppError::IoError(format!("音声認識の推論状態の初期化に失敗しました: {err}"))
    })?;

    let sanitized_prompt = sanitize_initial_prompt(initial_prompt);
    let timeout = compute_inference_timeout(duration_ms);
    let started = Instant::now();
    let deadline_state = InferenceDeadline {
        deadline: started + timeout,
        timed_out: AtomicBool::new(false),
    };
    let params = build_full_params(sanitized_prompt.as_deref(), &deadline_state);

    let full_result = state.full(params, samples_16k_mono);
    let inference_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;

    if let Err(err) = full_result {
        drop(state);
        drop(guard);
        schedule_whisper_idle_eviction(usage_gen);
        if deadline_state.timed_out.load(Ordering::Acquire) {
            return Err(AppError::IoError(
                "音声の文字起こしがタイムアウトしました。短めに区切って再度お試しください。".into(),
            ));
        }
        return Err(AppError::IoError(format!(
            "音声認識の推論に失敗しました: {err}"
        )));
    }

    let mut segment_count = 0usize;
    let mut combined = String::new();
    for segment in state.as_iter() {
        segment_count += 1;
        let no_speech_prob = segment.no_speech_probability();
        if let Ok(piece) = segment.to_str_lossy() {
            if let Some(clean) = filter_segment_text(piece.as_ref(), no_speech_prob) {
                append_segment_text(&mut combined, clean);
            }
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

    drop(state);
    drop(guard);
    schedule_whisper_idle_eviction(usage_gen);

    Ok(TranscriptionResult {
        text: combined.trim().to_string(),
        language,
        duration_ms,
    })
}

pub(crate) fn analyze_audio_energy(samples: &[f32]) -> AudioEnergy {
    if samples.is_empty() {
        return AudioEnergy {
            rms: 0.0,
            peak: 0.0,
        };
    }
    let mut sum_sq = 0.0_f64;
    let mut peak = 0.0_f32;
    for &sample in samples {
        let v = if sample.is_finite() {
            sample.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        let abs = v.abs();
        if abs > peak {
            peak = abs;
        }
        sum_sq += f64::from(v) * f64::from(v);
    }
    let rms = (sum_sq / samples.len() as f64).sqrt() as f32;
    AudioEnergy { rms, peak }
}

pub(crate) fn is_effectively_silent_or_too_short(samples: &[f32], duration_ms: u32) -> bool {
    if samples.is_empty() || duration_ms < MIN_SPEECH_DURATION_MS {
        return true;
    }
    let energy = analyze_audio_energy(samples);
    energy.rms < SILENCE_RMS_THRESHOLD && energy.peak < SILENCE_PEAK_THRESHOLD
}

pub(crate) fn choose_inference_threads(available_parallelism: usize) -> c_int {
    // Keep at least half the logical cores free for GTK/WebKit responsiveness while
    // allowing up to 6 threads for CPU-bound encoder passes on larger machines.
    (available_parallelism / 2).clamp(1, MAX_INFERENCE_THREADS) as c_int
}

pub(crate) fn compute_inference_timeout(duration_ms: u32) -> Duration {
    let scaled_ms = u64::from(duration_ms).saturating_mul(3);
    let min_ms = MIN_INFERENCE_TIMEOUT_SECS * 1_000;
    let max_ms = MAX_INFERENCE_TIMEOUT_SECS * 1_000;
    Duration::from_millis(scaled_ms.clamp(min_ms, max_ms))
}

pub(crate) fn filter_segment_text(piece: &str, no_speech_prob: f32) -> Option<&str> {
    if no_speech_prob.is_finite() && no_speech_prob >= SEGMENT_NO_SPEECH_DROP_THRESHOLD {
        return None;
    }
    let trimmed = piece.trim();
    if trimmed.is_empty() || is_non_speech_annotation(trimmed) {
        return None;
    }
    Some(trimmed)
}

pub(crate) fn append_segment_text(combined: &mut String, segment_text: &str) {
    if !combined.is_empty() {
        let prev_ascii = combined
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric());
        let next_ascii = segment_text
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric());
        if prev_ascii && next_ascii {
            combined.push(' ');
        }
    }
    combined.push_str(segment_text);
}

fn is_non_speech_annotation(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }

    if trimmed.chars().all(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '.' | '…'
                    | '。'
                    | '、'
                    | ','
                    | '!'
                    | '?'
                    | '！'
                    | '？'
                    | '-'
                    | '_'
                    | '~'
                    | 'ー'
                    | '♪'
                    | '♫'
            )
    }) {
        return true;
    }

    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .or_else(|| trimmed.strip_prefix('(').and_then(|s| s.strip_suffix(')')))
        .or_else(|| {
            trimmed
                .strip_prefix('（')
                .and_then(|s| s.strip_suffix('）'))
        })
        .or_else(|| {
            trimmed
                .strip_prefix('【')
                .and_then(|s| s.strip_suffix('】'))
        })
        .or_else(|| trimmed.strip_prefix('*').and_then(|s| s.strip_suffix('*')));

    if let Some(raw_inner) = inner {
        let normalized = raw_inner.trim().to_lowercase();
        const NON_SPEECH_KEYWORDS: &[&str] = &[
            "blank_audio",
            "blank audio",
            "silence",
            "no speech",
            "cough",
            "coughing",
            "throat",
            "clearing",
            "sigh",
            "breath",
            "music",
            "applause",
            "laughter",
            "noise",
            "inaudible",
            "無音",
            "咳",
            "せき",
            "咳払い",
            "せきばらい",
            "ため息",
            "息",
            "音楽",
            "拍手",
            "笑い",
            "雑音",
            "環境音",
        ];
        if NON_SPEECH_KEYWORDS.iter().any(|kw| normalized.contains(kw)) {
            return true;
        }
    }

    false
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

fn build_full_params<'a>(
    initial_prompt: Option<&'a str>,
    deadline: &InferenceDeadline,
) -> FullParams<'a, 'static> {
    // Single-pass greedy decoding avoids multi-candidate temperature fallback loops on
    // coughs, clicks, and ambient noise while keeping short dictation latency low.
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    let threads = std::thread::available_parallelism()
        .map(|n| choose_inference_threads(n.get()))
        .unwrap_or(2);
    params.set_n_threads(threads);
    // Allow mixed-language (e.g. Japanese + English technical identifiers) auto-detection.
    params.set_language(None);
    params.set_translate(false);
    params.set_no_context(true);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    params.set_no_speech_thold(NO_SPEECH_THRESHOLD);
    params.set_max_tokens(MAX_SEGMENT_TOKENS);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_debug_mode(false);
    // SAFETY: `deadline` lives on the caller's stack for the entire `state.full` call.
    // Using the raw C callback avoids `whisper-rs` 0.16's buggy `set_abort_callback_safe`
    // double-box pointer cast.
    unsafe {
        params.set_abort_callback(Some(abort_on_inference_deadline));
        params.set_abort_callback_user_data(deadline as *const InferenceDeadline as *mut c_void);
    }
    if let Some(prompt) = initial_prompt {
        params.set_initial_prompt(prompt);
    }
    params
}
