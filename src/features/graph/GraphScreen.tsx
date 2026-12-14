import { AlertCircle, GitCompareArrows, Loader2, RefreshCw, Sparkles, Tag, X } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type CloneRequest_Deserialize,
  type CommitDetail,
  type CommitNode,
  commands,
  type DiffTarget,
  type GhContextItem,
  type GitSyncResult,
  type GraphSnapshot,
  type RangeDetail,
  type RefItem,
  type RepoSummary,
  type WorkingTreeStatus,
  type WorktreeStatusEntry,
} from "../../generated/bindings";
import {
  checkoutRef,
  cloneRepository,
  createBranch,
  createTag,
  deleteBranch,
  fetchCommitDetail,
  fetchGraphSnapshot,
  fetchPrIssues,
  fetchRangeDetail,
  fetchWorkingTreeStatus,
  formatGraphError,
  gitFetch,
  gitPull,
  gitPush,
  isTauriRuntime,
  listWorktrees,
  openRepository,
  removeWorktree,
  resolvePrDiffTarget,
  stashApply,
  stashDrop,
  stashSave,
} from "./api";
import { CommitInspector } from "./CommitInspector";
import { type GraphSyncBusyAction, GraphToolbar, type InlineGraphFormKind } from "./GraphToolbar";
import {
  buildGraphRangeBriefingContext,
  filterCommits,
  isCommitHead,
  normalizeCommitRange,
  resolveCompareBaseTarget,
  resolveLinkedPrForCommit,
  resolvePreviousTagRange,
} from "./graphLayout";
import type { GraphReturnState } from "./graphReturn";
import { HorizontalGraphView } from "./HorizontalGraphView";
import { RefsSidebar } from "./RefsSidebar";
import {
  hasGithubRemote,
  loadRecentRepos,
  recordRecentRepo,
  removeRecentRepo,
} from "./recentRepos";
import type {
  GraphScreenProps as BaseGraphScreenProps,
  GraphBriefingContext,
  GraphRangeSelection,
  PrIssueItem,
  RecentRepoEntry,
  RepoCleanupTab,
  SidebarSectionKey,
  TreeOrientation,
} from "./types";
import { VerticalGraphView } from "./VerticalGraphView";
import { WelcomeRepoHub } from "./WelcomeRepoHub";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
import { getWorktreeDeleteGuardReason, isWorktreeProtected } from "./worktreeModel";

export interface GraphScreenBotProps {
  agentBotConfigured?: boolean;
  botActorLogin?: string | null;
  botSyncBusy?: boolean;
  onGitPushAsBot?: () => void | Promise<void>;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
}

export type GraphScreenProps = BaseGraphScreenProps &
  GraphScreenBotProps & {
    remoteRevision?: number;
    returnState?: RefObject<GraphReturnState | null>;
  };
export type { TreeOrientation } from "./types";

const DEFAULT_SNAPSHOT_LIMIT = 500;
const MAX_COMMIT_DETAIL_CACHE = 1;
const MAX_RANGE_DETAIL_CACHE = 1;
export const SYNC_STATUS_AUTO_DISMISS_MS = 8000;

export function shouldAutoDismissSyncStatus(params: {
  syncStatusMessage: string | null;
  syncErrorMessage: string | null;
  syncDetailsExpanded: boolean;
}): boolean {
  return (
    Boolean(params.syncStatusMessage) && !params.syncErrorMessage && !params.syncDetailsExpanded
  );
}

/**
 * Inserts/promotes `key` in a plain object cache while evicting oldest entries beyond `maxEntries`
 * so repeated commit/range inspections never accumulate unbounded detail payloads.
 */
export function upsertBoundedRecord<T>(
  prev: Record<string, T>,
  key: string,
  value: T,
  maxEntries: number,
): Record<string, T> {
  if (maxEntries <= 0) return {};
  const next: Record<string, T> = {};
  const entries = Object.entries(prev).filter(([k]) => k !== key);
  const keepCount = Math.max(0, maxEntries - 1);
  const startIdx = Math.max(0, entries.length - keepCount);
  for (let i = startIdx; i < entries.length; i += 1) {
    const [k, v] = entries[i];
    next[k] = v;
  }
  next[key] = value;
  return next;
}

/**
 * Runs post-mutation graph/worktree reload immediately without awaiting slow
 * background hooks (such as `gh` PR/Issue fetches).
 */
export function dispatchGraphMutationRefresh(params: {
  summary?: RepoSummary;
  bumpReloadNonce: () => void;
  clearCaches: () => void;
  onRepoMutated?: ((summary?: RepoSummary) => Promise<void>) | ((summary?: RepoSummary) => void);
  onBackgroundError?: (err: unknown) => void;
}): void {
  params.clearCaches();
  params.bumpReloadNonce();
  if (params.onRepoMutated) {
    void Promise.resolve(params.onRepoMutated(params.summary)).catch((err) => {
      params.onBackgroundError?.(err);
    });
  }
}

export function resolveInitialSelectedCommitOid(params: {
  snapshot?: GraphSnapshot | null;
  orientation: TreeOrientation;
  initialSelectedCommitOid?: string | null;
  initialRangeSelection?: GraphRangeSelection | null;
}): string | null {
  if (params.initialSelectedCommitOid !== undefined) {
    return params.initialSelectedCommitOid;
  }
  if (params.initialRangeSelection) {
    return params.initialRangeSelection.headOid;
  }
  if (!params.snapshot || params.orientation === "horizontal") {
    return null;
  }
  return (
    params.snapshot.commits.find((c) => isCommitHead(c))?.oid ??
    params.snapshot.commits[0]?.oid ??
    null
  );
}

export function resolveCommitClickTransition(params: {
  commits: CommitNode[];
  refs: RefItem[];
  clickedCommit: CommitNode;
  shiftKey: boolean;
  rangePickerActive: boolean;
  rangeAnchorOid: string | null;
  selectedCommitOid: string | null;
}): {
  selectedCommitOid: string;
  rangeSelection: GraphRangeSelection | null;
  rangePickerActive: boolean;
  rangeAnchorOid: string | null;
} {
  const {
    commits,
    refs,
    clickedCommit,
    shiftKey,
    rangePickerActive,
    rangeAnchorOid,
    selectedCommitOid,
  } = params;

  if (rangePickerActive) {
    if (!rangeAnchorOid || rangeAnchorOid === clickedCommit.oid) {
      return {
        selectedCommitOid: clickedCommit.oid,
        rangeSelection: null,
        rangePickerActive: true,
        rangeAnchorOid: clickedCommit.oid,
      };
    }
    const normalized = normalizeCommitRange(commits, refs, rangeAnchorOid, clickedCommit.oid);
    return {
      selectedCommitOid: normalized?.headOid ?? clickedCommit.oid,
      rangeSelection: normalized,
      rangePickerActive: false,
      rangeAnchorOid: null,
    };
  }

  if (shiftKey) {
    if (selectedCommitOid && selectedCommitOid !== clickedCommit.oid) {
      const normalized = normalizeCommitRange(commits, refs, selectedCommitOid, clickedCommit.oid);
      return {
        selectedCommitOid: normalized?.headOid ?? clickedCommit.oid,
        rangeSelection: normalized,
        rangePickerActive: false,
        rangeAnchorOid: null,
      };
    }
    return {
      selectedCommitOid: clickedCommit.oid,
      rangeSelection: null,
      rangePickerActive: true,
      rangeAnchorOid: clickedCommit.oid,
    };
  }

  return {
    selectedCommitOid: clickedCommit.oid,
    rangeSelection: null,
    rangePickerActive: false,
    rangeAnchorOid: null,
  };
}

export function resolveRangeToHeadTransition(params: {
  commits: CommitNode[];
  refs: RefItem[];
  fromOid: string;
  headCommitOid: string | null;
}): {
  selectedCommitOid: string;
  rangeSelection: GraphRangeSelection | null;
} {
  const { commits, refs, fromOid, headCommitOid } = params;
  if (!headCommitOid || fromOid === headCommitOid) {
    return { selectedCommitOid: fromOid, rangeSelection: null };
  }
  const normalized = normalizeCommitRange(commits, refs, fromOid, headCommitOid);
  return {
    selectedCommitOid: normalized?.headOid ?? headCommitOid,
    rangeSelection: normalized,
  };
}

export function resolveSelectionAfterOrientationSwitch(params: {
  prevOrientation: TreeOrientation;
  nextOrientation: TreeOrientation;
  selectedCommitOid: string | null;
  rangeSelection: GraphRangeSelection | null;
  rangePickerActive: boolean;
  snapshot: GraphSnapshot | null;
}): {
  shouldUpdate: boolean;
  selectedCommitOid: string | null;
  userHasSelected: boolean;
} {
  const {
    prevOrientation,
    nextOrientation,
    selectedCommitOid,
    rangeSelection,
    rangePickerActive,
    snapshot,
  } = params;
  if (
    prevOrientation === "vertical" &&
    nextOrientation === "horizontal" &&
    !rangeSelection &&
    !rangePickerActive
  ) {
    return { shouldUpdate: true, selectedCommitOid: null, userHasSelected: false };
  }
  if (
    prevOrientation === "horizontal" &&
    nextOrientation === "vertical" &&
    !selectedCommitOid &&
    !rangeSelection &&
    snapshot
  ) {
    const headOrFirst =
      snapshot.commits.find((c) => isCommitHead(c))?.oid ?? snapshot.commits[0]?.oid ?? null;
    return { shouldUpdate: true, selectedCommitOid: headOrFirst, userHasSelected: false };
  }
  return { shouldUpdate: false, selectedCommitOid, userHasSelected: false };
}

export function dispatchGraphRangeBriefMe(params: {
  commits: CommitNode[];
  range: GraphRangeSelection;
  onBriefMe?: (target?: DiffTarget, context?: GraphBriefingContext) => void;
}): void {
  if (!params.onBriefMe) return;
  params.onBriefMe(
    {
      kind: "range",
      base_oid: params.range.baseOid,
      head_oid: params.range.headOid,
    },
    buildGraphRangeBriefingContext(params.commits, params.range),
  );
}

export async function executeGraphBotPush(params: {
  activeRepoPath: string | null;
  tauriActive: boolean;
  onGitPushAsBot?: () => void | Promise<void>;
  pushBranchAsBot?: (repoPath: string) => Promise<GitSyncResult>;
  setSyncBusyAction: (action: GraphSyncBusyAction) => void;
  setSyncStatusMessage: (msg: string | null) => void;
  setSyncErrorMessage: (msg: string | null) => void;
  onSyncCountsUpdated: (ahead: number, behind: number) => void;
  refreshAfterMutation: () => Promise<void>;
}): Promise<void> {
  if (params.onGitPushAsBot) {
    params.setSyncBusyAction("push_bot");
    params.setSyncStatusMessage(null);
    params.setSyncErrorMessage(null);
    try {
      await params.onGitPushAsBot();
    } catch (err) {
      params.setSyncErrorMessage(formatGraphError(err));
    } finally {
      params.setSyncBusyAction(null);
    }
    return;
  }

  if (!params.activeRepoPath || !params.tauriActive) {
    params.setSyncErrorMessage("Bot 名義の Push 操作は Tauri デスクトップ起動時に動作します。");
    return;
  }

  params.setSyncBusyAction("push_bot");
  params.setSyncStatusMessage(null);
  params.setSyncErrorMessage(null);
  try {
    const pushFn = params.pushBranchAsBot ?? ((path: string) => commands.pushBranchAsBot(path));
    const result = await pushFn(params.activeRepoPath);
    params.onSyncCountsUpdated(result.ahead, result.behind);
    params.setSyncStatusMessage(result.summary || "Bot 名義で Push が完了しました");
    await params.refreshAfterMutation();
  } catch (err) {
    params.setSyncErrorMessage(formatGraphError(err));
  } finally {
    params.setSyncBusyAction(null);
  }
}

export type CleanupModalLaunchSource = "sidebar_header" | "worktrees_section" | "pr_completion";

export function resolveCleanupModalLaunch(
  source: CleanupModalLaunchSource,
  headRef?: string | null,
): { initialTab: RepoCleanupTab; branchFilter: string | null } {
  if (source === "sidebar_header") {
    return { initialTab: "branches", branchFilter: null };
  }
  return { initialTab: "worktrees", branchFilter: headRef ?? null };
}

export const INITIAL_COLLAPSED_SECTIONS: Record<SidebarSectionKey, boolean> = {
  local: false,
  worktrees: false,
  pull_requests: false,
  issues: false,
  stashes: true,
  remote: true,
  tags: true,
};

export function GraphScreen({
  remoteRevision = 0,
  returnState,
  repo,
  orientation,
  sidebarOpen,
  onToggleSidebar,
  onOpenDiff,
  onOpenFileDiff,
  onBriefMe,
  onChangeOrientation,
  onOpenRepo,
  onCloneRepo,
  onPickRepoFolder,
  onSwitchWorktree,
  onSelectPrIssue,
  onRepoMutated,
  workingTreeStatus: workingTreeStatusProp,
  prIssuesOverride,
  ghItemsOverride,
  prIssuesLoading: prIssuesLoadingProp,
  prIssuesError: prIssuesErrorProp,
  ghAvailable: ghAvailableProp,
  onRefreshPrIssues,
  onSelectionContextChange,
  onOpenLinkedPr,
  worktreesOverride,
  worktreeCleanupRequest,
  onOpenWorktreeCleanup,
  onWorktreesMutated,
  recentReposOverride,
  snapshotOverride,
  initialSelectedCommitOid: initialOid,
  initialRangeSelection: initialRange,
  detailOverride,
  rangeDetailOverride,
  agentBotConfigured,
  botActorLogin = null,
  botSyncBusy = false,
  onGitPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
}: GraphScreenProps) {
  const tauriActive = isTauriRuntime();

  const [internalRepo, setInternalRepo] = useState<RepoSummary | null>(null);
  const activeRepo = repo ?? internalRepo;
  const isLiveRepo = activeRepo !== null && tauriActive && !snapshotOverride;

  const [resume] = useState(() => {
    const saved = returnState?.current;
    return saved && saved.repoPath === activeRepo?.path ? saved : null;
  });
  const viewport = useRef(resume?.viewport.current ?? null);
  const initialSelectedCommitOid = resume ? resume.selectedCommitOid : initialOid;
  const initialRangeSelection = resume ? resume.rangeSelection : initialRange;
  const [snapshot, setSnapshot] = useState<GraphSnapshot | null>(() => snapshotOverride ?? null);
  const [limit, setLimit] = useState<number>(resume?.limit ?? DEFAULT_SNAPSHOT_LIMIT);
  const [snapshotLoading, setSnapshotLoading] = useState<boolean>(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const [prIssuesNonce, setPrIssuesNonce] = useState<number>(0);

  const [localOrientation, setLocalOrientation] = useState<TreeOrientation>(orientation);
  useEffect(() => {
    setLocalOrientation(orientation);
  }, [orientation]);
  const effectiveOrientation = onChangeOrientation ? orientation : localOrientation;
  const effectiveOrientationRef = useRef<TreeOrientation>(effectiveOrientation);
  effectiveOrientationRef.current = effectiveOrientation;
  const prevOrientationRef = useRef<TreeOrientation>(effectiveOrientation);

  const [recentRepos, setRecentRepos] = useState<RecentRepoEntry[]>(
    () => recentReposOverride ?? loadRecentRepos(),
  );
  useEffect(() => {
    if (recentReposOverride) {
      setRecentRepos(recentReposOverride);
    }
  }, [recentReposOverride]);

  useEffect(() => {
    if (activeRepo) {
      setRecentRepos(recordRecentRepo(activeRepo));
    }
  }, [activeRepo]);

  const [searchQuery, setSearchQuery] = useState<string>(resume?.searchQuery ?? "");
  const [activeInlineForm, setActiveInlineForm] = useState<InlineGraphFormKind>(null);

  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [collapsedSections, setCollapsedSections] = useState<Record<SidebarSectionKey, boolean>>(
    INITIAL_COLLAPSED_SECTIONS,
  );

  const [userHasSelected, setUserHasSelected] = useState<boolean>(
    () => initialSelectedCommitOid !== undefined || Boolean(initialRangeSelection),
  );
  const userHasSelectedRef = useRef<boolean>(userHasSelected);
  userHasSelectedRef.current = userHasSelected;

  const [selectedCommitOid, setSelectedCommitOid] = useState<string | null>(() =>
    resolveInitialSelectedCommitOid({
      snapshot: snapshotOverride,
      orientation: effectiveOrientation,
      initialSelectedCommitOid,
      initialRangeSelection,
    }),
  );
  const [rangeSelection, setRangeSelection] = useState<GraphRangeSelection | null>(
    () => initialRangeSelection ?? null,
  );
  const [rangePickerActive, setRangePickerActive] = useState<boolean>(false);
  const [rangeAnchorOid, setRangeAnchorOid] = useState<string | null>(null);
  const [activeRefName, setActiveRefName] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{
    oid: string;
    nonce: number;
  } | null>(null);

  const [detailCache, setDetailCache] = useState<Record<string, CommitDetail>>({});
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [compareMode, setCompareMode] = useState<boolean>(resume?.compareMode ?? false);
  const [rangeCache, setRangeCache] = useState<Record<string, RangeDetail>>({});
  const [rangeLoading, setRangeLoading] = useState<boolean>(false);
  const [rangeError, setRangeError] = useState<string | null>(null);

  const [internalWtStatus, setInternalWtStatus] = useState<WorkingTreeStatus | null>(null);
  const effectiveWtStatus =
    workingTreeStatusProp !== undefined ? workingTreeStatusProp : internalWtStatus;

  const [internalPrIssues, setInternalPrIssues] = useState<PrIssueItem[]>([]);
  const [internalPrIssuesLoading, setInternalPrIssuesLoading] = useState<boolean>(false);
  const [internalPrIssuesError, setInternalPrIssuesError] = useState<string | null>(null);

  const [internalWorktrees, setInternalWorktrees] = useState<WorktreeStatusEntry[] | null>(null);
  const [worktreesLoading, setWorktreesLoading] = useState<boolean>(false);
  const [cleanupModalOpen, setCleanupModalOpen] = useState<boolean>(false);
  const [cleanupBranchFilter, setCleanupBranchFilter] = useState<string | null>(null);
  const [cleanupInitialTab, setCleanupInitialTab] = useState<RepoCleanupTab>("branches");
  const lastCleanupNonceRef = useRef<number | null>(null);
  const lastSelectionNotifyKeyRef = useRef<string | null>(null);

  const [syncBusyAction, setSyncBusyAction] = useState<GraphSyncBusyAction>(null);
  const [mutationBusy, setMutationBusy] = useState<boolean>(false);
  const [syncStatusMessage, setSyncStatusMessage] = useState<string | null>(null);
  const [syncErrorMessage, setSyncErrorMessage] = useState<string | null>(null);
  const [syncDetailsExpanded, setSyncDetailsExpanded] = useState<boolean>(false);

  const clearSelectionAndRange = useCallback(() => {
    setRangeSelection(null);
    setRangePickerActive(false);
    setRangeAnchorOid(null);
    setSelectedCommitOid(null);
    setActiveRefName(null);
    setCompareMode(false);
    setUserHasSelected(false);
  }, []);

  // Reset limit, search, and caches when repo changes
  const activeRepoPath = activeRepo?.path ?? null;
  useEffect(() => {
    void activeRepoPath;
    setLimit(resume?.limit ?? DEFAULT_SNAPSHOT_LIMIT);
    setSearchQuery(resume?.searchQuery ?? "");
    setActiveInlineForm(null);
    setDetailCache({});
    setRangeCache({});
    setCompareMode(resume?.compareMode ?? false);
    setRangeSelection(initialRangeSelection ?? null);
    setRangePickerActive(false);
    setRangeAnchorOid(null);
    setUserHasSelected(initialSelectedCommitOid !== undefined || Boolean(initialRangeSelection));
    setSelectedCommitOid(
      initialSelectedCommitOid !== undefined
        ? initialSelectedCommitOid
        : (initialRangeSelection?.headOid ?? null),
    );
    setActiveRefName(null);
    setSnapshotError(null);
    setDetailError(null);
    setRangeError(null);
    setSyncStatusMessage(null);
    setSyncErrorMessage(null);
    setSyncDetailsExpanded(false);
    setInternalWtStatus(null);
    setInternalPrIssues([]);
    setInternalPrIssuesError(null);
    setInternalWorktrees(null);
    setCleanupModalOpen(false);
    setCleanupBranchFilter(null);
    setCleanupInitialTab("branches");
    lastSelectionNotifyKeyRef.current = null;
  }, [activeRepoPath, initialSelectedCommitOid, initialRangeSelection, resume]);

  useLayoutEffect(() => {
    if (!returnState || !activeRepoPath || !snapshot) return;
    returnState.current = {
      repoPath: activeRepoPath,
      selectedCommitOid,
      rangeSelection,
      searchQuery,
      limit,
      compareMode,
      viewport,
    };
  }, [
    returnState,
    activeRepoPath,
    snapshot,
    selectedCommitOid,
    rangeSelection,
    searchQuery,
    limit,
    compareMode,
  ]);

  // Auto-dismiss green sync status notices unless an error is active or details are expanded.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !shouldAutoDismissSyncStatus({
        syncStatusMessage,
        syncErrorMessage,
        syncDetailsExpanded,
      })
    ) {
      return;
    }
    const timerId = window.setTimeout(() => {
      setSyncStatusMessage(null);
    }, SYNC_STATUS_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timerId);
  }, [syncStatusMessage, syncErrorMessage, syncDetailsExpanded]);

  // Clear horizontal single-commit selection when switching vertical -> horizontal (unless range is active)
  useEffect(() => {
    const prev = prevOrientationRef.current;
    prevOrientationRef.current = effectiveOrientation;
    const transition = resolveSelectionAfterOrientationSwitch({
      prevOrientation: prev,
      nextOrientation: effectiveOrientation,
      selectedCommitOid,
      rangeSelection,
      rangePickerActive,
      snapshot,
    });
    if (!transition.shouldUpdate) return;
    setSelectedCommitOid(transition.selectedCommitOid);
    setUserHasSelected(transition.userHasSelected);
    if (effectiveOrientation === "horizontal") {
      setActiveRefName(null);
      setCompareMode(false);
    }
  }, [effectiveOrientation, selectedCommitOid, rangeSelection, rangePickerActive, snapshot]);

  // Open cleanup modal when triggered externally (e.g. after PR merge/close)
  useEffect(() => {
    if (!worktreeCleanupRequest) return;
    if (lastCleanupNonceRef.current === worktreeCleanupRequest.nonce) return;
    lastCleanupNonceRef.current = worktreeCleanupRequest.nonce;
    const launch = resolveCleanupModalLaunch("pr_completion", worktreeCleanupRequest.headRef);
    setCleanupInitialTab(launch.initialTab);
    setCleanupBranchFilter(launch.branchFilter);
    setCleanupModalOpen(true);
  }, [worktreeCleanupRequest]);

  const previousRemoteRevision = useRef(remoteRevision);
  // Sync snapshot from override or live Tauri command (never inject dummy commits!)
  useEffect(() => {
    void reloadNonce;
    const background = previousRemoteRevision.current !== remoteRevision;
    previousRemoteRevision.current = remoteRevision;
    if (snapshotOverride) {
      setSnapshot(snapshotOverride);
      setSnapshotLoading(false);
      setSnapshotError(null);
      setSelectedCommitOid((prev) => {
        if (prev && snapshotOverride.commits.some((c) => c.oid === prev)) {
          return prev;
        }
        if (effectiveOrientationRef.current === "horizontal" && !userHasSelectedRef.current) {
          return null;
        }
        return (
          snapshotOverride.commits.find((c) => isCommitHead(c))?.oid ??
          snapshotOverride.commits[0]?.oid ??
          null
        );
      });
      return;
    }

    if (!activeRepo || !tauriActive) {
      setSnapshot(null);
      setSnapshotLoading(false);
      setSnapshotError(null);
      setSelectedCommitOid(null);
      return;
    }

    let cancelled = false;
    if (!background) setSnapshotLoading(true);
    setSnapshotError(null);

    void fetchGraphSnapshot(activeRepo.path, limit)
      .then((nextSnapshot) => {
        if (cancelled) return;
        setSnapshot(nextSnapshot);
        const saved = returnState?.current;
        if (saved && saved.repoPath === activeRepo.path) {
          const range = saved.rangeSelection;
          const required = range ? [range.baseOid, range.headOid] : [saved.selectedCommitOid];
          if (required.some((oid) => oid && !nextSnapshot.commits.some((c) => c.oid === oid))) {
            viewport.current = null;
            setScrollRequest(null);
            clearSelectionAndRange();
            setSyncStatusMessage(
              "読み込んだ履歴に選択していた変更が見つからないため、選択を解除しました。",
            );
          }
          return;
        }
        setSelectedCommitOid((prev) => {
          if (background && (prev || userHasSelectedRef.current)) return prev;
          if (prev && nextSnapshot.commits.some((c) => c.oid === prev)) {
            return prev;
          }
          if (effectiveOrientationRef.current === "horizontal" && !userHasSelectedRef.current) {
            return null;
          }
          return (
            nextSnapshot.commits.find((c) => isCommitHead(c))?.oid ??
            nextSnapshot.commits[0]?.oid ??
            null
          );
        });
      })
      .catch((err) => {
        if (cancelled || background) return;
        setSnapshot(null);
        setSnapshotError(formatGraphError(err));
      })
      .finally(() => {
        if (!cancelled) {
          setSnapshotLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeRepo,
    tauriActive,
    snapshotOverride,
    limit,
    reloadNonce,
    remoteRevision,
    returnState,
    clearSelectionAndRange,
  ]);

  // Fetch WorkingTreeStatus when live and not overridden by parent
  useEffect(() => {
    void reloadNonce;
    if (workingTreeStatusProp !== undefined || !isLiveRepo || !activeRepo) {
      return;
    }
    let cancelled = false;
    void fetchWorkingTreeStatus(activeRepo.path)
      .then((status) => {
        if (!cancelled) {
          setInternalWtStatus(status);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInternalWtStatus(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workingTreeStatusProp, isLiveRepo, activeRepo, reloadNonce]);

  // Fetch PR / Issues independently from Git sync reloadNonce so Pull/Fetch/Push never wait on gh.
  useEffect(() => {
    void prIssuesNonce;
    if (prIssuesOverride !== undefined) return;
    if (!isLiveRepo || !activeRepo) {
      setInternalPrIssues([]);
      setInternalPrIssuesLoading(false);
      setInternalPrIssuesError(null);
      return;
    }
    let cancelled = false;
    setInternalPrIssuesLoading(true);
    setInternalPrIssuesError(null);
    void fetchPrIssues(activeRepo.path)
      .then((items) => {
        if (cancelled) return;
        setInternalPrIssues(
          items.map((item) => ({
            number: item.number,
            title: item.title,
            branch: item.head_ref ?? undefined,
            kind: item.kind,
            baseRef: item.base_ref ?? null,
            url: item.url ?? null,
            state: item.state,
          })),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setInternalPrIssues([]);
        setInternalPrIssuesError(formatGraphError(err));
      })
      .finally(() => {
        if (!cancelled) {
          setInternalPrIssuesLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [prIssuesOverride, isLiveRepo, activeRepo, prIssuesNonce]);

  // Fetch Worktree statuses when live and not overridden by parent
  useEffect(() => {
    void reloadNonce;
    if (worktreesOverride !== undefined || !isLiveRepo || !activeRepo) {
      return;
    }
    let cancelled = false;
    setWorktreesLoading(true);
    void listWorktrees(activeRepo.path)
      .then((entries) => {
        if (!cancelled) {
          setInternalWorktrees(entries);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInternalWorktrees(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setWorktreesLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [worktreesOverride, isLiveRepo, activeRepo, reloadNonce]);

  const filteredCommits = useMemo(() => {
    if (!snapshot) return [];
    return filterCommits(snapshot.commits, searchQuery);
  }, [snapshot, searchQuery]);

  const headCommitOid = useMemo(() => {
    if (!snapshot) return null;
    return (
      snapshot.commits.find((c) => isCommitHead(c))?.oid ??
      snapshot.refs.find((r) => r.is_head)?.target_oid ??
      null
    );
  }, [snapshot]);

  const selectedCommit = useMemo(() => {
    if (!selectedCommitOid || !snapshot) return null;
    return (
      snapshot.commits.find((c) => c.oid === selectedCommitOid) ??
      detailCache[selectedCommitOid]?.commit ??
      null
    );
  }, [snapshot, selectedCommitOid, detailCache]);

  const commitLaneByOid = useMemo(() => {
    const map: Record<string, number> = {};
    if (!snapshot) return map;
    for (const commit of snapshot.commits) {
      map[commit.oid] = commit.lane;
    }
    return map;
  }, [snapshot]);

  const commitTimeByOid = useMemo(() => {
    const map: Record<string, string> = {};
    if (!snapshot) return map;
    for (const commit of snapshot.commits) {
      map[commit.oid] = commit.committed_at;
    }
    return map;
  }, [snapshot]);

  const compareTarget = useMemo(() => {
    if (!snapshot) return null;
    return resolveCompareBaseTarget(snapshot.commits, snapshot.refs, selectedCommit);
  }, [snapshot, selectedCommit]);

  // Fetch commit detail whenever selectedCommitOid changes (only in live Tauri mode).
  // Release cached detail immediately when selection clears (e.g. horizontal idle state).
  useEffect(() => {
    if (!selectedCommitOid) {
      setDetailCache((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setDetailError(null);
      return;
    }
    if (detailOverride) return;
    if (detailCache[selectedCommitOid]) {
      setDetailError(null);
      return;
    }

    if (!isLiveRepo || !activeRepo) {
      return;
    }

    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);

    void fetchCommitDetail(activeRepo.path, selectedCommitOid)
      .then((detail) => {
        if (cancelled) return;
        setDetailCache((prev) =>
          upsertBoundedRecord(prev, selectedCommitOid, detail, MAX_COMMIT_DETAIL_CACHE),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setDetailError(formatGraphError(err));
      })
      .finally(() => {
        if (!cancelled) {
          setDetailLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [detailOverride, selectedCommitOid, detailCache, isLiveRepo, activeRepo]);

  // Fetch range detail automatically when rangeSelection or Compare mode is active
  const activeRangeTarget = useMemo(
    () =>
      rangeSelection
        ? { baseOid: rangeSelection.baseOid, headOid: rangeSelection.headOid }
        : compareMode && compareTarget
          ? { baseOid: compareTarget.baseOid, headOid: compareTarget.headOid }
          : null,
    [rangeSelection, compareMode, compareTarget],
  );
  const rangeKey = activeRangeTarget
    ? `${activeRangeTarget.baseOid}..${activeRangeTarget.headOid}`
    : null;

  useEffect(() => {
    if (!activeRangeTarget || !rangeKey) {
      setRangeCache((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setRangeError(null);
      return;
    }
    if (rangeDetailOverride) {
      return;
    }
    if (rangeCache[rangeKey]) {
      setRangeError(null);
      return;
    }

    if (!isLiveRepo || !activeRepo) {
      return;
    }

    let cancelled = false;
    setRangeLoading(true);
    setRangeError(null);

    void fetchRangeDetail(activeRepo.path, activeRangeTarget.baseOid, activeRangeTarget.headOid)
      .then((detail) => {
        if (cancelled) return;
        setRangeCache((prev) =>
          upsertBoundedRecord(prev, rangeKey, detail, MAX_RANGE_DETAIL_CACHE),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setRangeError(formatGraphError(err));
      })
      .finally(() => {
        if (!cancelled) {
          setRangeLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [rangeDetailOverride, activeRangeTarget, rangeKey, rangeCache, isLiveRepo, activeRepo]);

  const clearRangeOnly = useCallback(() => {
    setRangeSelection(null);
    setRangePickerActive(false);
    setRangeAnchorOid(null);
    setActiveRefName(null);
    if (effectiveOrientationRef.current === "horizontal") {
      setSelectedCommitOid(null);
      setUserHasSelected(false);
    }
  }, []);

  // Esc key cancels range picker or clears active range/commit selection
  useEffect(() => {
    if (typeof window === "undefined" || cleanupModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (activeInlineForm !== null) {
        setActiveInlineForm(null);
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (rangePickerActive) {
        setRangePickerActive(false);
        setRangeAnchorOid(null);
        return;
      }
      if (rangeSelection !== null || selectedCommitOid !== null || compareMode) {
        clearSelectionAndRange();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    cleanupModalOpen,
    activeInlineForm,
    rangePickerActive,
    rangeSelection,
    selectedCommitOid,
    compareMode,
    clearSelectionAndRange,
  ]);

  const handleToggleSection = useCallback((section: SidebarSectionKey) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [section]: !prev[section],
    }));
  }, []);

  const handleSelectCommit = useCallback(
    (commit: CommitNode, options?: { shiftKey?: boolean }) => {
      const commits = snapshot?.commits ?? [];
      const refs = snapshot?.refs ?? [];
      const transition = resolveCommitClickTransition({
        commits,
        refs,
        clickedCommit: commit,
        shiftKey: Boolean(options?.shiftKey),
        rangePickerActive,
        rangeAnchorOid,
        selectedCommitOid,
      });
      setSelectedCommitOid(transition.selectedCommitOid);
      setRangeSelection(transition.rangeSelection);
      setRangePickerActive(transition.rangePickerActive);
      setRangeAnchorOid(transition.rangeAnchorOid);
      setUserHasSelected(true);
      setActiveRefName(null);
      setCompareMode(false);
      setInspectorOpen(true);
    },
    [snapshot, rangePickerActive, rangeAnchorOid, selectedCommitOid],
  );

  const handleSelectRangeToHead = useCallback(
    (fromOid: string) => {
      if (!snapshot) return;
      const transition = resolveRangeToHeadTransition({
        commits: snapshot.commits,
        refs: snapshot.refs,
        fromOid,
        headCommitOid,
      });
      setSelectedCommitOid(transition.selectedCommitOid);
      setRangeSelection(transition.rangeSelection);
      setRangePickerActive(false);
      setRangeAnchorOid(null);
      setUserHasSelected(true);
      setActiveRefName(null);
      setCompareMode(false);
      setInspectorOpen(true);
    },
    [snapshot, headCommitOid],
  );

  const handleCompareTagWithPrevious = useCallback(
    (refItem: RefItem) => {
      if (!snapshot) return;
      const tagRange = resolvePreviousTagRange(snapshot.commits, snapshot.refs, refItem);
      setActiveRefName(refItem.name);
      setSelectedCommitOid(refItem.target_oid);
      setRangeSelection(tagRange);
      setRangePickerActive(false);
      setRangeAnchorOid(null);
      setUserHasSelected(true);
      setCompareMode(false);
      setInspectorOpen(true);
      setScrollRequest((prev) => ({
        oid: refItem.target_oid,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    },
    [snapshot],
  );

  const handleSelectRef = useCallback(
    (refItem: RefItem) => {
      if (refItem.kind === "tag") {
        handleCompareTagWithPrevious(refItem);
        return;
      }
      setActiveRefName(refItem.name);
      setSelectedCommitOid(refItem.target_oid);
      setRangeSelection(null);
      setRangePickerActive(false);
      setRangeAnchorOid(null);
      setUserHasSelected(true);
      setCompareMode(false);
      setInspectorOpen(true);
      setScrollRequest((prev) => ({
        oid: refItem.target_oid,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    },
    [handleCompareTagWithPrevious],
  );

  const handleJumpToHead = useCallback(() => {
    if (!headCommitOid) return;
    if (searchQuery.trim() && !filteredCommits.some((c) => c.oid === headCommitOid)) {
      setSearchQuery("");
    }
    setActiveRefName(null);
    setRangeSelection(null);
    setRangePickerActive(false);
    setRangeAnchorOid(null);
    setCompareMode(false);
    setSelectedCommitOid(headCommitOid);
    setUserHasSelected(true);
    setInspectorOpen(true);
    setScrollRequest((prev) => ({
      oid: headCommitOid,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, [headCommitOid, searchQuery, filteredCommits]);

  const handleToggleRangePicker = useCallback(() => {
    setRangePickerActive((prev) => {
      const next = !prev;
      if (!next) {
        setRangeAnchorOid(null);
      } else {
        setRangeAnchorOid(selectedCommitOid);
      }
      return next;
    });
  }, [selectedCommitOid]);

  const handleOpenWorkingTreeDiff = useCallback(() => {
    onOpenDiff({ kind: "working_tree" });
  }, [onOpenDiff]);

  const handleOpenRepo = useCallback(
    async (path: string) => {
      if (onOpenRepo) {
        const result = await onOpenRepo(path);
        if (result) {
          setRecentRepos(recordRecentRepo(result));
        }
        return;
      }
      if (!tauriActive) {
        throw new Error(
          "ローカルリポジトリの読み込みは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      const summary = await openRepository(path);
      setInternalRepo(summary);
      setRecentRepos(recordRecentRepo(summary));
      setReloadNonce((n) => n + 1);
    },
    [onOpenRepo, tauriActive],
  );

  const handleCloneRepo = useCallback(
    async (request: CloneRequest_Deserialize) => {
      if (onCloneRepo) {
        const result = await onCloneRepo(request);
        if (result) {
          setRecentRepos(recordRecentRepo(result));
        }
        return;
      }
      if (!tauriActive) {
        throw new Error(
          "リモートリポジトリのクローンは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      const summary = await cloneRepository(request);
      setInternalRepo(summary);
      setRecentRepos(recordRecentRepo(summary));
      setReloadNonce((n) => n + 1);
    },
    [onCloneRepo, tauriActive],
  );

  const handleRemoveRecentRepo = useCallback((path: string) => {
    setRecentRepos(removeRecentRepo(path));
  }, []);

  // Prioritize graph + working-tree reload; never block the Git sync critical path on gh PR fetches.
  const refreshAfterMutation = useCallback(
    async (summary?: RepoSummary) => {
      if (summary && !repo) {
        setInternalRepo(summary);
      }
      if (summary) {
        setRecentRepos(recordRecentRepo(summary));
      }
      dispatchGraphMutationRefresh({
        summary,
        clearCaches: () => {
          setDetailCache({});
          setRangeCache({});
        },
        bumpReloadNonce: () => setReloadNonce((n) => n + 1),
        onRepoMutated,
        onBackgroundError: (err) => setSyncErrorMessage(formatGraphError(err)),
      });
    },
    [repo, onRepoMutated],
  );

  const handleGitSync = useCallback(
    async (action: "fetch" | "pull" | "push") => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("Git 同期操作は Tauri デスクトップ起動時に動作します。");
        return;
      }
      setSyncBusyAction(action);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const result =
          action === "fetch"
            ? await gitFetch(activeRepo.path)
            : action === "pull"
              ? await gitPull(activeRepo.path)
              : await gitPush(activeRepo.path);
        setInternalWtStatus((prev) =>
          prev ? { ...prev, ahead: result.ahead, behind: result.behind } : prev,
        );
        setSyncStatusMessage(result.summary || `${action.toUpperCase()} が完了しました`);
        await refreshAfterMutation();
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
      } finally {
        setSyncBusyAction(null);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleGitPushAsBot = useCallback(async () => {
    await executeGraphBotPush({
      activeRepoPath: activeRepo?.path ?? null,
      tauriActive,
      onGitPushAsBot,
      setSyncBusyAction,
      setSyncStatusMessage,
      setSyncErrorMessage,
      onSyncCountsUpdated: (nextAhead, nextBehind) => {
        setInternalWtStatus((prev) =>
          prev ? { ...prev, ahead: nextAhead, behind: nextBehind } : prev,
        );
      },
      refreshAfterMutation,
    });
  }, [activeRepo, tauriActive, onGitPushAsBot, refreshAfterMutation]);

  const handleCheckoutRef = useCallback(
    async (refName: string) => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("チェックアウト操作は Tauri デスクトップ起動時に動作します。");
        return;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const summary = await checkoutRef(activeRepo.path, refName);
        setSyncStatusMessage(`${refName} をチェックアウトしました`);
        await refreshAfterMutation(summary);
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleCreateBranch = useCallback(
    async (branchName: string, startPoint: string | null, checkout: boolean): Promise<boolean> => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("ブランチ作成は Tauri デスクトップ起動時に動作します。");
        return false;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const summary = await createBranch(activeRepo.path, branchName, startPoint, checkout);
        setSyncStatusMessage(`ブランチ ${branchName} を作成しました`);
        await refreshAfterMutation(summary);
        return true;
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
        return false;
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleDeleteBranch = useCallback(
    async (branchName: string, force: boolean): Promise<boolean> => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("ブランチ削除は Tauri デスクトップ起動時に動作します。");
        return false;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const summary = await deleteBranch(activeRepo.path, branchName, force);
        setSyncStatusMessage(`ブランチ ${branchName} を削除しました`);
        await refreshAfterMutation(summary);
        return true;
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
        return false;
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleCreateTag = useCallback(
    async (tagName: string, targetOid: string | null, message: string | null): Promise<boolean> => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("タグ作成は Tauri デスクトップ起動時に動作します。");
        return false;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const summary = await createTag(activeRepo.path, tagName, targetOid, message);
        setSyncStatusMessage(`タグ ${tagName} を作成しました`);
        await refreshAfterMutation(summary);
        return true;
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
        return false;
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleStashSave = useCallback(
    async (message: string | null, includeUntracked: boolean): Promise<boolean> => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("Stash 保存は Tauri デスクトップ起動時に動作します。");
        return false;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const nextStatus = await stashSave(activeRepo.path, message, includeUntracked);
        setInternalWtStatus(nextStatus);
        setSyncStatusMessage("作業ツリーを Stash に保存しました");
        await refreshAfterMutation();
        return true;
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
        return false;
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleStashApply = useCallback(
    async (stashIndex: number, pop: boolean) => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("Stash 適用は Tauri デスクトップ起動時に動作します。");
        return;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const nextStatus = await stashApply(activeRepo.path, stashIndex, pop);
        setInternalWtStatus(nextStatus);
        setSyncStatusMessage(
          `stash@{${stashIndex}} を${pop ? "適用して削除 (Pop)" : "適用 (Apply)"}しました`,
        );
        await refreshAfterMutation();
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleStashDrop = useCallback(
    async (stashIndex: number) => {
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("Stash 削除は Tauri デスクトップ起動時に動作します。");
        return;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const summary = await stashDrop(activeRepo.path, stashIndex);
        setSyncStatusMessage(`stash@{${stashIndex}} を破棄しました`);
        await refreshAfterMutation(summary);
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleSwitchWorktree = useCallback(
    async (worktreePath: string) => {
      if (onSwitchWorktree) {
        await onSwitchWorktree(worktreePath);
        return;
      }
      try {
        await handleOpenRepo(worktreePath);
        setSyncStatusMessage(`Worktree (${worktreePath}) へ切り替えました`);
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
      }
    },
    [onSwitchWorktree, handleOpenRepo],
  );

  const effectiveWorktrees = worktreesOverride ?? internalWorktrees ?? undefined;

  const handleRemoveWorktree = useCallback(
    async (worktreePath: string, force: boolean, deleteBranch: boolean): Promise<boolean> => {
      const targetEntry = effectiveWorktrees?.find((w) => w.path === worktreePath);
      if (targetEntry && isWorktreeProtected(targetEntry)) {
        setSyncErrorMessage(
          getWorktreeDeleteGuardReason(targetEntry) ??
            "メインまたは現在開いているワークツリーは削除できません。",
        );
        return false;
      }
      if (!activeRepo || !tauriActive) {
        setSyncErrorMessage("Worktree 削除は Tauri デスクトップ起動時に動作します。");
        return false;
      }
      setMutationBusy(true);
      setSyncStatusMessage(null);
      setSyncErrorMessage(null);
      try {
        const res = await removeWorktree(activeRepo.path, worktreePath, force, deleteBranch);
        setSyncStatusMessage(res.summary || "Worktree を削除しました");
        await refreshAfterMutation();
        return true;
      } catch (err) {
        setSyncErrorMessage(formatGraphError(err));
        return false;
      } finally {
        setMutationBusy(false);
      }
    },
    [effectiveWorktrees, activeRepo, tauriActive, refreshAfterMutation],
  );

  const handleOpenRepoCleanup = useCallback(
    (initialTab: RepoCleanupTab = "branches", headRef?: string | null) => {
      setCleanupInitialTab(initialTab);
      setCleanupBranchFilter(headRef ?? null);
      setCleanupModalOpen(true);
      onOpenWorktreeCleanup?.(headRef);
    },
    [onOpenWorktreeCleanup],
  );

  const handleManualRefreshPrIssues = useCallback(() => {
    if (onRefreshPrIssues) {
      void Promise.resolve(onRefreshPrIssues()).catch((err) => {
        setSyncErrorMessage(formatGraphError(err));
      });
      return;
    }
    setPrIssuesNonce((n) => n + 1);
  }, [onRefreshPrIssues]);

  const handleSelectPrIssue = useCallback(
    async (item: PrIssueItem) => {
      if (onSelectPrIssue) {
        await onSelectPrIssue(item);
        return;
      }
      if (snapshot && item.branch) {
        const matchedBranch = snapshot.refs.find(
          (r) => r.kind === "local_branch" && r.short_name === item.branch,
        );
        if (matchedBranch) {
          handleSelectRef(matchedBranch);
        }
      }
      if (isLiveRepo && activeRepo && item.kind !== "issue") {
        try {
          const target = await resolvePrDiffTarget(activeRepo.path, item.number);
          onOpenDiff(target);
        } catch (err) {
          setSyncErrorMessage(formatGraphError(err));
        }
      }
    },
    [onSelectPrIssue, snapshot, handleSelectRef, isLiveRepo, activeRepo, onOpenDiff],
  );

  const activeCommitDetail =
    detailOverride ?? (selectedCommitOid ? (detailCache[selectedCommitOid] ?? null) : null);

  const activeRangeDetail =
    rangeDetailOverride ?? (rangeKey ? (rangeCache[rangeKey] ?? null) : null);

  const prIssues = prIssuesOverride ?? internalPrIssues;

  const effectiveGhItemsForPrLink = useMemo<GhContextItem[]>(() => {
    if (ghItemsOverride !== undefined) {
      return ghItemsOverride;
    }
    return prIssues.map((item) => ({
      number: item.number,
      kind: item.kind ?? "pull_request",
      title: item.title,
      head_ref: item.branch ?? null,
      base_ref: item.baseRef ?? null,
      url: item.url ?? null,
      state: item.state ?? "OPEN",
      author_login: null,
      is_bot_author: false,
    }));
  }, [ghItemsOverride, prIssues]);

  const linkedPrForSelectedCommit = useMemo(() => {
    if (!snapshot || rangeSelection) return null;
    return resolveLinkedPrForCommit({
      commit: selectedCommit,
      refs: snapshot.refs,
      ghItems: effectiveGhItemsForPrLink,
      commitDetail: activeCommitDetail,
    });
  }, [snapshot, rangeSelection, selectedCommit, effectiveGhItemsForPrLink, activeCommitDetail]);

  const activeSelectionTarget = useMemo<DiffTarget | null>(() => {
    if (rangeSelection) {
      return {
        kind: "range",
        base_oid: rangeSelection.baseOid,
        head_oid: rangeSelection.headOid,
      };
    }
    if (selectedCommit) {
      return { kind: "commit", oid: selectedCommit.oid };
    }
    return null;
  }, [rangeSelection, selectedCommit]);

  useEffect(() => {
    if (!snapshot || !onSelectionContextChange) return;
    const notifyKey = [
      activeRepoPath ?? "",
      selectedCommit?.oid ?? "",
      rangeSelection ? `${rangeSelection.baseOid}..${rangeSelection.headOid}` : "",
      linkedPrForSelectedCommit
        ? `${linkedPrForSelectedCommit.number}:${linkedPrForSelectedCommit.state}:${linkedPrForSelectedCommit.isOpenPr ? "open" : "closed"}`
        : "none",
    ].join("|");
    if (lastSelectionNotifyKeyRef.current === notifyKey) {
      return;
    }
    lastSelectionNotifyKeyRef.current = notifyKey;
    onSelectionContextChange({
      selectedCommit,
      rangeSelection,
      activeTarget: activeSelectionTarget,
      linkedPr: linkedPrForSelectedCommit,
    });
  }, [
    snapshot,
    activeRepoPath,
    onSelectionContextChange,
    selectedCommit,
    rangeSelection,
    activeSelectionTarget,
    linkedPrForSelectedCommit,
  ]);

  const rangeBriefingContext = useMemo(
    () =>
      snapshot && rangeSelection
        ? buildGraphRangeBriefingContext(snapshot.commits, rangeSelection)
        : null,
    [snapshot, rangeSelection],
  );

  const rangeAnchorCommit = useMemo(
    () =>
      rangeAnchorOid && snapshot
        ? (snapshot.commits.find((c) => c.oid === rangeAnchorOid) ?? null)
        : null,
    [rangeAnchorOid, snapshot],
  );

  // When snapshot === null and not currently loading, render WelcomeRepoHub (or error recovery)
  if (snapshot === null) {
    if (snapshotLoading) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-[var(--gb-bg)] text-xs text-[var(--gb-muted)]">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--gb-primary)]" />
          <span>コミットグラフを読み込んでいます...</span>
        </div>
      );
    }

    if (snapshotError && activeRepo) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 bg-[var(--gb-bg)] p-6 text-xs">
          <div className="flex max-w-lg items-start gap-2 rounded-lg border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-4 py-3 text-[var(--gb-error)]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{snapshotError}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1.5 font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>再試行</span>
            </button>
          </div>
        </div>
      );
    }

    return (
      <WelcomeRepoHub
        recentRepos={recentRepos}
        pendingRepo={activeRepo}
        tauriActive={tauriActive}
        onOpenRepo={handleOpenRepo}
        onCloneRepo={handleCloneRepo}
        onRemoveRecentRepo={handleRemoveRecentRepo}
        onPickDirectory={onPickRepoFolder}
        externalError={snapshotError}
        onClearExternalError={() => setSnapshotError(null)}
      />
    );
  }

  const stagedCount = effectiveWtStatus?.staged_count ?? 0;
  const unstagedCount = effectiveWtStatus?.unstaged_count ?? 0;
  const isDirty =
    snapshot.repo.is_dirty || Boolean(activeRepo?.is_dirty) || stagedCount > 0 || unstagedCount > 0;
  const ahead = effectiveWtStatus?.ahead ?? 0;
  const behind = effectiveWtStatus?.behind ?? 0;
  const remoteName = effectiveWtStatus?.remote_name ?? null;

  const prIssuesLoading = prIssuesLoadingProp ?? internalPrIssuesLoading;
  const prIssuesError = prIssuesErrorProp ?? internalPrIssuesError;
  const resolvedGhAvailable =
    ghAvailableProp ??
    (prIssuesError
      ? false
      : effectiveWtStatus
        ? hasGithubRemote(effectiveWtStatus.remote_url)
        : true);
  const canRefreshPrIssues = Boolean(onRefreshPrIssues) || prIssuesOverride === undefined;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      <RefsSidebar
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
        refs={snapshot.refs}
        isDirty={isDirty}
        selectedCommitOid={selectedCommitOid}
        activeRefName={activeRefName}
        commitLaneByOid={commitLaneByOid}
        commitTimeByOid={commitTimeByOid}
        prIssues={prIssues}
        prIssuesLoading={prIssuesLoading}
        prIssuesError={prIssuesError}
        ghAvailable={resolvedGhAvailable}
        onRefreshPrIssues={canRefreshPrIssues ? handleManualRefreshPrIssues : undefined}
        collapsedSections={collapsedSections}
        onToggleSection={handleToggleSection}
        onSelectRef={handleSelectRef}
        onCompareTagWithPrevious={handleCompareTagWithPrevious}
        onOpenWorkingTreeDiff={handleOpenWorkingTreeDiff}
        onSelectPrIssue={handleSelectPrIssue}
        onCheckoutRef={handleCheckoutRef}
        onDeleteBranch={handleDeleteBranch}
        onOpenCreateBranch={() => setActiveInlineForm("branch")}
        onOpenCreateTag={() => setActiveInlineForm("tag")}
        onStashSave={handleStashSave}
        onStashApply={handleStashApply}
        onStashDrop={handleStashDrop}
        onSwitchWorktree={handleSwitchWorktree}
        worktrees={effectiveWorktrees}
        worktreesLoading={worktreesLoading}
        onRemoveWorktree={handleRemoveWorktree}
        onOpenWorktreeCleanup={() => {
          const launch = resolveCleanupModalLaunch("worktrees_section");
          handleOpenRepoCleanup(launch.initialTab, launch.branchFilter);
        }}
        onOpenRepoCleanup={(tab) => {
          const launch = resolveCleanupModalLaunch(
            tab === "worktrees" ? "worktrees_section" : "sidebar_header",
          );
          handleOpenRepoCleanup(tab ?? launch.initialTab, launch.branchFilter);
        }}
        mutationBusy={mutationBusy || syncBusyAction !== null || Boolean(botSyncBusy)}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <GraphToolbar
          headBranch={snapshot.repo.head_branch ?? effectiveWtStatus?.head_branch ?? null}
          searchQuery={searchQuery}
          onChangeSearchQuery={setSearchQuery}
          totalCommitCount={snapshot.commits.length}
          filteredCommitCount={filteredCommits.length}
          hasHeadCommit={headCommitOid !== null}
          onJumpToHead={handleJumpToHead}
          rangePickerActive={rangePickerActive}
          rangeAnchorLabel={rangeAnchorCommit?.short_oid ?? null}
          rangeAnchorIsHead={
            rangeAnchorOid !== null && headCommitOid !== null && rangeAnchorOid === headCommitOid
          }
          onToggleRangePicker={handleToggleRangePicker}
          onSelectRangeToHead={() => {
            if (rangeAnchorOid) {
              handleSelectRangeToHead(rangeAnchorOid);
            }
          }}
          onCancelRangePicker={() => {
            setRangePickerActive(false);
            setRangeAnchorOid(null);
          }}
          isDirty={isDirty}
          stagedCount={stagedCount}
          unstagedCount={unstagedCount}
          ahead={ahead}
          behind={behind}
          remoteName={remoteName}
          syncBusyAction={syncBusyAction}
          botSyncBusy={botSyncBusy}
          agentBotConfigured={agentBotConfigured}
          botActorLogin={botActorLogin}
          syncStatusMessage={syncStatusMessage}
          syncErrorMessage={syncErrorMessage}
          onDismissSyncMessage={() => {
            setSyncStatusMessage(null);
            setSyncErrorMessage(null);
            setSyncDetailsExpanded(false);
          }}
          onSyncDetailsExpandedChange={setSyncDetailsExpanded}
          onGitFetch={() => void handleGitSync("fetch")}
          onGitPull={() => void handleGitSync("pull")}
          onGitPush={() => void handleGitSync("push")}
          onGitPushAsBot={() => void handleGitPushAsBot()}
          onOpenCreateBotPr={onOpenCreateBotPr}
          onOpenAgentBotSetup={onOpenAgentBotSetup}
          onOpenWorkingTreeDiff={handleOpenWorkingTreeDiff}
          onCreateBranch={handleCreateBranch}
          onCreateTag={handleCreateTag}
          defaultTargetOid={selectedCommit?.oid ?? headCommitOid}
          defaultTargetLabel={selectedCommit?.short_oid ?? null}
          activeInlineForm={activeInlineForm}
          onChangeActiveInlineForm={setActiveInlineForm}
          mutationBusy={mutationBusy || syncBusyAction !== null || Boolean(botSyncBusy)}
        />

        {rangeSelection && (
          <div
            data-testid="graph-range-banner"
            className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs ${
              rangeSelection.scenario === "release_notes"
                ? "border-[var(--gb-amber)]/40 bg-[var(--gb-amber)]/10"
                : "border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/10"
            }`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {rangeSelection.scenario === "release_notes" ? (
                <Tag className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]" />
              ) : (
                <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              )}
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] font-semibold ${
                  rangeSelection.scenario === "release_notes"
                    ? "border-[var(--gb-amber)]/50 bg-[var(--gb-amber)]/20 text-[#fde68a]"
                    : "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/20 text-[var(--gb-teal)]"
                }`}
              >
                {rangeSelection.scenario === "release_notes"
                  ? "リリース変更点"
                  : "範囲キャッチアップ"}
              </span>
              <span className="truncate font-mono text-[11.5px] font-semibold text-[var(--gb-fg)]">
                {rangeSelection.scenario === "release_notes"
                  ? `リリース差分: ${rangeSelection.baseLabel} .. ${rangeSelection.headLabel}`
                  : `${rangeSelection.baseLabel} .. ${rangeSelection.headLabel}`}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-[var(--gb-muted)]">
                {rangeSelection.commitCount} commits
              </span>
              {rangeBriefingContext && (rangeBriefingContext.detectedPrCount ?? 0) > 0 && (
                <span className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)]/60 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--gb-fg)]">
                  {rangeBriefingContext.detectedPrCount} PRs
                </span>
              )}
              {rangeLoading && !activeRangeDetail ? (
                <span className="flex items-center gap-1 text-[11px] text-[var(--gb-muted)]">
                  <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
                  <span>統計を取得中...</span>
                </span>
              ) : activeRangeDetail ? (
                <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-[var(--gb-muted)]">
                  <span>{activeRangeDetail.changed_files_count} files</span>
                  <span className="text-[var(--gb-success)]">+{activeRangeDetail.additions}</span>
                  <span className="text-[var(--gb-error)]">-{activeRangeDetail.deletions}</span>
                </span>
              ) : rangeError ? (
                <span className="truncate text-[11px] text-[var(--gb-error)]">{rangeError}</span>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="graph-range-brief-me-btn"
                disabled={!onBriefMe}
                onClick={() => {
                  dispatchGraphRangeBriefMe({
                    commits: snapshot.commits,
                    range: rangeSelection,
                    onBriefMe,
                  });
                }}
                title={
                  onBriefMe
                    ? "この範囲の変更を AI がシナリオに合わせて要約・案内します"
                    : "AI ブリーフィング接続準備中"
                }
                className={`flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/20 px-2.5 py-1 text-xs font-semibold text-[var(--gb-teal)] ${
                  onBriefMe ? "hover:bg-[var(--gb-teal)]/30" : "opacity-80"
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>この範囲を Brief Me</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  onOpenDiff({
                    kind: "range",
                    base_oid: rangeSelection.baseOid,
                    head_oid: rangeSelection.headOid,
                  })
                }
                className="rounded-md bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-semibold text-white hover:opacity-90"
              >
                Diff を見る
              </button>
              <button
                type="button"
                onClick={clearRangeOnly}
                className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              >
                <X className="h-3 w-3" />
                <span>解除</span>
              </button>
            </div>
          </div>
        )}

        {snapshotError && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-3 py-1.5 text-xs text-[var(--gb-error)]">
            <span className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{snapshotError}</span>
            </span>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="flex items-center gap-1 rounded border border-[var(--gb-error)]/40 bg-[var(--gb-bg)]/40 px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--gb-bg)]/70"
            >
              <RefreshCw className="h-3 w-3" />
              <span>再試行</span>
            </button>
          </div>
        )}

        {searchQuery.trim().length > 0 && filteredCommits.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-[var(--gb-bg)] p-6 text-xs text-[var(--gb-muted)]">
            <span>「{searchQuery}」に一致するコミットがありません。</span>
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1 text-xs font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              検索をクリア
            </button>
          </div>
        ) : effectiveOrientation === "vertical" ? (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <VerticalGraphView
              viewport={viewport}
              commits={filteredCommits}
              selectedCommitOid={selectedCommitOid}
              scrollRequest={scrollRequest}
              hasMore={snapshot.has_more && searchQuery.trim().length === 0}
              loadingMore={snapshotLoading}
              rangeSelection={rangeSelection}
              rangeAnchorOid={rangeAnchorOid}
              onSelectCommit={handleSelectCommit}
              onLoadMore={() => setLimit((prev) => prev + 500)}
            />
            <CommitInspector
              open={inspectorOpen}
              onToggleOpen={() => setInspectorOpen((prev) => !prev)}
              selectedCommit={selectedCommit}
              isHeadCommit={
                selectedCommit !== null &&
                headCommitOid !== null &&
                selectedCommit.oid === headCommitOid
              }
              commitDetail={activeCommitDetail}
              detailLoading={detailLoading}
              detailError={detailError}
              compareMode={compareMode}
              compareTarget={compareTarget}
              rangeSelection={rangeSelection}
              rangeBriefingContext={rangeBriefingContext}
              rangeDetail={activeRangeDetail}
              rangeLoading={rangeLoading}
              rangeError={rangeError}
              linkedPr={linkedPrForSelectedCommit}
              onOpenLinkedPr={onOpenLinkedPr}
              onToggleCompare={() => {
                setRangeSelection(null);
                setCompareMode((prev) => !prev);
              }}
              onSelectRangeToHead={handleSelectRangeToHead}
              onClearRange={clearRangeOnly}
              onOpenDiff={onOpenDiff}
              onOpenFileDiff={onOpenFileDiff}
              onBriefMe={onBriefMe}
              onCheckoutCommit={handleCheckoutRef}
              onCreateBranchFromCommit={handleCreateBranch}
              onCreateTagFromCommit={handleCreateTag}
              mutationBusy={mutationBusy || syncBusyAction !== null || Boolean(botSyncBusy)}
            />
          </div>
        ) : (
          <HorizontalGraphView
            viewport={viewport}
            commits={filteredCommits}
            refs={snapshot.refs}
            selectedCommitOid={selectedCommitOid}
            headCommitOid={headCommitOid}
            scrollRequest={scrollRequest}
            commitDetail={activeCommitDetail}
            detailLoading={detailLoading}
            compareMode={compareMode}
            compareTarget={compareTarget}
            rangeSelection={rangeSelection}
            rangeAnchorOid={rangeAnchorOid}
            rangeDetail={activeRangeDetail}
            rangeLoading={rangeLoading}
            linkedPr={linkedPrForSelectedCommit}
            onOpenLinkedPr={onOpenLinkedPr}
            onSelectCommit={handleSelectCommit}
            onClearSelection={clearSelectionAndRange}
            onSelectRangeToHead={handleSelectRangeToHead}
            onToggleCompare={() => {
              setRangeSelection(null);
              setCompareMode((prev) => !prev);
            }}
            onOpenDiff={onOpenDiff}
            onBriefMe={onBriefMe}
          />
        )}
      </div>

      {cleanupModalOpen && (
        <WorktreeCleanupModal
          isOpen={cleanupModalOpen}
          onClose={() => setCleanupModalOpen(false)}
          repoPath={activeRepo?.path ?? null}
          worktrees={effectiveWorktrees}
          initialBranchFilter={cleanupBranchFilter}
          initialTab={cleanupInitialTab}
          loading={worktreesLoading}
          onRefreshWorktrees={() => setReloadNonce((n) => n + 1)}
          onCleanupCompleted={async (result) => {
            setSyncStatusMessage(result.summary || "Worktree を整理しました");
            await refreshAfterMutation();
            await onWorktreesMutated?.(result);
          }}
          onAnyCleanupCompleted={async (summary) => {
            setSyncStatusMessage(summary || "リポジトリを整理しました");
            await refreshAfterMutation();
          }}
        />
      )}
    </div>
  );
}
