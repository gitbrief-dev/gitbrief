use std::io::Cursor;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample, StreamConfig};
use hound::{SampleFormat as HoundSampleFormat, WavReader, WavSpec, WavWriter};

use crate::contracts::{AppError, VoiceRecordingStartResult, VoiceWaveformPayload};

pub(crate) const TARGET_SAMPLE_RATE: u32 = 16_000;
pub(crate) const VOICE_WAVEFORM_EVENT: &str = "voice://recording-waveform";
pub(crate) const VOICE_WAVEFORM_BAR_COUNT: usize = 16;

const WAVEFORM_EMIT_INTERVAL: Duration = Duration::from_millis(70);
const WAVEFORM_WINDOW_SAMPLES_16K: usize = 1_120; // ~70ms at 16kHz
const WAVEFORM_NOISE_FLOOR: f32 = 0.0015;
const CAPTURE_RING_INITIAL_CAPACITY: usize = 8_192;

static RECORDING_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);
static GLOBAL_RECORDER: OnceLock<VoiceRecorderManager> = OnceLock::new();

pub(crate) fn global_recorder() -> &'static VoiceRecorderManager {
    GLOBAL_RECORDER.get_or_init(VoiceRecorderManager::new)
}

#[derive(Debug, Clone)]
pub(crate) struct CapturedRecording {
    pub samples_16k_mono: Vec<f32>,
    pub duration_ms: u32,
}

enum CaptureCommand {
    Stop,
    Cancel,
}

struct RecordingSessionHandle {
    recording_id: String,
    command_tx: mpsc::Sender<CaptureCommand>,
    join_handle: JoinHandle<Result<CapturedRecording, AppError>>,
}

enum RecorderSlot {
    Idle,
    Starting,
    Active(RecordingSessionHandle),
}

struct StartingResetGuard<'a> {
    state: &'a Mutex<RecorderSlot>,
    armed: bool,
}

impl Drop for StartingResetGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut guard) = self.state.lock() {
                if matches!(*guard, RecorderSlot::Starting) {
                    *guard = RecorderSlot::Idle;
                }
            }
        }
    }
}

pub(crate) struct VoiceRecorderManager {
    state: Mutex<RecorderSlot>,
}

impl VoiceRecorderManager {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(RecorderSlot::Idle),
        }
    }

    pub(crate) fn start_recording_with_emitter<F>(
        &self,
        emit_waveform: F,
    ) -> Result<VoiceRecordingStartResult, AppError>
    where
        F: FnMut(&VoiceWaveformPayload) + Send + 'static,
    {
        self.start_recording_with_backend(cpal_capture_backend, emit_waveform)
    }

    pub(crate) fn start_recording_with_backend<B, F>(
        &self,
        open_backend: B,
        mut emit_waveform: F,
    ) -> Result<VoiceRecordingStartResult, AppError>
    where
        B: FnOnce(
                Arc<Mutex<Vec<f32>>>,
                Arc<Mutex<Option<String>>>,
            ) -> Result<OpenedCaptureDevice, AppError>
            + Send
            + 'static,
        F: FnMut(&VoiceWaveformPayload) + Send + 'static,
    {
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| AppError::IoError("録音セッション管理ロックが破損しました".into()))?;

            if let RecorderSlot::Active(existing) = &*guard {
                if existing.join_handle.is_finished() {
                    let finished = match std::mem::replace(&mut *guard, RecorderSlot::Idle) {
                        RecorderSlot::Active(handle) => handle,
                        _ => unreachable!(),
                    };
                    let _ = finished.join_handle.join();
                } else {
                    return Err(AppError::IoError("音声録音はすでに開始されています".into()));
                }
            } else if matches!(*guard, RecorderSlot::Starting) {
                return Err(AppError::IoError(
                    "音声録音の開始処理をすでに実行中です".into(),
                ));
            }

            *guard = RecorderSlot::Starting;
        }

        let mut reset_guard = StartingResetGuard {
            state: &self.state,
            armed: true,
        };

        let recording_id = next_recording_id();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<VoiceRecordingStartResult, AppError>>();
        let (command_tx, command_rx) = mpsc::channel::<CaptureCommand>();
        let worker_recording_id = recording_id.clone();

        let join_handle = thread::Builder::new()
            .name("gitbrief-voice-capture".to_string())
            .spawn(move || {
                run_capture_thread(
                    worker_recording_id,
                    open_backend,
                    ready_tx,
                    command_rx,
                    &mut emit_waveform,
                )
            })
            .map_err(|err| {
                AppError::IoError(format!("音声録音スレッドの起動に失敗しました: {err}"))
            })?;

        let start_result = match ready_rx.recv() {
            Ok(Ok(info)) => info,
            Ok(Err(err)) => {
                let _ = join_handle.join();
                return Err(err);
            }
            Err(_) => {
                let _ = join_handle.join();
                return Err(AppError::IoError(
                    "音声録音デバイスの初期化が予期せず中断されました".into(),
                ));
            }
        };

        let mut guard = self
            .state
            .lock()
            .map_err(|_| AppError::IoError("録音セッション管理ロックが破損しました".into()))?;
        *guard = RecorderSlot::Active(RecordingSessionHandle {
            recording_id,
            command_tx,
            join_handle,
        });
        reset_guard.armed = false;

        Ok(start_result)
    }

    pub(crate) fn stop_recording(&self, recording_id: &str) -> Result<CapturedRecording, AppError> {
        let trimmed_id = recording_id.trim();
        if trimmed_id.is_empty() {
            return Err(AppError::IoError("録音セッション ID が空です".into()));
        }

        let handle = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| AppError::IoError("録音セッション管理ロックが破損しました".into()))?;
            match &*guard {
                RecorderSlot::Active(active) if active.recording_id == trimmed_id => {
                    match std::mem::replace(&mut *guard, RecorderSlot::Idle) {
                        RecorderSlot::Active(handle) => handle,
                        _ => unreachable!(),
                    }
                }
                _ => {
                    return Err(AppError::IoError(
                        "指定された音声録音セッションが見つかりません".into(),
                    ));
                }
            }
        };

        let _ = handle.command_tx.send(CaptureCommand::Stop);
        handle
            .join_handle
            .join()
            .map_err(|_| AppError::IoError("音声録音スレッドが異常終了しました".into()))?
    }

    pub(crate) fn cancel_recording(&self, recording_id: Option<&str>) -> Result<(), AppError> {
        let requested_id = recording_id.map(str::trim).filter(|id| !id.is_empty());

        let handle = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| AppError::IoError("録音セッション管理ロックが破損しました".into()))?;
            let matches = match &*guard {
                RecorderSlot::Active(active) => {
                    requested_id.is_none_or(|id| active.recording_id == id)
                }
                _ => false,
            };
            if matches {
                match std::mem::replace(&mut *guard, RecorderSlot::Idle) {
                    RecorderSlot::Active(handle) => Some(handle),
                    _ => None,
                }
            } else {
                None
            }
        };

        if let Some(handle) = handle {
            let _ = handle.command_tx.send(CaptureCommand::Cancel);
            let _ = handle.join_handle.join();
        }
        Ok(())
    }
}

pub(crate) struct OpenedCaptureDevice {
    pub device_name: Option<String>,
    pub sample_rate: u32,
    pub channels: u32,
    /// Keeps the audio stream alive while the capture thread owns it (`!Send` safe).
    pub stream_guard: Box<dyn DropGuard>,
}

pub(crate) trait DropGuard {}
impl<T> DropGuard for T {}

fn cpal_capture_backend(
    shared_samples: Arc<Mutex<Vec<f32>>>,
    stream_error: Arc<Mutex<Option<String>>>,
) -> Result<OpenedCaptureDevice, AppError> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| AppError::IoError("利用可能なマイク入力デバイスが見つかりません".into()))?;

    let device_name = device.name().ok();
    let supported_config = device
        .default_input_config()
        .map_err(|err| AppError::IoError(format!("マイク入力設定の取得に失敗しました: {err}")))?;

    let sample_rate = supported_config.sample_rate().0;
    let channels = u32::from(supported_config.channels());
    let sample_format = supported_config.sample_format();
    let stream_config: StreamConfig = supported_config.into();

    if sample_rate == 0 || channels == 0 {
        return Err(AppError::IoError(
            "マイク入力デバイスのサンプルレートまたはチャンネル数が不正です".into(),
        ));
    }

    let stream = build_cpal_input_stream(
        &device,
        &stream_config,
        sample_format,
        shared_samples,
        stream_error,
    )?;

    stream
        .play()
        .map_err(|err| AppError::IoError(format!("マイク録音の開始に失敗しました: {err}")))?;

    Ok(OpenedCaptureDevice {
        device_name,
        sample_rate,
        channels,
        stream_guard: Box::new(stream),
    })
}

fn build_cpal_input_stream(
    device: &cpal::Device,
    config: &StreamConfig,
    sample_format: SampleFormat,
    shared_samples: Arc<Mutex<Vec<f32>>>,
    stream_error: Arc<Mutex<Option<String>>>,
) -> Result<cpal::Stream, AppError> {
    match sample_format {
        SampleFormat::I8 => {
            build_typed_input_stream::<i8>(device, config, shared_samples, stream_error)
        }
        SampleFormat::I16 => {
            build_typed_input_stream::<i16>(device, config, shared_samples, stream_error)
        }
        SampleFormat::I32 => {
            build_typed_input_stream::<i32>(device, config, shared_samples, stream_error)
        }
        SampleFormat::I64 => {
            build_typed_input_stream::<i64>(device, config, shared_samples, stream_error)
        }
        SampleFormat::U8 => {
            build_typed_input_stream::<u8>(device, config, shared_samples, stream_error)
        }
        SampleFormat::U16 => {
            build_typed_input_stream::<u16>(device, config, shared_samples, stream_error)
        }
        SampleFormat::U32 => {
            build_typed_input_stream::<u32>(device, config, shared_samples, stream_error)
        }
        SampleFormat::U64 => {
            build_typed_input_stream::<u64>(device, config, shared_samples, stream_error)
        }
        SampleFormat::F32 => {
            build_typed_input_stream::<f32>(device, config, shared_samples, stream_error)
        }
        SampleFormat::F64 => {
            build_typed_input_stream::<f64>(device, config, shared_samples, stream_error)
        }
        other => Err(AppError::IoError(format!(
            "未対応の音声サンプル形式です: {other}"
        ))),
    }
}

fn build_typed_input_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    shared_samples: Arc<Mutex<Vec<f32>>>,
    stream_error: Arc<Mutex<Option<String>>>,
) -> Result<cpal::Stream, AppError>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                if let Ok(mut guard) = shared_samples.lock() {
                    guard.extend(data.iter().map(|&sample| {
                        let normalized = f32::from_sample(sample);
                        if normalized.is_finite() {
                            normalized.clamp(-1.0, 1.0)
                        } else {
                            0.0
                        }
                    }));
                }
            },
            move |err| {
                if let Ok(mut guard) = stream_error.lock() {
                    if guard.is_none() {
                        *guard = Some(err.to_string());
                    }
                }
            },
            None,
        )
        .map_err(|err| AppError::IoError(format!("マイクストリームの構築に失敗しました: {err}")))
}

fn run_capture_thread<B, F>(
    recording_id: String,
    open_backend: B,
    ready_tx: mpsc::Sender<Result<VoiceRecordingStartResult, AppError>>,
    command_rx: mpsc::Receiver<CaptureCommand>,
    emit_waveform: &mut F,
) -> Result<CapturedRecording, AppError>
where
    B: FnOnce(
        Arc<Mutex<Vec<f32>>>,
        Arc<Mutex<Option<String>>>,
    ) -> Result<OpenedCaptureDevice, AppError>,
    F: FnMut(&VoiceWaveformPayload),
{
    let shared_samples = Arc::new(Mutex::new(Vec::with_capacity(
        CAPTURE_RING_INITIAL_CAPACITY,
    )));
    let stream_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let opened = match open_backend(Arc::clone(&shared_samples), Arc::clone(&stream_error)) {
        Ok(opened) => opened,
        Err(err) => {
            let _ = ready_tx.send(Err(err.clone()));
            return Err(err);
        }
    };

    let source_rate = opened.sample_rate;
    let channels = opened.channels as usize;
    let start_info = VoiceRecordingStartResult {
        recording_id: recording_id.clone(),
        device_name: opened.device_name.clone(),
        sample_rate: opened.sample_rate,
        channels: opened.channels,
    };
    if ready_tx.send(Ok(start_info)).is_err() {
        drop(opened.stream_guard);
        return Err(AppError::IoError(
            "音声録音の初期化がキャンセルされました".into(),
        ));
    }

    let mut resampler = StreamingResampler::new(source_rate, channels);
    let mut all_16k_mono = Vec::with_capacity(TARGET_SAMPLE_RATE as usize * 10);
    let mut scratch = Vec::with_capacity(CAPTURE_RING_INITIAL_CAPACITY);
    let started_at = Instant::now();
    let stream_guard = Some(opened.stream_guard);

    loop {
        match command_rx.recv_timeout(WAVEFORM_EMIT_INTERVAL) {
            Ok(CaptureCommand::Stop) => {
                drop(stream_guard);
                drain_shared_samples(&shared_samples, &mut scratch);
                if !scratch.is_empty() {
                    let chunk = resampler.push_interleaved(&scratch);
                    all_16k_mono.extend_from_slice(&chunk);
                    scratch.clear();
                }
                let tail = resampler.finish();
                all_16k_mono.extend_from_slice(&tail);

                if all_16k_mono.is_empty() {
                    if let Ok(err_guard) = stream_error.lock() {
                        if let Some(err) = err_guard.as_ref() {
                            return Err(AppError::IoError(format!(
                                "マイク録音中にエラーが発生しました: {err}"
                            )));
                        }
                    }
                    return Err(AppError::IoError("録音された音声データが空です".into()));
                }

                let duration_ms = ((all_16k_mono.len() as u64).saturating_mul(1000)
                    / u64::from(TARGET_SAMPLE_RATE))
                .min(u64::from(u32::MAX)) as u32;
                return Ok(CapturedRecording {
                    samples_16k_mono: all_16k_mono,
                    duration_ms,
                });
            }
            Ok(CaptureCommand::Cancel) | Err(RecvTimeoutError::Disconnected) => {
                drop(stream_guard);
                return Err(AppError::IoError("音声録音がキャンセルされました".into()));
            }
            Err(RecvTimeoutError::Timeout) => {
                drain_shared_samples(&shared_samples, &mut scratch);
                let prev_len = all_16k_mono.len();
                if !scratch.is_empty() {
                    let chunk = resampler.push_interleaved(&scratch);
                    all_16k_mono.extend_from_slice(&chunk);
                    scratch.clear();
                }

                let window = if all_16k_mono.len() > prev_len {
                    let start = all_16k_mono
                        .len()
                        .saturating_sub(WAVEFORM_WINDOW_SAMPLES_16K);
                    &all_16k_mono[start..]
                } else {
                    &[]
                };
                let bars = compute_waveform_bars_u32(window, VOICE_WAVEFORM_BAR_COUNT);
                let elapsed_ms = started_at.elapsed().as_millis().min(u128::from(u32::MAX)) as u32;
                emit_waveform(&VoiceWaveformPayload {
                    recording_id: recording_id.clone(),
                    bars,
                    elapsed_ms,
                });
            }
        }
    }
}

fn drain_shared_samples(shared: &Mutex<Vec<f32>>, scratch: &mut Vec<f32>) {
    scratch.clear();
    if let Ok(mut guard) = shared.lock() {
        std::mem::swap(&mut *guard, scratch);
    }
}

fn next_recording_id() -> String {
    let seq = RECORDING_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("rec-{seq}-{ts_ms}")
}

#[derive(Debug)]
pub(crate) struct StreamingResampler {
    source_rate: u32,
    channels: usize,
    pending_interleaved: Vec<f32>,
    mono_tail: Vec<f32>,
    dropped_mono_prefix: usize,
    total_mono_frames: usize,
    next_out_idx: usize,
}

impl StreamingResampler {
    pub(crate) fn new(source_rate: u32, channels: usize) -> Self {
        Self {
            source_rate: source_rate.max(1),
            channels: channels.max(1),
            pending_interleaved: Vec::new(),
            mono_tail: Vec::new(),
            dropped_mono_prefix: 0,
            total_mono_frames: 0,
            next_out_idx: 0,
        }
    }

    pub(crate) fn push_interleaved(&mut self, interleaved: &[f32]) -> Vec<f32> {
        if interleaved.is_empty() {
            return Vec::new();
        }

        if self.channels == 1 && self.pending_interleaved.is_empty() {
            self.mono_tail
                .extend(interleaved.iter().map(|&s| normalize_f32(s)));
            self.total_mono_frames += interleaved.len();
        } else {
            self.pending_interleaved.extend_from_slice(interleaved);
            let complete_frames = self.pending_interleaved.len() / self.channels;
            if complete_frames > 0 {
                let consumed = complete_frames * self.channels;
                let denom = self.channels as f32;
                for frame in self.pending_interleaved[..consumed].chunks_exact(self.channels) {
                    let sum: f32 = frame.iter().map(|&s| normalize_f32(s)).sum();
                    self.mono_tail.push((sum / denom).clamp(-1.0, 1.0));
                }
                self.total_mono_frames += complete_frames;
                self.pending_interleaved.drain(..consumed);
            }
        }

        if self.source_rate == TARGET_SAMPLE_RATE {
            let drained = std::mem::take(&mut self.mono_tail);
            self.dropped_mono_prefix += drained.len();
            return drained;
        }

        let step = f64::from(self.source_rate) / f64::from(TARGET_SAMPLE_RATE);
        let mut out = Vec::new();

        loop {
            let src_pos = (self.next_out_idx as f64) * step;
            let idx0 = src_pos.floor() as usize;
            let idx1 = idx0 + 1;
            if idx1 >= self.total_mono_frames {
                break;
            }
            let s0 = self.mono_tail[idx0 - self.dropped_mono_prefix];
            let s1 = self.mono_tail[idx1 - self.dropped_mono_prefix];
            let frac = (src_pos - idx0 as f64) as f32;
            out.push((s0 * (1.0 - frac) + s1 * frac).clamp(-1.0, 1.0));
            self.next_out_idx += 1;
        }

        let next_idx0 = ((self.next_out_idx as f64) * step).floor() as usize;
        if next_idx0 > self.dropped_mono_prefix {
            let drop_count = (next_idx0 - self.dropped_mono_prefix).min(self.mono_tail.len());
            self.mono_tail.drain(..drop_count);
            self.dropped_mono_prefix += drop_count;
        }

        out
    }

    pub(crate) fn finish(&mut self) -> Vec<f32> {
        if !self.pending_interleaved.is_empty() {
            let denom = self.pending_interleaved.len() as f32;
            let sum: f32 = self.pending_interleaved.drain(..).map(normalize_f32).sum();
            self.mono_tail.push((sum / denom).clamp(-1.0, 1.0));
            self.total_mono_frames += 1;
        }

        if self.total_mono_frames == 0 {
            return Vec::new();
        }

        if self.source_rate == TARGET_SAMPLE_RATE {
            let drained = std::mem::take(&mut self.mono_tail);
            self.dropped_mono_prefix += drained.len();
            return drained;
        }

        let target_total = if self.total_mono_frames == 1 {
            ((f64::from(TARGET_SAMPLE_RATE) / f64::from(self.source_rate)).round() as usize).max(1)
        } else {
            ((self.total_mono_frames as f64) * f64::from(TARGET_SAMPLE_RATE)
                / f64::from(self.source_rate))
            .round()
            .max(1.0) as usize
        };

        let step = f64::from(self.source_rate) / f64::from(TARGET_SAMPLE_RATE);
        let last_idx = self.total_mono_frames - 1;
        let mut out = Vec::new();

        while self.next_out_idx < target_total {
            let src_pos = (self.next_out_idx as f64) * step;
            let idx0 = (src_pos.floor() as usize).min(last_idx);
            let idx1 = (idx0 + 1).min(last_idx);
            let s0 = self.mono_tail[idx0 - self.dropped_mono_prefix];
            let s1 = self.mono_tail[idx1 - self.dropped_mono_prefix];
            let frac = (src_pos - idx0 as f64) as f32;
            out.push((s0 * (1.0 - frac) + s1 * frac).clamp(-1.0, 1.0));
            self.next_out_idx += 1;
        }

        self.mono_tail.clear();
        self.dropped_mono_prefix = self.total_mono_frames;
        out
    }
}

fn normalize_f32(sample: f32) -> f32 {
    if sample.is_finite() {
        sample.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

pub(crate) fn compute_waveform_bars_u32(samples: &[f32], bar_count: usize) -> Vec<u32> {
    if bar_count == 0 {
        return Vec::new();
    }
    if samples.is_empty() {
        return vec![0; bar_count];
    }

    let len = samples.len();
    let mut bars = Vec::with_capacity(bar_count);

    for i in 0..bar_count {
        let start = i * len / bar_count;
        let end = ((i + 1) * len / bar_count).max(start + 1).min(len);
        let slice = &samples[start..end];
        let sum_sq: f32 = slice
            .iter()
            .map(|&s| {
                let v = normalize_f32(s);
                v * v
            })
            .sum();
        let rms = (sum_sq / slice.len() as f32).sqrt();
        let level = if rms < WAVEFORM_NOISE_FLOOR {
            0
        } else {
            ((rms * 3.0).powf(0.6).clamp(0.0, 1.0) * 100.0).round() as u32
        };
        bars.push(level.min(100));
    }

    bars
}

pub(crate) fn encode_16k_mono_pcm16_wav(samples: &[f32]) -> Result<Vec<u8>, AppError> {
    if samples.is_empty() {
        return Err(AppError::IoError("録音された音声データが空です".into()));
    }

    let spec = WavSpec {
        channels: 1,
        sample_rate: TARGET_SAMPLE_RATE,
        bits_per_sample: 16,
        sample_format: HoundSampleFormat::Int,
    };
    let mut cursor = Cursor::new(Vec::with_capacity(44 + samples.len() * 2));
    let mut writer = WavWriter::new(&mut cursor, spec)
        .map_err(|err| AppError::IoError(format!("WAV ヘッダの生成に失敗しました: {err}")))?;

    for &sample in samples {
        let clamped = normalize_f32(sample);
        let quantized = (clamped * f32::from(i16::MAX)).round() as i16;
        writer.write_sample(quantized).map_err(|err| {
            AppError::IoError(format!("WAV サンプルの書き込みに失敗しました: {err}"))
        })?;
    }

    writer
        .finalize()
        .map_err(|err| AppError::IoError(format!("WAV ファイルの確定に失敗しました: {err}")))?;
    Ok(cursor.into_inner())
}

#[derive(Debug, Clone)]
pub(crate) struct DecodedAudio {
    pub samples_16k_mono: Vec<f32>,
    pub duration_ms: u32,
}

#[tracing::instrument(skip_all, fields(input_chars = wav_base64.len(), decoded_bytes = tracing::field::Empty))]
pub(crate) fn decode_base64_wav(wav_base64: &str) -> Result<Vec<u8>, AppError> {
    let trimmed = wav_base64.trim();
    let payload = trimmed
        .split_once(";base64,")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);

    let normalized: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if normalized.is_empty() {
        return Err(AppError::IoError("Base64 WAV payload is empty".into()));
    }

    let bytes = STANDARD
        .decode(normalized.as_bytes())
        .map_err(|err| AppError::IoError(format!("Failed to decode base64 WAV audio: {err}")))?;

    tracing::Span::current().record("decoded_bytes", bytes.len());
    Ok(bytes)
}

#[tracing::instrument(
    skip_all,
    fields(
        wav_bytes = wav_bytes.len(),
        sample_rate = tracing::field::Empty,
        channels = tracing::field::Empty,
        bits_per_sample = tracing::field::Empty,
        output_samples = tracing::field::Empty,
        duration_ms = tracing::field::Empty
    )
)]
pub(crate) fn decode_wav_to_16k_mono(wav_bytes: &[u8]) -> Result<DecodedAudio, AppError> {
    let reader = WavReader::new(Cursor::new(wav_bytes))
        .map_err(|err| AppError::IoError(format!("Invalid WAV audio: {err}")))?;
    let spec = reader.spec();

    if spec.channels == 0 {
        return Err(AppError::IoError("WAV audio reports 0 channels".into()));
    }
    if spec.sample_rate == 0 {
        return Err(AppError::IoError(
            "WAV audio reports 0 Hz sample rate".into(),
        ));
    }

    let span = tracing::Span::current();
    span.record("sample_rate", spec.sample_rate);
    span.record("channels", spec.channels);
    span.record("bits_per_sample", spec.bits_per_sample);

    let normalized = read_normalized_samples(reader, spec)?;
    if normalized.is_empty() {
        return Err(AppError::IoError("WAV audio contains no samples".into()));
    }

    let mono = downmix_to_mono(&normalized, spec.channels as usize);
    let duration_ms = ((mono.len() as u64).saturating_mul(1000) / u64::from(spec.sample_rate))
        .min(u64::from(u32::MAX)) as u32;

    let samples_16k_mono = resample_linear(&mono, spec.sample_rate, TARGET_SAMPLE_RATE);

    span.record("output_samples", samples_16k_mono.len());
    span.record("duration_ms", duration_ms);

    Ok(DecodedAudio {
        samples_16k_mono,
        duration_ms,
    })
}

fn read_normalized_samples<R: std::io::Read>(
    reader: WavReader<R>,
    spec: hound::WavSpec,
) -> Result<Vec<f32>, AppError> {
    match spec.sample_format {
        HoundSampleFormat::Float => {
            if spec.bits_per_sample != 32 {
                return Err(AppError::IoError(format!(
                    "Unsupported float WAV bit depth: {}",
                    spec.bits_per_sample
                )));
            }
            reader
                .into_samples::<f32>()
                .map(|sample| {
                    sample
                        .map(|val| {
                            if val.is_finite() {
                                val.clamp(-1.0, 1.0)
                            } else {
                                0.0
                            }
                        })
                        .map_err(|err| {
                            AppError::IoError(format!("Failed to read WAV sample: {err}"))
                        })
                })
                .collect()
        }
        HoundSampleFormat::Int => {
            if spec.bits_per_sample == 0 || spec.bits_per_sample > 32 {
                return Err(AppError::IoError(format!(
                    "Unsupported integer WAV bit depth: {}",
                    spec.bits_per_sample
                )));
            }
            let scale = (1_i64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .into_samples::<i32>()
                .map(|sample| {
                    sample
                        .map(|val| (val as f32 / scale).clamp(-1.0, 1.0))
                        .map_err(|err| {
                            AppError::IoError(format!("Failed to read WAV sample: {err}"))
                        })
                })
                .collect()
        }
    }
}

fn downmix_to_mono(interleaved: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return interleaved.to_vec();
    }

    let denom = channels as f32;
    let mut mono = Vec::with_capacity(interleaved.len() / channels + 1);
    for frame in interleaved.chunks(channels) {
        let sum: f32 = frame.iter().copied().sum();
        let frame_denom = if frame.len() == channels {
            denom
        } else {
            frame.len() as f32
        };
        mono.push((sum / frame_denom).clamp(-1.0, 1.0));
    }
    mono
}

fn resample_linear(input: &[f32], source_rate: u32, target_rate: u32) -> Vec<f32> {
    if input.is_empty() || source_rate == target_rate {
        return input.to_vec();
    }
    if input.len() == 1 {
        let target_len =
            ((f64::from(target_rate) / f64::from(source_rate)).round() as usize).max(1);
        return vec![input[0]; target_len];
    }

    let out_len = ((input.len() as f64) * f64::from(target_rate) / f64::from(source_rate))
        .round()
        .max(1.0) as usize;
    let step = f64::from(source_rate) / f64::from(target_rate);
    let last_idx = input.len() - 1;

    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src_pos = (i as f64) * step;
        let idx0 = (src_pos.floor() as usize).min(last_idx);
        let idx1 = (idx0 + 1).min(last_idx);
        let frac = (src_pos - idx0 as f64) as f32;
        let interpolated = input[idx0] * (1.0 - frac) + input[idx1] * frac;
        out.push(interpolated.clamp(-1.0, 1.0));
    }
    out
}
