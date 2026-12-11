import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  UnfoldVertical,
  WrapText,
} from "lucide-react";
import {
  lazy,
  type MouseEvent,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { scheduleIdleMemoryRelease, useAlternateFiberFlush } from "../../app/idleMemory";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type FullFileDiff,
  type ModuleDiffStream,
  type RepoSummary,
  type SplitDiffRow,
  type WorkingTreeStatus,
} from "../../generated/bindings";
import { DiffMinimap, type DiffMinimapHandle } from "./DiffMinimap";
import {
  canPreviewMarkdown,
  changedModulesToCatalog,
  clearStaleDiffSelection,
  computeCenteredMinimapScrollOffset,
  computeDraggedAnchor,
  computeMinimapLayout,
  computePreciseViewportBand,
  computeUpdatedAnchor,
  createEmptyDiffStream,
  type DiffLayoutMode,
  type DiffSelectionMode,
  type DiffSelectionSide,
  estimateFlattenedItemHeight,
  FILE_HEADER_HEIGHT,
  findActiveChangeBlock,
  findActiveFileAtVirtualIndex,
  flattenDiffStream,
  formatAnchorLineRangeLabel,
  formatDiffTargetLabel,
  getFileStatusMeta,
  getLineSelectionState,
  inferAnchorSideForFile,
  isLineInAnchor,
  isMultiLineAnchor,
  isSameAnchor,
  mergeLoadedFilesIntoCatalog,
  minimapRatioToVirtualIndex,
  resolveMinimapMaxRow,
  resolveNextChangeBlockIndex,
  resolvePreferredInitialSelection,
  resolveRowLineNumber,
  resolveRowLineNumberForSide,
  workingTreeFilesToCatalog,
} from "./diffModel";
import { type ModuleSelection, ModuleSidebar, type ModuleTourStepMeta } from "./ModuleSidebar";
import { SplitDiffRowView, UnifiedDiffRowView } from "./TokenizedLine";
import { WorkingTreePanel } from "./WorkingTreePanel";

export type { DiffLayoutMode, DiffSelectionSide };

export interface DiffScreenProps {
  repo: RepoSummary | null;
  layoutMode: DiffLayoutMode;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onBackToGraph: () => void;
  target?: DiffTarget;
  jumpSignal?: { direction: "prev" | "next"; nonce: number };
  onChangeBlockStatus?: (status: { current: number; total: number }) => void;
  selectedAnchor?: CodeAnchor | null;
  selectedSide?: DiffSelectionSide;
  onSelectAnchor?: (anchor: CodeAnchor | null, side?: DiffSelectionSide) => void;
  scrollToAnchorSignal?: { anchor: CodeAnchor; nonce: number };
  onStreamFilesChange?: (files: FullFileDiff[]) => void;
  onActiveFileChange?: (filePath: string | null) => void;
  renderInlineSlot?: (filePath: string, row: SplitDiffRow) => ReactNode;
  refreshKey?: number;
  onReload?: () => Promise<void>;
  initialWrapLines?: boolean;
  initialWorkingTreeOpen?: boolean;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  onStartInlineThread?: (anchor: CodeAnchor, side?: DiffSelectionSide) => void;
  workingTreeStatus?: WorkingTreeStatus | null;
  onStageFile?: (path: string) => void | Promise<void>;
  onUnstageFile?: (path: string) => void | Promise<void>;
  onStageAll?: () => void | Promise<void>;
  onUnstageAll?: () => void | Promise<void>;
  onDiscardFile?: (path: string) => void | Promise<void>;
  onCommit?: (message: string, amend: boolean) => void | Promise<void>;
  onStashSave?: (message: string | null, includeUntracked: boolean) => void | Promise<void>;
  agentBotConfigured?: boolean;
  botActorLogin?: string | null;
  botActionBusy?: boolean;
  onPushAsBot?: () => void | Promise<void>;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
  tourStepsByPath?: Record<string, ModuleTourStepMeta>;
  controlledSelection?: ModuleSelection;
  onSelectionChange?: (next: ModuleSelection) => void;
  tourBarSlot?: ReactNode;
  topBannerSlot?: ReactNode;
  highlightedAnchor?: CodeAnchor | null;
  renderHunkAfterAnchorSlot?: (filePath: string, row: SplitDiffRow) => ReactNode;
}

const MarkdownDiffPreview = lazy(() => import("./MarkdownDiffPreview"));

const DEFAULT_TARGET: DiffTarget = { kind: "working_tree" };

function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function formatAppError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    return `${appErr.code}: ${appErr.message}`;
  }
  return String(err);
}

/**
 * Loads a lightweight file catalog for the given DiffTarget before fetching single-file diffs.
 */
export async function loadTargetDiffCatalog(
  repoPath: string,
  target: DiffTarget,
  workingTreeStatus?: WorkingTreeStatus | null,
  forceReloadWorkingTree = false,
): Promise<FullFileDiff[]> {
  if (target.kind === "working_tree") {
    if (!forceReloadWorkingTree && workingTreeStatus && workingTreeStatus.repo_path === repoPath) {
      return workingTreeFilesToCatalog(workingTreeStatus.files);
    }
    const status = await commands.getWorkingTreeStatus(repoPath);
    return workingTreeFilesToCatalog(status.files);
  }
  if (target.kind === "commit") {
    const detail = await commands.getCommitDetail(repoPath, target.oid);
    return changedModulesToCatalog(detail.modules);
  }
  const range = await commands.getRangeDetail(repoPath, target.base_oid, target.head_oid);
  return changedModulesToCatalog(range.modules);
}

/**
 * Full-screen zero-hidden-line Module Diff screen with collapsible MODULES sidebar,
 * virtualized Split/Unified rendering, interactive minimap, and change-block navigation.
 */
/**
 * Returns whether Diff virtual rows require DOM ResizeObserver measurement.
 * When false, rows use fixed `estimateSize` heights and skip per-row observers.
 */
export function hasDynamicDiffRowMeasurement(params: {
  wrapLines: boolean;
  hasInlineSlot: boolean;
  hasHunkAfterAnchorSlot: boolean;
}): boolean {
  return params.wrapLines || params.hasInlineSlot || params.hasHunkAfterAnchorSlot;
}

export function DiffScreen({
  repo,
  layoutMode,
  sidebarOpen,
  onToggleSidebar,
  onBackToGraph,
  target,
  jumpSignal,
  onChangeBlockStatus,
  selectedAnchor,
  selectedSide,
  onSelectAnchor,
  scrollToAnchorSignal,
  onStreamFilesChange,
  onActiveFileChange,
  renderInlineSlot,
  refreshKey = 0,
  onReload,
  initialWrapLines = false,
  initialWorkingTreeOpen = false,
  provider = "agy",
  modelId = "",
  availableModelIds = [],
  onStartInlineThread,
  workingTreeStatus,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  onDiscardFile,
  onCommit,
  onStashSave,
  agentBotConfigured,
  botActorLogin,
  botActionBusy,
  onPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
  tourStepsByPath,
  controlledSelection,
  onSelectionChange,
  tourBarSlot,
  topBannerSlot,
  highlightedAnchor,
  renderHunkAfterAnchorSlot,
}: DiffScreenProps) {
  const effectiveTarget = target ?? DEFAULT_TARGET;
  const targetKey = JSON.stringify(effectiveTarget);
  const repoTargetKey = repo ? `${repo.path}::${targetKey}` : "";

  const [internalSelection, setInternalSelection] = useState<ModuleSelection>({ kind: "all" });
  const effectiveSelection = controlledSelection ?? internalSelection;
  const selectedFilePath = effectiveSelection.kind === "file" ? effectiveSelection.filePath : null;
  const previewKey = selectedFilePath ? JSON.stringify([repoTargetKey, selectedFilePath]) : null;
  const [openPreviewKey, setOpenPreviewKey] = useState<string | null>(null);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [hunkOnly, setHunkOnly] = useState(false);
  const [wrapLines, setWrapLines] = useState(initialWrapLines);
  const [workingTreeOpen, setWorkingTreeOpen] = useState(initialWorkingTreeOpen);
  const [expandedHunkIds, setExpandedHunkIds] = useState<ReadonlySet<string>>(() => new Set());
  const [internalAnchor, setInternalAnchor] = useState<CodeAnchor | null>(null);
  const [internalAnchorSide, setInternalAnchorSide] = useState<{
    anchorKey: string;
    side: DiffSelectionSide;
  } | null>(null);
  const [isDraggingSelection, setIsDraggingSelection] = useState(false);

  const [stream, setStream] = useState<ModuleDiffStream | null>(null);
  const [catalogFiles, setCatalogFiles] = useState<FullFileDiff[]>([]);
  const [readyCatalogKey, setReadyCatalogKey] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localReloadCounter, setLocalReloadCounter] = useState(0);
  const loadedFile = stream?.files.length === 1 ? stream.files[0] : undefined;
  const markdownFile =
    repo && loadedFile?.path === selectedFilePath && canPreviewMarkdown(loadedFile)
      ? loadedFile
      : null;
  const markdownPreviewOpen =
    markdownFile !== null && openPreviewKey !== null && openPreviewKey === previewKey;
  const refreshCycleKey = repo ? `${repoTargetKey}::${refreshKey}::${localReloadCounter}` : "";

  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [currentChangeBlock, setCurrentChangeBlock] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const virtualListRef = useRef<HTMLDivElement>(null);
  const minimapRef = useRef<DiffMinimapHandle>(null);
  const scrollSyncRafRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const activeFilePathRef = useRef<string | null>(null);
  activeFilePathRef.current = activeFilePath;
  const currentChangeBlockRef = useRef(0);
  currentChangeBlockRef.current = currentChangeBlock;
  const stickyFileRef = useRef<FullFileDiff | null>(null);
  const catalogSeqRef = useRef(0);
  const requestSeqRef = useRef(0);
  const prevStreamFileCountRef = useRef(0);
  const flushAlternateFiber = useAlternateFiberFlush();
  const lastJumpNonceRef = useRef<number | null>(null);
  const lastAnchorJumpNonceRef = useRef<number | null>(null);
  const pendingFileJumpRef = useRef<string | null>(null);
  const programmaticJumpBlockRef = useRef<number | null>(null);
  const prevRepoTargetRef = useRef<string>("");
  const onChangeBlockStatusRef = useRef(onChangeBlockStatus);
  onChangeBlockStatusRef.current = onChangeBlockStatus;
  const onActiveFileChangeRef = useRef(onActiveFileChange);
  onActiveFileChangeRef.current = onActiveFileChange;
  const onStreamFilesChangeRef = useRef(onStreamFilesChange);
  onStreamFilesChangeRef.current = onStreamFilesChange;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onSelectAnchorRef = useRef(onSelectAnchor);
  onSelectAnchorRef.current = onSelectAnchor;
  const selectedAnchorPropRef = useRef(selectedAnchor);
  selectedAnchorPropRef.current = selectedAnchor;
  const lastReportedStatusRef = useRef<{ current: number; total: number }>({
    current: -1,
    total: -1,
  });

  const activeAnchor = selectedAnchor !== undefined ? selectedAnchor : internalAnchor;
  const activeAnchorRef = useRef(activeAnchor);
  activeAnchorRef.current = activeAnchor;
  const activeAnchorKey = activeAnchor
    ? `${activeAnchor.file_path}:${activeAnchor.start_line}-${activeAnchor.end_line}`
    : null;
  const activeSide: DiffSelectionSide = useMemo(() => {
    if (selectedSide !== undefined) return selectedSide;
    if (!activeAnchor) return "right";
    if (internalAnchorSide && internalAnchorSide.anchorKey === activeAnchorKey) {
      return internalAnchorSide.side;
    }
    const ownerFile = stream?.files.find((f) => f.path === activeAnchor.file_path);
    return inferAnchorSideForFile(ownerFile, activeAnchor);
  }, [selectedSide, activeAnchor, internalAnchorSide, activeAnchorKey, stream]);
  const activeSideRef = useRef<DiffSelectionSide>(activeSide);
  activeSideRef.current = activeSide;
  const onStartInlineThreadRef = useRef(onStartInlineThread);
  onStartInlineThreadRef.current = onStartInlineThread;
  const dragSelectionRef = useRef<{
    kind: "gutter" | "plus";
    filePath: string;
    side: DiffSelectionSide;
    originLine: number;
    currentLine: number;
    moved: boolean;
  } | null>(null);
  const suppressNextLineClickRef = useRef(false);
  const suppressNextPlusClickRef = useRef(false);
  const suppressLineClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressPlusClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollToAnchorRef = useRef<CodeAnchor | null>(scrollToAnchorSignal?.anchor ?? null);
  scrollToAnchorRef.current = scrollToAnchorSignal?.anchor ?? null;
  const workingTreeStatusRef = useRef(workingTreeStatus);
  workingTreeStatusRef.current = workingTreeStatus;
  const controlledSelectionRef = useRef(controlledSelection);
  controlledSelectionRef.current = controlledSelection;
  const internalSelectionRef = useRef(internalSelection);
  internalSelectionRef.current = internalSelection;
  const catalogFilesRef = useRef(catalogFiles);
  catalogFilesRef.current = catalogFiles;

  const updateSelection = useCallback((next: ModuleSelection) => {
    if (controlledSelectionRef.current === undefined) {
      setInternalSelection(next);
    }
    onSelectionChangeRef.current?.(next);
  }, []);

  const commitAnchor = useCallback((next: CodeAnchor | null, side?: DiffSelectionSide) => {
    const resolvedSide: DiffSelectionSide = side ?? activeSideRef.current;
    if (next) {
      setInternalAnchorSide({
        anchorKey: `${next.file_path}:${next.start_line}-${next.end_line}`,
        side: resolvedSide,
      });
    } else {
      setInternalAnchorSide(null);
    }
    if (selectedAnchorPropRef.current === undefined) {
      setInternalAnchor(next);
    }
    onSelectAnchorRef.current?.(next, resolvedSide);
  }, []);

  // Release parent-held stream references and pending timers/rAF handles on unmount.
  useEffect(() => {
    return () => {
      catalogSeqRef.current += 1;
      requestSeqRef.current += 1;
      if (scrollSyncRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollSyncRafRef.current);
        scrollSyncRafRef.current = null;
      }
      if (suppressLineClickTimerRef.current) {
        clearTimeout(suppressLineClickTimerRef.current);
        suppressLineClickTimerRef.current = null;
      }
      if (suppressPlusClickTimerRef.current) {
        clearTimeout(suppressPlusClickTimerRef.current);
        suppressPlusClickTimerRef.current = null;
      }
      onStreamFilesChangeRef.current?.([]);
      onActiveFileChangeRef.current?.(null);
    };
  }, []);

  // Resolve lightweight file catalog first and default selection to the first single file.
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetKey & refreshCycleKey capture target and reload state cleanly
  useEffect(() => {
    if (!repo) {
      prevRepoTargetRef.current = "";
      setInternalSelection({ kind: "all" });
      setExpandedHunkIds(new Set());
      setCatalogFiles([]);
      setReadyCatalogKey("");
      setStream(null);
      onStreamFilesChangeRef.current?.([]);
      setError(null);
      setLoading(false);
      return;
    }

    if (!isTauriEnvironment()) {
      setStream(null);
      onStreamFilesChangeRef.current?.([]);
      setCatalogFiles([]);
      setReadyCatalogKey("");
      setLoading(false);
      setError(
        "ローカルリポジトリの Diff 読み込みは Tauri デスクトップ起動時（just dev）に動作します。",
      );
      return;
    }

    const catSeq = ++catalogSeqRef.current;
    const isNewTarget = prevRepoTargetRef.current !== repoTargetKey;
    if (isNewTarget) {
      prevRepoTargetRef.current = repoTargetKey;
      setExpandedHunkIds(new Set());
      setCatalogFiles([]);
      setStream(null);
      onStreamFilesChangeRef.current?.([]);
    }

    setLoading(true);
    setError(null);

    const applyCatalog = (catalog: FullFileDiff[]) => {
      if (catalogSeqRef.current !== catSeq) return;
      setCatalogFiles(catalog);

      if (controlledSelectionRef.current === undefined) {
        if (isNewTarget) {
          const initial = resolvePreferredInitialSelection(
            catalog,
            scrollToAnchorRef.current ?? activeAnchorRef.current,
          );
          setInternalSelection(initial);
          onSelectionChangeRef.current?.(initial);
        } else {
          const cur = internalSelectionRef.current;
          const stillValid =
            cur.kind === "all" ||
            (cur.kind === "file" && catalog.some((f) => f.path === cur.filePath)) ||
            (cur.kind === "module" && catalog.some((f) => f.module_path === cur.modulePath));
          if (!stillValid) {
            const fallback = resolvePreferredInitialSelection(catalog, null);
            setInternalSelection(fallback);
            onSelectionChangeRef.current?.(fallback);
          }
        }
      }

      if (catalog.length === 0 && controlledSelectionRef.current === undefined) {
        setStream(createEmptyDiffStream(effectiveTarget));
        onStreamFilesChangeRef.current?.([]);
        setLoading(false);
      }

      setReadyCatalogKey(refreshCycleKey);
    };

    void loadTargetDiffCatalog(
      repo.path,
      effectiveTarget,
      workingTreeStatusRef.current,
      localReloadCounter > 0,
    )
      .then((catalog) => {
        applyCatalog(catalog);
      })
      .catch((err) => {
        if (catalogSeqRef.current !== catSeq) return;
        prevStreamFileCountRef.current = 0;
        setStream(null);
        onStreamFilesChangeRef.current?.([]);
        setCatalogFiles([]);
        setReadyCatalogKey("");
        setError(formatAppError(err));
        setLoading(false);
      });

    return () => {
      catalogSeqRef.current += 1;
    };
  }, [repo, targetKey, refreshKey, localReloadCounter]);

  useEffect(() => {
    if (openPreviewKey !== null && (openPreviewKey !== previewKey || (!loading && !markdownFile))) {
      setOpenPreviewKey(null);
    }
  }, [loading, markdownFile, openPreviewKey, previewKey]);

  // Fetch diff from Tauri backend after catalog + initial single-file selection are ready.
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetKey & selectionKey capture fields without unstable object identity
  useEffect(() => {
    if (!repo || !isTauriEnvironment()) {
      return;
    }

    if (controlledSelection === undefined) {
      if (readyCatalogKey !== refreshCycleKey) {
        return;
      }
      if (catalogFilesRef.current.length === 0) {
        return;
      }
    }

    const reqId = ++requestSeqRef.current;
    setLoading(true);
    setError(null);

    const moduleFilter =
      effectiveSelection.kind === "module" ? effectiveSelection.modulePath : null;
    const fileFilter = effectiveSelection.kind === "file" ? effectiveSelection.filePath : null;

    commands
      .getModuleDiff({
        repo_path: repo.path,
        target: effectiveTarget,
        module_filter: moduleFilter,
        file_filter: fileFilter,
        ignore_whitespace: ignoreWhitespace,
      })
      .then((result) => {
        if (requestSeqRef.current !== reqId) return;
        if (prevStreamFileCountRef.current > 1 && result.files.length <= 1) {
          flushAlternateFiber();
          scheduleIdleMemoryRelease("diff_scope_narrow");
        }
        prevStreamFileCountRef.current = result.files.length;
        setStream(result);
        setExpandedHunkIds(new Set());
        programmaticJumpBlockRef.current = null;
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = 0;
        }
        setCatalogFiles((prev) => mergeLoadedFilesIntoCatalog(prev, result.files));
        onStreamFilesChangeRef.current?.(result.files);
        setLoading(false);
      })
      .catch((err) => {
        if (requestSeqRef.current !== reqId) return;
        prevStreamFileCountRef.current = 0;
        setStream(null);
        onStreamFilesChangeRef.current?.([]);
        setError(formatAppError(err));
        setLoading(false);
      });

    return () => {
      requestSeqRef.current += 1;
    };
  }, [
    repo,
    targetKey,
    effectiveSelection,
    ignoreWhitespace,
    refreshKey,
    localReloadCounter,
    readyCatalogKey,
    controlledSelection,
  ]);

  const flattened = useMemo(() => {
    if (!stream) {
      return flattenDiffStream(
        {
          target: effectiveTarget,
          files: [],
          total_rows: 0,
          total_additions: 0,
          total_deletions: 0,
          minimap: [],
        },
        { layoutMode, hunkOnly, expandedHunkIds },
      );
    }
    return flattenDiffStream(stream, { layoutMode, hunkOnly, expandedHunkIds });
  }, [stream, effectiveTarget, layoutMode, hunkOnly, expandedHunkIds]);

  const minimapBars = useMemo(() => {
    if (!stream) return [];
    return computeMinimapLayout(stream.minimap, flattened.totalStreamRows);
  }, [stream, flattened.totalStreamRows]);

  const minimapMaxRow = useMemo(() => {
    if (!stream) return Math.max(1, flattened.totalStreamRows);
    return resolveMinimapMaxRow(stream.minimap, flattened.totalStreamRows);
  }, [stream, flattened.totalStreamRows]);

  const virtualizer = useVirtualizer({
    count: flattened.items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => estimateFlattenedItemHeight(flattened.items[index]),
    overscan: 12,
    paddingEnd: 72,
    scrollPaddingStart: FILE_HEADER_HEIGHT,
    getItemKey: (index) => flattened.items[index].id,
  });

  const virtualItems = virtualizer.getVirtualItems();

  const reportBlockStatus = useCallback((current: number, total: number) => {
    const prev = lastReportedStatusRef.current;
    if (prev.current !== current || prev.total !== total) {
      lastReportedStatusRef.current = { current, total };
      onChangeBlockStatusRef.current?.({ current, total });
    }
  }, []);

  const flattenedRef = useRef(flattened);
  flattenedRef.current = flattened;
  const minimapMaxRowRef = useRef(minimapMaxRow);
  minimapMaxRowRef.current = minimapMaxRow;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  // Synchronize minimap viewport band (direct DOM update, zero React re-render),
  // sticky file header, and active change block from the actual visible pixel window.
  const syncViewportMetrics = useCallback(() => {
    const currentFlattened = flattenedRef.current;
    if (currentFlattened.items.length === 0) {
      if (activeFilePathRef.current !== null) {
        activeFilePathRef.current = null;
        setActiveFilePath(null);
      }
      if (currentChangeBlockRef.current !== 0) {
        currentChangeBlockRef.current = 0;
        setCurrentChangeBlock(0);
      }
      minimapRef.current?.setViewportBand({ topPct: 0, heightPct: 100 });
      reportBlockStatus(0, 0);
      return;
    }

    const container = scrollContainerRef.current;
    const scrollTopNow = container?.scrollTop ?? 0;
    const clientHeightNow = container?.clientHeight ?? 0;
    const items = virtualizerRef.current.getVirtualItems();
    const stickyHeight = stickyFileRef.current ? FILE_HEADER_HEIGHT : 0;

    const topItem = items.find((vi) => vi.end > scrollTopNow + 2) ?? items[0];
    const topItemIdx = topItem?.index ?? 0;
    const contentItem = items.find((vi) => vi.end > scrollTopNow + stickyHeight + 2) ?? items[0];
    const contentItemIdx = contentItem?.index ?? 0;

    const activeStickyFile = findActiveFileAtVirtualIndex(topItemIdx, currentFlattened.items);
    const nextFilePath = activeStickyFile?.path ?? null;
    if (activeFilePathRef.current !== nextFilePath) {
      activeFilePathRef.current = nextFilePath;
      setActiveFilePath(nextFilePath);
      onActiveFileChangeRef.current?.(nextFilePath);
    }

    const nextBand = computePreciseViewportBand({
      virtualItems: items,
      scrollTop: scrollTopNow,
      clientHeight: clientHeightNow,
      stickyHeaderHeight: stickyHeight,
      result: currentFlattened,
      maxRow: minimapMaxRowRef.current,
    });
    minimapRef.current?.setViewportBand(nextBand);

    const totalBlocks = currentFlattened.changeBlocks.length;
    if (programmaticJumpBlockRef.current !== null) {
      const pinned = programmaticJumpBlockRef.current;
      if (currentChangeBlockRef.current !== pinned) {
        currentChangeBlockRef.current = pinned;
        setCurrentChangeBlock(pinned);
      }
      reportBlockStatus(pinned, totalBlocks);
      return;
    }

    const activeBlock = findActiveChangeBlock(
      contentItemIdx,
      currentFlattened.items,
      currentFlattened.changeBlocks,
    );
    if (currentChangeBlockRef.current !== activeBlock) {
      currentChangeBlockRef.current = activeBlock;
      setCurrentChangeBlock(activeBlock);
    }
    reportBlockStatus(activeBlock, totalBlocks);
  }, [reportBlockStatus]);

  const scheduleViewportSync = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      syncViewportMetrics();
      return;
    }
    if (scrollSyncRafRef.current !== null) return;
    scrollSyncRafRef.current = requestAnimationFrame(() => {
      scrollSyncRafRef.current = null;
      syncViewportMetrics();
    });
  }, [syncViewportMetrics]);

  // Sync viewport band and active metadata whenever stream/layout changes or scroll viewport resizes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: virtualItems.length catches initial measurement population after mount
  useEffect(() => {
    syncViewportMetrics();
  }, [flattened, minimapMaxRow, wrapLines, layoutMode, virtualItems.length, syncViewportMetrics]);

  const hasDiffViewport = Boolean(
    repo && !error && !(loading && !stream) && flattened.items.length > 0,
  );

  useEffect(() => {
    if (!hasDiffViewport) return;
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      scheduleViewportSync();
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [hasDiffViewport, scheduleViewportSync]);

  const scrollToVirtualIndex = useCallback(
    (virtualIndex: number) => {
      if (flattened.items.length === 0) return;
      const safeIdx = Math.max(0, Math.min(flattened.items.length - 1, virtualIndex));
      const item = flattened.items[safeIdx];
      const offsetInfo = virtualizer.getOffsetForIndex(safeIdx, "start");
      if (offsetInfo) {
        const targetTop =
          item.kind === "file-header"
            ? offsetInfo[0]
            : Math.max(0, offsetInfo[0] - FILE_HEADER_HEIGHT - 22);
        virtualizer.scrollToOffset(targetTop, { align: "start" });
      } else {
        virtualizer.scrollToIndex(safeIdx, { align: "start" });
      }
    },
    [flattened.items, virtualizer],
  );

  const jumpToChangeBlock = useCallback(
    (direction: "prev" | "next") => {
      const total = flattened.changeBlocks.length;
      if (total === 0) return;
      const nextBlockNum = resolveNextChangeBlockIndex(currentChangeBlock, total, direction);
      const block = flattened.changeBlocks[nextBlockNum - 1];
      if (!block) return;

      setOpenPreviewKey(null);
      programmaticJumpBlockRef.current = nextBlockNum;
      setCurrentChangeBlock(nextBlockNum);
      reportBlockStatus(nextBlockNum, total);
      scrollToVirtualIndex(block.virtualIndex);
    },
    [flattened.changeBlocks, currentChangeBlock, reportBlockStatus, scrollToVirtualIndex],
  );

  // Trigger change-block jump from topbar `jumpSignal`.
  useEffect(() => {
    if (!jumpSignal) return;
    if (lastJumpNonceRef.current === jumpSignal.nonce) return;
    lastJumpNonceRef.current = jumpSignal.nonce;
    jumpToChangeBlock(jumpSignal.direction);
  }, [jumpSignal, jumpToChangeBlock]);

  // Jump to a specific CodeAnchor requested from BriefingOverlay Key Changes chips.
  useEffect(() => {
    if (!scrollToAnchorSignal) return;
    if (controlledSelection === undefined && readyCatalogKey !== refreshCycleKey) return;
    const { anchor, nonce } = scrollToAnchorSignal;
    if (lastAnchorJumpNonceRef.current === nonce) return;
    setOpenPreviewKey(null);

    const inCurrent = flattened.items.findIndex((item) => {
      if (item.kind === "split-row") {
        if (item.file.path !== anchor.file_path) return false;
        const line = resolveRowLineNumber(item.row);
        return line !== null && line >= anchor.start_line;
      }
      if (item.kind === "unified-row") {
        if (item.file.path !== anchor.file_path) return false;
        const line = resolveRowLineNumber(item.row, item.side);
        return line !== null && line >= anchor.start_line;
      }
      return false;
    });

    if (inCurrent >= 0) {
      lastAnchorJumpNonceRef.current = nonce;
      programmaticJumpBlockRef.current = null;
      scrollToVirtualIndex(inCurrent);
      return;
    }

    const fileHeaderIdx = flattened.items.findIndex(
      (item) => item.kind === "file-header" && item.file.path === anchor.file_path,
    );
    if (fileHeaderIdx >= 0) {
      lastAnchorJumpNonceRef.current = nonce;
      programmaticJumpBlockRef.current = null;
      scrollToVirtualIndex(fileHeaderIdx);
      return;
    }

    if (catalogFiles.some((f) => f.path === anchor.file_path)) {
      if (effectiveSelection.kind !== "file" || effectiveSelection.filePath !== anchor.file_path) {
        updateSelection({ kind: "file", filePath: anchor.file_path });
      }
      return;
    }

    if (catalogFiles.some((f) => f.module_path === anchor.file_path)) {
      if (
        effectiveSelection.kind !== "module" ||
        effectiveSelection.modulePath !== anchor.file_path
      ) {
        updateSelection({ kind: "module", modulePath: anchor.file_path });
      }
      return;
    }

    if (effectiveSelection.kind !== "all") {
      updateSelection({ kind: "all" });
    }
  }, [
    scrollToAnchorSignal,
    flattened.items,
    scrollToVirtualIndex,
    effectiveSelection,
    catalogFiles,
    updateSelection,
    controlledSelection,
    readyCatalogKey,
    refreshCycleKey,
  ]);

  const handleMinimapJumpRatio = useCallback(
    (ratio: number) => {
      programmaticJumpBlockRef.current = null;
      const vIdx = minimapRatioToVirtualIndex(ratio, flattened);
      if (flattened.items.length === 0) return;
      const safeIdx = Math.max(0, Math.min(flattened.items.length - 1, vIdx));
      const offsetInfo = virtualizer.getOffsetForIndex(safeIdx, "start");
      const container = scrollContainerRef.current;
      if (offsetInfo && container && container.clientHeight > 0) {
        const itemHeight = estimateFlattenedItemHeight(flattened.items[safeIdx]);
        const stickyHeight = stickyFileRef.current ? FILE_HEADER_HEIGHT : 0;
        const targetTop = computeCenteredMinimapScrollOffset({
          itemOffset: offsetInfo[0],
          itemHeight,
          clientHeight: container.clientHeight,
          stickyHeaderHeight: stickyHeight,
        });
        virtualizer.scrollToOffset(targetTop, { align: "start" });
      } else {
        scrollToVirtualIndex(safeIdx);
      }
      scheduleViewportSync();
    },
    [flattened, virtualizer, scrollToVirtualIndex, scheduleViewportSync],
  );

  const handleSelectLine = useCallback(
    (filePath: string, e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => {
      if (suppressNextLineClickRef.current) {
        suppressNextLineClickRef.current = false;
        return;
      }
      if (lineNo === null) return;
      const resolvedSide: DiffSelectionSide = side ?? "right";
      const sameSide = activeSideRef.current === resolvedSide;
      const next = sameSide
        ? computeUpdatedAnchor(filePath, lineNo, e.shiftKey, activeAnchorRef.current)
        : { file_path: filePath, start_line: lineNo, end_line: lineNo };
      commitAnchor(next, resolvedSide);
    },
    [commitAnchor],
  );

  const handleSelectUnifiedContextLine = useCallback(
    (filePath: string, e: MouseEvent, lineNoOld: number | null, lineNoNew: number | null) => {
      const extendingLeft =
        e.shiftKey &&
        activeAnchorRef.current?.file_path === filePath &&
        activeSideRef.current === "left" &&
        lineNoOld !== null;
      if (extendingLeft) {
        handleSelectLine(filePath, e, lineNoOld, "left");
      } else {
        handleSelectLine(filePath, e, lineNoNew ?? lineNoOld, "right");
      }
    },
    [handleSelectLine],
  );

  const startInlineThreadFromLine = useCallback(
    (filePath: string, lineNo: number, side: DiffSelectionSide = "right") => {
      const current = activeAnchorRef.current;
      const currentSide = activeSideRef.current;
      if (
        current &&
        current.file_path === filePath &&
        currentSide === side &&
        isLineInAnchor(filePath, lineNo, current)
      ) {
        commitAnchor(current, side);
        onStartInlineThreadRef.current?.(current, side);
        return;
      }
      const anchor: CodeAnchor = {
        file_path: filePath,
        start_line: lineNo,
        end_line: lineNo,
      };
      commitAnchor(anchor, side);
      onStartInlineThreadRef.current?.(anchor, side);
    },
    [commitAnchor],
  );

  const handleStartInlineThread = useCallback(
    (filePath: string, lineNo: number, side?: DiffSelectionSide) => {
      if (suppressNextPlusClickRef.current) {
        suppressNextPlusClickRef.current = false;
        return;
      }
      startInlineThreadFromLine(filePath, lineNo, side ?? "right");
    },
    [startInlineThreadFromLine],
  );

  const handleStartRangeInlineThread = useCallback(() => {
    const current = activeAnchorRef.current;
    if (!current) return;
    onStartInlineThreadRef.current?.(current, activeSideRef.current);
  }, []);

  const handleLineGutterMouseDown = useCallback(
    (filePath: string, _e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => {
      if (lineNo === null) return;
      if (typeof window !== "undefined") {
        clearStaleDiffSelection(
          virtualListRef.current,
          window.getSelection?.(),
          typeof document !== "undefined" ? document.activeElement : null,
        );
      }
      dragSelectionRef.current = {
        kind: "gutter",
        filePath,
        side: side ?? "right",
        originLine: lineNo,
        currentLine: lineNo,
        moved: false,
      };
      setIsDraggingSelection(true);
    },
    [],
  );

  const handlePlusDragStart = useCallback(
    (filePath: string, _e: MouseEvent, lineNo: number, side?: DiffSelectionSide) => {
      if (typeof window !== "undefined") {
        clearStaleDiffSelection(
          virtualListRef.current,
          window.getSelection?.(),
          typeof document !== "undefined" ? document.activeElement : null,
        );
      }
      dragSelectionRef.current = {
        kind: "plus",
        filePath,
        side: side ?? "right",
        originLine: lineNo,
        currentLine: lineNo,
        moved: false,
      };
      setIsDraggingSelection(true);
    },
    [],
  );

  const updateDragSelectionLine = useCallback(
    (filePath: string, lineNo: number | null) => {
      const drag = dragSelectionRef.current;
      if (!drag || drag.filePath !== filePath || lineNo === null) return;
      if (!drag.moved && lineNo === drag.originLine) return;
      drag.moved = true;
      drag.currentLine = lineNo;
      const nextAnchor = computeDraggedAnchor(filePath, drag.originLine, lineNo);
      if (
        isSameAnchor(activeAnchorRef.current, nextAnchor) &&
        activeSideRef.current === drag.side
      ) {
        return;
      }
      commitAnchor(nextAnchor, drag.side);
    },
    [commitAnchor],
  );

  const handleSplitRowMouseEnter = useCallback(
    (filePath: string, row: SplitDiffRow) => {
      const drag = dragSelectionRef.current;
      if (!drag || drag.filePath !== filePath) return;
      const lineNo = resolveRowLineNumberForSide(row, drag.side);
      updateDragSelectionLine(filePath, lineNo);
    },
    [updateDragSelectionLine],
  );

  const handleUnifiedRowMouseEnter = useCallback(
    (
      filePath: string,
      rowSide: "context" | "delete" | "insert",
      lineNoOld: number | null,
      lineNoNew: number | null,
    ) => {
      const drag = dragSelectionRef.current;
      if (!drag || drag.filePath !== filePath) return;
      if (drag.side === "left") {
        if (rowSide === "insert") return;
        updateDragSelectionLine(filePath, lineNoOld);
        return;
      }
      if (rowSide === "delete") return;
      updateDragSelectionLine(filePath, lineNoNew);
    },
    [updateDragSelectionLine],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const finalizeDragSelection = () => {
      const drag = dragSelectionRef.current;
      if (!drag) return;
      dragSelectionRef.current = null;
      setIsDraggingSelection(false);

      if (drag.kind === "gutter") {
        if (drag.moved) {
          suppressNextLineClickRef.current = true;
          if (suppressLineClickTimerRef.current) {
            clearTimeout(suppressLineClickTimerRef.current);
          }
          suppressLineClickTimerRef.current = setTimeout(() => {
            suppressLineClickTimerRef.current = null;
            suppressNextLineClickRef.current = false;
          }, 0);
          const finalAnchor = computeDraggedAnchor(
            drag.filePath,
            drag.originLine,
            drag.currentLine,
          );
          commitAnchor(finalAnchor, drag.side);
        }
        return;
      }

      suppressNextPlusClickRef.current = true;
      if (suppressPlusClickTimerRef.current) {
        clearTimeout(suppressPlusClickTimerRef.current);
      }
      suppressPlusClickTimerRef.current = setTimeout(() => {
        suppressPlusClickTimerRef.current = null;
        suppressNextPlusClickRef.current = false;
      }, 0);

      if (drag.moved) {
        const finalAnchor = computeDraggedAnchor(drag.filePath, drag.originLine, drag.currentLine);
        commitAnchor(finalAnchor, drag.side);
        onStartInlineThreadRef.current?.(finalAnchor, drag.side);
      } else {
        startInlineThreadFromLine(drag.filePath, drag.originLine, drag.side);
      }
    };

    window.addEventListener("mouseup", finalizeDragSelection);
    window.addEventListener("blur", finalizeDragSelection);
    return () => {
      window.removeEventListener("mouseup", finalizeDragSelection);
      window.removeEventListener("blur", finalizeDragSelection);
    };
  }, [commitAnchor, startInlineThreadFromLine]);

  const handleJumpToFile = useCallback(
    (filePath: string) => {
      const vIdx = flattened.fileStartVirtualIndex.get(filePath);
      if (vIdx !== undefined) {
        programmaticJumpBlockRef.current = null;
        pendingFileJumpRef.current = null;
        scrollToVirtualIndex(vIdx);
        return;
      }
      pendingFileJumpRef.current = filePath;
      if (effectiveSelection.kind === "file" && effectiveSelection.filePath !== filePath) {
        updateSelection({ kind: "file", filePath });
        return;
      }
      if (effectiveSelection.kind !== "all") {
        updateSelection({ kind: "all" });
      }
    },
    [flattened.fileStartVirtualIndex, scrollToVirtualIndex, effectiveSelection, updateSelection],
  );

  useEffect(() => {
    const pendingPath = pendingFileJumpRef.current;
    if (!pendingPath) return;
    const vIdx = flattened.fileStartVirtualIndex.get(pendingPath);
    if (vIdx !== undefined) {
      pendingFileJumpRef.current = null;
      programmaticJumpBlockRef.current = null;
      scrollToVirtualIndex(vIdx);
    }
  }, [flattened.fileStartVirtualIndex, scrollToVirtualIndex]);

  const hasDynamicMeasurement = hasDynamicDiffRowMeasurement({
    wrapLines,
    hasInlineSlot: Boolean(renderInlineSlot),
    hasHunkAfterAnchorSlot: Boolean(renderHunkAfterAnchorSlot),
  });

  useEffect(() => {
    void wrapLines;
    void layoutMode;
    void stream;
    void hasDynamicMeasurement;
    virtualizer.measure();
  }, [wrapLines, layoutMode, stream, hasDynamicMeasurement, virtualizer]);

  const handleExpandHunk = useCallback((hunkId: string) => {
    setExpandedHunkIds((prev) => {
      const next = new Set(prev);
      next.add(hunkId);
      return next;
    });
  }, []);

  const stickyFile = useMemo(() => {
    if (!stream || stream.files.length === 0) return null;
    if (activeFilePath) {
      return stream.files.find((f) => f.path === activeFilePath) ?? stream.files[0];
    }
    return stream.files[0];
  }, [stream, activeFilePath]);
  stickyFileRef.current = stickyFile;

  const handleSidebarSelect = useCallback(
    (nextSelection: ModuleSelection) => {
      programmaticJumpBlockRef.current = null;
      updateSelection(nextSelection);
    },
    [updateSelection],
  );

  const handleCloseWorkingTree = useCallback(() => {
    setWorkingTreeOpen(false);
  }, []);

  const handleViewportScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      const nextTop = container.scrollTop;
      if (nextTop !== lastScrollTopRef.current) {
        lastScrollTopRef.current = nextTop;
        if (typeof window !== "undefined") {
          clearStaleDiffSelection(
            virtualListRef.current,
            window.getSelection?.(),
            typeof document !== "undefined" ? document.activeElement : null,
          );
        }
      }
    }
    scheduleViewportSync();
  }, [scheduleViewportSync]);

  const targetLabel = formatDiffTargetLabel(stream?.target ?? effectiveTarget);
  const sidebarFiles = catalogFiles.length > 0 ? catalogFiles : (stream?.files ?? []);
  const totalBlocks = flattened.changeBlocks.length;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-[var(--gb-bg)]">
      <ModuleSidebar
        files={sidebarFiles}
        selection={effectiveSelection}
        controlledSelection={controlledSelection}
        onSelectionChange={onSelectionChange}
        activeFilePath={activeFilePath}
        sidebarOpen={sidebarOpen}
        tourStepsByPath={tourStepsByPath}
        onToggleSidebar={onToggleSidebar}
        onSelect={handleSidebarSelect}
      />

      {/* Main Full-Width Diff Pane */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Compact Diff Control Sub-bar (Change-Block Jump, Wrap/Scroll, Whitespace & Hunk Toggles) */}
        <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/80 px-3 py-1 text-[11px]">
          <div className="flex min-w-0 items-center gap-2">
            <span className="rounded bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[var(--gb-fg)]">
              {targetLabel}
            </span>
            {stream && (
              <span className="truncate font-mono text-[var(--gb-muted)] tabular-nums">
                {stream.files.length} files ·{" "}
                <span className="text-emerald-400">+{stream.total_additions}</span>{" "}
                <span className="text-red-400">-{stream.total_deletions}</span>
                {!markdownPreviewOpen && hunkOnly && flattened.hiddenLineCount > 0 ? (
                  <span className="ml-2 text-amber-400">
                    ({flattened.hiddenLineCount} lines collapsed)
                  </span>
                ) : (
                  <span className="ml-2 text-emerald-400/90">· 0 lines hidden</span>
                )}
              </span>
            )}
          </div>

          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {activeAnchor && (
              <button
                type="button"
                onClick={() => commitAnchor(null)}
                className="max-w-[min(35vw,22rem)] truncate rounded border border-amber-400/45 bg-amber-400/15 px-2 py-0.5 font-mono text-[10px] text-amber-100 hover:bg-amber-400/25"
                title="クリックでアンカー選択を解除"
              >
                {activeAnchor.file_path.split("/").pop()}:{formatAnchorLineRangeLabel(activeAnchor)}{" "}
                ({activeSide === "left" ? "LEFT" : "RIGHT"}) ×
              </button>
            )}

            {workingTreeStatus && (
              <button
                type="button"
                onClick={() => setWorkingTreeOpen((prev) => !prev)}
                aria-pressed={workingTreeOpen}
                data-testid="working-tree-toggle"
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] transition-colors ${
                  workingTreeOpen
                    ? "border-[var(--gb-teal)]/60 bg-[var(--gb-teal)]/15 text-[var(--gb-teal)]"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
                title="変更ファイル・ステージング＆コミットパネルを表示/非表示"
              >
                <GitCommitHorizontal className="h-3 w-3" />
                <span>Changes ({workingTreeStatus.files.length})</span>
              </button>
            )}

            {(markdownPreviewOpen || (markdownFile && !loading && !error)) && (
              <fieldset
                aria-label="Markdown 差分の表示形式"
                className="inline-flex rounded border border-[var(--gb-border)]"
              >
                <button
                  type="button"
                  aria-pressed={!markdownPreviewOpen}
                  onClick={() => setOpenPreviewKey(null)}
                  className={`rounded-s px-2 py-0.5 ${!markdownPreviewOpen ? "bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]" : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"}`}
                >
                  Text
                </button>
                <button
                  type="button"
                  aria-pressed={markdownPreviewOpen}
                  onClick={() => setOpenPreviewKey(previewKey)}
                  className={`rounded-e border-s border-[var(--gb-border)] px-2 py-0.5 ${markdownPreviewOpen ? "bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]" : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"}`}
                >
                  Preview
                </button>
              </fieldset>
            )}

            <div
              className={markdownPreviewOpen ? "contents invisible" : "contents"}
              inert={markdownPreviewOpen}
            >
              <button
                type="button"
                onClick={() => setWrapLines((prev) => !prev)}
                aria-pressed={wrapLines}
                data-testid="diff-wrap-toggle"
                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] transition-colors ${
                  wrapLines
                    ? "border-[var(--gb-primary)]/60 bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
                title="行折り返し (Wrap) と横スクロール (Scroll) を切り替え"
              >
                <WrapText className="h-3 w-3" />
                <span>{wrapLines ? "Wrap" : "Scroll"}</span>
              </button>

              <button
                type="button"
                onClick={() => setIgnoreWhitespace((prev) => !prev)}
                aria-pressed={ignoreWhitespace}
                className={`rounded border px-2 py-0.5 text-[11px] transition-colors ${
                  ignoreWhitespace
                    ? "border-[var(--gb-primary)]/60 bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
                title="空白文字のみの差分を無視"
              >
                Ignore WS
              </button>

              <button
                type="button"
                onClick={() => setHunkOnly((prev) => !prev)}
                aria-pressed={hunkOnly}
                className={`rounded border px-2 py-0.5 text-[11px] transition-colors ${
                  hunkOnly
                    ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
                title="既定はカットなし全行表示（OFF）。ON にすると変更前後 3 行以外を折りたたみます。"
              >
                {hunkOnly ? "Hunks Only" : "Full Module"}
              </button>
            </div>

            {/* Reload button */}
            {repo && (
              <button
                type="button"
                onClick={() => (onReload ? void onReload() : setLocalReloadCounter((n) => n + 1))}
                disabled={loading}
                aria-label="差分を再読み込み"
                title="差分を再読み込み"
                className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1 text-[var(--gb-muted)] transition-colors hover:text-[var(--gb-fg)] disabled:opacity-40"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              </button>
            )}

            {/* Standalone fallback change block navigation (omitted when topbar handles N / M ↑ ↓) */}
            {!onChangeBlockStatus && (
              <div className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5">
                <span
                  className="min-w-[3.2rem] text-center font-mono text-[11px] text-[var(--gb-fg)] tabular-nums"
                  data-testid="change-block-counter"
                >
                  {totalBlocks > 0 ? `${currentChangeBlock || 1} / ${totalBlocks}` : "0 / 0"}
                </span>
                <button
                  type="button"
                  disabled={totalBlocks === 0}
                  onClick={() => jumpToChangeBlock("prev")}
                  aria-label="前の変更ブロックへ"
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-border)]/50 hover:text-[var(--gb-fg)] disabled:opacity-40"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  disabled={totalBlocks === 0}
                  onClick={() => jumpToChangeBlock("next")}
                  aria-label="次の変更ブロックへ"
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-border)]/50 hover:text-[var(--gb-fg)] disabled:opacity-40"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Guided Review Tour Bar Slot */}
        {tourBarSlot && (
          <div
            data-testid="diff-tour-bar-slot"
            className="shrink-0 border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/90"
          >
            {tourBarSlot}
          </div>
        )}

        {/* Top Banner Slot (PR Overview Guide / On-Demand Prompt / File Walkthrough Header) */}
        {topBannerSlot && (
          <div
            data-testid="diff-top-banner-slot"
            className="max-h-[55vh] shrink-0 overflow-y-auto border-b border-[var(--gb-border)] bg-[var(--gb-bg)]"
          >
            {topBannerSlot}
          </div>
        )}

        {/* Content Body */}
        {!repo ? (
          <EmptyDiffPlaceholder
            title={`フルスクリーン Diff（${layoutMode === "split" ? "Split 左右比較" : "Unified 1列"} · カットなし全行）`}
            description="上部バーからローカル Git リポジトリを開くと、モジュール単位のカットなし全行 Diff と変更ミニマップを表示します。"
            onBackToGraph={onBackToGraph}
          />
        ) : loading && !stream ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-[var(--gb-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--gb-primary)]" />
            <span>モジュール Diff を読み込み中...</span>
          </div>
        ) : error ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertCircle className="h-7 w-7 text-[var(--gb-error)]" />
            <p className="max-w-lg text-xs text-[var(--gb-fg)]">{error}</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => (onReload ? void onReload() : setLocalReloadCounter((n) => n + 1))}
                className="flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1.5 text-xs text-[var(--gb-fg)] hover:bg-[var(--gb-elevated)]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>再読み込み</span>
              </button>
              <button
                type="button"
                onClick={onBackToGraph}
                className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1.5 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              >
                ← Graph 画面へ戻る
              </button>
            </div>
          </div>
        ) : flattened.items.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <FileCode2 className="h-7 w-7 text-[var(--gb-muted)]" />
            <p className="text-xs text-[var(--gb-muted)]">
              表示対象の変更差分がありません（{targetLabel}）。
            </p>
            {effectiveSelection.kind !== "all" && (
              <button
                type="button"
                onClick={() => updateSelection({ kind: "all" })}
                className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1.5 text-xs text-[var(--gb-fg)] hover:bg-[var(--gb-elevated)]"
              >
                All Modules Stream に戻す
              </button>
            )}
          </div>
        ) : (
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
            {markdownPreviewOpen && markdownFile && repo && stream && (
              <div className="absolute inset-0 z-30 flex flex-col bg-[var(--gb-bg)]">
                <FileStreamHeader file={markdownFile} targetLabel={targetLabel} />
                <Suspense
                  fallback={
                    <div className="p-4 text-xs text-[var(--gb-muted)]">
                      プレビューを読み込み中...
                    </div>
                  }
                >
                  <MarkdownDiffPreview
                    file={markdownFile}
                    exactComparison={
                      ignoreWhitespace ? { repoPath: repo.path, target: stream.target } : null
                    }
                  />
                </Suspense>
              </div>
            )}
            {/* Virtualized Scroll Viewport */}
            <div className="relative min-w-0 flex-1 overflow-hidden" inert={markdownPreviewOpen}>
              {stickyFile && (
                <div className="pointer-events-auto absolute inset-x-0 top-0 z-20">
                  <FileStreamHeader file={stickyFile} targetLabel={targetLabel} sticky />
                </div>
              )}

              <div
                ref={scrollContainerRef}
                onScroll={handleViewportScroll}
                onWheel={() => {
                  programmaticJumpBlockRef.current = null;
                }}
                onPointerDown={() => {
                  programmaticJumpBlockRef.current = null;
                }}
                className={`h-full w-full overflow-y-auto overflow-x-hidden bg-[var(--gb-bg)] selection:bg-[var(--gb-primary)]/30 selection:text-[var(--gb-fg)] ${
                  isDraggingSelection ? "select-none" : ""
                }`}
              >
                <div
                  ref={virtualListRef}
                  style={{
                    height: `${virtualizer.getTotalSize() + 96}px`,
                    position: "relative",
                    width: "100%",
                  }}
                >
                  {virtualItems.map((virtualItem) => {
                    const item = flattened.items[virtualItem.index];
                    return (
                      <div
                        key={item.id}
                        data-index={virtualItem.index}
                        ref={hasDynamicMeasurement ? virtualizer.measureElement : undefined}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: hasDynamicMeasurement ? undefined : `${virtualItem.size}px`,
                          contain: hasDynamicMeasurement ? "layout style" : "layout style paint",
                          transform: `translateY(${virtualItem.start}px)`,
                        }}
                      >
                        <VirtualizedDiffRow
                          item={item}
                          targetLabel={targetLabel}
                          activeAnchor={activeAnchor}
                          activeSide={activeSide}
                          isDraggingSelection={isDraggingSelection}
                          highlightedAnchor={highlightedAnchor}
                          wrapLines={wrapLines}
                          onSelectLine={handleSelectLine}
                          onSelectUnifiedContextLine={handleSelectUnifiedContextLine}
                          onStartInlineThread={handleStartInlineThread}
                          onStartRangeInlineThread={handleStartRangeInlineThread}
                          onLineGutterMouseDown={handleLineGutterMouseDown}
                          onPlusDragStart={handlePlusDragStart}
                          onSplitRowMouseEnter={handleSplitRowMouseEnter}
                          onUnifiedRowMouseEnter={handleUnifiedRowMouseEnter}
                          onExpandHunk={handleExpandHunk}
                          renderInlineSlot={renderInlineSlot}
                          renderHunkAfterAnchorSlot={renderHunkAfterAnchorSlot}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Interactive Right-Edge Change Minimap */}
            <div className="contents" inert={markdownPreviewOpen}>
              <DiffMinimap
                ref={minimapRef}
                bars={minimapBars}
                totalRows={minimapMaxRow}
                onJumpRatio={handleMinimapJumpRatio}
              />
            </div>
          </div>
        )}
      </section>

      {workingTreeStatus && workingTreeOpen && (
        <aside
          data-testid="working-tree-right-sidebar"
          aria-label="Working Tree 右サイドバー"
          className="h-full min-h-0 w-80 max-w-[38vw] shrink-0 overflow-hidden"
        >
          <WorkingTreePanel
            variant="sidebar"
            status={workingTreeStatus}
            activeFilePath={activeFilePath}
            repoPath={repo?.path ?? null}
            provider={provider}
            modelId={modelId}
            availableModelIds={availableModelIds}
            onClose={handleCloseWorkingTree}
            onJumpToFile={handleJumpToFile}
            onStageFile={onStageFile}
            onUnstageFile={onUnstageFile}
            onStageAll={onStageAll}
            onUnstageAll={onUnstageAll}
            onDiscardFile={onDiscardFile}
            onCommit={onCommit}
            onStashSave={onStashSave}
            agentBotConfigured={agentBotConfigured}
            botActorLogin={botActorLogin}
            botActionBusy={botActionBusy}
            onPushAsBot={onPushAsBot}
            onOpenCreateBotPr={onOpenCreateBotPr}
            onOpenAgentBotSetup={onOpenAgentBotSetup}
          />
        </aside>
      )}
    </div>
  );
}

interface FileStreamHeaderProps {
  file: FullFileDiff;
  targetLabel: string;
  sticky?: boolean;
}

export const FileStreamHeader = memo(function FileStreamHeader({
  file,
  targetLabel,
  sticky = false,
}: FileStreamHeaderProps) {
  const meta = getFileStatusMeta(file.status);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevPathRef = useRef(file.path);

  useEffect(() => {
    if (prevPathRef.current !== file.path) {
      prevPathRef.current = file.path;
      setCopied(false);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [file.path]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPath = useCallback(async () => {
    try {
      await navigator.clipboard?.writeText(file.path);
    } catch {
      // Clipboard API may be unavailable in test environments.
    }
    setCopied(true);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
    }, 1800);
  }, [file.path]);

  return (
    <div
      style={{ height: `${FILE_HEADER_HEIGHT}px` }}
      className={`flex items-center justify-between gap-3 border-b border-[var(--gb-border)] px-3 text-xs ${
        sticky ? "bg-[var(--gb-surface)] shadow-sm" : "border-t bg-[var(--gb-surface)]/95"
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${meta.tagClass}`}
        >
          {meta.tag}
        </span>
        <span className="truncate font-mono font-medium text-[var(--gb-fg)]">
          {file.old_path ? `${file.old_path} → ${file.path}` : file.path}
        </span>
        <button
          type="button"
          onClick={() => void handleCopyPath()}
          data-testid="copy-path-btn"
          data-copied={copied ? "true" : "false"}
          aria-label={copied ? `${file.path} をコピー済み` : `${file.path} のパスをコピー`}
          title="ファイルパスをコピー"
          className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
            copied
              ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
              : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:border-[var(--gb-primary)]/60 hover:text-[var(--gb-fg)]"
          }`}
        >
          {copied ? (
            <>
              <Check className="h-2.5 w-2.5 text-emerald-400" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-2.5 w-2.5" />
              <span>Copy Path</span>
            </>
          )}
        </button>
        <span className="shrink-0 rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]">
          {targetLabel}
        </span>
        {file.is_binary && (
          <span className="shrink-0 rounded border border-purple-500/40 bg-purple-500/15 px-1.5 py-0.5 font-mono text-[10px] text-purple-300">
            BINARY
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
        <span className="text-emerald-400">+{file.additions}</span>
        <span className="text-red-400">-{file.deletions}</span>
      </div>
    </div>
  );
});

interface VirtualizedDiffRowProps {
  item: ReturnType<typeof flattenDiffStream>["items"][number];
  targetLabel: string;
  activeAnchor: CodeAnchor | null | undefined;
  activeSide: DiffSelectionSide;
  isDraggingSelection: boolean;
  highlightedAnchor?: CodeAnchor | null;
  wrapLines: boolean;
  onSelectLine: (
    filePath: string,
    e: MouseEvent,
    lineNo: number | null,
    side?: DiffSelectionSide,
  ) => void;
  onSelectUnifiedContextLine: (
    filePath: string,
    e: MouseEvent,
    lineNoOld: number | null,
    lineNoNew: number | null,
  ) => void;
  onStartInlineThread: (filePath: string, lineNo: number, side?: DiffSelectionSide) => void;
  onStartRangeInlineThread: () => void;
  onLineGutterMouseDown: (
    filePath: string,
    e: MouseEvent,
    lineNo: number | null,
    side?: DiffSelectionSide,
  ) => void;
  onPlusDragStart: (
    filePath: string,
    e: MouseEvent,
    lineNo: number,
    side?: DiffSelectionSide,
  ) => void;
  onSplitRowMouseEnter: (filePath: string, row: SplitDiffRow) => void;
  onUnifiedRowMouseEnter: (
    filePath: string,
    rowSide: "context" | "delete" | "insert",
    lineNoOld: number | null,
    lineNoNew: number | null,
  ) => void;
  onExpandHunk: (hunkId: string) => void;
  renderInlineSlot?: (filePath: string, row: SplitDiffRow) => ReactNode;
  renderHunkAfterAnchorSlot?: (filePath: string, row: SplitDiffRow) => ReactNode;
}

interface RowVisualSnapshot {
  mode: DiffSelectionMode;
  isStart: boolean;
  isEnd: boolean;
  side: DiffSelectionSide | undefined;
  rangeActionLabel: string | undefined;
  isHighlighted: boolean;
  showHighlightedBadge: boolean;
}

function resolveVirtualizedRowVisual(
  item: VirtualizedDiffRowProps["item"],
  activeAnchor: CodeAnchor | null | undefined,
  activeSide: DiffSelectionSide,
  isDraggingSelection: boolean,
  highlightedAnchor: CodeAnchor | null | undefined,
): RowVisualSnapshot {
  if (item.kind === "split-row") {
    const activeFileMatch = activeAnchor?.file_path === item.file.path;
    const selectionLineNo = activeFileMatch
      ? resolveRowLineNumberForSide(item.row, activeSide)
      : null;
    const selState = activeFileMatch
      ? getLineSelectionState(item.file.path, selectionLineNo, activeAnchor)
      : { mode: "none" as DiffSelectionMode, isStart: false, isEnd: false };
    const highlightLineNo = resolveRowLineNumber(item.row);
    const isHighlighted = isLineInAnchor(item.file.path, highlightLineNo, highlightedAnchor);
    const showHighlightedBadge =
      isHighlighted &&
      highlightedAnchor !== null &&
      highlightedAnchor !== undefined &&
      highlightLineNo === highlightedAnchor.start_line;
    const rangeActionLabel =
      selState.mode === "range" &&
      selState.isEnd &&
      activeAnchor &&
      isMultiLineAnchor(activeAnchor) &&
      !isDraggingSelection
        ? `${formatAnchorLineRangeLabel(activeAnchor)} にコメント / AI質問`
        : undefined;
    return {
      mode: selState.mode,
      isStart: selState.isStart,
      isEnd: selState.isEnd,
      side: selState.mode !== "none" ? activeSide : undefined,
      rangeActionLabel,
      isHighlighted,
      showHighlightedBadge,
    };
  }

  if (item.kind === "unified-row") {
    const rowMatchesActiveSide =
      (item.side === "delete" && activeSide === "left") ||
      (item.side === "insert" && activeSide === "right") ||
      item.side === "context";
    const selectionLineNo = rowMatchesActiveSide
      ? activeSide === "left"
        ? item.lineNoOld
        : item.lineNoNew
      : null;
    const selState =
      activeAnchor && activeAnchor.file_path === item.file.path && rowMatchesActiveSide
        ? getLineSelectionState(item.file.path, selectionLineNo, activeAnchor)
        : { mode: "none" as DiffSelectionMode, isStart: false, isEnd: false };
    const highlightLineNo = resolveRowLineNumber(item.row, item.side);
    const isHighlighted = isLineInAnchor(item.file.path, highlightLineNo, highlightedAnchor);
    const showHighlightedBadge =
      isHighlighted &&
      highlightedAnchor !== null &&
      highlightedAnchor !== undefined &&
      highlightLineNo === highlightedAnchor.start_line &&
      (item.side !== "delete" || item.isLastRowOfSplit);
    const rangeActionLabel =
      selState.mode === "range" &&
      selState.isEnd &&
      activeAnchor &&
      isMultiLineAnchor(activeAnchor) &&
      !isDraggingSelection
        ? `${formatAnchorLineRangeLabel(activeAnchor)} にコメント / AI質問`
        : undefined;
    return {
      mode: selState.mode,
      isStart: selState.isStart,
      isEnd: selState.isEnd,
      side: selState.mode !== "none" ? activeSide : undefined,
      rangeActionLabel,
      isHighlighted,
      showHighlightedBadge,
    };
  }

  return {
    mode: "none",
    isStart: false,
    isEnd: false,
    side: undefined,
    rangeActionLabel: undefined,
    isHighlighted: false,
    showHighlightedBadge: false,
  };
}

function areVirtualizedDiffRowPropsEqual(
  prev: VirtualizedDiffRowProps,
  next: VirtualizedDiffRowProps,
): boolean {
  if (
    prev.item !== next.item ||
    prev.targetLabel !== next.targetLabel ||
    prev.wrapLines !== next.wrapLines ||
    prev.onSelectLine !== next.onSelectLine ||
    prev.onSelectUnifiedContextLine !== next.onSelectUnifiedContextLine ||
    prev.onStartInlineThread !== next.onStartInlineThread ||
    prev.onStartRangeInlineThread !== next.onStartRangeInlineThread ||
    prev.onLineGutterMouseDown !== next.onLineGutterMouseDown ||
    prev.onPlusDragStart !== next.onPlusDragStart ||
    prev.onSplitRowMouseEnter !== next.onSplitRowMouseEnter ||
    prev.onUnifiedRowMouseEnter !== next.onUnifiedRowMouseEnter ||
    prev.onExpandHunk !== next.onExpandHunk ||
    prev.renderInlineSlot !== next.renderInlineSlot ||
    prev.renderHunkAfterAnchorSlot !== next.renderHunkAfterAnchorSlot
  ) {
    return false;
  }

  if (prev.item.kind !== "split-row" && prev.item.kind !== "unified-row") {
    return true;
  }

  if (
    prev.activeAnchor === next.activeAnchor &&
    prev.activeSide === next.activeSide &&
    prev.isDraggingSelection === next.isDraggingSelection &&
    prev.highlightedAnchor === next.highlightedAnchor
  ) {
    return true;
  }

  const prevVis = resolveVirtualizedRowVisual(
    prev.item,
    prev.activeAnchor,
    prev.activeSide,
    prev.isDraggingSelection,
    prev.highlightedAnchor,
  );
  const nextVis = resolveVirtualizedRowVisual(
    next.item,
    next.activeAnchor,
    next.activeSide,
    next.isDraggingSelection,
    next.highlightedAnchor,
  );
  return (
    prevVis.mode === nextVis.mode &&
    prevVis.isStart === nextVis.isStart &&
    prevVis.isEnd === nextVis.isEnd &&
    prevVis.side === nextVis.side &&
    prevVis.rangeActionLabel === nextVis.rangeActionLabel &&
    prevVis.isHighlighted === nextVis.isHighlighted &&
    prevVis.showHighlightedBadge === nextVis.showHighlightedBadge
  );
}

const VirtualizedDiffRow = memo(function VirtualizedDiffRow({
  item,
  targetLabel,
  activeAnchor,
  activeSide,
  isDraggingSelection,
  highlightedAnchor,
  wrapLines,
  onSelectLine,
  onSelectUnifiedContextLine,
  onStartInlineThread,
  onStartRangeInlineThread,
  onLineGutterMouseDown,
  onPlusDragStart,
  onSplitRowMouseEnter,
  onUnifiedRowMouseEnter,
  onExpandHunk,
  renderInlineSlot,
  renderHunkAfterAnchorSlot,
}: VirtualizedDiffRowProps) {
  switch (item.kind) {
    case "file-header":
      return <FileStreamHeader file={item.file} targetLabel={targetLabel} />;

    case "split-row": {
      const vis = resolveVirtualizedRowVisual(
        item,
        activeAnchor,
        activeSide,
        isDraggingSelection,
        highlightedAnchor,
      );
      const hunkSlot = renderHunkAfterAnchorSlot?.(item.file.path, item.row) ?? null;
      const slot = renderInlineSlot?.(item.file.path, item.row) ?? null;

      return (
        <div>
          <SplitDiffRowView
            row={item.row}
            isSelected={vis.mode !== "none"}
            selectionMode={vis.mode}
            selectionSide={vis.side}
            isSelectionStart={vis.isStart}
            isSelectionEnd={vis.isEnd}
            isHighlighted={vis.isHighlighted}
            showHighlightedBadge={vis.showHighlightedBadge}
            rangeActionLabel={vis.rangeActionLabel}
            onRangeActionClick={onStartRangeInlineThread}
            wrapLines={wrapLines}
            onSelectLine={(e, clickedLine, side) =>
              onSelectLine(item.file.path, e, clickedLine, side)
            }
            onStartInlineThread={(targetLine, side) =>
              onStartInlineThread(item.file.path, targetLine, side)
            }
            onLineGutterMouseDown={(e, targetLine, side) =>
              onLineGutterMouseDown(item.file.path, e, targetLine, side)
            }
            onPlusDragStart={(e, targetLine, side) =>
              onPlusDragStart(item.file.path, e, targetLine, side)
            }
            onRowMouseEnter={() => onSplitRowMouseEnter(item.file.path, item.row)}
          />
          {(hunkSlot || slot) && (
            <div data-diff-inline-slot="true">
              {hunkSlot}
              {slot}
            </div>
          )}
        </div>
      );
    }

    case "unified-row": {
      const vis = resolveVirtualizedRowVisual(
        item,
        activeAnchor,
        activeSide,
        isDraggingSelection,
        highlightedAnchor,
      );
      const hunkSlot = item.isLastRowOfSplit
        ? (renderHunkAfterAnchorSlot?.(item.file.path, item.row) ?? null)
        : null;
      const slot = item.isLastRowOfSplit
        ? (renderInlineSlot?.(item.file.path, item.row) ?? null)
        : null;

      return (
        <div>
          <UnifiedDiffRowView
            side={item.side}
            lineNoOld={item.lineNoOld}
            lineNoNew={item.lineNoNew}
            marker={item.marker}
            text={item.text}
            tokens={item.tokens}
            isSelected={vis.mode !== "none"}
            selectionMode={vis.mode}
            selectionSide={vis.side}
            isSelectionStart={vis.isStart}
            isSelectionEnd={vis.isEnd}
            isHighlighted={vis.isHighlighted}
            showHighlightedBadge={vis.showHighlightedBadge}
            rangeActionLabel={vis.rangeActionLabel}
            onRangeActionClick={onStartRangeInlineThread}
            wrapLines={wrapLines}
            onSelectLine={(e, clickedLine, side) => {
              if (item.side === "context") {
                onSelectUnifiedContextLine(item.file.path, e, item.lineNoOld, item.lineNoNew);
                return;
              }
              onSelectLine(item.file.path, e, clickedLine, side);
            }}
            onStartInlineThread={(targetLine, side) =>
              onStartInlineThread(item.file.path, targetLine, side)
            }
            onLineGutterMouseDown={(e, targetLine, side) =>
              onLineGutterMouseDown(item.file.path, e, targetLine, side)
            }
            onPlusDragStart={(e, targetLine, side) =>
              onPlusDragStart(item.file.path, e, targetLine, side)
            }
            onRowMouseEnter={() =>
              onUnifiedRowMouseEnter(item.file.path, item.side, item.lineNoOld, item.lineNoNew)
            }
          />
          {(hunkSlot || slot) && (
            <div data-diff-inline-slot="true">
              {hunkSlot}
              {slot}
            </div>
          )}
        </div>
      );
    }

    case "collapsed-hunk":
      return (
        <button
          type="button"
          onClick={() => onExpandHunk(item.hunkId)}
          className="flex h-[28px] w-full items-center justify-center gap-1.5 border-y border-[var(--gb-border)]/60 bg-[var(--gb-surface)]/70 font-mono text-[11px] text-[var(--gb-primary)] hover:bg-[var(--gb-elevated)]"
        >
          <UnfoldVertical className="h-3.5 w-3.5" />
          <span>Show {item.hiddenCount} unchanged lines</span>
        </button>
      );

    case "binary-notice":
      return (
        <div className="flex h-[56px] items-center justify-center border-b border-[var(--gb-border)]/40 bg-[var(--gb-surface)]/40 px-4 font-mono text-xs text-[var(--gb-muted)]">
          Binary file ({item.file.status}) — text diff is not shown
        </div>
      );

    case "empty-file-notice":
      return (
        <div className="flex h-[56px] items-center justify-center border-b border-[var(--gb-border)]/40 bg-[var(--gb-surface)]/40 px-4 font-mono text-xs text-[var(--gb-muted)]">
          Empty file (0 lines)
        </div>
      );
  }
}, areVirtualizedDiffRowPropsEqual);

interface EmptyDiffPlaceholderProps {
  title: string;
  description: string;
  onBackToGraph: () => void;
}

function EmptyDiffPlaceholder({ title, description, onBackToGraph }: EmptyDiffPlaceholderProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-[var(--gb-teal)]">
        <FileCode2 className="h-6 w-6" />
      </div>
      <div className="max-w-lg space-y-2">
        <h2 className="text-base font-semibold text-[var(--gb-fg)]">{title}</h2>
        <p className="text-xs text-[var(--gb-muted)]">{description}</p>
      </div>
      <button
        type="button"
        onClick={onBackToGraph}
        className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-4 py-2 text-xs font-medium text-[var(--gb-fg)] hover:bg-[var(--gb-elevated)]"
      >
        <span>← Graph 画面へ戻る</span>
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
