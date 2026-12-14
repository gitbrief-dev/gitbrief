import { GitCompareArrows, GitPullRequest, Loader2, Sparkles, Tag, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  CommitDetail,
  CommitNode,
  DiffTarget,
  GhContextItem,
  RangeDetail,
  RefItem,
} from "../../generated/bindings";
import {
  buildHorizontalGraphLayout,
  computeHorizontalVisibleRange,
  getCommitDisplayRefs,
  selectVisibleHorizontalInlineBadgeOids,
  selectVisibleHorizontalTopRefBadgeOids,
} from "./graphLayout";
import { type GraphReturnState, useGraphViewport } from "./graphReturn";
import type {
  CompareRangeTarget,
  GraphBriefingContext,
  GraphRangeSelection,
  LinkedCommitPr,
} from "./types";

interface HorizontalGraphViewProps {
  viewport?: GraphReturnState["viewport"];
  commits: CommitNode[];
  refs: RefItem[];
  selectedCommitOid: string | null;
  headCommitOid?: string | null;
  scrollRequest: { oid: string; nonce: number } | null;
  commitDetail: CommitDetail | null;
  detailLoading: boolean;
  compareMode: boolean;
  compareTarget: CompareRangeTarget | null;
  rangeSelection?: GraphRangeSelection | null;
  rangeAnchorOid?: string | null;
  rangeDetail: RangeDetail | null;
  rangeLoading: boolean;
  linkedPr?: LinkedCommitPr | null;
  onOpenLinkedPr?: (pr: GhContextItem) => void;
  onSelectCommit: (commit: CommitNode, options?: { shiftKey?: boolean }) => void;
  onClearSelection?: () => void;
  onSelectRangeToHead?: (commitOid: string) => void;
  onToggleCompare: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
  onBriefMe?: (target?: DiffTarget, context?: GraphBriefingContext) => void;
}

const STICKY_LANE_COL_WIDTH = 208;
const RULER_HEIGHT = 38;
const HORIZONTAL_OVERSCAN_X = 280;
const DEFAULT_VIEWPORT_WIDTH = 960;

export function HorizontalGraphView({
  viewport,
  commits,
  refs,
  selectedCommitOid,
  headCommitOid = null,
  scrollRequest,
  commitDetail,
  detailLoading,
  compareMode,
  compareTarget,
  rangeSelection = null,
  rangeAnchorOid = null,
  rangeDetail,
  rangeLoading,
  linkedPr = null,
  onOpenLinkedPr,
  onSelectCommit,
  onClearSelection,
  onSelectRangeToHead,
  onToggleCompare,
  onOpenDiff,
  onBriefMe,
}: HorizontalGraphViewProps) {
  const rafRef = useRef<number | null>(null);
  const [cardDismissedForOid, setCardDismissedForOid] = useState<string | null>(null);
  const [hoveredOid, setHoveredOid] = useState<string | null>(null);

  const [viewportWidth, setViewportWidth] = useState<number>(DEFAULT_VIEWPORT_WIDTH);

  const layout = useMemo(() => buildHorizontalGraphLayout(commits, refs), [commits, refs]);

  const selectedNode = selectedCommitOid ? (layout.nodeByOid[selectedCommitOid] ?? null) : null;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const initial = useGraphViewport(
    scrollContainerRef,
    "horizontal",
    viewport,
    selectedNode ?? undefined,
    STICKY_LANE_COL_WIDTH,
    RULER_HEIGHT,
  );
  const lastFirstOidRef = useRef<string | null>(layout.nodes[0]?.commit.oid ?? null);
  // Do not re-center a selection whose previous position has already been restored.
  const lastScrolledKeyRef = useRef<string | null>(
    initial ? (selectedNode ? `sel:${selectedNode.commit.oid}` : "restored") : null,
  );
  const [scrollLeft, setScrollLeft] = useState(initial?.left ?? 0);
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!initial || !container) return;
    setScrollLeft(container.scrollLeft);
  }, [initial]);
  const resolvedHeadOid = useMemo(
    () => headCommitOid ?? layout.nodes.find((n) => n.isHead)?.commit.oid ?? null,
    [headCommitOid, layout.nodes],
  );
  const rangeOidSet = useMemo(
    () => new Set(rangeSelection?.commitOidsInRange ?? []),
    [rangeSelection],
  );

  const visibleInlineBadgeOids = useMemo(
    () =>
      selectVisibleHorizontalInlineBadgeOids(
        layout.nodes,
        selectedNode?.commit.oid ?? null,
        hoveredOid,
      ),
    [layout.nodes, selectedNode?.commit.oid, hoveredOid],
  );

  const visibleTopRefBadgeOids = useMemo(
    () =>
      selectVisibleHorizontalTopRefBadgeOids(
        layout.nodes,
        selectedNode?.commit.oid ?? null,
        hoveredOid,
      ),
    [layout.nodes, selectedNode?.commit.oid, hoveredOid],
  );

  // Track horizontal viewport width with ResizeObserver for culling
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const updateWidth = () => {
      if (container.clientWidth > 0) {
        setViewportWidth(container.clientWidth);
      }
    };
    updateWidth();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const nextLeft = container.scrollLeft;
    if (typeof requestAnimationFrame !== "function") {
      setScrollLeft(nextLeft);
      return;
    }
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const latestLeft = scrollContainerRef.current?.scrollLeft ?? nextLeft;
      setScrollLeft((prev) => (Math.abs(latestLeft - prev) >= 64 ? latestLeft : prev));
    });
  }, []);

  // Center horizontal scroll on requested/selected node, or scroll right-end (HEAD) on initial mount
  useEffect(() => {
    const firstOid = layout.nodes[0]?.commit.oid ?? null;
    if (lastFirstOidRef.current !== firstOid) {
      lastFirstOidRef.current = firstOid;
      if (!selectedNode && !scrollRequest) {
        lastScrolledKeyRef.current = null;
      }
    }

    if (scrollRequest) {
      setCardDismissedForOid(null);
    }
    const container = scrollContainerRef.current;
    if (!container) return;

    const visibleGraphWidth = Math.max(200, container.clientWidth - STICKY_LANE_COL_WIDTH);

    if (scrollRequest) {
      const node = layout.nodeByOid[scrollRequest.oid];
      if (!node) return;
      const key = `req:${scrollRequest.nonce}`;
      if (lastScrolledKeyRef.current === key) return;
      lastScrolledKeyRef.current = key;
      const targetLeft = Math.max(0, node.x - visibleGraphWidth * 0.6);
      setScrollLeft(targetLeft);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ left: targetLeft, behavior: "smooth" });
      }
      return;
    }

    if (selectedNode) {
      const key = `sel:${selectedNode.commit.oid}`;
      if (lastScrolledKeyRef.current === key) return;
      lastScrolledKeyRef.current = key;
      const targetLeft = Math.max(0, selectedNode.x - visibleGraphWidth * 0.6);
      setScrollLeft(targetLeft);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ left: targetLeft, behavior: "smooth" });
      }
      return;
    }

    if (lastScrolledKeyRef.current === null) {
      const headOrLast =
        layout.nodes.find((n) => n.isHead) ?? layout.nodes[layout.nodes.length - 1];
      if (!headOrLast) return;
      lastScrolledKeyRef.current = `init:${headOrLast.commit.oid}`;
      const targetLeft = Math.max(0, headOrLast.x - visibleGraphWidth * 0.6);
      setScrollLeft(targetLeft);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ left: targetLeft, behavior: "auto" });
      }
    }
  }, [scrollRequest, layout.nodeByOid, layout.nodes, selectedNode]);

  const visibleRange = useMemo(
    () =>
      computeHorizontalVisibleRange(
        scrollLeft,
        viewportWidth,
        STICKY_LANE_COL_WIDTH,
        HORIZONTAL_OVERSCAN_X,
      ),
    [scrollLeft, viewportWidth],
  );

  const visibleNodes = useMemo(
    () =>
      layout.nodes.filter(
        (node) =>
          (node.x >= visibleRange.startX && node.x <= visibleRange.endX) ||
          node.commit.oid === selectedNode?.commit.oid ||
          node.commit.oid === rangeSelection?.baseOid ||
          node.commit.oid === rangeSelection?.headOid ||
          node.commit.oid === rangeAnchorOid,
      ),
    [
      layout.nodes,
      visibleRange,
      selectedNode?.commit.oid,
      rangeSelection?.baseOid,
      rangeSelection?.headOid,
      rangeAnchorOid,
    ],
  );

  const visibleEdges = useMemo(
    () =>
      layout.edges.filter(
        (edge) => edge.maxX >= visibleRange.startX && edge.minX <= visibleRange.endX,
      ),
    [layout.edges, visibleRange],
  );

  const visibleDateTicks = useMemo(
    () =>
      layout.dateTicks.filter(
        (tick) => tick.x >= visibleRange.startX - 80 && tick.x <= visibleRange.endX + 80,
      ),
    [layout.dateTicks, visibleRange],
  );

  const svgLeft = Math.max(0, Math.floor(visibleRange.startX));
  const svgRight = Math.min(layout.canvasWidth, Math.ceil(visibleRange.endX));
  const svgWidth = Math.max(1, svgRight - svgLeft);

  if (commits.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[var(--gb-bg)] p-8 text-xs text-[var(--gb-muted)]">
        表示するコミットがありません。
      </div>
    );
  }

  const activeLane = selectedNode?.lane ?? null;
  const showFloatingCard =
    selectedNode !== null &&
    rangeSelection === null &&
    cardDismissedForOid !== selectedNode.commit.oid;
  const isReleaseRange = rangeSelection?.scenario === "release_notes";
  const rangeAccentHex = isReleaseRange ? "#f59e0b" : "#14b8a6";

  const activeModules = compareMode ? (rangeDetail?.modules ?? []) : (commitDetail?.modules ?? []);
  const activeAdditions = compareMode
    ? (rangeDetail?.additions ?? selectedNode?.commit.additions ?? 0)
    : (selectedNode?.commit.additions ?? 0);
  const activeDeletions = compareMode
    ? (rangeDetail?.deletions ?? selectedNode?.commit.deletions ?? 0)
    : (selectedNode?.commit.deletions ?? 0);
  const activeFilesCount = compareMode
    ? (rangeDetail?.changed_files_count ??
      activeModules.reduce((acc, m) => acc + m.files.length, 0))
    : (commitDetail?.commit.changed_files_count ?? selectedNode?.commit.changed_files_count ?? 0);

  const moduleSummaryText = activeModules
    .slice(0, 3)
    .map((m) => `${m.module_path} (${m.files.length})`)
    .join(", ");

  const cardWidth = 420;
  const cardLeft = selectedNode
    ? Math.max(16, Math.min(layout.canvasWidth - cardWidth - 16, selectedNode.x - cardWidth + 24))
    : 16;
  const cardTop = selectedNode ? Math.min(layout.canvasHeight - 156, selectedNode.y + 52) : 120;

  const handleOpenDiffClick = () => {
    if (compareMode && compareTarget) {
      onOpenDiff({
        kind: "range",
        base_oid: compareTarget.baseOid,
        head_oid: compareTarget.headOid,
      });
      return;
    }
    if (selectedNode) {
      onOpenDiff({ kind: "commit", oid: selectedNode.commit.oid });
      return;
    }
    onOpenDiff();
  };

  return (
    <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--gb-bg)]">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="relative flex min-w-0 flex-1 overflow-auto bg-[var(--gb-bg)]"
      >
        <div
          className="relative flex flex-col"
          style={{
            minWidth: STICKY_LANE_COL_WIDTH + layout.canvasWidth,
            minHeight: RULER_HEIGHT + layout.canvasHeight,
          }}
        >
          {/* Top Sticky Date Ruler */}
          <div
            className="sticky top-0 z-40 flex shrink-0 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/98"
            style={{ height: RULER_HEIGHT }}
          >
            <div
              style={{ width: STICKY_LANE_COL_WIDTH }}
              className="sticky left-0 z-50 flex shrink-0 items-center border-r border-[var(--gb-border)]/60 bg-[var(--gb-surface)] px-3 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--gb-muted)]"
            >
              BRANCH LANES
            </div>

            <div
              className="relative shrink-0 overflow-hidden"
              style={{ width: layout.canvasWidth }}
            >
              {visibleDateTicks.map((tick) => (
                <div
                  key={tick.key}
                  style={{ left: tick.x }}
                  className="absolute top-0 flex h-full -translate-x-1/2 items-center whitespace-nowrap font-mono text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  {tick.label}
                </div>
              ))}
            </div>
          </div>

          {/* Swimlanes + Horizontal Network Graph */}
          <div className="relative flex flex-1">
            {/* Sticky Left Branch Lane Pills */}
            <div
              style={{
                width: STICKY_LANE_COL_WIDTH,
                height: layout.canvasHeight,
              }}
              className="sticky left-0 z-30 shrink-0 border-r border-[var(--gb-border)]/60 bg-[var(--gb-bg)]"
            >
              {layout.lanes.map((laneHeader) => {
                const isLaneActive = activeLane === laneHeader.lane;
                return (
                  <div
                    key={laneHeader.lane}
                    style={{
                      top: layout.topPadding + laneHeader.lane * layout.laneRowHeight,
                      height: layout.laneRowHeight,
                    }}
                    className={`absolute left-0 flex w-full items-center px-3 transition-colors ${
                      isLaneActive ? "bg-[var(--gb-elevated)]/65" : ""
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        if (!laneHeader.targetOid) return;
                        const targetNode = layout.nodeByOid[laneHeader.targetOid];
                        if (targetNode) {
                          setCardDismissedForOid(null);
                          onSelectCommit(targetNode.commit, { shiftKey: e.shiftKey });
                        }
                      }}
                      className="flex w-full min-w-0 items-center gap-2 rounded-md text-left hover:opacity-90"
                      title={laneHeader.label}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: laneHeader.color }}
                      />
                      <span
                        className="min-w-0 flex-1 truncate rounded-md border px-2 py-0.5 font-mono text-[11.5px] font-medium"
                        style={{
                          borderColor: `${laneHeader.color}66`,
                          backgroundColor: `${laneHeader.color}26`,
                          color: "#e6edf3",
                        }}
                      >
                        {laneHeader.label}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Graph Canvas */}
            <div
              className="relative shrink-0"
              style={{
                width: layout.canvasWidth,
                height: layout.canvasHeight,
              }}
            >
              {/* Background clear button when a commit or range is selected */}
              {(selectedNode !== null || rangeSelection !== null) && onClearSelection && (
                <button
                  type="button"
                  aria-label="選択を解除"
                  onClick={() => {
                    setCardDismissedForOid(null);
                    onClearSelection();
                  }}
                  className="absolute inset-0 z-0 cursor-default bg-transparent outline-none"
                />
              )}

              {/* Active Swimlane Highlight Band (only mounted for the active lane) */}
              {activeLane !== null && (
                <div
                  style={{
                    top: layout.topPadding + activeLane * layout.laneRowHeight + 8,
                    height: layout.laneRowHeight - 16,
                    left: svgLeft,
                    width: svgWidth,
                  }}
                  className="pointer-events-none absolute rounded-r-lg bg-[var(--gb-elevated)]/45"
                />
              )}

              {/* Vertical Date Gridlines */}
              {visibleDateTicks.map((tick) => (
                <div
                  key={`grid-${tick.key}`}
                  style={{ left: tick.x }}
                  className="pointer-events-none absolute top-0 bottom-0 w-px bg-[var(--gb-border)]/45"
                />
              ))}

              {/* Horizontal Bezier Edges & Node Circles SVG (viewport culled) */}
              <svg
                aria-hidden="true"
                width={svgWidth}
                height={layout.canvasHeight}
                viewBox={`${svgLeft} 0 ${svgWidth} ${layout.canvasHeight}`}
                style={{ left: svgLeft, top: 0 }}
                className="pointer-events-none absolute"
              >
                {visibleEdges.map((edge) => {
                  const isRangeEdge =
                    rangeSelection !== null &&
                    rangeOidSet.has(edge.toOid) &&
                    (rangeOidSet.has(edge.fromOid) || edge.fromOid === rangeSelection.baseOid);
                  return (
                    <path
                      key={edge.id}
                      d={edge.path}
                      fill="none"
                      stroke={isRangeEdge ? rangeAccentHex : edge.color}
                      strokeWidth={isRangeEdge ? 3.5 : 2.5}
                      strokeLinecap="round"
                      opacity={isRangeEdge ? 1 : 0.92}
                    />
                  );
                })}

                {/* Connector line from selected node to floating detail card */}
                {showFloatingCard && selectedNode && (
                  <line
                    x1={selectedNode.x}
                    y1={selectedNode.y + 8}
                    x2={selectedNode.x}
                    y2={cardTop}
                    stroke={selectedNode.color}
                    strokeWidth={2}
                    opacity={0.85}
                  />
                )}

                {visibleNodes.map((node) => {
                  const oid = node.commit.oid;
                  const isSelected = selectedNode?.commit.oid === oid;
                  const isBase = rangeSelection?.baseOid === oid;
                  const isHeadEnd = rangeSelection?.headOid === oid;
                  const isAnchor = rangeAnchorOid === oid;
                  const isInRange = rangeOidSet.has(oid);
                  const isEndpoint = isBase || isHeadEnd || isAnchor;
                  return (
                    <g key={oid}>
                      {(isSelected || isInRange || isEndpoint) && (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={isEndpoint ? 13 : isSelected ? 11 : 9.5}
                          fill={isInRange || isEndpoint ? rangeAccentHex : node.color}
                          opacity={0.28}
                        />
                      )}
                      {isEndpoint && (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={10.5}
                          fill="none"
                          stroke={rangeAccentHex}
                          strokeWidth={2}
                          opacity={0.95}
                        />
                      )}
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.isHead ? 7 : isSelected || isEndpoint ? 6 : 5}
                        fill={node.isHead ? "#e6edf3" : node.isMerge ? "#0f1117" : node.color}
                        stroke={
                          isSelected
                            ? "#e6edf3"
                            : isEndpoint || isInRange
                              ? rangeAccentHex
                              : node.color
                        }
                        strokeWidth={node.isHead || isSelected || isEndpoint ? 2.5 : 2}
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Interactive Node Hit Targets + Ref / Commit Badges (viewport culled) */}
              {visibleNodes.map((node) => {
                const { commit } = node;
                const isSelected = selectedNode?.commit.oid === commit.oid;
                const isBase = rangeSelection?.baseOid === commit.oid;
                const isHeadEnd = rangeSelection?.headOid === commit.oid;
                const isAnchor = rangeAnchorOid === commit.oid;
                const isInRange = rangeOidSet.has(commit.oid);
                const hasRangeEndpointBadge = isBase || isHeadEnd || isAnchor;
                const isHovered = hoveredOid === commit.oid;
                const displayRefs = getCommitDisplayRefs(commit);
                const tags = displayRefs.filter((r) => r.kind === "tag");
                const branches = displayRefs.filter((r) => r.kind === "local_branch" && !r.is_head);
                const showTopRefBadge = visibleTopRefBadgeOids.has(commit.oid);
                const showTipInline = visibleInlineBadgeOids.has(commit.oid);
                const isForegroundBadge =
                  node.isHead ||
                  isSelected ||
                  isHovered ||
                  hasRangeEndpointBadge ||
                  branches.length > 0;
                const badgeZClass = isForegroundBadge ? "z-20" : "z-10";

                return (
                  <div key={`overlay-${commit.oid}`}>
                    {/* Range Node Highlight Background Ring */}
                    {(isInRange || hasRangeEndpointBadge) && (
                      <div
                        style={{ left: node.x - 12, top: node.y - 12 }}
                        className={`pointer-events-none absolute z-10 h-6 w-6 rounded-full border ${
                          isReleaseRange
                            ? "border-[var(--gb-amber)]/75 bg-[var(--gb-amber)]/15"
                            : "border-[var(--gb-teal)]/75 bg-[var(--gb-teal)]/15"
                        }`}
                      />
                    )}

                    {/* Range Endpoint Badge (FROM / TO) below commit circle to avoid overlapping top ref pills */}
                    {hasRangeEndpointBadge && (
                      <div
                        style={{ left: node.x, top: node.y + 13 }}
                        className="pointer-events-none absolute z-20 flex -translate-x-1/2 items-center gap-1"
                      >
                        {(isBase || isAnchor) && (
                          <span
                            data-testid="graph-range-badge-from"
                            className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wider shadow ${
                              isReleaseRange
                                ? "border-[var(--gb-amber)]/75 bg-[var(--gb-surface)]/95 text-[#fde68a]"
                                : "border-[var(--gb-teal)]/75 bg-[var(--gb-surface)]/95 text-[#99f6e4]"
                            }`}
                          >
                            FROM
                          </span>
                        )}
                        {isHeadEnd && (
                          <span
                            data-testid="graph-range-badge-to"
                            className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold tracking-wider shadow ${
                              isReleaseRange
                                ? "border-[var(--gb-amber)]/80 bg-[var(--gb-surface)]/95 text-[#fef3c7]"
                                : "border-[var(--gb-primary)]/80 bg-[var(--gb-surface)]/95 text-white"
                            }`}
                          >
                            TO
                          </span>
                        )}
                      </div>
                    )}

                    {/* Top Ref Badges (HEAD, tags, main) */}
                    {showTopRefBadge &&
                      (node.isHead ||
                        tags.length > 0 ||
                        (branches.length > 0 && commit.lane === 0)) && (
                        <div
                          style={{ left: node.x, top: node.y - 34 }}
                          className={`pointer-events-none absolute flex -translate-x-1/2 items-center gap-1 ${badgeZClass}`}
                        >
                          {node.isHead && (
                            <span className="shrink-0 rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#e6edf3] shadow">
                              HEAD
                            </span>
                          )}
                          {branches
                            .filter(() => commit.lane === 0)
                            .slice(0, 1)
                            .map((b) => (
                              <span
                                key={b.name}
                                title={b.short_name}
                                className="inline-block max-w-[145px] shrink-0 truncate rounded bg-[var(--gb-primary)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-white shadow"
                              >
                                {b.short_name}
                              </span>
                            ))}
                          {showTopRefBadge &&
                            tags.slice(0, 1).map((tagRef) => (
                              <span
                                key={tagRef.name}
                                title={tagRef.short_name}
                                className="inline-flex max-w-[145px] shrink-0 items-center gap-1 overflow-hidden rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--gb-fg)] shadow"
                              >
                                <Tag className="h-2.5 w-2.5 shrink-0 text-[var(--gb-amber)]" />
                                <span className="truncate">{tagRef.short_name}</span>
                              </span>
                            ))}
                        </div>
                      )}

                    {/* Inline commit pill next to branch tip or HEAD */}
                    {node.isHead && (
                      <div
                        style={{ left: node.x - 16, top: node.y - 11 }}
                        className="pointer-events-none absolute z-20 -translate-x-full rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)]/95 px-2 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] shadow"
                      >
                        {commit.short_oid}
                      </div>
                    )}

                    {showTipInline && (
                      <div
                        style={{ left: node.x + 14, top: node.y - 12 }}
                        title={`${commit.short_oid} ${commit.message_subject}`}
                        className={`pointer-events-none absolute ${badgeZClass} max-w-[145px] truncate rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)]/95 px-2.5 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] shadow`}
                      >
                        <span className="text-[var(--gb-muted)]">{commit.short_oid}</span>{" "}
                        {commit.message_subject}
                      </div>
                    )}

                    {/* Accessible Node Button */}
                    <button
                      type="button"
                      onClick={(e) => {
                        setCardDismissedForOid(null);
                        onSelectCommit(commit, { shiftKey: e.shiftKey });
                      }}
                      onMouseEnter={() => setHoveredOid(commit.oid)}
                      onMouseLeave={() =>
                        setHoveredOid((prev) => (prev === commit.oid ? null : prev))
                      }
                      onFocus={() => setHoveredOid(commit.oid)}
                      onBlur={() => setHoveredOid((prev) => (prev === commit.oid ? null : prev))}
                      style={{ left: node.x - 14, top: node.y - 14 }}
                      aria-label={`${commit.short_oid} ${commit.message_subject}`}
                      aria-pressed={isSelected}
                      title={`${commit.short_oid} · ${commit.message_subject}`}
                      className="absolute z-20 h-7 w-7 cursor-pointer rounded-full bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-[var(--gb-primary)]"
                    />
                  </div>
                );
              })}

              {/* Floating Detail Card anchored to Selected Node */}
              {showFloatingCard && selectedNode && (
                <section
                  aria-label="選択コミット詳細カード"
                  style={{ left: cardLeft, top: cardTop, width: cardWidth }}
                  className="absolute z-30 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-3.5 shadow-2xl"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 text-[13px] font-semibold text-[var(--gb-fg)]">
                      <span className="font-mono text-[var(--gb-muted)]">
                        {selectedNode.commit.short_oid}
                      </span>{" "}
                      · {selectedNode.commit.message_subject}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setCardDismissedForOid(selectedNode.commit.oid);
                        onClearSelection?.();
                      }}
                      aria-label="詳細カードを閉じる"
                      className="shrink-0 rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--gb-muted)]">
                    {(detailLoading || (compareMode && rangeLoading)) && (
                      <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
                    )}
                    <span>{activeFilesCount} files changed</span>
                    <span>·</span>
                    <span className="font-mono text-[var(--gb-success)]">+{activeAdditions}</span>
                    <span className="font-mono text-[var(--gb-error)]">-{activeDeletions}</span>
                    {moduleSummaryText && (
                      <>
                        <span>·</span>
                        <span className="truncate font-mono text-[11px] text-[var(--gb-fg)]/85">
                          {moduleSummaryText}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleOpenDiffClick}
                      className="rounded-md bg-[var(--gb-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
                    >
                      Open Full Diff →
                    </button>
                    {!compareMode && linkedPr && onOpenLinkedPr && (
                      <button
                        type="button"
                        data-testid="horizontal-open-pr-btn"
                        onClick={() => onOpenLinkedPr(linkedPr.ghItem)}
                        className="flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/55 bg-[var(--gb-teal)]/20 px-3 py-1.5 text-xs font-semibold text-teal-100 hover:bg-[var(--gb-teal)]/30"
                      >
                        <GitPullRequest className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                        <span>PR #{linkedPr.number} を開く（原文・レビュー）</span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="horizontal-brief-me-btn"
                      disabled={!onBriefMe}
                      onClick={() => {
                        if (!onBriefMe) return;
                        if (compareMode && compareTarget) {
                          onBriefMe(
                            {
                              kind: "range",
                              base_oid: compareTarget.baseOid,
                              head_oid: compareTarget.headOid,
                            },
                            { scenario: "pr_review", linkedPr: null },
                          );
                        } else if (selectedNode) {
                          onBriefMe(
                            { kind: "commit", oid: selectedNode.commit.oid },
                            { scenario: "pr_review", linkedPr: linkedPr?.ghItem ?? null },
                          );
                        } else {
                          onBriefMe();
                        }
                      }}
                      title={
                        onBriefMe
                          ? "選択中のコミット／範囲を AI がレビュー説明します"
                          : "AI ブリーフィング接続準備中"
                      }
                      className={`flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-3 py-1.5 text-xs font-semibold text-[var(--gb-teal)] ${
                        onBriefMe ? "hover:bg-[var(--gb-teal)]/25" : "opacity-85"
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>
                        {!compareMode && linkedPr ? `Brief Me (#${linkedPr.number})` : "Brief Me"}
                      </span>
                    </button>
                    {onSelectRangeToHead &&
                      resolvedHeadOid &&
                      selectedNode.commit.oid !== resolvedHeadOid && (
                        <button
                          type="button"
                          data-testid="select-to-head-range-btn"
                          onClick={() => onSelectRangeToHead(selectedNode.commit.oid)}
                          title="このコミットから HEAD までの範囲を選択"
                          className="flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-2.5 py-1.5 text-xs font-semibold text-[var(--gb-teal)] hover:bg-[var(--gb-teal)]/25"
                        >
                          <GitCompareArrows className="h-3.5 w-3.5" />
                          <span>HEAD までを追う</span>
                        </button>
                      )}
                    {compareTarget && (
                      <button
                        type="button"
                        onClick={onToggleCompare}
                        aria-pressed={compareMode}
                        className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-mono text-[11px] font-medium transition-colors ${
                          compareMode
                            ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
                            : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)]/85 hover:border-[var(--gb-primary)]/60"
                        }`}
                      >
                        <GitCompareArrows className="h-3 w-3 text-[var(--gb-primary)]" />
                        <span>
                          Compare {compareTarget.baseLabel}..
                          {compareTarget.headLabel}
                        </span>
                      </button>
                    )}
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      </div>

      {!showFloatingCard && !rangeSelection && (
        <div
          data-testid="horizontal-graph-hint-bar"
          className="pointer-events-none absolute right-4 bottom-3 left-4 z-30 flex justify-center"
        >
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-[var(--gb-border)]/80 bg-[var(--gb-surface)]/95 px-3.5 py-1 text-[11px] text-[var(--gb-muted)] shadow-lg">
            <span>コミットをクリックで詳細 · Shift+クリックで2点間の範囲選択</span>
            {selectedNode && onClearSelection && (
              <button
                type="button"
                onClick={() => {
                  setCardDismissedForOid(null);
                  onClearSelection();
                }}
                aria-label="選択をクリア"
                className="rounded border border-[var(--gb-border)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] hover:bg-[var(--gb-elevated)]"
              >
                選択を解除
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
