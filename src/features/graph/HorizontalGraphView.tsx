import { GitCompareArrows, Loader2, Sparkles, Tag, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CommitDetail,
  CommitNode,
  DiffTarget,
  RangeDetail,
  RefItem,
} from "../../generated/bindings";
import { buildHorizontalGraphLayout } from "./graphLayout";
import type { CompareRangeTarget } from "./types";

interface HorizontalGraphViewProps {
  commits: CommitNode[];
  refs: RefItem[];
  selectedCommitOid: string | null;
  scrollRequest: { oid: string; nonce: number } | null;
  commitDetail: CommitDetail | null;
  detailLoading: boolean;
  compareMode: boolean;
  compareTarget: CompareRangeTarget | null;
  rangeDetail: RangeDetail | null;
  rangeLoading: boolean;
  onSelectCommit: (commit: CommitNode) => void;
  onToggleCompare: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
}

const STICKY_LANE_COL_WIDTH = 208;
const RULER_HEIGHT = 38;

export function HorizontalGraphView({
  commits,
  refs,
  selectedCommitOid,
  scrollRequest,
  commitDetail,
  detailLoading,
  compareMode,
  compareTarget,
  rangeDetail,
  rangeLoading,
  onSelectCommit,
  onToggleCompare,
  onOpenDiff,
}: HorizontalGraphViewProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [cardDismissedForOid, setCardDismissedForOid] = useState<string | null>(null);

  const layout = useMemo(() => buildHorizontalGraphLayout(commits, refs), [commits, refs]);

  const selectedNode =
    (selectedCommitOid ? layout.nodeByOid[selectedCommitOid] : undefined) ??
    layout.nodes.find((n) => n.isHead) ??
    layout.nodes[layout.nodes.length - 1] ??
    null;

  // Center horizontal scroll on selected node when requested or initially mounted
  useEffect(() => {
    if (scrollRequest) {
      setCardDismissedForOid(null);
    }
    const container = scrollContainerRef.current;
    if (!container) return;
    const targetOid = scrollRequest?.oid ?? selectedNode?.commit.oid;
    if (!targetOid) return;
    const node = layout.nodeByOid[targetOid];
    if (!node) return;
    if (typeof container.scrollTo === "function") {
      const targetLeft = Math.max(
        0,
        node.x - Math.max(200, (container.clientWidth - STICKY_LANE_COL_WIDTH) * 0.6),
      );
      container.scrollTo({ left: targetLeft, behavior: "smooth" });
    }
  }, [scrollRequest, layout.nodeByOid, selectedNode?.commit.oid]);

  if (commits.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center bg-[var(--gb-bg)] p-8 text-xs text-[var(--gb-muted)]">
        表示するコミットがありません。
      </div>
    );
  }

  const activeLane = selectedNode?.lane ?? null;
  const showFloatingCard = selectedNode !== null && cardDismissedForOid !== selectedNode.commit.oid;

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
    <div
      ref={scrollContainerRef}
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
          className="sticky top-0 z-30 flex shrink-0 border-b border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/95 backdrop-blur-sm"
          style={{ height: RULER_HEIGHT }}
        >
          <div
            style={{ width: STICKY_LANE_COL_WIDTH }}
            className="sticky left-0 z-40 flex shrink-0 items-center border-r border-[var(--gb-border)]/60 bg-[var(--gb-surface)]/95 px-3 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--gb-muted)]"
          >
            BRANCH LANES
          </div>

          <div className="relative shrink-0" style={{ width: layout.canvasWidth }}>
            {layout.dateTicks.map((tick) => (
              <div
                key={tick.key}
                style={{ left: tick.x }}
                className="absolute top-0 flex h-full -translate-x-1/2 items-center font-mono text-[11px] font-medium text-[var(--gb-muted)]"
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
            className="sticky left-0 z-20 shrink-0 border-r border-[var(--gb-border)]/60 bg-[var(--gb-bg)]/95 backdrop-blur-sm"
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
                    onClick={() => {
                      if (!laneHeader.targetOid) return;
                      const targetNode = layout.nodeByOid[laneHeader.targetOid];
                      if (targetNode) {
                        setCardDismissedForOid(null);
                        onSelectCommit(targetNode.commit);
                      }
                    }}
                    className="flex max-w-full items-center gap-2 rounded-md text-left hover:opacity-90"
                    title={laneHeader.label}
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: laneHeader.color }}
                    />
                    <span
                      className="truncate rounded-md border px-2 py-0.5 font-mono text-[11.5px] font-medium"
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
            {/* Active Swimlane Highlight Band */}
            {layout.lanes.map((laneHeader) => {
              const isLaneActive = activeLane === laneHeader.lane;
              return (
                <div
                  key={`band-${laneHeader.lane}`}
                  style={{
                    top: layout.topPadding + laneHeader.lane * layout.laneRowHeight + 8,
                    height: layout.laneRowHeight - 16,
                  }}
                  className={`pointer-events-none absolute right-4 left-0 rounded-r-lg transition-colors ${
                    isLaneActive ? "bg-[var(--gb-elevated)]/45" : ""
                  }`}
                />
              );
            })}

            {/* Vertical Date Gridlines */}
            {layout.dateTicks.map((tick) => (
              <div
                key={`grid-${tick.key}`}
                style={{ left: tick.x }}
                className="pointer-events-none absolute top-0 bottom-0 w-px bg-[var(--gb-border)]/45"
              />
            ))}

            {/* Horizontal Bezier Edges & Node Circles SVG */}
            <svg
              aria-hidden="true"
              width={layout.canvasWidth}
              height={layout.canvasHeight}
              className="pointer-events-none absolute inset-0"
            >
              <defs>
                <filter id="gb-node-glow" x="-50%" y="-50%" width="200%" height="200%">
                  <feGaussianBlur stdDeviation="4" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {layout.edges.map((edge) => (
                <path
                  key={edge.id}
                  d={edge.path}
                  fill="none"
                  stroke={edge.color}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  opacity={0.92}
                />
              ))}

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

              {layout.nodes.map((node) => {
                const isSelected = selectedNode?.commit.oid === node.commit.oid;
                return (
                  <g key={node.commit.oid}>
                    {(node.isHead || isSelected) && (
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.isHead ? 13 : 10}
                        fill={node.color}
                        opacity={0.28}
                        filter="url(#gb-node-glow)"
                      />
                    )}
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={node.isHead ? 7 : isSelected ? 6 : 5}
                      fill={node.isHead ? "#e6edf3" : node.isMerge ? "#0f1117" : node.color}
                      stroke={node.isHead ? node.color : isSelected ? "#e6edf3" : node.color}
                      strokeWidth={node.isHead || isSelected ? 2.5 : 2}
                    />
                  </g>
                );
              })}
            </svg>

            {/* Interactive Node Hit Targets + Ref / Commit Badges */}
            {layout.nodes.map((node) => {
              const { commit } = node;
              const isSelected = selectedNode?.commit.oid === commit.oid;
              const tags = commit.refs.filter((r) => r.kind === "tag");
              const branches = commit.refs.filter((r) => r.kind === "local_branch" && !r.is_head);
              const showTipInline =
                !node.isHead && (branches.length > 0 || isSelected) && commit.lane > 0;

              return (
                <div key={`overlay-${commit.oid}`}>
                  {/* Top Ref Badges (HEAD, tags, main) */}
                  {(node.isHead ||
                    tags.length > 0 ||
                    (branches.length > 0 && commit.lane === 0)) && (
                    <div
                      style={{ left: node.x, top: node.y - 34 }}
                      className="pointer-events-none absolute flex -translate-x-1/2 items-center gap-1"
                    >
                      {node.isHead && (
                        <span className="rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#e6edf3] shadow">
                          HEAD
                        </span>
                      )}
                      {branches
                        .filter(() => commit.lane === 0)
                        .slice(0, 1)
                        .map((b) => (
                          <span
                            key={b.name}
                            className="rounded bg-[var(--gb-primary)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-white shadow"
                          >
                            {b.short_name}
                          </span>
                        ))}
                      {tags.slice(0, 1).map((tagRef) => (
                        <span
                          key={tagRef.name}
                          className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--gb-fg)] shadow"
                        >
                          <Tag className="h-2.5 w-2.5 text-[var(--gb-amber)]" />
                          {tagRef.short_name}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Inline commit pill next to branch tip or HEAD */}
                  {node.isHead && (
                    <div
                      style={{ left: node.x - 16, top: node.y - 11 }}
                      className="pointer-events-none absolute -translate-x-full rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)]/95 px-2 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] shadow"
                    >
                      {commit.short_oid}
                    </div>
                  )}

                  {showTipInline && (
                    <div
                      style={{ left: node.x + 14, top: node.y - 12 }}
                      className="pointer-events-none absolute max-w-[210px] truncate rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)]/95 px-2.5 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] shadow"
                    >
                      <span className="text-[var(--gb-muted)]">{commit.short_oid}</span>{" "}
                      {commit.message_subject}
                    </div>
                  )}

                  {/* Accessible Node Button */}
                  <button
                    type="button"
                    onClick={() => {
                      setCardDismissedForOid(null);
                      onSelectCommit(commit);
                    }}
                    style={{ left: node.x - 14, top: node.y - 14 }}
                    aria-label={`${commit.short_oid} ${commit.message_subject}`}
                    aria-pressed={isSelected}
                    title={`${commit.short_oid} · ${commit.message_subject}`}
                    className="absolute h-7 w-7 cursor-pointer rounded-full bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-[var(--gb-primary)]"
                  />
                </div>
              );
            })}

            {/* Floating Detail Card anchored to Selected Node */}
            {showFloatingCard && selectedNode && (
              <section
                aria-label="選択コミット詳細カード"
                style={{ left: cardLeft, top: cardTop, width: cardWidth }}
                className="absolute z-20 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 p-3.5 shadow-2xl backdrop-blur-md"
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
                    onClick={() => setCardDismissedForOid(selectedNode.commit.oid)}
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
                  <button
                    type="button"
                    disabled
                    title="Phase 2 で AI レビュー説明生成（Brief Me）を接続します"
                    className="flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-3 py-1.5 text-xs font-semibold text-[var(--gb-teal)] opacity-85"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Brief Me</span>
                  </button>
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
  );
}
