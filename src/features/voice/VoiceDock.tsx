import { listen } from "@tauri-apps/api/event";
import { Download, Keyboard, Loader2, Mic, Send, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type EffortLevel,
  type TranscriptionResult,
  type VoiceModelStatus,
  type VoiceWaveformPayload,
} from "../../generated/bindings";
import { type LiveAudioRecorder, startLiveAudioRecorder } from "./audioRecorder";
import {
  clampProgressPct,
  DEFAULT_VOICE_MODEL_STATUS,
  formatVoiceAnchorChip,
  formatVoiceError,
  formatVoiceProviderChip,
  getVoiceModelStatusLabel,
  getVoiceModelTooltip,
  IDLE_WAVEFORM_BARS,
  invokeCancelVoiceRecording,
  invokeStartVoiceRecording,
  invokeStopAndTranscribeVoice,
  isTauriRuntime,
  normalizeNativeWaveformBars,
  resolveVoiceDockTranscript,
  shouldUseNativeVoiceCapture,
  VOICE_PROGRESS_EVENT,
  VOICE_WAVEFORM_EVENT,
  type VoiceDockPhase,
  WAVEFORM_BAR_SLOTS,
  withVoiceTranscriptionTimeout,
} from "./voiceModel";
import { buildInitialPrompt } from "./wavEncoder";

export interface VoiceDockProps {
  provider: AiProviderKind;
  effort: EffortLevel;
  modelId?: string;
  selectedAnchor?: CodeAnchor | null;
  activeFilePath?: string | null;
  activeSymbols?: string[];
  onSubmitQuestion?: (
    prompt: string,
    anchor: CodeAnchor | null,
    source: "voice" | "text",
  ) => void | Promise<void>;
  onTranscribe?: (wavBase64: string, initialPrompt: string | null) => Promise<TranscriptionResult>;
  initialModelStatus?: VoiceModelStatus;
  onPrepareModel?: () => Promise<VoiceModelStatus>;
  initialPhase?: VoiceDockPhase;
  initialInfoMsg?: string | null;
  initialTextInputOpen?: boolean;
  activateVoiceSignal?: { nonce: number; anchor?: CodeAnchor | null };
}

/**
 * Slim bottom-center floating voice bar:
 * native Tauri audio capture + live waveform event listener (with Web Audio fallback),
 * speech-recognition model background prep status, selected CodeAnchor chip, provider pill, and text fallback.
 */
export function VoiceDock({
  provider,
  effort,
  modelId,
  selectedAnchor = null,
  activeFilePath = null,
  activeSymbols,
  onSubmitQuestion,
  onTranscribe,
  initialModelStatus,
  onPrepareModel,
  initialPhase = "idle",
  initialInfoMsg = null,
  initialTextInputOpen = false,
  activateVoiceSignal,
}: VoiceDockProps) {
  const [phase, setPhase] = useState<VoiceDockPhase>(initialPhase);
  const [waveformBars, setWaveformBars] = useState<number[]>(() => [...IDLE_WAVEFORM_BARS]);
  const [modelStatus, setModelStatus] = useState<VoiceModelStatus>(
    initialModelStatus ?? DEFAULT_VOICE_MODEL_STATUS,
  );
  const [textInputOpen, setTextInputOpen] = useState(initialTextInputOpen);
  const [textDraft, setTextDraft] = useState("");
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(initialInfoMsg);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const recorderRef = useRef<LiveAudioRecorder | null>(null);
  const activeRecordingIdRef = useRef<string | null>(null);
  const waveformUnlistenRef = useRef<(() => void) | undefined>(undefined);
  const lastActivateNonceRef = useRef<number | null>(null);
  const toggleRecordingRef = useRef<() => Promise<void>>(async () => {});
  const unmountedRef = useRef(false);

  useEffect(() => {
    if (initialModelStatus !== undefined) {
      setModelStatus(initialModelStatus);
    }
  }, [initialModelStatus]);

  // Query speech-recognition status and subscribe to background preparation progress events.
  useEffect(() => {
    if (!isTauriRuntime()) return;

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    if (initialModelStatus === undefined) {
      commands
        .getVoiceModelStatus()
        .then((status) => {
          if (!cancelled) {
            setModelStatus(status);
          }
        })
        .catch(() => {
          // Keep default status if backend hasn't initialized speech recognition yet.
        });
    }

    listen<VoiceModelStatus>(VOICE_PROGRESS_EVENT, (event) => {
      if (!cancelled) {
        setModelStatus(event.payload);
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Non-fatal in preview or restricted WebView contexts.
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [initialModelStatus]);

  // Subscribe to native backend waveform events while running inside Tauri.
  useEffect(() => {
    if (!isTauriRuntime()) return;

    let cancelled = false;
    listen<VoiceWaveformPayload>(VOICE_WAVEFORM_EVENT, (event) => {
      if (cancelled) return;
      const activeId = activeRecordingIdRef.current;
      if (!activeId) return;
      if (event.payload.recording_id && event.payload.recording_id !== activeId) {
        return;
      }
      setWaveformBars(normalizeNativeWaveformBars(event.payload.bars));
    })
      .then((unlistenFn) => {
        if (cancelled) {
          unlistenFn();
        } else {
          waveformUnlistenRef.current = unlistenFn;
        }
      })
      .catch(() => {
        // Non-fatal if event subscription fails outside full Tauri runtime.
      });

    return () => {
      cancelled = true;
      waveformUnlistenRef.current?.();
      waveformUnlistenRef.current = undefined;
    };
  }, []);

  // Ensure active native or browser audio capture is released on unmount.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const activeNativeId = activeRecordingIdRef.current;
      if (activeNativeId) {
        activeRecordingIdRef.current = null;
        void invokeCancelVoiceRecording(activeNativeId).catch(() => {});
      }
      void recorderRef.current?.abort();
      recorderRef.current = null;
    };
  }, []);

  const handlePrepareModel = useCallback(async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setModelStatus((prev) => ({ ...prev, state: "downloading", progress_pct: prev.progress_pct }));
    try {
      const next = onPrepareModel
        ? await onPrepareModel()
        : isTauriRuntime()
          ? await commands.prepareVoiceModel()
          : { ...DEFAULT_VOICE_MODEL_STATUS, state: "ready" as const, progress_pct: 100 };
      setModelStatus(next);
    } catch (err) {
      const message = formatVoiceError(err);
      setModelStatus((prev) => ({ ...prev, state: "error", message }));
      setErrorMsg(message);
    }
  }, [onPrepareModel]);

  async function handleCancelRecording() {
    if (phase !== "recording") return;
    setWaveformBars([...IDLE_WAVEFORM_BARS]);

    const nativeId = activeRecordingIdRef.current;
    activeRecordingIdRef.current = null;
    const webRecorder = recorderRef.current;
    recorderRef.current = null;

    try {
      if (nativeId) {
        await invokeCancelVoiceRecording(nativeId);
      } else if (webRecorder) {
        await webRecorder.abort();
      }
    } catch {
      // Ignore cancellation cleanup failures.
    }
    setPhase("idle");
  }

  async function handleToggleRecording() {
    if (phase === "transcribing") return;

    if (phase === "recording") {
      const nativeId = activeRecordingIdRef.current;
      activeRecordingIdRef.current = null;
      const activeRecorder = recorderRef.current;
      recorderRef.current = null;
      setPhase("transcribing");
      setWaveformBars([...IDLE_WAVEFORM_BARS]);

      try {
        const hintPrompt = buildInitialPrompt(
          selectedAnchor?.file_path ?? activeFilePath,
          activeSymbols,
        );

        let result: TranscriptionResult;
        if (nativeId) {
          result = await invokeStopAndTranscribeVoice(nativeId, hintPrompt);
        } else if (activeRecorder) {
          const recorded = await activeRecorder.stop();
          if (onTranscribe) {
            result = await withVoiceTranscriptionTimeout(
              onTranscribe(recorded.wavBase64, hintPrompt),
            );
          } else if (isTauriRuntime()) {
            result = await withVoiceTranscriptionTimeout(
              commands.transcribeAudioBase64(recorded.wavBase64, hintPrompt),
            );
          } else {
            throw new Error(
              "ローカル音声認識は Tauri デスクトップ起動時（just dev）に動作します。",
            );
          }
        } else {
          setPhase("idle");
          return;
        }

        const outcome = resolveVoiceDockTranscript(result.text);
        if (unmountedRef.current) return;
        if (outcome.kind === "submit") {
          setInfoMsg(null);
          setLastTranscript(outcome.text);
          await onSubmitQuestion?.(outcome.text, selectedAnchor ?? null, "voice");
        } else {
          setLastTranscript(null);
          setInfoMsg(outcome.notice);
        }
        if (!unmountedRef.current) {
          setPhase("idle");
        }
      } catch (err) {
        if (!unmountedRef.current) {
          setInfoMsg(null);
          setErrorMsg(formatVoiceError(err));
          setPhase("error");
        }
      }
      return;
    }

    // Start recording: native Tauri audio backend first; Web Audio fallback only in browser mode.
    setErrorMsg(null);
    setInfoMsg(null);
    setLastTranscript(null);
    try {
      if (shouldUseNativeVoiceCapture(Boolean(onTranscribe))) {
        const started = await invokeStartVoiceRecording();
        if (unmountedRef.current) {
          void invokeCancelVoiceRecording(started.recording_id).catch(() => {});
          return;
        }
        activeRecordingIdRef.current = started.recording_id;
        setPhase("recording");
        return;
      }

      const recorder = await startLiveAudioRecorder((bars) => {
        if (!unmountedRef.current) {
          setWaveformBars(bars);
        }
      });
      if (unmountedRef.current) {
        void recorder.abort().catch(() => {});
        return;
      }
      recorderRef.current = recorder;
      setPhase("recording");
    } catch (err) {
      activeRecordingIdRef.current = null;
      if (!unmountedRef.current) {
        setErrorMsg(formatVoiceError(err));
        setPhase("error");
        setTextInputOpen(true);
      }
    }
  }

  async function handleSubmitText() {
    const trimmed = textDraft.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setLastTranscript(trimmed);
    setTextDraft("");
    await onSubmitQuestion?.(trimmed, selectedAnchor ?? null, "text");
  }

  toggleRecordingRef.current = handleToggleRecording;

  useEffect(() => {
    if (!activateVoiceSignal) return;
    if (lastActivateNonceRef.current === activateVoiceSignal.nonce) return;
    lastActivateNonceRef.current = activateVoiceSignal.nonce;
    if (phase === "idle" || phase === "error") {
      void toggleRecordingRef.current();
    }
  }, [activateVoiceSignal, phase]);

  const downloadPct = clampProgressPct(modelStatus.progress_pct);
  const anchorChip = selectedAnchor ? formatVoiceAnchorChip(selectedAnchor) : null;
  const providerChip = formatVoiceProviderChip(provider, modelId, effort);
  const statusLabel = getVoiceModelStatusLabel(modelStatus);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4">
      {/* Error / Info / Transcript Feedback Banner */}
      {(errorMsg || infoMsg || lastTranscript) && (
        <div
          data-testid="voice-dock-banner"
          className={`pointer-events-auto flex max-w-xl items-center gap-2 rounded-lg border px-3 py-1.5 text-xs shadow-lg ${
            errorMsg
              ? "border-[var(--gb-error)]/50 bg-[var(--gb-surface)]/95 text-red-200"
              : infoMsg
                ? "border-[var(--gb-border)] bg-[var(--gb-surface)]/95 text-[var(--gb-muted)]"
                : "border-[var(--gb-teal)]/40 bg-[var(--gb-surface)]/95 text-[var(--gb-fg)]"
          }`}
        >
          <span className="truncate">{errorMsg ?? infoMsg ?? `送信: "${lastTranscript}"`}</span>
          <button
            type="button"
            onClick={() => {
              setErrorMsg(null);
              setInfoMsg(null);
              setLastTranscript(null);
            }}
            aria-label="通知を閉じる"
            className="shrink-0 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Collapsible Text Input Fallback */}
      {textInputOpen && (
        <form
          data-testid="voice-text-fallback"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmitText();
          }}
          className="pointer-events-auto flex w-full max-w-lg items-center gap-2 rounded-full border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 px-3 py-1.5 text-xs shadow-xl"
        >
          <input
            type="text"
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            placeholder={
              anchorChip
                ? `${anchorChip} への質問・レビュー指摘を入力...`
                : "質問やレビュー指摘を入力..."
            }
            aria-label="音声の代わりにテキストで質問を入力"
            className="min-w-0 flex-1 bg-transparent px-2 py-0.5 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none"
          />
          <button
            type="submit"
            disabled={!textDraft.trim()}
            aria-label="テキスト質問を送信"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--gb-primary)] px-3 py-1 font-medium text-[11px] text-white hover:opacity-90 disabled:opacity-40"
          >
            <Send className="h-3 w-3" />
            <span>Ask</span>
          </button>
        </form>
      )}

      {/* Main Floating Voice Pill */}
      <div
        data-testid="voice-dock-pill"
        className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-full border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 px-3.5 py-1.5 text-xs shadow-2xl"
      >
        {/* Live Waveform Visualizer */}
        <div
          aria-hidden="true"
          data-testid="voice-waveform"
          className="flex h-6 items-center gap-[2px] px-1"
        >
          {WAVEFORM_BAR_SLOTS.map((slot) => {
            const level = waveformBars[slot] ?? 0.15;
            const heightPx = Math.max(4, Math.round(level * 22));
            return (
              <span
                key={`wf-bar-${slot}`}
                style={{ height: `${heightPx}px` }}
                className={`w-[2px] rounded-full transition-all duration-100 ${
                  phase === "recording" ? "bg-cyan-400" : "bg-[var(--gb-teal)]/45"
                }`}
              />
            );
          })}
        </div>

        {/* Record / Stop Circular Button */}
        <button
          type="button"
          onClick={() => void handleToggleRecording()}
          disabled={phase === "transcribing"}
          aria-label={
            phase === "recording"
              ? "音声録音を停止して文字起こし"
              : phase === "transcribing"
                ? "文字起こし中"
                : "音声録音を開始"
          }
          aria-pressed={phase === "recording"}
          data-testid="voice-record-btn"
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all ${
            phase === "recording"
              ? "bg-[var(--gb-error)] text-white shadow-[0_0_12px_rgba(239,68,68,0.55)]"
              : phase === "transcribing"
                ? "bg-[var(--gb-elevated)] text-[var(--gb-primary)]"
                : "bg-[var(--gb-primary)]/20 text-[var(--gb-primary)] hover:bg-[var(--gb-primary)]/35"
          }`}
        >
          {phase === "transcribing" ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : phase === "recording" ? (
            <Square className="h-3.5 w-3.5 fill-current" />
          ) : (
            <Mic className="h-4 w-4" />
          )}
        </button>

        {phase === "recording" && (
          <button
            type="button"
            onClick={() => void handleCancelRecording()}
            aria-label="録音をキャンセル"
            data-testid="voice-cancel-btn"
            title="録音をキャンセル"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-error)]/60 hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Status / Speech Recognition Preparation State */}
        {phase === "recording" ? (
          <div
            data-testid="voice-status-listening"
            className="flex items-center gap-1.5 font-medium text-[var(--gb-fg)]"
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />
            <span>音声認識中...</span>
          </div>
        ) : phase === "transcribing" ? (
          <span
            data-testid="voice-status-transcribing"
            className="font-medium text-[var(--gb-primary)]"
          >
            文字起こし中...
          </span>
        ) : modelStatus.state === "downloading" ? (
          <div
            data-testid="voice-model-downloading"
            className="flex items-center gap-2 rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-elevated)] px-2.5 py-1"
          >
            <Download className="h-3 w-3 shrink-0 text-[var(--gb-primary)]" />
            <span className="text-[11px] text-[var(--gb-fg)]">{statusLabel}</span>
            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--gb-bg)]">
              <div
                style={{ width: `${downloadPct}%` }}
                className="h-full rounded-full bg-[var(--gb-primary)] transition-all"
              />
            </div>
          </div>
        ) : modelStatus.state === "not_downloaded" || modelStatus.state === "error" ? (
          <button
            type="button"
            onClick={() => void handlePrepareModel()}
            data-testid="voice-prepare-model-btn"
            title={getVoiceModelTooltip(modelStatus)}
            className="inline-flex items-center gap-1 rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
          >
            <Download className="h-3 w-3 text-[var(--gb-teal)]" />
            <span>{statusLabel}</span>
          </button>
        ) : (
          <span data-testid="voice-status-ready" className="text-[11px] text-[var(--gb-muted)]">
            {statusLabel}
          </span>
        )}

        {/* Selected CodeAnchor Chip */}
        {anchorChip && (
          <span
            data-testid="voice-anchor-chip"
            className="rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--gb-fg)]"
            title={selectedAnchor?.file_path}
          >
            {anchorChip}
          </span>
        )}

        {/* Active Provider / Model / Effort Chip */}
        <span
          data-testid="voice-provider-chip"
          className="rounded-full border border-[var(--gb-teal)]/35 bg-[var(--gb-teal)]/15 px-2.5 py-0.5 font-mono text-[11px] text-teal-200"
        >
          {providerChip}
        </span>

        {/* Keyboard Text Input Fallback Toggle */}
        <button
          type="button"
          onClick={() => setTextInputOpen((prev) => !prev)}
          aria-expanded={textInputOpen}
          aria-label="テキスト入力を開く"
          data-testid="voice-text-toggle-btn"
          title="マイクを使わずにテキストで質問を入力"
          className={`flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${
            textInputOpen
              ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
              : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          }`}
        >
          <Keyboard className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
