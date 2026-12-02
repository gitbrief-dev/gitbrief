import {
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  Loader2,
  Lock,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CleanupWorktreesResult, WorktreeStatusEntry } from "../../generated/bindings";
import {
  cleanupWorktrees,
  formatGraphError,
  isTauriRuntime,
  listWorktrees,
  removeWorktree,
} from "./api";
import {
  getInitialCleanupSelection,
  getWorktreeDeleteGuardReason,
  getWorktreeStatusBadges,
  isWorktreeProtected,
} from "./worktreeModel";

export interface WorktreeCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  worktrees?: WorktreeStatusEntry[];
  initialBranchFilter?: string | null;
  loading?: boolean;
  onRefreshWorktrees?: () => void | Promise<void>;
  onCleanupCompleted?: (result: CleanupWorktreesResult) => void | Promise<void>;
}

/**
 * Modal for inspecting, safely pruning, and batch-cleaning Git worktrees
 * with strict protection guards for the main and currently open worktrees.
 */
export function WorktreeCleanupModal({
  isOpen,
  onClose,
  repoPath,
  worktrees: worktreesProp,
  initialBranchFilter = null,
  loading: loadingProp = false,
  onRefreshWorktrees,
  onCleanupCompleted,
}: WorktreeCleanupModalProps) {
  const [internalWorktrees, setInternalWorktrees] = useState<WorktreeStatusEntry[]>([]);
  const [internalLoading, setInternalLoading] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(() =>
    isOpen
      ? new Set(getInitialCleanupSelection(worktreesProp ?? [], initialBranchFilter))
      : new Set(),
  );
  const [pruneOnly, setPruneOnly] = useState(false);
  const [deleteBranches, setDeleteBranches] = useState(false);
  const [forceDirty, setForceDirty] = useState(false);
  const [confirmForcePath, setConfirmForcePath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const effectiveWorktrees = worktreesProp ?? internalWorktrees;
  const effectiveLoading = loadingProp || internalLoading;

  const refreshStandaloneList = useCallback(async () => {
    if (worktreesProp !== undefined) {
      await onRefreshWorktrees?.();
      return;
    }
    if (!repoPath || !isTauriRuntime()) return;
    setInternalLoading(true);
    setErrorMessage(null);
    try {
      const entries = await listWorktrees(repoPath);
      setInternalWorktrees(entries);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setInternalLoading(false);
    }
  }, [worktreesProp, onRefreshWorktrees, repoPath]);

  // Load standalone worktree list on open when parent did not supply worktrees.
  useEffect(() => {
    if (!isOpen) return;
    setResultMessage(null);
    setErrorMessage(null);
    setConfirmForcePath(null);
    setForceDirty(false);
    setPruneOnly(false);
    if (worktreesProp === undefined && repoPath && isTauriRuntime()) {
      void refreshStandaloneList();
    }
  }, [isOpen, worktreesProp, repoPath, refreshStandaloneList]);

  // Initialize selected paths when opened or when candidate list changes.
  useEffect(() => {
    if (!isOpen) return;
    const initial = getInitialCleanupSelection(effectiveWorktrees, initialBranchFilter);
    setSelectedPaths(new Set(initial));
  }, [isOpen, effectiveWorktrees, initialBranchFilter]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const deletableEntries = useMemo(
    () => effectiveWorktrees.filter((entry) => !isWorktreeProtected(entry)),
    [effectiveWorktrees],
  );

  const selectedDeletableEntries = useMemo(
    () => deletableEntries.filter((entry) => selectedPaths.has(entry.path)),
    [deletableEntries, selectedPaths],
  );

  const selectedDirtyCount = useMemo(
    () => selectedDeletableEntries.filter((entry) => entry.is_dirty).length,
    [selectedDeletableEntries],
  );

  if (!isOpen) return null;

  const toggleSelectPath = (entry: WorktreeStatusEntry) => {
    if (isWorktreeProtected(entry)) return;
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) {
        next.delete(entry.path);
      } else {
        next.add(entry.path);
      }
      return next;
    });
  };

  const selectCleanCandidates = () => {
    const clean = getInitialCleanupSelection(effectiveWorktrees, null);
    setSelectedPaths(new Set(clean));
  };

  const clearSelection = () => {
    setSelectedPaths(new Set());
  };

  const handleIndividualRemove = async (entry: WorktreeStatusEntry, force: boolean) => {
    if (isWorktreeProtected(entry) || !repoPath) return;
    if (!isTauriRuntime()) {
      setErrorMessage("Worktree 削除操作は Tauri デスクトップ起動時に動作します。");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setResultMessage(null);
    try {
      const res = await removeWorktree(repoPath, entry.path, force, deleteBranches);
      setConfirmForcePath(null);
      setResultMessage(res.summary);
      await refreshStandaloneList();
      await onCleanupCompleted?.(res);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBatchCleanup = async () => {
    if (!repoPath) return;
    if (!isTauriRuntime()) {
      setErrorMessage("Worktree 一括掃除は Tauri デスクトップ起動時に動作します。");
      return;
    }
    if (!pruneOnly && selectedDirtyCount > 0 && !forceDirty) {
      setErrorMessage(
        "選択中に未コミット変更 (Dirty) を含むワークツリーがあります。「Dirty も強制削除する」にチェックを入れてください。",
      );
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setResultMessage(null);
    try {
      const targetPaths = pruneOnly ? [] : selectedDeletableEntries.map((entry) => entry.path);
      const res = await cleanupWorktrees({
        repo_path: repoPath,
        worktree_paths: targetPaths,
        prune_only: pruneOnly,
        force: forceDirty,
        delete_branches: deleteBranches,
      });
      setResultMessage(res.summary);
      await refreshStandaloneList();
      await onCleanupCompleted?.(res);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  const dirtyBlocked = !pruneOnly && selectedDirtyCount > 0 && !forceDirty;
  const submitDisabled =
    busy || !repoPath || (!pruneOnly && selectedDeletableEntries.length === 0) || dirtyBlocked;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Worktree 一括掃除 / Prune"
      data-testid="worktree-cleanup-modal"
    >
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--gb-border)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderGit2 className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
            <h2 className="truncate text-sm font-semibold">Worktree 一括掃除 / Prune</h2>
            <span className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]">
              {effectiveWorktrees.length} 件
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={effectiveLoading || busy}
              onClick={() => void refreshStandaloneList()}
              aria-label="Worktree 一覧を再読込"
              title="Worktree 一覧を再読込"
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${effectiveLoading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="モーダルを閉じる"
              className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* PR branch prompt notice */}
        {initialBranchFilter && (
          <div className="border-b border-[var(--gb-border)] bg-[var(--gb-elevated)]/60 px-4 py-2 text-[11px] text-[var(--gb-fg)]">
            ブランチ{" "}
            <span className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono">
              {initialBranchFilter}
            </span>{" "}
            に紐づく作業用ワークツリーを整理対象として確認できます。
          </div>
        )}

        {/* Quick selection toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 px-4 py-2">
          <span className="text-[11px] text-[var(--gb-muted)]">
            Main / 現在開いている Worktree は削除から保護されています
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={selectCleanCandidates}
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              Merged / Prunable を選択
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              選択解除
            </button>
          </div>
        </div>

        {/* Worktree List */}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
          {effectiveLoading && effectiveWorktrees.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[var(--gb-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Worktree 一覧を取得中...</span>
            </div>
          ) : effectiveWorktrees.length === 0 ? (
            <div className="py-8 text-center text-[var(--gb-muted)]">
              登録されている Worktree がありません。
            </div>
          ) : (
            effectiveWorktrees.map((entry) => {
              const protectedEntry = isWorktreeProtected(entry);
              const guardReason = getWorktreeDeleteGuardReason(entry);
              const badges = getWorktreeStatusBadges(entry);
              const checked = selectedPaths.has(entry.path);
              const isConfirmingForce = confirmForcePath === entry.path;

              return (
                <div
                  key={entry.path}
                  data-testid="worktree-modal-row"
                  className={`rounded-lg border p-2.5 transition-colors ${
                    protectedEntry
                      ? "border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/45"
                      : checked
                        ? "border-[var(--gb-primary)]/60 bg-[var(--gb-elevated)]/80"
                        : "border-[var(--gb-border)] bg-[var(--gb-bg)]/70"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <label
                      className={`flex min-w-0 flex-1 items-start gap-2.5 ${
                        protectedEntry ? "cursor-not-allowed" : "cursor-pointer"
                      }`}
                      title={guardReason ?? entry.path}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={protectedEntry || pruneOnly || busy}
                        onChange={() => toggleSelectPath(entry)}
                        aria-label={`選択: ${entry.name}`}
                        className="mt-0.5 shrink-0 accent-[var(--gb-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span
                            title={entry.name}
                            className="max-w-[220px] truncate font-mono text-xs font-semibold text-[var(--gb-fg)]"
                          >
                            {entry.name}
                          </span>
                          {entry.branch && (
                            <span
                              title={entry.branch}
                              className="max-w-[180px] truncate rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]"
                            >
                              {entry.branch}
                            </span>
                          )}
                          {badges.map((badge) => (
                            <span
                              key={badge.key}
                              title={badge.tooltip}
                              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--gb-fg)]/85"
                            >
                              {badge.label}
                            </span>
                          ))}
                        </div>
                        <div
                          title={entry.path}
                          className="truncate font-mono text-[10.5px] text-[var(--gb-muted)]"
                        >
                          {entry.path}
                        </div>
                      </div>
                    </label>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {protectedEntry ? (
                        <button
                          type="button"
                          disabled
                          title={guardReason ?? "削除不可"}
                          aria-label={`削除不可: ${guardReason ?? entry.name}`}
                          className="inline-flex cursor-not-allowed items-center gap-1 rounded border border-[var(--gb-border)]/60 bg-[var(--gb-bg)] px-2 py-1 text-[10.5px] text-[var(--gb-muted)]/70"
                        >
                          <Lock className="h-3 w-3" />
                          <span>保護</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (entry.is_dirty) {
                              setConfirmForcePath(isConfirmingForce ? null : entry.path);
                            } else {
                              void handleIndividualRemove(entry, false);
                            }
                          }}
                          aria-label={`個別削除: ${entry.name}`}
                          title={
                            entry.is_dirty
                              ? "Dirty 状態のため強制確認ステップを開きます"
                              : `${entry.name} を削除`
                          }
                          className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[10.5px] text-[var(--gb-fg)] hover:border-[var(--gb-error)] hover:text-[var(--gb-error)] disabled:opacity-45"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>削除</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {isConfirmingForce && !protectedEntry && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1.5 text-[11px]">
                      <span className="flex items-center gap-1.5 text-[var(--gb-fg)]">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
                        <span>未コミット変更 (Dirty) が残っています。強制削除を実行しますか？</span>
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleIndividualRemove(entry, true)}
                          className="rounded bg-[var(--gb-error)] px-2 py-0.5 font-semibold text-white hover:opacity-90 disabled:opacity-50"
                        >
                          強制削除を実行
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmForcePath(null)}
                          className="rounded border border-[var(--gb-border)] px-2 py-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                        >
                          キャンセル
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Options & Feedback */}
        <div className="space-y-2.5 border-t border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-3">
          <div className="flex flex-col gap-1.5 text-[11px]">
            <label className="flex items-center gap-2 text-[var(--gb-fg)]">
              <input
                type="checkbox"
                checked={pruneOnly}
                onChange={(e) => setPruneOnly(e.target.checked)}
                className="accent-[var(--gb-primary)]"
              />
              <span>prune のみ実行（消失済み Worktree の管理情報だけ整理）</span>
            </label>
            <label className="flex items-center gap-2 text-[var(--gb-fg)]">
              <input
                type="checkbox"
                checked={deleteBranches}
                onChange={(e) => setDeleteBranches(e.target.checked)}
                className="accent-[var(--gb-primary)]"
              />
              <span>紐づくローカルブランチも同時に削除</span>
            </label>
            {!pruneOnly && selectedDirtyCount > 0 && (
              <label className="flex items-center gap-2 font-medium text-[var(--gb-fg)]">
                <input
                  type="checkbox"
                  checked={forceDirty}
                  onChange={(e) => setForceDirty(e.target.checked)}
                  className="accent-[var(--gb-error)]"
                />
                <span>
                  未コミット変更 (Dirty) を含む {selectedDirtyCount} 件も強制削除する (--force)
                </span>
              </label>
            )}
          </div>

          {errorMessage && (
            <div className="flex items-center gap-2 rounded border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-2.5 py-1.5 text-[11px] text-[var(--gb-error)]">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {resultMessage && (
            <div className="flex items-center gap-2 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--gb-fg)]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span>{resultMessage}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              閉じる
            </button>
            <button
              type="button"
              disabled={submitDisabled}
              onClick={() => void handleBatchCleanup()}
              data-testid="worktree-cleanup-submit"
              className="flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {pruneOnly
                  ? "Prune を実行"
                  : `選択した Worktree を掃除 (${selectedDeletableEntries.length})`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
