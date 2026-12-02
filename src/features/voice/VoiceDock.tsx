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
} from "../../generated/bindings";
import { type LiveAudioRecorder, startLiveAudioRecorder } from "./audioRecorder";
import {
  clampProgressPct,
  DEFAULT_VOICE_MODEL_STATUS,
  formatVoiceAnchorChip,
  formatVoiceError,
  formatVoiceProviderChip,
  IDLE_WAVEFORM_BARS,
  isTauriRuntime,
  VOICE_PROGRESS_EVENT,
  type VoiceDockPhase,
  WAVEFORM_BAR_SLOTS,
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
  initialTextInputOpen?: boolean;
}

/**
 * Slim bottom-center floating voice bar matching `gitbrief-diff-fullscreen.png`:
 * live waveform visualizer, 16kHz mono WAV capture + Whisper transcription,
 * Whisper download progress, selected CodeAnchor chip, provider pill, and text fallback.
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
  initialTextInputOpen = false,
}: VoiceDockProps) {
  const [phase, setPhase] = useState<VoiceDockPhase>(initialPhase);
  const [waveformBars, setWaveformBars] = useState<number[]>(() => [...IDLE_WAVEFORM_BARS]);
  const [modelStatus, setModelStatus] = useState<VoiceModelStatus>(
    initialModelStatus ?? DEFAULT_VOICE_MODEL_STATUS,
  );
  const [textInputOpen, setTextInputOpen] = useState(initialTextInputOpen);
  const [textDraft, setTextDraft] = useState("");
  const [lastTranscript, setLastTranscript] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const recorderRef = useRef<LiveAudioRecorder | null>(null);

  useEffect(() => {
    if (initialModelStatus !== undefined) {
      setModelStatus(initialModelStatus);
    }
  }, [initialModelStatus]);

  // Query Whisper model status and subscribe to Tauri download progress events.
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
          // Keep default status if backend hasn't initialized Whisper yet.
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

  // Ensure live audio stream is released on unmount.
  useEffect(() => {
    return () => {
      void recorderRef.current?.abort();
      recorderRef.current = null;
    };
  }, []);

  const handlePrepareModel = useCallback(async () => {
    setErrorMsg(null);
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

  async function handleToggleRecording() {
    if (phase === "transcribing") return;

    if (phase === "recording") {
      const activeRecorder = recorderRef.current;
      recorderRef.current = null;
      setPhase("transcribing");
      setWaveformBars([...IDLE_WAVEFORM_BARS]);

      try {
        if (!activeRecorder) {
          setPhase("idle");
          return;
        }
        const recorded = await activeRecorder.stop();
        const hintPrompt = buildInitialPrompt(
          selectedAnchor?.file_path ?? activeFilePath,
          activeSymbols,
        );

        let result: TranscriptionResult;
        if (onTranscribe) {
          result = await onTranscribe(recorded.wavBase64, hintPrompt);
        } else if (isTauriRuntime()) {
          result = await commands.transcribeAudioBase64(recorded.wavBase64, hintPrompt);
        } else {
          throw new Error(
            "ローカル Whisper 文字起こしは Tauri デスクトップ起動時（just dev）に動作します。",
          );
        }

        const spokenText = result.text.trim();
        if (spokenText) {
          setLastTranscript(spokenText);
          await onSubmitQuestion?.(spokenText, selectedAnchor ?? null, "voice");
        }
        setPhase("idle");
      } catch (err) {
        setErrorMsg(formatVoiceError(err));
        setPhase("error");
      }
      return;
    }

    // Start recording
    setErrorMsg(null);
    setLastTranscript(null);
    try {
      const recorder = await startLiveAudioRecorder((bars) => {
        setWaveformBars(bars);
      });
      recorderRef.current = recorder;
      setPhase("recording");
    } catch (err) {
      setErrorMsg(formatVoiceError(err));
      setPhase("error");
      setTextInputOpen(true);
    }
  }

  async function handleSubmitText() {
    const trimmed = textDraft.trim();
    if (!trimmed) return;
    setErrorMsg(null);
    setLastTranscript(trimmed);
    setTextDraft("");
    await onSubmitQuestion?.(trimmed, selectedAnchor ?? null, "text");
  }

  const downloadPct = clampProgressPct(modelStatus.progress_pct);
  const anchorChip = selectedAnchor ? formatVoiceAnchorChip(selectedAnchor) : null;
  const providerChip = formatVoiceProviderChip(provider, modelId, effort);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex flex-col items-center gap-2 px-4">
      {/* Error / Transcript Feedback Banner */}
      {(errorMsg || lastTranscript) && (
        <div
          data-testid="voice-dock-banner"
          className={`pointer-events-auto flex max-w-xl items-center gap-2 rounded-lg border px-3 py-1.5 text-xs shadow-lg backdrop-blur ${
            errorMsg
              ? "border-[var(--gb-error)]/50 bg-[var(--gb-surface)]/95 text-red-200"
              : "border-[var(--gb-teal)]/40 bg-[var(--gb-surface)]/95 text-[var(--gb-fg)]"
          }`}
        >
          <span className="truncate">{errorMsg ?? `送信: "${lastTranscript}"`}</span>
          <button
            type="button"
            onClick={() => {
              setErrorMsg(null);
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
          className="pointer-events-auto flex w-full max-w-lg items-center gap-2 rounded-full border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 px-3 py-1.5 text-xs shadow-xl backdrop-blur"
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
        className="pointer-events-auto flex flex-wrap items-center justify-center gap-2.5 rounded-full border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 px-3.5 py-1.5 text-xs shadow-2xl backdrop-blur"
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

        {/* Status / Whisper Model Download State */}
        {phase === "recording" ? (
          <div
            data-testid="voice-status-listening"
            className="flex items-center gap-1.5 font-medium text-[var(--gb-fg)]"
          >
            <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />
            <span>Listening...</span>
          </div>
        ) : phase === "transcribing" ? (
          <span
            data-testid="voice-status-transcribing"
            className="font-medium text-[var(--gb-primary)]"
          >
            Transcribing...
          </span>
        ) : modelStatus.state === "downloading" ? (
          <div
            data-testid="voice-model-downloading"
            className="flex items-center gap-2 rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-elevated)] px-2.5 py-1"
          >
            <span className="text-[11px] text-[var(--gb-fg)]">Whisper DL {downloadPct}%</span>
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
            title={modelStatus.message ?? "初回 Whisper モデルを取得"}
            className="inline-flex items-center gap-1 rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
          >
            <Download className="h-3 w-3 text-[var(--gb-teal)]" />
            <span>{modelStatus.state === "error" ? "Retry Whisper" : "Prepare Whisper"}</span>
          </button>
        ) : (
          <span data-testid="voice-status-ready" className="text-[11px] text-[var(--gb-muted)]">
            Whisper Ready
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
