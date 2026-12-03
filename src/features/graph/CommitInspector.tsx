import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownRight,
  Folder,
  GitBranchPlus,
  GitCompareArrows,
  GitPullRequest,
  Loader2,
  Sparkles,
  Tag,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type {
  ChangedModuleSummary,
  CommitDetail,
  CommitNode,
  DiffTarget,
  FileChangeStatus,
  GhContextItem,
  RangeDetail,
} from "../../generated/bindings";
import { formatRelativeTime, isCommitHead } from "./graphLayout";
import type {
  CompareRangeTarget,
  GraphBriefingContext,
  GraphRangeSelection,
  LinkedCommitPr,
} from "./types";

export interface CommitInspectorProps {
  open: boolean;
  onToggleOpen: () => void;
  selectedCommit: CommitNode | null;
  isHeadCommit?: boolean;
  commitDetail: CommitDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  compareMode: boolean;
  compareTarget: CompareRangeTarget | null;
  rangeSelection?: GraphRangeSelection | null;
  rangeBriefingContext?: GraphBriefingContext | null;
  rangeDetail: RangeDetail | null;
  rangeLoading: boolean;
  rangeError: string | null;
  linkedPr?: LinkedCommitPr | null;
  onOpenLinkedPr?: (pr: GhContextItem) => void;
  onToggleCompare: () => void;
  onSelectRangeToHead?: (commitOid: string) => void;
  onClearRange?: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
  onOpenFileDiff?: (target: DiffTarget, filePath: string) => void;
  onBriefMe?: (target?: DiffTarget, context?: GraphBriefingContext) => void;
  onCheckoutCommit?: ((oid: string) => Promise<void>) | ((oid: string) => void);
  onCreateBranchFromCommit?:
    | ((branchName: string, targetOid: string, checkout: boolean) => Promise<boolean>)
    | ((branchName: string, targetOid: string, checkout: boolean) => Promise<void>)
    | ((branchName: string, targetOid: string, checkout: boolean) => boolean)
    | ((branchName: string, targetOid: string, checkout: boolean) => void);
  onCreateTagFromCommit?:
    | ((tagName: string, targetOid: string, message: string | null) => Promise<boolean>)
    | ((tagName: string, targetOid: string, message: string | null) => Promise<void>)
    | ((tagName: string, targetOid: string, message: string | null) => boolean)
    | ((tagName: string, targetOid: string, message: string | null) => void);
  mutationBusy?: boolean;
}

const STATUS_BADGE: Record<FileChangeStatus, { letter: string; className: string }> = {
  added: { letter: "A", className: "text-[var(--gb-success)]" },
  modified: { letter: "M", className: "text-[var(--gb-amber)]" },
  deleted: { letter: "D", className: "text-[var(--gb-error)]" },
  renamed: { letter: "R", className: "text-[var(--gb-primary)]" },
};

function renderModuleTree(
  modules: ChangedModuleSummary[],
  onSelectFile?: (filePath: string) => void,
) {
  if (modules.length === 0) {
    return (
      <div className="rounded border border-[var(--gb-border)]/60 bg-[var(--gb-bg)]/50 px-3 py-2 text-xs text-[var(--gb-muted)]">
        変更ファイルはありません
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {modules.map((mod) => (
        <div key={mod.module_path} className="space-y-1">
          <button
            type="button"
            onClick={() => onSelectFile?.(mod.module_path)}
            className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left text-xs font-medium text-[var(--gb-fg)] transition-colors hover:bg-[var(--gb-elevated)]/60"
            title={`${mod.module_path} の Diff を開く`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
              <span className="truncate font-mono text-[11.5px]">
                {mod.module_path === "." ? "./ (root)" : mod.module_path}
              </span>
            </span>
            <span className="shrink-0 font-mono text-[11px] text-[var(--gb-muted)]">
              {mod.files.length}
            </span>
          </button>

          <div className="space-y-0.5 pl-4">
            {mod.files.map((file) => {
              const badge = STATUS_BADGE[file.status];
              return (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onSelectFile?.(file.path)}
                  className="flex w-full items-center justify-between gap-2 rounded px-1.5 py-0.5 text-left text-xs transition-colors hover:bg-[var(--gb-elevated)]/80"
                  title={`${file.path} の Diff を開く`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`w-3 shrink-0 font-mono text-[11px] font-bold ${badge.className}`}
                    >
                      {badge.letter}
                    </span>
                    <span className="truncate font-mono text-[11.5px] text-[var(--gb-fg)]/90">
                      {file.file_name}
                    </span>
                  </span>

                  {file.is_binary ? (
                    <span className="shrink-0 rounded border border-[var(--gb-border)] px-1 font-mono text-[10px] text-[var(--gb-muted)]">
                      BIN
                    </span>
                  ) : (
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                      <span className="text-[var(--gb-success)]">+{file.additions}</span>
                      <span className="text-[var(--gb-error)]">-{file.deletions}</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function CommitInspector({
  open,
  onToggleOpen,
  selectedCommit,
  isHeadCommit,
  commitDetail,
  detailLoading,
  detailError,
  compareMode,
  compareTarget,
  rangeSelection = null,
  rangeBriefingContext = null,
  rangeDetail,
  rangeLoading,
  rangeError,
  linkedPr = null,
  onOpenLinkedPr,
  onToggleCompare,
  onSelectRangeToHead,
  onClearRange,
  onOpenDiff,
  onOpenFileDiff,
  onBriefMe,
  onCheckoutCommit,
  onCreateBranchFromCommit,
  onCreateTagFromCommit,
  mutationBusy = false,
}: CommitInspectorProps) {
  const [copiedSha, setCopiedSha] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activeActionForm, setActiveActionForm] = useState<"branch" | "tag" | null>(null);
  const [branchName, setBranchName] = useState("");
  const [checkoutNewBranch, setCheckoutNewBranch] = useState(true);
  const [tagName, setTagName] = useState("");
  const [tagMessage, setTagMessage] = useState("");

  useEffect(() => {
    void selectedCommit?.oid;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedSha(false);
    setActiveActionForm(null);
  }, [selectedCommit?.oid]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  if (!open) {
    return (
      <div className="flex w-9 shrink-0 flex-col items-center border-l border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
        <button
          type="button"
          onClick={onToggleOpen}
          className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="コミットインスペクタを開く"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      </div>
    );
  }

  const effectiveRange = rangeSelection !== null;
  const effectiveCompare = effectiveRange || compareMode;
  const activeModules = effectiveCompare
    ? (rangeDetail?.modules ?? [])
    : (commitDetail?.modules ?? []);
  const activeFileCount = effectiveCompare
    ? (rangeDetail?.changed_files_count ??
      activeModules.reduce((acc, m) => acc + m.files.length, 0))
    : (commitDetail?.commit.changed_files_count ??
      selectedCommit?.changed_files_count ??
      activeModules.reduce((acc, m) => acc + m.files.length, 0));

  const isLoading = effectiveCompare ? rangeLoading : detailLoading;
  const activeError = effectiveCompare ? rangeError : detailError;
  const resolvedIsHead = isHeadCommit ?? (selectedCommit ? isCommitHead(selectedCommit) : false);

  const resolveActiveTarget = (): DiffTarget | undefined => {
    if (rangeSelection) {
      return {
        kind: "range",
        base_oid: rangeSelection.baseOid,
        head_oid: rangeSelection.headOid,
      };
    }
    if (compareMode && compareTarget) {
      return {
        kind: "range",
        base_oid: compareTarget.baseOid,
        head_oid: compareTarget.headOid,
      };
    }
    if (selectedCommit) {
      return { kind: "commit", oid: selectedCommit.oid };
    }
    return undefined;
  };

  const handleOpenDiffClick = () => {
    onOpenDiff(resolveActiveTarget());
  };

  const handleSelectModuleFile = (filePath: string) => {
    const target = resolveActiveTarget();
    if (target && onOpenFileDiff) {
      onOpenFileDiff(target, filePath);
      return;
    }
    onOpenDiff(target);
  };

  const handleBriefMeClick = () => {
    const target = resolveActiveTarget();
    if (rangeSelection && rangeBriefingContext) {
      onBriefMe?.(target, rangeBriefingContext);
      return;
    }
    onBriefMe?.(target, {
      scenario: "pr_review",
      linkedPr: linkedPr?.ghItem ?? null,
    });
  };

  const handleCopySha = async () => {
    if (!selectedCommit) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(selectedCommit.oid);
      }
    } catch {
      // Clipboard API may be unavailable in test environments.
    }
    setCopiedSha(true);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedSha(false);
    }, 2000);
  };

  const handleBranchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCommit || !onCreateBranchFromCommit) return;
    const trimmed = branchName.trim();
    if (!trimmed) return;
    const ok = await onCreateBranchFromCommit(trimmed, selectedCommit.oid, checkoutNewBranch);
    if (ok !== false) {
      setBranchName("");
      setActiveActionForm(null);
    }
  };

  const handleTagSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCommit || !onCreateTagFromCommit) return;
    const trimmed = tagName.trim();
    if (!trimmed) return;
    const ok = await onCreateTagFromCommit(trimmed, selectedCommit.oid, tagMessage.trim() || null);
    if (ok !== false) {
      setTagName("");
      setTagMessage("");
      setActiveActionForm(null);
    }
  };

  return (
    <aside
      aria-label="COMMIT INSPECTOR"
      className="flex w-80 shrink-0 flex-col border-l border-[var(--gb-border)] bg-[var(--gb-surface)]"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--gb-border)] px-3">
        <span className="font-mono text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
          COMMIT {selectedCommit ? selectedCommit.short_oid : "—"}
        </span>
        <div className="flex items-center gap-1">
          {selectedCommit && (
            <button
              type="button"
              onClick={() => void handleCopySha()}
              title={`SHA をコピー (${selectedCommit.oid})`}
              aria-label="Copy SHA"
              className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              {copiedSha ? (
                <>
                  <Check className="h-2.5 w-2.5 text-[var(--gb-success)]" />
                  <span className="text-[var(--gb-success)]">コピー済み</span>
                </>
              ) : (
                <>
                  <Copy className="h-2.5 w-2.5 text-[var(--gb-muted)]" />
                  <span>Copy SHA</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={onToggleOpen}
            className="rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
            aria-label="コミットインスペクタを閉じる"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!selectedCommit ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-[var(--gb-muted)]">
          コミットを選択すると変更モジュールと詳細を表示します。
        </div>
      ) : (
        <>
          <div className="flex-1 space-y-4 overflow-y-auto p-3.5">
            {rangeSelection && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/10 px-2.5 py-1.5 text-xs">
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold text-[var(--gb-teal)] truncate">
                    {rangeSelection.baseLabel} .. {rangeSelection.headLabel}
                  </div>
                  <div className="text-[10.5px] text-[var(--gb-muted)]">
                    {rangeSelection.commitCount} commits
                  </div>
                </div>
                {onClearRange && (
                  <button
                    type="button"
                    onClick={onClearRange}
                    className="shrink-0 rounded border border-[var(--gb-border)] px-1.5 py-0.5 text-[10px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  >
                    解除
                  </button>
                )}
              </div>
            )}

            {!rangeSelection && linkedPr && (
              <div
                data-testid="commit-inspector-linked-pr"
                className="space-y-2 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/10 p-2.5 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-semibold text-teal-200">
                    <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                    <span>PR #{linkedPr.number}</span>
                  </div>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase ${
                      linkedPr.isOpenPr
                        ? "border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/20 text-teal-200"
                        : "border border-[var(--gb-purple)]/45 bg-[var(--gb-purple)]/20 text-purple-200"
                    }`}
                  >
                    {linkedPr.state}
                  </span>
                </div>
                <div className="line-clamp-2 text-[11px] leading-snug text-[var(--gb-fg)]/90">
                  {linkedPr.title}
                </div>
                {onOpenLinkedPr && (
                  <button
                    type="button"
                    data-testid="commit-inspector-open-pr-btn"
                    onClick={() => onOpenLinkedPr(linkedPr.ghItem)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-teal)]/55 bg-[var(--gb-teal)]/20 px-2.5 py-1.5 text-[11.5px] font-semibold text-teal-100 transition-colors hover:bg-[var(--gb-teal)]/30"
                  >
                    <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                    <span>PR #{linkedPr.number} を開く（原文・レビュー）</span>
                  </button>
                )}
              </div>
            )}

            {!rangeSelection && compareTarget && (
              <button
                type="button"
                onClick={onToggleCompare}
                aria-pressed={compareMode}
                className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  compareMode
                    ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/15 text-[var(--gb-fg)]"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)]/85 hover:border-[var(--gb-primary)]/60"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
                  <span className="truncate font-mono text-[11.5px]">
                    Compare {compareTarget.baseLabel}..{compareTarget.headLabel}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[var(--gb-muted)]">
                  {compareMode ? "ON" : "OFF"}
                </span>
              </button>
            )}

            {onSelectRangeToHead && !resolvedIsHead && (
              <button
                type="button"
                data-testid="select-to-head-range-btn"
                onClick={() => onSelectRangeToHead(selectedCommit.oid)}
                title="このコミットから HEAD までの範囲を選択"
                className="flex w-full items-center justify-between gap-2 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/12 px-2.5 py-1.5 text-xs font-medium text-[var(--gb-teal)] transition-colors hover:bg-[var(--gb-teal)]/22"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <GitCompareArrows className="h-3.5 w-3.5 shrink-0" />
                  <span>HEAD までを追う</span>
                </span>
                <span className="shrink-0 font-mono text-[10px]">
                  {selectedCommit.short_oid}..HEAD
                </span>
              </button>
            )}

            <div className="space-y-2 border-b border-[var(--gb-border)]/70 pb-3.5">
              <h3 className="text-[13.5px] font-semibold leading-snug text-[var(--gb-fg)]">
                {selectedCommit.message_subject}
              </h3>
              {(commitDetail?.commit.message_body || selectedCommit.message_body) && (
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--gb-muted)]">
                  {commitDetail?.commit.message_body || selectedCommit.message_body}
                </p>
              )}
              <div className="flex items-center justify-between pt-1 text-xs text-[var(--gb-muted)]">
                <span className="flex items-center gap-2">
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--gb-elevated)] font-mono text-[10px] font-semibold text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]">
                    {selectedCommit.author_name.slice(0, 1).toUpperCase()}
                  </span>
                  <span>
                    {selectedCommit.author_name} ·{" "}
                    <span title={selectedCommit.committed_at}>
                      {formatRelativeTime(selectedCommit.committed_at)}
                    </span>
                  </span>
                </span>
              </div>

              {(onCreateBranchFromCommit || onCreateTagFromCommit || onCheckoutCommit) && (
                <div className="space-y-2 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onCreateBranchFromCommit && (
                      <button
                        type="button"
                        disabled={mutationBusy}
                        onClick={() =>
                          setActiveActionForm((prev) => (prev === "branch" ? null : "branch"))
                        }
                        className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-teal)] disabled:opacity-50"
                      >
                        <GitBranchPlus className="h-3 w-3 text-[var(--gb-teal)]" />
                        <span>ブランチ作成</span>
                      </button>
                    )}
                    {onCreateTagFromCommit && (
                      <button
                        type="button"
                        disabled={mutationBusy}
                        onClick={() =>
                          setActiveActionForm((prev) => (prev === "tag" ? null : "tag"))
                        }
                        className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-amber)] disabled:opacity-50"
                      >
                        <Tag className="h-3 w-3 text-[var(--gb-amber)]" />
                        <span>タグ作成</span>
                      </button>
                    )}
                    {onCheckoutCommit && (
                      <button
                        type="button"
                        disabled={mutationBusy}
                        onClick={() => void onCheckoutCommit(selectedCommit.oid)}
                        title="このコミットをチェックアウト (Detached HEAD)"
                        className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-50"
                      >
                        <CornerDownRight className="h-3 w-3 text-[var(--gb-primary)]" />
                        <span>チェックアウト (Detached)</span>
                      </button>
                    )}
                  </div>

                  {activeActionForm === "branch" && onCreateBranchFromCommit && (
                    <form
                      onSubmit={(e) => void handleBranchSubmit(e)}
                      className="space-y-2 rounded-md border border-[var(--gb-teal)]/40 bg-[var(--gb-bg)] p-2 text-xs"
                    >
                      <input
                        type="text"
                        value={branchName}
                        onChange={(e) => setBranchName(e.target.value)}
                        placeholder="feat/from-commit"
                        aria-label="コミットから作成するブランチ名"
                        className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-teal)]"
                      />
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-1 text-[11px] text-[var(--gb-muted)]">
                          <input
                            type="checkbox"
                            checked={checkoutNewBranch}
                            onChange={(e) => setCheckoutNewBranch(e.target.checked)}
                            className="accent-[var(--gb-teal)]"
                          />
                          <span>チェックアウト</span>
                        </label>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setActiveActionForm(null)}
                            className="rounded px-2 py-0.5 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                          >
                            取消
                          </button>
                          <button
                            type="submit"
                            disabled={mutationBusy || branchName.trim().length === 0}
                            className="rounded bg-[var(--gb-teal)] px-2 py-0.5 text-[11px] font-semibold text-[#081312] disabled:opacity-50"
                          >
                            作成
                          </button>
                        </div>
                      </div>
                    </form>
                  )}

                  {activeActionForm === "tag" && onCreateTagFromCommit && (
                    <form
                      onSubmit={(e) => void handleTagSubmit(e)}
                      className="space-y-2 rounded-md border border-[var(--gb-amber)]/40 bg-[var(--gb-bg)] p-2 text-xs"
                    >
                      <input
                        type="text"
                        value={tagName}
                        onChange={(e) => setTagName(e.target.value)}
                        placeholder="v0.2.1"
                        aria-label="コミットに付けるタグ名"
                        className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-amber)]"
                      />
                      <input
                        type="text"
                        value={tagMessage}
                        onChange={(e) => setTagMessage(e.target.value)}
                        placeholder="注釈メッセージ（任意）"
                        aria-label="コミットのタグ注釈メッセージ"
                        className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-amber)]"
                      />
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => setActiveActionForm(null)}
                          className="rounded px-2 py-0.5 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          disabled={mutationBusy || tagName.trim().length === 0}
                          className="rounded bg-[var(--gb-amber)] px-2 py-0.5 text-[11px] font-semibold text-[#111] disabled:opacity-50"
                        >
                          タグ作成
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </div>

            {effectiveCompare && rangeDetail && (
              <div className="flex items-center justify-between rounded-md border border-[var(--gb-primary)]/30 bg-[var(--gb-primary)]/10 px-2.5 py-1.5 font-mono text-[11px]">
                <span className="text-[var(--gb-fg)]">
                  {rangeDetail.base_oid.slice(0, 7)}..
                  {rangeDetail.head_oid.slice(0, 7)}
                </span>
                <span className="flex items-center gap-2">
                  <span className="text-[var(--gb-success)]">+{rangeDetail.additions}</span>
                  <span className="text-[var(--gb-error)]">-{rangeDetail.deletions}</span>
                </span>
              </div>
            )}

            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
                <span>CHANGED MODULES ({activeFileCount} files)</span>
                {isLoading && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--gb-primary)]" />
                )}
              </div>

              {activeError ? (
                <div className="rounded border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 p-2 text-xs text-[var(--gb-error)]">
                  {activeError}
                </div>
              ) : (
                renderModuleTree(activeModules, handleSelectModuleFile)
              )}
            </div>
          </div>

          <div className="shrink-0 space-y-2 border-t border-[var(--gb-border)] p-3.5">
            <button
              type="button"
              onClick={handleOpenDiffClick}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            >
              <span>Open Full Diff →</span>
            </button>
            <button
              type="button"
              data-testid="commit-inspector-brief-me-btn"
              disabled={!onBriefMe}
              onClick={handleBriefMeClick}
              title={
                onBriefMe
                  ? "選択中のコミット／範囲を AI がレビュー説明します"
                  : "AI ブリーフィング接続準備中"
              }
              className={`flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium ${
                onBriefMe
                  ? "border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 text-[var(--gb-teal)] hover:bg-[var(--gb-teal)]/25"
                  : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] opacity-80"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
              <span>
                {!rangeSelection && linkedPr ? `Brief Me (#${linkedPr.number})` : "Brief Me"}
              </span>
            </button>
          </div>
        </>
      )}
    </aside>
  );
}
