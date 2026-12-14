import { useVirtualizer } from "@tanstack/react-virtual";
import { Tag } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import type { CommitNode, RefItem } from "../../generated/bindings";
import {
  buildVerticalGraphLayout,
  formatRelativeTime,
  getCommitDisplayRefs,
  getLaneColor,
  getVerticalRowHeight,
  hasStackedRefPills,
  sliceVerticalRowRefs,
} from "./graphLayout";
import { type GraphReturnState, useGraphViewport } from "./graphReturn";
import type { GraphRangeSelection } from "./types";

interface VerticalGraphViewProps {
  viewport?: GraphReturnState["viewport"];
  commits: CommitNode[];
  selectedCommitOid: string | null;
  scrollRequest: { oid: string; nonce: number } | null;
  hasMore: boolean;
  loadingMore: boolean;
  rangeSelection?: GraphRangeSelection | null;
  rangeAnchorOid?: string | null;
  onSelectCommit: (commit: CommitNode, options?: { shiftKey?: boolean }) => void;
  onLoadMore: () => void;
}

function renderRefPill(refItem: RefItem, fallbackLane: number) {
  const color = getLaneColor(refItem.lane_hint ?? fallbackLane);

  if (refItem.kind === "tag") {
    return (
      <span
        key={refItem.name}
        title={refItem.short_name}
        className="inline-flex max-w-[155px] shrink-0 items-center gap-1 overflow-hidden rounded border border-[var(--gb-amber)]/40 bg-[var(--gb-amber)]/15 px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none text-[#fcd34d]"
      >
        <Tag className="h-2.5 w-2.5 shrink-0" />
        <span className="truncate">{refItem.short_name}</span>
      </span>
    );
  }

  return (
    <span
      key={refItem.name}
      title={refItem.short_name}
      className="inline-block max-w-[155px] shrink-0 truncate rounded border px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none"
      style={{
        borderColor: `${color}66`,
        backgroundColor: `${color}24`,
        color: "#e6edf3",
      }}
    >
      {refItem.short_name}
    </span>
  );
}

export function VerticalGraphView({
  viewport,
  commits,
  selectedCommitOid,
  scrollRequest,
  hasMore,
  loadingMore,
  rangeSelection = null,
  rangeAnchorOid = null,
  onSelectCommit,
  onLoadMore,
}: VerticalGraphViewProps) {
  const layout = useMemo(() => buildVerticalGraphLayout(commits), [commits]);
  const rangeOidSet = useMemo(
    () => new Set(rangeSelection?.commitOidsInRange ?? []),
    [rangeSelection],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const initial = useGraphViewport(
    scrollRef,
    "vertical",
    viewport,
    selectedCommitOid ? layout.nodeByOid[selectedCommitOid] : undefined,
  );
  const virtualizer = useVirtualizer({
    initialOffset: () => scrollRef.current?.scrollTop ?? initial?.top ?? 0,
    count: commits.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => getVerticalRowHeight(commits[index]),
    overscan: 6,
    initialRect: { width: 960, height: 640 },
  });

  useEffect(() => {
    if (!scrollRequest) return;
    const index = commits.findIndex((c) => c.oid === scrollRequest.oid);
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: "center" });
    }
  }, [scrollRequest, commits, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const visibleStartY = virtualItems.length > 0 ? Math.max(0, virtualItems[0].start - 240) : 0;
  const visibleEndY =
    virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].end + 240 : layout.totalHeight;

  const svgTop = Math.max(0, Math.floor(visibleStartY));
  const svgBottom = Math.min(layout.totalHeight, Math.ceil(visibleEndY));
  const svgHeight = Math.max(1, svgBottom - svgTop);

  const visibleEdges = useMemo(
    () =>
      layout.edges.filter((edge) => {
        const minY = Math.min(edge.fromY, edge.toY);
        const maxY = Math.max(edge.fromY, edge.toY);
        return maxY >= visibleStartY && minY <= visibleEndY;
      }),
    [layout.edges, visibleStartY, visibleEndY],
  );

  const graphColumnWidth = layout.svgWidth + 76;
  const minTableWidth = Math.max(540, graphColumnWidth + 320);

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-x-auto overflow-y-hidden bg-[var(--gb-bg)]">
      <div className="flex min-h-0 flex-1 flex-col" style={{ minWidth: minTableWidth }}>
        {/* Table Header */}
        <div className="flex h-8 shrink-0 items-center border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/80 px-3 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
          <div style={{ width: graphColumnWidth }} className="shrink-0">
            GRAPH
          </div>
          <div className="min-w-0 flex-1 pr-3">COMMIT MESSAGE</div>
          <div className="hidden w-28 shrink-0 pr-2 sm:block">AUTHOR</div>
          <div className="hidden w-20 shrink-0 pr-2 md:block">TIME</div>
          <div className="w-24 shrink-0 text-right">CHANGES</div>
        </div>

        {/* Virtualized Rows + Synchronized SVG Graph */}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          {commits.length === 0 ? (
            <div className="flex h-full items-center justify-center p-8 text-xs text-[var(--gb-muted)]">
              表示するコミットがありません。
            </div>
          ) : (
            <div className="relative w-full" style={{ height: layout.totalHeight }}>
              {/* Multi-lane Cubic Bezier SVG Overlay (viewport windowed to avoid huge backing textures) */}
              <svg
                aria-hidden="true"
                width={layout.svgWidth}
                height={svgHeight}
                viewBox={`0 ${svgTop} ${layout.svgWidth} ${svgHeight}`}
                style={{ top: svgTop }}
                className="pointer-events-none absolute left-3 z-10"
              >
                {visibleEdges.map((edge) => (
                  <path
                    key={edge.id}
                    d={edge.path}
                    fill="none"
                    stroke={edge.color}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeDasharray={edge.isTruncatedStub ? "3 3" : undefined}
                    opacity={edge.isTruncatedStub ? 0.55 : 0.9}
                  />
                ))}

                {virtualItems.map((item) => {
                  const commit = commits[item.index];
                  if (!commit) return null;
                  const node = layout.nodeByOid[commit.oid];
                  if (!node) return null;
                  const isSelected = commit.oid === selectedCommitOid;
                  const isBase = rangeSelection?.baseOid === commit.oid;
                  const isHeadEnd = rangeSelection?.headOid === commit.oid;
                  const isAnchor = rangeAnchorOid === commit.oid;
                  const isInRange = rangeOidSet.has(commit.oid);
                  const isReleaseRange = rangeSelection?.scenario === "release_notes";
                  const rangeStroke = isReleaseRange ? "#f59e0b" : "#14b8a6";

                  return (
                    <g key={node.oid}>
                      {(isBase || isHeadEnd || isAnchor || isInRange) && (
                        <circle
                          cx={node.x}
                          cy={node.y}
                          r={isBase || isHeadEnd || isAnchor ? 9 : 7.5}
                          fill={isInRange ? rangeStroke : "none"}
                          fillOpacity={isInRange ? 0.22 : 0}
                          stroke={rangeStroke}
                          strokeWidth={isBase || isHeadEnd || isAnchor ? 2 : 1.2}
                          opacity={0.95}
                        />
                      )}
                      {node.isHead && (
                        <circle cx={node.x} cy={node.y} r={9.5} fill={node.color} opacity={0.26} />
                      )}
                      {isSelected && !node.isHead && (
                        <circle cx={node.x} cy={node.y} r={8} fill="#3b82f6" opacity={0.28} />
                      )}
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.isHead ? 5.2 : isSelected ? 4.8 : 4.2}
                        fill={node.isHead ? "#e6edf3" : node.isMerge ? "#0f1117" : node.color}
                        stroke={
                          node.isHead
                            ? node.color
                            : isSelected
                              ? "#e6edf3"
                              : node.isMerge
                                ? node.color
                                : "#0f1117"
                        }
                        strokeWidth={node.isHead || node.isMerge ? 2.2 : 1.8}
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Commit Rows */}
              {virtualItems.map((item) => {
                const commit = commits[item.index];
                if (!commit) return null;
                const isSelected = commit.oid === selectedCommitOid;
                const isBase = rangeSelection?.baseOid === commit.oid;
                const isHeadEnd = rangeSelection?.headOid === commit.oid;
                const isAnchor = rangeAnchorOid === commit.oid;
                const isInRange = rangeOidSet.has(commit.oid);
                const isReleaseRange = rangeSelection?.scenario === "release_notes";
                const displayRefs = getCommitDisplayRefs(commit);
                const isHead = displayRefs.some((r) => r.is_head);
                const stacked = hasStackedRefPills(commit);
                const { visibleRefs, overflowRefs } = sliceVerticalRowRefs(
                  displayRefs,
                  isHead,
                  stacked,
                );

                const rangeBadges = (isBase || isAnchor || isHeadEnd) && (
                  <>
                    {(isBase || isAnchor) && (
                      <span
                        data-testid="graph-range-badge-from"
                        className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold leading-none ${
                          isReleaseRange
                            ? "border-[var(--gb-amber)]/65 bg-[var(--gb-amber)]/20 text-[#fde68a]"
                            : "border-[var(--gb-teal)]/65 bg-[var(--gb-teal)]/20 text-[var(--gb-teal)]"
                        }`}
                      >
                        FROM
                      </span>
                    )}
                    {isHeadEnd && (
                      <span
                        data-testid="graph-range-badge-to"
                        className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[9.5px] font-bold leading-none ${
                          isReleaseRange
                            ? "border-[var(--gb-amber)]/65 bg-[var(--gb-amber)]/25 text-[#fef3c7]"
                            : "border-[var(--gb-primary)]/65 bg-[var(--gb-primary)]/25 text-white"
                        }`}
                      >
                        TO
                      </span>
                    )}
                  </>
                );

                const rowHighlightClass = isSelected
                  ? "bg-[#3b82f6]/15 ring-1 ring-inset ring-[#3b82f6]/55"
                  : isBase || isHeadEnd || isAnchor
                    ? isReleaseRange
                      ? "bg-[var(--gb-amber)]/12 ring-1 ring-inset ring-[var(--gb-amber)]/45"
                      : "bg-[var(--gb-teal)]/12 ring-1 ring-inset ring-[var(--gb-teal)]/45"
                    : isInRange
                      ? isReleaseRange
                        ? "bg-[var(--gb-amber)]/7 hover:bg-[var(--gb-amber)]/12"
                        : "bg-[var(--gb-teal)]/7 hover:bg-[var(--gb-teal)]/12"
                      : "hover:bg-[var(--gb-surface)]/75";

                return (
                  <button
                    key={commit.oid}
                    type="button"
                    onClick={(e) => onSelectCommit(commit, { shiftKey: e.shiftKey })}
                    style={{
                      height: item.size,
                      transform: `translateY(${item.start}px)`,
                    }}
                    aria-pressed={isSelected}
                    className={`absolute top-0 left-0 flex w-full min-w-0 items-center overflow-hidden border-b border-[var(--gb-border)]/45 px-3 text-left transition-colors ${rowHighlightClass}`}
                  >
                    {/* Graph spacer + short OID */}
                    <div
                      style={{ width: graphColumnWidth }}
                      className="flex shrink-0 items-center justify-end pr-3"
                    >
                      <span className="font-mono text-[11.5px] text-[var(--gb-muted)]">
                        {commit.short_oid}
                      </span>
                    </div>

                    {/* Commit Message + Ref Pills */}
                    <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 overflow-hidden pr-3">
                      {stacked ? (
                        <>
                          <div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden">
                            {rangeBadges}
                            {isHead && (
                              <span className="inline-flex shrink-0 items-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-[var(--gb-fg)]">
                                HEAD
                              </span>
                            )}
                            {visibleRefs.map((refItem) => renderRefPill(refItem, commit.lane))}
                            {overflowRefs.length > 0 && (
                              <span
                                data-testid="ref-overflow-badge"
                                title={overflowRefs.map((r) => r.short_name).join(", ")}
                                className="inline-flex shrink-0 items-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-[var(--gb-muted)]"
                              >
                                +{overflowRefs.length}
                              </span>
                            )}
                          </div>
                          <span
                            title={commit.message_subject}
                            className={`min-w-0 truncate text-[12.5px] ${
                              isSelected || isHead
                                ? "font-semibold text-[var(--gb-fg)]"
                                : "text-[var(--gb-fg)]/90"
                            }`}
                          >
                            {commit.message_subject}
                          </span>
                        </>
                      ) : (
                        <div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden">
                          {rangeBadges}
                          {visibleRefs.map((refItem) => renderRefPill(refItem, commit.lane))}
                          {overflowRefs.length > 0 && (
                            <span
                              data-testid="ref-overflow-badge"
                              title={overflowRefs.map((r) => r.short_name).join(", ")}
                              className="inline-flex shrink-0 items-center rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-[var(--gb-muted)]"
                            >
                              +{overflowRefs.length}
                            </span>
                          )}
                          <span
                            title={commit.message_subject}
                            className={`min-w-0 flex-1 truncate text-[12.5px] ${
                              isSelected
                                ? "font-semibold text-[var(--gb-fg)]"
                                : "text-[var(--gb-fg)]/90"
                            }`}
                          >
                            {commit.message_subject}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* Author */}
                    <div className="hidden w-28 shrink-0 truncate pr-2 text-xs text-[var(--gb-muted)] sm:block">
                      {commit.author_name}
                    </div>

                    {/* Relative Time */}
                    <div
                      title={commit.committed_at}
                      className="hidden w-20 shrink-0 truncate pr-2 text-xs text-[var(--gb-muted)] md:block"
                    >
                      {formatRelativeTime(commit.committed_at)}
                    </div>

                    {/* Diff Changes (+add -del) */}
                    <div className="flex w-24 shrink-0 items-center justify-end gap-1.5 font-mono text-xs">
                      {commit.additions === 0 && commit.deletions === 0 ? (
                        <span className="text-[var(--gb-muted)]">—</span>
                      ) : (
                        <>
                          <span className="text-[var(--gb-success)]">+{commit.additions}</span>
                          <span className="text-[var(--gb-error)]">-{commit.deletions}</span>
                        </>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {hasMore && (
            <div className="flex justify-center border-t border-[var(--gb-border)]/50 py-3">
              <button
                type="button"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-4 py-1.5 text-xs font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-60"
              >
                {loadingMore ? "読み込み中..." : "さらに過去のコミットを読み込む (+500)"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
