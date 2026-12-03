import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type EffortLevel,
  type TranscriptionResult,
  type VoiceModelState,
  type VoiceModelStatus,
  type VoiceRecordingStartResult,
} from "../../generated/bindings";

export const VOICE_PROGRESS_EVENT = "voice://model-download-progress";
export const VOICE_WAVEFORM_EVENT = "voice://recording-waveform";
export const WAVEFORM_BAR_COUNT = 16;
export const WAVEFORM_BAR_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
export const EMPTY_SPEECH_NOTICE = "音声が検出されませんでした。もう一度お試しください。";
export const VOICE_TRANSCRIBE_TIMEOUT_MS = 105_000;
export const VOICE_TRANSCRIBE_TIMEOUT_ERROR =
  "音声の文字起こしがタイムアウトしました。短めに区切って再度お試しください。";

export type VoiceDockPhase = "idle" | "recording" | "transcribing" | "error";

export const IDLE_WAVEFORM_BARS: readonly number[] = [
  0.18, 0.28, 0.45, 0.32, 0.62, 0.4, 0.72, 0.52, 0.68, 0.36, 0.55, 0.3, 0.44, 0.25, 0.34, 0.2,
];

export const DEFAULT_VOICE_MODEL_STATUS: VoiceModelStatus = {
  model_id: "ggml-large-v3-turbo-q5_0",
  state: "not_downloaded",
  model_path: null,
  downloaded_bytes: 0,
  total_bytes: 0,
  progress_pct: 0,
  message: null,
};

const PROVIDER_SHORT_LABELS: Record<AiProviderKind, string> = {
  agy: "Gemini",
  claude: "Claude",
  codex: "Codex",
};

const EFFORT_SHORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function shouldUseNativeVoiceCapture(hasCustomTranscribeHandler: boolean): boolean {
  return isTauriRuntime() && !hasCustomTranscribeHandler;
}

export function sanitizeVoiceUiText(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s*whisper\s*/gi, "音声認識").trim();
  return cleaned || null;
}

export function formatVoiceError(err: unknown): string {
  let raw: string;
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    raw = `${appErr.code}: ${appErr.message}`;
  } else if (err instanceof Error) {
    raw = err.message;
  } else {
    raw = String(err);
  }
  return sanitizeVoiceUiText(raw) ?? raw;
}

export function formatVoiceAnchorChip(anchor: CodeAnchor): string {
  return anchor.end_line > anchor.start_line
    ? `L${anchor.start_line}–L${anchor.end_line}`
    : `L${anchor.start_line}`;
}

export function formatVoiceProviderChip(
  provider: AiProviderKind,
  modelId: string | undefined,
  effort: EffortLevel,
): string {
  const providerLabel = PROVIDER_SHORT_LABELS[provider];
  const effortLabel = EFFORT_SHORT_LABELS[effort];
  if (modelId?.trim()) {
    return `${providerLabel} · ${modelId.trim()} · ${effortLabel}`;
  }
  return `${providerLabel} · ${effortLabel}`;
}

export function getVoiceModelStatusLabel(status: VoiceModelStatus): string {
  const pct = clampProgressPct(status.progress_pct);
  const labels: Record<VoiceModelState, string> = {
    downloading: `音声認識準備中 ${pct}% (裏実行中)`,
    not_downloaded: "音声認識を準備",
    error: "音声認識を再取得",
    ready: "音声認識 待機中",
  };
  return labels[status.state];
}

export function getVoiceModelTooltip(status: VoiceModelStatus): string {
  const sanitized = sanitizeVoiceUiText(status.message);
  if (sanitized) return sanitized;
  return status.state === "error"
    ? "音声認識データの取得を再試行します"
    : "初回の音声認識データを準備します";
}

/**
 * Convert native backend `VoiceWaveformPayload.bars` (0..100) into normalized heights (0.14..1.0).
 */
export function normalizeNativeWaveformBars(
  bars: readonly number[],
  barCount = WAVEFORM_BAR_COUNT,
): number[] {
  if (barCount <= 0) return [];
  const normalized: number[] = [];
  for (let i = 0; i < barCount; i += 1) {
    const raw = bars[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0;
    const height = 0.14 + (clamped / 100) * 0.86;
    normalized.push(Number(height.toFixed(3)));
  }
  return normalized;
}

/**
 * Downsample FFT/byte frequency bins from `AnalyserNode` into normalized bar heights [0.14..1.0].
 */
export function computeWaveformBars(
  frequencyBins: Uint8Array,
  barCount = WAVEFORM_BAR_COUNT,
): number[] {
  if (barCount <= 0) return [];
  if (frequencyBins.length === 0) {
    return Array.from({ length: barCount }, () => 0.15);
  }

  const usableBins = Math.max(1, Math.floor(frequencyBins.length * 0.65));
  const step = Math.max(1, Math.floor(usableBins / barCount));
  const bars: number[] = [];

  for (let i = 0; i < barCount; i += 1) {
    const start = Math.min(usableBins - 1, i * step);
    const end = Math.min(usableBins, start + step);
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += frequencyBins[j] ?? 0;
      count += 1;
    }
    const avg = count > 0 ? sum / count : 0;
    const normalized = Math.max(0.14, Math.min(1, avg / 210));
    bars.push(Number(normalized.toFixed(3)));
  }

  return bars;
}

export function clampProgressPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function getNextPhaseOnToggleRecord(current: VoiceDockPhase): VoiceDockPhase {
  if (current === "recording") return "transcribing";
  if (current === "transcribing") return "transcribing";
  return "recording";
}

export type VoiceDockTranscriptOutcome =
  | { kind: "submit"; text: string }
  | { kind: "empty"; notice: string };

export function resolveVoiceDockTranscript(rawText: string): VoiceDockTranscriptOutcome {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { kind: "empty", notice: EMPTY_SPEECH_NOTICE };
  }
  return { kind: "submit", text: trimmed };
}

export async function withVoiceTranscriptionTimeout<T>(
  promise: Promise<T>,
  timeoutMs = VOICE_TRANSCRIBE_TIMEOUT_MS,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(VOICE_TRANSCRIBE_TIMEOUT_ERROR));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function invokeStartVoiceRecording(): Promise<VoiceRecordingStartResult> {
  return commands.startVoiceRecording();
}

export async function invokeStopAndTranscribeVoice(
  recordingId: string,
  initialPrompt: string | null,
  timeoutMs = VOICE_TRANSCRIBE_TIMEOUT_MS,
): Promise<TranscriptionResult> {
  return withVoiceTranscriptionTimeout(
    commands.stopAndTranscribeVoice(recordingId, initialPrompt),
    timeoutMs,
  );
}

export async function invokeCancelVoiceRecording(recordingId: string | null): Promise<void> {
  await commands.cancelVoiceRecording(recordingId);
}
