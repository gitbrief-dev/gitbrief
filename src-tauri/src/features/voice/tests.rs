use std::io::{Cursor, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hound::{SampleFormat, WavSpec, WavWriter};

use crate::contracts::{AppError, TranscriptionResult, VoiceModelState, VoiceModelStatus};

use super::audio::{decode_base64_wav, decode_wav_to_16k_mono};
use super::model::{part_file_path, DownloadCoordinator};
use super::whisper::sanitize_initial_prompt;
use super::{transcribe_with_adapter, VoiceAdapter, WhisperVoiceAdapter};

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
    let events: Arc<Mutex<Vec<VoiceModelStatus>>> = Arc::new(Mutex::new(Vec::new()));

    let coord_a = Arc::clone(&coordinator);
    let path_a = model_path.clone();
    let url_a = url.clone();
    let events_a = Arc::clone(&events);
    let handle_a = thread::spawn(move || {
        coord_a.prepare_model_from_url(&path_a, &url_a, |status| {
            events_a.lock().expect("lock").push(status.clone());
        })
    });

    let coord_b = Arc::clone(&coordinator);
    let path_b = model_path.clone();
    let url_b = url.clone();
    let handle_b = thread::spawn(move || coord_b.prepare_model_from_url(&path_b, &url_b, |_| {}));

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

    let recorded_events = events.lock().expect("lock");
    assert!(recorded_events
        .iter()
        .any(|ev| ev.state == VoiceModelState::Downloading));
    assert_eq!(
        recorded_events.last().expect("last event").state,
        VoiceModelState::Ready
    );
    assert_eq!(
        coordinator.inspect_status(&model_path).state,
        VoiceModelState::Ready
    );
}
