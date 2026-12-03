import type {
  BriefingGranularity,
  CommitDetail,
  CommitNode,
  GhContextItem,
  RefItem,
  WorktreeStatusEntry,
} from "../../generated/bindings";
import type {
  CompareRangeTarget,
  GraphBriefingContext,
  GraphRangeSelection,
  GroupedRefs,
  HorizontalDateTick,
  HorizontalEdge,
  HorizontalLaneHeader,
  HorizontalLayout,
  HorizontalNode,
  LinkedCommitPr,
  PrIssueItem,
  VerticalEdge,
  VerticalLayout,
  VerticalNodePosition,
} from "./types";

export type { GraphBriefingContext, GraphRangeSelection, LinkedCommitPr } from "./types";

export const LANE_COLORS = [
  "#3b82f6", // lane 0: primary blue
  "#14b8a6", // lane 1: teal
  "#a855f7", // lane 2: purple
  "#f59e0b", // lane 3: amber
  "#06b6d4", // lane 4: cyan
  "#ec4899", // lane 5: pink
  "#22c55e", // lane 6: green
  "#f97316", // lane 7: orange
] as const;

export const VERTICAL_LANE_SPACING = 16;
export const VERTICAL_GRAPH_LEFT_PAD = 14;
export const VERTICAL_MIN_SVG_WIDTH = 76;
export const VERTICAL_MAX_PILLS_STACKED = 3;
export const VERTICAL_MAX_PILLS_INLINE = 2;

export const HORIZONTAL_TOP_PADDING = 44;
export const HORIZONTAL_LANE_ROW_HEIGHT = 82;
export const HORIZONTAL_CONTENT_LEFT_PAD = 40;
export const HORIZONTAL_CONTENT_RIGHT_PAD = 120;
export const HORIZONTAL_MIN_NODE_GAP_X = 64;
export const HORIZONTAL_MIN_DATE_TICK_GAP_X = 96;
export const HORIZONTAL_MIN_TIME_TICK_GAP_X = 160;
export const HORIZONTAL_INLINE_BADGE_MIN_GAP_X = 165;
export const HORIZONTAL_REF_BADGE_MIN_GAP_X = 160;

const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function getLaneColor(lane: number): string {
  const safeIndex = Math.abs(Math.floor(lane)) % LANE_COLORS.length;
  return LANE_COLORS[safeIndex];
}

export function isCommitHead(commit: CommitNode): boolean {
  return commit.refs.some((refItem) => refItem.is_head);
}

/**
 * Return refs suitable for inline pill display on commit rows/nodes.
 * Worktrees and stashes are shown exclusively in the REPOS & REFS sidebar.
 */
export function getCommitDisplayRefs(commit: CommitNode): RefItem[] {
  return commit.refs.filter((refItem) => refItem.kind !== "worktree" && refItem.kind !== "stash");
}

export function hasStackedRefPills(commit: CommitNode): boolean {
  const displayRefs = getCommitDisplayRefs(commit);
  if (displayRefs.length === 0) return false;
  if (displayRefs.length > 1) return true;
  const first = displayRefs[0];
  return first.is_head || first.kind === "local_branch" || first.kind === "remote_branch";
}

export function getVerticalRowHeight(commit: CommitNode): number {
  return hasStackedRefPills(commit) ? 54 : 42;
}

/**
 * Slices commit display refs for a single vertical graph row so pills stay within
 * the fixed row budget and excess refs collapse into a `+N` badge.
 */
export function sliceVerticalRowRefs(
  displayRefs: readonly RefItem[],
  isHead: boolean,
  stacked: boolean,
): { visibleRefs: RefItem[]; overflowRefs: RefItem[] } {
  const filtered = displayRefs.filter((r) => r.kind !== "remote_branch" || displayRefs.length <= 2);
  const pool = filtered.length > 0 ? filtered : [...displayRefs];
  const maxPills = stacked
    ? isHead
      ? VERTICAL_MAX_PILLS_STACKED - 1
      : VERTICAL_MAX_PILLS_STACKED
    : VERTICAL_MAX_PILLS_INLINE;
  return {
    visibleRefs: pool.slice(0, maxPills),
    overflowRefs: pool.slice(maxPills),
  };
}

export function formatRelativeTime(isoString: string, nowMs: number = Date.now()): string {
  const timestamp = Date.parse(isoString);
  if (Number.isNaN(timestamp)) {
    return isoString;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}mo ago`;
  return `${Math.floor(diffMonth / 12)}y ago`;
}

export function formatShortDateLabel(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const month = MONTH_ABBR[date.getUTCMonth()];
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${month} ${day}`;
}

export function formatShortDateTimeLabel(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const month = MONTH_ABBR[date.getUTCMonth()];
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${month} ${day} ${hours}:${minutes}`;
}

export function groupRefsByKind(refs: RefItem[]): GroupedRefs {
  const grouped: GroupedRefs = {
    local: [],
    remote: [],
    tags: [],
    stashes: [],
    worktrees: [],
  };
  for (const refItem of refs) {
    switch (refItem.kind) {
      case "local_branch":
        grouped.local.push(refItem);
        break;
      case "remote_branch":
        grouped.remote.push(refItem);
        break;
      case "tag":
        grouped.tags.push(refItem);
        break;
      case "stash":
        grouped.stashes.push(refItem);
        break;
      case "worktree":
        grouped.worktrees.push(refItem);
        break;
    }
  }
  return grouped;
}

export function buildVerticalBezierPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  childLane: number,
  parentLane: number,
  isFirstParent: boolean,
): string {
  if (x1 === x2) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }
  const dy = Math.abs(y2 - y1);
  const bend = Math.min(26, Math.max(12, dy * 0.6));

  if (isFirstParent && childLane > parentLane) {
    // Side branch runs down its own lane until just above parent, then merges smoothly into parent lane.
    const curveStartY = y2 >= y1 ? y2 - bend : y2 + bend;
    const cp1Y = y2 >= y1 ? y2 - bend * 0.35 : y2 + bend * 0.35;
    const cp2Y = y2 >= y1 ? y2 - bend * 0.65 : y2 + bend * 0.65;
    return `M ${x1} ${y1} L ${x1} ${curveStartY} C ${x1} ${cp1Y}, ${x2} ${cp2Y}, ${x2} ${y2}`;
  }

  // Fork / merge edge curves immediately out to target lane, then descends vertically.
  const curveEndY = y2 >= y1 ? y1 + bend : y1 - bend;
  const cp1Y = y2 >= y1 ? y1 + bend * 0.65 : y1 - bend * 0.65;
  const cp2Y = y2 >= y1 ? y1 + bend * 0.35 : y1 - bend * 0.35;
  return `M ${x1} ${y1} C ${x1} ${cp1Y}, ${x2} ${cp2Y}, ${x2} ${curveEndY} L ${x2} ${y2}`;
}

export function buildVerticalGraphLayout(commits: CommitNode[]): VerticalLayout {
  let maxLane = 0;
  for (const commit of commits) {
    if (commit.lane > maxLane) {
      maxLane = commit.lane;
    }
  }

  const svgWidth = Math.max(
    VERTICAL_MIN_SVG_WIDTH,
    VERTICAL_GRAPH_LEFT_PAD * 2 + maxLane * VERTICAL_LANE_SPACING,
  );

  const nodes: VerticalNodePosition[] = [];
  const nodeByOid: Record<string, VerticalNodePosition> = {};
  let currentY = 0;

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    const rowHeight = getVerticalRowHeight(commit);
    const x = VERTICAL_GRAPH_LEFT_PAD + commit.lane * VERTICAL_LANE_SPACING;
    const y = currentY + rowHeight / 2;
    const node: VerticalNodePosition = {
      oid: commit.oid,
      index: i,
      lane: commit.lane,
      x,
      y,
      rowTop: currentY,
      rowHeight,
      color: getLaneColor(commit.lane),
      isHead: isCommitHead(commit),
      isMerge: commit.parent_oids.length > 1,
    };
    nodes.push(node);
    nodeByOid[commit.oid] = node;
    currentY += rowHeight;
  }

  const totalHeight = currentY;
  const edges: VerticalEdge[] = [];

  for (const commit of commits) {
    const fromNode = nodeByOid[commit.oid];
    if (!fromNode) continue;

    commit.parent_oids.forEach((parentOid, parentIdx) => {
      const toNode = nodeByOid[parentOid];
      if (toNode) {
        const edgeColor =
          parentIdx === 0
            ? fromNode.lane >= toNode.lane
              ? fromNode.color
              : toNode.color
            : toNode.color;

        edges.push({
          id: `${commit.oid}->${parentOid}`,
          fromOid: commit.oid,
          toOid: parentOid,
          fromX: fromNode.x,
          fromY: fromNode.y,
          toX: toNode.x,
          toY: toNode.y,
          path: buildVerticalBezierPath(
            fromNode.x,
            fromNode.y,
            toNode.x,
            toNode.y,
            fromNode.lane,
            toNode.lane,
            parentIdx === 0,
          ),
          color: edgeColor,
          isTruncatedStub: false,
        });
      } else {
        const stubEndY = Math.min(totalHeight, fromNode.y + 30);
        edges.push({
          id: `${commit.oid}->stub-${parentOid}`,
          fromOid: commit.oid,
          toOid: parentOid,
          fromX: fromNode.x,
          fromY: fromNode.y,
          toX: fromNode.x,
          toY: stubEndY,
          path: `M ${fromNode.x} ${fromNode.y} L ${fromNode.x} ${stubEndY}`,
          color: fromNode.color,
          isTruncatedStub: true,
        });
      }
    });
  }

  return {
    nodes,
    nodeByOid,
    edges,
    svgWidth,
    totalHeight,
    maxLane,
  };
}

class MinHeap<T> {
  private readonly items: T[] = [];
  private readonly compare: (a: T, b: T) => number;

  constructor(compare: (a: T, b: T) => number) {
    this.compare = compare;
  }

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
    this.bubbleUp(this.items.length - 1);
  }

  pop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(index: number): void {
    let idx = index;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      if (this.compare(this.items[idx], this.items[parentIdx]) >= 0) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[parentIdx];
      this.items[parentIdx] = tmp;
      idx = parentIdx;
    }
  }

  private sinkDown(index: number): void {
    let idx = index;
    const length = this.items.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < length && this.compare(this.items[left], this.items[smallest]) < 0) {
        smallest = left;
      }
      if (right < length && this.compare(this.items[right], this.items[smallest]) < 0) {
        smallest = right;
      }
      if (smallest === idx) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[smallest];
      this.items[smallest] = tmp;
      idx = smallest;
    }
  }
}

export function orderCommitsChronologically(commits: CommitNode[]): CommitNode[] {
  if (commits.length <= 1) return [...commits];

  const byOid = new Map<string, CommitNode>();
  const timestampByOid = new Map<string, number>();
  const originalOrder = new Map<string, number>();

  for (let idx = 0; idx < commits.length; idx += 1) {
    const commit = commits[idx];
    byOid.set(commit.oid, commit);
    timestampByOid.set(commit.oid, Date.parse(commit.committed_at));
    originalOrder.set(commit.oid, commits.length - 1 - idx);
  }

  const childrenMap = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const commit of commits) {
    inDegree.set(commit.oid, 0);
    childrenMap.set(commit.oid, []);
  }

  for (const commit of commits) {
    let degree = 0;
    for (const parentOid of commit.parent_oids) {
      if (byOid.has(parentOid)) {
        degree += 1;
        childrenMap.get(parentOid)?.push(commit.oid);
      }
    }
    inDegree.set(commit.oid, degree);
  }

  const heap = new MinHeap<string>((aOid, bOid) => {
    const tA = timestampByOid.get(aOid) ?? Number.NaN;
    const tB = timestampByOid.get(bOid) ?? Number.NaN;
    if (!Number.isNaN(tA) && !Number.isNaN(tB) && tA !== tB) {
      return tA - tB;
    }
    return (originalOrder.get(aOid) ?? 0) - (originalOrder.get(bOid) ?? 0);
  });

  for (const [oid, deg] of inDegree.entries()) {
    if (deg === 0) heap.push(oid);
  }

  const ordered: CommitNode[] = [];
  while (heap.size > 0) {
    const currentOid = heap.pop();
    if (!currentOid) break;
    const current = byOid.get(currentOid);
    if (current) {
      ordered.push(current);
    }
    for (const childOid of childrenMap.get(currentOid) ?? []) {
      const nextDeg = (inDegree.get(childOid) ?? 0) - 1;
      inDegree.set(childOid, nextDeg);
      if (nextDeg === 0) {
        heap.push(childOid);
      }
    }
  }

  // Fallback for unexpected cycles in malformed data
  if (ordered.length < commits.length) {
    const seen = new Set(ordered.map((c) => c.oid));
    for (let i = commits.length - 1; i >= 0; i -= 1) {
      if (!seen.has(commits[i].oid)) {
        ordered.push(commits[i]);
      }
    }
  }

  return ordered;
}

export function buildHorizontalBezierPath(
  px: number,
  py: number,
  cx: number,
  cy: number,
  parentLane: number,
  childLane: number,
): string {
  if (py === cy) {
    return `M ${px} ${py} L ${cx} ${cy}`;
  }
  const dx = Math.max(16, cx - px);
  const bend = Math.min(84, dx * 0.65);

  if (childLane > parentLane) {
    // Branching down from parent lane into child lane
    return `M ${px} ${py} C ${px + bend * 0.55} ${py}, ${px + bend * 0.45} ${cy}, ${px + bend} ${cy} L ${cx} ${cy}`;
  }

  // Merging back up into target lane
  return `M ${px} ${py} L ${cx - bend} ${py} C ${cx - bend * 0.45} ${py}, ${cx - bend * 0.55} ${cy}, ${cx} ${cy}`;
}

export function buildHorizontalGraphLayout(
  commits: CommitNode[],
  refs: RefItem[],
): HorizontalLayout {
  const ordered = orderCommitsChronologically(commits);

  let maxLane = 0;
  for (const commit of ordered) {
    if (commit.lane > maxLane) maxLane = commit.lane;
  }

  const xByOid = new Map<string, number>();
  const nodes: HorizontalNode[] = [];
  const nodeByOid: Record<string, HorizontalNode> = {};

  for (let i = 0; i < ordered.length; i += 1) {
    const commit = ordered[i];
    let x = HORIZONTAL_CONTENT_LEFT_PAD;

    if (i > 0) {
      const prev = ordered[i - 1];
      const prevX = xByOid.get(prev.oid) ?? HORIZONTAL_CONTENT_LEFT_PAD;
      const tPrev = Date.parse(prev.committed_at);
      const tCur = Date.parse(commit.committed_at);
      const dtHours =
        !Number.isNaN(tPrev) && !Number.isNaN(tCur) ? Math.max(0, (tCur - tPrev) / 3_600_000) : 0;
      const timeBonus = Math.min(48, Math.round(Math.log1p(dtHours) * 11));
      x = prevX + HORIZONTAL_MIN_NODE_GAP_X + timeBonus;
    }

    for (const parentOid of commit.parent_oids) {
      const parentX = xByOid.get(parentOid);
      if (parentX !== undefined && x < parentX + HORIZONTAL_MIN_NODE_GAP_X) {
        x = parentX + HORIZONTAL_MIN_NODE_GAP_X;
      }
    }

    xByOid.set(commit.oid, x);
    const y =
      HORIZONTAL_TOP_PADDING +
      commit.lane * HORIZONTAL_LANE_ROW_HEIGHT +
      HORIZONTAL_LANE_ROW_HEIGHT / 2;

    const node: HorizontalNode = {
      commit,
      x,
      y,
      lane: commit.lane,
      color: getLaneColor(commit.lane),
      isHead: isCommitHead(commit),
      isMerge: commit.parent_oids.length > 1,
    };
    nodes.push(node);
    nodeByOid[commit.oid] = node;
  }

  const edges: HorizontalEdge[] = [];
  for (const node of nodes) {
    const child = node.commit;
    child.parent_oids.forEach((parentOid, parentIdx) => {
      const parentNode = nodeByOid[parentOid];
      if (!parentNode) return;
      const isMergeEdge = parentIdx > 0;
      const edgeColor = isMergeEdge
        ? parentNode.color
        : node.lane >= parentNode.lane
          ? node.color
          : parentNode.color;
      edges.push({
        id: `${parentOid}->${child.oid}`,
        fromOid: parentOid,
        toOid: child.oid,
        minX: Math.min(parentNode.x, node.x),
        maxX: Math.max(parentNode.x, node.x),
        path: buildHorizontalBezierPath(
          parentNode.x,
          parentNode.y,
          node.x,
          node.y,
          parentNode.lane,
          node.lane,
        ),
        color: edgeColor,
        isMergeEdge,
      });
    });
  }

  // Build lane headers from local branches / commits
  const laneCount = Math.max(1, maxLane + 1);
  const laneRefMap = new Map<number, RefItem>();

  for (const refItem of refs) {
    if (refItem.kind !== "local_branch" && refItem.kind !== "remote_branch") continue;
    const targetNode = nodeByOid[refItem.target_oid];
    const lane = refItem.lane_hint ?? targetNode?.lane;
    if (lane === undefined || lane === null) continue;
    const existing = laneRefMap.get(lane);
    if (
      !existing ||
      (refItem.is_head && !existing.is_head) ||
      (refItem.kind === "local_branch" && existing.kind !== "local_branch")
    ) {
      laneRefMap.set(lane, refItem);
    }
  }

  const lanes: HorizontalLaneHeader[] = [];
  for (let lane = 0; lane < laneCount; lane += 1) {
    const matchedRef = laneRefMap.get(lane);
    const laneCommits = nodes.filter((n) => n.lane === lane);
    const tipCommit = laneCommits[laneCommits.length - 1];
    lanes.push({
      lane,
      label: matchedRef?.short_name ?? (lane === 0 ? "main" : `lane-${lane}`),
      color: getLaneColor(lane),
      isHead: matchedRef?.is_head ?? laneCommits.some((n) => n.isHead),
      y:
        HORIZONTAL_TOP_PADDING + lane * HORIZONTAL_LANE_ROW_HEIGHT + HORIZONTAL_LANE_ROW_HEIGHT / 2,
      targetOid: matchedRef?.target_oid ?? tipCommit?.commit.oid ?? null,
    });
  }

  // Date ruler ticks: emit a day label when the date changes, and periodic same-day time ticks
  // so horizontal scrolling across same-day commits never leaves the ruler empty or overlapping.
  const dateTicks: HorizontalDateTick[] = [];
  let lastTickX = -Infinity;
  let lastTickWasTime = false;
  let lastDayLabel = "";
  for (const node of nodes) {
    const dayLabel = formatShortDateLabel(node.commit.committed_at);
    if (!dayLabel) continue;

    const isNewDay = dayLabel !== lastDayLabel;
    const minNewDayGap = lastTickWasTime ? 120 : HORIZONTAL_MIN_DATE_TICK_GAP_X;
    if (isNewDay && node.x - lastTickX >= minNewDayGap) {
      dateTicks.push({
        key: `${dayLabel}-${node.commit.oid}`,
        label: dayLabel,
        x: node.x,
      });
      lastTickX = node.x;
      lastTickWasTime = false;
      lastDayLabel = dayLabel;
    } else if (!isNewDay && node.x - lastTickX >= HORIZONTAL_MIN_TIME_TICK_GAP_X) {
      const timeLabel = formatShortDateTimeLabel(node.commit.committed_at) || dayLabel;
      dateTicks.push({
        key: `${timeLabel}-${node.commit.oid}`,
        label: timeLabel,
        x: node.x,
      });
      lastTickX = node.x;
      lastTickWasTime = timeLabel.length > dayLabel.length;
    }
  }

  const maxX = nodes.length > 0 ? nodes[nodes.length - 1].x : HORIZONTAL_CONTENT_LEFT_PAD;
  const canvasWidth = Math.max(760, maxX + HORIZONTAL_CONTENT_RIGHT_PAD);
  const canvasHeight = Math.max(
    420,
    HORIZONTAL_TOP_PADDING + laneCount * HORIZONTAL_LANE_ROW_HEIGHT + 160,
  );

  return {
    nodes,
    nodeByOid,
    edges,
    lanes,
    dateTicks,
    canvasWidth,
    canvasHeight,
    laneRowHeight: HORIZONTAL_LANE_ROW_HEIGHT,
    topPadding: HORIZONTAL_TOP_PADDING,
  };
}

export function computeHorizontalVisibleRange(
  scrollLeft: number,
  viewportWidth: number,
  stickyColWidth: number,
  overscanX = 280,
): { startX: number; endX: number } {
  const safeScroll = Math.max(0, scrollLeft);
  const graphViewportWidth = Math.max(360, viewportWidth - stickyColWidth);
  return {
    startX: Math.max(0, safeScroll - overscanX),
    endX: safeScroll + graphViewportWidth + overscanX,
  };
}

function selectNonOverlappingLaneOids(
  priorityNodes: readonly HorizontalNode[],
  candidateNodesRightToLeft: readonly HorizontalNode[],
  minGapX: number,
): Set<string> {
  const selectedOids = new Set<string>();
  const occupiedXByLane = new Map<number, number[]>();

  const recordOccupied = (lane: number, x: number) => {
    const list = occupiedXByLane.get(lane);
    if (list) {
      list.push(x);
    } else {
      occupiedXByLane.set(lane, [x]);
    }
  };

  const hasCollision = (lane: number, x: number): boolean => {
    const list = occupiedXByLane.get(lane);
    if (!list) return false;
    return list.some((otherX) => Math.abs(otherX - x) < minGapX);
  };

  for (const node of priorityNodes) {
    selectedOids.add(node.commit.oid);
    recordOccupied(node.lane, node.x);
  }

  for (const node of candidateNodesRightToLeft) {
    if (selectedOids.has(node.commit.oid)) continue;
    if (!hasCollision(node.lane, node.x)) {
      selectedOids.add(node.commit.oid);
      recordOccupied(node.lane, node.x);
    }
  }

  return selectedOids;
}

/**
 * Selects which horizontal nodes display inline commit summary pills without colliding
 * along the same lane. Selected and hovered non-HEAD nodes are always preserved.
 */
export function selectVisibleHorizontalInlineBadgeOids(
  nodes: readonly HorizontalNode[],
  selectedOid: string | null,
  hoveredOid: string | null,
  minGapX = HORIZONTAL_INLINE_BADGE_MIN_GAP_X,
): Set<string> {
  const priorityNodes: HorizontalNode[] = [];
  const secondaryCandidates: HorizontalNode[] = [];

  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    if (node.isHead) continue;
    const oid = node.commit.oid;
    if (oid === selectedOid || oid === hoveredOid) {
      priorityNodes.push(node);
      continue;
    }
    const displayRefs = getCommitDisplayRefs(node.commit);
    const hasBranch = displayRefs.some((r) => r.kind === "local_branch" && !r.is_head);
    if (hasBranch && node.lane > 0) {
      secondaryCandidates.push(node);
    }
  }

  return selectNonOverlappingLaneOids(priorityNodes, secondaryCandidates, minGapX);
}

/**
 * Selects which horizontal nodes display top ref badges (HEAD / branch / tag) without
 * horizontal overlaps on the same lane. HEAD, selected, and hovered nodes are prioritized.
 */
export function selectVisibleHorizontalTopRefBadgeOids(
  nodes: readonly HorizontalNode[],
  selectedOid: string | null,
  hoveredOid: string | null,
  minGapX = HORIZONTAL_REF_BADGE_MIN_GAP_X,
): Set<string> {
  const priorityNodes: HorizontalNode[] = [];
  const secondaryCandidates: HorizontalNode[] = [];

  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    const displayRefs = getCommitDisplayRefs(node.commit);
    const hasTag = displayRefs.some((r) => r.kind === "tag");
    const hasLane0Branch =
      node.lane === 0 && displayRefs.some((r) => r.kind === "local_branch" && !r.is_head);
    if (!(node.isHead || hasTag || hasLane0Branch)) continue;

    const oid = node.commit.oid;
    if (node.isHead || oid === selectedOid || oid === hoveredOid) {
      priorityNodes.push(node);
    } else {
      secondaryCandidates.push(node);
    }
  }

  return selectNonOverlappingLaneOids(priorityNodes, secondaryCandidates, minGapX);
}

export function resolveCompareBaseTarget(
  commits: CommitNode[],
  refs: RefItem[],
  selectedCommit: CommitNode | null,
): CompareRangeTarget | null {
  const headCommit = selectedCommit ?? commits.find((c) => isCommitHead(c)) ?? commits[0] ?? null;
  if (!headCommit) return null;

  const headLabel = isCommitHead(headCommit) ? "HEAD" : headCommit.short_oid;

  const candidateOrder = ["main", "master", "origin/main", "origin/master"];
  let baseRef: RefItem | undefined;
  for (const name of candidateOrder) {
    baseRef = refs.find(
      (r) => (r.kind === "local_branch" || r.kind === "remote_branch") && r.short_name === name,
    );
    if (baseRef) break;
  }

  if (baseRef && baseRef.target_oid !== headCommit.oid) {
    return {
      baseOid: baseRef.target_oid,
      baseLabel: baseRef.short_name,
      headOid: headCommit.oid,
      headLabel,
    };
  }

  if (headCommit.parent_oids.length > 0) {
    const firstParent = headCommit.parent_oids[0];
    const parentNode = commits.find((c) => c.oid === firstParent);
    return {
      baseOid: firstParent,
      baseLabel: parentNode?.short_oid ?? firstParent.slice(0, 7),
      headOid: headCommit.oid,
      headLabel,
    };
  }

  return null;
}

/**
 * Filter commits in real time by message subject/body, author name/email, SHA, or attached ref names.
 */
export function filterCommits(commits: CommitNode[], query: string): CommitNode[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return commits;
  return commits.filter((commit) => {
    if (commit.message_subject.toLowerCase().includes(normalized)) return true;
    if (commit.message_body.toLowerCase().includes(normalized)) return true;
    if (commit.author_name.toLowerCase().includes(normalized)) return true;
    if (commit.author_email.toLowerCase().includes(normalized)) return true;
    if (commit.oid.toLowerCase().includes(normalized)) return true;
    if (commit.short_oid.toLowerCase().includes(normalized)) return true;
    return commit.refs.some((refItem) => refItem.short_name.toLowerCase().includes(normalized));
  });
}

/**
 * Extract numeric stash index from a stash RefItem (e.g. `refs/stash@{2}`).
 */
export function parseStashIndex(refItem: RefItem, fallbackIndex = 0): number {
  const match = /stash@\{(\d+)\}/.exec(refItem.name) ?? /stash@\{(\d+)\}/.exec(refItem.short_name);
  if (!match) return fallbackIndex;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isNaN(parsed) ? fallbackIndex : parsed;
}

function buildCommitLookup(commits: readonly CommitNode[]): {
  byOid: Map<string, CommitNode>;
  indexByOid: Map<string, number>;
} {
  const byOid = new Map<string, CommitNode>();
  const indexByOid = new Map<string, number>();
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    byOid.set(commit.oid, commit);
    indexByOid.set(commit.oid, i);
  }
  return { byOid, indexByOid };
}

function collectAncestorDistances(
  startOid: string,
  byOid: ReadonlyMap<string, CommitNode>,
  maxSteps: number,
): Map<string, number> {
  const distances = new Map<string, number>();
  if (!byOid.has(startOid)) return distances;

  const queue: string[] = [startOid];
  distances.set(startOid, 0);
  let head = 0;

  while (head < queue.length && distances.size < maxSteps) {
    const currentOid = queue[head];
    head += 1;
    const currentDist = distances.get(currentOid) ?? 0;
    const commit = byOid.get(currentOid);
    if (!commit) continue;

    for (const parentOid of commit.parent_oids) {
      if (distances.has(parentOid) || !byOid.has(parentOid)) continue;
      distances.set(parentOid, currentDist + 1);
      queue.push(parentOid);
      if (distances.size >= maxSteps) break;
    }
  }

  return distances;
}

function collectRefsForCommit(
  oid: string,
  byOid: ReadonlyMap<string, CommitNode>,
  refs: readonly RefItem[],
): RefItem[] {
  const seen = new Set<string>();
  const result: RefItem[] = [];
  const pushUnique = (refItem: RefItem) => {
    if (refItem.target_oid !== oid || seen.has(refItem.name)) return;
    seen.add(refItem.name);
    result.push(refItem);
  };
  for (const r of refs) pushUnique(r);
  const commit = byOid.get(oid);
  if (commit) {
    for (const r of commit.refs) pushUnique(r);
  }
  return result;
}

/**
 * Resolve a concise display label (tag > local branch > remote branch > short SHA) for a commit.
 */
export function resolveCommitDisplayLabel(
  oid: string,
  byOid: ReadonlyMap<string, CommitNode>,
  refs: readonly RefItem[],
): string {
  const commitRefs = collectRefsForCommit(oid, byOid, refs);
  const tagRef = commitRefs.find((r) => r.kind === "tag");
  if (tagRef) return tagRef.short_name;

  const headLocal = commitRefs.find((r) => r.kind === "local_branch" && r.is_head);
  if (headLocal) return headLocal.short_name;

  const localBranch = commitRefs.find((r) => r.kind === "local_branch");
  if (localBranch) return localBranch.short_name;

  const remoteBranch = commitRefs.find((r) => r.kind === "remote_branch");
  if (remoteBranch) return remoteBranch.short_name;

  const commit = byOid.get(oid);
  if (commit && isCommitHead(commit)) return "HEAD";
  return commit?.short_oid ?? oid.slice(0, 7);
}

function collectCommitOidsInRange(
  commits: readonly CommitNode[],
  byOid: ReadonlyMap<string, CommitNode>,
  baseOid: string,
  headOid: string,
  maxSteps: number,
): string[] {
  const baseExcluded = collectAncestorDistances(baseOid, byOid, maxSteps);
  const inRange = new Set<string>();
  const queue: string[] = [];

  if (byOid.has(headOid) && !baseExcluded.has(headOid)) {
    inRange.add(headOid);
    queue.push(headOid);
  }

  let head = 0;
  while (head < queue.length && inRange.size < maxSteps) {
    const currentOid = queue[head];
    head += 1;
    const commit = byOid.get(currentOid);
    if (!commit) continue;

    for (const parentOid of commit.parent_oids) {
      if (inRange.has(parentOid) || baseExcluded.has(parentOid) || !byOid.has(parentOid)) {
        continue;
      }
      inRange.add(parentOid);
      queue.push(parentOid);
      if (inRange.size >= maxSteps) break;
    }
  }

  return commits.filter((c) => inRange.has(c.oid)).map((c) => c.oid);
}

/**
 * Normalize two selected commit OIDs into a chronological `base..head` range regardless of click order.
 */
export function normalizeCommitRange(
  commits: CommitNode[],
  refs: RefItem[],
  oidA: string,
  oidB: string,
): GraphRangeSelection | null {
  if (!oidA || !oidB || oidA === oidB) return null;

  const { byOid, indexByOid } = buildCommitLookup(commits);
  const commitA = byOid.get(oidA);
  const commitB = byOid.get(oidB);
  if (!commitA || !commitB) return null;

  const maxSteps = Math.max(commits.length * 4, 20_000);
  const ancestorsOfA = collectAncestorDistances(oidA, byOid, maxSteps);
  const ancestorsOfB = collectAncestorDistances(oidB, byOid, maxSteps);
  const aIsAncestorOfB = ancestorsOfB.has(oidA);
  const bIsAncestorOfA = ancestorsOfA.has(oidB);

  let baseOid: string;
  let headOid: string;
  if (aIsAncestorOfB && !bIsAncestorOfA) {
    baseOid = oidA;
    headOid = oidB;
  } else if (bIsAncestorOfA && !aIsAncestorOfB) {
    baseOid = oidB;
    headOid = oidA;
  } else {
    const indexA = indexByOid.get(oidA) ?? 0;
    const indexB = indexByOid.get(oidB) ?? 0;
    if (indexA !== indexB) {
      baseOid = indexA > indexB ? oidA : oidB;
      headOid = indexA > indexB ? oidB : oidA;
    } else {
      const tA = Date.parse(commitA.committed_at);
      const tB = Date.parse(commitB.committed_at);
      if (!Number.isNaN(tA) && !Number.isNaN(tB) && tA <= tB) {
        baseOid = oidA;
        headOid = oidB;
      } else {
        baseOid = oidB;
        headOid = oidA;
      }
    }
  }

  const commitOidsInRange = collectCommitOidsInRange(commits, byOid, baseOid, headOid, maxSteps);
  return {
    baseOid,
    headOid,
    baseLabel: resolveCommitDisplayLabel(baseOid, byOid, refs),
    headLabel: resolveCommitDisplayLabel(headOid, byOid, refs),
    scenario: "catch_up_range",
    commitOidsInRange,
    commitCount: commitOidsInRange.length,
    previousTagName: null,
    targetTagName: null,
  };
}

function collectAllTags(commits: readonly CommitNode[], refs: readonly RefItem[]): RefItem[] {
  const seen = new Set<string>();
  const tags: RefItem[] = [];
  const pushTag = (refItem: RefItem) => {
    if (refItem.kind !== "tag" || seen.has(refItem.name)) return;
    seen.add(refItem.name);
    tags.push(refItem);
  };
  for (const r of refs) pushTag(r);
  for (const c of commits) {
    for (const r of c.refs) pushTag(r);
  }
  return tags;
}

/**
 * Resolve a `previous_tag .. target_tag` release-notes range from a tag ref/name or tagged commit OID.
 */
export function resolvePreviousTagRange(
  commits: CommitNode[],
  refs: RefItem[],
  targetTagOrOid: string | RefItem,
): GraphRangeSelection | null {
  const { byOid, indexByOid } = buildCommitLookup(commits);
  const allTags = collectAllTags(commits, refs);
  if (allTags.length === 0) return null;

  let targetTag: RefItem | undefined;
  if (typeof targetTagOrOid === "string") {
    targetTag =
      allTags.find((t) => t.name === targetTagOrOid || t.short_name === targetTagOrOid) ??
      allTags.find((t) => t.target_oid === targetTagOrOid);
  } else if (targetTagOrOid.kind === "tag") {
    targetTag = allTags.find((t) => t.name === targetTagOrOid.name) ?? targetTagOrOid;
  } else {
    targetTag = allTags.find((t) => t.target_oid === targetTagOrOid.target_oid);
  }

  if (!targetTag || !byOid.has(targetTag.target_oid)) return null;

  const targetOid = targetTag.target_oid;
  const targetIndex = indexByOid.get(targetOid) ?? 0;
  const maxSteps = Math.max(commits.length * 4, 20_000);
  const targetAncestors = collectAncestorDistances(targetOid, byOid, maxSteps);

  const candidateTags = allTags.filter(
    (t) => t.name !== targetTag.name && t.target_oid !== targetOid && byOid.has(t.target_oid),
  );

  // Priority 1: newest tag reachable as an ancestor of targetOid
  const reachableTags = candidateTags.filter((t) => targetAncestors.has(t.target_oid));
  let previousTag: RefItem | null = null;

  if (reachableTags.length > 0) {
    const ancestorsByTagOid = new Map<string, Map<string, number>>();
    for (const t of reachableTags) {
      if (!ancestorsByTagOid.has(t.target_oid)) {
        ancestorsByTagOid.set(
          t.target_oid,
          collectAncestorDistances(t.target_oid, byOid, maxSteps),
        );
      }
    }

    const maximalTags = reachableTags.filter(
      (candidate) =>
        !reachableTags.some(
          (other) =>
            other.target_oid !== candidate.target_oid &&
            ancestorsByTagOid.get(other.target_oid)?.has(candidate.target_oid),
        ),
    );
    const pool = maximalTags.length > 0 ? maximalTags : reachableTags;
    pool.sort((a, b) => {
      const tA = Date.parse(byOid.get(a.target_oid)?.committed_at ?? "");
      const tB = Date.parse(byOid.get(b.target_oid)?.committed_at ?? "");
      if (!Number.isNaN(tA) && !Number.isNaN(tB) && tA !== tB) {
        return tB - tA;
      }
      const distA = targetAncestors.get(a.target_oid) ?? Number.MAX_SAFE_INTEGER;
      const distB = targetAncestors.get(b.target_oid) ?? Number.MAX_SAFE_INTEGER;
      if (distA !== distB) return distA - distB;
      return (indexByOid.get(a.target_oid) ?? 0) - (indexByOid.get(b.target_oid) ?? 0);
    });
    previousTag = pool[0] ?? null;
  } else {
    // Priority 2: closest older tag positioned later in the newest-first commits array
    const behindTags = candidateTags
      .filter((t) => (indexByOid.get(t.target_oid) ?? -1) > targetIndex)
      .sort((a, b) => (indexByOid.get(a.target_oid) ?? 0) - (indexByOid.get(b.target_oid) ?? 0));
    previousTag = behindTags[0] ?? null;
  }

  let baseOid: string | null = previousTag?.target_oid ?? null;
  if (!baseOid) {
    // Priority 3: first release tag -> compare from the oldest ancestor commit (or oldest commit)
    const ancestorOids = Array.from(targetAncestors.keys()).filter((oid) => oid !== targetOid);
    if (ancestorOids.length > 0) {
      ancestorOids.sort((a, b) => {
        const tA = Date.parse(byOid.get(a)?.committed_at ?? "");
        const tB = Date.parse(byOid.get(b)?.committed_at ?? "");
        if (!Number.isNaN(tA) && !Number.isNaN(tB) && tA !== tB) {
          return tA - tB;
        }
        return (indexByOid.get(b) ?? 0) - (indexByOid.get(a) ?? 0);
      });
      baseOid = ancestorOids[0] ?? null;
    } else if (commits.length > 0) {
      const oldest = commits[commits.length - 1];
      if (oldest && oldest.oid !== targetOid) {
        baseOid = oldest.oid;
      }
    }
  }

  if (!baseOid || baseOid === targetOid) return null;

  const commitOidsInRange = collectCommitOidsInRange(commits, byOid, baseOid, targetOid, maxSteps);
  const baseLabel = previousTag
    ? previousTag.short_name
    : resolveCommitDisplayLabel(baseOid, byOid, refs);

  return {
    baseOid,
    headOid: targetOid,
    baseLabel,
    headLabel: targetTag.short_name,
    scenario: "release_notes",
    commitOidsInRange,
    commitCount: commitOidsInRange.length,
    previousTagName: previousTag ? previousTag.short_name : null,
    targetTagName: targetTag.short_name,
  };
}

/**
 * Count PR-like commits (merge commits with 2+ parents or subjects containing `(#123)`) inside a range.
 */
export function countPrHintsInRange(commits: CommitNode[], commitOidsInRange: string[]): number {
  if (commitOidsInRange.length === 0) return 0;
  const inRange = new Set(commitOidsInRange);
  const seen = new Set<string>();
  let count = 0;

  for (const commit of commits) {
    if (!inRange.has(commit.oid) || seen.has(commit.oid)) continue;
    seen.add(commit.oid);
    if (commit.parent_oids.length >= 2 || /\(#\d+\)/.test(commit.message_subject)) {
      count += 1;
    }
  }

  return count;
}

/**
 * Derive briefing context metadata (scenario, rangeLabel, PR hints, preferred granularity) for a selected range.
 */
export function buildGraphRangeBriefingContext(
  commits: CommitNode[],
  range: GraphRangeSelection,
): GraphBriefingContext {
  const detectedPrCount = countPrHintsInRange(commits, range.commitOidsInRange);
  const preferGranularity: BriefingGranularity =
    detectedPrCount > 0 ? "by_pull_request" : range.commitCount > 1 ? "by_commit" : "by_file";
  return {
    scenario: range.scenario,
    rangeLabel: `${range.baseLabel} .. ${range.headLabel}`,
    detectedPrCount,
    preferGranularity,
  };
}

const PRIMARY_BRANCH_NAMES = new Set(["main", "master", "develop"]);

function parseIsoTimestampMs(iso: string | null | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function resolveRefTimestampMs(
  refItem: RefItem,
  commitTimeByOid?: Readonly<Record<string, string>>,
): number {
  const iso = refItem.committed_at ?? commitTimeByOid?.[refItem.target_oid] ?? null;
  return parseIsoTimestampMs(iso);
}

function getLocalBranchPriorityTier(refItem: RefItem): number {
  if (refItem.is_head) return 0;
  if (refItem.is_default_branch) return 1;
  if (PRIMARY_BRANCH_NAMES.has(refItem.short_name)) return 2;
  return 3;
}

/**
 * Sort local branches by work priority:
 * 1. HEAD -> 2. default / primary branches (main/master/develop) -> 3. latest commit timestamp desc.
 */
export function sortLocalBranches(
  refs: readonly RefItem[],
  commitTimeByOid?: Readonly<Record<string, string>>,
): RefItem[] {
  return [...refs].sort((a, b) => {
    const tierDiff = getLocalBranchPriorityTier(a) - getLocalBranchPriorityTier(b);
    if (tierDiff !== 0) return tierDiff;
    const timeDiff =
      resolveRefTimestampMs(b, commitTimeByOid) - resolveRefTimestampMs(a, commitTimeByOid);
    if (timeDiff !== 0) return timeDiff;
    return a.short_name.localeCompare(b.short_name);
  });
}

/**
 * Sort remote branches by latest commit timestamp descending (default branch preferred on ties).
 */
export function sortRemoteBranches(
  refs: readonly RefItem[],
  commitTimeByOid?: Readonly<Record<string, string>>,
): RefItem[] {
  return [...refs].sort((a, b) => {
    const timeDiff =
      resolveRefTimestampMs(b, commitTimeByOid) - resolveRefTimestampMs(a, commitTimeByOid);
    if (timeDiff !== 0) return timeDiff;
    const defDiff = Number(Boolean(b.is_default_branch)) - Number(Boolean(a.is_default_branch));
    if (defDiff !== 0) return defDiff;
    return a.short_name.localeCompare(b.short_name);
  });
}

/**
 * Sort tags by latest commit timestamp descending (higher version/name first on ties).
 */
export function sortTags(
  refs: readonly RefItem[],
  commitTimeByOid?: Readonly<Record<string, string>>,
): RefItem[] {
  return [...refs].sort((a, b) => {
    const timeDiff =
      resolveRefTimestampMs(b, commitTimeByOid) - resolveRefTimestampMs(a, commitTimeByOid);
    if (timeDiff !== 0) return timeDiff;
    return b.short_name.localeCompare(a.short_name);
  });
}

/**
 * Sort stashes newest first (stash@{0} is always newest in Git, fallback to commit timestamp desc).
 */
export function sortStashes(
  refs: readonly RefItem[],
  commitTimeByOid?: Readonly<Record<string, string>>,
): RefItem[] {
  return [...refs].sort((a, b) => {
    const idxDiff =
      parseStashIndex(a, Number.MAX_SAFE_INTEGER) - parseStashIndex(b, Number.MAX_SAFE_INTEGER);
    if (idxDiff !== 0) return idxDiff;
    return resolveRefTimestampMs(b, commitTimeByOid) - resolveRefTimestampMs(a, commitTimeByOid);
  });
}

/**
 * Sort worktrees by work priority:
 * 1. Current worktree -> 2. Dirty (uncommitted changes) -> 3. Latest commit timestamp descending.
 */
export function sortWorktrees(
  entries: readonly WorktreeStatusEntry[],
  refs: readonly RefItem[],
  commitTimeByOid?: Readonly<Record<string, string>>,
): WorktreeStatusEntry[] {
  const timeByPath = new Map<string, number>();
  const timeByBranch = new Map<string, number>();
  const timeByOid = new Map<string, number>();

  for (const refItem of refs) {
    const ts = resolveRefTimestampMs(refItem, commitTimeByOid);
    if (!Number.isFinite(ts)) continue;
    if (refItem.kind === "worktree") {
      timeByPath.set(refItem.name, ts);
    } else if (refItem.kind === "local_branch") {
      timeByBranch.set(refItem.short_name, ts);
    }
    if (!timeByOid.has(refItem.target_oid)) {
      timeByOid.set(refItem.target_oid, ts);
    }
  }

  const resolveWorktreeTime = (entry: WorktreeStatusEntry): number => {
    const fromPath = timeByPath.get(entry.path);
    if (fromPath !== undefined) return fromPath;
    if (entry.branch) {
      const fromBranch = timeByBranch.get(entry.branch);
      if (fromBranch !== undefined) return fromBranch;
    }
    const fromOid = timeByOid.get(entry.head_oid);
    if (fromOid !== undefined) return fromOid;
    return parseIsoTimestampMs(commitTimeByOid?.[entry.head_oid]);
  };

  return [...entries].sort((a, b) => {
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
    if (a.is_dirty !== b.is_dirty) return a.is_dirty ? -1 : 1;
    const timeDiff = resolveWorktreeTime(b) - resolveWorktreeTime(a);
    if (timeDiff !== 0) return timeDiff;
    if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Extract referenced issue numbers from branch names (e.g. `issue-31-sidebar`, `feat/issue_42`)
 * or PR titles/labels (e.g. `Fix layout (#18)`).
 */
export function extractIssueNumbersFromText(text: string): number[] {
  const numbers = new Set<number>();
  const issueBranchRe = /(?:^|[/\-_\s])issue[-_]?(\d+)(?:$|[^0-9])/gi;
  for (const match of text.matchAll(issueBranchRe)) {
    const parsed = Number.parseInt(match[1], 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      numbers.add(parsed);
    }
  }
  const hashRefRe = /(?:^|[\s([/])#(\d+)(?:$|[^0-9])/g;
  for (const match of text.matchAll(hashRefRe)) {
    const parsed = Number.parseInt(match[1], 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      numbers.add(parsed);
    }
  }
  return Array.from(numbers);
}

/**
 * Sort open PRs by relevance to current local workspace:
 * 1. Matches current HEAD branch -> 2. Matches any local branch or worktree branch -> 3. Recency desc.
 */
export function sortPullRequests(
  prs: readonly PrIssueItem[],
  context: {
    headBranch: string | null;
    localBranchNames: ReadonlySet<string>;
    worktreeBranchNames: ReadonlySet<string>;
  },
): PrIssueItem[] {
  const getTier = (item: PrIssueItem): number => {
    const branch = item.branch?.trim();
    if (!branch) return 2;
    if (context.headBranch && branch === context.headBranch) return 0;
    if (context.localBranchNames.has(branch) || context.worktreeBranchNames.has(branch)) return 1;
    return 2;
  };

  return prs
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const tierDiff = getTier(a.item) - getTier(b.item);
      if (tierDiff !== 0) return tierDiff;
      const tA = parseIsoTimestampMs(a.item.updatedAt);
      const tB = parseIsoTimestampMs(b.item.updatedAt);
      if (tA !== tB) return tB - tA;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export interface SortedIssuesResult {
  items: PrIssueItem[];
  linkLabelByNumber: Map<number, string>;
}

/**
 * Sort open issues by relevance to local work:
 * 1. Linked to current HEAD branch -> 2. Linked to local branch / worktree / Open PR -> 3. Recency desc.
 */
export function sortIssues(
  issues: readonly PrIssueItem[],
  context: {
    headBranch: string | null;
    localBranchNames: ReadonlySet<string>;
    worktreeBranchNames: ReadonlySet<string>;
    openPrs: readonly PrIssueItem[];
  },
): SortedIssuesResult {
  const headLinked = new Set<number>();
  const linkLabelByNumber = new Map<number, string>();

  if (context.headBranch) {
    for (const num of extractIssueNumbersFromText(context.headBranch)) {
      headLinked.add(num);
      linkLabelByNumber.set(num, `HEAD: ${context.headBranch}`);
    }
  }

  for (const branch of context.localBranchNames) {
    for (const num of extractIssueNumbersFromText(branch)) {
      if (!linkLabelByNumber.has(num)) {
        linkLabelByNumber.set(num, branch);
      }
    }
  }

  for (const branch of context.worktreeBranchNames) {
    for (const num of extractIssueNumbersFromText(branch)) {
      if (!linkLabelByNumber.has(num)) {
        linkLabelByNumber.set(num, branch);
      }
    }
  }

  for (const pr of context.openPrs) {
    const sources = [pr.branch ?? "", pr.title];
    for (const src of sources) {
      for (const num of extractIssueNumbersFromText(src)) {
        if (!linkLabelByNumber.has(num)) {
          linkLabelByNumber.set(num, `PR #${pr.number}`);
        }
      }
    }
  }

  const getTier = (item: PrIssueItem): number => {
    if (headLinked.has(item.number)) return 0;
    if (linkLabelByNumber.has(item.number)) return 1;
    return 2;
  };

  const items = issues
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const tierDiff = getTier(a.item) - getTier(b.item);
      if (tierDiff !== 0) return tierDiff;
      const tA = parseIsoTimestampMs(a.item.updatedAt);
      const tB = parseIsoTimestampMs(b.item.updatedAt);
      if (tA !== tB) return tB - tA;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);

  return { items, linkLabelByNumber };
}

export function matchesRefFilter(refItem: RefItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  return (
    refItem.short_name.toLowerCase().includes(normalizedQuery) ||
    refItem.name.toLowerCase().includes(normalizedQuery) ||
    refItem.target_oid.toLowerCase().includes(normalizedQuery)
  );
}

export function matchesWorktreeFilter(
  entry: WorktreeStatusEntry,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return (
    entry.name.toLowerCase().includes(normalizedQuery) ||
    (entry.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
    entry.path.toLowerCase().includes(normalizedQuery) ||
    entry.head_oid.toLowerCase().includes(normalizedQuery)
  );
}

export function matchesPrIssueFilter(item: PrIssueItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const numStr = String(item.number);
  const hashNum = `#${numStr}`;
  return (
    hashNum.includes(normalizedQuery) ||
    numStr.includes(normalizedQuery) ||
    item.title.toLowerCase().includes(normalizedQuery) ||
    (item.branch?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (item.baseRef?.toLowerCase().includes(normalizedQuery) ?? false)
  );
}

const MERGE_PR_SUBJECT_RE = /merge pull request #(\d+)\b/i;
const SQUASH_PR_SUFFIX_RE = /\(#(\d+)\)\s*$/;
const INLINE_PR_PAREN_RE = /\(#(\d+)\)/;

/**
 * Extracts a GitHub pull request number from a commit subject/body
 * (`Merge pull request #1234` or squash-merge `... (#1234)`).
 */
export function extractPrNumberFromCommitText(
  subject: string,
  body?: string | null,
): number | null {
  const candidates = [subject, body ?? ""];
  for (const text of candidates) {
    const mergeMatch = MERGE_PR_SUBJECT_RE.exec(text);
    if (mergeMatch) {
      const parsed = Number.parseInt(mergeMatch[1], 10);
      if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
  }
  const suffixMatch = SQUASH_PR_SUFFIX_RE.exec(subject.trim());
  if (suffixMatch) {
    const parsed = Number.parseInt(suffixMatch[1], 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  const inlineMatch = INLINE_PR_PAREN_RE.exec(subject);
  if (inlineMatch) {
    const parsed = Number.parseInt(inlineMatch[1], 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function cleanPrTitleFromCommitSubject(subject: string, prNumber: number): string {
  const trimmed = subject.trim();
  if (!trimmed) return `PR #${prNumber}`;
  if (MERGE_PR_SUBJECT_RE.test(trimmed)) {
    return trimmed;
  }
  const withoutSuffix = trimmed.replace(/\s*\(#\d+\)\s*$/, "").trim();
  return withoutSuffix || trimmed;
}

function stripRemotePrefix(remoteShortName: string): string {
  const slashIdx = remoteShortName.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= remoteShortName.length - 1) {
    return remoteShortName;
  }
  return remoteShortName.slice(slashIdx + 1);
}

/**
 * Resolves the pull request linked to a selected commit in Graph:
 * 1. Open PR whose `head_ref` matches a local/remote branch ref on the commit
 *    (preferring HEAD local branch -> local branch -> remote branch).
 * 2. PR number found in the commit subject/body (`Merge pull request #N` / `(#N)`),
 *    preferring an open PR entry in `ghItems` and otherwise synthesizing a merged PR item
 *    so users can inspect its original PR text & review view in one click.
 */
export function resolveLinkedPrForCommit(params: {
  commit: CommitNode | null;
  refs: readonly RefItem[];
  ghItems: readonly GhContextItem[];
  commitDetail?: CommitDetail | null;
}): LinkedCommitPr | null {
  const { commit, refs, ghItems, commitDetail } = params;
  if (!commit) return null;

  const prItems = ghItems.filter((item) => item.kind === "pull_request");

  // Collect all refs attached to this commit (both inline commit.refs and snapshot.refs).
  const attachedRefs: RefItem[] = [];
  const seenRefNames = new Set<string>();
  for (const r of commit.refs) {
    if (!seenRefNames.has(r.name)) {
      seenRefNames.add(r.name);
      attachedRefs.push(r);
    }
  }
  for (const r of refs) {
    if (r.target_oid === commit.oid && !seenRefNames.has(r.name)) {
      seenRefNames.add(r.name);
      attachedRefs.push(r);
    }
  }

  // Priority 1: Match branch refs to PR head_ref.
  const orderedCandidateBranches: string[] = [];
  const pushUnique = (name: string) => {
    const trimmed = name.trim();
    if (trimmed && !orderedCandidateBranches.includes(trimmed)) {
      orderedCandidateBranches.push(trimmed);
    }
  };

  for (const r of attachedRefs) {
    if (r.kind === "local_branch" && r.is_head) {
      pushUnique(r.short_name);
    }
  }
  for (const r of attachedRefs) {
    if (r.kind === "local_branch" && !r.is_head) {
      pushUnique(r.short_name);
    }
  }
  for (const r of attachedRefs) {
    if (r.kind === "remote_branch") {
      pushUnique(stripRemotePrefix(r.short_name));
      pushUnique(r.short_name);
    }
  }

  for (const branchName of orderedCandidateBranches) {
    const matched = prItems.find((pr) => pr.head_ref?.trim() === branchName);
    if (matched) {
      return {
        number: matched.number,
        title: matched.title,
        state: matched.state,
        isOpenPr: matched.state.toUpperCase() === "OPEN",
        ghItem: matched,
        matchSource: "branch_ref",
      };
    }
  }

  // Priority 2: Match PR number in commit subject or body.
  const prNumber = extractPrNumberFromCommitText(
    commit.message_subject,
    commitDetail?.commit.message_body ?? commit.message_body,
  );
  if (prNumber !== null) {
    const matched = prItems.find((pr) => pr.number === prNumber);
    if (matched) {
      return {
        number: matched.number,
        title: matched.title,
        state: matched.state,
        isOpenPr: matched.state.toUpperCase() === "OPEN",
        ghItem: matched,
        matchSource: "commit_message",
      };
    }

    const title = cleanPrTitleFromCommitSubject(commit.message_subject, prNumber);
    const mergedItem: GhContextItem = {
      number: prNumber,
      kind: "pull_request",
      title,
      head_ref: null,
      base_ref: null,
      url: null,
      state: "MERGED",
      author_login: null,
      is_bot_author: false,
    };
    return {
      number: prNumber,
      title,
      state: "MERGED",
      isOpenPr: false,
      ghItem: mergedItem,
      matchSource: "commit_message",
    };
  }

  return null;
}
