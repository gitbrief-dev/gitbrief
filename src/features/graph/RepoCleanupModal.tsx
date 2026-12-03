import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  CloudOff,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CleanupBranchEntry,
  CleanupSkippedItem,
  CleanupStashEntry,
  CleanupWorktreesResult,
  RepoCleanupScanResult,
  WorktreeStatusEntry,
} from "../../generated/bindings";
import {
  cleanupWorktrees,
  formatGraphError,
  isTauriRuntime,
  listWorktrees,
  removeWorktree,
} from "./api";
import { deleteLocalBranches, dropStashes, pruneRemoteRefs, scanRepoCleanup } from "./cleanupApi";
import {
  type BranchFilterKind,
  buildStashDropTargets,
  countBranchCategories,
  countTabBadges,
  filterCleanupBranches,
  formatIsoDateShort,
  formatProtectionPolicySummary,
  formatRelativeDays,
  getBranchStatusBadges,
  getInitialBranchSelection,
  isBranchProtected,
  type RepoCleanupTab,
} from "./cleanupModel";
import {
  getInitialCleanupSelection,
  getWorktreeDeleteGuardReason,
  getWorktreeStatusBadges,
  isWorktreeProtected,
} from "./worktreeModel";

export type { RepoCleanupTab } from "./cleanupModel";

export interface RepoCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  initialTab?: RepoCleanupTab;
  worktrees?: WorktreeStatusEntry[];
  initialBranchFilter?: string | null;
  loading?: boolean;
  onRefreshWorktrees?: () => void | Promise<void>;
  onCleanupCompleted?: (summary: string) => void | Promise<void>;
  onWorktreeCleanupCompleted?: (result: CleanupWorktreesResult) => void | Promise<void>;
  /** Optional pre-populated scan result for tests/preview. */
  scanOverride?: RepoCleanupScanResult | null;
  /** Optional dialog data-testid override (used by backward-compatible WorktreeCleanupModal wrapper). */
  testId?: string;
}

const STALE_DAY_OPTIONS = [14, 30, 60, 90] as const;

interface CleanupActionFeedback {
  summary: string;
  skipped: CleanupSkippedItem[];
}

export function RepoCleanupModal({
  isOpen,
  onClose,
  repoPath,
  initialTab,
  worktrees: worktreesProp,
  initialBranchFilter = null,
  loading: loadingProp = false,
  onRefreshWorktrees,
  onCleanupCompleted,
  onWorktreeCleanupCompleted,
  scanOverride = null,
  testId = "repo-cleanup-modal",
}: RepoCleanupModalProps) {
  const resolvedInitialTab: RepoCleanupTab =
    initialTab ?? (initialBranchFilter ? "worktrees" : "branches");

  const [activeTab, setActiveTab] = useState<RepoCleanupTab>(resolvedInitialTab);
  const [staleDays, setStaleDays] = useState<number>(scanOverride?.stale_days_threshold ?? 30);
  const staleDaysRef = useRef(staleDays);
  staleDaysRef.current = staleDays;
  const [scanResult, setScanResult] = useState<RepoCleanupScanResult | null>(scanOverride);
  const [scanLoading, setScanLoading] = useState(false);

  // Branch tab state
  const [branchFilter, setBranchFilter] = useState<BranchFilterKind>("all");
  const [branchSearch, setBranchSearch] = useState("");
  const [selectedBranches, setSelectedBranches] = useState<ReadonlySet<string>>(() =>
    isOpen && scanOverride ? new Set(getInitialBranchSelection(scanOverride.branches)) : new Set(),
  );
  const [forceGone, setForceGone] = useState(true);
  const [forceUnmerged, setForceUnmerged] = useState(false);

  // Worktree tab state (preserves WorktreeCleanupModal semantics 100%)
  const [internalWorktrees, setInternalWorktrees] = useState<WorktreeStatusEntry[]>([]);
  const [internalWorktreeLoading, setInternalWorktreeLoading] = useState(false);
  const [selectedWorktreePaths, setSelectedWorktreePaths] = useState<ReadonlySet<string>>(() =>
    isOpen
      ? new Set(
          getInitialCleanupSelection(
            worktreesProp ?? scanOverride?.worktrees ?? [],
            initialBranchFilter,
          ),
        )
      : new Set(),
  );
  const [pruneOnly, setPruneOnly] = useState(false);
  const [deleteBranches, setDeleteBranches] = useState(false);
  const [forceDirty, setForceDirty] = useState(false);
  const [confirmForcePath, setConfirmForcePath] = useState<string | null>(null);

  // Stash tab state
  const [selectedStashIndices, setSelectedStashIndices] = useState<ReadonlySet<number>>(
    () => new Set(),
  );

  // Shared execution feedback
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<CleanupActionFeedback | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const effectiveScan = scanOverride ?? scanResult;
  const effectiveWorktrees = worktreesProp ?? effectiveScan?.worktrees ?? internalWorktrees;
  const effectiveWorktreeLoading = loadingProp || internalWorktreeLoading || scanLoading;

  const runFullScan = useCallback(
    async (targetStaleDays: number) => {
      if (scanOverride) return;
      if (!repoPath || !isTauriRuntime()) return;
      setScanLoading(true);
      setErrorMessage(null);
      try {
        const res = await scanRepoCleanup(repoPath, targetStaleDays);
        setScanResult(res);
        setInternalWorktrees(res.worktrees);
        setSelectedBranches(new Set(getInitialBranchSelection(res.branches)));
        setSelectedStashIndices(new Set());
      } catch (err) {
        setErrorMessage(formatGraphError(err));
      } finally {
        setScanLoading(false);
      }
    },
    [repoPath, scanOverride],
  );

  const refreshWorktreeList = useCallback(async () => {
    if (worktreesProp !== undefined) {
      await onRefreshWorktrees?.();
      return;
    }
    if (!repoPath || !isTauriRuntime()) return;
    setInternalWorktreeLoading(true);
    setErrorMessage(null);
    try {
      const entries = await listWorktrees(repoPath);
      setInternalWorktrees(entries);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setInternalWorktreeLoading(false);
    }
  }, [worktreesProp, onRefreshWorktrees, repoPath]);

  // Reset & release scan buffers immediately when modal closes; scan on open.
  useEffect(() => {
    if (!isOpen) {
      setScanResult(null);
      setInternalWorktrees([]);
      setSelectedBranches(new Set());
      setSelectedWorktreePaths(new Set());
      setSelectedStashIndices(new Set());
      setFeedback(null);
      setErrorMessage(null);
      setConfirmForcePath(null);
      setBranchSearch("");
      return;
    }

    setActiveTab(resolvedInitialTab);
    setFeedback(null);
    setErrorMessage(null);
    setConfirmForcePath(null);
    setForceDirty(false);
    setPruneOnly(false);
    setForceUnmerged(false);
    setForceGone(true);

    if (scanOverride) {
      setScanResult(scanOverride);
      setSelectedBranches(new Set(getInitialBranchSelection(scanOverride.branches)));
    } else if (repoPath && isTauriRuntime()) {
      void runFullScan(staleDaysRef.current);
    }
  }, [isOpen, resolvedInitialTab, repoPath, scanOverride, runFullScan]);

  // Keep worktree initial selection synchronized when list or filter changes.
  useEffect(() => {
    if (!isOpen) return;
    const initial = getInitialCleanupSelection(effectiveWorktrees, initialBranchFilter);
    setSelectedWorktreePaths(new Set(initial));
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

  const allBranches = effectiveScan?.branches ?? [];
  const branchCounts = useMemo(() => countBranchCategories(allBranches), [allBranches]);
  const filteredBranches = useMemo(
    () => filterCleanupBranches(allBranches, branchFilter, branchSearch),
    [allBranches, branchFilter, branchSearch],
  );
  const selectedBranchEntries = useMemo(
    () =>
      allBranches.filter((entry) => !isBranchProtected(entry) && selectedBranches.has(entry.name)),
    [allBranches, selectedBranches],
  );
  const selectedGoneUnmergedCount = useMemo(
    () => selectedBranchEntries.filter((entry) => entry.is_gone && !entry.is_merged).length,
    [selectedBranchEntries],
  );
  const selectedOtherUnmergedCount = useMemo(
    () => selectedBranchEntries.filter((entry) => !entry.is_merged && !entry.is_gone).length,
    [selectedBranchEntries],
  );

  const deletableWorktrees = useMemo(
    () => effectiveWorktrees.filter((entry) => !isWorktreeProtected(entry)),
    [effectiveWorktrees],
  );
  const selectedDeletableWorktrees = useMemo(
    () => deletableWorktrees.filter((entry) => selectedWorktreePaths.has(entry.path)),
    [deletableWorktrees, selectedWorktreePaths],
  );
  const selectedDirtyWorktreeCount = useMemo(
    () => selectedDeletableWorktrees.filter((entry) => entry.is_dirty).length,
    [selectedDeletableWorktrees],
  );

  const stashes = effectiveScan?.stashes ?? [];
  const staleRemoteRefs = effectiveScan?.stale_remote_refs ?? [];
  const tabBadges = useMemo(
    () => countTabBadges(effectiveScan, effectiveWorktrees.length),
    [effectiveScan, effectiveWorktrees.length],
  );

  if (!isOpen) return null;

  // --- Branch actions ---
  const toggleBranch = (entry: CleanupBranchEntry) => {
    if (isBranchProtected(entry)) return;
    setSelectedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(entry.name)) {
        next.delete(entry.name);
      } else {
        next.add(entry.name);
      }
      return next;
    });
  };

  const selectBranchCandidates = () => {
    setSelectedBranches(new Set(getInitialBranchSelection(allBranches)));
  };

  const selectVisibleDeletableBranches = () => {
    setSelectedBranches((prev) => {
      const next = new Set(prev);
      for (const entry of filteredBranches) {
        if (!isBranchProtected(entry)) {
          next.add(entry.name);
        }
      }
      return next;
    });
  };

  const clearBranchSelection = () => {
    setSelectedBranches(new Set());
  };

  const handleDeleteSelectedBranches = async () => {
    if (!repoPath || selectedBranchEntries.length === 0) return;
    if (!isTauriRuntime()) {
      setErrorMessage("ブランチ削除は Tauri デスクトップ起動時に動作します。");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const res = await deleteLocalBranches({
        repo_path: repoPath,
        branch_names: selectedBranchEntries.map((entry) => entry.name),
        force_gone: forceGone,
        force_unmerged: forceUnmerged,
      });
      setFeedback({ summary: res.summary, skipped: res.skipped });
      await runFullScan(staleDays);
      await onCleanupCompleted?.(res.summary);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  // --- Remote prune action ---
  const handlePruneRemotes = async () => {
    if (!repoPath) return;
    if (!isTauriRuntime()) {
      setErrorMessage("リモート追跡参照の整理は Tauri デスクトップ起動時に動作します。");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const res = await pruneRemoteRefs(repoPath, effectiveScan?.remote_name ?? null);
      setFeedback({ summary: res.summary, skipped: [] });
      await runFullScan(staleDays);
      await onCleanupCompleted?.(res.summary);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  // --- Worktree actions ---
  const toggleWorktreePath = (entry: WorktreeStatusEntry) => {
    if (isWorktreeProtected(entry)) return;
    setSelectedWorktreePaths((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) {
        next.delete(entry.path);
      } else {
        next.add(entry.path);
      }
      return next;
    });
  };

  const selectCleanWorktrees = () => {
    setSelectedWorktreePaths(new Set(getInitialCleanupSelection(effectiveWorktrees, null)));
  };

  const clearWorktreeSelection = () => {
    setSelectedWorktreePaths(new Set());
  };

  const handleIndividualWorktreeRemove = async (entry: WorktreeStatusEntry, force: boolean) => {
    if (isWorktreeProtected(entry) || !repoPath) return;
    if (!isTauriRuntime()) {
      setErrorMessage("Worktree 削除操作は Tauri デスクトップ起動時に動作します。");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const res = await removeWorktree(repoPath, entry.path, force, deleteBranches);
      setConfirmForcePath(null);
      setFeedback({ summary: res.summary, skipped: [] });
      await refreshWorktreeList();
      await runFullScan(staleDays);
      if (onWorktreeCleanupCompleted) {
        await onWorktreeCleanupCompleted(res);
      } else {
        await onCleanupCompleted?.(res.summary);
      }
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBatchWorktreeCleanup = async () => {
    if (!repoPath) return;
    if (!isTauriRuntime()) {
      setErrorMessage("Worktree 一括掃除は Tauri デスクトップ起動時に動作します。");
      return;
    }
    if (!pruneOnly && selectedDirtyWorktreeCount > 0 && !forceDirty) {
      setErrorMessage(
        "選択中に未コミット変更 (Dirty) を含むワークツリーがあります。「Dirty も強制削除する」にチェックを入れてください。",
      );
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const targetPaths = pruneOnly ? [] : selectedDeletableWorktrees.map((entry) => entry.path);
      const res = await cleanupWorktrees({
        repo_path: repoPath,
        worktree_paths: targetPaths,
        prune_only: pruneOnly,
        force: forceDirty,
        delete_branches: deleteBranches,
      });
      setFeedback({ summary: res.summary, skipped: [] });
      await refreshWorktreeList();
      await runFullScan(staleDays);
      if (onWorktreeCleanupCompleted) {
        await onWorktreeCleanupCompleted(res);
      } else {
        await onCleanupCompleted?.(res.summary);
      }
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  // --- Stash actions ---
  const toggleStash = (entry: CleanupStashEntry) => {
    setSelectedStashIndices((prev) => {
      const next = new Set(prev);
      if (next.has(entry.index)) {
        next.delete(entry.index);
      } else {
        next.add(entry.index);
      }
      return next;
    });
  };

  const selectAllStashes = () => {
    setSelectedStashIndices(new Set(stashes.map((s) => s.index)));
  };

  const clearStashSelection = () => {
    setSelectedStashIndices(new Set());
  };

  const handleDropSelectedStashes = async () => {
    if (!repoPath || selectedStashIndices.size === 0) return;
    if (!isTauriRuntime()) {
      setErrorMessage("Stash の削除は Tauri デスクトップ起動時に動作します。");
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    try {
      const targets = buildStashDropTargets(stashes, selectedStashIndices);
      const res = await dropStashes({
        repo_path: repoPath,
        targets,
      });
      setFeedback({ summary: res.summary, skipped: res.skipped });
      await runFullScan(staleDays);
      await onCleanupCompleted?.(res.summary);
    } catch (err) {
      setErrorMessage(formatGraphError(err));
    } finally {
      setBusy(false);
    }
  };

  const dirtyBlocked = !pruneOnly && selectedDirtyWorktreeCount > 0 && !forceDirty;
  const worktreeSubmitDisabled =
    busy || !repoPath || (!pruneOnly && selectedDeletableWorktrees.length === 0) || dirtyBlocked;
  const branchSubmitDisabled = busy || !repoPath || selectedBranchEntries.length === 0;
  const stashSubmitDisabled = busy || !repoPath || selectedStashIndices.size === 0;
  const remoteSubmitDisabled = busy || !repoPath || !effectiveScan?.remote_name;

  const tabs: { id: RepoCleanupTab; label: string; count: number; icon: typeof GitBranch }[] = [
    { id: "branches", label: "ブランチ", count: tabBadges.branches, icon: GitBranch },
    { id: "remotes", label: "リモート参照", count: tabBadges.remotes, icon: Globe },
    { id: "worktrees", label: "Worktree", count: tabBadges.worktrees, icon: FolderGit2 },
    { id: "stashes", label: "Stash", count: tabBadges.stashes, icon: Archive },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="リポジトリ総合掃除"
      data-testid={testId}
    >
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--gb-border)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
            <h2 className="truncate text-sm font-semibold">
              {activeTab === "worktrees"
                ? "リポジトリ掃除 / Worktree 一括掃除 / Prune"
                : "リポジトリ総合掃除"}
            </h2>
            {effectiveScan?.protection.default_branch && (
              <span
                title={formatProtectionPolicySummary(effectiveScan.protection)}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]"
              >
                <ShieldCheck className="h-3 w-3 text-[var(--gb-teal)]" />
                <span>基準: {effectiveScan.protection.default_branch}</span>
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={scanLoading || effectiveWorktreeLoading || busy}
              onClick={() => {
                void runFullScan(staleDays);
                void refreshWorktreeList();
              }}
              aria-label="掃除対象を再スキャン"
              title="掃除対象を再スキャン"
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${scanLoading || effectiveWorktreeLoading ? "animate-spin" : ""}`}
              />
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

        {/* Category Tabs */}
        <div
          role="tablist"
          aria-label="掃除カテゴリ"
          className="flex items-center gap-1 border-b border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 pt-2"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`cleanup-tab-${tab.id}`}
                onClick={() => {
                  setActiveTab(tab.id);
                  setErrorMessage(null);
                }}
                className={`inline-flex items-center gap-1.5 rounded-t-md border-x border-t px-3 py-1.5 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "border-[var(--gb-border)] bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                    : "border-transparent bg-transparent text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{tab.label}</span>
                <span className="rounded bg-[var(--gb-elevated)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--gb-muted)]">
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* BRANCHES TAB */}
        {activeTab === "branches" && (
          <>
            {/* Protection Policy Notice */}
            {effectiveScan && (
              <div
                data-testid="cleanup-protection-banner"
                className="space-y-1 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/45 px-4 py-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-[var(--gb-fg)]">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                  <span className="font-medium">
                    {formatProtectionPolicySummary(effectiveScan.protection)}
                  </span>
                </div>
                {effectiveScan.protection.fallback_notice && (
                  <p className="text-[10.5px] text-[var(--gb-muted)]">
                    {effectiveScan.protection.fallback_notice}
                  </p>
                )}
              </div>
            )}

            {/* Filter & Search Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/35 px-4 py-2">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: "all", label: `すべて (${branchCounts.all})` },
                    { id: "candidates", label: `掃除候補 (${branchCounts.candidates})` },
                    { id: "merged", label: `Merged (${branchCounts.merged})` },
                    { id: "gone", label: `Gone (${branchCounts.gone})` },
                    { id: "stale", label: `${staleDays}日超 (${branchCounts.stale})` },
                    { id: "protected", label: `保護 (${branchCounts.protected})` },
                  ] as const
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setBranchFilter(pill.id)}
                    className={`rounded border px-2 py-0.5 text-[10.5px] transition-colors ${
                      branchFilter === pill.id
                        ? "border-[var(--gb-primary)] bg-[var(--gb-elevated)] font-semibold text-[var(--gb-fg)]"
                        : "border-[var(--gb-border)] bg-[var(--gb-bg)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5">
                <label className="inline-flex items-center gap-1 text-[10.5px] text-[var(--gb-muted)]">
                  <span>未更新判定</span>
                  <span className="relative inline-flex items-center">
                    <select
                      aria-label="未更新判定日数"
                      value={staleDays}
                      disabled={scanLoading || busy}
                      onChange={(e) => {
                        const next = Number(e.target.value);
                        setStaleDays(next);
                        void runFullScan(next);
                      }}
                      className="appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-0.5 pr-5 pl-1.5 font-mono text-[10.5px] text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
                    >
                      {STALE_DAY_OPTIONS.map((days) => (
                        <option
                          key={days}
                          value={days}
                          className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                        >
                          {days}日
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute top-1/2 right-1 h-3 w-3 -translate-y-1/2 text-[var(--gb-muted)]"
                      aria-hidden="true"
                    />
                  </span>
                </label>
              </div>
            </div>

            {/* Search & Quick Select Row */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 px-4 py-2">
              <div className="relative min-w-[200px] flex-1">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]" />
                <input
                  type="text"
                  value={branchSearch}
                  onChange={(e) => setBranchSearch(e.target.value)}
                  placeholder="ブランチ名・コミット件名で絞り込み..."
                  aria-label="ブランチ名で絞り込み"
                  className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pl-7 pr-2 text-[11px] text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] focus:border-[var(--gb-primary)] focus:outline-none"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={selectBranchCandidates}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                >
                  Merged / Gone を選択
                </button>
                <button
                  type="button"
                  onClick={selectVisibleDeletableBranches}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                >
                  表示中を選択
                </button>
                <button
                  type="button"
                  onClick={clearBranchSelection}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                >
                  選択解除
                </button>
              </div>
            </div>

            {/* Branch List */}
            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-4">
              {scanLoading && allBranches.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[var(--gb-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>ブランチ・保護ルールをスキャン中...</span>
                </div>
              ) : filteredBranches.length === 0 ? (
                <div className="py-10 text-center text-[var(--gb-muted)]">
                  条件に一致するローカルブランチはありません。
                </div>
              ) : (
                filteredBranches.map((entry) => {
                  const protectedEntry = isBranchProtected(entry);
                  const checked = selectedBranches.has(entry.name);
                  const badges = getBranchStatusBadges(entry);

                  return (
                    <div
                      key={entry.name}
                      data-testid="cleanup-branch-row"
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
                          title={entry.protection_summary ?? entry.name}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={protectedEntry || busy}
                            onChange={() => toggleBranch(entry)}
                            aria-label={`ブランチ選択: ${entry.name}`}
                            className="mt-0.5 shrink-0 accent-[var(--gb-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <span
                                title={entry.name}
                                className="max-w-[300px] truncate font-mono text-xs font-semibold text-[var(--gb-fg)]"
                              >
                                {entry.name}
                              </span>
                              <span className="shrink-0 font-mono text-[10px] text-[var(--gb-muted)]">
                                {entry.short_oid}
                              </span>
                              {badges.map((badge) => (
                                <span
                                  key={badge.key}
                                  title={badge.tooltip}
                                  className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                    badge.tone === "protected"
                                      ? "border-[var(--gb-border)] bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                                      : badge.tone === "candidate"
                                        ? "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/10 text-[var(--gb-fg)]"
                                        : "border-[var(--gb-border)] bg-[var(--gb-bg)] text-[var(--gb-muted)]"
                                  }`}
                                >
                                  {badge.label}
                                </span>
                              ))}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--gb-muted)]">
                              <span className="font-mono">
                                {formatIsoDateShort(entry.last_commit_at)}（
                                {formatRelativeDays(entry.days_since_commit)}）
                              </span>
                              {entry.last_commit_subject && (
                                <span className="truncate">{entry.last_commit_subject}</span>
                              )}
                            </div>
                            {protectedEntry && entry.protection_summary && (
                              <div className="text-[10.5px] text-[var(--gb-muted)]">
                                保護理由: {entry.protection_summary}
                              </div>
                            )}
                          </div>
                        </label>

                        {protectedEntry && (
                          <button
                            type="button"
                            disabled
                            title={entry.protection_summary ?? "保護対象のため削除不可"}
                            aria-label={`削除保護: ${entry.protection_summary ?? entry.name}`}
                            className="inline-flex shrink-0 cursor-not-allowed items-center gap-1 rounded border border-[var(--gb-border)]/60 bg-[var(--gb-bg)] px-2 py-1 text-[10.5px] text-[var(--gb-muted)]"
                          >
                            <Lock className="h-3 w-3" />
                            <span>保護</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Branch Tab Footer */}
            <div className="space-y-2.5 border-t border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-3">
              <div className="flex flex-col gap-1.5 text-[11px]">
                {selectedGoneUnmergedCount > 0 && (
                  <label className="flex items-center gap-2 text-[var(--gb-fg)]">
                    <input
                      type="checkbox"
                      checked={forceGone}
                      onChange={(e) => setForceGone(e.target.checked)}
                      className="accent-[var(--gb-primary)]"
                    />
                    <span>
                      リモート削除済み (Gone) の {selectedGoneUnmergedCount}{" "}
                      件を強制削除する（Squash マージ済みブランチ向け -D）
                    </span>
                  </label>
                )}
                {selectedOtherUnmergedCount > 0 && (
                  <label className="flex items-center gap-2 font-medium text-[var(--gb-fg)]">
                    <input
                      type="checkbox"
                      checked={forceUnmerged}
                      onChange={(e) => setForceUnmerged(e.target.checked)}
                      className="accent-[var(--gb-error)]"
                    />
                    <span>
                      未マージの長期未更新/作業ブランチ {selectedOtherUnmergedCount}{" "}
                      件も強制削除する (--force / -D)
                    </span>
                  </label>
                )}
              </div>

              <CleanupFeedbackSection errorMessage={errorMessage} feedback={feedback} />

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
                  disabled={branchSubmitDisabled}
                  onClick={() => void handleDeleteSelectedBranches()}
                  data-testid="cleanup-branches-submit"
                  className="flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>選択したブランチを削除 ({selectedBranchEntries.length})</span>
                </button>
              </div>
            </div>
          </>
        )}

        {/* REMOTES TAB */}
        {activeTab === "remotes" && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 px-4 py-2 text-[11px] text-[var(--gb-muted)]">
              <span>
                リモート側で削除済み・ローカルに残っている追跡参照を{" "}
                <code className="rounded bg-[var(--gb-elevated)] px-1 font-mono text-[10.5px] text-[var(--gb-fg)]">
                  git fetch --prune
                </code>{" "}
                で一括整理します
              </span>
              {effectiveScan?.remote_name && (
                <span className="rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--gb-fg)]">
                  remote: {effectiveScan.remote_name}
                </span>
              )}
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
              {scanLoading && !effectiveScan ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[var(--gb-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>リモート追跡参照を確認中...</span>
                </div>
              ) : !effectiveScan?.remote_name ? (
                <div className="py-10 text-center text-[var(--gb-muted)]">
                  このリポジトリにはリモートが設定されていません。
                </div>
              ) : effectiveScan.remote_scan_error ? (
                <div className="flex items-start gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3 text-[11px] text-[var(--gb-muted)]">
                  <CloudOff className="mt-0.5 h-4 w-4 shrink-0" />
                  <div className="space-y-1">
                    <div className="font-medium text-[var(--gb-fg)]">
                      リモートの事前チェックを取得できませんでした（オフラインまたは認証エラー）
                    </div>
                    <div>{effectiveScan.remote_scan_error}</div>
                  </div>
                </div>
              ) : staleRemoteRefs.length === 0 ? (
                <div className="py-10 text-center text-[var(--gb-muted)]">
                  削除対象の古いリモート追跡参照はありません。下のボタンで最新状態へ同期できます。
                </div>
              ) : (
                staleRemoteRefs.map((entry) => (
                  <div
                    key={entry.ref_name}
                    data-testid="cleanup-remote-row"
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-xs font-semibold text-[var(--gb-fg)]">
                        {entry.ref_name}
                      </div>
                      <div className="text-[10.5px] text-[var(--gb-muted)]">
                        リモート側で削除済み（Prune 対象）
                      </div>
                    </div>
                    <span className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]">
                      prune
                    </span>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-2.5 border-t border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-3">
              <CleanupFeedbackSection errorMessage={errorMessage} feedback={feedback} />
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
                  disabled={remoteSubmitDisabled}
                  onClick={() => void handlePruneRemotes()}
                  data-testid="cleanup-remotes-submit"
                  className="flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    fetch --prune を実行
                    {staleRemoteRefs.length > 0 ? ` (${staleRemoteRefs.length} 件)` : ""}
                  </span>
                </button>
              </div>
            </div>
          </>
        )}

        {/* WORKTREES TAB */}
        {activeTab === "worktrees" && (
          <>
            {initialBranchFilter && (
              <div className="border-b border-[var(--gb-border)] bg-[var(--gb-elevated)]/60 px-4 py-2 text-[11px] text-[var(--gb-fg)]">
                ブランチ{" "}
                <span className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono">
                  {initialBranchFilter}
                </span>{" "}
                に紐づく作業用ワークツリーを整理対象として確認できます。
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 px-4 py-2">
              <span className="text-[11px] text-[var(--gb-muted)]">
                Main / 現在開いている Worktree は削除から保護されています
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={selectCleanWorktrees}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                >
                  Merged / Prunable を選択
                </button>
                <button
                  type="button"
                  onClick={clearWorktreeSelection}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                >
                  選択解除
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
              {effectiveWorktreeLoading && effectiveWorktrees.length === 0 ? (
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
                  const checked = selectedWorktreePaths.has(entry.path);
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
                            onChange={() => toggleWorktreePath(entry)}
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
                                  void handleIndividualWorktreeRemove(entry, false);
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
                            <span>
                              未コミット変更 (Dirty) が残っています。強制削除を実行しますか？
                            </span>
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleIndividualWorktreeRemove(entry, true)}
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
                  <span>紐づくローカルブランチも同時に削除（保護・デフォルトブランチは除外）</span>
                </label>
                {!pruneOnly && selectedDirtyWorktreeCount > 0 && (
                  <label className="flex items-center gap-2 font-medium text-[var(--gb-fg)]">
                    <input
                      type="checkbox"
                      checked={forceDirty}
                      onChange={(e) => setForceDirty(e.target.checked)}
                      className="accent-[var(--gb-error)]"
                    />
                    <span>
                      未コミット変更 (Dirty) を含む {selectedDirtyWorktreeCount} 件も強制削除する
                      (--force)
                    </span>
                  </label>
                )}
              </div>

              <CleanupFeedbackSection errorMessage={errorMessage} feedback={feedback} />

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
                  disabled={worktreeSubmitDisabled}
                  onClick={() => void handleBatchWorktreeCleanup()}
                  data-testid="worktree-cleanup-submit"
                  className="flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {pruneOnly
                      ? "Prune を実行"
                      : `選択した Worktree を掃除 (${selectedDeletableWorktrees.length})`}
                  </span>
                </button>
              </div>
            </div>
          </>
        )}

        {/* STASHES TAB */}
        {activeTab === "stashes" && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 px-4 py-2">
              <span className="text-[11px] text-[var(--gb-muted)]">
                複数選択時は大きいインデックスから降順で安全にドロップします（OID 照合付き）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={selectAllStashes}
                  disabled={stashes.length === 0}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
                >
                  すべて選択
                </button>
                <button
                  type="button"
                  onClick={clearStashSelection}
                  className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                >
                  選択解除
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
              {scanLoading && !effectiveScan ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[var(--gb-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Stash 一覧を取得中...</span>
                </div>
              ) : stashes.length === 0 ? (
                <div className="py-10 text-center text-[var(--gb-muted)]">
                  一時退避（Stash）はありません。
                </div>
              ) : (
                stashes.map((entry) => {
                  const checked = selectedStashIndices.has(entry.index);
                  return (
                    <label
                      key={`${entry.index}-${entry.oid}`}
                      data-testid="cleanup-stash-row"
                      className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition-colors ${
                        checked
                          ? "border-[var(--gb-primary)]/60 bg-[var(--gb-elevated)]/80"
                          : "border-[var(--gb-border)] bg-[var(--gb-bg)]/70"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => toggleStash(entry)}
                        aria-label={`Stash 選択: stash@{${entry.index}}`}
                        className="mt-0.5 shrink-0 accent-[var(--gb-primary)]"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--gb-fg)]">
                            stash@{"{"}
                            {entry.index}
                            {"}"}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--gb-muted)]">
                            {entry.short_oid}
                          </span>
                          <span className="font-mono text-[10px] text-[var(--gb-muted)]">
                            {formatIsoDateShort(entry.created_at)}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-[var(--gb-fg)]">
                          {entry.message || "(メッセージなし)"}
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            <div className="space-y-2.5 border-t border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-4 py-3">
              <CleanupFeedbackSection errorMessage={errorMessage} feedback={feedback} />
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
                  disabled={stashSubmitDisabled}
                  onClick={() => void handleDropSelectedStashes()}
                  data-testid="cleanup-stashes-submit"
                  className="flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>選択した Stash を削除 ({selectedStashIndices.size})</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function CleanupFeedbackSection({
  errorMessage,
  feedback,
}: {
  errorMessage: string | null;
  feedback: CleanupActionFeedback | null;
}) {
  return (
    <>
      {errorMessage && (
        <div className="flex items-center gap-2 rounded border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-2.5 py-1.5 text-[11px] text-[var(--gb-error)]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {feedback && (
        <div className="space-y-1.5 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--gb-fg)]">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            <span>{feedback.summary}</span>
          </div>
          {feedback.skipped.length > 0 && (
            <ul className="max-h-24 space-y-0.5 overflow-y-auto border-t border-[var(--gb-border)]/70 pt-1 text-[10.5px] text-[var(--gb-muted)]">
              {feedback.skipped.map((item) => (
                <li key={`${item.target}-${item.reason}`} className="truncate font-mono">
                  {item.target}: {item.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
