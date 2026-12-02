export const TARGET_SAMPLE_RATE = 16_000;
export const WAV_HEADER_BYTES = 44;

/**
 * Downmix multi-channel PCM buffers into a single mono Float32Array.
 */
export function downmixToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0];

  const length = channels[0].length;
  const mono = new Float32Array(length);
  const scale = 1 / channels.length;

  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels.length; ch += 1) {
      sum += channels[ch][i] ?? 0;
    }
    mono[i] = sum * scale;
  }

  return mono;
}

/**
 * Resample mono Float32 PCM from `sourceSampleRate` to 16kHz via linear interpolation.
 */
export function resampleTo16kMono(samples: Float32Array, sourceSampleRate: number): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  if (sourceSampleRate <= 0) {
    throw new RangeError(`Invalid sourceSampleRate: ${sourceSampleRate}`);
  }
  if (sourceSampleRate === TARGET_SAMPLE_RATE) {
    return new Float32Array(samples);
  }

  const targetLength = Math.max(
    1,
    Math.round((samples.length * TARGET_SAMPLE_RATE) / sourceSampleRate),
  );
  const resampled = new Float32Array(targetLength);
  const ratio = sourceSampleRate / TARGET_SAMPLE_RATE;

  for (let i = 0; i < targetLength; i += 1) {
    const srcPos = i * ratio;
    const lower = Math.floor(srcPos);
    const upper = Math.min(samples.length - 1, lower + 1);
    const frac = srcPos - lower;
    const s0 = samples[lower] ?? 0;
    const s1 = samples[upper] ?? s0;
    resampled[i] = s0 + (s1 - s0) * frac;
  }

  return resampled;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encode mono Float32 PCM into a standard 44-byte RIFF/WAVE 16-bit signed PCM 16kHz mono buffer.
 */
export function encodeWav16kMono(
  samples: Float32Array,
  sourceSampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  const pcm16k = resampleTo16kMono(samples, sourceSampleRate);
  const numSamples = pcm16k.length;
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataByteLength);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, "WAVE");

  // fmt sub-chunk (PCM = 1, mono = 1, 16000Hz, 16-bit)
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);

  // data sub-chunk
  writeAscii(view, 36, "data");
  view.setUint32(40, dataByteLength, true);

  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, pcm16k[i] ?? 0));
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(WAV_HEADER_BYTES + i * 2, int16, true);
  }

  return new Uint8Array(buffer);
}

/**
 * Convert raw bytes to base64 without requiring Node's global Buffer.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export function encodePcmToWavBase64(
  samples: Float32Array,
  sourceSampleRate = TARGET_SAMPLE_RATE,
): string {
  const wavBytes = encodeWav16kMono(samples, sourceSampleRate);
  return uint8ArrayToBase64(wavBytes);
}

/**
 * Build a concise initial_prompt hint for local speech recognition containing the active file
 * and visible symbol names so Japanese/English mixed technical speech is recognized accurately.
 */
export function buildInitialPrompt(
  activeFilePath?: string | null,
  activeSymbols?: readonly string[],
): string | null {
  const tokens: string[] = [];
  if (activeFilePath?.trim()) {
    tokens.push(activeFilePath.trim());
    const baseName = activeFilePath.trim().split("/").pop();
    if (baseName && baseName !== activeFilePath.trim()) {
      tokens.push(baseName);
    }
  }
  if (activeSymbols) {
    for (const sym of activeSymbols) {
      const trimmed = sym.trim();
      if (trimmed && !tokens.includes(trimmed)) {
        tokens.push(trimmed);
      }
      if (tokens.length >= 16) break;
    }
  }
  if (tokens.length === 0) return null;
  return `Code review context: ${tokens.join(", ")}`;
}
