import {
  AlertCircle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Crosshair,
  FileDiff,
  GitBranchPlus,
  GitCompareArrows,
  GitPullRequest,
  Loader2,
  RefreshCw,
  Search,
  Tag,
  Undo2,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";

export type InlineGraphFormKind = "branch" | "tag" | null;
export type GraphSyncBusyAction = "fetch" | "pull" | "push" | "push_bot" | null;

export const SYNC_BANNER_HEADLINE_MAX_CHARS = 140;

export interface FormattedSyncBannerMessage {
  headline: string;
  fullText: string;
  hasDetails: boolean;
  extraLineCount: number;
}

export function formatSyncBannerMessage(raw: string): FormattedSyncBannerMessage {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  const nonEmptyLines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = nonEmptyLines[0] ?? "";
  const extraLineCount = Math.max(0, nonEmptyLines.length - 1);
  const isOverLength = firstLine.length > SYNC_BANNER_HEADLINE_MAX_CHARS;
  const headline = isOverLength
    ? `${firstLine.slice(0, SYNC_BANNER_HEADLINE_MAX_CHARS - 1).trimEnd()}…`
    : firstLine;
  return {
    headline,
    fullText: normalized,
    hasDetails: extraLineCount > 0 || isOverLength,
    extraLineCount,
  };
}

export interface GraphToolbarProps {
  headBranch: string | null;
  searchQuery: string;
  onChangeSearchQuery: (query: string) => void;
  totalCommitCount: number;
  filteredCommitCount: number;
  hasHeadCommit: boolean;
  onJumpToHead: () => void;
  rangePickerActive?: boolean;
  rangeAnchorLabel?: string | null;
  rangeAnchorIsHead?: boolean;
  onToggleRangePicker?: () => void;
  onSelectRangeToHead?: () => void;
  onCancelRangePicker?: () => void;
  isDirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  ahead: number;
  behind: number;
  remoteName: string | null;
  syncBusyAction: GraphSyncBusyAction;
  botSyncBusy?: boolean;
  agentBotConfigured?: boolean;
  botActorLogin?: string | null;
  syncStatusMessage: string | null;
  syncErrorMessage: string | null;
  onDismissSyncMessage: () => void;
  onSyncDetailsExpandedChange?: (expanded: boolean) => void;
  initialSyncDetailsExpanded?: boolean;
  onGitFetch: () => void;
  onGitPull: () => void;
  onGitPush: () => void;
  onGitPushAsBot?: () => void;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
  onOpenWorkingTreeDiff: () => void;
  onCreateBranch: (
    branchName: string,
    startPoint: string | null,
    checkout: boolean,
  ) => Promise<boolean>;
  onCreateTag: (
    tagName: string,
    targetOid: string | null,
    message: string | null,
  ) => Promise<boolean>;
  defaultTargetOid: string | null;
  defaultTargetLabel: string | null;
  activeInlineForm: InlineGraphFormKind;
  onChangeActiveInlineForm: (form: InlineGraphFormKind) => void;
  mutationBusy: boolean;
}

export interface GraphToolbarBotControlsProps {
  agentBotConfigured: boolean;
  botActorLogin?: string | null;
  isBotPushBusy: boolean;
  disabled: boolean;
  onGitPushAsBot?: () => void;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
}

export function GraphToolbarBotControls({
  agentBotConfigured,
  botActorLogin = null,
  isBotPushBusy,
  disabled,
  onGitPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
}: GraphToolbarBotControlsProps) {
  return (
    <>
      <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--gb-border)]/80" />
      {agentBotConfigured ? (
        <>
          <button
            type="button"
            data-testid="graph-bot-push-btn"
            onClick={onGitPushAsBot}
            disabled={disabled || !onGitPushAsBot}
            title={
              botActorLogin
                ? `${botActorLogin} 名義で現在のブランチを Push（自己 PR を回避）`
                : "Agent Bot 名義で現在のブランチを Push（自己 PR を回避）"
            }
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-2 py-1 text-xs font-medium text-[var(--gb-teal)] transition-colors hover:bg-[var(--gb-teal)]/25 disabled:opacity-50"
          >
            {isBotPushBusy ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--gb-teal)]" />
            ) : (
              <Bot className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
            )}
            <span>Bot Push</span>
          </button>

          <button
            type="button"
            data-testid="graph-bot-pr-btn"
            onClick={onOpenCreateBotPr}
            disabled={disabled || !onOpenCreateBotPr}
            title={
              botActorLogin
                ? `${botActorLogin} 名義で Pull Request を作成（本人アカウントで Approve 可能）`
                : "Agent Bot 名義で Pull Request を作成（本人アカウントで Approve 可能）"
            }
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-primary)]/50 bg-[var(--gb-primary)]/15 px-2 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:bg-[var(--gb-primary)]/25 disabled:opacity-50"
          >
            <GitPullRequest className="h-3 w-3 shrink-0 text-[var(--gb-primary)]" />
            <span>Bot PR作成</span>
          </button>
        </>
      ) : (
        <button
          type="button"
          data-testid="graph-bot-setup-btn"
          onClick={onOpenAgentBotSetup}
          disabled={disabled || !onOpenAgentBotSetup}
          title="Agent Bot 未設定 — クリックして Bot 連携を設定（AI による自己 PR を回避）"
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs font-medium text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-teal)]/60 hover:text-[var(--gb-teal)] disabled:opacity-50"
        >
          <Bot className="h-3 w-3 shrink-0" />
          <span>Bot連携</span>
        </button>
      )}
    </>
  );
}

export function GraphToolbar({
  headBranch,
  searchQuery,
  onChangeSearchQuery,
  totalCommitCount,
  filteredCommitCount,
  hasHeadCommit,
  onJumpToHead,
  rangePickerActive = false,
  rangeAnchorLabel = null,
  rangeAnchorIsHead = false,
  onToggleRangePicker,
  onSelectRangeToHead,
  onCancelRangePicker,
  isDirty,
  stagedCount,
  unstagedCount,
  ahead,
  behind,
  remoteName,
  syncBusyAction,
  botSyncBusy = false,
  agentBotConfigured,
  botActorLogin = null,
  syncStatusMessage,
  syncErrorMessage,
  onDismissSyncMessage,
  onSyncDetailsExpandedChange,
  initialSyncDetailsExpanded = false,
  onGitFetch,
  onGitPull,
  onGitPush,
  onGitPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
  onOpenWorkingTreeDiff,
  onCreateBranch,
  onCreateTag,
  defaultTargetOid,
  defaultTargetLabel,
  activeInlineForm,
  onChangeActiveInlineForm,
  mutationBusy,
}: GraphToolbarProps) {
  const [branchName, setBranchName] = useState("");
  const [branchStartPoint, setBranchStartPoint] = useState("");
  const [checkoutAfterCreate, setCheckoutAfterCreate] = useState(true);

  const [tagName, setTagName] = useState("");
  const [tagTargetOid, setTagTargetOid] = useState("");
  const [tagMessage, setTagMessage] = useState("");

  const activeSyncMessage = syncErrorMessage ?? syncStatusMessage;
  const [syncDetailsExpanded, setSyncDetailsExpanded] = useState<boolean>(
    initialSyncDetailsExpanded,
  );
  const prevSyncMessageRef = useRef<string | null>(activeSyncMessage);

  useEffect(() => {
    if (prevSyncMessageRef.current !== activeSyncMessage) {
      prevSyncMessageRef.current = activeSyncMessage;
      setSyncDetailsExpanded(false);
      onSyncDetailsExpandedChange?.(false);
    }
  }, [activeSyncMessage, onSyncDetailsExpandedChange]);

  function handleToggleSyncDetails() {
    const next = !syncDetailsExpanded;
    setSyncDetailsExpanded(next);
    onSyncDetailsExpandedChange?.(next);
  }

  const formattedSyncBanner = activeSyncMessage ? formatSyncBannerMessage(activeSyncMessage) : null;

  useEffect(() => {
    if (activeInlineForm === "branch") {
      setBranchStartPoint(defaultTargetOid ?? "");
    } else if (activeInlineForm === "tag") {
      setTagTargetOid(defaultTargetOid ?? "");
    }
  }, [activeInlineForm, defaultTargetOid]);

  async function handleBranchSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = branchName.trim();
    if (!trimmed) return;
    const startPoint = branchStartPoint.trim() || null;
    const ok = await onCreateBranch(trimmed, startPoint, checkoutAfterCreate);
    if (ok) {
      setBranchName("");
      onChangeActiveInlineForm(null);
    }
  }

  async function handleTagSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = tagName.trim();
    if (!trimmed) return;
    const targetOid = tagTargetOid.trim() || null;
    const message = tagMessage.trim() || null;
    const ok = await onCreateTag(trimmed, targetOid, message);
    if (ok) {
      setTagName("");
      setTagMessage("");
      onChangeActiveInlineForm(null);
    }
  }

  const isFiltering = searchQuery.trim().length > 0;
  const hasCounts = stagedCount > 0 || unstagedCount > 0;
  const effectiveBotConfigured = agentBotConfigured ?? Boolean(botActorLogin);
  const isBotPushBusy = syncBusyAction === "push_bot" || botSyncBusy;
  const isAnySyncBusy = syncBusyAction !== null || botSyncBusy;

  return (
    <div className="shrink-0 border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/95">
      {/* Row 1: Search, HEAD Jump, Range Select, Working Tree Quick Status */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <div className="relative flex min-w-[120px] max-w-sm flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--gb-muted)]" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onChangeSearchQuery(e.target.value)}
              aria-label="コミットを検索"
              placeholder="メッセージ / Author / SHA で検索..."
              className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pr-7 pl-8 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
            />
            {isFiltering && (
              <button
                type="button"
                onClick={() => onChangeSearchQuery("")}
                aria-label="検索をクリア"
                className="absolute right-1.5 rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {isFiltering && (
            <span className="shrink-0 whitespace-nowrap rounded border border-[var(--gb-primary)]/40 bg-[var(--gb-primary)]/15 px-2 py-0.5 font-mono text-[11px] text-[var(--gb-fg)]">
              {filteredCommitCount} / {totalCommitCount} 件
            </span>
          )}

          <button
            type="button"
            onClick={onJumpToHead}
            disabled={!hasHeadCommit}
            title={headBranch ? `HEAD (${headBranch}) へジャンプ` : "HEAD へジャンプ"}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-45"
          >
            <Crosshair className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            <span>HEAD へジャンプ</span>
          </button>

          {onToggleRangePicker && (
            <button
              type="button"
              data-testid="graph-range-select-toggle"
              aria-pressed={rangePickerActive}
              onClick={onToggleRangePicker}
              title="始点と終点をクリックして2点間の範囲を選択（Shift+クリックでも可）"
              className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                rangePickerActive
                  ? "border-[var(--gb-teal)] bg-[var(--gb-teal)]/20 text-[var(--gb-teal)]"
                  : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
              }`}
            >
              <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span>範囲選択</span>
            </button>
          )}
        </div>

        {isDirty && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenWorkingTreeDiff}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--gb-amber)]/45 bg-[var(--gb-amber)]/15 px-2.5 py-1 text-xs font-medium text-[var(--gb-amber)] transition-colors hover:bg-[var(--gb-amber)]/25"
            >
              <FileDiff className="h-3.5 w-3.5 shrink-0" />
              <span>
                Working Tree (
                {hasCounts ? `${stagedCount} staged / ${unstagedCount} unstaged` : "変更あり"})
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Row 2: Git Sync (Fetch/Pull/Push + Bot Push/PR + ahead/behind) & Branch/Tag Operations */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--gb-border)]/50 bg-[var(--gb-bg)]/40 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onGitFetch}
            disabled={isAnySyncBusy || mutationBusy}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
          >
            {syncBusyAction === "fetch" ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--gb-primary)]" />
            ) : (
              <RefreshCw className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />
            )}
            <span>Fetch</span>
          </button>

          <button
            type="button"
            onClick={onGitPull}
            disabled={isAnySyncBusy || mutationBusy}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
          >
            {syncBusyAction === "pull" ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--gb-teal)]" />
            ) : (
              <ArrowDownToLine className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
            )}
            <span>Pull</span>
            {behind > 0 && (
              <span className="rounded bg-[var(--gb-amber)]/20 px-1 py-0.2 font-mono text-[10px] font-semibold text-[var(--gb-amber)]">
                ↓{behind}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onGitPush}
            disabled={isAnySyncBusy || mutationBusy}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
          >
            {syncBusyAction === "push" ? (
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--gb-primary)]" />
            ) : (
              <ArrowUpFromLine className="h-3 w-3 shrink-0 text-[var(--gb-primary)]" />
            )}
            <span>Push</span>
            {ahead > 0 && (
              <span className="rounded bg-[var(--gb-primary)]/20 px-1 py-0.2 font-mono text-[10px] font-semibold text-[var(--gb-primary)]">
                ↑{ahead}
              </span>
            )}
          </button>

          <GraphToolbarBotControls
            agentBotConfigured={effectiveBotConfigured}
            botActorLogin={botActorLogin}
            isBotPushBusy={isBotPushBusy}
            disabled={isAnySyncBusy || mutationBusy}
            onGitPushAsBot={onGitPushAsBot}
            onOpenCreateBotPr={onOpenCreateBotPr}
            onOpenAgentBotSetup={onOpenAgentBotSetup}
          />

          {(remoteName || ahead > 0 || behind > 0) && (
            <span className="ml-1 hidden shrink-0 items-center gap-1.5 whitespace-nowrap font-mono text-[11px] text-[var(--gb-muted)] xl:inline-flex">
              {remoteName && <span>{remoteName}</span>}
              <span>
                ↑{ahead} ↓{behind}
              </span>
            </span>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-expanded={activeInlineForm === "branch"}
            onClick={() =>
              onChangeActiveInlineForm(activeInlineForm === "branch" ? null : "branch")
            }
            className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 py-1 text-xs font-medium transition-colors ${
              activeInlineForm === "branch"
                ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/15 text-[var(--gb-fg)]"
                : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            }`}
          >
            <GitBranchPlus className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
            <span>+ Branch</span>
          </button>

          <button
            type="button"
            aria-expanded={activeInlineForm === "tag"}
            onClick={() => onChangeActiveInlineForm(activeInlineForm === "tag" ? null : "tag")}
            className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 py-1 text-xs font-medium transition-colors ${
              activeInlineForm === "tag"
                ? "border-[var(--gb-amber)] bg-[var(--gb-amber)]/15 text-[var(--gb-fg)]"
                : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-amber)]"
            }`}
          >
            <Tag className="h-3 w-3 shrink-0 text-[var(--gb-amber)]" />
            <span>+ Tag</span>
          </button>

          <button
            type="button"
            onClick={onOpenWorkingTreeDiff}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)]"
          >
            <Undo2 className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
            <span>Working Tree へ戻る</span>
          </button>
        </div>
      </div>

      {/* Range Picker Guide Bar */}
      {rangePickerActive && (
        <div
          data-testid="graph-range-picker-guide"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--gb-teal)]/35 bg-[var(--gb-teal)]/10 px-3 py-1.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2 text-[var(--gb-fg)]">
            <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            {!rangeAnchorLabel ? (
              <span>始点をクリックしてください（Shift+クリックで2点間の範囲選択も可）</span>
            ) : (
              <>
                <span className="rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--gb-teal)]">
                  FROM {rangeAnchorLabel}
                </span>
                <span>終点をクリック または HEAD まで選択</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {rangeAnchorLabel && !rangeAnchorIsHead && hasHeadCommit && onSelectRangeToHead && (
              <button
                type="button"
                data-testid="graph-range-picker-to-head-btn"
                onClick={onSelectRangeToHead}
                className="rounded border border-[var(--gb-teal)]/60 bg-[var(--gb-teal)]/20 px-2 py-0.5 text-[11px] font-semibold text-[var(--gb-teal)] hover:bg-[var(--gb-teal)]/30"
              >
                HEAD まで選択
              </button>
            )}
            {onCancelRangePicker && (
              <button
                type="button"
                onClick={onCancelRangePicker}
                className="rounded border border-[var(--gb-border)] px-2 py-0.5 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              >
                キャンセル
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Create Branch Form */}
      {activeInlineForm === "branch" && (
        <form
          onSubmit={(e) => void handleBranchSubmit(e)}
          aria-label="新規ブランチ作成フォーム"
          className="flex flex-wrap items-center gap-2 border-t border-[var(--gb-border)]/70 bg-[var(--gb-elevated)]/70 px-3 py-2 text-xs"
        >
          <span className="font-semibold text-[var(--gb-teal)]">新規ブランチ</span>
          <input
            type="text"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="feat/new-branch"
            aria-label="ブランチ名"
            className="w-44 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
          />
          <input
            type="text"
            value={branchStartPoint}
            onChange={(e) => setBranchStartPoint(e.target.value)}
            placeholder={defaultTargetLabel ? `起点 (${defaultTargetLabel})` : "起点 (HEAD)"}
            aria-label="起点コミットまたはリファレンス"
            className="w-40 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
          />
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--gb-fg)]">
            <input
              type="checkbox"
              checked={checkoutAfterCreate}
              onChange={(e) => setCheckoutAfterCreate(e.target.checked)}
              className="accent-[var(--gb-primary)]"
            />
            <span>作成後にチェックアウト</span>
          </label>
          <button
            type="submit"
            disabled={mutationBusy || branchName.trim().length === 0}
            className="rounded bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
          >
            作成
          </button>
          <button
            type="button"
            onClick={() => onChangeActiveInlineForm(null)}
            className="rounded border border-[var(--gb-border)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          >
            キャンセル
          </button>
        </form>
      )}

      {/* Inline Create Tag Form */}
      {activeInlineForm === "tag" && (
        <form
          onSubmit={(e) => void handleTagSubmit(e)}
          aria-label="新規タグ作成フォーム"
          className="flex flex-wrap items-center gap-2 border-t border-[var(--gb-border)]/70 bg-[var(--gb-elevated)]/70 px-3 py-2 text-xs"
        >
          <span className="font-semibold text-[var(--gb-amber)]">新規タグ</span>
          <input
            type="text"
            value={tagName}
            onChange={(e) => setTagName(e.target.value)}
            placeholder="v0.2.1"
            aria-label="タグ名"
            className="w-32 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-amber)]"
          />
          <input
            type="text"
            value={tagTargetOid}
            onChange={(e) => setTagTargetOid(e.target.value)}
            placeholder={defaultTargetLabel ? `対象 (${defaultTargetLabel})` : "対象 (HEAD)"}
            aria-label="対象コミット OID"
            className="w-36 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-amber)]"
          />
          <input
            type="text"
            value={tagMessage}
            onChange={(e) => setTagMessage(e.target.value)}
            placeholder="注釈メッセージ（任意）"
            aria-label="タグ注釈メッセージ"
            className="min-w-44 flex-1 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-amber)]"
          />
          <button
            type="submit"
            disabled={mutationBusy || tagName.trim().length === 0}
            className="rounded bg-[var(--gb-amber)] px-2.5 py-1 text-xs font-semibold text-[#111] hover:opacity-90 disabled:opacity-50"
          >
            タグ作成
          </button>
          <button
            type="button"
            onClick={() => onChangeActiveInlineForm(null)}
            className="rounded border border-[var(--gb-border)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          >
            キャンセル
          </button>
        </form>
      )}

      {/* Feedback Banner */}
      {formattedSyncBanner && formattedSyncBanner.headline.length > 0 && (
        <div
          data-testid="graph-sync-banner"
          role={syncErrorMessage ? "alert" : "status"}
          aria-live={syncErrorMessage ? "assertive" : "polite"}
          className={`min-w-0 border-t px-3 py-1 text-[11px] ${
            syncErrorMessage
              ? "border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 text-[var(--gb-error)]"
              : "border-[var(--gb-success)]/30 bg-[var(--gb-success)]/10 text-[var(--gb-success)]"
          }`}
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {syncErrorMessage ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              )}
              <span
                data-testid="graph-sync-banner-text"
                title={formattedSyncBanner.headline}
                className="min-w-0 flex-1 truncate whitespace-nowrap"
              >
                {formattedSyncBanner.headline}
              </span>
              {formattedSyncBanner.extraLineCount > 0 && (
                <span
                  data-testid="graph-sync-banner-extra-lines"
                  className="shrink-0 whitespace-nowrap rounded border border-current/25 px-1 py-0.2 font-mono text-[10px] opacity-85"
                >
                  +{formattedSyncBanner.extraLineCount}行
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {formattedSyncBanner.hasDetails && (
                <button
                  type="button"
                  data-testid="graph-sync-banner-toggle"
                  aria-expanded={syncDetailsExpanded}
                  onClick={handleToggleSyncDetails}
                  className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded border border-current/30 px-1.5 py-0.5 text-[10px] font-medium opacity-90 transition-opacity hover:opacity-100"
                >
                  <span>{syncDetailsExpanded ? "詳細を閉じる" : "詳細"}</span>
                  {syncDetailsExpanded ? (
                    <ChevronUp className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  )}
                </button>
              )}
              <button
                type="button"
                data-testid="graph-sync-banner-dismiss"
                onClick={onDismissSyncMessage}
                aria-label="通知を閉じる"
                className="shrink-0 rounded p-0.5 opacity-80 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
          {formattedSyncBanner.hasDetails && syncDetailsExpanded && (
            <pre
              data-testid="graph-sync-banner-details"
              className="mt-1.5 max-h-36 overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded border border-current/20 bg-[var(--gb-bg)]/60 p-2 font-mono text-[10.5px] leading-relaxed text-[var(--gb-fg)]"
            >
              {formattedSyncBanner.fullText}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
