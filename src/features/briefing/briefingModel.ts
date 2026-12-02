import {
  type AiProviderKind,
  type BriefingHighlight_Serialize,
  type BriefingRequest,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type EffortLevel,
  type GhContextItem,
  type ModelOption,
  type ProviderAuthStatus,
  type ProviderStatus,
  type ReviewBriefing,
  type ReviewBriefing_Serialize,
  type SendFixRequest,
  type SendFixResult,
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
