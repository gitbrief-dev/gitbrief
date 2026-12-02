import {
  type AiProviderKind,
  type BriefingGenerationMode,
  type BriefingHighlight_Serialize,
  type BriefingRequest,
  type BriefingScopeOptions,
  type ClosePrRequest,
  type CodeAnchor,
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
  type PostPrInlineCommentRequest,
  type PostPrInlineCommentResult,
  type PrActionResult,
  type PrOverviewBriefing,
  type PrOverviewRequest,
  type ProviderAuthStatus,
  type ProviderStatus,
  type PrReviewVerdict,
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
  if (currentModelId) {
    return currentModelId;
  }
  const fallback = FALLBACK_PROVIDERS.find((p) => p.provider === providerStatus.provider);
  return fallback?.default_model_id ?? "default";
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

export type ActiveTourStep =
  | { kind: "overview" }
  | { kind: "file"; filePath: string; activeHunkIndex: number };

export interface BriefingTourState {
  isOpen: boolean;
  scope: BriefingScopeOptions;
  mode: BriefingGenerationMode;
  selectedGhItem: GhContextItem | null;
  overview: PrOverviewBriefing | null;
  overviewLoading: boolean;
  overviewError: string | null;
  overviewReviewed: boolean;
  activeStep: ActiveTourStep;
  filesByPath: Record<string, WalkthroughFileEntry>;
  fileOrderPaths: string[];
}

export interface TourTrailStep {
  id: string;
  kind: "overview" | "file";
  stepNumber: number;
  title: string;
  filePath?: string;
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

export function createInitialTourState(params: {
  overview: PrOverviewBriefing;
  scope?: BriefingScopeOptions;
  mode?: BriefingGenerationMode;
  selectedGhItem?: GhContextItem | null;
  isOpen?: boolean;
}): BriefingTourState {
  const scope = params.scope ?? DEFAULT_BRIEFING_SCOPE;
  const mode = params.mode ?? DEFAULT_BRIEFING_MODE;
  const filesByPath: Record<string, WalkthroughFileEntry> = {};
  const fileOrderPaths: string[] = [];

  for (const step of params.overview.file_order) {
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

  const firstActive =
    fileOrderPaths.find((path) => !filesByPath[path]?.skipped) ?? fileOrderPaths[0] ?? null;

  const activeStep: ActiveTourStep =
    scope.include_pr_overview || !firstActive
      ? { kind: "overview" }
      : { kind: "file", filePath: firstActive, activeHunkIndex: 1 };

  return {
    isOpen: params.isOpen ?? true,
    scope,
    mode,
    selectedGhItem: params.selectedGhItem ?? null,
    overview: params.overview,
    overviewLoading: false,
    overviewError: null,
    overviewReviewed: false,
    activeStep,
    filesByPath,
    fileOrderPaths,
  };
}

export function findFirstActiveFilePath(state: BriefingTourState): string | null {
  return (
    state.fileOrderPaths.find((path) => {
      const entry = state.filesByPath[path];
      return entry && !entry.skipped;
    }) ?? null
  );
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

export function toggleTourFileSkip(state: BriefingTourState, filePath: string): BriefingTourState {
  const existing = state.filesByPath[filePath];
  if (!existing) return state;
  return {
    ...state,
    filesByPath: {
      ...state.filesByPath,
      [filePath]: {
        ...existing,
        skipped: !existing.skipped,
      },
    },
  };
}

export function selectTourStep(
  state: BriefingTourState,
  target: { kind: "overview" } | { kind: "file"; filePath: string; hunkIndex?: number },
): BriefingTourState {
  if (target.kind === "overview") {
    if (!state.scope.include_pr_overview) return state;
    return {
      ...state,
      activeStep: { kind: "overview" },
    };
  }

  const entry = state.filesByPath[target.filePath];
  if (!entry) return state;
  const firstHunkIndex = entry.walkthrough?.hunks[0]?.index ?? 1;
  return {
    ...state,
    activeStep: {
      kind: "file",
      filePath: target.filePath,
      activeHunkIndex: target.hunkIndex ?? firstHunkIndex,
    },
  };
}

export function markCurrentTourStepReviewed(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind === "overview") {
    return {
      ...state,
      overviewReviewed: true,
    };
  }
  const { filePath } = state.activeStep;
  const entry = state.filesByPath[filePath];
  if (!entry) return state;
  return {
    ...state,
    filesByPath: {
      ...state.filesByPath,
      [filePath]: {
        ...entry,
        reviewed: true,
      },
    },
  };
}

function findAdjacentActiveFilePath(
  state: BriefingTourState,
  currentFilePath: string,
  direction: "prev" | "next",
): string | null {
  const currentIdx = state.fileOrderPaths.indexOf(currentFilePath);
  if (currentIdx === -1) return null;
  const delta = direction === "next" ? 1 : -1;
  for (let i = currentIdx + delta; i >= 0 && i < state.fileOrderPaths.length; i += delta) {
    const candidatePath = state.fileOrderPaths[i];
    const entry = state.filesByPath[candidatePath];
    if (entry && !entry.skipped) {
      return candidatePath;
    }
  }
  return null;
}

export function navigateTourStep(
  state: BriefingTourState,
  direction: "prev" | "next",
): BriefingTourState {
  if (state.activeStep.kind === "overview") {
    if (direction === "prev") return state;
    const firstFile = findFirstActiveFilePath(state);
    if (!firstFile) return state;
    return selectTourStep(state, { kind: "file", filePath: firstFile });
  }

  const adjacentFile = findAdjacentActiveFilePath(state, state.activeStep.filePath, direction);
  if (adjacentFile) {
    return selectTourStep(state, { kind: "file", filePath: adjacentFile });
  }
  if (direction === "prev" && state.scope.include_pr_overview) {
    return selectTourStep(state, { kind: "overview" });
  }
  return state;
}

export function skipCurrentTourFileAndAdvance(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind !== "file") return state;
  const currentPath = state.activeStep.filePath;
  const entry = state.filesByPath[currentPath];
  if (!entry) return state;

  const updated: BriefingTourState = {
    ...state,
    filesByPath: {
      ...state.filesByPath,
      [currentPath]: {
        ...entry,
        skipped: true,
      },
    },
  };
  const nextFile = findAdjacentActiveFilePath(updated, currentPath, "next");
  return nextFile ? selectTourStep(updated, { kind: "file", filePath: nextFile }) : updated;
}

export function confirmCurrentHunkAndAdvance(state: BriefingTourState): BriefingTourState {
  if (state.activeStep.kind !== "file") {
    const reviewed = markCurrentTourStepReviewed(state);
    return navigateTourStep(reviewed, "next");
  }

  const { filePath, activeHunkIndex } = state.activeStep;
  const entry = state.filesByPath[filePath];
  const hunks = entry?.walkthrough?.hunks ?? [];
  if (hunks.length > 0) {
    const pos = hunks.findIndex((h) => h.index === activeHunkIndex);
    if (pos >= 0 && pos + 1 < hunks.length) {
      return {
        ...state,
        activeStep: {
          kind: "file",
          filePath,
          activeHunkIndex: hunks[pos + 1].index,
        },
      };
    }
  }

  const reviewed = markCurrentTourStepReviewed(state);
  return navigateTourStep(reviewed, "next");
}

export function setFileWalkthroughLoading(
  state: BriefingTourState,
  filePath: string,
  loading: boolean,
  error: string | null = null,
): BriefingTourState {
  const entry = state.filesByPath[filePath];
  if (!entry) return state;
  return {
    ...state,
    filesByPath: {
      ...state.filesByPath,
      [filePath]: {
        ...entry,
        loading,
        error,
      },
    },
  };
}

export function applyFileWalkthroughResult(
  state: BriefingTourState,
  filePath: string,
  walkthrough: FileWalkthroughBriefing,
): BriefingTourState {
  const entry = state.filesByPath[filePath];
  if (!entry) return state;
  const firstHunkIndex = walkthrough.hunks[0]?.index ?? 1;
  const nextActiveStep =
    state.activeStep.kind === "file" && state.activeStep.filePath === filePath
      ? { kind: "file" as const, filePath, activeHunkIndex: firstHunkIndex }
      : state.activeStep;

  return {
    ...state,
    activeStep: nextActiveStep,
    filesByPath: {
      ...state.filesByPath,
      [filePath]: {
        ...entry,
        loading: false,
        error: null,
        walkthrough,
      },
    },
  };
}

export function buildPrGoalContext(overview: PrOverviewBriefing | null): string {
  if (!overview) return "";
  return [overview.title, overview.who_and_problem, overview.overall_approach]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
}

export function buildReviewedContexts(
  state: BriefingTourState,
  excludeFilePath?: string,
): FileWalkthroughContextSummary[] {
  const summaries: FileWalkthroughContextSummary[] = [];
  for (const filePath of state.fileOrderPaths) {
    if (excludeFilePath && filePath === excludeFilePath) continue;
    const entry = state.filesByPath[filePath];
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
  const map: Record<string, ModuleSidebarStepMeta> = {};
  for (const filePath of state.fileOrderPaths) {
    const entry = state.filesByPath[filePath];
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

export function isPrClosedOrMergedResult(result: PrActionResult | null | undefined): boolean {
  if (!result) return false;
  const normalized = result.action.trim().toLowerCase();
  return (
    normalized === "merge" ||
    normalized === "merged" ||
    normalized === "close" ||
    normalized === "closed"
  );
}

export async function invokeGeneratePrOverview(
  request: PrOverviewRequest,
): Promise<PrOverviewBriefing> {
  return commands.generatePrOverview(request);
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
