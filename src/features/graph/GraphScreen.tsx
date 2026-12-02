import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CommitDetail,
  CommitNode,
  GraphSnapshot,
  RangeDetail,
  RefItem,
} from "../../generated/bindings";
import {
  fetchCommitDetail,
  fetchGraphSnapshot,
  fetchRangeDetail,
  formatGraphError,
  isTauriRuntime,
} from "./api";
import { CommitInspector } from "./CommitInspector";
import { isCommitHead, resolveCompareBaseTarget } from "./graphLayout";
import { HorizontalGraphView } from "./HorizontalGraphView";
import {
  buildPreviewCommitDetail,
  buildPreviewRangeDetail,
  PREVIEW_GRAPH_SNAPSHOT,
  PREVIEW_PR_ISSUES,
} from "./mockData";
import { RefsSidebar } from "./RefsSidebar";
import type { GraphScreenProps, SidebarSectionKey } from "./types";
import { VerticalGraphView } from "./VerticalGraphView";

export type { GraphScreenProps, TreeOrientation } from "./types";

const DEFAULT_SNAPSHOT_LIMIT = 500;

const INITIAL_COLLAPSED_SECTIONS: Record<SidebarSectionKey, boolean> = {
  local: false,
  remote: false,
  pr_issues: false,
  tags: false,
  stashes: true,
  worktrees: true,
};

export function GraphScreen({
  repo,
  orientation,
  sidebarOpen,
  onToggleSidebar,
  onOpenDiff,
  onBriefMe,
  prIssuesOverride,
  snapshotOverride,
  detailOverride,
  rangeDetailOverride,
}: GraphScreenProps) {
  const tauriActive = isTauriRuntime();
  const isLiveRepo = repo !== null && tauriActive && !snapshotOverride;

  const [snapshot, setSnapshot] = useState<GraphSnapshot>(
    () => snapshotOverride ?? PREVIEW_GRAPH_SNAPSHOT,
  );
  const [limit, setLimit] = useState<number>(DEFAULT_SNAPSHOT_LIMIT);
  const [snapshotLoading, setSnapshotLoading] = useState<boolean>(false);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [_reloadNonce, setReloadNonce] = useState<number>(0);

  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [collapsedSections, setCollapsedSections] = useState<Record<SidebarSectionKey, boolean>>(
    INITIAL_COLLAPSED_SECTIONS,
  );

  const [selectedCommitOid, setSelectedCommitOid] = useState<string | null>(() => {
    const initial = snapshotOverride ?? PREVIEW_GRAPH_SNAPSHOT;
    return initial.commits.find((c) => isCommitHead(c))?.oid ?? initial.commits[0]?.oid ?? null;
  });
  const [activeRefName, setActiveRefName] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<{
    oid: string;
    nonce: number;
  } | null>(null);

  const [detailCache, setDetailCache] = useState<Record<string, CommitDetail>>({});
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [rangeCache, setRangeCache] = useState<Record<string, RangeDetail>>({});
  const [rangeLoading, setRangeLoading] = useState<boolean>(false);
  const [rangeError, setRangeError] = useState<string | null>(null);

  // Reset limit and caches when repo changes
  useEffect(() => {
    setLimit(DEFAULT_SNAPSHOT_LIMIT);
    setDetailCache({});
    setRangeCache({});
    setCompareMode(false);
    setActiveRefName(null);
    setSnapshotError(null);
    setDetailError(null);
    setRangeError(null);
  }, []);

  // Sync snapshot from override, preview, or live Tauri command
  useEffect(() => {
    if (snapshotOverride) {
      setSnapshot(snapshotOverride);
      setSnapshotLoading(false);
      setSnapshotError(null);
      setSelectedCommitOid(
        snapshotOverride.commits.find((c) => isCommitHead(c))?.oid ??
          snapshotOverride.commits[0]?.oid ??
          null,
      );
      return;
    }

    if (!repo || !tauriActive) {
      const fallbackSnapshot = repo
        ? {
            ...PREVIEW_GRAPH_SNAPSHOT,
            repo,
          }
        : PREVIEW_GRAPH_SNAPSHOT;
      setSnapshot(fallbackSnapshot);
      setSnapshotLoading(false);
      setSnapshotError(null);
      setSelectedCommitOid((prev) =>
        prev && fallbackSnapshot.commits.some((c) => c.oid === prev)
          ? prev
          : (fallbackSnapshot.commits.find((c) => isCommitHead(c))?.oid ??
            fallbackSnapshot.commits[0]?.oid ??
            null),
      );
      return;
    }

    let cancelled = false;
    setSnapshotLoading(true);
    setSnapshotError(null);

    void fetchGraphSnapshot(repo.path, limit)
      .then((nextSnapshot) => {
        if (cancelled) return;
        setSnapshot(nextSnapshot);
        setSelectedCommitOid((prev) => {
          if (prev && nextSnapshot.commits.some((c) => c.oid === prev)) {
            return prev;
          }
          return (
            nextSnapshot.commits.find((c) => isCommitHead(c))?.oid ??
            nextSnapshot.commits[0]?.oid ??
            null
          );
        });
      })
      .catch((err) => {
        if (cancelled) return;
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
  }, [repo, tauriActive, snapshotOverride, limit]);

  const selectedCommit = useMemo(() => {
    if (!selectedCommitOid) return null;
    return (
      snapshot.commits.find((c) => c.oid === selectedCommitOid) ??
      detailCache[selectedCommitOid]?.commit ??
      null
    );
  }, [snapshot.commits, selectedCommitOid, detailCache]);

  const commitLaneByOid = useMemo(() => {
    const map: Record<string, number> = {};
    for (const commit of snapshot.commits) {
      map[commit.oid] = commit.lane;
    }
    return map;
  }, [snapshot.commits]);

  const compareTarget = useMemo(
    () => resolveCompareBaseTarget(snapshot.commits, snapshot.refs, selectedCommit),
    [snapshot.commits, snapshot.refs, selectedCommit],
  );

  // Fetch commit detail whenever selectedCommitOid changes
  useEffect(() => {
    if (detailOverride || !selectedCommitOid) return;
    if (detailCache[selectedCommitOid]) {
      setDetailError(null);
      return;
    }

    if (!isLiveRepo || !repo) {
      if (selectedCommit) {
        const previewDetail = buildPreviewCommitDetail(selectedCommit);
        setDetailCache((prev) => ({
          ...prev,
          [selectedCommitOid]: previewDetail,
        }));
      }
      return;
    }

    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);

    void fetchCommitDetail(repo.path, selectedCommitOid)
      .then((detail) => {
        if (cancelled) return;
        setDetailCache((prev) => ({
          ...prev,
          [selectedCommitOid]: detail,
        }));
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
  }, [detailOverride, selectedCommitOid, detailCache, isLiveRepo, repo, selectedCommit]);

  // Fetch range detail when Compare mode is enabled
  const rangeKey = compareTarget ? `${compareTarget.baseOid}..${compareTarget.headOid}` : null;

  useEffect(() => {
    if (rangeDetailOverride || !compareMode || !compareTarget || !rangeKey) {
      return;
    }
    if (rangeCache[rangeKey]) {
      setRangeError(null);
      return;
    }

    if (!isLiveRepo || !repo) {
      const previewRange = buildPreviewRangeDetail(compareTarget.baseOid, compareTarget.headOid);
      setRangeCache((prev) => ({
        ...prev,
        [rangeKey]: previewRange,
      }));
      return;
    }

    let cancelled = false;
    setRangeLoading(true);
    setRangeError(null);

    void fetchRangeDetail(repo.path, compareTarget.baseOid, compareTarget.headOid)
      .then((detail) => {
        if (cancelled) return;
        setRangeCache((prev) => ({
          ...prev,
          [rangeKey]: detail,
        }));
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
  }, [rangeDetailOverride, compareMode, compareTarget, rangeKey, rangeCache, isLiveRepo, repo]);

  const handleToggleSection = useCallback((section: SidebarSectionKey) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [section]: !prev[section],
    }));
  }, []);

  const handleSelectCommit = useCallback((commit: CommitNode) => {
    setSelectedCommitOid(commit.oid);
    setActiveRefName(null);
    setCompareMode(false);
    setInspectorOpen(true);
  }, []);

  const handleSelectRef = useCallback((refItem: RefItem) => {
    setActiveRefName(refItem.name);
    setSelectedCommitOid(refItem.target_oid);
    setCompareMode(false);
    setInspectorOpen(true);
    setScrollRequest((prev) => ({
      oid: refItem.target_oid,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  const handleOpenWorkingTreeDiff = useCallback(() => {
    onOpenDiff({ kind: "working_tree" });
  }, [onOpenDiff]);

  const activeCommitDetail =
    detailOverride ?? (selectedCommitOid ? (detailCache[selectedCommitOid] ?? null) : null);

  const activeRangeDetail =
    rangeDetailOverride ?? (rangeKey ? (rangeCache[rangeKey] ?? null) : null);

  const isDirty = snapshot.repo.is_dirty || Boolean(repo?.is_dirty);
  const prIssues = prIssuesOverride ?? (isLiveRepo || snapshotOverride ? [] : PREVIEW_PR_ISSUES);
  const isPreviewBannerVisible = !isLiveRepo && !snapshotOverride;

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
        prIssues={prIssues}
        collapsedSections={collapsedSections}
        onToggleSection={handleToggleSection}
        onSelectRef={handleSelectRef}
        onOpenWorkingTreeDiff={handleOpenWorkingTreeDiff}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {isPreviewBannerVisible && (
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/70 px-3 py-1 text-[11px] text-[var(--gb-muted)]">
            <span>
              プレビューデータ表示中（{snapshot.repo.name}）— Tauri
              デスクトップ起動時に実リポジトリの履歴を読み込みます
            </span>
            <span className="font-mono text-[10.5px] text-[var(--gb-teal)]">PREVIEW</span>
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

        {snapshotLoading && snapshot.commits.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-[var(--gb-bg)] text-xs text-[var(--gb-muted)]">
            <Loader2 className="h-5 w-5 animate-spin text-[var(--gb-primary)]" />
            <span>コミットグラフを読み込んでいます...</span>
          </div>
        ) : orientation === "vertical" ? (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <VerticalGraphView
              commits={snapshot.commits}
              selectedCommitOid={selectedCommitOid}
              scrollRequest={scrollRequest}
              hasMore={snapshot.has_more}
              loadingMore={snapshotLoading}
              onSelectCommit={handleSelectCommit}
              onLoadMore={() => setLimit((prev) => prev + 500)}
            />
            <CommitInspector
              open={inspectorOpen}
              onToggleOpen={() => setInspectorOpen((prev) => !prev)}
              selectedCommit={selectedCommit}
              commitDetail={activeCommitDetail}
              detailLoading={detailLoading}
              detailError={detailError}
              compareMode={compareMode}
              compareTarget={compareTarget}
              rangeDetail={activeRangeDetail}
              rangeLoading={rangeLoading}
              rangeError={rangeError}
              onToggleCompare={() => setCompareMode((prev) => !prev)}
              onOpenDiff={onOpenDiff}
              onBriefMe={onBriefMe}
            />
          </div>
        ) : (
          <HorizontalGraphView
            commits={snapshot.commits}
            refs={snapshot.refs}
            selectedCommitOid={selectedCommitOid}
            scrollRequest={scrollRequest}
            commitDetail={activeCommitDetail}
            detailLoading={detailLoading}
            compareMode={compareMode}
            compareTarget={compareTarget}
            rangeDetail={activeRangeDetail}
            rangeLoading={rangeLoading}
            onSelectCommit={handleSelectCommit}
            onToggleCompare={() => setCompareMode((prev) => !prev)}
            onOpenDiff={onOpenDiff}
            onBriefMe={onBriefMe}
          />
        )}
      </div>
    </div>
  );
}
