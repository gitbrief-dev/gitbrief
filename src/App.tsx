import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  FolderOpen,
  GitPullRequest,
  Home,
  Settings,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBriefLogo } from "./app/GitBriefLogo";
import {
  cancelPendingIdleMemoryRelease,
  scheduleIdleMemoryRelease,
  useAlternateFiberFlush,
} from "./app/idleMemory";
import {
  type AnchorThreadState,
  closeInlineThread,
  expandInlineThread,
  resolveHunkMountLineNumbers,
  toggleOrFocusInlineThread,
  updateInlineThreadDraft,
} from "./app/inlineThreadPolicy";
import {
  useDesktopWindowChrome,
  WindowControlButtons,
  WindowResizeHandles,
} from "./app/WindowChrome";
import { AgentBotSetupModal } from "./features/agent_auth/AgentBotSetupModal";
import { resolveBotActorLogin } from "./features/agent_auth/agentAuthModel";
import { CreateBotPrModal } from "./features/agent_auth/CreateBotPrModal";
import { AiProviderPill } from "./features/briefing/AiProviderPill";
import { BriefMePopover } from "./features/briefing/BriefMePopover";
import {
  type ActiveReviewThreadSummary,
  applyCommitWalkthroughResult,
  applyFileWalkthroughResult,
  type BriefingTourState,
  buildPrGoalContext,
  buildReviewedCommitsContext,
  buildReviewedContexts,
  buildTourStepsByPath,
  buildTourTrailSteps,
  confirmCurrentHunkAndAdvance,
  createInitialTourState,
  DEFAULT_BRIEFING_GRANULARITY,
  DEFAULT_BRIEFING_MODE,
  DEFAULT_BRIEFING_SCENARIO,
  DEFAULT_BRIEFING_SCOPE,
  FALLBACK_PROVIDERS,
  findFirstActiveFilePath,
  formatBriefingError,
  formatReviewedCommitsForRequest,
  formatTargetBadge,
  type InlineReviewMessage,
  invokeGenerateCommitWalkthrough,
  invokeGenerateFileWalkthrough,
  invokeGeneratePrOverview,
  markCurrentTourStepReviewed,
  navigateTourStep,
  resolveProviderSelection,
  resolveWalkthroughSession,
  selectTourStep,
  setCommitWalkthroughLoading,
  setFileWalkthroughLoading,
  skipCurrentTourCommitAndAdvance,
  skipCurrentTourFileAndAdvance,
  sortProviders,
  type TourTrailStep,
  toggleTourCommitSkip,
  toggleTourFileSkip,
} from "./features/briefing/briefingModel";
import { CommitOverviewGuidePanel } from "./features/briefing/CommitOverviewGuidePanel";
import { FileWalkthroughHeader } from "./features/briefing/FileWalkthroughHeader";
import { GuidedTourBar } from "./features/briefing/GuidedTourBar";
import { InlineReviewCard } from "./features/briefing/InlineReviewCard";
import { OnDemandFilePromptCard } from "./features/briefing/OnDemandFilePromptCard";
import { PrCompletionModal } from "./features/briefing/PrCompletionModal";
import { PrOverviewGuidePanel } from "./features/briefing/PrOverviewGuidePanel";
import { WalkthroughInlineCard } from "./features/briefing/WalkthroughInlineCard";
import { type DiffLayoutMode, DiffScreen } from "./features/diff/DiffScreen";
import {
  type DiffSelectionSide,
  extractSelectedLinesText,
  resolveRowLineNumber,
} from "./features/diff/diffModel";
import type { ModuleSelection } from "./features/diff/ModuleSidebar";
import { GraphScreen, type TreeOrientation } from "./features/graph/GraphScreen";
import type { GraphReturnState } from "./features/graph/graphReturn";
import { hasGithubRemote, loadRecentRepos, recordRecentRepo } from "./features/graph/recentRepos";
import type {
  GraphBriefingContext,
  GraphSelectionContext,
  PrIssueItem,
  RecentRepoEntry,
} from "./features/graph/types";
import { loadFetchMinutes, saveFetchMinutes, useAutoFetch } from "./features/settings/autoFetch";
import { VoiceDock } from "./features/voice/VoiceDock";
import type { AutoFetchResult } from "./generated/bindings";
import {
  type AgentBotStatus,
  type AiProviderKind,
  type BriefingGenerationMode,
  type BriefingGranularity,
  type BriefingScenario,
  type BriefingScopeOptions,
  type CloneRequest_Deserialize,
  type CodeAnchor,
  type CreateBotPullRequestResult,
  commands,
  type DiffTarget,
  type EffortLevel,
  type FullFileDiff,
  type GhContextItem,
  type HunkWalkthroughGuide,
  type ProviderStatus,
  type RepoSummary,
  type SplitDiffRow,
  type WorkingTreeStatus,
  type WorktreeStatusEntry,
} from "./generated/bindings";

export type ActiveScreen = "graph" | "diff";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface TopbarGhContext {
  primaryPrItem: GhContextItem | null;
  primaryGhNumber: number | undefined;
  activeSourceLabel: string;
}

/**
 * Derives topbar PR button, Brief Me badge number, and inline review source label strictly
 * from the active `selectedGhItem` (and current `diffTarget`), never sticking to `ghItems[0]`
 * when the user selects a different PR, an issue, or a non-PR commit.
 */
export function resolveTopbarGhContext(params: {
  selectedGhItem: GhContextItem | null;
  diffTarget: DiffTarget;
}): TopbarGhContext {
  const { selectedGhItem, diffTarget } = params;
  const primaryPrItem = selectedGhItem?.kind === "pull_request" ? selectedGhItem : null;
  const primaryGhNumber = selectedGhItem?.number;
  const activeSourceLabel = selectedGhItem
    ? `${selectedGhItem.kind === "pull_request" ? "PR" : "Issue"} #${selectedGhItem.number}`
    : formatTargetBadge(diffTarget);
  return { primaryPrItem, primaryGhNumber, activeSourceLabel };
}

/**
 * Resolves a clicked sidebar Issue or PR row into the `GhContextItem` opened in the unified
 * 2-pane Issue/PR reading modal, reusing full GitHub metadata from `ghItems` when loaded.
 */
export function resolveSidebarPrIssueModalItem(
  item: PrIssueItem,
  ghItems: readonly GhContextItem[],
): GhContextItem {
  return (
    ghItems.find((gh) => gh.number === item.number && (!item.kind || gh.kind === item.kind)) ?? {
      number: item.number,
      kind: item.kind ?? "pull_request",
      title: item.title,
      head_ref: item.branch ?? null,
      base_ref: item.baseRef ?? null,
      url: item.url ?? null,
      state: item.state ?? "OPEN",
      author_login: null,
      is_bot_author: false,
    }
  );
}

function extractSymbolsFromFile(file: FullFileDiff | undefined): string[] {
  if (!file || file.is_binary) return [];
  const symbols = new Set<string>();
  const declRe =
    /\b(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|fn|struct|enum|trait|impl|pub\s+fn)\s+([A-Za-z_][A-Za-z0-9_]{2,})/g;
  for (const row of file.rows.slice(0, 400)) {
    const line = row.right_text || row.left_text;
    for (const match of line.matchAll(declRe)) {
      if (match[1]) {
        symbols.add(match[1]);
        if (symbols.size >= 24) return Array.from(symbols);
      }
    }
  }
  return Array.from(symbols);
}

export function App() {
  const [screen, setScreen] = useState<ActiveScreen>("graph");
  const graphReturn = useRef<GraphReturnState | null>(null);
  const [orientation, setOrientation] = useState<TreeOrientation>("vertical");
  const [diffLayout, setDiffLayout] = useState<DiffLayoutMode>("split");
  const [graphSidebarOpen, setGraphSidebarOpen] = useState(true);
  const [diffSidebarOpen, setDiffSidebarOpen] = useState(true);

  const [providers, setProviders] = useState<ProviderStatus[]>(FALLBACK_PROVIDERS);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [provider, setProvider] = useState<AiProviderKind>("agy");
  const [modelId, setModelId] = useState<string>("gemini-2.5-pro");
  const [preferredEffort, setEffort] = useState<EffortLevel>("high");
  const supportedEfforts = providers
    .find((p) => p.provider === provider)
    ?.models.find((m) => m.id === modelId)?.supported_efforts;
  const effort =
    supportedEfforts?.length && !supportedEfforts.includes(preferredEffort)
      ? supportedEfforts[0]
      : preferredEffort;

  const [repoPathInput, setRepoPathInput] = useState("");
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [fetchMinutes, setFetchMinutes] = useState(loadFetchMinutes);
  const [remoteRevision, setRemoteRevision] = useState(0);
  const [settingsEntry, setSettingsEntry] = useState<"general" | "setup">("setup");
  const [repo, setRepo] = useState<RepoSummary | null>(null);
  const [workingTreeStatus, setWorkingTreeStatus] = useState<WorkingTreeStatus | null>(null);
  const [ghItems, setGhItems] = useState<GhContextItem[]>([]);
  const [prIssuesLoading, setPrIssuesLoading] = useState(false);
  const [prIssuesError, setPrIssuesError] = useState<string | null>(null);
  const [selectedGhItem, setSelectedGhItem] = useState<GhContextItem | null>(null);
  const [recentRepos, setRecentRepos] = useState<RecentRepoEntry[]>(() => loadRecentRepos());
  const [worktrees, setWorktrees] = useState<WorktreeStatusEntry[] | undefined>(undefined);
  const [worktreeCleanupRequest, setWorktreeCleanupRequest] = useState<{
    headRef?: string | null;
    nonce: number;
  } | null>(null);

  const [diffTarget, setDiffTarget] = useState<DiffTarget>({ kind: "working_tree" });
  const [controlledDiffSelection, setControlledDiffSelection] = useState<
    ModuleSelection | undefined
  >(undefined);
  const [blockStatus, setBlockStatus] = useState<{ current: number; total: number }>({
    current: 0,
    total: 0,
  });
  const [jumpSignal, setJumpSignal] = useState<
    { direction: "prev" | "next"; nonce: number } | undefined
  >(undefined);
  const [scrollToAnchorSignal, setScrollToAnchorSignal] = useState<
    { anchor: CodeAnchor; nonce: number } | undefined
  >(undefined);
  const [diffRefreshKey, setDiffRefreshKey] = useState(0);

  // Brief Me & 4-stage Guided Walkthrough state
  const [briefingOpen, setBriefingOpen] = useState(false);
  const [briefingScope, setBriefingScope] = useState<BriefingScopeOptions>(DEFAULT_BRIEFING_SCOPE);
  const [briefingMode, setBriefingMode] = useState<BriefingGenerationMode>(DEFAULT_BRIEFING_MODE);
  const [briefingGranularity, setBriefingGranularity] = useState<BriefingGranularity>(
    DEFAULT_BRIEFING_GRANULARITY,
  );
  const [briefingScenario, setBriefingScenario] =
    useState<BriefingScenario>(DEFAULT_BRIEFING_SCENARIO);
  const [briefingRangeLabel, setBriefingRangeLabel] = useState<string | null>(null);
  const [prOverviewLoading, setPrOverviewLoading] = useState(false);
  const [prOverviewError, setPrOverviewError] = useState<string | null>(null);
  const [tourState, setTourState] = useState<BriefingTourState | null>(null);
  const [diffOnlyFilePaths, setDiffOnlyFilePaths] = useState<ReadonlySet<string>>(() => new Set());
  const [prCompletionOpen, setPrCompletionOpen] = useState(false);
  const [prCompletionTargetPr, setPrCompletionTargetPr] = useState<GhContextItem | null>(null);
  const [agentBotStatus, setAgentBotStatus] = useState<AgentBotStatus | null>(null);
  const [agentBotModalOpen, setAgentBotModalOpen] = useState(false);
  const [createBotPrModalOpen, setCreateBotPrModalOpen] = useState(false);
  const [botSyncBusy, setBotSyncBusy] = useState(false);

  const [selectedAnchor, setSelectedAnchor] = useState<CodeAnchor | null>(null);
  const [selectedSide, setSelectedSide] = useState<DiffSelectionSide>("right");
  const [streamFiles, setStreamFiles] = useState<FullFileDiff[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [threadsByKey, setThreadsByKey] = useState<Record<string, AnchorThreadState>>({});
  const [activateVoiceSignal, setActivateVoiceSignal] = useState<
    { nonce: number; anchor?: CodeAnchor | null } | undefined
  >(undefined);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const repoPathRef = useRef<string | null>(repo?.path ?? null);
  repoPathRef.current = repo?.path ?? null;
  const tourRunIdRef = useRef(0);
  const tourStateRef = useRef<BriefingTourState | null>(tourState);
  tourStateRef.current = tourState;
  const tourRootTargetRef = useRef<DiffTarget>({ kind: "working_tree" });
  const diffTargetRef = useRef<DiffTarget>(diffTarget);
  diffTargetRef.current = diffTarget;
  const prReqSeqRef = useRef(0);
  const repoOpenSeqRef = useRef(0);
  const prevScreenRef = useRef(screen);
  const prevHeavyOverlayOpenRef = useRef(false);
  const repoPickerRef = useRef<HTMLDivElement>(null);
  const flushAlternateFiber = useAlternateFiberFlush();
  const {
    config: windowChrome,
    isMaximized: windowMaximized,
    minimizeWindow,
    toggleMaximizeWindow,
    closeWindow,
    startResize,
  } = useDesktopWindowChrome(isTauriRuntime());

  // Close the repository switcher popover on Escape or outside click.
  useEffect(() => {
    if (!repoPickerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setRepoPickerOpen(false);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (repoPickerRef.current && !repoPickerRef.current.contains(event.target as Node)) {
        setRepoPickerOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handlePointerDown);
    };
  }, [repoPickerOpen]);

  // Release Diff-only data immediately whenever leaving the Diff screen and ask the backend
  // to trim caches/allocator pages when leaving heavy views.
  useEffect(() => {
    const prevScreen = prevScreenRef.current;
    prevScreenRef.current = screen;
    if (screen !== "diff") {
      setStreamFiles([]);
      setActiveFilePath(null);
      setBlockStatus({ current: 0, total: 0 });
      setJumpSignal(undefined);
      setScrollToAnchorSignal(undefined);
      setActivateVoiceSignal(undefined);
    }
    if (prevScreen === "diff" && screen !== "diff") {
      flushAlternateFiber();
      scheduleIdleMemoryRelease(`leave:diff->${screen}`);
    }
  }, [screen, flushAlternateFiber]);

  // Trigger backend idle memory release when heavy modals/overlays finish closing.
  const anyHeavyOverlayOpen =
    briefingOpen || prCompletionOpen || agentBotModalOpen || createBotPrModalOpen;
  useEffect(() => {
    const wasOpen = prevHeavyOverlayOpenRef.current;
    prevHeavyOverlayOpenRef.current = anyHeavyOverlayOpen;
    if (wasOpen && !anyHeavyOverlayOpen) {
      flushAlternateFiber();
      scheduleIdleMemoryRelease("modal_close");
    }
  }, [anyHeavyOverlayOpen, flushAlternateFiber]);

  // Trim caches when window becomes hidden/minimized, and clear pending timers on unmount.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        scheduleIdleMemoryRelease("window_hidden", 500);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      cancelPendingIdleMemoryRelease();
    };
  }, []);

  const lastRemoteRefs = useRef<{ path: string; fingerprint: string } | null>(null);
  const onAutoFetched = useCallback((result: AutoFetchResult, path: string) => {
    if (repoPathRef.current !== path) return;
    setWorkingTreeStatus((prev) =>
      prev &&
      prev.repo_path === path &&
      (prev.ahead !== result.ahead || prev.behind !== result.behind)
        ? { ...prev, ahead: result.ahead, behind: result.behind }
        : prev,
    );
    if (
      lastRemoteRefs.current?.path !== path ||
      lastRemoteRefs.current.fingerprint !== result.refs_fingerprint
    ) {
      lastRemoteRefs.current = { path, fingerprint: result.refs_fingerprint };
      setRemoteRevision((rev) => rev + 1);
    }
  }, []);
  useAutoFetch(
    isTauriRuntime() && workingTreeStatus?.remote_name && workingTreeStatus.repo_path === repo?.path
      ? repo.path
      : null,
    fetchMinutes,
    onAutoFetched,
  );
  function openSettings(entry: "general" | "setup") {
    setSettingsEntry(entry);
    setAgentBotModalOpen(true);
  }
  const refreshProviders = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setLoadingProviders(true);
    try {
      const list = await commands.listAiProviders();
      if (list.length > 0) {
        const sorted = sortProviders(list);
        setProviders(sorted);
        const resolved = resolveProviderSelection(sorted, providerRef.current);
        setProvider(resolved.provider);
        const activeStatus = sorted.find((item) => item.provider === resolved.provider);
        setModelId((current) =>
          activeStatus?.models.some((model) => model.id === current) ? current : resolved.modelId,
        );
      }
    } catch (err) {
      setErrorMessage(formatBriefingError(err));
    } finally {
      setLoadingProviders(false);
    }
  }, []);

  useEffect(() => {
    void refreshProviders();
  }, [refreshProviders]);

  const botRepoPath = repo?.path ?? null;
  const refreshAgentBotStatus = useCallback(async () => {
    if (!isTauriRuntime()) return;
    const path = botRepoPath;
    try {
      const next = await commands.getAccountBotStatus(null, path, false);
      if (repoPathRef.current === path) setAgentBotStatus(next);
    } catch {
      if (repoPathRef.current === path) setAgentBotStatus(null);
    }
  }, [botRepoPath]);

  useEffect(() => {
    setAgentBotStatus(null);
    void refreshAgentBotStatus();
  }, [refreshAgentBotStatus]);

  const agentBotConfigured = Boolean(agentBotStatus?.configured);
  const botActorLogin = resolveBotActorLogin(agentBotStatus);

  const headBranchCandidates = useMemo(() => {
    const candidates = new Set<string>();
    const wtHead = workingTreeStatus?.head_branch?.trim();
    if (wtHead) candidates.add(wtHead);
    const repoHead = repo?.head_branch?.trim();
    if (repoHead) candidates.add(repoHead);
    for (const wt of worktrees ?? []) {
      const branch = wt.branch?.trim();
      if (branch) candidates.add(branch);
    }
    for (const item of ghItems) {
      const headRef = item.head_ref?.trim();
      if (headRef) candidates.add(headRef);
    }
    return Array.from(candidates);
  }, [workingTreeStatus?.head_branch, repo?.head_branch, worktrees, ghItems]);

  const baseBranchCandidates = useMemo(() => {
    const candidates = new Set<string>(["main", "develop", "master"]);
    for (const item of ghItems) {
      const baseRef = item.base_ref?.trim();
      if (baseRef) candidates.add(baseRef);
    }
    return Array.from(candidates);
  }, [ghItems]);

  const handleChangeProvider = useCallback(
    (nextProvider: AiProviderKind) => {
      const resolved = resolveProviderSelection(providers, nextProvider);
      setProvider(resolved.provider);
      setModelId(resolved.modelId);
    },
    [providers],
  );

  const pickDirectoryPath = useCallback(async (): Promise<string | null> => {
    if (!isTauriRuntime()) {
      setErrorMessage(
        "フォルダ選択ダイアログは Tauri デスクトップ起動時（just dev）に動作します。",
      );
      return null;
    }
    const selected = await openDialog({ directory: true, multiple: false });
    return typeof selected === "string" && selected.trim() ? selected.trim() : null;
  }, []);

  // Refresh fast local repo state (working tree + worktrees) without waiting on gh CLI.
  const refreshLocalRepoState = useCallback(async (summary: RepoSummary) => {
    setRepo(summary);
    setRepoPathInput(summary.path);
    setRecentRepos(recordRecentRepo(summary));

    const [wtResult, worktreeResult] = await Promise.allSettled([
      commands.getWorkingTreeStatus(summary.path),
      commands.listWorktrees(summary.path),
    ]);

    if (repoPathRef.current !== summary.path) return;
    setWorkingTreeStatus(wtResult.status === "fulfilled" ? wtResult.value : null);
    if (worktreeResult.status === "fulfilled") {
      setWorktrees(worktreeResult.value);
    }
  }, []);

  // Independent background PR/Issue refresh so Pull/Fetch/Push never wait on gh CLI.
  const refreshPrIssuesBackground = useCallback((repoPath: string) => {
    if (!isTauriRuntime()) return;
    const seq = ++prReqSeqRef.current;
    setPrIssuesLoading(true);
    setPrIssuesError(null);
    void commands
      .listPrIssues(repoPath)
      .then((items) => {
        if (prReqSeqRef.current !== seq || repoPathRef.current !== repoPath) return;
        setGhItems(items);
        setPrIssuesError(null);
      })
      .catch((err) => {
        if (prReqSeqRef.current !== seq || repoPathRef.current !== repoPath) return;
        setGhItems([]);
        setPrIssuesError(formatBriefingError(err));
      })
      .finally(() => {
        if (prReqSeqRef.current === seq) {
          setPrIssuesLoading(false);
        }
      });
  }, []);

  const resetReviewStateForRepo = useCallback(
    (summary: RepoSummary) => {
      tourRunIdRef.current += 1;
      prReqSeqRef.current += 1;
      graphReturn.current = null;
      repoPathRef.current = summary.path;
      setRepo(summary);
      setRepoPathInput(summary.path);
      setRecentRepos(recordRecentRepo(summary));
      setWorkingTreeStatus(null);
      setGhItems([]);
      setPrIssuesLoading(false);
      setPrIssuesError(null);
      setDiffTarget({ kind: "working_tree" });
      setControlledDiffSelection(undefined);
      setBlockStatus({ current: 0, total: 0 });
      setJumpSignal(undefined);
      setScrollToAnchorSignal(undefined);
      setActivateVoiceSignal(undefined);
      setStreamFiles([]);
      setActiveFilePath(null);
      setSelectedGhItem(null);
      setSelectedAnchor(null);
      setThreadsByKey({});
      setTourState(null);
      setPrOverviewLoading(false);
      setPrOverviewError(null);
      setDiffOnlyFilePaths(new Set());
      setPrCompletionOpen(false);
      setPrCompletionTargetPr(null);
      setWorktrees(undefined);
      setWorktreeCleanupRequest(null);
      setRepoPickerOpen(false);
      flushAlternateFiber();
      scheduleIdleMemoryRelease("repo_switch");
    },
    [flushAlternateFiber],
  );

  const handleReturnToWelcome = useCallback(() => {
    repoOpenSeqRef.current += 1;
    tourRunIdRef.current += 1;
    prReqSeqRef.current += 1;
    repoPathRef.current = null;
    tourRootTargetRef.current = { kind: "working_tree" };
    setTourState(null);
    setPrOverviewLoading(false);
    setPrOverviewError(null);
    setDiffOnlyFilePaths(new Set());
    setBriefingOpen(false);
    setBriefingRangeLabel(null);
    setPrCompletionOpen(false);
    setPrCompletionTargetPr(null);
    setAgentBotStatus(null);
    setAgentBotModalOpen(false);
    setCreateBotPrModalOpen(false);
    graphReturn.current = null;
    setRepo(null);
    setRepoPathInput("");
    setWorkingTreeStatus(null);
    setGhItems([]);
    setPrIssuesLoading(false);
    setPrIssuesError(null);
    setSelectedGhItem(null);
    setWorktrees(undefined);
    setWorktreeCleanupRequest(null);
    setDiffTarget({ kind: "working_tree" });
    setControlledDiffSelection(undefined);
    setBlockStatus({ current: 0, total: 0 });
    setJumpSignal(undefined);
    setScrollToAnchorSignal(undefined);
    setSelectedAnchor(null);
    setStreamFiles([]);
    setActiveFilePath(null);
    setThreadsByKey({});
    setActivateVoiceSignal(undefined);
    setErrorMessage(null);
    setRepoPickerOpen(false);
    setScreen("graph");
    flushAlternateFiber();
    scheduleIdleMemoryRelease("welcome_return");
  }, [flushAlternateFiber]);

  const openRepoCore = useCallback(
    async (path: string): Promise<RepoSummary> => {
      const trimmed = path.trim();
      if (!trimmed) {
        throw new Error("リポジトリのパスを入力してください。");
      }
      if (!isTauriRuntime()) {
        throw new Error(
          "ローカルリポジトリの読み込みは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      const seq = ++repoOpenSeqRef.current;
      setErrorMessage(null);
      const summary = await commands.openRepository(trimmed);
      if (repoOpenSeqRef.current !== seq) return summary;
      resetReviewStateForRepo(summary);
      void refreshLocalRepoState(summary);
      refreshPrIssuesBackground(summary.path);
      return summary;
    },
    [resetReviewStateForRepo, refreshLocalRepoState, refreshPrIssuesBackground],
  );

  const handleOpenRepo = useCallback(
    async (path: string) => {
      try {
        await openRepoCore(path);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [openRepoCore],
  );

  const cloneRepoCore = useCallback(
    async (request: CloneRequest_Deserialize): Promise<RepoSummary> => {
      if (!isTauriRuntime()) {
        throw new Error(
          "リモートリポジトリのクローンは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      const seq = ++repoOpenSeqRef.current;
      setErrorMessage(null);
      const summary = await commands.cloneRepository(request);
      if (repoOpenSeqRef.current !== seq) return summary;
      resetReviewStateForRepo(summary);
      setScreen("graph");
      void refreshLocalRepoState(summary);
      refreshPrIssuesBackground(summary.path);
      return summary;
    },
    [resetReviewStateForRepo, refreshLocalRepoState, refreshPrIssuesBackground],
  );

  const handleTopbarPickRepoFolder = useCallback(async () => {
    const picked = await pickDirectoryPath();
    if (picked) {
      setRepoPathInput(picked);
      await handleOpenRepo(picked);
    }
  }, [pickDirectoryPath, handleOpenRepo]);

  function triggerJump(direction: "prev" | "next") {
    setJumpSignal((prev) => ({ direction, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  const handleRepoMutated = useCallback(
    async (summaryOverride?: RepoSummary) => {
      if (!isTauriRuntime()) return;
      const targetPath = summaryOverride?.path ?? repoPathRef.current;
      if (!targetPath) return;
      try {
        const nextSummary = summaryOverride ?? (await commands.openRepository(targetPath));
        if (repoPathRef.current !== targetPath) return;
        await refreshLocalRepoState(nextSummary);
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [refreshLocalRepoState],
  );

  const applyDiffTarget = useCallback((nextTarget: DiffTarget) => {
    const isSameTarget = JSON.stringify(diffTargetRef.current) === JSON.stringify(nextTarget);
    tourRunIdRef.current += 1;
    setTourState(null);
    setPrOverviewLoading(false);
    setPrOverviewError(null);
    setDiffOnlyFilePaths(new Set());
    setControlledDiffSelection(undefined);
    if (!isSameTarget) {
      setStreamFiles([]);
      setActiveFilePath(null);
      setSelectedAnchor(null);
      setThreadsByKey({});
    }
    setDiffTarget(nextTarget);
  }, []);

  const handleSelectPrIssue = useCallback(
    (item: PrIssueItem) => {
      const matched = resolveSidebarPrIssueModalItem(item, ghItems);
      setSelectedGhItem(matched);
      setPrCompletionTargetPr(matched);
      setBriefingOpen(false);
      setPrCompletionOpen(true);

      if (matched.kind === "pull_request" && repo && isTauriRuntime()) {
        void commands
          .listWorktrees(repo.path)
          .then((entries) => {
            if (repoPathRef.current === repo.path) {
              setWorktrees(entries);
            }
          })
          .catch(() => {});
      }
    },
    [ghItems, repo],
  );

  const runWorkingTreeUpdate = useCallback(
    async (fn: (repoPath: string) => Promise<WorkingTreeStatus>) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        const nextStatus = await fn(repo.path);
        setWorkingTreeStatus(nextStatus);
        const nextSummary = await commands.openRepository(repo.path);
        setRepo(nextSummary);
        setRecentRepos(recordRecentRepo(nextSummary));
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [repo],
  );

  const handleStageFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.stageFile(rp, path)),
    [runWorkingTreeUpdate],
  );
  const handleUnstageFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.unstageFile(rp, path)),
    [runWorkingTreeUpdate],
  );
  const handleStageAll = useCallback(
    () => runWorkingTreeUpdate((rp) => commands.stageAll(rp)),
    [runWorkingTreeUpdate],
  );
  const handleUnstageAll = useCallback(
    () => runWorkingTreeUpdate((rp) => commands.unstageAll(rp)),
    [runWorkingTreeUpdate],
  );
  const handleDiscardFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.discardFileChanges(rp, path)),
    [runWorkingTreeUpdate],
  );

  const handleCreateCommit = useCallback(
    async (message: string, amend: boolean) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        await commands.createCommit(repo.path, message, amend);
        const nextSummary = await commands.openRepository(repo.path);
        await refreshLocalRepoState(nextSummary);
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
        throw err;
      }
    },
    [repo, refreshLocalRepoState],
  );

  const handleStashSave = useCallback(
    (message: string | null, includeUntracked: boolean) =>
      runWorkingTreeUpdate((rp) => commands.stashSave(rp, message, includeUntracked)),
    [runWorkingTreeUpdate],
  );

  const prIssueSidebarItems = useMemo<PrIssueItem[] | undefined>(() => {
    if (!repo || !isTauriRuntime()) return undefined;
    return ghItems.map((item) => ({
      number: item.number,
      title: item.title,
      branch: item.head_ref ?? undefined,
      kind: item.kind,
      baseRef: item.base_ref ?? null,
      url: item.url ?? null,
      state: item.state,
    }));
  }, [repo, ghItems]);

  const activeSymbols = useMemo(() => {
    if (screen !== "diff" || streamFiles.length === 0) return [];
    const targetFile =
      streamFiles.find((f) => f.path === (selectedAnchor?.file_path ?? activeFilePath)) ??
      streamFiles[0];
    return extractSymbolsFromFile(targetFile);
  }, [screen, streamFiles, selectedAnchor?.file_path, activeFilePath]);

  const topbarGhContext = useMemo(
    () => resolveTopbarGhContext({ selectedGhItem, diffTarget }),
    [selectedGhItem, diffTarget],
  );
  const { primaryPrItem, primaryGhNumber, activeSourceLabel } = topbarGhContext;

  const handleGraphSelectionContextChange = useCallback(
    (context: GraphSelectionContext) => {
      applyDiffTarget(context.activeTarget ?? { kind: "working_tree" });
      setSelectedGhItem(context.linkedPr?.ghItem ?? null);
    },
    [applyDiffTarget],
  );

  const handleOpenBriefMe = useCallback(
    (target?: DiffTarget, context?: GraphBriefingContext) => {
      if (target) {
        applyDiffTarget(target);
      }
      if (context && "linkedPr" in context) {
        setSelectedGhItem(context.linkedPr ?? null);
      } else if (target?.kind === "range") {
        setSelectedGhItem(null);
      }
      if (context) {
        setBriefingScenario(context.scenario);
        setBriefingRangeLabel(context.rangeLabel ?? null);
        if (context.preferGranularity) {
          setBriefingGranularity(context.preferGranularity);
        } else if (target?.kind === "range") {
          setBriefingGranularity(
            (context.detectedPrCount ?? 0) > 0 ? "by_pull_request" : "by_commit",
          );
        }
      } else {
        setBriefingScenario(DEFAULT_BRIEFING_SCENARIO);
        setBriefingRangeLabel(null);
      }
      setBriefingOpen(true);
    },
    [applyDiffTarget],
  );

  const handleSelectAnchor = useCallback((anchor: CodeAnchor | null, side?: DiffSelectionSide) => {
    setSelectedAnchor(anchor);
    if (side) {
      setSelectedSide(side);
    }
  }, []);

  const handleStartInlineThread = useCallback(
    (anchor: CodeAnchor, side?: DiffSelectionSide) => {
      const resolvedSide: DiffSelectionSide = side ?? selectedSide;
      setSelectedAnchor(anchor);
      setSelectedSide(resolvedSide);
      setThreadsByKey((prev) =>
        toggleOrFocusInlineThread(prev, anchor, activeSourceLabel, {
          diffSide: resolvedSide,
        }),
      );
    },
    [activeSourceLabel, selectedSide],
  );

  const handleVoiceOrTextQuestion = useCallback(
    async (prompt: string, anchorFromDock: CodeAnchor | null, source: "voice" | "text") => {
      const resolvedAnchor: CodeAnchor = anchorFromDock ??
        selectedAnchor ?? {
          file_path: activeFilePath ?? streamFiles[0]?.path ?? "working-tree",
          start_line: 1,
          end_line: 1,
        };

      if (!isTauriRuntime() || !repo) {
        setErrorMessage(
          `AI レビュー質問 (${provider}) を実行するには、Tauri デスクトップアプリでリポジトリを開いてください。`,
        );
        return;
      }

      const key = `${resolvedAnchor.file_path}:${resolvedAnchor.start_line}-${resolvedAnchor.end_line}`;
      const userMsg: InlineReviewMessage = {
        id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: "user",
        content: prompt,
        source,
      };

      const existing = threadsByKey[key];
      const currentSessionId = existing?.sessions[provider] ?? null;

      setThreadsByKey((prev) => {
        const opened = toggleOrFocusInlineThread(prev, resolvedAnchor, activeSourceLabel, {
          forceOpen: true,
          diffSide: selectedSide,
        });
        const cur = opened[key];
        if (!cur) return opened;
        return {
          ...opened,
          [key]: {
            ...cur,
            messages: [...cur.messages, userMsg],
            autoFocusInput: false,
          },
        };
      });
      setSelectedAnchor(resolvedAnchor);

      try {
        const reply = await commands.askReviewQuestion({
          repo_path: repo.path,
          target: diffTarget,
          anchor: resolvedAnchor,
          prompt,
          session_id: currentSessionId,
          provider,
          model_id: modelId,
          effort,
        });
        const assistantMsg: InlineReviewMessage = {
          id: `assistant-${Date.now()}`,
          role: "assistant",
          content: reply.answer,
          suggestedFixSummary: reply.suggested_fix_summary ?? null,
        };
        setThreadsByKey((prev) => {
          const cur = prev[key];
          if (!cur) return prev;
          return {
            ...prev,
            [key]: {
              ...cur,
              sessions: reply.session_id
                ? { ...cur.sessions, [provider]: reply.session_id }
                : cur.sessions,
              messages: [...cur.messages, assistantMsg],
            },
          };
        });
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [
      selectedAnchor,
      selectedSide,
      activeFilePath,
      streamFiles,
      threadsByKey,
      activeSourceLabel,
      repo,
      diffTarget,
      provider,
      modelId,
      effort,
    ],
  );

  // Sync DiffScreen selection & anchor scroll whenever the active tour step changes.
  const syncDiffToTourStep = useCallback((nextTour: BriefingTourState) => {
    setTourState(nextTour);
    if (nextTour.activeStep.kind === "overview") {
      setDiffTarget((prev) =>
        JSON.stringify(prev) === JSON.stringify(tourRootTargetRef.current)
          ? prev
          : tourRootTargetRef.current,
      );
      setControlledDiffSelection(undefined);
      return;
    }

    if (nextTour.activeStep.kind === "commit_overview") {
      const { commitOid } = nextTour.activeStep;
      const unitTarget =
        nextTour.commitsByOid[commitOid]?.step.unit_target ??
        ({ kind: "commit", oid: commitOid } satisfies DiffTarget);
      setDiffTarget((prev) =>
        JSON.stringify(prev) === JSON.stringify(unitTarget) ? prev : unitTarget,
      );
      setControlledDiffSelection(undefined);
      const firstCommitFile = nextTour.commitsByOid[commitOid]?.fileOrderPaths.find(
        (path) => !nextTour.commitsByOid[commitOid]?.filesByPath[path]?.skipped,
      );
      if (firstCommitFile) {
        setSelectedAnchor({ file_path: firstCommitFile, start_line: 1, end_line: 1 });
      }
      return;
    }

    const { filePath, activeHunkIndex, commitOid } = nextTour.activeStep;
    if (commitOid) {
      const unitTarget =
        nextTour.commitsByOid[commitOid]?.step.unit_target ??
        ({ kind: "commit", oid: commitOid } satisfies DiffTarget);
      setDiffTarget((prev) =>
        JSON.stringify(prev) === JSON.stringify(unitTarget) ? prev : unitTarget,
      );
    }
    setControlledDiffSelection({ kind: "file", filePath });

    const entry = commitOid
      ? nextTour.commitsByOid[commitOid]?.filesByPath[filePath]
      : nextTour.filesByPath[filePath];
    const hunks = entry?.walkthrough?.hunks ?? [];
    const targetHunk = hunks.find((h) => h.index === activeHunkIndex) ?? hunks[0] ?? null;
    if (targetHunk) {
      setSelectedAnchor(targetHunk.anchor);
      setScrollToAnchorSignal((prev) => ({
        anchor: targetHunk.anchor,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    } else {
      const fileAnchor: CodeAnchor = { file_path: filePath, start_line: 1, end_line: 1 };
      setSelectedAnchor(fileAnchor);
    }
  }, []);

  const generateWalkthroughForCommit = useCallback(
    async (
      commitOid: string,
      runIdOverride?: number,
      targetOverride?: DiffTarget,
    ): Promise<void> => {
      const activeRepoPath = repoPathRef.current;
      const snapshotTour = tourStateRef.current;
      if (!activeRepoPath || !snapshotTour) return;
      const runId = runIdOverride ?? tourRunIdRef.current;
      const entry = snapshotTour.commitsByOid[commitOid];
      if (!entry || entry.loading) return;

      setTourState((prev) =>
        prev ? setCommitWalkthroughLoading(prev, commitOid, true, null) : prev,
      );

      try {
        const walkthrough = await invokeGenerateCommitWalkthrough({
          repo_path: activeRepoPath,
          target: targetOverride ?? tourRootTargetRef.current,
          commit_oid: commitOid,
          unit_target: entry.step.unit_target ?? null,
          unit_label: entry.step.short_oid,
          pr_number:
            entry.step.pr_number ??
            (snapshotTour.selectedGhItem?.kind === "pull_request"
              ? snapshotTour.selectedGhItem.number
              : null),
          issue_number:
            snapshotTour.selectedGhItem?.kind === "issue"
              ? snapshotTour.selectedGhItem.number
              : null,
          include_file_guide: snapshotTour.scope.include_file_guide,
          include_hunk_walkthrough: snapshotTour.scope.include_hunk_walkthrough,
          pr_goal_context: buildPrGoalContext(snapshotTour.overview),
          reviewed_commits: formatReviewedCommitsForRequest(snapshotTour, commitOid),
          session_id: resolveWalkthroughSession(provider, entry.walkthrough, snapshotTour.overview),
          provider,
          model_id: modelId,
          effort,
        });

        if (tourRunIdRef.current !== runId) return;
        setTourState((prev) =>
          prev ? applyCommitWalkthroughResult(prev, commitOid, walkthrough) : prev,
        );
      } catch (err) {
        if (tourRunIdRef.current !== runId) return;
        setTourState((prev) =>
          prev
            ? setCommitWalkthroughLoading(prev, commitOid, false, formatBriefingError(err))
            : prev,
        );
      }
    },
    [provider, modelId, effort],
  );

  const generateWalkthroughForFile = useCallback(
    async (
      filePath: string,
      includeHunkWalkthrough: boolean,
      runIdOverride?: number,
      targetOverride?: DiffTarget,
      commitOidOverride?: string | null,
    ) => {
      const activeRepoPath = repoPathRef.current;
      const snapshotTour = tourStateRef.current;
      if (!activeRepoPath || !snapshotTour) return;
      const runId = runIdOverride ?? tourRunIdRef.current;
      const resolvedCommitOid =
        commitOidOverride !== undefined
          ? commitOidOverride
          : snapshotTour.activeStep.kind === "overview"
            ? null
            : (snapshotTour.activeStep.commitOid ?? null);
      const entry = resolvedCommitOid
        ? snapshotTour.commitsByOid[resolvedCommitOid]?.filesByPath[filePath]
        : snapshotTour.filesByPath[filePath];
      if (!entry || entry.loading) return;

      const skipKey = resolvedCommitOid ? `${resolvedCommitOid}::${filePath}` : filePath;
      setDiffOnlyFilePaths((prev) => {
        if (!prev.has(skipKey) && !prev.has(filePath)) return prev;
        const next = new Set(prev);
        next.delete(skipKey);
        next.delete(filePath);
        return next;
      });
      setTourState((prev) =>
        prev ? setFileWalkthroughLoading(prev, filePath, true, null, resolvedCommitOid) : prev,
      );

      const commitEntry = resolvedCommitOid ? snapshotTour.commitsByOid[resolvedCommitOid] : null;
      const commitWalkthrough = commitEntry?.walkthrough ?? null;
      const prGoalContext = [
        buildPrGoalContext(snapshotTour.overview),
        commitWalkthrough
          ? `単位 ${commitWalkthrough.short_oid} (${commitWalkthrough.message_subject}): ${commitWalkthrough.why_this_commit} / ${commitWalkthrough.what_changed}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const effectiveDiffTarget: DiffTarget =
        targetOverride ??
        (resolvedCommitOid
          ? (commitEntry?.step.unit_target ?? { kind: "commit", oid: resolvedCommitOid })
          : diffTarget);

      try {
        const walkthrough = await invokeGenerateFileWalkthrough({
          repo_path: activeRepoPath,
          target: effectiveDiffTarget,
          file_path: filePath,
          issue_number:
            snapshotTour.selectedGhItem?.kind === "issue"
              ? snapshotTour.selectedGhItem.number
              : null,
          pr_number:
            snapshotTour.selectedGhItem?.kind === "pull_request"
              ? snapshotTour.selectedGhItem.number
              : null,
          include_hunk_walkthrough: includeHunkWalkthrough,
          pr_goal_context: prGoalContext,
          reviewed_contexts: buildReviewedContexts(snapshotTour, filePath, resolvedCommitOid),
          session_id: resolveWalkthroughSession(
            provider,
            entry.walkthrough,
            commitWalkthrough,
            snapshotTour.overview,
          ),
          provider,
          model_id: modelId,
          effort,
        });

        if (tourRunIdRef.current !== runId) return;
        setTourState((prev) => {
          if (!prev) return prev;
          const updated = applyFileWalkthroughResult(
            prev,
            filePath,
            walkthrough,
            resolvedCommitOid,
          );
          if (
            updated.activeStep.kind === "file" &&
            updated.activeStep.filePath === filePath &&
            (updated.activeStep.commitOid ?? null) === (resolvedCommitOid ?? null)
          ) {
            const firstHunk = walkthrough.hunks[0];
            if (firstHunk) {
              setSelectedAnchor(firstHunk.anchor);
              setScrollToAnchorSignal((s) => ({
                anchor: firstHunk.anchor,
                nonce: (s?.nonce ?? 0) + 1,
              }));
            }
          }
          return updated;
        });
      } catch (err) {
        if (tourRunIdRef.current !== runId) return;
        setTourState((prev) =>
          prev
            ? setFileWalkthroughLoading(
                prev,
                filePath,
                false,
                formatBriefingError(err),
                resolvedCommitOid,
              )
            : prev,
        );
      }
    },
    [diffTarget, provider, modelId, effort],
  );

  const handleStartWalkthrough = useCallback(
    async (params: {
      scope: BriefingScopeOptions;
      mode: BriefingGenerationMode;
      granularity: BriefingGranularity;
      scenario?: BriefingScenario;
      rangeLabel?: string | null;
      selectedGhItem: GhContextItem | null;
    }) => {
      if (!repo || !isTauriRuntime()) {
        setErrorMessage(
          "ガイド付きレビューを開始するには、Tauri デスクトップアプリでリポジトリを開いてください。",
        );
        return;
      }

      const runId = ++tourRunIdRef.current;
      const effectiveScenario = params.scenario ?? briefingScenario;
      const effectiveRangeLabel =
        params.rangeLabel !== undefined ? params.rangeLabel : briefingRangeLabel;
      setBriefingScope(params.scope);
      setBriefingMode(params.mode);
      setBriefingGranularity(params.granularity);
      setBriefingScenario(effectiveScenario);
      setBriefingRangeLabel(effectiveRangeLabel);
      setSelectedGhItem(params.selectedGhItem);
      setBriefingOpen(false);
      setScreen("diff");
      setTourState(null);
      setPrOverviewError(null);
      setPrOverviewLoading(true);
      setDiffOnlyFilePaths(new Set());

      let effectiveTarget = diffTarget;
      if (params.selectedGhItem?.kind === "pull_request") {
        try {
          const resolvedTarget = await commands.resolvePrDiffTarget(
            repo.path,
            params.selectedGhItem.number,
          );
          if (tourRunIdRef.current !== runId) return;
          effectiveTarget = resolvedTarget;
          setControlledDiffSelection(undefined);
          setDiffTarget(resolvedTarget);
        } catch {
          // Preserve active target if remote PR ref resolution fails.
        }
      }
      tourRootTargetRef.current = effectiveTarget;

      try {
        const overview = await invokeGeneratePrOverview({
          repo_path: repo.path,
          target: effectiveTarget,
          issue_number:
            params.selectedGhItem?.kind === "issue" ? params.selectedGhItem.number : null,
          pr_number:
            params.selectedGhItem?.kind === "pull_request" ? params.selectedGhItem.number : null,
          scope: params.scope,
          mode: params.mode,
          granularity: params.granularity,
          scenario: effectiveScenario,
          range_label: effectiveRangeLabel,
          provider,
          model_id: modelId,
          effort,
        });

        if (tourRunIdRef.current !== runId) return;
        const initialTour = createInitialTourState({
          overview,
          scope: params.scope,
          mode: params.mode,
          selectedGhItem: params.selectedGhItem,
          isOpen: true,
        });
        setPrOverviewLoading(false);
        syncDiffToTourStep(initialTour);

        if (initialTour.granularity === "by_file") {
          const firstFile = findFirstActiveFilePath(initialTour);
          if (firstFile && !params.scope.include_pr_overview) {
            setControlledDiffSelection({ kind: "file", filePath: firstFile });
          }

          if (params.mode === "eager_all" && params.scope.include_file_guide) {
            void (async () => {
              for (const path of initialTour.fileOrderPaths) {
                if (tourRunIdRef.current !== runId) return;
                const current = tourStateRef.current;
                const entry = current?.filesByPath[path];
                if (!entry || entry.skipped || entry.walkthrough) continue;
                await generateWalkthroughForFile(
                  path,
                  params.scope.include_hunk_walkthrough,
                  runId,
                  effectiveTarget,
                  null,
                );
              }
            })();
          }
        } else if (params.mode === "eager_all") {
          void (async () => {
            for (const commitOid of initialTour.commitOrderOids) {
              if (tourRunIdRef.current !== runId) return;
              const current = tourStateRef.current;
              const cEntry = current?.commitsByOid[commitOid];
              if (!cEntry || cEntry.skipped) continue;
              if (!cEntry.walkthrough) {
                await generateWalkthroughForCommit(commitOid, runId, effectiveTarget);
              }
              if (tourRunIdRef.current !== runId) return;
              if (params.scope.include_file_guide) {
                const updatedEntry = tourStateRef.current?.commitsByOid[commitOid];
                if (!updatedEntry) continue;
                const unitDiffTarget =
                  updatedEntry.step.unit_target ??
                  ({ kind: "commit", oid: commitOid } satisfies DiffTarget);
                for (const filePath of updatedEntry.fileOrderPaths) {
                  if (tourRunIdRef.current !== runId) return;
                  const fEntry = updatedEntry.filesByPath[filePath];
                  if (!fEntry || fEntry.skipped || fEntry.walkthrough) continue;
                  await generateWalkthroughForFile(
                    filePath,
                    params.scope.include_hunk_walkthrough,
                    runId,
                    unitDiffTarget,
                    commitOid,
                  );
                }
              }
            }
          })();
        }
      } catch (err) {
        if (tourRunIdRef.current !== runId) return;
        setPrOverviewLoading(false);
        setPrOverviewError(formatBriefingError(err));
      }
    },
    [
      repo,
      diffTarget,
      briefingScenario,
      briefingRangeLabel,
      provider,
      modelId,
      effort,
      syncDiffToTourStep,
      generateWalkthroughForCommit,
      generateWalkthroughForFile,
    ],
  );

  const handleSelectTourTrailStep = useCallback(
    (step: TourTrailStep) => {
      if (!tourState) return;
      let next = tourState;
      if (step.kind === "overview") {
        next = selectTourStep(tourState, { kind: "overview" });
      } else if (step.kind === "commit_overview" && step.commitOid) {
        next = selectTourStep(tourState, { kind: "commit_overview", commitOid: step.commitOid });
      } else if (step.filePath) {
        next = selectTourStep(tourState, {
          kind: "file",
          filePath: step.filePath,
          commitOid: step.commitOid ?? null,
        });
      }
      syncDiffToTourStep(next);
    },
    [tourState, syncDiffToTourStep],
  );

  const handleConfirmOverviewAndStart = useCallback(() => {
    if (!tourState) return;
    const reviewed = markCurrentTourStepReviewed(tourState);
    const next = navigateTourStep(reviewed, "next");
    syncDiffToTourStep(next);
  }, [tourState, syncDiffToTourStep]);

  const handleMarkCurrentReviewed = useCallback(() => {
    if (!tourState) return;
    setTourState(markCurrentTourStepReviewed(tourState));
  }, [tourState]);

  const handleSkipCurrentFile = useCallback(() => {
    if (!tourState) return;
    const next = skipCurrentTourFileAndAdvance(tourState);
    syncDiffToTourStep(next);
  }, [tourState, syncDiffToTourStep]);

  const handleSkipCurrentCommit = useCallback(() => {
    if (!tourState) return;
    const next = skipCurrentTourCommitAndAdvance(tourState);
    syncDiffToTourStep(next);
  }, [tourState, syncDiffToTourStep]);

  const handleNavigateTour = useCallback(
    (direction: "prev" | "next") => {
      if (!tourState) return;
      const next = navigateTourStep(tourState, direction);
      syncDiffToTourStep(next);
    },
    [tourState, syncDiffToTourStep],
  );

  const handleConfirmHunkAndNext = useCallback(() => {
    if (!tourState) return;
    const next = confirmCurrentHunkAndAdvance(tourState);
    syncDiffToTourStep(next);
  }, [tourState, syncDiffToTourStep]);

  const handleOpenPrCompletion = useCallback(
    (item?: GhContextItem | null) => {
      const targetItem = item ?? (selectedGhItem?.kind === "pull_request" ? selectedGhItem : null);
      if (item) {
        setSelectedGhItem(item);
      }
      setPrCompletionTargetPr(targetItem);
      setBriefingOpen(false);
      setPrCompletionOpen(true);
      if (targetItem?.kind === "pull_request" && repo && isTauriRuntime()) {
        void commands
          .listWorktrees(repo.path)
          .then((entries) => {
            if (repoPathRef.current === repo.path) {
              setWorktrees(entries);
            }
          })
          .catch(() => {});
      }
    },
    [selectedGhItem, repo],
  );

  const handleOpenPrDiffFromModal = useCallback(
    async (prNumber: number) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      const target = await commands.resolvePrDiffTarget(repo.path, prNumber);
      const matchedPr = ghItems.find((gh) => gh.kind === "pull_request" && gh.number === prNumber);
      if (matchedPr) {
        setSelectedGhItem(matchedPr);
      }
      applyDiffTarget(target);
      setPrCompletionOpen(false);
      setPrCompletionTargetPr(null);
      setScreen("diff");
    },
    [repo, ghItems, applyDiffTarget],
  );

  const handleOpenCommitDiffFromModal = useCallback(
    async (commitOid: string, prNumber: number) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      const target = await commands.resolveCommitDiffTarget(repo.path, commitOid, prNumber);
      applyDiffTarget(target);
      setPrCompletionOpen(false);
      setPrCompletionTargetPr(null);
      setScreen("diff");
    },
    [repo, applyDiffTarget],
  );

  const handleOpenBriefMeFromModal = useCallback((item: GhContextItem) => {
    setSelectedGhItem(item);
    setBriefingScenario(DEFAULT_BRIEFING_SCENARIO);
    setBriefingRangeLabel(null);
    setPrCompletionOpen(false);
    setPrCompletionTargetPr(null);
    setBriefingOpen(true);
  }, []);

  const handlePushAsBot = useCallback(async () => {
    if (!repo || !isTauriRuntime()) {
      throw new Error("Bot 名義の Push 操作は Tauri デスクトップ起動時に動作します。");
    }
    setBotSyncBusy(true);
    try {
      const result = await commands.pushBranchAsBot(repo.path);
      await handleRepoMutated(repo);
      setWorkingTreeStatus((prev) =>
        prev ? { ...prev, ahead: result.ahead, behind: result.behind } : prev,
      );
      refreshPrIssuesBackground(repo.path);
    } finally {
      setBotSyncBusy(false);
    }
  }, [repo, handleRepoMutated, refreshPrIssuesBackground]);

  const handleBotPrCreated = useCallback(
    async (result: CreateBotPullRequestResult) => {
      const activeRepo = repo;
      if (!activeRepo || !isTauriRuntime()) return;
      const optimisticPr: GhContextItem = {
        number: result.pr_number,
        kind: "pull_request",
        title: result.title,
        head_ref: result.head_branch,
        base_ref: result.base_branch,
        url: result.url,
        state: "OPEN",
        author_login: result.author_login,
        is_bot_author: true,
      };
      setGhItems((prev) => [
        optimisticPr,
        ...prev.filter(
          (item) => !(item.kind === "pull_request" && item.number === result.pr_number),
        ),
      ]);
      setSelectedGhItem(optimisticPr);
      await handleRepoMutated(activeRepo);
      try {
        const items = await commands.listPrIssues(activeRepo.path);
        if (repoPathRef.current === activeRepo.path) {
          setGhItems(items);
          const syncedPr =
            items.find(
              (item) => item.kind === "pull_request" && item.number === result.pr_number,
            ) ?? null;
          if (syncedPr) {
            setSelectedGhItem(syncedPr);
          }
        }
      } catch {
        refreshPrIssuesBackground(activeRepo.path);
      }
    },
    [repo, handleRepoMutated, refreshPrIssuesBackground],
  );

  const handleBotPrProceedToReview = useCallback(
    async (result: CreateBotPullRequestResult) => {
      setCreateBotPrModalOpen(false);
      const activeRepo = repo;
      if (!activeRepo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        const target = await commands.resolvePrDiffTarget(activeRepo.path, result.pr_number);
        applyDiffTarget(target);
        setScreen("diff");
        setBriefingOpen(true);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [repo, applyDiffTarget],
  );

  const activeReadingItem =
    prCompletionTargetPr ?? (selectedGhItem?.kind === "pull_request" ? selectedGhItem : null);
  const activeCompletionPr = activeReadingItem?.kind === "pull_request" ? activeReadingItem : null;

  const activeAvailableModelIds = useMemo(
    () => providers.find((entry) => entry.provider === provider)?.models.map((m) => m.id) ?? [],
    [providers, provider],
  );

  const linkedWorktreePath = useMemo(() => {
    const branch = activeCompletionPr?.head_ref;
    if (!branch || !worktrees) return null;
    return worktrees.find((wt) => !wt.is_main && wt.branch === branch)?.path ?? null;
  }, [activeCompletionPr?.head_ref, worktrees]);

  const activeReviewThreadsForQuote = useMemo<ActiveReviewThreadSummary[]>(() => {
    const result: ActiveReviewThreadSummary[] = [];
    for (const thread of Object.values(threadsByKey)) {
      const firstUser = thread.messages.find((m) => m.role === "user");
      if (!firstUser) continue;
      const firstAssistant = thread.messages.find((m) => m.role === "assistant");
      result.push({
        anchor: thread.anchor,
        question: firstUser.content,
        answer: firstAssistant?.content,
      });
    }
    return result;
  }, [threadsByKey]);

  const tourStepsByPath = useMemo(
    () => (tourState?.isOpen ? buildTourStepsByPath(tourState) : undefined),
    [tourState],
  );

  const activeTourFileEntry = useMemo(() => {
    if (!tourState?.isOpen || tourState.activeStep.kind !== "file") return null;
    const { filePath, commitOid } = tourState.activeStep;
    return commitOid
      ? (tourState.commitsByOid[commitOid]?.filesByPath[filePath] ?? null)
      : (tourState.filesByPath[filePath] ?? null);
  }, [tourState]);

  const activeTourHunk = useMemo<HunkWalkthroughGuide | null>(() => {
    if (!tourState?.isOpen || tourState.activeStep.kind !== "file") return null;
    const wt = activeTourFileEntry?.walkthrough;
    if (!wt || wt.hunks.length === 0) return null;
    const activeHunkIndex = tourState.activeStep.activeHunkIndex;
    return wt.hunks.find((h) => h.index === activeHunkIndex) ?? wt.hunks[0] ?? null;
  }, [tourState, activeTourFileEntry]);

  const hunkCardsByFileAndLine = useMemo(() => {
    if (!tourState?.isOpen || tourState.activeStep.kind !== "file") {
      return null;
    }
    const { filePath } = tourState.activeStep;
    const hunks = activeTourFileEntry?.walkthrough?.hunks ?? [];
    if (hunks.length === 0) return null;
    const fileDiff = streamFiles.find((f) => f.path === filePath);
    if (!fileDiff) return null;
    return {
      filePath,
      totalHunks: hunks.length,
      byLine: resolveHunkMountLineNumbers(fileDiff.rows, hunks),
    };
  }, [tourState, activeTourFileEntry, streamFiles]);

  const renderHunkAfterAnchorSlot = useCallback(
    (filePath: string, row: SplitDiffRow) => {
      if (!hunkCardsByFileAndLine || hunkCardsByFileAndLine.filePath !== filePath) {
        return null;
      }
      const rowLine = resolveRowLineNumber(row);
      if (rowLine === null) return null;
      const hunksAtLine = hunkCardsByFileAndLine.byLine.get(rowLine);
      if (!hunksAtLine || hunksAtLine.length === 0) return null;

      return (
        <div className="space-y-2">
          {hunksAtLine.map((hunk) => (
            <WalkthroughInlineCard
              key={`${filePath}:hunk:${hunk.index}`}
              hunk={hunk}
              totalHunks={hunkCardsByFileAndLine.totalHunks}
              provider={provider}
              modelId={modelId}
              effort={effort}
              isActive={activeTourHunk?.index === hunk.index}
              onConfirmAndNext={handleConfirmHunkAndNext}
              onAskWithVoice={(anchor) => {
                setSelectedAnchor(anchor);
                setActivateVoiceSignal((prev) => ({
                  anchor,
                  nonce: (prev?.nonce ?? 0) + 1,
                }));
              }}
              onRequestFix={(anchor, targetHunk) => {
                setSelectedAnchor(anchor);
                setSelectedSide("right");
                setThreadsByKey((prev) =>
                  toggleOrFocusInlineThread(prev, anchor, activeSourceLabel, {
                    forceOpen: true,
                    fixInstruction: `${targetHunk.title}: ${targetHunk.business_reason}`,
                    diffSide: "right",
                  }),
                );
              }}
            />
          ))}
        </div>
      );
    },
    [
      hunkCardsByFileAndLine,
      provider,
      modelId,
      effort,
      activeTourHunk?.index,
      handleConfirmHunkAndNext,
      activeSourceLabel,
    ],
  );

  const hasOpenInlineThreads = useMemo(
    () => Object.values(threadsByKey).some((thread) => !thread.closed),
    [threadsByKey],
  );

  const renderInlineSlot = useCallback(
    (filePath: string, row: SplitDiffRow) => {
      const rowLine = resolveRowLineNumber(row);
      if (rowLine === null) return null;

      const matchingThreads = Object.values(threadsByKey).filter(
        (t) => !t.closed && t.anchor.file_path === filePath && t.anchor.end_line === rowLine,
      );
      if (matchingThreads.length === 0) return null;

      return (
        <div className="space-y-2">
          {matchingThreads.map((thread) => {
            const threadSide = thread.diffSide ?? "right";
            const fileForThread = streamFiles.find((f) => f.path === thread.anchor.file_path);
            const selectedLinesText = extractSelectedLinesText(
              fileForThread,
              thread.anchor,
              threadSide,
            );
            return (
              <InlineReviewCard
                key={thread.key}
                anchor={thread.anchor}
                sourceLabel={thread.sourceLabel}
                provider={provider}
                modelId={modelId}
                availableModelIds={activeAvailableModelIds}
                effort={effort}
                messages={thread.messages}
                sessionId={thread.sessions[provider]}
                repoPath={repo?.path ?? null}
                target={diffTarget}
                fixInstruction={thread.fixInstruction}
                collapsed={thread.collapsed}
                initialDraft={thread.draftText}
                autoFocusInput={thread.autoFocusInput}
                diffSide={threadSide}
                selectedLinesText={selectedLinesText}
                activePrNumber={activeCompletionPr?.number ?? null}
                availablePrs={ghItems}
                onDraftChange={(draft) =>
                  setThreadsByKey((prev) => updateInlineThreadDraft(prev, thread.key, draft))
                }
                onCollapse={() =>
                  setThreadsByKey((prev) => ({
                    ...prev,
                    [thread.key]: prev[thread.key]
                      ? { ...prev[thread.key], collapsed: true, autoFocusInput: false }
                      : prev[thread.key],
                  }))
                }
                onExpand={() => setThreadsByKey((prev) => expandInlineThread(prev, thread.key))}
                onClose={() => setThreadsByKey((prev) => closeInlineThread(prev, thread.key))}
                onChangeProvider={handleChangeProvider}
                onAppendMessage={(msg, nextSessionId) =>
                  setThreadsByKey((prev) => {
                    const cur = prev[thread.key];
                    if (!cur) return prev;
                    return {
                      ...prev,
                      [thread.key]: {
                        ...cur,
                        sessions: nextSessionId
                          ? { ...cur.sessions, [provider]: nextSessionId }
                          : cur.sessions,
                        messages: [...cur.messages, msg],
                      },
                    };
                  })
                }
                onFixApplied={() => {
                  setControlledDiffSelection(undefined);
                  setDiffTarget({ kind: "working_tree" });
                  setDiffRefreshKey((k) => k + 1);
                }}
              />
            );
          })}
        </div>
      );
    },
    [
      threadsByKey,
      streamFiles,
      provider,
      modelId,
      activeAvailableModelIds,
      effort,
      repo?.path,
      diffTarget,
      activeCompletionPr?.number,
      ghItems,
      handleChangeProvider,
    ],
  );

  const tourBarNode = useMemo(() => {
    if (!tourState?.isOpen) return undefined;
    return (
      <GuidedTourBar
        steps={buildTourTrailSteps(tourState)}
        activeStep={tourState.activeStep}
        onSelectStep={handleSelectTourTrailStep}
        onMarkReviewed={handleMarkCurrentReviewed}
        onSkipCurrentFile={handleSkipCurrentFile}
        onSkipCurrentCommit={handleSkipCurrentCommit}
        onPrev={() => handleNavigateTour("prev")}
        onNext={() => handleNavigateTour("next")}
        onOpenPrCompletion={
          ghItems.some((item) => item.kind === "pull_request")
            ? () => handleOpenPrCompletion()
            : undefined
        }
        onClose={() => {
          tourRunIdRef.current += 1;
          setTourState(null);
          setPrOverviewLoading(false);
          setPrOverviewError(null);
        }}
      />
    );
  }, [
    tourState,
    handleSelectTourTrailStep,
    handleMarkCurrentReviewed,
    handleSkipCurrentFile,
    handleSkipCurrentCommit,
    handleNavigateTour,
    ghItems,
    handleOpenPrCompletion,
  ]);

  const topBannerNode = useMemo(() => {
    if (prOverviewLoading || (prOverviewError && !tourState)) {
      return (
        <PrOverviewGuidePanel
          overview={null}
          loading={prOverviewLoading}
          error={prOverviewError}
          onRetry={() =>
            void handleStartWalkthrough({
              scope: briefingScope,
              mode: briefingMode,
              granularity: briefingGranularity,
              scenario: briefingScenario,
              rangeLabel: briefingRangeLabel,
              selectedGhItem,
            })
          }
          onToggleSkipFile={() => {}}
          onConfirmOverviewAndStart={() => {}}
        />
      );
    }

    if (!tourState?.isOpen) return undefined;

    if (tourState.activeStep.kind === "overview") {
      const skippedByPath: Record<string, boolean> = {};
      for (const path of tourState.fileOrderPaths) {
        const entry = tourState.filesByPath[path];
        if (entry) skippedByPath[path] = entry.skipped;
      }
      const skippedByCommitOid: Record<string, boolean> = {};
      for (const oid of tourState.commitOrderOids) {
        const entry = tourState.commitsByOid[oid];
        if (entry) skippedByCommitOid[oid] = entry.skipped;
      }
      return (
        <PrOverviewGuidePanel
          overview={tourState.overview}
          skippedByPath={skippedByPath}
          skippedByCommitOid={skippedByCommitOid}
          onToggleSkipFile={(filePath) =>
            setTourState((prev) => (prev ? toggleTourFileSkip(prev, filePath) : prev))
          }
          onSelectFile={(filePath) => {
            const next = selectTourStep(tourState, { kind: "file", filePath });
            syncDiffToTourStep(next);
          }}
          onToggleSkipCommit={(commitOid) =>
            setTourState((prev) => (prev ? toggleTourCommitSkip(prev, commitOid) : prev))
          }
          onSelectCommit={(commitOid) => {
            const next = selectTourStep(tourState, { kind: "commit_overview", commitOid });
            syncDiffToTourStep(next);
          }}
          onConfirmOverviewAndStart={handleConfirmOverviewAndStart}
        />
      );
    }

    if (tourState.activeStep.kind === "commit_overview") {
      const { commitOid } = tourState.activeStep;
      const commitEntry = tourState.commitsByOid[commitOid];
      if (!commitEntry) return undefined;
      const commitSkippedByPath: Record<string, boolean> = {};
      for (const path of commitEntry.fileOrderPaths) {
        const fileEntry = commitEntry.filesByPath[path];
        if (fileEntry) commitSkippedByPath[path] = fileEntry.skipped;
      }
      return (
        <CommitOverviewGuidePanel
          commitStep={commitEntry.step}
          walkthrough={commitEntry.walkthrough}
          reviewedCommitsCount={buildReviewedCommitsContext(tourState, commitOid).length}
          skippedByPath={commitSkippedByPath}
          loading={commitEntry.loading}
          error={commitEntry.error}
          onGenerate={() => void generateWalkthroughForCommit(commitOid)}
          onRetry={() => void generateWalkthroughForCommit(commitOid)}
          onSkipCommit={handleSkipCurrentCommit}
          onToggleSkipFile={(filePath) =>
            setTourState((prev) => (prev ? toggleTourFileSkip(prev, filePath, commitOid) : prev))
          }
          onSelectFile={(filePath) => {
            const next = selectTourStep(tourState, { kind: "file", filePath, commitOid });
            syncDiffToTourStep(next);
          }}
          onConfirmCommitAndStart={handleConfirmOverviewAndStart}
        />
      );
    }

    if (!tourState.scope.include_file_guide) {
      return undefined;
    }

    const { filePath, commitOid } = tourState.activeStep;
    const entry = commitOid
      ? tourState.commitsByOid[commitOid]?.filesByPath[filePath]
      : tourState.filesByPath[filePath];
    if (!entry) return undefined;

    if (entry.walkthrough) {
      return (
        <FileWalkthroughHeader
          walkthrough={entry.walkthrough}
          loadingHunks={entry.loading}
          onRequestHunkGeneration={
            tourState.scope.include_hunk_walkthrough
              ? () =>
                  void generateWalkthroughForFile(filePath, true, undefined, undefined, commitOid)
              : undefined
          }
        />
      );
    }

    const skipKey = commitOid ? `${commitOid}::${filePath}` : filePath;
    if (diffOnlyFilePaths.has(skipKey) || diffOnlyFilePaths.has(filePath)) {
      return undefined;
    }

    return (
      <OnDemandFilePromptCard
        filePath={filePath}
        reason={entry.step.reason}
        reviewedCount={buildReviewedContexts(tourState, filePath, commitOid).length}
        loading={entry.loading}
        error={entry.error}
        onGenerateFull={() =>
          void generateWalkthroughForFile(
            filePath,
            tourState.scope.include_hunk_walkthrough,
            undefined,
            undefined,
            commitOid,
          )
        }
        onGenerateFileOnly={() =>
          void generateWalkthroughForFile(filePath, false, undefined, undefined, commitOid)
        }
        onSkipFile={() =>
          setDiffOnlyFilePaths((prev) => {
            const next = new Set(prev);
            next.add(skipKey);
            return next;
          })
        }
      />
    );
  }, [
    prOverviewLoading,
    prOverviewError,
    tourState,
    briefingScope,
    briefingMode,
    briefingGranularity,
    briefingScenario,
    briefingRangeLabel,
    selectedGhItem,
    diffOnlyFilePaths,
    handleStartWalkthrough,
    syncDiffToTourStep,
    handleConfirmOverviewAndStart,
    handleSkipCurrentCommit,
    generateWalkthroughForCommit,
    generateWalkthroughForFile,
  ]);

  const tourIsActive = Boolean(tourState?.isOpen || prOverviewLoading);

  return (
    <div
      className={`relative flex h-screen flex-col overflow-hidden bg-[var(--gb-bg)] text-[var(--gb-fg)] ${
        windowChrome.showOuterFrameBorder ? "border border-[var(--gb-border)]/80" : ""
      }`}
    >
      {windowChrome.showCustomResizeHandles && <WindowResizeHandles onStartResize={startResize} />}

      {/* Shared Top Toolbar & Integrated Custom Titlebar */}
      <header
        data-tauri-drag-region="deep"
        className={`relative flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-1 border-b border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 select-none 2xl:h-11 2xl:flex-nowrap 2xl:gap-2 2xl:px-3 2xl:py-0 ${
          windowChrome.useMacOverlayPadding ? "pl-[76px] 2xl:pl-[76px]" : ""
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 xl:gap-2">
          <button
            type="button"
            onClick={() => setScreen("graph")}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-1 py-0.5 font-semibold text-sm hover:bg-[var(--gb-elevated)]"
            title="Graph ビューへ移動"
          >
            <GitBriefLogo className="h-5 w-5" />
            <span className="hidden sm:inline">GitBrief</span>
          </button>

          <div ref={repoPickerRef} className="relative flex min-w-0 items-center">
            <button
              type="button"
              data-testid="topbar-repo-switcher"
              aria-expanded={repoPickerOpen}
              aria-haspopup="dialog"
              aria-label={repo ? `リポジトリ切替: ${repo.name}` : "リポジトリを開く"}
              onClick={() => setRepoPickerOpen((prev) => !prev)}
              className="flex min-w-0 max-w-44 items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] sm:max-w-60"
              title={
                repo
                  ? `${repo.path}（クリックでリポジトリ切替 / Welcome Hub）`
                  : "リポジトリを開く / 切替 / Clone"
              }
            >
              <FolderOpen
                className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate font-mono text-[11.5px] font-medium">
                {repo ? repo.name : "リポジトリを開く"}
              </span>
              <ChevronDown
                className={`h-3 w-3 shrink-0 text-[var(--gb-muted)] transition-transform ${
                  repoPickerOpen ? "rotate-180" : ""
                }`}
                aria-hidden="true"
              />
            </button>

            {repoPickerOpen && (
              <div
                role="dialog"
                aria-label="リポジトリ切替"
                data-testid="topbar-repo-picker-popover"
                data-tauri-drag-region="false"
                className="absolute top-full left-0 z-50 mt-1.5 flex w-88 max-w-[calc(100vw-1.5rem)] flex-col gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-surface)] p-2.5 shadow-xl"
              >
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleOpenRepo(repoPathInput);
                  }}
                >
                  <input
                    type="text"
                    value={repoPathInput}
                    onChange={(e) => setRepoPathInput(e.target.value)}
                    placeholder="/path/to/git/repo"
                    aria-label="リポジトリのパス"
                    className="min-w-0 flex-1 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
                  />
                  <button
                    type="submit"
                    className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
                  >
                    開く
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTopbarPickRepoFolder()}
                    className="shrink-0 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                  >
                    選択…
                  </button>
                </form>

                {recentRepos.length > 0 && (
                  <div className="max-h-44 space-y-1 overflow-y-auto border-t border-[var(--gb-border)] pt-2">
                    <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--gb-muted)]">
                      最近開いたリポジトリ
                    </div>
                    {recentRepos.slice(0, 6).map((entry) => {
                      const isCurrent = repo?.path === entry.path;
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => void handleOpenRepo(entry.path)}
                          className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs transition-colors ${
                            isCurrent
                              ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-teal)]/40"
                              : "hover:bg-[var(--gb-elevated)]"
                          }`}
                        >
                          <span className="truncate font-medium text-[var(--gb-fg)]">
                            {entry.name}
                          </span>
                          <span className="truncate font-mono text-[10px] text-[var(--gb-muted)]">
                            {entry.headBranch ?? "HEAD"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {repo && (
                  <button
                    type="button"
                    onClick={handleReturnToWelcome}
                    className="flex items-center justify-center gap-1.5 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
                  >
                    <Home className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                    <span>Welcome / クローン画面へ戻る</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {screen === "diff" && (
            <button
              type="button"
              onClick={() => setScreen("graph")}
              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              aria-label="Graph 画面へ戻る"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
          )}

          <div className="flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setScreen("graph")}
              className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                screen === "graph"
                  ? "bg-[var(--gb-primary)] text-white"
                  : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              }`}
            >
              Graph
            </button>
            <button
              type="button"
              onClick={() => setScreen("diff")}
              className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                screen === "diff"
                  ? "bg-[var(--gb-primary)] text-white"
                  : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              }`}
            >
              Diff
            </button>
          </div>
        </div>

        {/* Contextual Center Controls */}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs xl:gap-2">
          {screen === "graph" ? (
            <fieldset
              aria-label="グラフレイアウト切替"
              data-testid="topbar-orientation-toggle"
              className="m-0 flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5"
            >
              <button
                type="button"
                aria-pressed={orientation === "vertical"}
                onClick={() => setOrientation("vertical")}
                className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                  orientation === "vertical"
                    ? "bg-[var(--gb-primary)] text-white"
                    : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
              >
                Vertical
              </button>
              <button
                type="button"
                aria-pressed={orientation === "horizontal"}
                onClick={() => setOrientation("horizontal")}
                className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                  orientation === "horizontal"
                    ? "bg-[var(--gb-primary)] text-white"
                    : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
              >
                Horizontal
              </button>
            </fieldset>
          ) : (
            <>
              <div className="flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5">
                <button
                  type="button"
                  onClick={() => setDiffLayout("split")}
                  className={`whitespace-nowrap rounded px-2 py-0.5 font-medium xl:px-2.5 ${
                    diffLayout === "split"
                      ? "bg-[var(--gb-primary)] text-white"
                      : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  }`}
                >
                  Split
                </button>
                <button
                  type="button"
                  onClick={() => setDiffLayout("unified")}
                  className={`whitespace-nowrap rounded px-2 py-0.5 font-medium xl:px-2.5 ${
                    diffLayout === "unified"
                      ? "bg-[var(--gb-primary)] text-white"
                      : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  }`}
                >
                  Unified
                </button>
              </div>
              <span className="hidden shrink-0 whitespace-nowrap rounded-full border border-[var(--gb-success)]/40 bg-[var(--gb-success)]/15 px-2 py-0.5 text-[11px] font-medium text-[var(--gb-success)] sm:inline-block 2xl:px-2.5 2xl:text-xs">
                <span className="hidden 2xl:inline">FULL MODULE · </span>0 LINES HIDDEN
              </span>
              <div className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] xl:gap-1 xl:px-2">
                <span>
                  {blockStatus.current} / {blockStatus.total}
                </span>
                <button
                  type="button"
                  onClick={() => triggerJump("prev")}
                  disabled={blockStatus.total === 0}
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                  aria-label="前の変更ブロック"
                  title="前の変更ブロック"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => triggerJump("next")}
                  disabled={blockStatus.total === 0}
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                  aria-label="次の変更ブロック"
                  title="次の変更ブロック"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Right: AI Subscription Selector, PR Completion, Brief Me & Window Controls */}
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 xl:gap-2">
          <div data-tauri-drag-region="false" className="flex items-center">
            <AiProviderPill
              provider={provider}
              modelId={modelId}
              effort={effort}
              providers={providers}
              loadingProviders={loadingProviders}
              onRefreshProviders={refreshProviders}
              onChangeProvider={handleChangeProvider}
              onChangeModelId={setModelId}
              onChangeEffort={setEffort}
            />
          </div>
          <button
            type="button"
            onClick={() => openSettings("general")}
            data-testid="topbar-agent-bot-btn"
            className="inline-flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1.5 text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
            aria-label="設定を開く"
            title="設定を開く"
          >
            <Settings className="h-4 w-4" aria-hidden="true" />
          </button>
          {repo && primaryPrItem && (
            <button
              type="button"
              onClick={() => handleOpenPrCompletion(primaryPrItem)}
              data-testid="topbar-pr-completion-btn"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-1 text-xs font-medium text-teal-200 hover:bg-[var(--gb-teal)]/25"
              title={`PR #${primaryPrItem.number} のレビュー提出・マージ・クローズ`}
            >
              <GitPullRequest className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
              <span>PR #{primaryPrItem.number}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setBriefingOpen((prev) => !prev)}
            data-testid="topbar-brief-me-btn"
            className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium transition-opacity hover:opacity-90 xl:gap-1.5 xl:px-2.5 ${
              tourIsActive
                ? "border border-[var(--gb-teal)]/60 bg-[var(--gb-teal)]/20 text-teal-100"
                : "bg-[var(--gb-primary)] text-white"
            }`}
            title="Issue/PR と差分から段階的な案内と確認順序を生成（Esc で閉じる）"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {tourIsActive ? "Brief Me (案内中)" : "Brief Me"}
              {!tourIsActive && primaryGhNumber !== undefined && (
                <span className="hidden 2xl:inline"> (#{primaryGhNumber})</span>
              )}
            </span>
          </button>
          {windowChrome.showCustomWindowControls && (
            <WindowControlButtons
              isMaximized={windowMaximized}
              onMinimize={minimizeWindow}
              onToggleMaximize={toggleMaximizeWindow}
              onClose={closeWindow}
            />
          )}
        </div>
      </header>

      {briefingOpen && (
        <BriefMePopover
          isOpen={briefingOpen}
          onClose={() => setBriefingOpen(false)}
          repoPath={repo?.path ?? null}
          target={diffTarget}
          provider={provider}
          modelId={modelId}
          effort={effort}
          ghItems={ghItems}
          selectedGhItem={selectedGhItem}
          onSelectGhItem={setSelectedGhItem}
          scope={briefingScope}
          onChangeScope={setBriefingScope}
          mode={briefingMode}
          onChangeMode={setBriefingMode}
          granularity={briefingGranularity}
          onChangeGranularity={setBriefingGranularity}
          scenario={briefingScenario}
          onChangeScenario={setBriefingScenario}
          rangeLabel={briefingRangeLabel}
          loading={prOverviewLoading}
          error={prOverviewError}
          onStartWalkthrough={handleStartWalkthrough}
          onOpenPrCompletion={handleOpenPrCompletion}
        />
      )}

      {errorMessage && (
        <div className="flex items-center justify-between border-b border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-3 py-1.5 text-xs text-[var(--gb-error)]">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--gb-error)]/20"
          >
            閉じる
          </button>
        </div>
      )}

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {screen === "graph" ? (
          <GraphScreen
            key={repo?.path}
            returnState={graphReturn}
            remoteRevision={remoteRevision}
            repo={repo}
            orientation={orientation}
            sidebarOpen={graphSidebarOpen}
            onToggleSidebar={() => setGraphSidebarOpen((prev) => !prev)}
            onChangeOrientation={setOrientation}
            onOpenRepo={openRepoCore}
            onCloneRepo={cloneRepoCore}
            onPickRepoFolder={pickDirectoryPath}
            onSwitchWorktree={(worktreePath) => handleOpenRepo(worktreePath)}
            onSelectPrIssue={handleSelectPrIssue}
            onRepoMutated={handleRepoMutated}
            workingTreeStatus={workingTreeStatus}
            prIssuesOverride={prIssueSidebarItems}
            ghItemsOverride={ghItems}
            prIssuesLoading={prIssuesLoading}
            prIssuesError={prIssuesError}
            ghAvailable={hasGithubRemote(workingTreeStatus?.remote_url)}
            onRefreshPrIssues={() => {
              if (repo) refreshPrIssuesBackground(repo.path);
            }}
            onSelectionContextChange={handleGraphSelectionContextChange}
            onOpenLinkedPr={handleOpenPrCompletion}
            worktreesOverride={worktrees}
            worktreeCleanupRequest={worktreeCleanupRequest}
            onWorktreesMutated={() => {
              if (repo) void refreshLocalRepoState(repo);
            }}
            onBriefMe={handleOpenBriefMe}
            agentBotConfigured={agentBotConfigured}
            botActorLogin={botActorLogin}
            botSyncBusy={botSyncBusy}
            onOpenCreateBotPr={() => setCreateBotPrModalOpen(true)}
            onOpenAgentBotSetup={() => openSettings("setup")}
            onOpenDiff={(target) => {
              if (target) {
                applyDiffTarget(target);
              }
              setScreen("diff");
            }}
            onOpenFileDiff={(target, filePath) => {
              applyDiffTarget(target);
              const anchor: CodeAnchor = { file_path: filePath, start_line: 1, end_line: 1 };
              setSelectedAnchor(anchor);
              setScrollToAnchorSignal((prev) => ({ anchor, nonce: (prev?.nonce ?? 0) + 1 }));
              setScreen("diff");
            }}
          />
        ) : (
          <DiffScreen
            onReload={handleRepoMutated}
            repo={repo}
            target={diffTarget}
            layoutMode={diffLayout}
            sidebarOpen={diffSidebarOpen}
            onToggleSidebar={() => setDiffSidebarOpen((prev) => !prev)}
            onBackToGraph={() => setScreen("graph")}
            jumpSignal={jumpSignal}
            onChangeBlockStatus={setBlockStatus}
            selectedAnchor={selectedAnchor}
            selectedSide={selectedSide}
            onSelectAnchor={handleSelectAnchor}
            scrollToAnchorSignal={scrollToAnchorSignal}
            onStreamFilesChange={setStreamFiles}
            onActiveFileChange={setActiveFilePath}
            renderInlineSlot={hasOpenInlineThreads ? renderInlineSlot : undefined}
            refreshKey={diffRefreshKey}
            provider={provider}
            modelId={modelId}
            availableModelIds={activeAvailableModelIds}
            onStartInlineThread={handleStartInlineThread}
            workingTreeStatus={workingTreeStatus}
            onStageFile={handleStageFile}
            onUnstageFile={handleUnstageFile}
            onStageAll={handleStageAll}
            onUnstageAll={handleUnstageAll}
            onDiscardFile={handleDiscardFile}
            onCommit={handleCreateCommit}
            onStashSave={handleStashSave}
            agentBotConfigured={agentBotConfigured}
            botActorLogin={botActorLogin}
            botActionBusy={botSyncBusy}
            onPushAsBot={handlePushAsBot}
            onOpenCreateBotPr={() => setCreateBotPrModalOpen(true)}
            onOpenAgentBotSetup={() => openSettings("setup")}
            tourStepsByPath={tourStepsByPath}
            controlledSelection={controlledDiffSelection}
            onSelectionChange={(nextSelection) => {
              setControlledDiffSelection(nextSelection);
              if (nextSelection.kind === "file" && tourState?.isOpen) {
                const activeCommitOid =
                  tourState.activeStep.kind === "overview"
                    ? null
                    : (tourState.activeStep.commitOid ?? null);
                const updated = selectTourStep(tourState, {
                  kind: "file",
                  filePath: nextSelection.filePath,
                  commitOid: activeCommitOid,
                });
                setTourState(updated);
              }
            }}
            tourBarSlot={tourBarNode}
            topBannerSlot={topBannerNode}
            highlightedAnchor={activeTourHunk?.anchor ?? null}
            renderHunkAfterAnchorSlot={
              hunkCardsByFileAndLine ? renderHunkAfterAnchorSlot : undefined
            }
          />
        )}
      </main>

      {screen === "diff" && (
        <VoiceDock
          provider={provider}
          modelId={modelId}
          effort={effort}
          selectedAnchor={selectedAnchor}
          activeFilePath={activeFilePath}
          activeSymbols={activeSymbols}
          onSubmitQuestion={handleVoiceOrTextQuestion}
          activateVoiceSignal={activateVoiceSignal}
        />
      )}

      {prCompletionOpen && (
        <PrCompletionModal
          key={`${repo?.path ?? ""}:${activeReadingItem?.kind ?? "none"}:${activeReadingItem?.number ?? 0}`}
          effort={effort}
          isOpen={prCompletionOpen}
          onClose={() => {
            setPrCompletionOpen(false);
            setPrCompletionTargetPr(null);
          }}
          repoPath={repo?.path ?? null}
          prItem={activeReadingItem}
          agentBotStatus={agentBotStatus}
          onOpenAgentBotSetup={() => {
            setPrCompletionOpen(false);
            setPrCompletionTargetPr(null);
            openSettings("setup");
          }}
          provider={provider}
          modelId={modelId}
          availableModelIds={activeAvailableModelIds}
          activeThreads={activeReviewThreadsForQuote}
          linkedWorktreePath={linkedWorktreePath}
          onOpenPrDiff={handleOpenPrDiffFromModal}
          onOpenCommitDiff={handleOpenCommitDiffFromModal}
          onOpenBriefMe={handleOpenBriefMeFromModal}
          onSwitchItem={(nextItem) => {
            setSelectedGhItem(nextItem);
            setPrCompletionTargetPr(nextItem);
          }}
          onRequestWorktreeCleanup={(headRef) => {
            setPrCompletionOpen(false);
            setPrCompletionTargetPr(null);
            setScreen("graph");
            setWorktreeCleanupRequest((prev) => ({
              headRef,
              nonce: (prev?.nonce ?? 0) + 1,
            }));
          }}
          onPrMutated={async () => {
            if (repo) {
              await handleRepoMutated(repo);
              refreshPrIssuesBackground(repo.path);
            }
          }}
        />
      )}

      {agentBotModalOpen && (
        <AgentBotSetupModal
          initialSection={settingsEntry}
          fetchMinutes={fetchMinutes}
          onFetchMinutesChange={(n) => {
            saveFetchMinutes(n);
            setFetchMinutes(n);
          }}
          key={botRepoPath ?? "welcome"}
          isOpen={agentBotModalOpen}
          onClose={() => setAgentBotModalOpen(false)}
          repoPath={repo?.path ?? null}
          status={agentBotStatus}
          onStatusChange={refreshAgentBotStatus}
        />
      )}

      {createBotPrModalOpen && (
        <CreateBotPrModal
          isOpen={createBotPrModalOpen}
          onClose={() => setCreateBotPrModalOpen(false)}
          repoPath={repo?.path ?? null}
          agentBotStatus={agentBotStatus}
          currentHeadBranch={workingTreeStatus?.head_branch ?? repo?.head_branch ?? null}
          headBranchCandidates={headBranchCandidates}
          baseBranchCandidates={baseBranchCandidates}
          defaultBaseBranch={
            baseBranchCandidates.includes("main") ? "main" : (baseBranchCandidates[0] ?? "main")
          }
          provider={provider}
          modelId={modelId}
          availableModelIds={activeAvailableModelIds}
          onPrCreated={handleBotPrCreated}
          onProceedToReview={(result) => void handleBotPrProceedToReview(result)}
          onOpenAgentBotSetup={() => {
            setCreateBotPrModalOpen(false);
            openSettings("setup");
          }}
        />
      )}
    </div>
  );
}
