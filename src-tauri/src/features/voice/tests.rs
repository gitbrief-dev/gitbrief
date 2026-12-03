use std::io::{Cursor, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hound::{SampleFormat, WavSpec, WavWriter};

use crate::contracts::{
    AppError, TranscriptionResult, VoiceModelState, VoiceModelStatus, VoiceWaveformPayload,
};

use super::audio::{
    compute_waveform_bars_u32, decode_base64_wav, decode_wav_to_16k_mono,
    encode_16k_mono_pcm16_wav, CapturedRecording, OpenedCaptureDevice, StreamingResampler,
    VoiceRecorderManager, VOICE_WAVEFORM_BAR_COUNT,
};
use super::model::{
    inspect_disk_status, make_downloading_status, part_file_path, DownloadCoordinator,
};
use super::whisper::{
    analyze_audio_energy, append_segment_text, choose_inference_threads, compute_inference_timeout,
    filter_segment_text, is_effectively_silent_or_too_short, sanitize_initial_prompt,
};
use super::{
    transcribe_captured_with_adapter, transcribe_with_adapter, VoiceAdapter, WhisperVoiceAdapter,
};

mod tempfile {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    pub struct TempDir(PathBuf);

    impl TempDir {
        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub fn tempdir() -> std::io::Result<TempDir> {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("gitbrief-voice-test-{}-{id}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        Ok(TempDir(dir))
    }
}

fn encode_i16_wav(sample_rate: u32, channels: u16, frames: &[[i16; 2]]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    let spec = WavSpec {
        channels,
        sample_rate,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut writer = WavWriter::new(&mut cursor, spec).expect("wav writer");
    for frame in frames {
        for &sample in frame.iter().take(channels as usize) {
            writer.write_sample(sample).expect("write i16 sample");
        }
    }
    writer.finalize().expect("finalize wav");
    cursor.into_inner()
}

fn encode_i32_mono_wav(sample_rate: u32, samples: &[i32]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 32,
        sample_format: SampleFormat::Int,
    };
    let mut writer = WavWriter::new(&mut cursor, spec).expect("wav writer");
    for &sample in samples {
        writer.write_sample(sample).expect("write i32 sample");
    }
    writer.finalize().expect("finalize wav");
    cursor.into_inner()
}

fn encode_f32_mono_wav(sample_rate: u32, samples: &[f32]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    let spec = WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 32,
        sample_format: SampleFormat::Float,
    };
    let mut writer = WavWriter::new(&mut cursor, spec).expect("wav writer");
    for &sample in samples {
        writer.write_sample(sample).expect("write f32 sample");
    }
    writer.finalize().expect("finalize wav");
    cursor.into_inner()
}

struct MockVoiceAdapter {
    captured_prompt: Arc<Mutex<Option<String>>>,
    captured_len: Arc<Mutex<usize>>,
}

impl MockVoiceAdapter {
    fn new() -> Self {
        Self {
            captured_prompt: Arc::new(Mutex::new(None)),
            captured_len: Arc::new(Mutex::new(0)),
        }
    }
}

impl VoiceAdapter for MockVoiceAdapter {
    fn transcribe_wav_bytes(
        &self,
        wav_bytes: &[u8],
        initial_prompt: Option<&str>,
    ) -> Result<TranscriptionResult, AppError> {
        *self.captured_len.lock().expect("lock") = wav_bytes.len();
        *self.captured_prompt.lock().expect("lock") = initial_prompt.map(str::to_string);
        let decoded = decode_wav_to_16k_mono(wav_bytes)?;
        Ok(TranscriptionResult {
            text: "get_module_diff のキャッシュ処理を確認して".to_string(),
            language: Some("ja".to_string()),
            duration_ms: decoded.duration_ms,
        })
    }
}

#[test]
fn decodes_and_resamples_stereo_i16_48khz_wav_to_16khz_mono() {
    // 1 second of 48kHz stereo: L=+16384 (0.5), R=0 => mono average = 0.25
    let frames = vec![[16_384_i16, 0_i16]; 48_000];
    let wav = encode_i16_wav(48_000, 2, &frames);

    let decoded = decode_wav_to_16k_mono(&wav).expect("decode stereo i16");
    assert_eq!(decoded.duration_ms, 1000);
    assert_eq!(decoded.samples_16k_mono.len(), 16_000);
    assert!((decoded.samples_16k_mono[0] - 0.25).abs() < 0.01);
    assert!((decoded.samples_16k_mono[8_000] - 0.25).abs() < 0.01);
}

#[test]
fn decodes_and_resamples_mono_i32_44100hz_wav_to_16khz() {
    let half_scale = 1_i32 << 30; // 0.5 normalized
    let samples = vec![half_scale; 44_100];
    let wav = encode_i32_mono_wav(44_100, &samples);

    let decoded = decode_wav_to_16k_mono(&wav).expect("decode i32 44.1k");
    assert_eq!(decoded.duration_ms, 1000);
    assert_eq!(decoded.samples_16k_mono.len(), 16_000);
    assert!((decoded.samples_16k_mono[100] - 0.5).abs() < 0.01);
}

#[test]
fn decodes_f32_16khz_wav_and_clamps_out_of_range_samples() {
    let samples = vec![0.25_f32, 1.8_f32, -2.5_f32, f32::NAN];
    let wav = encode_f32_mono_wav(16_000, &samples);

    let decoded = decode_wav_to_16k_mono(&wav).expect("decode f32");
    assert_eq!(decoded.samples_16k_mono, vec![0.25, 1.0, -1.0, 0.0]);
}

#[test]
fn decodes_base64_wav_with_or_without_data_url_prefix() {
    let wav = encode_f32_mono_wav(16_000, &[0.1, -0.1, 0.0, 0.2]);
    let raw_b64 = STANDARD.encode(&wav);
    let data_url = format!("data:audio/wav;base64,{raw_b64}");

    assert_eq!(decode_base64_wav(&raw_b64).expect("raw b64"), wav);
    assert_eq!(decode_base64_wav(&data_url).expect("data url b64"), wav);
    assert!(decode_base64_wav("   ").is_err());
    assert!(decode_wav_to_16k_mono(b"not a wav").is_err());
}

#[test]
fn mock_voice_adapter_receives_wav_and_initial_prompt() {
    let wav = encode_f32_mono_wav(16_000, &vec![0.0_f32; 8_000]);
    let adapter = MockVoiceAdapter::new();
    let result = transcribe_with_adapter(&adapter, &wav, Some("get_module_diff, FullFileDiff"))
        .expect("transcribe via mock adapter");

    assert_eq!(result.duration_ms, 500);
    assert_eq!(result.language.as_deref(), Some("ja"));
    assert_eq!(*adapter.captured_len.lock().expect("lock"), wav.len());
    assert_eq!(
        adapter.captured_prompt.lock().expect("lock").as_deref(),
        Some("get_module_diff, FullFileDiff")
    );
}

#[test]
fn whisper_adapter_returns_error_for_missing_model_and_sanitizes_prompt() {
    let wav = encode_f32_mono_wav(16_000, &vec![0.0_f32; 1_600]);
    let adapter = WhisperVoiceAdapter::new(PathBuf::from("/nonexistent/whisper-model.bin"));
    let err = adapter
        .transcribe_wav_bytes(&wav, Some("auth.rs"))
        .expect_err("missing model should return error");
    assert!(matches!(err, AppError::IoError(_)));

    assert_eq!(
        sanitize_initial_prompt(Some("  foo\0bar  ")).as_deref(),
        Some("foobar")
    );
    assert_eq!(sanitize_initial_prompt(Some("  \0  ")), None);
    assert_eq!(sanitize_initial_prompt(None), None);
}

#[test]
fn download_coordinator_streams_part_file_renames_and_deduplicates() {
    let dir = tempfile::tempdir().expect("temp dir");
    let model_path = dir
        .path()
        .join("models/whisper/ggml-large-v3-turbo-q5_0.bin");
    let payload = vec![0xAB_u8; 256 * 1024];

    let coordinator = Arc::new(DownloadCoordinator::new());
    let initial = coordinator.inspect_status(&model_path);
    assert_eq!(initial.state, VoiceModelState::NotDownloaded);

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
    let addr = listener.local_addr().expect("local addr");
    let request_count = Arc::new(AtomicUsize::new(0));
    let request_count_srv = Arc::clone(&request_count);
    let payload_srv = payload.clone();

    let server = thread::spawn(move || {
        // Serve at most one request; if duplicate download occurred this would still count it.
        for stream in listener.incoming().take(1) {
            let mut stream = stream.expect("accept");
            let mut req_buf = [0_u8; 1024];
            let _ = stream.read(&mut req_buf);
            request_count_srv.fetch_add(1, Ordering::SeqCst);

            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                payload_srv.len()
            );
            stream.write_all(header.as_bytes()).expect("write header");
            stream.write_all(&payload_srv).expect("write body");
            stream.flush().expect("flush");
        }
    });

    let url = format!("http://{addr}/model.bin");
    let events_a: Arc<Mutex<Vec<VoiceModelStatus>>> = Arc::new(Mutex::new(Vec::new()));
    let events_b: Arc<Mutex<Vec<VoiceModelStatus>>> = Arc::new(Mutex::new(Vec::new()));

    let coord_a = Arc::clone(&coordinator);
    let path_a = model_path.clone();
    let url_a = url.clone();
    let rec_a = Arc::clone(&events_a);
    let handle_a = thread::spawn(move || {
        coord_a.prepare_model_from_url(&path_a, &url_a, |status| {
            rec_a.lock().expect("lock").push(status.clone());
        })
    });

    let coord_b = Arc::clone(&coordinator);
    let path_b = model_path.clone();
    let url_b = url.clone();
    let rec_b = Arc::clone(&events_b);
    let handle_b = thread::spawn(move || {
        coord_b.prepare_model_from_url(&path_b, &url_b, |status| {
            rec_b.lock().expect("lock").push(status.clone());
        })
    });

    let res_a = handle_a.join().expect("join a").expect("prepare a");
    let res_b = handle_b.join().expect("join b").expect("prepare b");
    server.join().expect("join server");

    assert_eq!(request_count.load(Ordering::SeqCst), 1);
    assert_eq!(res_a.state, VoiceModelState::Ready);
    assert_eq!(res_b.state, VoiceModelState::Ready);
    assert_eq!(res_a.progress_pct, 100);
    assert!(model_path.is_file());
    assert!(!part_file_path(&model_path).exists());
    assert_eq!(
        std::fs::read(&model_path).expect("read model").len(),
        payload.len()
    );

    let recorded_a = events_a.lock().expect("lock");
    let recorded_b = events_b.lock().expect("lock");
    assert!(recorded_a
        .iter()
        .chain(recorded_b.iter())
        .any(|ev| ev.state == VoiceModelState::Downloading));
    assert_eq!(
        recorded_a.last().expect("last event a").state,
        VoiceModelState::Ready
    );
    assert_eq!(
        recorded_b.last().expect("last event b").state,
        VoiceModelState::Ready
    );
    assert_eq!(
        coordinator.inspect_status(&model_path).state,
        VoiceModelState::Ready
    );
}

#[test]
fn streaming_resampler_matches_batch_48khz_stereo_across_uneven_chunks() {
    let mut frames = Vec::with_capacity(48_000);
    let mut interleaved = Vec::with_capacity(48_000 * 2);
    for i in 0..48_000_usize {
        let phase = (i as f32) * 2.0 * std::f32::consts::PI * 440.0 / 48_000.0;
        let sample_val = (phase.sin() * 0.5).clamp(-1.0, 1.0);
        let q = (sample_val * f32::from(i16::MAX)).round() as i16;
        frames.push([q, 0]);
        interleaved.push(f32::from(q) / 32768.0);
        interleaved.push(0.0);
    }

    let wav = encode_i16_wav(48_000, 2, &frames);
    let batch = decode_wav_to_16k_mono(&wav).expect("batch decode");

    let mut resampler = StreamingResampler::new(48_000, 2);
    let mut streamed = Vec::new();
    // Use an odd chunk size (333 floats) to verify partial stereo frames carry across boundaries.
    for chunk in interleaved.chunks(333) {
        streamed.extend_from_slice(&resampler.push_interleaved(chunk));
    }
    streamed.extend_from_slice(&resampler.finish());

    assert_eq!(streamed.len(), batch.samples_16k_mono.len());
    for (idx, (a, b)) in streamed
        .iter()
        .zip(batch.samples_16k_mono.iter())
        .enumerate()
    {
        assert!(
            (a - b).abs() < 1e-4,
            "sample mismatch at {idx}: streamed={a}, batch={b}"
        );
    }
}

#[test]
fn compute_waveform_bars_returns_16_bounded_bars_and_reflects_energy() {
    let silence = vec![0.0_f32; 1_600];
    let silent_bars = compute_waveform_bars_u32(&silence, VOICE_WAVEFORM_BAR_COUNT);
    assert_eq!(silent_bars.len(), 16);
    assert!(silent_bars.iter().all(|&b| b == 0));

    let empty_bars = compute_waveform_bars_u32(&[], VOICE_WAVEFORM_BAR_COUNT);
    assert_eq!(empty_bars, vec![0; 16]);

    let short_bars = compute_waveform_bars_u32(&[0.2, -0.4, 0.1], VOICE_WAVEFORM_BAR_COUNT);
    assert_eq!(short_bars.len(), 16);
    assert!(short_bars.iter().all(|&b| b <= 100));

    // Left half quiet, right half loud -> right bars must exceed left bars.
    let mut mixed = vec![0.02_f32; 800];
    mixed.extend(vec![0.45_f32; 800]);
    let mixed_bars = compute_waveform_bars_u32(&mixed, VOICE_WAVEFORM_BAR_COUNT);
    assert_eq!(mixed_bars.len(), 16);
    assert!(mixed_bars.iter().all(|&b| b <= 100));
    assert!(mixed_bars[12] > mixed_bars[2]);
    assert_eq!(mixed_bars[12], 100);
}

#[test]
fn encode_16k_mono_pcm16_wav_roundtrips_and_transcribes_with_adapter() {
    let samples = vec![0.25_f32; 16_000];
    let wav_bytes = encode_16k_mono_pcm16_wav(&samples).expect("encode wav");
    let decoded = decode_wav_to_16k_mono(&wav_bytes).expect("decode encoded wav");
    assert_eq!(decoded.duration_ms, 1_000);
    assert_eq!(decoded.samples_16k_mono.len(), 16_000);
    assert!((decoded.samples_16k_mono[100] - 0.25).abs() < 0.002);

    let captured = CapturedRecording {
        samples_16k_mono: samples,
        duration_ms: 1_000,
    };
    let adapter = MockVoiceAdapter::new();
    let result =
        transcribe_captured_with_adapter(&adapter, &captured, &wav_bytes, Some("VoiceDock"))
            .expect("transcribe captured");
    assert_eq!(result.duration_ms, 1_000);
    assert_eq!(
        adapter.captured_prompt.lock().expect("lock").as_deref(),
        Some("VoiceDock")
    );

    assert!(encode_16k_mono_pcm16_wav(&[]).is_err());
}

#[test]
fn recorder_manager_enforces_guards_emits_waveform_and_cleans_up() {
    let manager = VoiceRecorderManager::new();

    // Device error leaves recorder idle so subsequent starts work.
    let err = manager
        .start_recording_with_backend(
            |_, _| {
                Err(AppError::IoError(
                    "利用可能なマイク入力デバイスが見つかりません".into(),
                ))
            },
            |_| {},
        )
        .expect_err("missing device should fail");
    assert!(!err.to_string().to_lowercase().contains("whisper"));

    let waveforms: Arc<Mutex<Vec<VoiceWaveformPayload>>> = Arc::new(Mutex::new(Vec::new()));
    let waveforms_cb = Arc::clone(&waveforms);

    let started = manager
        .start_recording_with_backend(
            |shared_samples, _| {
                if let Ok(mut guard) = shared_samples.lock() {
                    // Feed 48kHz stereo frames (~50ms) so waveform bars are non-zero.
                    guard.extend(std::iter::repeat_n(0.25_f32, 4_800));
                }
                Ok(OpenedCaptureDevice {
                    device_name: Some("Mock Built-in Mic".to_string()),
                    sample_rate: 48_000,
                    channels: 2,
                    stream_guard: Box::new(()),
                })
            },
            move |payload| {
                waveforms_cb.lock().expect("lock").push(payload.clone());
            },
        )
        .expect("start recording");

    assert_eq!(started.sample_rate, 48_000);
    assert_eq!(started.channels, 2);

    // Duplicate start must be rejected while recording is active.
    let dup = manager
        .start_recording_with_backend(|_, _| unreachable!("should not open backend"), |_| {})
        .expect_err("duplicate start rejected");
    assert!(matches!(dup, AppError::IoError(_)));

    // Unknown recording ID must be rejected without killing active recording.
    assert!(manager.stop_recording("unknown-id").is_err());

    // Wait long enough for at least one ~70ms waveform emission.
    thread::sleep(Duration::from_millis(180));

    let captured = manager
        .stop_recording(&started.recording_id)
        .expect("stop recording");
    assert!(!captured.samples_16k_mono.is_empty());

    let emitted = waveforms.lock().expect("lock");
    assert!(
        !emitted.is_empty(),
        "expected at least one waveform payload"
    );
    for payload in emitted.iter() {
        assert_eq!(payload.recording_id, started.recording_id);
        assert_eq!(payload.bars.len(), 16);
        assert!(payload.bars.iter().all(|&b| b <= 100));
    }
    drop(emitted);

    // Cancel cleans up a fresh session and allows restarting again.
    let started2 = manager
        .start_recording_with_backend(
            |shared_samples, _| {
                if let Ok(mut guard) = shared_samples.lock() {
                    guard.extend(std::iter::repeat_n(0.1_f32, 1_600));
                }
                Ok(OpenedCaptureDevice {
                    device_name: None,
                    sample_rate: 16_000,
                    channels: 1,
                    stream_guard: Box::new(()),
                })
            },
            |_| {},
        )
        .expect("restart after stop");
    manager
        .cancel_recording(Some(&started2.recording_id))
        .expect("cancel recording");
    // Idempotent cancel after already stopped
    manager
        .cancel_recording(Some(&started2.recording_id))
        .expect("idempotent cancel");
}

#[test]
fn download_coordinator_singleflight_shares_failure_and_allows_retry() {
    let dir = tempfile::tempdir().expect("temp dir");
    let model_path = dir.path().join("models/voice/retry-model.bin");
    let coordinator = Arc::new(DownloadCoordinator::new());

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let addr = listener.local_addr().expect("addr");
    let request_count = Arc::new(AtomicUsize::new(0));
    let req_srv = Arc::clone(&request_count);

    let server = thread::spawn(move || {
        // Request 1 returns HTTP 500; Request 2 returns valid payload.
        for (idx, stream) in listener.incoming().take(2).enumerate() {
            let mut stream = stream.expect("accept");
            let mut buf = [0_u8; 512];
            let _ = stream.read(&mut buf);
            req_srv.fetch_add(1, Ordering::SeqCst);
            if idx == 0 {
                // Delay slightly so second caller joins inflight singleflight.
                thread::sleep(Duration::from_millis(80));
                let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            } else {
                let body = vec![0xCD_u8; 1024];
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(hdr.as_bytes());
                let _ = stream.write_all(&body);
            }
            let _ = stream.flush();
        }
    });

    let url = format!("http://{addr}/model.bin");
    let c1 = Arc::clone(&coordinator);
    let p1 = model_path.clone();
    let u1 = url.clone();
    let h1 = thread::spawn(move || c1.prepare_model_from_url(&p1, &u1, |_| {}));

    thread::sleep(Duration::from_millis(15));
    let c2 = Arc::clone(&coordinator);
    let p2 = model_path.clone();
    let u2 = url.clone();
    let h2 = thread::spawn(move || c2.prepare_model_from_url(&p2, &u2, |_| {}));

    assert!(h1.join().expect("join 1").is_err());
    assert!(h2.join().expect("join 2").is_err());
    assert_eq!(request_count.load(Ordering::SeqCst), 1);

    let retry = coordinator
        .prepare_model_from_url(&model_path, &url, |_| {})
        .expect("retry should succeed");
    assert_eq!(retry.state, VoiceModelState::Ready);
    assert_eq!(request_count.load(Ordering::SeqCst), 2);
    server.join().expect("server");
}

#[test]
fn user_facing_voice_messages_never_mention_whisper() {
    let dir = tempfile::tempdir().expect("temp dir");
    let missing_path = dir.path().join("missing.bin");
    let not_downloaded = inspect_disk_status(&missing_path);
    let downloading_known = make_downloading_status(&missing_path, 42, 100);
    let downloading_unknown = make_downloading_status(&missing_path, 42, 0);

    let existing_path = dir.path().join("ready.bin");
    std::fs::write(&existing_path, b"dummy").expect("write dummy");
    let ready = inspect_disk_status(&existing_path);

    for status in [
        &not_downloaded,
        &downloading_known,
        &downloading_unknown,
        &ready,
    ] {
        if let Some(msg) = &status.message {
            assert!(
                !msg.to_lowercase().contains("whisper"),
                "status message leaked internal engine name: {msg}"
            );
        }
    }

    let missing_err = WhisperVoiceAdapter::new(missing_path)
        .transcribe_wav_bytes(&encode_f32_mono_wav(16_000, &[0.1; 1600]), None)
        .expect_err("missing model err");
    assert!(
        !missing_err.to_string().to_lowercase().contains("whisper"),
        "error leaked internal engine name: {missing_err}"
    );

    // Inspect user-facing string lines in model.rs and mod.rs (excluding URL, internal path segment `.join("whisper")`, and type `WhisperVoiceAdapter`).
    for (file_name, source) in [
        ("model.rs", include_str!("model.rs")),
        ("mod.rs", include_str!("mod.rs")),
        ("audio.rs", include_str!("audio.rs")),
    ] {
        for (line_idx, line) in source.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with("//")
                || trimmed.starts_with("pub use ")
                || trimmed.starts_with("mod ")
                || trimmed.contains("huggingface.co")
                || trimmed.contains(".join(\"whisper\")")
                || trimmed.contains("WhisperVoiceAdapter")
                || trimmed.contains("whisper_rs")
            {
                continue;
            }
            assert!(
                !trimmed.to_lowercase().contains("whisper"),
                "{file_name}:{} still mentions Whisper: {trimmed}",
                line_idx + 1
            );
        }
    }
}

#[test]
fn silence_and_short_audio_short_circuit_safely_before_model_load() {
    let dir = tempfile::tempdir().expect("temp dir");
    // Dummy non-empty file: if silence/short-circuit fails and tries to load ggml, it would error.
    let dummy_model = dir.path().join("dummy-model.bin");
    std::fs::write(&dummy_model, b"not-a-real-ggml-binary").expect("write dummy model");
    let adapter = WhisperVoiceAdapter::new(dummy_model);

    // 1. Complete 4.5s silence (72,353 samples @ 16kHz) returns empty transcript cleanly.
    let silent_wav = encode_f32_mono_wav(16_000, &vec![0.0_f32; 72_353]);
    let silent_res = adapter
        .transcribe_wav_bytes(&silent_wav, Some("Code review context: example.rs"))
        .expect("silence should short-circuit without loading model");
    assert_eq!(silent_res.text, "");
    assert_eq!(silent_res.language, None);
    assert_eq!(silent_res.duration_ms, 4522);

    // 2. Ultra-short 50ms burst (< 120ms threshold) also short-circuits cleanly.
    let short_burst = vec![0.4_f32; 800];
    let short_wav = encode_f32_mono_wav(16_000, &short_burst);
    let short_res = adapter
        .transcribe_wav_bytes(&short_wav, None)
        .expect("ultra-short clip should short-circuit");
    assert_eq!(short_res.text, "");
    assert_eq!(short_res.duration_ms, 50);

    // 3. Audible speech-level signal is NOT classified as silent.
    let audible = vec![0.15_f32; 8_000]; // 500ms
    let energy = analyze_audio_energy(&audible);
    assert!(energy.rms > 0.1);
    assert!(energy.peak > 0.1);
    assert!(!is_effectively_silent_or_too_short(&audible, 500));
}

#[test]
fn inference_safeguards_tune_threads_timeout_and_filter_non_speech_segments() {
    assert_eq!(choose_inference_threads(1), 1);
    assert_eq!(choose_inference_threads(2), 1);
    assert_eq!(choose_inference_threads(4), 2);
    assert_eq!(choose_inference_threads(8), 4);
    assert_eq!(choose_inference_threads(16), 6);

    assert_eq!(compute_inference_timeout(1_000), Duration::from_secs(45));
    assert_eq!(compute_inference_timeout(20_000), Duration::from_secs(60));
    assert_eq!(compute_inference_timeout(40_000), Duration::from_secs(90));

    // High no_speech_probability segments are dropped.
    assert_eq!(
        filter_segment_text("ご視聴ありがとうございました", 0.92),
        None
    );
    assert_eq!(
        filter_segment_text("普通の日本語テキスト", 0.2),
        Some("普通の日本語テキスト")
    );

    // Non-speech annotations (coughs, blank audio, music, punctuation-only) are dropped.
    for non_speech in [
        "",
        "   ",
        "...",
        "♪",
        "[BLANK_AUDIO]",
        "[咳]",
        "(咳払い)",
        "（咳払い）",
        "[cough]",
        "(coughing)",
        "[音楽]",
        "*sigh*",
    ] {
        assert_eq!(
            filter_segment_text(non_speech, 0.1),
            None,
            "expected non-speech marker to be filtered: {non_speech}"
        );
    }

    // Technical code review utterances containing brackets/parentheses are preserved.
    assert_eq!(
        filter_segment_text("配列 [0] と関数 (foo) の境界を確認して", 0.15),
        Some("配列 [0] と関数 (foo) の境界を確認して")
    );

    let mut ja = String::new();
    append_segment_text(&mut ja, "この差分を確認");
    append_segment_text(&mut ja, "してください");
    assert_eq!(ja, "この差分を確認してください");

    let mut en = String::new();
    append_segment_text(&mut en, "check");
    append_segment_text(&mut en, "bounds");
    assert_eq!(en, "check bounds");
}

#[test]
#[ignore = "requires locally downloaded speech recognition model in user app data directory"]
fn real_model_handles_cough_like_burst_without_crashing() {
    let Some(data_dir) = dirs::data_local_dir() else {
        return;
    };
    let model_path = data_dir
        .join("dev.gitbrief.app")
        .join("models")
        .join("whisper")
        .join(super::model::VOICE_MODEL_FILENAME);
    if !model_path.is_file() {
        return;
    }

    // Synthesize a 4.5s clip with a short broadband cough-like transient burst in the middle.
    let mut samples = vec![0.0_f32; 72_353];
    let mut state: u32 = 0x1234_5678;
    for (idx, slot) in samples.iter_mut().enumerate().take(28_000).skip(24_000) {
        // Simple deterministic xorshift noise shaped with a fast attack / exponential decay envelope.
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        let white = ((state as f32) / (u32::MAX as f32)) * 2.0 - 1.0;
        let t = (idx - 24_000) as f32 / 4_000.0;
        let env = (t * 8.0).min(1.0) * (-t * 4.5).exp();
        *slot = (white * env * 0.65).clamp(-1.0, 1.0);
    }

    let wav = encode_f32_mono_wav(16_000, &samples);
    let adapter = WhisperVoiceAdapter::new(model_path);
    match adapter.transcribe_wav_bytes(
        &wav,
        Some("Code review context: src/features/voice/whisper.rs, whisper.rs"),
    ) {
        Ok(result) => {
            assert_eq!(result.duration_ms, 4522);
        }
        Err(AppError::IoError(msg)) => {
            assert!(
                msg.contains("タイムアウト"),
                "unexpected inference error on cough-like audio: {msg}"
            );
            assert!(!msg.to_lowercase().contains("whisper"));
        }
        Err(other) => panic!("unexpected non-timeout error on cough-like audio: {other}"),
    }
    // Clean up cached context so test process exits cleanly.
    let _ = WhisperVoiceAdapter::release_cached_context();
}
