import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CodeAnchor,
  commands,
  type GhContextItem,
  type RefineVoiceDraftRequest,
  type RefineVoiceDraftResult,
  type TranscriptionResult_Serialize,
  type VoiceModelStatus,
  type VoiceRecordingStartResult_Serialize,
  type WorkingTreeStatus,
} from "../../generated/bindings";
import { PrCompletionModal } from "../briefing/PrCompletionModal";
import { WorkingTreePanel } from "../diff/WorkingTreePanel";
import {
  buildRefineVoiceDraftRequest,
  completeVoiceDictationCapture,
  mergeDictatedText,
  refineSpokenDraftWithFallback,
  startVoiceDictationCapture,
  VoiceDictateButton,
  type VoiceDictateNotice,
  type VoiceDictatePhase,
} from "./VoiceDictateButton";
import { VoiceDock } from "./VoiceDock";
import {
  clampProgressPct,
  computeWaveformBars,
  EMPTY_SPEECH_NOTICE,
  formatVoiceAnchorChip,
  formatVoiceError,
  formatVoiceProviderChip,
  getNextPhaseOnToggleRecord,
  getVoiceModelStatusLabel,
  getVoiceModelTooltip,
  invokeCancelVoiceRecording,
  invokeStartVoiceRecording,
  invokeStopAndTranscribeVoice,
  normalizeNativeWaveformBars,
  resolveVoiceDockTranscript,
  sanitizeVoiceUiText,
  shouldUseNativeVoiceCapture,
  VOICE_PROGRESS_EVENT,
  VOICE_TRANSCRIBE_TIMEOUT_ERROR,
  VOICE_WAVEFORM_EVENT,
  withVoiceTranscriptionTimeout,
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

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.slice(start, start + length));
}

function assertCleanVoiceUi(html: string): void {
  expect(html).not.toMatch(/whisper/i);
  expect(html).not.toMatch(EMOJI_PATTERN);
}

const originalWindow = globalThis.window;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
});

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

  it("downmixes stereo channels to mono and builds speech-recognition initial_prompt hints", () => {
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

describe("voiceModel: waveform scaling, native IPC capture, and status sanitization", () => {
  it("normalizes native 0..100 waveform bars into 0.14..1.0 and computes FFT bars", () => {
    const nativeBars = normalizeNativeWaveformBars([0, 50, 100, 150, -10]);
    expect(nativeBars).toHaveLength(16);
    expect(nativeBars[0]).toBe(0.14);
    expect(nativeBars[1]).toBe(0.57);
    expect(nativeBars[2]).toBe(1);
    expect(nativeBars[3]).toBe(1);
    expect(nativeBars[4]).toBe(0.14);
    expect(nativeBars[15]).toBe(0.14);

    const bins = new Uint8Array(32).fill(105);
    const bars = computeWaveformBars(bins, 16);
    expect(bars).toHaveLength(16);
    expect(bars[0]).toBeCloseTo(0.5, 2);
  });

  it("maps voice model statuses and strips any Whisper label from UI text", () => {
    expect(VOICE_PROGRESS_EVENT).toBe("voice://model-download-progress");
    expect(VOICE_WAVEFORM_EVENT).toBe("voice://recording-waveform");

    expect(
      getVoiceModelStatusLabel({
        model_id: "m",
        state: "not_downloaded",
        model_path: null,
        downloaded_bytes: 0,
        total_bytes: 0,
        progress_pct: 0,
        message: null,
      }),
    ).toBe("音声認識を準備");

    expect(
      getVoiceModelStatusLabel({
        model_id: "m",
        state: "downloading",
        model_path: null,
        downloaded_bytes: 42,
        total_bytes: 100,
        progress_pct: 42,
        message: null,
      }),
    ).toBe("音声認識準備中 42% (裏実行中)");

    expect(
      getVoiceModelStatusLabel({
        model_id: "m",
        state: "ready",
        model_path: "/models/speech.bin",
        downloaded_bytes: 100,
        total_bytes: 100,
        progress_pct: 100,
        message: null,
      }),
    ).toBe("音声認識 待機中");

    expect(
      getVoiceModelStatusLabel({
        model_id: "m",
        state: "error",
        model_path: null,
        downloaded_bytes: 0,
        total_bytes: 0,
        progress_pct: 0,
        message: "Failed to download Whisper model",
      }),
    ).toBe("音声認識を再取得");

    expect(sanitizeVoiceUiText("Whisper モデル準備中")).toBe("音声認識モデル準備中");
    expect(formatVoiceError(new Error("Whisper unavailable"))).not.toMatch(/whisper/i);
    expect(
      getVoiceModelTooltip({
        model_id: "m",
        state: "error",
        model_path: null,
        downloaded_bytes: 0,
        total_bytes: 0,
        progress_pct: 0,
        message: "Whisper load error",
      }),
    ).not.toMatch(/whisper/i);
  });

  it("selects native Tauri recording commands when running in Tauri and invokes start/stop/cancel", async () => {
    expect(shouldUseNativeVoiceCapture(false)).toBe(false);
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
    expect(shouldUseNativeVoiceCapture(false)).toBe(true);
    expect(shouldUseNativeVoiceCapture(true)).toBe(false);

    const startMock: VoiceRecordingStartResult_Serialize = {
      recording_id: "rec-1",
      device_name: "Built-in Mic",
      sample_rate: 48_000,
      channels: 1,
    };
    const transcriptMock: TranscriptionResult_Serialize = {
      text: "この関数の非同期化の狙いを確認したい",
      language: "ja",
      duration_ms: 2100,
    };

    const startSpy = vi.spyOn(commands, "startVoiceRecording").mockResolvedValue(startMock);
    const stopSpy = vi.spyOn(commands, "stopAndTranscribeVoice").mockResolvedValue(transcriptMock);
    const cancelSpy = vi.spyOn(commands, "cancelVoiceRecording").mockResolvedValue(null);

    const started = await invokeStartVoiceRecording();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(started.recording_id).toBe("rec-1");

    const result = await invokeStopAndTranscribeVoice("rec-1", "Code review context: mod.rs");
    expect(stopSpy).toHaveBeenCalledWith("rec-1", "Code review context: mod.rs");
    expect(result.text).toContain("非同期化");

    await invokeCancelVoiceRecording("rec-1");
    expect(cancelSpy).toHaveBeenCalledWith("rec-1");
  });

  it("clamps progress and computes state transitions and chips cleanly", () => {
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

  it("classifies empty speech cleanly and enforces transcription timeout recovery", async () => {
    expect(resolveVoiceDockTranscript("  ")).toEqual({
      kind: "empty",
      notice: EMPTY_SPEECH_NOTICE,
    });
    expect(resolveVoiceDockTranscript("  この差分を確認して  ")).toEqual({
      kind: "submit",
      text: "この差分を確認して",
    });

    await expect(withVoiceTranscriptionTimeout(Promise.resolve("ok"), 50)).resolves.toBe("ok");

    const neverResolves = new Promise<string>(() => {});
    await expect(withVoiceTranscriptionTimeout(neverResolves, 10)).rejects.toThrow(
      VOICE_TRANSCRIBE_TIMEOUT_ERROR,
    );
    expect(VOICE_TRANSCRIBE_TIMEOUT_ERROR).not.toMatch(/whisper/i);
  });
});

describe("VoiceDock rendering", () => {
  it("renders VoiceDock across recording, transcribing, downloading, not_downloaded, error, and ready without Whisper or emojis", () => {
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
          model_path: "/models/speech.bin",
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
    expect(listeningHtml).toContain('data-testid="voice-cancel-btn"');
    expect(listeningHtml).toContain("音声認識中...");
    expect(listeningHtml).toContain("L48–L52");
    expect(listeningHtml).toContain("Gemini · Pro · High");
    expect(listeningHtml).toContain('aria-pressed="true"');
    assertCleanVoiceUi(listeningHtml);

    const transcribingHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "claude",
        modelId: "Sonnet 4.5",
        effort: "medium",
        initialPhase: "transcribing",
      }),
    );
    expect(transcribingHtml).toContain("文字起こし中...");
    expect(transcribingHtml).toContain("Claude · Sonnet 4.5 · Med");
    assertCleanVoiceUi(transcribingHtml);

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
    expect(downloadingHtml).toContain("音声認識準備中 42% (裏実行中)");
    expect(downloadingHtml).toContain("width:42%");
    expect(downloadingHtml).toContain('data-testid="voice-text-fallback"');
    assertCleanVoiceUi(downloadingHtml);

    const notDownloadedHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "codex",
        effort: "xhigh",
      }),
    );
    expect(notDownloadedHtml).toContain("音声認識を準備");
    expect(notDownloadedHtml).toContain("Codex · XHigh");
    assertCleanVoiceUi(notDownloadedHtml);

    const readyHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "agy",
        effort: "high",
        initialModelStatus: {
          model_id: "ggml-large-v3-turbo-q5_0",
          state: "ready",
          model_path: "/models/speech.bin",
          downloaded_bytes: 100,
          total_bytes: 100,
          progress_pct: 100,
          message: null,
        },
      }),
    );
    expect(readyHtml).toContain("音声認識 待機中");
    assertCleanVoiceUi(readyHtml);

    const errorHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "agy",
        effort: "high",
        initialModelStatus: {
          model_id: "ggml-large-v3-turbo-q5_0",
          state: "error",
          model_path: null,
          downloaded_bytes: 0,
          total_bytes: 0,
          progress_pct: 0,
          message: "Whisper download failed",
        },
      }),
    );
    expect(errorHtml).toContain("音声認識を再取得");
    assertCleanVoiceUi(errorHtml);

    const emptySpeechHtml = renderToStaticMarkup(
      createElement(VoiceDock, {
        provider: "agy",
        effort: "high",
        initialInfoMsg: EMPTY_SPEECH_NOTICE,
      }),
    );
    expect(emptySpeechHtml).toContain('data-testid="voice-dock-banner"');
    expect(emptySpeechHtml).toContain(EMPTY_SPEECH_NOTICE);
    assertCleanVoiceUi(emptySpeechHtml);
  });
});

describe("VoiceDictateButton: state transitions, refineVoiceDraft, fallback & integration", () => {
  it("builds RefineVoiceDraftRequest payloads and merges dictated text for multiline and single-line fields", () => {
    const anchor: CodeAnchor = {
      file_path: "src/features/diff/DiffScreen.tsx",
      start_line: 40,
      end_line: 45,
    };
    const req = buildRefineVoiceDraftRequest({
      rawText: "えーとここのガード節を整理してください",
      kind: "code_comment",
      repoPath: "/repo/gitbrief",
      anchor,
      provider: "agy",
      modelId: "gemini-4-neon-high",
      availableModelIds: ["gemini-4-hydrogen-low", "gemini-4-neon-high"],
    });

    expect(req).toEqual({
      repo_path: "/repo/gitbrief",
      raw_text: "えーとここのガード節を整理してください",
      kind: "code_comment",
      file_path: "src/features/diff/DiffScreen.tsx",
      anchor,
      provider: "agy",
      model_id: "gemini-4-neon-high",
      available_model_ids: ["gemini-4-hydrogen-low", "gemini-4-neon-high"],
    });

    const defaultsReq = buildRefineVoiceDraftRequest({
      rawText: "修正完了",
      kind: "commit_message",
    });
    expect(defaultsReq).toEqual({
      repo_path: "",
      raw_text: "修正完了",
      kind: "commit_message",
      file_path: null,
      anchor: null,
      provider: "agy",
      model_id: "",
      available_model_ids: [],
    });

    expect(mergeDictatedText("", "  feat: 音声入力を追加  ")).toBe("feat: 音声入力を追加");
    expect(mergeDictatedText("既存メモ", "追記行")).toBe("既存メモ\n追記行");
    expect(mergeDictatedText("既存メモ", "   ")).toBe("既存メモ");
    expect(mergeDictatedText("既存理由", "一行目\n二行目", true)).toBe("既存理由 一行目 二行目");
  });

  it("runs Tauri capture -> transcription -> refineVoiceDraft -> onApplyText across phase transitions", async () => {
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };

    const startMock: VoiceRecordingStartResult_Serialize = {
      recording_id: "rec-dictate-1",
      device_name: "Built-in Mic",
      sample_rate: 48_000,
      channels: 1,
    };
    const transcriptMock: TranscriptionResult_Serialize = {
      text: "えーと不要な再レンダリングを防ぐためにメモ化を追加しました",
      language: "ja",
      duration_ms: 1900,
    };
    const refinedMock: RefineVoiceDraftResult = {
      refined_text: "perf: 不要な再レンダリング防止のためメモ化を追加",
      used_model_id: "gemini-4-hydrogen-low",
      used_effort: "low",
    };

    const startSpy = vi.spyOn(commands, "startVoiceRecording").mockResolvedValue(startMock);
    const stopSpy = vi.spyOn(commands, "stopAndTranscribeVoice").mockResolvedValue(transcriptMock);
    const refineSpy = vi.spyOn(commands, "refineVoiceDraft").mockResolvedValue(refinedMock);

    const phases: VoiceDictatePhase[] = [];
    const notices: Array<VoiceDictateNotice | null> = [];
    const applied: string[] = [];

    const capture = await startVoiceDictationCapture({
      hasCustomTranscribe: false,
      onPhaseChange: (p) => phases.push(p),
      onNoticeChange: (n) => notices.push(n),
    });

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(capture).toEqual({ kind: "native", nativeRecordingId: "rec-dictate-1" });
    expect(phases).toEqual(["recording"]);
    if (!capture) throw new Error("capture must be non-null");

    await completeVoiceDictationCapture({
      capture,
      kind: "commit_message",
      repoPath: "/repo/gitbrief",
      filePath: "src/features/diff/WorkingTreePanel.tsx",
      provider: "agy",
      modelId: "gemini-4-neon-high",
      availableModelIds: ["gemini-4-hydrogen-low", "gemini-4-neon-high"],
      onPhaseChange: (p) => phases.push(p),
      onNoticeChange: (n) => notices.push(n),
      onApplyText: (text) => applied.push(text),
    });

    expect(stopSpy).toHaveBeenCalledWith(
      "rec-dictate-1",
      "Code review context: src/features/diff/WorkingTreePanel.tsx, WorkingTreePanel.tsx",
    );
    expect(refineSpy).toHaveBeenCalledWith({
      repo_path: "/repo/gitbrief",
      raw_text: "えーと不要な再レンダリングを防ぐためにメモ化を追加しました",
      kind: "commit_message",
      file_path: "src/features/diff/WorkingTreePanel.tsx",
      anchor: null,
      provider: "agy",
      model_id: "gemini-4-neon-high",
      available_model_ids: ["gemini-4-hydrogen-low", "gemini-4-neon-high"],
    });
    expect(phases).toEqual(["recording", "transcribing", "refining", "idle"]);
    expect(applied).toEqual(["perf: 不要な再レンダリング防止のためメモ化を追加"]);
    expect(notices.at(-1)).toBeNull();
  });

  it("uses custom onRefineDraft mock and falls back to raw_text when AI refinement fails", async () => {
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };

    const receivedRequests: RefineVoiceDraftRequest[] = [];
    const customRefine = vi.fn(async (req: RefineVoiceDraftRequest) => {
      receivedRequests.push(req);
      return {
        refined_text: "指摘箇所の null チェックを追加してください。",
        used_model_id: "claude-haiku-4-5",
        used_effort: "low" as const,
      };
    });

    const successOutcome = await refineSpokenDraftWithFallback({
      rawText: "  あのーぬるチェック足してほしいです  ",
      kind: "code_comment",
      repoPath: "/repo/gitbrief",
      filePath: "src/App.tsx",
      anchor: { file_path: "src/App.tsx", start_line: 12, end_line: 15 },
      provider: "claude",
      modelId: "claude-sonnet-4-5",
      availableModelIds: ["claude-haiku-4-5", "claude-sonnet-4-5"],
      onRefineDraft: customRefine,
    });

    expect(customRefine).toHaveBeenCalledTimes(1);
    expect(receivedRequests[0]?.kind).toBe("code_comment");
    expect(successOutcome).toEqual({
      appliedText: "指摘箇所の null チェックを追加してください。",
      refined: true,
      notice: null,
      usedModelId: "claude-haiku-4-5",
      usedEffort: "low",
    });

    // AI error fallback: keeps raw_text and emits gentle notice without Whisper label
    vi.spyOn(commands, "startVoiceRecording").mockResolvedValue({
      recording_id: "rec-fallback-1",
      device_name: null,
      sample_rate: 16_000,
      channels: 1,
    });
    vi.spyOn(commands, "stopAndTranscribeVoice").mockResolvedValue({
      text: "ここはまだ未ログインでもそのまま生テキストを入れたい",
      language: "ja",
      duration_ms: 1400,
    });
    const failingRefine = vi
      .fn()
      .mockRejectedValue(new Error("login_required: Whisper/AI ログインが必要です"));

    const phases: VoiceDictatePhase[] = [];
    const notices: Array<VoiceDictateNotice | null> = [];
    const applied: string[] = [];

    const capture = await startVoiceDictationCapture({
      hasCustomTranscribe: false,
      onPhaseChange: (p) => phases.push(p),
      onNoticeChange: (n) => notices.push(n),
    });
    if (!capture) throw new Error("capture must be non-null");

    await completeVoiceDictationCapture({
      capture,
      kind: "pr_reply",
      repoPath: "/repo/gitbrief",
      onPhaseChange: (p) => phases.push(p),
      onNoticeChange: (n) => notices.push(n),
      onApplyText: (text) => applied.push(text),
      onRefineDraft: failingRefine,
    });

    expect(phases).toEqual(["recording", "transcribing", "refining", "idle"]);
    expect(applied).toEqual(["ここはまだ未ログインでもそのまま生テキストを入れたい"]);
    const lastNotice = notices.at(-1);
    expect(lastNotice?.tone).toBe("warning");
    expect(lastNotice?.text).toBe("生テキストを入力しました（整形スキップ）");
    expect(lastNotice?.detail ?? "").not.toMatch(/whisper/i);
  });

  it("handles empty transcription and non-Tauri preview mode gracefully without crashing", async () => {
    const phases: VoiceDictatePhase[] = [];
    const notices: Array<VoiceDictateNotice | null> = [];

    const previewCapture = await startVoiceDictationCapture({
      hasCustomTranscribe: false,
      onPhaseChange: (p) => phases.push(p),
      onNoticeChange: (n) => notices.push(n),
    });

    expect(previewCapture).toBeNull();
    expect(phases).toEqual(["error"]);
    expect(notices.at(-1)?.text).toContain("Tauri デスクトップ起動時");

    // Empty speech should skip refinement and keep existing text untouched
    const refineMock = vi.fn();
    const emptyOutcome = await refineSpokenDraftWithFallback({
      rawText: "   ",
      kind: "pr_reply",
      onRefineDraft: refineMock,
    });
    expect(refineMock).not.toHaveBeenCalled();
    expect(emptyOutcome.appliedText).toBeNull();
    expect(emptyOutcome.notice?.tone).toBe("info");

    // Web Audio fallback path when `onTranscribe` + `onRefineDraft` are supplied
    const webPhases: VoiceDictatePhase[] = [];
    const webApplied: string[] = [];
    const onTranscribe = vi.fn().mockResolvedValue({
      text: "えーと確認ありがとうございますマージして問題ないです",
      language: "ja",
      duration_ms: 1200,
    });
    const onRefineWeb = vi.fn().mockResolvedValue({
      refined_text: "ご確認ありがとうございます。このままマージして問題ありません。",
      used_model_id: "gemini-4-hydrogen-low",
      used_effort: "low" as const,
    });
    await completeVoiceDictationCapture({
      capture: {
        kind: "web",
        webRecorder: {
          stop: async () => ({ wavBase64: "UklGRg==", sampleCount: 1600, durationMs: 100 }),
          abort: async () => {},
        },
      },
      kind: "pr_reply",
      repoPath: "/repo/gitbrief",
      onPhaseChange: (p) => webPhases.push(p),
      onNoticeChange: vi.fn(),
      onApplyText: (t) => webApplied.push(t),
      onTranscribe,
      onRefineDraft: onRefineWeb,
    });
    expect(onTranscribe).toHaveBeenCalledWith("UklGRg==", null);
    expect(webPhases).toEqual(["transcribing", "refining", "idle"]);
    expect(webApplied).toEqual(["ご確認ありがとうございます。このままマージして問題ありません。"]);

    // Native backend error / timeout must exit transcribing cleanly into error phase
    vi.spyOn(commands, "stopAndTranscribeVoice").mockRejectedValue(
      new Error(VOICE_TRANSCRIBE_TIMEOUT_ERROR),
    );
    const timeoutPhases: VoiceDictatePhase[] = [];
    const timeoutNotices: Array<VoiceDictateNotice | null> = [];
    await completeVoiceDictationCapture({
      capture: { kind: "native", nativeRecordingId: "rec-timeout-1" },
      kind: "code_comment",
      onPhaseChange: (p) => timeoutPhases.push(p),
      onNoticeChange: (n) => timeoutNotices.push(n),
      onApplyText: vi.fn(),
    });
    expect(timeoutPhases).toEqual(["transcribing", "error"]);
    expect(timeoutNotices.at(-1)?.tone).toBe("error");
    expect(timeoutNotices.at(-1)?.text).toBe(VOICE_TRANSCRIBE_TIMEOUT_ERROR);
  });

  it("renders VoiceDictateButton across idle, recording, transcribing, refining, notice states and inside WorkingTreePanel & PrCompletionModal", () => {
    const idleHtml = renderToStaticMarkup(
      createElement(VoiceDictateButton, {
        kind: "commit_message",
        label: "音声でコミット文",
        onApplyText: vi.fn(),
      }),
    );
    expect(idleHtml).toContain('data-testid="voice-dictate-btn"');
    expect(idleHtml).toContain("音声でコミット文");
    assertCleanVoiceUi(idleHtml);

    const recordingHtml = renderToStaticMarkup(
      createElement(VoiceDictateButton, {
        kind: "code_comment",
        initialPhase: "recording",
        onApplyText: vi.fn(),
      }),
    );
    expect(recordingHtml).toContain('data-testid="voice-dictate-btn"');
    expect(recordingHtml).toContain('data-testid="voice-dictate-cancel-btn"');
    expect(recordingHtml).toContain('aria-pressed="true"');
    expect(recordingHtml).toContain("bg-red-500");
    expect(recordingHtml).toContain("音声認識中...");
    assertCleanVoiceUi(recordingHtml);

    const transcribingHtml = renderToStaticMarkup(
      createElement(VoiceDictateButton, {
        kind: "pr_reply",
        initialPhase: "transcribing",
        onApplyText: vi.fn(),
      }),
    );
    expect(transcribingHtml).toContain("音声認識中...");
    expect(transcribingHtml).toContain("disabled");
    assertCleanVoiceUi(transcribingHtml);

    const refiningHtml = renderToStaticMarkup(
      createElement(VoiceDictateButton, {
        kind: "pr_reply",
        initialPhase: "refining",
        initialNotice: {
          tone: "warning",
          text: "生テキストを入力しました（整形スキップ）",
        },
        onApplyText: vi.fn(),
      }),
    );
    expect(refiningHtml).toContain("整形中 (Low)...");
    expect(refiningHtml).toContain('data-testid="voice-dictate-notice"');
    expect(refiningHtml).toContain("生テキストを入力しました（整形スキップ）");
    assertCleanVoiceUi(refiningHtml);

    const wtStatus: WorkingTreeStatus = {
      repo_path: "/repo/gitbrief",
      head_branch: "swarm/voice-dictate-ui",
      ahead: 0,
      behind: 0,
      remote_name: "origin",
      remote_url: "https://github.com/gitbrief-dev/gitbrief.git",
      staged_count: 1,
      unstaged_count: 0,
      files: [
        {
          path: "src/features/voice/VoiceDictateButton.tsx",
          old_path: null,
          status: "added",
          staged: true,
          unstaged: false,
          untracked: false,
          is_binary: false,
        },
      ],
    };

    const topWtHtml = renderToStaticMarkup(
      createElement(WorkingTreePanel, {
        status: wtStatus,
      }),
    );
    expect(topWtHtml).toContain('data-variant="top"');
    expect(topWtHtml).toContain('data-testid="voice-dictate-btn"');
    expect(topWtHtml).not.toContain('data-testid="wt-close-btn"');
    assertCleanVoiceUi(topWtHtml);

    const sidebarWtHtml = renderToStaticMarkup(
      createElement(WorkingTreePanel, {
        status: wtStatus,
        variant: "sidebar",
        provider: "agy",
        modelId: "gemini-4-neon-high",
        availableModelIds: ["gemini-4-hydrogen-low"],
        onClose: vi.fn(),
      }),
    );
    expect(sidebarWtHtml).toContain('data-variant="sidebar"');
    expect(sidebarWtHtml).toContain("flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5");
    expect(sidebarWtHtml).toContain('data-testid="wt-close-btn"');
    expect(sidebarWtHtml).toContain('data-testid="wt-commit-message"');
    expect(sidebarWtHtml).toContain('data-testid="voice-dictate-btn"');
    expect(sidebarWtHtml).toContain("音声でコミット文");
    assertCleanVoiceUi(sidebarWtHtml);

    const prItem: GhContextItem = {
      kind: "pull_request",
      number: 8,
      title: "音声入力とPRレビューフロー改善",
      state: "open",
      head_ref: "issue-8",
      base_ref: "main",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/8",
      author_login: "gitbrief-agent[bot]",
      is_bot_author: true,
    };

    const prModalHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem,
        provider: "agy",
        modelId: "gemini-4-neon-high",
        availableModelIds: ["gemini-4-hydrogen-low"],
      }),
    );
    const dictateBtnMatches = prModalHtml.match(/data-testid="voice-dictate-btn"/g) ?? [];
    expect(dictateBtnMatches).toHaveLength(2);
    expect(prModalHtml).toContain("音声でレビュー入力");
    expect(prModalHtml).toContain("音声入力");
    assertCleanVoiceUi(prModalHtml);
  });
});
