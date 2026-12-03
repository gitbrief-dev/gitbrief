import { Loader2, Mic, Square, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type EffortLevel,
  type RefineVoiceDraftRequest,
  type RefineVoiceDraftRequest_Serialize,
  type RefineVoiceDraftResult,
  type TranscriptionResult,
  type VoiceDraftKind,
} from "../../generated/bindings";
import { type LiveAudioRecorder, startLiveAudioRecorder } from "./audioRecorder";
import {
  EMPTY_SPEECH_NOTICE,
  formatVoiceError,
  invokeCancelVoiceRecording,
  invokeStartVoiceRecording,
  invokeStopAndTranscribeVoice,
  isTauriRuntime,
  shouldUseNativeVoiceCapture,
  withVoiceTranscriptionTimeout,
} from "./voiceModel";
import { buildInitialPrompt } from "./wavEncoder";

export type VoiceDictatePhase = "idle" | "recording" | "transcribing" | "refining" | "error";

export interface VoiceDictateNotice {
  tone: "info" | "warning" | "error";
  text: string;
  detail?: string;
}

export interface VoiceDictateButtonProps {
  kind: VoiceDraftKind;
  repoPath?: string | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  filePath?: string | null;
  anchor?: CodeAnchor | null;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  label?: string;
  onApplyText: (text: string) => void;
  onRefineDraft?: (request: RefineVoiceDraftRequest) => Promise<RefineVoiceDraftResult>;
  onTranscribe?: (wavBase64: string, initialPrompt: string | null) => Promise<TranscriptionResult>;
  initialPhase?: VoiceDictatePhase;
  initialNotice?: VoiceDictateNotice | null;
  className?: string;
}

export interface RefineSpokenDraftResult {
  appliedText: string | null;
  refined: boolean;
  notice: VoiceDictateNotice | null;
  usedModelId?: string;
  usedEffort?: EffortLevel;
}

export interface VoiceDictationCapture {
  kind: "native" | "web";
  nativeRecordingId?: string;
  webRecorder?: LiveAudioRecorder;
}

const DEFAULT_IDLE_LABEL = "音声入力";
const NON_TAURI_GUIDANCE_TEXT = "音声認識は Tauri デスクトップ起動時（just dev）に動作します。";
const REFINE_SKIPPED_NOTICE = "生テキストを入力しました（整形スキップ）";

/**
 * Merges newly dictated text into an existing field value:
 * replaces empty values or appends after a newline (or space for single-line inputs).
 */
export function mergeDictatedText(previous: string, dictated: string, singleLine = false): string {
  const normalizedNext = singleLine ? dictated.replace(/\r?\n+/g, " ").trim() : dictated.trim();
  if (!normalizedNext) {
    return previous;
  }
  if (!previous.trim()) {
    return normalizedNext;
  }
  const separator = singleLine ? " " : "\n";
  return `${previous.trimEnd()}${separator}${normalizedNext}`;
}

export function buildRefineVoiceDraftRequest(params: {
  rawText: string;
  kind: VoiceDraftKind;
  repoPath?: string | null;
  filePath?: string | null;
  anchor?: CodeAnchor | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
}): RefineVoiceDraftRequest_Serialize {
  const resolvedFilePath = params.filePath ?? params.anchor?.file_path ?? null;
  return {
    repo_path: params.repoPath ?? "",
    raw_text: params.rawText,
    kind: params.kind,
    file_path: resolvedFilePath,
    anchor: params.anchor ?? null,
    provider: params.provider ?? "agy",
    model_id: params.modelId ?? "",
    available_model_ids: [...(params.availableModelIds ?? [])],
  };
}

export function getVoiceDictateButtonText(phase: VoiceDictatePhase, label?: string): string {
  switch (phase) {
    case "recording":
    case "transcribing":
      return "音声認識中...";
    case "refining":
      return "整形中 (Low)...";
    case "idle":
    case "error":
      return label?.trim() || DEFAULT_IDLE_LABEL;
  }
}

export function getVoiceDictateAriaLabel(phase: VoiceDictatePhase, label?: string): string {
  switch (phase) {
    case "recording":
      return "音声録音を停止して入力";
    case "transcribing":
      return "音声認識中";
    case "refining":
      return "AI 整形中";
    case "idle":
    case "error":
      return label?.trim() || DEFAULT_IDLE_LABEL;
  }
}

/**
 * Sends raw transcribed speech to `refineVoiceDraft` (or `onRefineDraft`),
 * gracefully falling back to the raw text when AI refinement is unavailable or fails.
 */
export async function refineSpokenDraftWithFallback(params: {
  rawText: string;
  kind: VoiceDraftKind;
  repoPath?: string | null;
  filePath?: string | null;
  anchor?: CodeAnchor | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  onRefineDraft?: (request: RefineVoiceDraftRequest) => Promise<RefineVoiceDraftResult>;
}): Promise<RefineSpokenDraftResult> {
  const rawTrimmed = params.rawText.trim();
  if (!rawTrimmed) {
    return {
      appliedText: null,
      refined: false,
      notice: {
        tone: "info",
        text: EMPTY_SPEECH_NOTICE,
      },
    };
  }

  const refineFn =
    params.onRefineDraft ??
    (isTauriRuntime()
      ? (request: RefineVoiceDraftRequest) => commands.refineVoiceDraft(request)
      : null);

  if (!refineFn) {
    return {
      appliedText: rawTrimmed,
      refined: false,
      notice: {
        tone: "warning",
        text: REFINE_SKIPPED_NOTICE,
        detail: NON_TAURI_GUIDANCE_TEXT,
      },
    };
  }

  const request = buildRefineVoiceDraftRequest({
    rawText: rawTrimmed,
    kind: params.kind,
    repoPath: params.repoPath,
    filePath: params.filePath,
    anchor: params.anchor,
    provider: params.provider,
    modelId: params.modelId,
    availableModelIds: params.availableModelIds,
  });

  try {
    const result = await refineFn(request);
    const refinedText = result.refined_text.trim();
    if (!refinedText) {
      return {
        appliedText: rawTrimmed,
        refined: false,
        notice: {
          tone: "warning",
          text: REFINE_SKIPPED_NOTICE,
        },
      };
    }
    return {
      appliedText: refinedText,
      refined: true,
      notice: null,
      usedModelId: result.used_model_id,
      usedEffort: result.used_effort,
    };
  } catch (err) {
    return {
      appliedText: rawTrimmed,
      refined: false,
      notice: {
        tone: "warning",
        text: REFINE_SKIPPED_NOTICE,
        detail: formatVoiceError(err),
      },
    };
  }
}

/**
 * Starts native Tauri voice capture (or Web Audio fallback when `hasCustomTranscribe` is true).
 * Returns `null` when capture could not be started (notice/phase callbacks are updated).
 */
export async function startVoiceDictationCapture(params: {
  hasCustomTranscribe: boolean;
  onPhaseChange: (phase: VoiceDictatePhase) => void;
  onNoticeChange: (notice: VoiceDictateNotice | null) => void;
  isCancelled?: () => boolean;
}): Promise<VoiceDictationCapture | null> {
  params.onNoticeChange(null);
  try {
    if (shouldUseNativeVoiceCapture(params.hasCustomTranscribe)) {
      const started = await invokeStartVoiceRecording();
      if (params.isCancelled?.()) {
        void invokeCancelVoiceRecording(started.recording_id).catch(() => {});
        return null;
      }
      params.onPhaseChange("recording");
      return { kind: "native", nativeRecordingId: started.recording_id };
    }

    if (!params.hasCustomTranscribe && !isTauriRuntime()) {
      params.onNoticeChange({
        tone: "info",
        text: NON_TAURI_GUIDANCE_TEXT,
      });
      params.onPhaseChange("error");
      return null;
    }

    const webRecorder = await startLiveAudioRecorder(() => {});
    if (params.isCancelled?.()) {
      void webRecorder.abort().catch(() => {});
      return null;
    }
    params.onPhaseChange("recording");
    return { kind: "web", webRecorder };
  } catch (err) {
    if (!params.isCancelled?.()) {
      params.onNoticeChange({ tone: "error", text: formatVoiceError(err) });
      params.onPhaseChange("error");
    }
    return null;
  }
}

/**
 * Stops an active capture, runs speech transcription, refines the draft text with AI
 * (falling back to raw text on AI failure), and applies the resulting text.
 */
export async function completeVoiceDictationCapture(params: {
  capture: VoiceDictationCapture;
  kind: VoiceDraftKind;
  repoPath?: string | null;
  filePath?: string | null;
  anchor?: CodeAnchor | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  onPhaseChange: (phase: VoiceDictatePhase) => void;
  onNoticeChange: (notice: VoiceDictateNotice | null) => void;
  onApplyText: (text: string) => void;
  onRefineDraft?: (request: RefineVoiceDraftRequest) => Promise<RefineVoiceDraftResult>;
  onTranscribe?: (wavBase64: string, initialPrompt: string | null) => Promise<TranscriptionResult>;
  isCancelled?: () => boolean;
}): Promise<void> {
  params.onNoticeChange(null);
  params.onPhaseChange("transcribing");

  try {
    const hintPrompt = buildInitialPrompt(params.filePath ?? params.anchor?.file_path ?? null);
    let transcription: TranscriptionResult;
    if (params.capture.kind === "native" && params.capture.nativeRecordingId) {
      transcription = await invokeStopAndTranscribeVoice(
        params.capture.nativeRecordingId,
        hintPrompt,
      );
    } else if (params.capture.webRecorder) {
      const recorded = await params.capture.webRecorder.stop();
      if (params.onTranscribe) {
        transcription = await withVoiceTranscriptionTimeout(
          params.onTranscribe(recorded.wavBase64, hintPrompt),
        );
      } else if (isTauriRuntime()) {
        transcription = await withVoiceTranscriptionTimeout(
          commands.transcribeAudioBase64(recorded.wavBase64, hintPrompt),
        );
      } else {
        throw new Error(NON_TAURI_GUIDANCE_TEXT);
      }
    } else {
      if (!params.isCancelled?.()) {
        params.onPhaseChange("idle");
      }
      return;
    }

    if (params.isCancelled?.()) return;

    if (!transcription.text.trim()) {
      params.onNoticeChange({ tone: "info", text: EMPTY_SPEECH_NOTICE });
      params.onPhaseChange("idle");
      return;
    }

    params.onPhaseChange("refining");
    const outcome = await refineSpokenDraftWithFallback({
      rawText: transcription.text,
      kind: params.kind,
      repoPath: params.repoPath,
      filePath: params.filePath,
      anchor: params.anchor,
      provider: params.provider,
      modelId: params.modelId,
      availableModelIds: params.availableModelIds,
      onRefineDraft: params.onRefineDraft,
    });

    if (params.isCancelled?.()) return;

    if (outcome.appliedText) {
      params.onApplyText(outcome.appliedText);
    }
    params.onNoticeChange(outcome.notice);
    params.onPhaseChange("idle");
  } catch (err) {
    if (!params.isCancelled?.()) {
      params.onNoticeChange({ tone: "error", text: formatVoiceError(err) });
      params.onPhaseChange("error");
    }
  }
}

function getNoticeClassName(tone: VoiceDictateNotice["tone"]): string {
  switch (tone) {
    case "warning":
      return "border-amber-500/40 bg-amber-500/10 text-amber-200";
    case "error":
      return "border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 text-red-200";
    case "info":
      return "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]";
  }
}

/**
 * Compact monochrome voice dictation button shared across inline review cards,
 * commit message editors, and PR reply modals.
 */
export function VoiceDictateButton({
  kind,
  repoPath = null,
  provider = "agy",
  modelId = "",
  availableModelIds = [],
  filePath = null,
  anchor = null,
  disabled = false,
  onBusyChange,
  label,
  onApplyText,
  onRefineDraft,
  onTranscribe,
  initialPhase = "idle",
  initialNotice = null,
  className = "",
}: VoiceDictateButtonProps) {
  const [phase, setPhase] = useState<VoiceDictatePhase>(initialPhase);
  useEffect(() => {
    onBusyChange?.(phase === "recording" || phase === "transcribing" || phase === "refining");
  }, [phase, onBusyChange]);
  const [notice, setNotice] = useState<VoiceDictateNotice | null>(initialNotice);

  const activeCaptureRef = useRef<VoiceDictationCapture | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const capture = activeCaptureRef.current;
      activeCaptureRef.current = null;
      if (capture?.nativeRecordingId) {
        void invokeCancelVoiceRecording(capture.nativeRecordingId).catch(() => {});
      }
      if (capture?.webRecorder) {
        void capture.webRecorder.abort().catch(() => {});
      }
    };
  }, []);

  const isProcessing = phase === "transcribing" || phase === "refining";

  async function handleCancelRecording() {
    if (phase !== "recording") return;
    const capture = activeCaptureRef.current;
    activeCaptureRef.current = null;

    try {
      if (capture?.nativeRecordingId) {
        await invokeCancelVoiceRecording(capture.nativeRecordingId);
      } else if (capture?.webRecorder) {
        await capture.webRecorder.abort();
      }
    } catch {
      // Ignore cleanup errors during explicit cancellation.
    }
    if (!unmountedRef.current) {
      setPhase("idle");
    }
  }

  async function handleToggleDictation() {
    if (disabled || isProcessing) return;

    if (phase === "recording") {
      const capture = activeCaptureRef.current;
      activeCaptureRef.current = null;
      if (!capture) {
        setPhase("idle");
        return;
      }

      await completeVoiceDictationCapture({
        capture,
        kind,
        repoPath,
        filePath,
        anchor,
        provider,
        modelId,
        availableModelIds,
        onPhaseChange: setPhase,
        onNoticeChange: setNotice,
        onApplyText,
        onRefineDraft,
        onTranscribe,
        isCancelled: () => unmountedRef.current,
      });
      return;
    }

    const capture = await startVoiceDictationCapture({
      hasCustomTranscribe: Boolean(onTranscribe),
      onPhaseChange: setPhase,
      onNoticeChange: setNotice,
      isCancelled: () => unmountedRef.current,
    });
    if (capture) {
      activeCaptureRef.current = capture;
    }
  }

  const buttonText = getVoiceDictateButtonText(phase, label);
  const ariaLabel = getVoiceDictateAriaLabel(phase, label);

  return (
    <div className={`inline-flex flex-wrap items-center gap-1.5 ${className}`.trim()}>
      <button
        type="button"
        onClick={() => void handleToggleDictation()}
        disabled={disabled || isProcessing}
        aria-label={ariaLabel}
        aria-pressed={phase === "recording"}
        data-testid="voice-dictate-btn"
        title={
          phase === "recording"
            ? "クリックして録音を停止し、整形テキストを入力"
            : "クリックして音声録音を開始"
        }
        className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-45 ${
          phase === "recording"
            ? "border-[var(--gb-fg)]/60 bg-[var(--gb-elevated)] text-[var(--gb-fg)]"
            : isProcessing
              ? "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]"
              : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-fg)]/50"
        }`}
      >
        {isProcessing ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
        ) : phase === "recording" ? (
          <>
            <span
              className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500"
              aria-hidden="true"
            />
            <Square className="h-2.5 w-2.5 shrink-0 fill-current" />
          </>
        ) : (
          <Mic className="h-3 w-3 shrink-0" />
        )}
        <span>{buttonText}</span>
      </button>

      {phase === "recording" && (
        <button
          type="button"
          onClick={() => void handleCancelRecording()}
          aria-label="録音をキャンセル"
          title="録音をキャンセル"
          data-testid="voice-dictate-cancel-btn"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] transition-colors hover:text-[var(--gb-fg)]"
        >
          <X className="h-3 w-3" />
        </button>
      )}

      {notice && (
        <div
          data-testid="voice-dictate-notice"
          title={notice.detail ?? notice.text}
          className={`inline-flex max-w-full items-center gap-1 rounded border px-2 py-0.5 text-[10px] leading-snug ${getNoticeClassName(notice.tone)}`}
        >
          <span className="min-w-0 break-words">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="音声通知を閉じる"
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        </div>
      )}
    </div>
  );
}
