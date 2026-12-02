import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquare,
  Mic,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type EffortLevel,
  type SendFixRequest,
  type SendFixResult,
  type VoiceReviewReply,
  type VoiceReviewRequest,
} from "../../generated/bindings";
import {
  buildFixInstruction,
  EFFORT_SHORT_LABELS,
  formatBriefingError,
  formatCodeAnchorLines,
  getAlternativeProviders,
  type InlineReviewMessage,
  isOverlayDismissKey,
  isTauriRuntime,
  PROVIDER_SHORT_NAMES,
} from "./briefingModel";

export type { InlineReviewMessage };

export interface InlineReviewCardProps {
  anchor: CodeAnchor;
  sourceLabel: string;
  provider: AiProviderKind;
  modelId?: string;
  effort: EffortLevel;
  messages: InlineReviewMessage[];
  sessionId?: string | null;
  repoPath?: string | null;
  target?: DiffTarget;
  fixInstruction?: string;
  collapsed?: boolean;
  initialDraft?: string;
  autoFocusInput?: boolean;
  onCollapse?: () => void;
  onExpand?: () => void;
  onClose?: () => void;
  onDraftChange?: (draft: string, hasContent: boolean) => void;
  onChangeProvider?: (provider: AiProviderKind) => void;
  onAppendMessage?: (message: InlineReviewMessage, nextSessionId?: string | null) => void;
  onFixApplied?: (result: SendFixResult) => void;
  onAskQuestion?: (request: VoiceReviewRequest) => Promise<VoiceReviewReply>;
  onSendFix?: (request: SendFixRequest) => Promise<SendFixResult>;
}

const DEFAULT_TARGET: DiffTarget = { kind: "working_tree" };

/**
 * Inline AI review & voice thread card inserted directly beneath an anchored diff row.
 * Never consumes a permanent side column, preserving 100% Diff width.
 */
export function InlineReviewCard({
  anchor,
  sourceLabel,
  provider,
  modelId,
  effort,
  messages,
  sessionId = null,
  repoPath = null,
  target = DEFAULT_TARGET,
  fixInstruction,
  collapsed = false,
  initialDraft = "",
  autoFocusInput = false,
  onCollapse,
  onExpand,
  onClose,
  onDraftChange,
  onChangeProvider,
  onAppendMessage,
  onFixApplied,
  onAskQuestion,
  onSendFix,
}: InlineReviewCardProps) {
  const [followUpInput, setFollowUpInput] = useState(initialDraft);
  const [asking, setAsking] = useState(false);
  const [sendingFix, setSendingFix] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fixResult, setFixResult] = useState<SendFixResult | null>(null);
  const [localMessages, setLocalMessages] = useState<InlineReviewMessage[]>([]);
  const [localSessionId, setLocalSessionId] = useState<string | null>(sessionId);
  const [localDismissed, setLocalDismissed] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const effectiveModelId = modelId?.trim() || "default";
  const effectiveSessionId = sessionId ?? localSessionId;
  const displayedMessages = [...messages, ...localMessages];
  const lineRange = formatCodeAnchorLines(anchor);
  const providerShort = PROVIDER_SHORT_NAMES[provider];
  const alternativeProviders = getAlternativeProviders(provider);

  const updateDraft = useCallback(
    (nextDraft: string) => {
      setFollowUpInput(nextDraft);
      onDraftChange?.(nextDraft, nextDraft.trim().length > 0);
    },
    [onDraftChange],
  );

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      setLocalDismissed(true);
    }
  }, [onClose]);

  useEffect(() => {
    if (autoFocusInput && !collapsed && !localDismissed) {
      inputRef.current?.focus();
    }
  }, [autoFocusInput, collapsed, localDismissed]);

  // Dismiss expanded inline card (or focused collapsed card) via Esc,
  // unless a modal dialog is open above it.
  useEffect(() => {
    if (localDismissed || typeof window === "undefined") return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isOverlayDismissKey(e.key)) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }
      if (collapsed) {
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (!activeEl || !cardRef.current?.contains(activeEl)) {
          return;
        }
      }
      e.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [collapsed, localDismissed, handleClose]);

  if (localDismissed && !onClose) {
    return null;
  }

  function pushMessage(message: InlineReviewMessage, nextSessionId?: string | null) {
    if (nextSessionId !== undefined) {
      setLocalSessionId(nextSessionId);
    }
    if (onAppendMessage) {
      onAppendMessage(message, nextSessionId);
    } else {
      setLocalMessages((prev) => [...prev, message]);
    }
  }

  async function submitQuestion(promptText: string, source: "voice" | "text") {
    const trimmed = promptText.trim();
    if (!trimmed || asking) return;

    setError(null);
    setAsking(true);

    pushMessage({
      id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      content: trimmed,
      source,
    });

    const request: VoiceReviewRequest = {
      repo_path: repoPath ?? "",
      target,
      anchor,
      prompt: trimmed,
      session_id: effectiveSessionId,
      provider,
      model_id: effectiveModelId,
      effort,
    };

    try {
      let reply: VoiceReviewReply;
      if (onAskQuestion) {
        reply = await onAskQuestion(request);
      } else if (isTauriRuntime() && repoPath) {
        reply = await commands.askReviewQuestion(request);
      } else {
        reply = {
          answer: `[Preview · ${providerShort}] ${anchor.file_path} (${lineRange}) についての追加説明です。実機起動時は CLI が実Diffと文脈を参照して回答します。`,
          suggested_fix_summary: null,
          session_id: effectiveSessionId,
        };
      }

      pushMessage(
        {
          id: `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          content: reply.answer,
          suggestedFixSummary: reply.suggested_fix_summary ?? null,
        },
        reply.session_id ?? effectiveSessionId,
      );
      updateDraft("");
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setAsking(false);
    }
  }

  async function handleSendFix() {
    if (sendingFix) return;
    setError(null);
    setSendingFix(true);

    const request: SendFixRequest = {
      repo_path: repoPath ?? "",
      target,
      anchor,
      instruction: buildFixInstruction(displayedMessages, fixInstruction),
      session_id: effectiveSessionId,
      provider,
      model_id: effectiveModelId,
      effort,
    };

    try {
      let result: SendFixResult;
      if (onSendFix) {
        result = await onSendFix(request);
      } else if (isTauriRuntime() && repoPath) {
        result = await commands.sendFixToAgent(request);
      } else {
        result = {
          summary: `[Preview] ${providerShort} へ修正指示を送信しました (${lineRange})`,
          session_id: effectiveSessionId,
          applied: true,
        };
      }

      setFixResult(result);
      if (result.session_id) {
        setLocalSessionId(result.session_id);
      }
      if (result.applied) {
        onFixApplied?.(result);
      }
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setSendingFix(false);
    }
  }

  if (collapsed) {
    return (
      <section
        ref={cardRef}
        aria-label={`${sourceLabel} · ${lineRange}`}
        data-testid="inline-review-card-collapsed"
        className="mx-3 my-1.5 flex items-center justify-between gap-3 rounded-lg border border-[var(--gb-primary)]/50 bg-[var(--gb-surface)]/95 px-3 py-1.5 text-xs shadow-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
          <span className="truncate font-medium text-[var(--gb-fg)]">
            {sourceLabel} · {lineRange}
          </span>
          <span className="font-mono text-[10px] text-[var(--gb-muted)]">
            ({displayedMessages.length} messages)
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onExpand}
            data-testid="inline-review-expand-btn"
            className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <ChevronDown className="h-3 w-3" />
            <span>Expand</span>
          </button>
          <button
            type="button"
            onClick={handleClose}
            aria-label="インラインコメントを閉じる"
            data-testid="inline-review-close-btn"
            title="閉じる (Esc)"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-error)]/60 hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      ref={cardRef}
      aria-label={`${sourceLabel} · ${lineRange}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (isOverlayDismissKey(e.key)) {
          e.preventDefault();
          e.stopPropagation();
          handleClose();
        }
      }}
      data-testid="inline-review-card"
      className="mx-3 my-2 rounded-xl border border-[var(--gb-primary)]/75 bg-[var(--gb-surface)] px-4 py-3 text-xs shadow-lg outline-none"
    >
      {/* Card Header */}
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
          <span className="truncate font-semibold text-[var(--gb-fg)]">
            {sourceLabel} · {lineRange}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid="inline-review-provider-pill"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-primary)]/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-200"
          >
            <Sparkles className="h-3 w-3 text-[var(--gb-primary)]" />
            <span>
              {providerShort} {effectiveModelId} · {EFFORT_SHORT_LABELS[effort]}
            </span>
          </span>
          <button
            type="button"
            onClick={handleClose}
            aria-label="インラインコメントを閉じる"
            data-testid="inline-review-close-btn"
            title="閉じる (Esc)"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-error)]/60 hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Conversation Thread History */}
      <div className="space-y-2.5">
        {displayedMessages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div
                key={msg.id}
                className="flex items-start gap-2 rounded-lg bg-[var(--gb-elevated)]/65 px-2.5 py-2 text-[var(--gb-fg)]"
              >
                {msg.source === "voice" ? (
                  <Mic className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
                ) : (
                  <MessageSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                )}
                <p className="leading-relaxed">&ldquo;{msg.content}&rdquo;</p>
              </div>
            );
          }

          return (
            <div key={msg.id} className="space-y-1.5 pl-1">
              <p className="whitespace-pre-wrap leading-relaxed text-[var(--gb-fg)]">
                {msg.content}
              </p>
              {msg.suggestedFixSummary && (
                <div className="flex items-start gap-1.5 rounded-md border border-[var(--gb-teal)]/35 bg-[var(--gb-teal)]/10 px-2.5 py-1.5 text-[11px] text-teal-200">
                  <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                  <span>
                    <strong className="font-semibold">Fix Proposal:</strong>{" "}
                    {msg.suggestedFixSummary}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {fixResult && (
        <div
          data-testid="inline-review-fix-result"
          className="mt-2.5 flex items-center gap-2 rounded-md border border-[var(--gb-success)]/40 bg-[var(--gb-success)]/15 px-2.5 py-1.5 text-[11px] text-emerald-200"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
          <span>{fixResult.summary}</span>
        </div>
      )}

      {error && (
        <div
          data-testid="inline-review-error"
          className="mt-2.5 flex items-center gap-2 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-2.5 py-1.5 text-[11px] text-red-200"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
          <span>{error}</span>
        </div>
      )}

      {/* Action Buttons Row */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleSendFix()}
          disabled={sendingFix}
          data-testid="inline-send-fix-btn"
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {sendingFix && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>Send Fix to {providerShort}</span>
        </button>

        <div
          data-testid="inline-switch-provider"
          className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-xs text-[var(--gb-fg)]"
        >
          <span className="text-[var(--gb-muted)]">Switch:</span>
          {alternativeProviders.map((alt, idx) => (
            <Fragment key={alt}>
              {idx > 0 && <span className="text-[var(--gb-muted)]">/</span>}
              <button
                type="button"
                onClick={() => onChangeProvider?.(alt)}
                data-switch-provider={alt}
                className="font-medium text-[var(--gb-fg)] transition-colors hover:text-[var(--gb-primary)]"
              >
                {PROVIDER_SHORT_NAMES[alt]}
              </button>
            </Fragment>
          ))}
        </div>

        <button
          type="button"
          onClick={() =>
            void submitQuestion(
              "この変更の設計意図・トレードオフ・境界ケースをさらに詳しく説明してください。",
              "text",
            )
          }
          disabled={asking}
          data-testid="inline-explain-more-btn"
          className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
        >
          {asking && <Loader2 className="h-3 w-3 animate-spin" />}
          <span>Explain More</span>
        </button>

        <button
          type="button"
          onClick={onCollapse}
          data-testid="inline-collapse-btn"
          className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-xs text-[var(--gb-muted)] transition-colors hover:text-[var(--gb-fg)]"
        >
          <ChevronUp className="h-3 w-3" />
          <span>Collapse</span>
        </button>
      </div>

      {/* Follow-up Question Input */}
      <form
        className="mt-2.5 flex items-center gap-2 border-t border-[var(--gb-border)]/70 pt-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          void submitQuestion(followUpInput, "text");
        }}
      >
        <input
          ref={inputRef}
          type="text"
          value={followUpInput}
          onChange={(e) => updateDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isOverlayDismissKey(e.key)) {
              e.preventDefault();
              e.stopPropagation();
              handleClose();
            }
          }}
          placeholder="追加の質問や修正指示を入力..."
          aria-label="追加の質問を入力"
          className="min-w-0 flex-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
        />
        <button
          type="submit"
          disabled={asking || !followUpInput.trim()}
          aria-label="追加質問を送信"
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
        >
          <Send className="h-3 w-3" />
          <span>Ask</span>
        </button>
      </form>
    </section>
  );
}
