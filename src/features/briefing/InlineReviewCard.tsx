import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  ExternalLink,
  GitPullRequest,
  Loader2,
  MessageSquare,
  Mic,
  Send,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type EffortLevel,
  type GhContextItem,
  type GhDiffSide,
  type PostPrInlineCommentRequest,
  type PostPrInlineCommentResult,
  type SendFixRequest,
  type SendFixResult,
  type VoiceReviewReply,
  type VoiceReviewRequest,
} from "../../generated/bindings";
import { mergeDictatedText, VoiceDictateButton } from "../voice/VoiceDictateButton";
import {
  buildFixInstruction,
  buildGhInlineCommentBody,
  buildPreviewPostPrInlineCommentResult,
  EFFORT_SHORT_LABELS,
  filterOpenPullRequests,
  formatBriefingError,
  formatCodeAnchorLines,
  formatDiffSideLabel,
  formatGhItemOptionLabel,
  formatGhSuggestionBlock,
  getAlternativeProviders,
  hasInlineCardDraftContent,
  type InlineReviewCardMode,
  type InlineReviewMessage,
  invokePostPrInlineComment,
  isOverlayDismissKey,
  isSafeExternalUrl,
  isSuggestionSupportedOnSide,
  isTauriRuntime,
  PROVIDER_SHORT_NAMES,
  resolveInlineDraftTextForParent,
} from "./briefingModel";

export type { InlineReviewCardMode, InlineReviewMessage };

export interface InlineReviewCardProps {
  anchor: CodeAnchor;
  sourceLabel: string;
  provider: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  effort: EffortLevel;
  messages: InlineReviewMessage[];
  sessionId?: string | null;
  repoPath?: string | null;
  target?: DiffTarget;
  fixInstruction?: string;
  collapsed?: boolean;
  initialDraft?: string;
  autoFocusInput?: boolean;
  diffSide?: GhDiffSide;
  selectedLinesText?: string;
  activePrNumber?: number | null;
  availablePrs?: GhContextItem[];
  initialMode?: InlineReviewCardMode;
  initialGhResult?: PostPrInlineCommentResult | null;
  onCollapse?: () => void;
  onExpand?: () => void;
  onClose?: () => void;
  onDraftChange?: (draft: string, hasContent: boolean) => void;
  onChangeProvider?: (provider: AiProviderKind) => void;
  onAppendMessage?: (message: InlineReviewMessage, nextSessionId?: string | null) => void;
  onFixApplied?: (result: SendFixResult) => void;
  onAskQuestion?: (request: VoiceReviewRequest) => Promise<VoiceReviewReply>;
  onSendFix?: (request: SendFixRequest) => Promise<SendFixResult>;
  onPostGhComment?: (request: PostPrInlineCommentRequest) => Promise<PostPrInlineCommentResult>;
}

const DEFAULT_TARGET: DiffTarget = { kind: "working_tree" };

/**
 * Inline AI review & GitHub PR comment/suggestion card inserted directly beneath an anchored diff row.
 * Never consumes a permanent side column, preserving 100% Diff width.
 */
export function InlineReviewCard({
  anchor,
  sourceLabel,
  provider,
  modelId,
  availableModelIds = [],
  effort,
  messages,
  sessionId = null,
  repoPath = null,
  target = DEFAULT_TARGET,
  fixInstruction,
  collapsed = false,
  initialDraft = "",
  autoFocusInput = false,
  diffSide = "right",
  selectedLinesText = "",
  activePrNumber = null,
  availablePrs,
  initialMode = "ai",
  initialGhResult = null,
  onCollapse,
  onExpand,
  onClose,
  onDraftChange,
  onChangeProvider,
  onAppendMessage,
  onFixApplied,
  onAskQuestion,
  onSendFix,
  onPostGhComment,
}: InlineReviewCardProps) {
  const [mode, setMode] = useState<InlineReviewCardMode>(initialMode);
  const [followUpInput, setFollowUpInput] = useState(initialDraft);
  const [asking, setAsking] = useState(false);
  const [sendingFix, setSendingFix] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fixResult, setFixResult] = useState<SendFixResult | null>(null);
  const [localMessages, setLocalMessages] = useState<InlineReviewMessage[]>([]);
  const [localSessions, setLocalSessions] = useState<
    Partial<Record<AiProviderKind, string | null>>
  >({});
  const [localDismissed, setLocalDismissed] = useState(false);

  const [selectedPrNumber, setSelectedPrNumber] = useState<number | null>(activePrNumber ?? null);
  const [ghComment, setGhComment] = useState("");
  const [ghSuggestionEnabled, setGhSuggestionEnabled] = useState(false);
  const [ghSuggestionCode, setGhSuggestionCode] = useState(selectedLinesText);
  const [postingGh, setPostingGh] = useState(false);
  const [ghResult, setGhResult] = useState<PostPrInlineCommentResult | null>(initialGhResult);

  const anchorSyncKey = `${anchor.file_path}:${anchor.start_line}-${anchor.end_line}:${diffSide}:${selectedLinesText}`;
  const prevAnchorSyncKeyRef = useRef(anchorSyncKey);
  useEffect(() => {
    if (prevAnchorSyncKeyRef.current !== anchorSyncKey) {
      prevAnchorSyncKeyRef.current = anchorSyncKey;
      setGhSuggestionCode(selectedLinesText);
    }
  }, [anchorSyncKey, selectedLinesText]);

  const cardRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ghTextareaRef = useRef<HTMLTextAreaElement>(null);

  const effectiveModelId = modelId?.trim() || "default";
  const effectiveSessionId = sessionId ?? localSessions[provider] ?? null;
  const displayedMessages = [...messages, ...localMessages];
  const lineRange = formatCodeAnchorLines(anchor);
  const providerShort = PROVIDER_SHORT_NAMES[provider];
  const alternativeProviders = getAlternativeProviders(provider);
  const openPrs = useMemo(() => filterOpenPullRequests(availablePrs), [availablePrs]);
  const effectivePrNumber = selectedPrNumber ?? activePrNumber ?? null;
  const suggestionSupported = isSuggestionSupportedOnSide(diffSide);

  useEffect(() => {
    if (typeof activePrNumber === "number" && activePrNumber > 0) {
      setSelectedPrNumber((prev) => prev ?? activePrNumber);
    }
  }, [activePrNumber]);

  const syncDraftToParent = useCallback(
    (next: {
      aiDraft: string;
      ghComment: string;
      ghSuggestionEnabled: boolean;
      ghSuggestionCode: string;
    }) => {
      const hasContent = hasInlineCardDraftContent(next);
      const draftText = resolveInlineDraftTextForParent(next);
      onDraftChange?.(draftText, hasContent);
    },
    [onDraftChange],
  );

  const updateDraft = useCallback(
    (nextDraft: string) => {
      setFollowUpInput(nextDraft);
      syncDraftToParent({
        aiDraft: nextDraft,
        ghComment,
        ghSuggestionEnabled,
        ghSuggestionCode,
      });
    },
    [ghComment, ghSuggestionEnabled, ghSuggestionCode, syncDraftToParent],
  );

  const updateGhState = useCallback(
    (next: { ghComment?: string; ghSuggestionEnabled?: boolean; ghSuggestionCode?: string }) => {
      const nextComment = next.ghComment !== undefined ? next.ghComment : ghComment;
      const nextEnabled =
        next.ghSuggestionEnabled !== undefined ? next.ghSuggestionEnabled : ghSuggestionEnabled;
      const nextCode =
        next.ghSuggestionCode !== undefined ? next.ghSuggestionCode : ghSuggestionCode;
      if (next.ghComment !== undefined) setGhComment(next.ghComment);
      if (next.ghSuggestionEnabled !== undefined) {
        setGhSuggestionEnabled(next.ghSuggestionEnabled);
      }
      if (next.ghSuggestionCode !== undefined) setGhSuggestionCode(next.ghSuggestionCode);
      syncDraftToParent({
        aiDraft: followUpInput,
        ghComment: nextComment,
        ghSuggestionEnabled: nextEnabled,
        ghSuggestionCode: nextCode,
      });
    },
    [followUpInput, ghComment, ghSuggestionEnabled, ghSuggestionCode, syncDraftToParent],
  );

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      setLocalDismissed(true);
    }
  }, [onClose]);

  useEffect(() => {
    if (!autoFocusInput || collapsed || localDismissed) return;
    if (mode === "github") {
      ghTextareaRef.current?.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [autoFocusInput, collapsed, localDismissed, mode]);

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
      setLocalSessions((prev) => ({ ...prev, [provider]: nextSessionId }));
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
        setLocalSessions((prev) => ({ ...prev, [provider]: result.session_id }));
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

  const finalGhBody = buildGhInlineCommentBody({
    comment: ghComment,
    suggestionEnabled: ghSuggestionEnabled,
    suggestionCode: ghSuggestionCode,
    side: diffSide,
  });

  function handleToggleSuggestion() {
    if (!suggestionSupported) return;
    const nextEnabled = !ghSuggestionEnabled;
    const nextCode =
      nextEnabled && ghSuggestionCode.length === 0 && selectedLinesText
        ? selectedLinesText
        : ghSuggestionCode;
    updateGhState({
      ghSuggestionEnabled: nextEnabled,
      ghSuggestionCode: nextCode,
    });
  }

  function handleInsertSuggestionIntoComment() {
    if (!suggestionSupported) return;
    const block = formatGhSuggestionBlock(ghSuggestionCode);
    const nextComment = ghComment.trim() ? `${ghComment.trimEnd()}\n\n${block}` : block;
    updateGhState({
      ghComment: nextComment,
      ghSuggestionEnabled: false,
    });
  }

  async function handleSubmitGhComment() {
    if (postingGh) return;
    if (!effectivePrNumber) {
      setError("投稿先の Pull Request を選択してください。");
      return;
    }
    if (!finalGhBody.trim()) {
      setError("GitHub レビューコメントまたは修正提案を入力してください。");
      return;
    }

    setError(null);
    setPostingGh(true);

    const request: PostPrInlineCommentRequest = {
      repo_path: repoPath ?? "",
      pr_number: effectivePrNumber,
      file_path: anchor.file_path,
      start_line: Math.min(anchor.start_line, anchor.end_line),
      end_line: Math.max(anchor.start_line, anchor.end_line),
      side: diffSide,
      body: finalGhBody,
    };

    try {
      let result: PostPrInlineCommentResult;
      if (onPostGhComment) {
        result = await onPostGhComment(request);
      } else if (isTauriRuntime() && repoPath) {
        result = await invokePostPrInlineComment(request);
      } else {
        const matchedPr = openPrs.find((p) => p.number === effectivePrNumber);
        result = buildPreviewPostPrInlineCommentResult(request, matchedPr?.url);
      }

      setGhResult(result);
      updateGhState({
        ghComment: "",
        ghSuggestionEnabled: false,
        ghSuggestionCode: selectedLinesText,
      });
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setPostingGh(false);
    }
  }

  if (collapsed) {
    const hasGhDraft = ghComment.trim().length > 0 || ghSuggestionEnabled;
    return (
      <section
        ref={cardRef}
        aria-label={`${sourceLabel} · ${lineRange}`}
        data-testid="inline-review-card-collapsed"
        className="mx-3 my-1.5 flex items-center justify-between gap-3 rounded-lg border border-[var(--gb-primary)]/50 bg-[var(--gb-surface)]/95 px-3 py-1.5 text-xs shadow-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          {mode === "github" ? (
            <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
          )}
          <span className="truncate font-medium text-[var(--gb-fg)]">
            {sourceLabel} · {lineRange}
          </span>
          <span className="font-mono text-[10px] text-[var(--gb-muted)]">
            ({displayedMessages.length} messages{hasGhDraft ? " · GitHub 下書き" : ""})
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
          {mode === "github" ? (
            <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
          )}
          <span className="truncate font-semibold text-[var(--gb-fg)]">
            {sourceLabel} · {lineRange}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {mode === "ai" && (
            <span
              data-testid="inline-review-provider-pill"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-primary)]/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-200"
            >
              <Sparkles className="h-3 w-3 text-[var(--gb-primary)]" />
              <span>
                {providerShort} {effectiveModelId} · {EFFORT_SHORT_LABELS[effort]}
              </span>
            </span>
          )}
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

      {/* Mode Switcher Tabs: AI 質問・修正 ⇄ GitHub コメント / 修正提案 */}
      <div
        role="tablist"
        aria-label="インラインレビューモード"
        className="mb-3 inline-flex items-center rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)] p-0.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === "ai"}
          data-testid="inline-mode-ai-btn"
          onClick={() => {
            setError(null);
            setMode("ai");
          }}
          className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
            mode === "ai"
              ? "bg-[var(--gb-primary)] text-white shadow-sm"
              : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          }`}
        >
          <Sparkles className="h-3 w-3" />
          <span>AI 質問・修正</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "github"}
          data-testid="inline-mode-gh-btn"
          onClick={() => {
            setError(null);
            setMode("github");
          }}
          className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
            mode === "github"
              ? "bg-[var(--gb-teal)] text-slate-950 shadow-sm"
              : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          }`}
        >
          <GitPullRequest className="h-3 w-3" />
          <span>GitHub コメント / 修正提案</span>
        </button>
      </div>

      {error && (
        <div
          data-testid="inline-review-error"
          className="mb-2.5 flex items-center gap-2 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-2.5 py-1.5 text-[11px] text-red-200"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
          <span>{error}</span>
        </div>
      )}

      {mode === "ai" ? (
        <>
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
            <VoiceDictateButton
              kind="ai_question"
              repoPath={repoPath}
              provider={provider}
              modelId={modelId}
              availableModelIds={availableModelIds}
              filePath={anchor.file_path}
              anchor={anchor}
              disabled={asking || sendingFix}
              label="音声"
              onApplyText={(text) => updateDraft(mergeDictatedText(followUpInput, text, true))}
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
        </>
      ) : (
        /* GitHub Inline Comment / Suggestion Mode */
        <form
          className="space-y-2.5"
          data-testid="inline-gh-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmitGhComment();
          }}
        >
          {/* Target Anchor, Diff Side & PR Selector */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/80 px-2.5 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate font-mono text-[11px] text-[var(--gb-fg)]">
                {anchor.file_path} · {lineRange}
              </span>
              <span
                data-testid="inline-gh-side-badge"
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  diffSide === "left"
                    ? "border-red-500/45 bg-red-500/15 text-red-200"
                    : "border-emerald-500/45 bg-emerald-500/15 text-emerald-200"
                }`}
              >
                {formatDiffSideLabel(diffSide)}
              </span>
            </div>

            {openPrs.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[var(--gb-muted)]">PR:</span>
                <div className="relative">
                  <select
                    aria-label="投稿先 Pull Request を選択"
                    data-testid="inline-gh-pr-select"
                    value={effectivePrNumber ?? ""}
                    onChange={(e) =>
                      setSelectedPrNumber(e.target.value ? Number(e.target.value) : null)
                    }
                    className="max-w-[260px] appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pr-7 pl-2 font-mono text-[11px] text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-teal)]"
                  >
                    {effectivePrNumber === null && (
                      <option value="" className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
                        Open PR を選択してください...
                      </option>
                    )}
                    {openPrs.map((pr) => (
                      <option
                        key={pr.number}
                        value={pr.number}
                        className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                      >
                        {formatGhItemOptionLabel(pr)}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    className="pointer-events-none absolute top-1/2 right-2 h-3 w-3 -translate-y-1/2 text-[var(--gb-muted)]"
                    aria-hidden="true"
                  />
                </div>
              </div>
            ) : effectivePrNumber !== null ? (
              <span
                data-testid="inline-gh-active-pr"
                className="rounded border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[11px] text-teal-200"
              >
                PR #{effectivePrNumber}
              </span>
            ) : (
              <span data-testid="inline-gh-no-pr-notice" className="text-[11px] text-amber-300">
                対象の PR が未選択です（Open PR なし）
              </span>
            )}
          </div>

          {ghResult && (
            <div
              data-testid="inline-gh-result"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--gb-success)]/45 bg-[var(--gb-success)]/15 px-2.5 py-2 text-[11px] text-emerald-200"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
                <span>{ghResult.summary}</span>
              </div>
              {isSafeExternalUrl(ghResult.url) && (
                <a
                  href={ghResult.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="inline-gh-result-link"
                  className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-blue-300 hover:underline"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>GitHub で開く</span>
                </a>
              )}
            </div>
          )}

          {/* GitHub Comment Textarea */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[11px] font-medium text-[var(--gb-muted)]">
              GitHub レビューコメント
            </span>
            <VoiceDictateButton
              kind="code_comment"
              repoPath={repoPath}
              provider={provider}
              modelId={modelId}
              availableModelIds={availableModelIds}
              filePath={anchor.file_path}
              anchor={anchor}
              disabled={postingGh}
              label="音声でコメント"
              onApplyText={(text) =>
                updateGhState({
                  ghComment: mergeDictatedText(ghComment, text, false),
                })
              }
            />
          </div>
          <textarea
            ref={ghTextareaRef}
            rows={3}
            value={ghComment}
            onChange={(e) => updateGhState({ ghComment: e.target.value })}
            onKeyDown={(e) => {
              if (isOverlayDismissKey(e.key)) {
                e.preventDefault();
                e.stopPropagation();
                handleClose();
                return;
              }
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSubmitGhComment();
              }
            }}
            placeholder="PR へのインラインレビューコメントを入力..."
            aria-label="GitHub レビューコメントを入力"
            data-testid="inline-gh-comment-input"
            className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-2 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-teal)]"
          />

          {/* Suggestion Block Helper */}
          {suggestionSupported ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  aria-pressed={ghSuggestionEnabled}
                  data-testid="inline-gh-suggestion-toggle"
                  onClick={handleToggleSuggestion}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    ghSuggestionEnabled
                      ? "border-[var(--gb-teal)]/70 bg-[var(--gb-teal)]/15 text-teal-200"
                      : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                  <span>修正提案を追加 (Suggestion)</span>
                </button>

                {ghSuggestionEnabled && (
                  <button
                    type="button"
                    data-testid="inline-gh-insert-suggestion-btn"
                    onClick={handleInsertSuggestionIntoComment}
                    className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
                  >
                    <span>本文へ挿入</span>
                  </button>
                )}
              </div>

              {ghSuggestionEnabled && (
                <div className="space-y-1 rounded-md border border-[var(--gb-teal)]/40 bg-[var(--gb-bg)]/90 p-2">
                  <div className="flex items-center justify-between text-[10px] text-[var(--gb-muted)]">
                    <span className="font-mono">```suggestion ({lineRange})</span>
                    <span>送信時にコメント本文へ自動合成されます</span>
                  </div>
                  <textarea
                    rows={Math.min(8, Math.max(2, ghSuggestionCode.split("\n").length || 2))}
                    value={ghSuggestionCode}
                    onChange={(e) => updateGhState({ ghSuggestionCode: e.target.value })}
                    onKeyDown={(e) => {
                      if (isOverlayDismissKey(e.key)) {
                        e.preventDefault();
                        e.stopPropagation();
                        handleClose();
                      }
                    }}
                    aria-label="修正提案コードを入力"
                    data-testid="inline-gh-suggestion-input"
                    placeholder="置き換え後のコードを入力..."
                    className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-emerald-100 placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-teal)]"
                  />
                </div>
              )}
            </div>
          ) : (
            <div
              data-testid="inline-gh-left-suggestion-note"
              className="rounded-md border border-amber-400/35 bg-amber-400/10 px-2.5 py-1.5 text-[11px] text-amber-200"
            >
              LEFT（削除側）行では GitHub 仕様により
              Suggestion（修正提案ブロック）を投稿できません。通常のレビューコメントのみ投稿できます。
            </div>
          )}

          {/* Submit & Collapse Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--gb-border)]/70 pt-2.5">
            <button
              type="button"
              onClick={onCollapse}
              data-testid="inline-collapse-btn"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-xs text-[var(--gb-muted)] transition-colors hover:text-[var(--gb-fg)]"
            >
              <ChevronUp className="h-3 w-3" />
              <span>Collapse</span>
            </button>

            <button
              type="submit"
              disabled={postingGh || !effectivePrNumber || !finalGhBody.trim()}
              data-testid="inline-gh-submit-btn"
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-teal)] px-3 py-1.5 font-medium text-xs text-slate-950 transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {postingGh ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>
                {ghSuggestionEnabled && suggestionSupported
                  ? "GitHub にコメント / 修正提案を投稿"
                  : "GitHub にコメントを投稿"}
              </span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
