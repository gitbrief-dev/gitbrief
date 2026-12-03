import type {
  BriefingGranularity,
  BriefingScenario,
  CleanupWorktreesResult,
  CloneRequest_Deserialize,
  CommitDetail,
  CommitNode,
  DiffTarget,
  GhContextItem,
  GhItemKind,
  GraphSnapshot,
  RangeDetail,
  RefItem,
  RepoSummary,
  WorkingTreeStatus,
  WorktreeStatusEntry,
} from "../../generated/bindings";

export type TreeOrientation = "vertical" | "horizontal";

export type RepoCleanupTab = "branches" | "remotes" | "worktrees" | "stashes";

export interface LinkedCommitPr {
  number: number;
  title: string;
  state: string;
  isOpenPr: boolean;
  ghItem: GhContextItem;
  matchSource: "branch_ref" | "commit_message";
}

export interface GraphSelectionContext {
  selectedCommit: CommitNode | null;
  rangeSelection: GraphRangeSelection | null;
  activeTarget: DiffTarget | null;
  linkedPr: LinkedCommitPr | null;
}

export interface GraphBriefingContext {
  scenario: BriefingScenario;
  rangeLabel?: string | null;
  detectedPrCount?: number;
  preferGranularity?: BriefingGranularity;
  linkedPr?: GhContextItem | null;
}

export interface GraphRangeSelection {
  baseOid: string;
  headOid: string;
  baseLabel: string;
  headLabel: string;
  scenario: BriefingScenario;
  commitOidsInRange: string[];
  commitCount: number;
  previousTagName?: string | null;
  targetTagName?: string | null;
}

export interface RecentRepoEntry {
  path: string;
  name: string;
  headBranch?: string | null;
  lastOpenedAt: string;
}

export interface GraphScreenProps {
  repo: RepoSummary | null;
  orientation: TreeOrientation;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
  onOpenFileDiff?: (target: DiffTarget, filePath: string) => void;
  onBriefMe?: (target?: DiffTarget, context?: GraphBriefingContext) => void;
  onChangeOrientation?: (orientation: TreeOrientation) => void;
  onOpenRepo?:
    | ((path: string) => Promise<RepoSummary>)
    | ((path: string) => Promise<void>)
    | ((path: string) => void);
  onCloneRepo?:
    | ((request: CloneRequest_Deserialize) => Promise<RepoSummary>)
    | ((request: CloneRequest_Deserialize) => Promise<void>)
    | ((request: CloneRequest_Deserialize) => void);
  onPickRepoFolder?: (() => Promise<string | null>) | (() => Promise<void>) | (() => void);
  onSwitchWorktree?: ((worktreePath: string) => Promise<void>) | ((worktreePath: string) => void);
  onSelectPrIssue?: ((item: PrIssueItem) => Promise<void>) | ((item: PrIssueItem) => void);
  onRepoMutated?: ((summary?: RepoSummary) => Promise<void>) | ((summary?: RepoSummary) => void);
  workingTreeStatus?: WorkingTreeStatus | null;
  prIssuesOverride?: PrIssueItem[];
  ghItemsOverride?: GhContextItem[];
  prIssuesLoading?: boolean;
  prIssuesError?: string | null;
  ghAvailable?: boolean;
  onRefreshPrIssues?: () => void | Promise<void>;
  onSelectionContextChange?: (context: GraphSelectionContext) => void;
  onOpenLinkedPr?: (pr: GhContextItem) => void;
  worktreesOverride?: WorktreeStatusEntry[];
  worktreeCleanupRequest?: { headRef?: string | null; nonce: number } | null;
  onOpenWorktreeCleanup?: (headRef?: string | null) => void;
  onWorktreesMutated?: (result: CleanupWorktreesResult) => void | Promise<void>;
  recentReposOverride?: RecentRepoEntry[];
  /** テストやストーリー用の任意スナップショット上書き */
  snapshotOverride?: GraphSnapshot;
  /** テストや初期遷移用の選択コミット上書き */
  initialSelectedCommitOid?: string | null;
  /** テストや初期遷移用の範囲選択上書き */
  initialRangeSelection?: GraphRangeSelection | null;
  /** テスト用の任意コミット詳細上書き */
  detailOverride?: CommitDetail;
  /** テスト用の任意範囲比較詳細上書き */
  rangeDetailOverride?: RangeDetail;
}

export type SidebarSectionKey =
  | "local"
  | "worktrees"
  | "pull_requests"
  | "issues"
  | "stashes"
  | "remote"
  | "tags";

export interface PrIssueItem {
  number: number;
  title: string;
  branch?: string;
  kind?: GhItemKind;
  baseRef?: string | null;
  url?: string | null;
  state?: string;
  updatedAt?: string | null;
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
