use std::io::Cursor;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use hound::{SampleFormat, WavReader};

use crate::contracts::AppError;

pub(crate) const TARGET_SAMPLE_RATE: u32 = 16_000;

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
        SampleFormat::Float => {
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
        SampleFormat::Int => {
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
