import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CodeAnchor, VoiceModelStatus } from "../../generated/bindings";
import { VoiceDock } from "./VoiceDock";
import {
  clampProgressPct,
  computeWaveformBars,
  formatVoiceAnchorChip,
  formatVoiceProviderChip,
  getNextPhaseOnToggleRecord,
} from "./voiceModel";
import {
  buildInitialPrompt,
  downmixToMono,
  encodePcmToWavBase64,
  encodeWav16kMono,
  resampleTo16kMono,
  TARGET_SAMPLE_RATE,
  WAV_HEADER_BYTES,
} from "./wavEncoder";

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

describe("wavEncoder: 16kHz mono PCM WAV & initial_prompt", () => {
  it("writes a valid 44-byte RIFF/WAVE 16kHz mono PCM16 header and resamples 48kHz to 16kHz", () => {
    const durationSec = 1;
    const sourceSampleRate = 48_000;
    const input = new Float32Array(sourceSampleRate * durationSec);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = Math.sin((2 * Math.PI * 440 * i) / sourceSampleRate) * 0.5;
    }

    const resampled = resampleTo16kMono(input, sourceSampleRate);
    expect(resampled.length).toBe(TARGET_SAMPLE_RATE * durationSec);

    const wavBytes = encodeWav16kMono(input, sourceSampleRate);
    const expectedDataBytes = TARGET_SAMPLE_RATE * 2;
    expect(wavBytes.byteLength).toBe(WAV_HEADER_BYTES + expectedDataBytes);

    const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
    expect(readAscii(wavBytes, 0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + expectedDataBytes);
    expect(readAscii(wavBytes, 8, 4)).toBe("WAVE");
    expect(readAscii(wavBytes, 12, 4)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16); // PCM chunk size
    expect(view.getUint16(20, true)).toBe(1); // PCM format
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000); // sample rate
    expect(view.getUint32(28, true)).toBe(32_000); // byte rate
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
    expect(readAscii(wavBytes, 36, 4)).toBe("data");
    expect(view.getUint32(40, true)).toBe(expectedDataBytes);

    // Base64 roundtrip check
    const base64 = encodePcmToWavBase64(input, sourceSampleRate);
    expect(base64.startsWith("UklGR")).toBe(true); // "RIFF" in base64
  });

  it("downmixes stereo channels to mono and builds Whisper initial_prompt hints", () => {
    const left = new Float32Array([0.6, -0.4]);
    const right = new Float32Array([0.2, -0.8]);
    const mono = downmixToMono([left, right]);
    expect(mono[0]).toBeCloseTo(0.4, 5);
    expect(mono[1]).toBeCloseTo(-0.6, 5);

    expect(buildInitialPrompt(null)).toBeNull();
    expect(
      buildInitialPrompt("src/diff-engine/fullFileRenderer.ts", [
        "computeWordDiff",
        "buildSplitRow",
      ]),
    ).toBe(
      "Code review context: src/diff-engine/fullFileRenderer.ts, fullFileRenderer.ts, computeWordDiff, buildSplitRow",
    );
  });
});

describe("voiceModel & VoiceDock state transitions and rendering", () => {
  it("computes waveform bars, progress clamping, and state transitions cleanly", () => {
    const bins = new Uint8Array(32).fill(105);
    const bars = computeWaveformBars(bins, 16);
    expect(bars).toHaveLength(16);
    expect(bars[0]).toBeCloseTo(0.5, 2);

    expect(clampProgressPct(-5)).toBe(0);
    expect(clampProgressPct(42.6)).toBe(43);
    expect(clampProgressPct(140)).toBe(100);

    expect(getNextPhaseOnToggleRecord("idle")).toBe("recording");
    expect(getNextPhaseOnToggleRecord("error")).toBe("recording");
    expect(getNextPhaseOnToggleRecord("recording")).toBe("transcribing");
    expect(getNextPhaseOnToggleRecord("transcribing")).toBe("transcribing");

    const anchor: CodeAnchor = {
      file_path: "src/diff-engine/fullFileRenderer.ts",
      start_line: 48,
      end_line: 52,
    };
    expect(formatVoiceAnchorChip(anchor)).toBe("L48–L52");
    expect(formatVoiceProviderChip("agy", "Pro", "high")).toBe("Gemini · Pro · High");
  });

  it("renders VoiceDock across idle, recording, transcribing, downloading, and text-input states", () => {
    const anchor: CodeAnchor = {
      file_path: "src/diff-engine/fullFileRenderer.ts",
      start_line: 48,
      end_line: 52,
    };

    const listeningHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        selectedAnchor: anchor,
        initialPhase: "recording",
        initialModelStatus: {
          model_id: "ggml-large-v3-turbo-q5_0",
          state: "ready",
          model_path: "/models/whisper.bin",
          downloaded_bytes: 100,
          total_bytes: 100,
          progress_pct: 100,
          message: null,
        },
        onSubmitQuestion: vi.fn(),
      }),
    );

    expect(listeningHtml).toContain('data-testid="voice-dock-pill"');
    expect(listeningHtml).toContain('data-testid="voice-waveform"');
    expect(listeningHtml).toContain("Listening...");
    expect(listeningHtml).toContain("L48–L52");
    expect(listeningHtml).toContain("Gemini · Pro · High");
    expect(listeningHtml).toContain('aria-pressed="true"');

    const transcribingHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "claude",
        modelId: "Sonnet 4.5",
        effort: "medium",
        initialPhase: "transcribing",
      }),
    );
    expect(transcribingHtml).toContain("Transcribing...");
    expect(transcribingHtml).toContain("Claude · Sonnet 4.5 · Med");

    const downloadingStatus: VoiceModelStatus = {
      model_id: "ggml-large-v3-turbo-q5_0",
      state: "downloading",
      model_path: null,
      downloaded_bytes: 42,
      total_bytes: 100,
      progress_pct: 42,
      message: null,
    };
    const downloadingHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "agy",
        effort: "high",
        initialModelStatus: downloadingStatus,
        initialTextInputOpen: true,
      }),
    );
    expect(downloadingHtml).toContain('data-testid="voice-model-downloading"');
    expect(downloadingHtml).toContain("Whisper DL 42%");
    expect(downloadingHtml).toContain("width:42%");
    expect(downloadingHtml).toContain('data-testid="voice-text-fallback"');

    const notDownloadedHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "codex",
        effort: "xhigh",
      }),
    );
    expect(notDownloadedHtml).toContain("Prepare Whisper");
    expect(notDownloadedHtml).toContain("Codex · XHigh");
  });
});
