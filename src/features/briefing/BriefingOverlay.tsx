import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  GitPullRequest,
  Loader2,
  MapPin,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AiProviderKind,
  type BriefingRequest,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type EffortLevel,
  type GhContextItem,
  type ReviewBriefing,
} from "../../generated/bindings";
import {
  buildPreviewBriefing,
  EFFORT_SHORT_LABELS,
  formatBriefingError,
  formatCodeAnchorChip,
  formatTargetBadge,
  isOverlayDismissKey,
  isTauriRuntime,
  PROVIDER_SHORT_NAMES,
} from "./briefingModel";

export interface BriefingOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  target: DiffTarget;
  provider: AiProviderKind;
  modelId?: string;
  effort: EffortLevel;
  ghItems?: GhContextItem[];
  onJumpToAnchor?: (anchor: CodeAnchor) => void;
  initialBriefing?: ReviewBriefing | null;
  onBriefingGenerated?: (briefing: ReviewBriefing) => void;
  onGenerateBriefing?: (request: BriefingRequest) => Promise<ReviewBriefing>;
}

type SelectedGhKey = "none" | `${"pull_request" | "issue"}:${number}`;

function ghItemToKey(item: GhContextItem): SelectedGhKey {
  return `${item.kind}:${item.number}`;
}

/**
 * Temporary overlay sheet opened by `✦ Brief Me` that presents structured
 * reviewer briefing (`1. Goal`, `2. Key Changes`, `3. What to Verify`)
 * without squeezing the full-width Diff pane.
 */
export function BriefingOverlay({
  isOpen,
  onClose,
  repoPath,
  target,
  provider,
  modelId,
  effort,
  ghItems,
  onJumpToAnchor,
  initialBriefing = null,
  onBriefingGenerated,
  onGenerateBriefing,
}: BriefingOverlayProps) {
  const [fetchedGhItems, setFetchedGhItems] = useState<GhContextItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<SelectedGhKey>("none");
  const [briefing, setBriefing] = useState<ReviewBriefing | null>(initialBriefing);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewModeNotice, setPreviewModeNotice] = useState(false);

  const requestSeqRef = useRef(0);
  const effectiveModelId = modelId?.trim() || "default";
  const effectiveGhItems = ghItems ?? fetchedGhItems;

  const selectedItem = useMemo(
    () => effectiveGhItems.find((item) => ghItemToKey(item) === selectedKey) ?? null,
    [effectiveGhItems, selectedKey],
  );

  useEffect(() => {
    if (initialBriefing !== undefined) {
      setBriefing(initialBriefing);
    }
  }, [initialBriefing]);

  // Esc key immediately dismisses the overlay.
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOverlayDismissKey(e.key)) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  // Fetch PRs/Issues from `gh` when ghItems prop is not provided.
  useEffect(() => {
    if (!isOpen || ghItems !== undefined || !repoPath || !isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    commands
      .listPrIssues(repoPath)
      .then((items) => {
        if (!cancelled) {
          setFetchedGhItems(items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedGhItems([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, ghItems, repoPath]);

  const runGeneration = useCallback(
    async (itemOverride?: GhContextItem | null) => {
      const targetItem = itemOverride === undefined ? selectedItem : itemOverride;
      const reqId = ++requestSeqRef.current;
      setLoading(true);
      setError(null);

      const request: BriefingRequest = {
        repo_path: repoPath ?? "",
        target,
        issue_number: targetItem?.kind === "issue" ? targetItem.number : null,
        pr_number: targetItem?.kind === "pull_request" ? targetItem.number : null,
        provider,
        model_id: effectiveModelId,
        effort,
      };

      try {
        if (onGenerateBriefing) {
          const result = await onGenerateBriefing(request);
          if (requestSeqRef.current !== reqId) return;
          setBriefing(result);
          setPreviewModeNotice(false);
          onBriefingGenerated?.(result);
        } else if (isTauriRuntime() && repoPath) {
          const result = await commands.generateBriefing(request);
          if (requestSeqRef.current !== reqId) return;
          setBriefing(result);
          setPreviewModeNotice(false);
          onBriefingGenerated?.(result);
        } else {
          const preview = buildPreviewBriefing({
            target,
            provider,
            modelId: effectiveModelId,
            effort,
            selectedItem: targetItem,
          });
          if (requestSeqRef.current !== reqId) return;
          setBriefing(preview);
          setPreviewModeNotice(true);
          onBriefingGenerated?.(preview);
        }
      } catch (err) {
        if (requestSeqRef.current !== reqId) return;
        setError(formatBriefingError(err));
      } finally {
        if (requestSeqRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [
      selectedItem,
      repoPath,
      target,
      provider,
      effectiveModelId,
      effort,
      onGenerateBriefing,
      onBriefingGenerated,
    ],
  );

  // Auto-generate when opening if no initial briefing was supplied.
  useEffect(() => {
    if (!isOpen) return;
    if (initialBriefing) return;
    void runGeneration();
  }, [isOpen, initialBriefing, runGeneration]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Brief Me レビューブリーフィング"
      data-testid="briefing-overlay"
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-14 pb-10"
    >
      <button
        type="button"
        aria-label="背景をクリックして閉じる"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 bg-black/60 backdrop-blur-xs"
      />
      <div className="relative z-10 flex max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--gb-primary)]/50 bg-[var(--gb-surface)] text-[var(--gb-fg)] shadow-2xl">
        {/* Overlay Header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-elevated)]/90 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--gb-primary)]/20 text-[var(--gb-primary)]">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <h2 className="truncate font-semibold text-sm text-[var(--gb-fg)]">
                {briefing?.title ?? "Review Submission Briefing"}
              </h2>
              <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--gb-muted)]">
                <span>{briefing?.source_label ?? formatTargetBadge(target)}</span>
                {previewModeNotice && (
                  <span className="rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/15 px-1.5 py-0.2 text-[10px] text-[var(--gb-teal)]">
                    Preview Demo
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-primary)]/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-200">
              {PROVIDER_SHORT_NAMES[provider]} {effectiveModelId} · {EFFORT_SHORT_LABELS[effort]}
            </span>
            <button
              type="button"
              onClick={() => void runGeneration()}
              disabled={loading}
              aria-label="ブリーフィングを再生成"
              className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>{briefing ? "Regenerate" : "Generate"}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="ブリーフィングを閉じる"
              data-testid="briefing-close-btn"
              className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              <X className="h-3.5 w-3.5" />
              <span className="font-mono text-[10px]">Esc</span>
            </button>
          </div>
        </div>

        {/* PR / Issue Context Switcher */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-2 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            <label
              htmlFor="briefing-gh-context"
              className="shrink-0 font-medium text-[11px] text-[var(--gb-muted)]"
            >
              PR / Issue 文脈:
            </label>
            <select
              id="briefing-gh-context"
              aria-label="PR または Issue を選択"
              value={selectedKey}
              onChange={(e) => {
                const nextKey = e.target.value as SelectedGhKey;
                setSelectedKey(nextKey);
                const nextItem =
                  effectiveGhItems.find((item) => ghItemToKey(item) === nextKey) ?? null;
                void runGeneration(nextItem);
              }}
              className="min-w-0 max-w-md flex-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
            >
              <option value="none">Diff のみ（PR / Issue 指定なし）</option>
              {effectiveGhItems.map((item) => {
                const key = ghItemToKey(item);
                const kindLabel = item.kind === "pull_request" ? "PR" : "Issue";
                return (
                  <option key={key} value={key}>
                    {kindLabel} #{item.number}: {item.title}
                  </option>
                );
              })}
            </select>
          </div>
          <span className="font-mono text-[10px] text-[var(--gb-muted)]">
            {effectiveGhItems.length} items
          </span>
        </div>

        {/* Scrollable Content Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-sm">
          {loading ? (
            <div
              data-testid="briefing-loading"
              className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-[var(--gb-muted)]"
            >
              <Loader2 className="h-6 w-6 animate-spin text-[var(--gb-primary)]" />
              <span>AI が変更意図・重要差分・確認観点を整理しています...</span>
            </div>
          ) : error ? (
            <div
              data-testid="briefing-error"
              className="flex flex-col items-start gap-3 rounded-lg border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 p-4 text-xs"
            >
              <div className="flex items-center gap-2 font-medium text-[var(--gb-error)]">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>ブリーフィングの生成に失敗しました</span>
              </div>
              <p className="font-mono text-[11px] text-[var(--gb-fg)]">{error}</p>
              <button
                type="button"
                onClick={() => void runGeneration()}
                className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
              >
                再試行
              </button>
            </div>
          ) : briefing ? (
            <>
              {/* 1. Goal */}
              <section className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4">
                <h3 className="mb-2 font-semibold text-xs tracking-wider text-[var(--gb-teal)] uppercase">
                  1. Goal
                </h3>
                <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{briefing.goal}</p>
              </section>

              {/* 2. Key Changes */}
              <section className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4">
                <h3 className="mb-2.5 font-semibold text-xs tracking-wider text-[var(--gb-primary)] uppercase">
                  2. Key Changes
                </h3>
                {briefing.key_changes.length === 0 ? (
                  <p className="text-xs text-[var(--gb-muted)]">主要な変更点はありません。</p>
                ) : (
                  <ul className="space-y-2.5">
                    {briefing.key_changes.map((change) => {
                      const anchor = change.anchor ?? null;
                      const itemKey = `${anchor?.file_path ?? "none"}:${anchor?.start_line ?? 0}:${change.summary}`;
                      return (
                        <li
                          key={itemKey}
                          className="flex flex-col gap-1.5 rounded-md border border-[var(--gb-border)]/70 bg-[var(--gb-surface)]/80 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <span className="text-xs leading-relaxed text-[var(--gb-fg)]">
                            {change.summary}
                          </span>
                          {anchor && (
                            <button
                              type="button"
                              onClick={() => onJumpToAnchor?.(anchor)}
                              data-testid="briefing-anchor-chip"
                              className="inline-flex shrink-0 items-center gap-1 self-start rounded-full border border-[var(--gb-primary)]/50 bg-[var(--gb-primary)]/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-200 transition-colors hover:bg-[var(--gb-primary)]/30 sm:self-center"
                              title={`${anchor.file_path} へジャンプ`}
                            >
                              <MapPin className="h-3 w-3 text-[var(--gb-primary)]" />
                              <span>{formatCodeAnchorChip(anchor)}</span>
                              <ArrowUpRight className="h-3 w-3" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* 3. What to Verify */}
              <section className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4">
                <h3 className="mb-2.5 font-semibold text-xs tracking-wider text-[var(--gb-amber)] uppercase">
                  3. What to Verify
                </h3>
                {briefing.what_to_verify.length === 0 ? (
                  <p className="text-xs text-[var(--gb-muted)]">確認項目はありません。</p>
                ) : (
                  <ul className="space-y-2">
                    {briefing.what_to_verify.map((item) => (
                      <li
                        key={item}
                        className="flex items-start gap-2 text-xs leading-relaxed text-[var(--gb-fg)]"
                      >
                        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : (
            <div className="py-8 text-center text-xs text-[var(--gb-muted)]">
              「Generate」を押すとレビューブリーフィングを作成します。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
