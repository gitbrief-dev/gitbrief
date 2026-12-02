import type {
  AiProviderKind,
  CodeAnchor,
  EffortLevel,
  VoiceModelStatus,
} from "../../generated/bindings";

export const VOICE_PROGRESS_EVENT = "voice://model-download-progress";
export const WAVEFORM_BAR_COUNT = 16;
export const WAVEFORM_BAR_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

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

export function formatVoiceError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    return `${appErr.code}: ${appErr.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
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

/**
 * Downsample FFT/byte frequency bins from `AnalyserNode` into normalized bar heights [0.12..1.0].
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
