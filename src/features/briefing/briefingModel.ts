import {
  type AgentBotStatus,
  type AiProviderKind,
  type BriefingGenerationMode,
  type BriefingGranularity,
  type BriefingHighlight_Serialize,
  type BriefingRequest,
  type BriefingScenario,
  type BriefingScopeOptions,
  type ClosePrRequest,
  type CodeAnchor,
  type CommitWalkthroughBriefing,
  type CommitWalkthroughRequest,
  commands,
  type DiffTarget,
  type EffortLevel,
  type FileStepPriority,
  type FileWalkthroughBriefing,
  type FileWalkthroughContextSummary,
  type FileWalkthroughRequest,
  type GhContextItem,
  type GhDiffSide,
  type MergePrMethod,
  type MergePrRequest,
  type ModelOption,
  type OverviewChangeCategory,
  type PostPrInlineCommentRequest,
  type PostPrInlineCommentResult,
  type PrActionResult,
  type PrOverviewBriefing,
  type PrOverviewRequest,
  type ProviderAuthStatus,
  type ProviderStatus,
  type PrReviewVerdict,
  type RecommendedCommitStep,
  type RecommendedFileStep,
  type ReviewBriefing,
  type ReviewBriefing_Serialize,
  type SendFixRequest,
  type SendFixResult,
  type SubmitPrReviewRequest,
  type VoiceReviewReply,
  type VoiceReviewRequest,
} from "../../generated/bindings";

export const PROVIDER_ORDER: readonly AiProviderKind[] = ["agy", "claude", "codex"];

export const PROVIDER_DISPLAY_NAMES: Record<AiProviderKind, string> = {
  agy: "Gemini (agy)",
  claude: "Claude",
  codex: "Codex",
};

export const PROVIDER_SHORT_NAMES: Record<AiProviderKind, string> = {
  agy: "Gemini",
  claude: "Claude",
  codex: "Codex",
};

export const EFFORT_OPTIONS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export const EFFORT_SHORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export const FALLBACK_PROVIDERS: ProviderStatus[] = [
  {
    provider: "agy",
    status: "ready",
    cli_version: null,
    default_model_id: "gemini-2.5-pro",
    models: [
      {
        id: "gemini-2.5-pro",
        label: "Pro",
        supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "gemini-2.5-flash",
        label: "Flash",
        supported_efforts: ["low", "medium", "high"],
      },
    ],
  },
  {
    provider: "claude",
    status: "ready",
    cli_version: null,
    default_model_id: "claude-sonnet-4-5",
    models: [
      {
        id: "claude-sonnet-4-5",
        label: "Sonnet 4.5",
        supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-4-5",
        label: "Opus 4.5",
        supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
  },
  {
    provider: "codex",
    status: "ready",
    cli_version: null,
    default_model_id: "gpt-5-codex",
    models: [
      {
        id: "gpt-5-codex",
        label: "GPT-5 Codex",
        supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
  },
];

export interface AuthStatusMeta {
  label: "Ready" | "LoginRequired" | "CliNotFound";
  dotClass: string;
  badgeClass: string;
}

export interface InlineReviewMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  source?: "voice" | "text";
  suggestedFixSummary?: string | null;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function formatBriefingError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    return `${appErr.code}: ${appErr.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/** Sort provider statuses with `agy` (Gemini) prioritized first, then `claude`, then `codex`. */
export function sortProviders(providers: readonly ProviderStatus[]): ProviderStatus[] {
  const byKind = new Map<AiProviderKind, ProviderStatus>();
  for (const item of providers) {
    byKind.set(item.provider, item);
  }
  return PROVIDER_ORDER.map((kind) => {
    const existing = byKind.get(kind);
    if (existing) return existing;
    const fallback = FALLBACK_PROVIDERS.find((p) => p.provider === kind);
    return (
      fallback ?? {
        provider: kind,
        status: "cli_not_found",
        cli_version: null,
        models: [],
        default_model_id: null,
      }
    );
  });
}

export function resolveProviderStatus(
  providers: readonly ProviderStatus[],
  provider: AiProviderKind,
): ProviderStatus {
  const sorted = sortProviders(providers);
  return (
    sorted.find((item) => item.provider === provider) ??
    FALLBACK_PROVIDERS.find((item) => item.provider === provider) ??
    FALLBACK_PROVIDERS[0]
  );
}

export function resolveWalkthroughSession(
  provider: AiProviderKind,
  ...sources: ({ provider: AiProviderKind; session_id?: string | null } | null | undefined)[]
): string | null {
  return (
    sources.find((source) => source?.provider === provider && source.session_id)?.session_id ?? null
  );
}

export function resolveModelId(providerStatus: ProviderStatus, currentModelId?: string): string {
  if (currentModelId && providerStatus.models.some((m) => m.id === currentModelId)) {
    return currentModelId;
  }
  if (
    providerStatus.default_model_id &&
    providerStatus.models.some((m) => m.id === providerStatus.default_model_id)
  ) {
    return providerStatus.default_model_id;
  }
  if (providerStatus.models.length > 0) {
    return providerStatus.models[0].id;
  }
  return "";
}

export function resolveModelOption(
  providerStatus: ProviderStatus,
  modelId?: string,
): ModelOption | undefined {
  const id = resolveModelId(providerStatus, modelId);
  return providerStatus.models.find((m) => m.id === id);
}

export function resolveModelLabel(providerStatus: ProviderStatus, modelId?: string): string {
  const option = resolveModelOption(providerStatus, modelId);
  if (option) return option.label;
  if (modelId) return modelId;
  return providerStatus.default_model_id ?? "Default";
}

export function getAuthStatusMeta(status: ProviderAuthStatus): AuthStatusMeta {
  switch (status) {
    case "ready":
      return {
        label: "Ready",
        dotClass: "bg-[var(--gb-success)]",
        badgeClass:
          "border-[var(--gb-success)]/40 bg-[var(--gb-success)]/15 text-[var(--gb-success)]",
      };
    case "login_required":
      return {
        label: "LoginRequired",
        dotClass: "bg-[var(--gb-amber)]",
        badgeClass: "border-[var(--gb-amber)]/40 bg-[var(--gb-amber)]/15 text-[var(--gb-amber)]",
      };
    case "cli_not_found":
      return {
        label: "CliNotFound",
        dotClass: "bg-[var(--gb-muted)]",
        badgeClass: "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]",
      };
  }
}

export function getAlternativeProviders(current: AiProviderKind): AiProviderKind[] {
  return PROVIDER_ORDER.filter((p) => p !== current);
}

export function resolveProviderSelection(
  providers: readonly ProviderStatus[],
  nextProvider: AiProviderKind,
): { provider: AiProviderKind; modelId: string } {
  const status = resolveProviderStatus(providers, nextProvider);
  return {
    provider: nextProvider,
    modelId: resolveModelId(status),
  };
}

export function isOverlayDismissKey(key: string): boolean {
  return key === "Escape";
}

export function formatCodeAnchorLines(anchor: CodeAnchor): string {
  return anchor.end_line > anchor.start_line
    ? `L${anchor.start_line}–L${anchor.end_line}`
    : `L${anchor.start_line}`;
}

export function formatCodeAnchorChip(anchor: CodeAnchor): string {
  const fileName = anchor.file_path.split("/").pop() || anchor.file_path;
  return `${fileName} ${formatCodeAnchorLines(anchor)}`;
}

export const NO_REPO_BRIEFING_NOTICE =
  "ローカルリポジトリを開くかクローンすると、変更差分と PR/Issue から実際のブリーフィングを生成できます。";

export function isSafeExternalUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"));
}

export function formatGhBranchSummary(item: GhContextItem): string | null {
  const head = item.head_ref?.trim() || null;
  const base = item.base_ref?.trim() || null;
  if (head && base) return `${head} → ${base}`;
  if (base) return `base: ${base}`;
  if (head) return `head: ${head}`;
  return null;
}

export function formatGhItemOptionLabel(item: GhContextItem): string {
  const kindLabel = item.kind === "pull_request" ? "PR" : "Issue";
  const branchSummary = formatGhBranchSummary(item);
  return branchSummary
    ? `${kindLabel} #${item.number}: ${item.title} (${branchSummary})`
    : `${kindLabel} #${item.number}: ${item.title}`;
}

export function formatTargetBadge(target: DiffTarget): string {
  switch (target.kind) {
    case "working_tree":
      return "working tree";
    case "commit":
      return target.oid.slice(0, 7);
    case "range":
      return `${target.base_oid.slice(0, 7)}..${target.head_oid.slice(0, 7)}`;
  }
}

/**
 * @internal Test fixture helper only — never call from production UI paths.
 */
export function buildPreviewBriefing(params: {
  target: DiffTarget;
  provider: AiProviderKind;
  modelId: string;
  effort: EffortLevel;
  selectedItem?: GhContextItem | null;
}): ReviewBriefing_Serialize {
  const sourceLabel = params.selectedItem
    ? `${params.selectedItem.kind === "pull_request" ? "PR" : "Issue"} #${params.selectedItem.number}`
    : formatTargetBadge(params.target);

  const keyChanges: BriefingHighlight_Serialize[] = [
    {
      summary:
        "全行省略なしのモジュール Diff ストリームとミニマップ座標インデックスを接続しました。",
      anchor: {
        file_path: "src/diff-engine/fullFileRenderer.ts",
        start_line: 48,
        end_line: 52,
      },
    },
    {
      summary: "Graph 画面の縦／横レイアウト切替と Ref サイドバーの状態同期を整理しました。",
      anchor: {
        file_path: "src/graph/layoutSwitcher.ts",
        start_line: 12,
        end_line: 24,
      },
    },
  ];

  return {
    title: params.selectedItem ? params.selectedItem.title : "Review Submission Briefing",
    source_label: sourceLabel,
    goal: `${sourceLabel} の変更内容をレビュアー（最終責任者）向けに要約したプレビューです。実リポジトリを Tauri アプリで開くと、CLI (${PROVIDER_DISPLAY_NAMES[params.provider]}) が実差分と Issue/PR を解析します。`,
    key_changes: keyChanges,
    what_to_verify: [
      "Split / Unified 切替時に 0 lines hidden（全行表示）が維持されているか",
      "行クリック／Shift+クリックで指定した CodeAnchor がインラインカードへ引き継がれるか",
      "Send Fix to Agent 実行後に作業ツリーの差分が自動再読み込みされるか",
    ],
    provider: params.provider,
    model_id: params.modelId,
    effort: params.effort,
    session_id: null,
  };
}

export function buildFixInstruction(
  messages: readonly InlineReviewMessage[],
  explicitInstruction?: string,
): string {
  if (explicitInstruction?.trim()) {
    return explicitInstruction.trim();
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "assistant" && msg.suggestedFixSummary?.trim()) {
      return msg.suggestedFixSummary.trim();
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "user" && msg.content.trim()) {
      return msg.content.trim();
    }
  }
  return "Apply the suggested review fix cleanly.";
}

export async function invokeGenerateBriefing(request: BriefingRequest): Promise<ReviewBriefing> {
  return commands.generateBriefing(request);
}

export async function invokeListPrIssues(repoPath: string): Promise<GhContextItem[]> {
  return commands.listPrIssues(repoPath);
}

export async function invokeAskReviewQuestion(
  request: VoiceReviewRequest,
): Promise<VoiceReviewReply> {
  return commands.askReviewQuestion(request);
}

export async function invokeSendFixToAgent(request: SendFixRequest): Promise<SendFixResult> {
  return commands.sendFixToAgent(request);
}

export const DEFAULT_BRIEFING_SCOPE: BriefingScopeOptions = {
  include_pr_overview: true,
  include_file_guide: true,
  include_hunk_walkthrough: true,
};

export const DEFAULT_BRIEFING_MODE: BriefingGenerationMode = "on_demand";

export const DEFAULT_BRIEFING_GRANULARITY: BriefingGranularity = "by_file";

export const DEFAULT_BRIEFING_SCENARIO: BriefingScenario = "pr_review";

export const BRIEFING_SCENARIO_LABELS: Record<BriefingScenario, string> = {
  pr_review: "通常レビュー",
  catch_up_range: "範囲キャッチアップ",
  release_notes: "リリース差分要約",
};

export interface OverviewChangeCategoryMeta {
  label: string;
  badgeClass: string;
}

export const OVERVIEW_CHANGE_CATEGORY_META: Record<
  OverviewChangeCategory,
  OverviewChangeCategoryMeta
> = {
  new_feature: {
    label: "新機能",
    badgeClass: "border-emerald-500/45 bg-emerald-500/15 text-emerald-300",
  },
  bug_fix: {
    label: "不具合修正",
    badgeClass: "border-amber-500/45 bg-amber-500/15 text-amber-200",
  },
  improvement: {
    label: "改善",
    badgeClass: "border-sky-500/45 bg-sky-500/15 text-sky-300",
  },
  breaking_or_note: {
    label: "注意点・影響",
    badgeClass: "border-red-500/45 bg-red-500/15 text-red-200",
  },
};

export function isUnitGranularity(granularity: BriefingGranularity): boolean {
  return granularity === "by_commit" || granularity === "by_pull_request";
}

export function canUseUnitGranularity(
  target: DiffTarget,
  selectedItem: GhContextItem | null,
  granularity?: BriefingGranularity,
): boolean {
  if (granularity === "by_file") {
    return true;
  }
  return selectedItem?.kind === "pull_request" || target.kind !== "working_tree";
}

export function canUseByCommitGranularity(
  target: DiffTarget,
  selectedItem: GhContextItem | null,
): boolean {
  return canUseUnitGranularity(target, selectedItem, "by_commit");
}

export function formatTourUnitTitle(step: RecommendedCommitStep): string {
  return step.pr_number ? `PR #${step.pr_number}` : step.short_oid;
}

export interface FileStepPriorityMeta {
  label: string;
  badgeClass: string;
}

export const FILE_STEP_PRIORITY_META: Record<FileStepPriority, FileStepPriorityMeta> = {
  must_review: {
    label: "要確認",
    badgeClass: "border-emerald-500/45 bg-emerald-500/15 text-emerald-300",
  },
  related: {
    label: "関連",
    badgeClass: "border-sky-500/45 bg-sky-500/15 text-sky-300",
  },
  skip_recommended: {
    label: "定型・スキップ推奨",
    badgeClass: "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]",
  },
};

export const PR_REVIEW_VERDICT_LABELS: Record<PrReviewVerdict, string> = {
  approve: "Approve",
  request_changes: "Request Changes",
  comment: "Comment",
};

export const MERGE_PR_METHOD_LABELS: Record<MergePrMethod, string> = {
  merge: "Merge commit",
  squash: "Squash",
  rebase: "Rebase",
};

export type SelectedGhKey = "none" | `${"pull_request" | "issue"}:${number}`;

export function ghItemToKey(item: GhContextItem): SelectedGhKey {
  return `${item.kind}:${item.number}`;
}

export function findGhItemByKey(
  items: readonly GhContextItem[],
  key: string,
): GhContextItem | null {
  if (key === "none") return null;
  return items.find((item) => ghItemToKey(item) === key) ?? null;
}

export function hasAnyBriefingScope(scope: BriefingScopeOptions): boolean {
  return scope.include_pr_overview || scope.include_file_guide || scope.include_hunk_walkthrough;
}

export function canDiscardEmptyInlineDraft(
  messages: readonly InlineReviewMessage[],
  draft: string,
): boolean {
  return messages.length === 0 && draft.trim().length === 0;
}

export function formatShortStepFileName(filePath: string): string {
  const parts = filePath.split("/").filter(Boolean);
  if (parts.length <= 2) return filePath;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export interface WalkthroughFileEntry {
  step: RecommendedFileStep;
  skipped: boolean;
  reviewed: boolean;
  loading: boolean;
  error: string | null;
  walkthrough: FileWalkthroughBriefing | null;
}

export interface CommitTourEntry {
  step: RecommendedCommitStep;
  skipped: boolean;
  reviewed: boolean;
  loading: boolean;
  error: string | null;
  walkthrough: CommitWalkthroughBriefing | null;
  filesByPath: Record<string, WalkthroughFileEntry>;
  fileOrderPaths: string[];
}

export interface ReviewedCommitContextSummary {
  short_oid: string;
  message_subject: string;
  context_takeaway: string;
}

export type ActiveTourStep =
  | { kind: "overview" }
  | { kind: "commit_overview"; commitOid: string }
  | { kind: "file"; filePath: string; commitOid?: string | null; activeHunkIndex: number };

export interface BriefingTourState {
  isOpen: boolean;
  scope: BriefingScopeOptions;
  mode: BriefingGenerationMode;
  granularity: BriefingGranularity;
  selectedGhItem: GhContextItem | null;
  overview: PrOverviewBriefing | null;
  overviewLoading: boolean;
  overviewError: string | null;
  overviewReviewed: boolean;
  activeStep: ActiveTourStep;
  filesByPath: Record<string, WalkthroughFileEntry>;
  fileOrderPaths: string[];
  commitOrderOids: string[];
  commitsByOid: Record<string, CommitTourEntry>;
}

export interface TourTrailStep {
  id: string;
  kind: "overview" | "commit_overview" | "file";
  stepNumber: number;
  title: string;
  filePath?: string;
  commitOid?: string;
  prNumber?: number | null;
  unitTarget?: DiffTarget | null;
  isCurrent: boolean;
  reviewed: boolean;
  skipped: boolean;
  generated: boolean;
  activeHunkIndex?: number;
  totalHunks?: number;
}

export interface ModuleSidebarStepMeta {
  stepIndex: number;
  skipped: boolean;
  reviewed: boolean;
  priority: FileStepPriority;
}

export interface ActiveReviewThreadSummary {
  anchor: CodeAnchor;
  question: string;
  answer?: string;
}

function buildFileEntriesFromOrder(fileOrder: readonly RecommendedFileStep[]): {
  filesByPath: Record<string, WalkthroughFileEntry>;
  fileOrderPaths: string[];
} {
  const filesByPath: Record<string, WalkthroughFileEntry> = {};
  const fileOrderPaths: string[] = [];

  for (const step of fileOrder) {
    if (!filesByPath[step.file_path]) {
      fileOrderPaths.push(step.file_path);
    }
    filesByPath[step.file_path] = {
      step,
      skipped: step.default_skip,
      reviewed: false,
      loading: false,
      error: null,
      walkthrough: null,
    };
  }

  return { filesByPath, fileOrderPaths };
}

function buildActiveFileStep(
  filePath: string,
  activeHunkIndex: number,
  commitOid?: string | null,
): ActiveTourStep {
  return commitOid
    ? { kind: "file", filePath, commitOid, activeHunkIndex }
    : { kind: "file", filePath, activeHunkIndex };
}

function findFirstActiveFilePathInMap(
  fileOrderPaths: readonly string[],
  filesByPath: Record<string, WalkthroughFileEntry>,
): string | null {
  return (
    fileOrderPaths.find((path) => {
      const entry = filesByPath[path];
      return entry && !entry.skipped;
    }) ?? null
  );
}

function findLastActiveFilePathInMap(
  fileOrderPaths: readonly string[],
  filesByPath: Record<string, WalkthroughFileEntry>,
): string | null {
  for (let i = fileOrderPaths.length - 1; i >= 0; i -= 1) {
    const path = fileOrderPaths[i];
    const entry = filesByPath[path];
    if (entry && !entry.skipped) {
      return path;
    }
  }
  return null;
}

function findAdjacentActiveFilePathInMap(
  fileOrderPaths: readonly string[],
  filesByPath: Record<string, WalkthroughFileEntry>,
  currentFilePath: string,
  direction: "prev" | "next",
): string | null {
  const currentIdx = fileOrderPaths.indexOf(currentFilePath);
  if (currentIdx === -1) return null;
  const delta = direction === "next" ? 1 : -1;
  for (let i = currentIdx + delta; i >= 0 && i < fileOrderPaths.length; i += delta) {
    const candidatePath = fileOrderPaths[i];
    const entry = filesByPath[candidatePath];
    if (entry && !entry.skipped) {
      return candidatePath;
    }
  }
  return null;
}

function findAdjacentActiveCommitOid(
  state: BriefingTourState,
  currentCommitOid: string,
  direction: "prev" | "next",
): string | null {
  const currentIdx = state.commitOrderOids.indexOf(currentCommitOid);
  if (currentIdx === -1) return null;
  const delta = direction === "next" ? 1 : -1;
  for (let i = currentIdx + delta; i >= 0 && i < state.commitOrderOids.length; i += delta) {
    const candidateOid = state.commitOrderOids[i];
    const entry = state.commitsByOid[candidateOid];
    if (entry && !entry.skipped) {
      return candidateOid;
    }
  }
  return null;
}

function resolveScopedCommitOid(
  state: BriefingTourState,
  explicitCommitOid?: string | null,
): string | null {
  if (explicitCommitOid !== undefined) {
    return explicitCommitOid;
  }
  if (!isUnitGranularity(state.granularity)) {
    return null;
  }
  if (state.activeStep.kind === "commit_overview") {
    return state.activeStep.commitOid;
  }
  if (state.activeStep.kind === "file") {
    return state.activeStep.commitOid ?? null;
  }
  return null;
}

function updateScopedFileEntry(
  state: BriefingTourState,
  filePath: string,
  commitOid: string | null | undefined,
  updater: (entry: WalkthroughFileEntry) => WalkthroughFileEntry,
): BriefingTourState {
  const targetCommitOid = resolveScopedCommitOid(state, commitOid);
  if (targetCommitOid) {
    const commitEntry = state.commitsByOid[targetCommitOid];
    const existing = commitEntry?.filesByPath[filePath];
    if (!commitEntry || !existing) return state;
    return {
      ...state,
      commitsByOid: {
        ...state.commitsByOid,
        [targetCommitOid]: {
          ...commitEntry,
          filesByPath: {
            ...commitEntry.filesByPath,
            [filePath]: updater(existing),
          },
        },
      },
    };
  }
  const existing = state.filesByPath[filePath];
  if (!existing) return state;
  return {
    ...state,
    filesByPath: {
      ...state.filesByPath,
      [filePath]: updater(existing),
    },
  };
}

function markCommitReviewed(state: BriefingTourState, commitOid: string): BriefingTourState {
  const commitEntry = state.commitsByOid[commitOid];
  if (!commitEntry || commitEntry.reviewed) return state;
  return {
    ...state,
    commitsByOid: {
      ...state.commitsByOid,
      [commitOid]: {
        ...commitEntry,
        reviewed: true,
      },
    },
  };
}

export function createInitialTourState(params: {
  overview: PrOverviewBriefing;
  scope?: BriefingScopeOptions;
  mode?: BriefingGenerationMode;
  granularity?: BriefingGranularity;
  selectedGhItem?: GhContextItem | null;
  isOpen?: boolean;
}): BriefingTourState {
  const scope = params.scope ?? DEFAULT_BRIEFING_SCOPE;
  const mode = params.mode ?? DEFAULT_BRIEFING_MODE;
  const granularity =
    params.granularity ?? params.overview.granularity ?? DEFAULT_BRIEFING_GRANULARITY;
  const { filesByPath, fileOrderPaths } = buildFileEntriesFromOrder(params.overview.file_order);

  const commitsByOid: Record<string, CommitTourEntry> = {};
  const commitOrderOids: string[] = [];
  for (const step of params.overview.commit_order ?? []) {
    if (!commitsByOid[step.oid]) {
      commitOrderOids.push(step.oid);
    }
    commitsByOid[step.oid] = {
      step,
      skipped: step.default_skip,
      reviewed: false,
      loading: false,
      error: null,
      walkthrough: null,
      filesByPath: {},
      fileOrderPaths: [],
    };
  }

  let activeStep: ActiveTourStep;
  if (isUnitGranularity(granularity)) {
    const firstActiveCommit =
      commitOrderOids.find((oid) => !commitsByOid[oid]?.skipped) ?? commitOrderOids[0] ?? null;
    activeStep =
      scope.include_pr_overview || !firstActiveCommit
        ? { kind: "overview" }
        : { kind: "commit_overview", commitOid: firstActiveCommit };
  } else {
    const firstActive =
      fileOrderPaths.find((path) => !filesByPath[path]?.skipped) ?? fileOrderPaths[0] ?? null;
    activeStep =
      scope.include_pr_overview || !firstActive
        ? { kind: "overview" }
        : { kind: "file", filePath: firstActive, activeHunkIndex: 1 };
  }

  return {
    isOpen: params.isOpen ?? true,
    scope,
    mode,
    granularity,
    selectedGhItem: params.selectedGhItem ?? null,
    overview: params.overview,
    overviewLoading: false,
    overviewError: null,
    overviewReviewed: false,
    activeStep,
    filesByPath,
    fileOrderPaths,
    commitOrderOids,
    commitsByOid,
  };
}

export function findFirstActiveCommitOid(state: BriefingTourState): string | null {
  return (
    state.commitOrderOids.find((oid) => {
      const entry = state.commitsByOid[oid];
      return entry && !entry.skipped;
    }) ?? null
  );
}

export function findFirstActiveFilePath(
  state: BriefingTourState,
  commitOid?: string | null,
): string | null {
  const targetCommitOid = resolveScopedCommitOid(state, commitOid);
  if (targetCommitOid) {
    const commitEntry = state.commitsByOid[targetCommitOid];
    if (!commitEntry) return null;
    return findFirstActiveFilePathInMap(commitEntry.fileOrderPaths, commitEntry.filesByPath);
  }
  return findFirstActiveFilePathInMap(state.fileOrderPaths, state.filesByPath);
}

export function buildTourTrailSteps(state: BriefingTourState): TourTrailStep[] {
  const steps: TourTrailStep[] = [];
  let nextStepNumber = 1;

  if (state.scope.include_pr_overview) {
    steps.push({
      id: "overview",
      kind: "overview",
      stepNumber: nextStepNumber,
      title: "PR全体",
      isCurrent: state.activeStep.kind === "overview",
      reviewed: state.overviewReviewed,
      skipped: false,
      generated: Boolean(state.overview),
    });
    nextStepNumber += 1;
  }

  if (isUnitGranularity(state.granularity)) {
    for (const commitOid of state.commitOrderOids) {
      const commitEntry = state.commitsByOid[commitOid];
      if (!commitEntry) continue;
      steps.push({
        id: `commit:${commitOid}`,
        kind: "commit_overview",
        stepNumber: nextStepNumber,
        title: formatTourUnitTitle(commitEntry.step),
        commitOid,
        ...(commitEntry.step.pr_number != null ? { prNumber: commitEntry.step.pr_number } : {}),
        ...(commitEntry.step.unit_target ? { unitTarget: commitEntry.step.unit_target } : {}),
        isCurrent:
          state.activeStep.kind === "commit_overview" && state.activeStep.commitOid === commitOid,
        reviewed: commitEntry.reviewed,
        skipped: commitEntry.skipped,
        generated: Boolean(commitEntry.walkthrough),
      });
      nextStepNumber += 1;

      for (const filePath of commitEntry.fileOrderPaths) {
        const fileEntry = commitEntry.filesByPath[filePath];
        if (!fileEntry) continue;
        const isCurrent =
          state.activeStep.kind === "file" &&
          state.activeStep.filePath === filePath &&
          state.activeStep.commitOid === commitOid;
        const totalHunks = fileEntry.walkthrough?.hunks.length ?? 0;
        steps.push({
          id: `commit:${commitOid}:file:${filePath}`,
          kind: "file",
          stepNumber: nextStepNumber,
          title: formatShortStepFileName(filePath),
          filePath,
          commitOid,
          isCurrent,
          reviewed: fileEntry.reviewed,
          skipped: commitEntry.skipped || fileEntry.skipped,
          generated: Boolean(fileEntry.walkthrough),
          activeHunkIndex:
            isCurrent && state.activeStep.kind === "file"
              ? state.activeStep.activeHunkIndex
              : undefined,
          totalHunks: totalHunks > 0 ? totalHunks : undefined,
        });
        nextStepNumber += 1;
      }
    }
    return steps;
  }

  for (const filePath of state.fileOrderPaths) {
    const entry = state.filesByPath[filePath];
    if (!entry) continue;
    const isCurrent = state.activeStep.kind === "file" && state.activeStep.filePath === filePath;
    const totalHunks = entry.walkthrough?.hunks.length ?? 0;
    steps.push({
      id: filePath,
      kind: "file",
      stepNumber: nextStepNumber,
      title: formatShortStepFileName(filePath),
      filePath,
      isCurrent,
      reviewed: entry.reviewed,
      skipped: entry.skipped,
      generated: Boolean(entry.walkthrough),
      activeHunkIndex:
        isCurrent && state.activeStep.kind === "file"
          ? state.activeStep.activeHunkIndex
          : undefined,
      totalHunks: totalHunks > 0 ? totalHunks : undefined,
    });
    nextStepNumber += 1;
  }

  return steps;
}

export function toggleTourCommitSkip(
  state: BriefingTourState,
  commitOid: string,
): BriefingTourState {
  const existing = state.commitsByOid[commitOid];
  if (!existing) return state;
  return {
    ...state,
    commitsByOid: {
      ...state.commitsByOid,
      [commitOid]: {
        ...existing,
        skipped: !existing.skipped,
      },
    },
  };
}

export function setCommitWalkthroughLoading(
  state: BriefingTourState,
  commitOid: string,
  loading: boolean,
  error: string | null = null,
): BriefingTourState {
  const existing = state.commitsByOid[commitOid];
  if (!existing) return state;
  return {
    ...state,
    commitsByOid: {
      ...state.commitsByOid,
      [commitOid]: {
        ...existing,
        loading,
        error,
      },
    },
  };
}

export function applyCommitWalkthroughResult(
  state: BriefingTourState,
  commitOid: string,
  walkthrough: CommitWalkthroughBriefing,
): BriefingTourState {
  const existing = state.commitsByOid[commitOid];
  if (!existing) return state;
  const { filesByPath, fileOrderPaths } = buildFileEntriesFromOrder(walkthrough.file_order);
  return {
    ...state,
    commitsByOid: {
      ...state.commitsByOid,
      [commitOid]: {
        ...existing,
        loading: false,
        error: null,
        walkthrough,
        filesByPath,
        fileOrderPaths,
      },
    },
  };
}

export function toggleTourFileSkip(
  state: BriefingTourState,
  filePath: string,
  commitOid?: string | null,
): BriefingTourState {
  return updateScopedFileEntry(state, filePath, commitOid, (existing) => ({
    ...existing,
    skipped: !existing.skipped,
  }));
}

export function selectTourStep(
  state: BriefingTourState,
  target:
    | { kind: "overview" }
    | { kind: "commit_overview"; commitOid: string }
    | { kind: "file"; filePath: string; commitOid?: string | null; hunkIndex?: number },
): BriefingTourState {
  if (target.kind === "overview") {
    if (!state.scope.include_pr_overview) return state;
    return {
      ...state,
      activeStep: { kind: "overview" },
    };
  }

  if (target.kind === "commit_overview") {
    if (!state.commitsByOid[target.commitOid]) return state;
    return {
      ...state,
      activeStep: { kind: "commit_overview", commitOid: target.commitOid },
    };
  }

  let resolvedCommitOid: string | null = null;
  let entry: WalkthroughFileEntry | undefined;

  if (target.commitOid) {
    resolvedCommitOid = target.commitOid;
    entry = state.commitsByOid[target.commitOid]?.filesByPath[target.filePath];
  } else if (target.commitOid === undefined && isUnitGranularity(state.granularity)) {
    const activeCommitOid =
      state.activeStep.kind === "commit_overview"
        ? state.activeStep.commitOid
        : state.activeStep.kind === "file"
          ? (state.activeStep.commitOid ?? null)
          : null;
    if (activeCommitOid && state.commitsByOid[activeCommitOid]?.filesByPath[target.filePath]) {
      resolvedCommitOid = activeCommitOid;
      entry = state.commitsByOid[activeCommitOid].filesByPath[target.filePath];
    } else {
      for (const oid of state.commitOrderOids) {
        const candidate = state.commitsByOid[oid]?.filesByPath[target.filePath];
        if (candidate) {
          resolvedCommitOid = oid;
          entry = candidate;
          break;
        }
      }
    }
  } else {
    entry = state.filesByPath[target.filePath];
  }

  if (!entry) return state;
  const firstHunkIndex = entry.walkthrough?.hunks[0]?.index ?? 1;
  return {
    ...state,
    activeStep: buildActiveFileStep(
      target.filePath,
      target.hunkIndex ?? firstHunkIndex,
      resolvedCommitOid,
    ),
  };
}

export function markCurrentTourStepReviewed(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind === "overview") {
    return {
      ...state,
      overviewReviewed: true,
    };
  }
  if (state.activeStep.kind === "commit_overview") {
    return markCommitReviewed(state, state.activeStep.commitOid);
  }
  const { filePath, commitOid } = state.activeStep;
  return updateScopedFileEntry(state, filePath, commitOid ?? null, (entry) => ({
    ...entry,
    reviewed: true,
  }));
}

export function navigateTourStep(
  state: BriefingTourState,
  direction: "prev" | "next",
): BriefingTourState {
  if (state.activeStep.kind === "overview") {
    if (direction === "prev") return state;
    if (isUnitGranularity(state.granularity)) {
      const firstCommitOid = findFirstActiveCommitOid(state);
      return firstCommitOid
        ? selectTourStep(state, { kind: "commit_overview", commitOid: firstCommitOid })
        : state;
    }
    const firstFile = findFirstActiveFilePath(state);
    if (!firstFile) return state;
    return selectTourStep(state, { kind: "file", filePath: firstFile });
  }

  if (state.activeStep.kind === "commit_overview") {
    const { commitOid } = state.activeStep;
    const commitEntry = state.commitsByOid[commitOid];
    if (direction === "next") {
      const firstFile = commitEntry
        ? findFirstActiveFilePathInMap(commitEntry.fileOrderPaths, commitEntry.filesByPath)
        : null;
      if (firstFile) {
        return selectTourStep(state, { kind: "file", filePath: firstFile, commitOid });
      }
      const nextCommitOid = findAdjacentActiveCommitOid(state, commitOid, "next");
      return nextCommitOid
        ? selectTourStep(state, { kind: "commit_overview", commitOid: nextCommitOid })
        : state;
    }

    const prevCommitOid = findAdjacentActiveCommitOid(state, commitOid, "prev");
    if (prevCommitOid) {
      const prevCommit = state.commitsByOid[prevCommitOid];
      const lastFile = prevCommit
        ? findLastActiveFilePathInMap(prevCommit.fileOrderPaths, prevCommit.filesByPath)
        : null;
      return lastFile
        ? selectTourStep(state, { kind: "file", filePath: lastFile, commitOid: prevCommitOid })
        : selectTourStep(state, { kind: "commit_overview", commitOid: prevCommitOid });
    }
    if (state.scope.include_pr_overview) {
      return selectTourStep(state, { kind: "overview" });
    }
    return state;
  }

  if (state.activeStep.commitOid) {
    const { commitOid, filePath } = state.activeStep;
    const commitEntry = state.commitsByOid[commitOid];
    if (!commitEntry) return state;
    const adjacentFile = findAdjacentActiveFilePathInMap(
      commitEntry.fileOrderPaths,
      commitEntry.filesByPath,
      filePath,
      direction,
    );
    if (adjacentFile) {
      return selectTourStep(state, { kind: "file", filePath: adjacentFile, commitOid });
    }
    if (direction === "prev") {
      return selectTourStep(state, { kind: "commit_overview", commitOid });
    }
    const nextCommitOid = findAdjacentActiveCommitOid(state, commitOid, "next");
    return nextCommitOid
      ? selectTourStep(state, { kind: "commit_overview", commitOid: nextCommitOid })
      : state;
  }

  const adjacentFile = findAdjacentActiveFilePathInMap(
    state.fileOrderPaths,
    state.filesByPath,
    state.activeStep.filePath,
    direction,
  );
  if (adjacentFile) {
    return selectTourStep(state, { kind: "file", filePath: adjacentFile });
  }
  if (direction === "prev" && state.scope.include_pr_overview) {
    return selectTourStep(state, { kind: "overview" });
  }
  return state;
}

function advanceAfterCommitFileAction(
  state: BriefingTourState,
  commitOid: string,
  currentFilePath: string,
): BriefingTourState {
  const commitEntry = state.commitsByOid[commitOid];
  if (!commitEntry) return state;
  const nextFile = findAdjacentActiveFilePathInMap(
    commitEntry.fileOrderPaths,
    commitEntry.filesByPath,
    currentFilePath,
    "next",
  );
  if (nextFile) {
    return selectTourStep(state, { kind: "file", filePath: nextFile, commitOid });
  }
  const reviewedCommitState = markCommitReviewed(state, commitOid);
  const nextCommitOid = findAdjacentActiveCommitOid(reviewedCommitState, commitOid, "next");
  return nextCommitOid
    ? selectTourStep(reviewedCommitState, { kind: "commit_overview", commitOid: nextCommitOid })
    : reviewedCommitState;
}

export function skipCurrentTourCommitAndAdvance(
  state: BriefingTourState,
  targetCommitOid?: string,
): BriefingTourState {
  const commitOid =
    targetCommitOid ??
    (state.activeStep.kind === "commit_overview"
      ? state.activeStep.commitOid
      : state.activeStep.kind === "file"
        ? (state.activeStep.commitOid ?? null)
        : null);
  if (!commitOid) return state;
  const commitEntry = state.commitsByOid[commitOid];
  if (!commitEntry) return state;

  const updated: BriefingTourState = {
    ...state,
    commitsByOid: {
      ...state.commitsByOid,
      [commitOid]: {
        ...commitEntry,
        skipped: true,
      },
    },
  };

  const isActiveCommit =
    (updated.activeStep.kind === "commit_overview" && updated.activeStep.commitOid === commitOid) ||
    (updated.activeStep.kind === "file" && updated.activeStep.commitOid === commitOid);
  if (!isActiveCommit) {
    return updated;
  }

  const nextCommitOid = findAdjacentActiveCommitOid(updated, commitOid, "next");
  return nextCommitOid
    ? selectTourStep(updated, { kind: "commit_overview", commitOid: nextCommitOid })
    : updated;
}

export function skipCurrentTourFileAndAdvance(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind !== "file") return state;
  const { filePath, commitOid } = state.activeStep;
  const updated = updateScopedFileEntry(state, filePath, commitOid ?? null, (entry) => ({
    ...entry,
    skipped: true,
  }));
  if (updated === state) return state;

  if (commitOid) {
    return advanceAfterCommitFileAction(updated, commitOid, filePath);
  }

  const nextFile = findAdjacentActiveFilePathInMap(
    updated.fileOrderPaths,
    updated.filesByPath,
    filePath,
    "next",
  );
  return nextFile ? selectTourStep(updated, { kind: "file", filePath: nextFile }) : updated;
}

export function confirmCurrentHunkAndAdvance(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind === "overview") {
    const reviewed = markCurrentTourStepReviewed(state);
    return navigateTourStep(reviewed, "next");
  }

  if (state.activeStep.kind === "commit_overview") {
    const commitEntry = state.commitsByOid[state.activeStep.commitOid];
    const firstActiveFile = commitEntry
      ? findFirstActiveFilePathInMap(commitEntry.fileOrderPaths, commitEntry.filesByPath)
      : null;
    if (firstActiveFile) {
      return navigateTourStep(state, "next");
    }
    const reviewed = markCurrentTourStepReviewed(state);
    return navigateTourStep(reviewed, "next");
  }

  const { filePath, commitOid, activeHunkIndex } = state.activeStep;
  const entry = commitOid
    ? state.commitsByOid[commitOid]?.filesByPath[filePath]
    : state.filesByPath[filePath];
  const hunks = entry?.walkthrough?.hunks ?? [];
  if (hunks.length > 0) {
    const pos = hunks.findIndex((h) => h.index === activeHunkIndex);
    if (pos >= 0 && pos + 1 < hunks.length) {
      return {
        ...state,
        activeStep: buildActiveFileStep(filePath, hunks[pos + 1].index, commitOid),
      };
    }
  }

  const reviewed = markCurrentTourStepReviewed(state);
  if (commitOid) {
    return advanceAfterCommitFileAction(reviewed, commitOid, filePath);
  }
  return navigateTourStep(reviewed, "next");
}

export function setFileWalkthroughLoading(
  state: BriefingTourState,
  filePath: string,
  loading: boolean,
  error: string | null = null,
  commitOid?: string | null,
): BriefingTourState {
  return updateScopedFileEntry(state, filePath, commitOid, (entry) => ({
    ...entry,
    loading,
    error,
  }));
}

export function applyFileWalkthroughResult(
  state: BriefingTourState,
  filePath: string,
  walkthrough: FileWalkthroughBriefing,
  commitOid?: string | null,
): BriefingTourState {
  const targetCommitOid = resolveScopedCommitOid(state, commitOid);
  const updated = updateScopedFileEntry(state, filePath, targetCommitOid, (entry) => ({
    ...entry,
    loading: false,
    error: null,
    walkthrough,
  }));
  if (updated === state) return state;

  const firstHunkIndex = walkthrough.hunks[0]?.index ?? 1;
  const isCurrentFile =
    updated.activeStep.kind === "file" &&
    updated.activeStep.filePath === filePath &&
    (updated.activeStep.commitOid ?? null) === (targetCommitOid ?? null);

  if (!isCurrentFile) {
    return updated;
  }

  return {
    ...updated,
    activeStep: buildActiveFileStep(filePath, firstHunkIndex, targetCommitOid),
  };
}

export function buildPrGoalContext(overview: PrOverviewBriefing | null): string {
  if (!overview) return "";
  return [overview.title, overview.who_and_problem, overview.overall_approach]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

export function buildReviewedCommitsContext(
  state: BriefingTourState,
  excludeCommitOid?: string,
): ReviewedCommitContextSummary[] {
  const summaries: ReviewedCommitContextSummary[] = [];
  for (const oid of state.commitOrderOids) {
    if (excludeCommitOid && oid === excludeCommitOid) continue;
    const entry = state.commitsByOid[oid];
    if (!entry || entry.skipped || !entry.reviewed) continue;
    const takeaway = entry.walkthrough?.context_takeaway.trim() || entry.step.reason.trim();
    summaries.push({
      short_oid: entry.step.short_oid,
      message_subject: entry.step.message_subject,
      context_takeaway: takeaway,
    });
  }
  return summaries;
}

export function formatReviewedCommitsForRequest(
  state: BriefingTourState,
  excludeCommitOid?: string,
): string[] {
  return buildReviewedCommitsContext(state, excludeCommitOid).map((item) =>
    item.context_takeaway
      ? `${item.short_oid} (${item.message_subject}): ${item.context_takeaway}`
      : `${item.short_oid} (${item.message_subject})`,
  );
}

export function buildReviewedContexts(
  state: BriefingTourState,
  excludeFilePath?: string,
  commitOid?: string | null,
): FileWalkthroughContextSummary[] {
  const targetCommitOid = resolveScopedCommitOid(state, commitOid);
  const commitEntry = targetCommitOid ? state.commitsByOid[targetCommitOid] : null;
  const fileOrderPaths = commitEntry ? commitEntry.fileOrderPaths : state.fileOrderPaths;
  const filesByPath = commitEntry ? commitEntry.filesByPath : state.filesByPath;

  const summaries: FileWalkthroughContextSummary[] = [];
  for (const filePath of fileOrderPaths) {
    if (excludeFilePath && filePath === excludeFilePath) continue;
    const entry = filesByPath[filePath];
    const takeaway = entry?.walkthrough?.context_takeaway.trim();
    if (takeaway) {
      summaries.push({ file_path: filePath, summary: takeaway });
    }
  }
  return summaries;
}

export function buildTourStepsByPath(
  state: BriefingTourState,
): Record<string, ModuleSidebarStepMeta> {
  const targetCommitOid =
    state.activeStep.kind === "commit_overview"
      ? state.activeStep.commitOid
      : state.activeStep.kind === "file"
        ? (state.activeStep.commitOid ?? null)
        : null;
  const commitEntry = targetCommitOid ? state.commitsByOid[targetCommitOid] : null;
  const filesByPath = commitEntry ? commitEntry.filesByPath : state.filesByPath;
  const fileOrderPaths = commitEntry ? commitEntry.fileOrderPaths : state.fileOrderPaths;

  const map: Record<string, ModuleSidebarStepMeta> = {};
  for (const filePath of fileOrderPaths) {
    const entry = filesByPath[filePath];
    if (!entry) continue;
    map[filePath] = {
      stepIndex: entry.step.step_index,
      skipped: entry.skipped,
      reviewed: entry.reviewed,
      priority: entry.step.priority,
    };
  }
  return map;
}

export function formatReviewThreadQuote(thread: ActiveReviewThreadSummary): string {
  const chip = formatCodeAnchorChip(thread.anchor);
  const lines = [`> **${chip}**`, `> Q: ${thread.question.trim()}`];
  if (thread.answer?.trim()) {
    lines.push(`> A: ${thread.answer.trim()}`);
  }
  return lines.join("\n");
}

export function buildLgtmReviewRequest(repoPath: string, prNumber: number): SubmitPrReviewRequest {
  return {
    repo_path: repoPath,
    pr_number: prNumber,
    verdict: "approve",
    body: "LGTM",
  };
}

export type PrApprovalEligibilityStatus = "bot_authored" | "self_authored" | "eligible" | "unknown";

export interface PrApprovalEligibility {
  status: PrApprovalEligibilityStatus;
  authorLogin: string | null;
  viewerLogin: string | null;
  canApprove: boolean;
  reason: string;
}

function cleanGithubDisplayLogin(login: string | null | undefined): string | null {
  if (!login) return null;
  const trimmed = login.trim().replace(/^@+/, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalize a GitHub username or App actor login (`@User`, `app/<slug>`, `<slug>[bot]`)
 * into a canonical lowercase key for identity comparison.
 */
export function normalizeGithubLogin(login: string | null | undefined): string | null {
  const cleaned = cleanGithubDisplayLogin(login);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("app/")) {
    const slug = lower.slice(4).trim();
    if (!slug) return null;
    return slug.endsWith("[bot]") ? slug : `${slug}[bot]`;
  }
  return lower;
}

function isBotLoginFormat(normalizedLogin: string | null): boolean {
  return Boolean(normalizedLogin?.endsWith("[bot]"));
}

function resolveConfiguredBotLoginKeys(agentBotStatus?: AgentBotStatus | null): {
  botActorKey: string | null;
  appSlugKey: string | null;
} {
  if (!agentBotStatus) {
    return { botActorKey: null, appSlugKey: null };
  }
  const appSlugKey = normalizeGithubLogin(agentBotStatus.app_slug);
  const botActorKey =
    normalizeGithubLogin(agentBotStatus.bot_actor_login) ??
    (appSlugKey ? (appSlugKey.endsWith("[bot]") ? appSlugKey : `${appSlugKey}[bot]`) : null);
  return { botActorKey, appSlugKey };
}

/**
 * Determine whether the currently authenticated GitHub user can approve the selected PR,
 * detecting Bot-authored PRs (`bot_authored`), self-authored PRs (`self_authored`),
 * other-authored PRs (`eligible`), and incomplete metadata (`unknown`).
 */
export function resolvePrApprovalEligibility(
  prItem: GhContextItem | null | undefined,
  agentBotStatus?: AgentBotStatus | null,
): PrApprovalEligibility {
  const viewerLogin = cleanGithubDisplayLogin(agentBotStatus?.viewer_login);
  const viewerKey = normalizeGithubLogin(agentBotStatus?.viewer_login);

  if (prItem?.kind !== "pull_request") {
    return {
      status: "unknown",
      authorLogin: null,
      viewerLogin,
      canApprove: true,
      reason: "対象 Pull Request が未選択のため、作成者と承認可否を判定できません。",
    };
  }

  const authorLogin = cleanGithubDisplayLogin(prItem.author_login);
  const authorKey = normalizeGithubLogin(prItem.author_login);

  if (authorKey && viewerKey && authorKey === viewerKey) {
    return {
      status: "self_authored",
      authorLogin,
      viewerLogin,
      canApprove: false,
      reason: `PR 作成者とログイン中ユーザー（@${viewerLogin}）が同一のため、GitHub 仕様上 Approve はできません。確認済みコメントを投稿して Merge、または次回から Agent Bot 名義での PR 作成をご利用ください。`,
    };
  }

  const { botActorKey, appSlugKey } = resolveConfiguredBotLoginKeys(agentBotStatus);
  const matchesConfiguredBot = Boolean(
    authorKey &&
      ((botActorKey && authorKey === botActorKey) ||
        (agentBotStatus?.configured && appSlugKey && authorKey === appSlugKey)),
  );
  const isBotAuthor =
    Boolean(prItem.is_bot_author) || isBotLoginFormat(authorKey) || matchesConfiguredBot;

  if (isBotAuthor) {
    return {
      status: "bot_authored",
      authorLogin,
      viewerLogin,
      canApprove: true,
      reason: viewerLogin
        ? `作成者が Agent Bot のため、ログイン中アカウント（@${viewerLogin}）で通常どおり LGTM (Approve) を提出できます。`
        : "作成者が Agent Bot のため、ご自身のアカウントで通常どおり LGTM (Approve) を提出できます。",
    };
  }

  if (authorKey && viewerKey) {
    return {
      status: "eligible",
      authorLogin,
      viewerLogin,
      canApprove: true,
      reason: `PR 作成者（@${authorLogin}）とログイン中アカウント（@${viewerLogin}）が異なるため、通常どおり Approve できます。`,
    };
  }

  return {
    status: "unknown",
    authorLogin,
    viewerLogin,
    canApprove: true,
    reason: authorLogin
      ? "ログイン中 GitHub アカウントが未取得のため、自己 PR かどうかを自動判定できません。"
      : "PR 作成者情報を取得できないため、承認可否の自動判定をスキップしました。",
  };
}

/**
 * Build the confirmation comment body posted via `--comment` before merging a self-authored PR.
 */
export function buildConfirmCommentAndMergeNote(params?: {
  customComment?: string | null;
  authorLogin?: string | null;
  viewerLogin?: string | null;
}): string {
  const custom = params?.customComment?.trim();
  if (custom) {
    return custom;
  }
  const actor = cleanGithubDisplayLogin(params?.viewerLogin ?? params?.authorLogin);
  if (actor) {
    return `自己 PR 確認済みコメント（@${actor} が変更内容と動作確認を完了したためマージします）。`;
  }
  return "自己 PR 確認済みコメント（変更内容と動作確認を完了したためマージします）。";
}

export function buildConfirmCommentReviewRequest(
  repoPath: string,
  prNumber: number,
  options?: {
    commentBody?: string | null;
    authorLogin?: string | null;
    viewerLogin?: string | null;
  },
): SubmitPrReviewRequest {
  return {
    repo_path: repoPath,
    pr_number: prNumber,
    verdict: "comment",
    body: buildConfirmCommentAndMergeNote({
      customComment: options?.commentBody,
      authorLogin: options?.authorLogin,
      viewerLogin: options?.viewerLogin,
    }),
  };
}

/**
 * Sequentially submit a confirmation `--comment` review and then merge the pull request.
 * Aborts before merging if posting the comment fails, and clarifies partial completion if merge fails.
 */
export async function executeConfirmCommentAndMerge(params: {
  repoPath: string;
  prNumber: number;
  commentBody?: string | null;
  authorLogin?: string | null;
  viewerLogin?: string | null;
  mergeMethod: MergePrMethod;
  deleteBranch: boolean;
  submitReview?: (request: SubmitPrReviewRequest) => Promise<PrActionResult>;
  mergePr?: (request: MergePrRequest) => Promise<PrActionResult>;
}): Promise<PrActionResult> {
  const submitReview = params.submitReview ?? invokeSubmitPrReview;
  const mergePr = params.mergePr ?? invokeMergePullRequest;

  const commentReq = buildConfirmCommentReviewRequest(params.repoPath, params.prNumber, {
    commentBody: params.commentBody,
    authorLogin: params.authorLogin,
    viewerLogin: params.viewerLogin,
  });
  const commentResult = await submitReview(commentReq);

  const mergeReq: MergePrRequest = {
    repo_path: params.repoPath,
    pr_number: params.prNumber,
    method: params.mergeMethod,
    delete_branch: params.deleteBranch,
  };
  try {
    const mergeResult = await mergePr(mergeReq);
    return {
      ...mergeResult,
      summary: `確認済みコメントを投稿し、${mergeResult.summary}`,
      head_ref: mergeResult.head_ref ?? commentResult.head_ref,
      url: mergeResult.url ?? commentResult.url,
    };
  } catch (err) {
    throw new Error(
      `確認済みコメントは投稿されましたが、Merge に失敗しました: ${formatBriefingError(err)}`,
    );
  }
}

export function isPrClosedOrMergedResult(result: PrActionResult | null | undefined): boolean {
  if (!result) return false;
  const normalized = result.action.trim().toLowerCase();
  return (
    normalized === "merge" ||
    normalized === "merged" ||
    normalized === "squash" ||
    normalized === "rebase" ||
    normalized === "close" ||
    normalized === "closed"
  );
}

export async function invokeGeneratePrOverview(
  request: PrOverviewRequest,
): Promise<PrOverviewBriefing> {
  return commands.generatePrOverview(request);
}

export async function invokeGenerateCommitWalkthrough(
  request: CommitWalkthroughRequest,
): Promise<CommitWalkthroughBriefing> {
  return commands.generateCommitWalkthrough(request);
}

export async function invokeGenerateFileWalkthrough(
  request: FileWalkthroughRequest,
): Promise<FileWalkthroughBriefing> {
  return commands.generateFileWalkthrough(request);
}

export async function invokeSubmitPrReview(
  request: SubmitPrReviewRequest,
): Promise<PrActionResult> {
  return commands.submitPrReview(request);
}

export async function invokeMergePullRequest(request: MergePrRequest): Promise<PrActionResult> {
  return commands.mergePullRequest(request);
}

export async function invokeClosePullRequest(request: ClosePrRequest): Promise<PrActionResult> {
  return commands.closePullRequest(request);
}

export type InlineReviewCardMode = "ai" | "github";

export function filterOpenPullRequests(
  items: readonly GhContextItem[] | undefined,
): GhContextItem[] {
  if (!items || items.length === 0) return [];
  return items.filter(
    (item) => item.kind === "pull_request" && item.state.trim().toUpperCase() === "OPEN",
  );
}

export function isSuggestionSupportedOnSide(side: GhDiffSide): boolean {
  return side === "right";
}

export function formatDiffSideLabel(side: GhDiffSide): string {
  return side === "right" ? "RIGHT（追加/現在側）" : "LEFT（削除側）";
}

export function formatGhSuggestionBlock(code: string): string {
  const normalized = code.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const fence = normalized.includes("```") ? "````" : "```";
  return normalized.length > 0
    ? `${fence}suggestion\n${normalized}\n${fence}`
    : `${fence}suggestion\n${fence}`;
}

export function buildGhInlineCommentBody(params: {
  comment: string;
  suggestionEnabled: boolean;
  suggestionCode: string;
  side: GhDiffSide;
}): string {
  const trimmedComment = params.comment.trim();
  if (!params.suggestionEnabled || !isSuggestionSupportedOnSide(params.side)) {
    return trimmedComment;
  }
  if (/```+suggestion\b/.test(trimmedComment)) {
    return trimmedComment;
  }
  const suggestionBlock = formatGhSuggestionBlock(params.suggestionCode);
  return trimmedComment ? `${trimmedComment}\n\n${suggestionBlock}` : suggestionBlock;
}

export function hasInlineCardDraftContent(params: {
  aiDraft: string;
  ghComment: string;
  ghSuggestionEnabled: boolean;
}): boolean {
  return (
    params.aiDraft.trim().length > 0 ||
    params.ghComment.trim().length > 0 ||
    params.ghSuggestionEnabled
  );
}

export function resolveInlineDraftTextForParent(params: {
  aiDraft: string;
  ghComment: string;
  ghSuggestionEnabled: boolean;
  ghSuggestionCode: string;
}): string {
  if (params.aiDraft.trim().length > 0) return params.aiDraft;
  if (params.ghComment.trim().length > 0) return params.ghComment;
  if (params.ghSuggestionEnabled) {
    return params.ghSuggestionCode.trim().length > 0 ? params.ghSuggestionCode : "suggestion";
  }
  return "";
}

export function buildPreviewPostPrInlineCommentResult(
  request: PostPrInlineCommentRequest,
  prUrl?: string | null,
): PostPrInlineCommentResult {
  const anchorLabel = formatCodeAnchorLines({
    file_path: request.file_path,
    start_line: request.start_line,
    end_line: request.end_line,
  });
  return {
    comment_id: null,
    pr_number: request.pr_number,
    url: isSafeExternalUrl(prUrl) ? prUrl : null,
    summary: `[Preview] PR #${request.pr_number} (${request.file_path} ${anchorLabel} · ${request.side.toUpperCase()}) への GitHub インラインコメントをプレビュー送信しました。`,
  };
}

export async function invokePostPrInlineComment(
  request: PostPrInlineCommentRequest,
): Promise<PostPrInlineCommentResult> {
  return commands.postPrInlineComment(request);
}
