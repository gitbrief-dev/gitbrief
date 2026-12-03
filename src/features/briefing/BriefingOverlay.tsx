import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  FolderGit2,
  GitBranch,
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
  EFFORT_SHORT_LABELS,
  formatBriefingError,
  formatCodeAnchorChip,
  formatGhBranchSummary,
  formatGhItemOptionLabel,
  formatTargetBadge,
  ghItemToKey,
  isOverlayDismissKey,
  isSafeExternalUrl,
  isTauriRuntime,
  NO_REPO_BRIEFING_NOTICE,
  PROVIDER_SHORT_NAMES,
  type SelectedGhKey,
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
  selectedGhItem?: GhContextItem | null;
  onSelectGhItem?: (item: GhContextItem | null) => void;
  onOpenPrDiff?: (item: GhContextItem) => void;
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
  selectedGhItem,
  onSelectGhItem,
  onOpenPrDiff,
}: BriefingOverlayProps) {
  const [fetchedGhItems, setFetchedGhItems] = useState<GhContextItem[]>([]);
  const [internalSelectedKey, setInternalSelectedKey] = useState<SelectedGhKey>("none");
  const [briefing, setBriefing] = useState<ReviewBriefing | null>(initialBriefing);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const effectiveModelId = modelId?.trim() || "default";
  const effectiveGhItems = ghItems ?? fetchedGhItems;
  const effectiveSelectedKey: SelectedGhKey =
    selectedGhItem !== undefined
      ? selectedGhItem
        ? ghItemToKey(selectedGhItem)
        : "none"
      : internalSelectedKey;

  const selectedItem = useMemo(
    () => effectiveGhItems.find((item) => ghItemToKey(item) === effectiveSelectedKey) ?? null,
    [effectiveGhItems, effectiveSelectedKey],
  );

  const canGenerate = Boolean(onGenerateBriefing) || (Boolean(repoPath) && isTauriRuntime());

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
      if (!onGenerateBriefing && !repoPath) {
        setBriefing(null);
        setError(null);
        setLoading(false);
        return;
      }
      if (!onGenerateBriefing && !isTauriRuntime()) {
        setError(
          "ブリーフィング生成は Tauri デスクトップ起動時（just dev）に実リポジトリと AI CLI から実行されます。",
        );
        return;
      }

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
        const result = onGenerateBriefing
          ? await onGenerateBriefing(request)
          : await commands.generateBriefing(request);
        if (requestSeqRef.current !== reqId) return;
        setBriefing(result);
        onBriefingGenerated?.(result);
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

  // Auto-generate when opening with a live repo (or custom generator) and no initial briefing.
  useEffect(() => {
    if (!isOpen) return;
    if (initialBriefing) return;
    if (!canGenerate) return;
    void runGeneration();
  }, [isOpen, initialBriefing, canGenerate, runGeneration]);

  const handleSelectContext = useCallback(
    (nextItem: GhContextItem | null) => {
      if (selectedGhItem === undefined) {
        setInternalSelectedKey(nextItem ? ghItemToKey(nextItem) : "none");
      }
      onSelectGhItem?.(nextItem);
      if (canGenerate) {
        void runGeneration(nextItem);
      }
    },
    [selectedGhItem, onSelectGhItem, canGenerate, runGeneration],
  );

  if (!isOpen) {
    return null;
  }

  const selectedBranchSummary = selectedItem ? formatGhBranchSummary(selectedItem) : null;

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
        className="fixed inset-0 bg-black/70"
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
              disabled={loading || !canGenerate}
              aria-label="ブリーフィングを生成"
              data-testid="briefing-generate-btn"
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
        <div className="shrink-0 space-y-2 border-b border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <label
                htmlFor="briefing-gh-context"
                className="shrink-0 font-medium text-[11px] text-[var(--gb-muted)]"
              >
                PR / Issue 文脈:
              </label>
              <div className="relative min-w-0 max-w-md flex-1">
                <select
                  id="briefing-gh-context"
                  aria-label="PR または Issue を選択"
                  value={effectiveSelectedKey}
                  disabled={!repoPath && effectiveGhItems.length === 0}
                  onChange={(e) => {
                    const nextKey = e.target.value as SelectedGhKey;
                    const nextItem =
                      effectiveGhItems.find((item) => ghItemToKey(item) === nextKey) ?? null;
                    handleSelectContext(nextItem);
                  }}
                  className="w-full appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pr-7 pl-2 text-xs text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)] disabled:opacity-50"
                >
                  <option value="none" className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
                    Diff のみ（PR / Issue 指定なし）
                  </option>
                  {effectiveGhItems.map((item) => {
                    const key = ghItemToKey(item);
                    return (
                      <option
                        key={key}
                        value={key}
                        className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                      >
                        {formatGhItemOptionLabel(item)}
                      </option>
                    );
                  })}
                </select>
                <ChevronDown
                  className="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
                  aria-hidden="true"
                />
              </div>
            </div>
            <span className="font-mono text-[10px] text-[var(--gb-muted)]">
              {effectiveGhItems.length} items
            </span>
          </div>

          {/* Selected GhContextItem metadata (state, base_ref / head_ref, URL, quick actions) */}
          {selectedItem ? (
            <div
              data-testid="briefing-selected-gh-meta"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--gb-border)]/80 bg-[var(--gb-surface)]/80 px-2.5 py-1.5 text-[11px]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/15 px-1.5 py-0.2 font-mono text-[10px] text-[var(--gb-teal)]">
                  {selectedItem.kind === "pull_request" ? "PR" : "Issue"} #{selectedItem.number} ·{" "}
                  {selectedItem.state}
                </span>
                {selectedBranchSummary && (
                  <span
                    data-testid="briefing-gh-branch-ref"
                    className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--gb-fg)]"
                  >
                    <GitBranch className="h-3 w-3 text-[var(--gb-muted)]" />
                    <span>{selectedBranchSummary}</span>
                  </span>
                )}
                {isSafeExternalUrl(selectedItem.url) && (
                  <a
                    href={selectedItem.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="briefing-gh-url"
                    className="inline-flex max-w-xs items-center gap-1 truncate font-mono text-[10px] text-blue-300 underline-offset-2 hover:underline"
                    title={selectedItem.url}
                  >
                    <ExternalLink className="h-3 w-3 shrink-0" />
                    <span className="truncate">{selectedItem.url}</span>
                  </a>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {onOpenPrDiff && selectedItem.kind === "pull_request" && (
                  <button
                    type="button"
                    onClick={() => onOpenPrDiff(selectedItem)}
                    data-testid="briefing-open-pr-diff-btn"
                    className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[10px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                  >
                    PR 差分を表示
                  </button>
                )}
                <button
                  type="button"
                  disabled={loading || !canGenerate}
                  onClick={() => void runGeneration(selectedItem)}
                  className="rounded bg-[var(--gb-primary)] px-2 py-0.5 font-medium text-[10px] text-white hover:opacity-90 disabled:opacity-40"
                >
                  Brief Me 生成
                </button>
              </div>
            </div>
          ) : (
            effectiveGhItems.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {effectiveGhItems.slice(0, 4).map((item) => {
                  const branchSummary = formatGhBranchSummary(item);
                  return (
                    <div
                      key={ghItemToKey(item)}
                      className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--gb-border)]/80 bg-[var(--gb-surface)]/70 px-2 py-0.5 text-[10px]"
                    >
                      <button
                        type="button"
                        onClick={() => handleSelectContext(item)}
                        className="inline-flex min-w-0 items-center gap-1 text-left text-[var(--gb-fg)] hover:text-[var(--gb-primary)]"
                      >
                        <span className="font-mono text-[var(--gb-teal)]">#{item.number}</span>
                        <span className="max-w-44 truncate">{item.title}</span>
                        {branchSummary && (
                          <span className="rounded bg-[var(--gb-elevated)] px-1 font-mono text-[9px] text-[var(--gb-muted)]">
                            {branchSummary}
                          </span>
                        )}
                      </button>
                      {isSafeExternalUrl(item.url) && (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`#${item.number} をブラウザで開く`}
                          title={item.url}
                          className="shrink-0 text-blue-300 hover:text-blue-200"
                        >
                          <ExternalLink className="h-2.5 w-2.5" />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          )}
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
              {canGenerate && (
                <button
                  type="button"
                  onClick={() => void runGeneration()}
                  className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                >
                  再試行
                </button>
              )}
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
                              aria-label={`${anchor.file_path} L${anchor.start_line} へジャンプ`}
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
          ) : !repoPath && !onGenerateBriefing ? (
            <div
              data-testid="briefing-no-repo-notice"
              className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-6 py-10 text-center"
            >
              <FolderGit2 className="h-8 w-8 text-[var(--gb-teal)]" />
              <div className="max-w-md space-y-1.5">
                <h3 className="font-semibold text-sm text-[var(--gb-fg)]">
                  リポジトリが選択されていません
                </h3>
                <p className="leading-relaxed text-xs text-[var(--gb-muted)]">
                  {NO_REPO_BRIEFING_NOTICE}
                </p>
              </div>
            </div>
          ) : !isTauriRuntime() && !onGenerateBriefing ? (
            <div
              data-testid="briefing-tauri-notice"
              className="flex flex-col items-center justify-center gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-6 py-10 text-center text-xs text-[var(--gb-muted)]"
            >
              <Sparkles className="h-6 w-6 text-[var(--gb-primary)]" />
              <p>
                ブリーフィングの生成は Tauri デスクトップ起動時（just dev）に実リポジトリと AI CLI
                を用いて実行されます。
              </p>
            </div>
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
