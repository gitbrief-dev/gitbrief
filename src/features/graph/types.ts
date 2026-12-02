import type {
  CommitDetail,
  CommitNode,
  DiffTarget,
  GraphSnapshot,
  RangeDetail,
  RefItem,
  RepoSummary,
} from "../../generated/bindings";

export type TreeOrientation = "vertical" | "horizontal";

export interface GraphScreenProps {
  repo: RepoSummary | null;
  orientation: TreeOrientation;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
  onBriefMe?: (target?: DiffTarget) => void;
  prIssuesOverride?: PrIssueItem[];
  /** テストやストーリー用の任意スナップショット上書き */
  snapshotOverride?: GraphSnapshot;
  /** テスト用の任意コミット詳細上書き */
  detailOverride?: CommitDetail;
  /** テスト用の任意範囲比較詳細上書き */
  rangeDetailOverride?: RangeDetail;
}

export type SidebarSectionKey = "local" | "remote" | "pr_issues" | "tags" | "stashes" | "worktrees";

export interface PrIssueItem {
  number: number;
  title: string;
  branch?: string;
}

export interface VerticalEdge {
  id: string;
  fromOid: string;
  toOid: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  path: string;
  color: string;
  isTruncatedStub: boolean;
}

export interface VerticalNodePosition {
  oid: string;
  index: number;
  lane: number;
  x: number;
  y: number;
  rowTop: number;
  rowHeight: number;
  color: string;
  isHead: boolean;
  isMerge: boolean;
}

export interface VerticalLayout {
  nodes: VerticalNodePosition[];
  nodeByOid: Record<string, VerticalNodePosition>;
  edges: VerticalEdge[];
  svgWidth: number;
  totalHeight: number;
  maxLane: number;
}

export interface HorizontalNode {
  commit: CommitNode;
  x: number;
  y: number;
  lane: number;
  color: string;
  isHead: boolean;
  isMerge: boolean;
}

export interface HorizontalEdge {
  id: string;
  fromOid: string;
  toOid: string;
  minX: number;
  maxX: number;
  path: string;
  color: string;
  isMergeEdge: boolean;
}

export interface HorizontalLaneHeader {
  lane: number;
  label: string;
  color: string;
  isHead: boolean;
  y: number;
  targetOid: string | null;
}

export interface HorizontalDateTick {
  key: string;
  label: string;
  x: number;
}

export interface HorizontalLayout {
  nodes: HorizontalNode[];
  nodeByOid: Record<string, HorizontalNode>;
  edges: HorizontalEdge[];
  lanes: HorizontalLaneHeader[];
  dateTicks: HorizontalDateTick[];
  canvasWidth: number;
  canvasHeight: number;
  laneRowHeight: number;
  topPadding: number;
}

export interface CompareRangeTarget {
  baseOid: string;
  baseLabel: string;
  headOid: string;
  headLabel: string;
}

export interface GroupedRefs {
  local: RefItem[];
  remote: RefItem[];
  tags: RefItem[];
  stashes: RefItem[];
  worktrees: RefItem[];
}
