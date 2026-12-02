import {
  AlertTriangle,
  Archive,
  ArrowUpFromLine,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Minus,
  Plus,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { AiProviderKind, WorkingTreeFile, WorkingTreeStatus } from "../../generated/bindings";
import { mergeDictatedText, VoiceDictateButton } from "../voice/VoiceDictateButton";
import { getFileStatusMeta } from "./diffModel";
import {
  canSubmitCommit,
  formatWorkingTreeError,
  getWorkingTreeFileBadges,
  summarizeWorkingTreeCounts,
} from "./workingTreeModel";

export type WorkingTreePanelVariant = "top" | "sidebar";

export interface WorkingTreePanelProps {
  status: WorkingTreeStatus;
  activeFilePath?: string | null;
  collapsed?: boolean;
  variant?: WorkingTreePanelVariant;
  repoPath?: string | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  agentBotConfigured?: boolean;
  botActorLogin?: string | null;
  botActionBusy?: boolean;
  onClose?: () => void;
  onToggleCollapse?: () => void;
  onJumpToFile?: (filePath: string) => void;
  onStageFile?: (path: string) => void | Promise<void>;
  onUnstageFile?: (path: string) => void | Promise<void>;
  onStageAll?: () => void | Promise<void>;
  onUnstageAll?: () => void | Promise<void>;
  onDiscardFile?: (path: string) => void | Promise<void>;
  onCommit?: (message: string, amend: boolean) => void | Promise<void>;
  onStashSave?: (message: string | null, includeUntracked: boolean) => void | Promise<void>;
  onPushAsBot?: () => void | Promise<void>;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
}

export interface WorkingTreeBotActionsProps {
  agentBotConfigured: boolean;
  botActorLogin?: string | null;
  ahead?: number;
  isBusy: boolean;
  isBotPushBusy: boolean;
  onPushAsBot?: () => void;
  onOpenCreateBotPr?: () => void;
  onOpenAgentBotSetup?: () => void;
}

/**
 * Compact Agent Bot publish / PR entry bar displayed inside the Working Tree panel.
 */
export function WorkingTreeBotActions({
  agentBotConfigured,
  botActorLogin = null,
  ahead = 0,
  isBusy,
  isBotPushBusy,
  onPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
}: WorkingTreeBotActionsProps) {
  return (
    <div
      data-testid="wt-bot-actions"
      className="flex flex-col gap-1.5 border-t border-[var(--gb-border)]/70 pt-2"
    >
      {agentBotConfigured ? (
        <>
          <div className="flex min-w-0 items-center justify-between gap-1.5 text-[10.5px] text-[var(--gb-muted)]">
            <span className="flex min-w-0 items-center gap-1">
              <Bot className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
              <span className="shrink-0 whitespace-nowrap font-medium text-[var(--gb-fg)]">
                Bot 名義公開
              </span>
              {botActorLogin && (
                <span
                  className="min-w-0 truncate font-mono text-[10px] text-[var(--gb-teal)]"
                  title={botActorLogin}
                >
                  {botActorLogin}
                </span>
              )}
            </span>
            {onOpenAgentBotSetup && (
              <button
                type="button"
                data-testid="wt-bot-settings-link"
                disabled={isBusy}
                onClick={onOpenAgentBotSetup}
                title="Agent Bot 設定を開く"
                className="shrink-0 whitespace-nowrap text-[10px] text-[var(--gb-muted)] underline-offset-2 hover:text-[var(--gb-teal)] hover:underline disabled:opacity-40"
              >
                設定
              </button>
            )}
          </div>

          <button
            type="button"
            data-testid="wt-bot-push-btn"
            disabled={isBusy || !onPushAsBot}
            onClick={onPushAsBot}
            title={
              botActorLogin
                ? `${botActorLogin} 名義で現在のブランチを Push（自己 PR を回避）`
                : "Agent Bot 名義で現在のブランチを Push（自己 PR を回避）"
            }
            className="flex w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-2.5 py-1.5 font-medium text-[11px] text-[var(--gb-teal)] transition-colors hover:bg-[var(--gb-teal)]/25 disabled:opacity-40"
          >
            {isBotPushBusy ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <ArrowUpFromLine className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>Bot として Push</span>
            {ahead > 0 && (
              <span className="rounded bg-[var(--gb-teal)]/20 px-1 py-0.2 font-mono text-[10px] tabular-nums">
                ↑{ahead}
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="wt-bot-pr-btn"
            disabled={isBusy || !onOpenCreateBotPr}
            onClick={onOpenCreateBotPr}
            title={
              botActorLogin
                ? `${botActorLogin} 名義で Pull Request を作成（本人アカウントで Approve 可能）`
                : "Agent Bot 名義で Pull Request を作成（本人アカウントで Approve 可能）"
            }
            className="flex w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded border border-[var(--gb-primary)]/50 bg-[var(--gb-primary)]/15 px-2.5 py-1.5 font-medium text-[11px] text-[var(--gb-fg)] transition-colors hover:bg-[var(--gb-primary)]/25 disabled:opacity-40"
          >
            <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
            <span>Bot として PR 作成</span>
          </button>
        </>
      ) : (
        <button
          type="button"
          data-testid="wt-bot-setup-btn"
          disabled={isBusy || !onOpenAgentBotSetup}
          onClick={onOpenAgentBotSetup}
          title="AI が本人名義で PR を出して自己 Approve 不可になるのを防ぐため、専用 Agent Bot を設定します"
          className="flex w-full items-center justify-between gap-2 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1.5 text-[11px] text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)]/60 disabled:opacity-50"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
            <span className="truncate">Agent Bot 設定（自己PR回避）</span>
          </span>
          <span className="shrink-0 whitespace-nowrap rounded border border-[var(--gb-amber)]/40 bg-[var(--gb-amber)]/10 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-amber)]">
            未設定
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * Compact Working Tree staging, 2-step discard confirmation, commit, and stash panel
 * displayed either above the Diff viewport (`variant="top"`) or in a right sidebar (`variant="sidebar"`).
 */
export function WorkingTreePanel({
  status,
  activeFilePath = null,
  collapsed = false,
  variant = "top",
  repoPath = null,
  provider = "agy",
  modelId = "",
  availableModelIds = [],
  agentBotConfigured,
  botActorLogin = null,
  botActionBusy = false,
  onClose,
  onToggleCollapse,
  onJumpToFile,
  onStageFile,
  onUnstageFile,
  onStageAll,
  onUnstageAll,
  onDiscardFile,
  onCommit,
  onStashSave,
  onPushAsBot,
  onOpenCreateBotPr,
  onOpenAgentBotSetup,
}: WorkingTreePanelProps) {
  const [commitMessage, setCommitMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [stashMessage, setStashMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);

  const counts = summarizeWorkingTreeCounts(status);
  const isBusy = busyAction !== null || botActionBusy;
  const isBotPushBusy = busyAction === "bot-push" || botActionBusy;
  const effectiveBotConfigured = agentBotConfigured ?? Boolean(botActorLogin);
  const commitReady = canSubmitCommit(status, commitMessage, amend);
  const isSidebar = variant === "sidebar";
  const effectiveRepoPath = repoPath ?? status.repo_path ?? null;

  // Clear pending discard confirmation if the target file is no longer in the list.
  useEffect(() => {
    if (confirmDiscardPath && !status.files.some((f) => f.path === confirmDiscardPath)) {
      setConfirmDiscardPath(null);
    }
  }, [status.files, confirmDiscardPath]);

  async function runOp(actionName: string, fn: () => void | Promise<void>, onSuccess?: () => void) {
    if (isBusy) return;
    setOpError(null);
    setBusyAction(actionName);
    try {
      await fn();
      onSuccess?.();
    } catch (err) {
      setOpError(formatWorkingTreeError(err));
    } finally {
      setBusyAction(null);
    }
  }

  function handleCommitSubmit() {
    if (!onCommit || !commitReady || isBusy) return;
    const msg = commitMessage.trim();
    const isAmend = amend;
    void runOp(
      "commit",
      () => onCommit(msg, isAmend),
      () => {
        setCommitMessage("");
        setAmend(false);
      },
    );
  }

  function handleStashSubmit() {
    if (!onStashSave || counts.totalFiles === 0 || isBusy) return;
    const msg = stashMessage.trim() || null;
    const untracked = includeUntracked;
    void runOp(
      "stash",
      () => onStashSave(msg, untracked),
      () => {
        setStashMessage("");
      },
    );
  }

  return (
    <section
      data-testid="working-tree-panel"
      data-variant={variant}
      aria-label="変更ファイル・ステージング＆コミット"
      className={
        isSidebar
          ? "flex h-full min-h-0 w-full flex-col border-l border-[var(--gb-border)] bg-[var(--gb-surface)]/95 text-xs"
          : "shrink-0 border-b border-[var(--gb-border)] bg-[var(--gb-surface)]/95 text-xs"
      }
    >
      {/* Panel Header */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)]/70 ${
          isSidebar ? "px-2.5 py-2" : "px-3 py-1.5"
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="font-semibold text-[11px] tracking-wider text-[var(--gb-fg)] uppercase">
            Working Tree
          </span>
          <span className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-teal)]">
            <GitBranch className="h-3 w-3" />
            <span>{status.head_branch ?? "HEAD (detached)"}</span>
          </span>
          {(status.ahead > 0 || status.behind > 0) && (
            <span className="font-mono text-[10px] text-[var(--gb-muted)] tabular-nums">
              ↑{status.ahead} ↓{status.behind}
            </span>
          )}
          <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 tabular-nums">
            Staged {counts.stagedCount}
          </span>
          <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 tabular-nums">
            Unstaged {counts.unstagedCount}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isBusy || !onStageAll || counts.unstagedCount === 0}
            onClick={() => onStageAll && void runOp("stage-all", () => onStageAll())}
            data-testid="wt-stage-all-btn"
            className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] transition-colors hover:border-emerald-500/60 hover:text-emerald-300 disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            <span>全てステージ</span>
          </button>
          <button
            type="button"
            disabled={isBusy || !onUnstageAll || counts.stagedCount === 0}
            onClick={() => onUnstageAll && void runOp("unstage-all", () => onUnstageAll())}
            data-testid="wt-unstage-all-btn"
            className="inline-flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] transition-colors hover:border-amber-500/60 hover:text-amber-300 disabled:opacity-40"
          >
            <Minus className="h-3 w-3" />
            <span>全てアンステージ</span>
          </button>
          {!isSidebar && onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label={
                collapsed ? "Working Tree パネルを展開" : "Working Tree パネルを折りたたむ"
              }
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              {collapsed ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          {(isSidebar || onClose) && (
            <button
              type="button"
              onClick={onClose ?? onToggleCollapse}
              disabled={!onClose && !onToggleCollapse}
              aria-label="Working Tree パネルを閉じる"
              title="閉じる"
              data-testid="wt-close-btn"
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div
          className={
            isSidebar
              ? "flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5"
              : "grid grid-cols-1 gap-3 p-2.5 lg:grid-cols-[minmax(0,1fr)_20rem]"
          }
        >
          {/* Changed Files List */}
          <div
            className={
              isSidebar ? "flex min-h-0 flex-1 flex-col gap-1.5" : "flex min-w-0 flex-col gap-1.5"
            }
          >
            {opError && (
              <div
                data-testid="wt-error-banner"
                className="flex items-center justify-between gap-2 rounded border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-2.5 py-1 text-[11px] text-red-200"
              >
                <span className="truncate font-mono">{opError}</span>
                <button
                  type="button"
                  onClick={() => setOpError(null)}
                  aria-label="エラーを閉じる"
                  className="shrink-0 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}

            {confirmDiscardPath && (
              <div
                role="alertdialog"
                aria-label="変更破棄の確認"
                data-testid="wt-discard-confirm-dialog"
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-red-500/50 bg-red-500/15 px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex min-w-0 items-center gap-1.5 text-red-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />
                  <span className="truncate">
                    <strong className="font-mono">{confirmDiscardPath}</strong>{" "}
                    の未ステージ変更を破棄しますか？（元に戻せません）
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isBusy || !onDiscardFile}
                    onClick={() => {
                      const targetPath = confirmDiscardPath;
                      if (!onDiscardFile) return;
                      void runOp(
                        `discard:${targetPath}`,
                        () => onDiscardFile(targetPath),
                        () => setConfirmDiscardPath(null),
                      );
                    }}
                    data-testid="wt-discard-confirm-btn"
                    className="rounded bg-red-600 px-2 py-0.5 font-medium text-white hover:bg-red-500 disabled:opacity-40"
                  >
                    破棄を実行
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDiscardPath(null)}
                    data-testid="wt-discard-cancel-btn"
                    className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            )}

            {status.files.length === 0 ? (
              <div className="flex h-20 items-center justify-center rounded border border-dashed border-[var(--gb-border)] bg-[var(--gb-bg)]/50 text-[11px] text-[var(--gb-muted)]">
                作業ツリーはクリーンです（変更ファイルなし）
              </div>
            ) : (
              <ul
                aria-label="作業ツリーの変更ファイル一覧"
                className={
                  isSidebar
                    ? "min-h-0 max-h-72 flex-1 space-y-1 overflow-y-auto pr-1"
                    : "max-h-40 space-y-1 overflow-y-auto pr-1"
                }
              >
                {status.files.map((file) => (
                  <WorkingTreeFileRow
                    key={file.path}
                    file={file}
                    isActive={activeFilePath === file.path}
                    isConfirmingDiscard={confirmDiscardPath === file.path}
                    isBusy={isBusy}
                    onJumpToFile={onJumpToFile}
                    onStageFile={
                      onStageFile
                        ? (p) => void runOp(`stage:${p}`, () => onStageFile(p))
                        : undefined
                    }
                    onUnstageFile={
                      onUnstageFile
                        ? (p) => void runOp(`unstage:${p}`, () => onUnstageFile(p))
                        : undefined
                    }
                    onRequestDiscard={(p) => setConfirmDiscardPath(p)}
                  />
                ))}
              </ul>
            )}
          </div>

          {/* Commit & Stash Controls */}
          <div
            className={
              isSidebar
                ? "flex shrink-0 flex-col gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-2"
                : "flex flex-col gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-2"
            }
          >
            <form
              className="flex flex-col gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                handleCommitSubmit();
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-medium text-[11px] text-[var(--gb-muted)]">
                  コミットメッセージ
                </span>
                <VoiceDictateButton
                  kind="commit_message"
                  repoPath={effectiveRepoPath}
                  provider={provider}
                  modelId={modelId}
                  availableModelIds={availableModelIds}
                  filePath={activeFilePath}
                  disabled={isBusy}
                  label="音声でコミット文"
                  onApplyText={(text) => setCommitMessage((prev) => mergeDictatedText(prev, text))}
                />
              </div>
              <textarea
                rows={isSidebar ? 3 : 2}
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleCommitSubmit();
                  }
                }}
                placeholder="コミットメッセージを入力... (⌘/Ctrl+Enter)"
                aria-label="コミットメッセージ"
                data-testid="wt-commit-message"
                className="w-full resize-none rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 font-mono text-[11px] text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
              />
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]">
                  <input
                    type="checkbox"
                    checked={amend}
                    onChange={(e) => setAmend(e.target.checked)}
                    data-testid="wt-amend-checkbox"
                    className="h-3.5 w-3.5 rounded border-[var(--gb-border)] accent-[var(--gb-primary)]"
                  />
                  <span>Amend</span>
                </label>

                <button
                  type="submit"
                  disabled={isBusy || !onCommit || !commitReady}
                  data-testid="wt-commit-btn"
                  title={
                    !commitMessage.trim()
                      ? "コミットメッセージを入力してください"
                      : !amend && counts.stagedCount === 0
                        ? "ステージされた変更がありません"
                        : "コミットを実行"
                  }
                  className="inline-flex items-center gap-1.5 rounded bg-[var(--gb-primary)] px-3 py-1 font-medium text-[11px] text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  {busyAction === "commit" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <GitCommitHorizontal className="h-3.5 w-3.5" />
                  )}
                  <span>{amend ? "Amend Commit" : "Commit"}</span>
                </button>
              </div>
            </form>

            {/* Stash Save Bar */}
            <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--gb-border)]/70 pt-1.5">
              <input
                type="text"
                value={stashMessage}
                onChange={(e) => setStashMessage(e.target.value)}
                placeholder="Stash メモ（任意）"
                aria-label="Stash メッセージ"
                data-testid="wt-stash-message"
                className="min-w-0 flex-1 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
              />
              <label
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-[10px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                title="未追跡ファイル (Untracked) も Stash に含める"
              >
                <input
                  type="checkbox"
                  checked={includeUntracked}
                  onChange={(e) => setIncludeUntracked(e.target.checked)}
                  data-testid="wt-stash-untracked-checkbox"
                  className="h-3 w-3 rounded border-[var(--gb-border)] accent-[var(--gb-teal)]"
                />
                <span>Untracked</span>
              </label>
              <button
                type="button"
                disabled={isBusy || !onStashSave || counts.totalFiles === 0}
                onClick={handleStashSubmit}
                data-testid="wt-stash-save-btn"
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[11px] text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)] hover:text-[var(--gb-teal)] disabled:opacity-40"
              >
                {busyAction === "stash" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                <span>Stash 保存</span>
              </button>
            </div>

            <WorkingTreeBotActions
              agentBotConfigured={effectiveBotConfigured}
              botActorLogin={botActorLogin}
              ahead={status.ahead}
              isBusy={isBusy}
              isBotPushBusy={isBotPushBusy}
              onPushAsBot={
                onPushAsBot ? () => void runOp("bot-push", () => onPushAsBot()) : undefined
              }
              onOpenCreateBotPr={onOpenCreateBotPr}
              onOpenAgentBotSetup={onOpenAgentBotSetup}
            />
          </div>
        </div>
      )}
    </section>
  );
}

interface WorkingTreeFileRowProps {
  file: WorkingTreeFile;
  isActive: boolean;
  isConfirmingDiscard: boolean;
  isBusy: boolean;
  onJumpToFile?: (filePath: string) => void;
  onStageFile?: (path: string) => void;
  onUnstageFile?: (path: string) => void;
  onRequestDiscard: (path: string) => void;
}

function WorkingTreeFileRow({
  file,
  isActive,
  isConfirmingDiscard,
  isBusy,
  onJumpToFile,
  onStageFile,
  onUnstageFile,
  onRequestDiscard,
}: WorkingTreeFileRowProps) {
  const meta = getFileStatusMeta(file.status);
  const badges = getWorkingTreeFileBadges(file);
  const canStageOrDiscard = file.unstaged || file.untracked;

  return (
    <li
      data-testid="wt-file-row"
      className={`flex items-center justify-between gap-2 rounded border px-2 py-1 transition-colors ${
        isConfirmingDiscard
          ? "border-red-500/50 bg-red-500/10"
          : isActive
            ? "border-[var(--gb-primary)]/50 bg-[var(--gb-primary)]/10"
            : "border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/60 hover:bg-[var(--gb-elevated)]/70"
      }`}
    >
      <button
        type="button"
        onClick={() => onJumpToFile?.(file.path)}
        data-testid="wt-file-jump-btn"
        title={`${file.path} へジャンプ`}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
      >
        <span
          className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold ${meta.badgeClass}`}
        >
          {meta.badge}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--gb-fg)]">
          {file.old_path ? `${file.old_path} → ${file.path}` : file.path}
        </span>
      </button>

      <div className="flex shrink-0 items-center gap-1">
        {badges.map((badge) => (
          <span
            key={badge.key}
            className={`rounded border px-1.5 py-0.2 font-mono text-[10px] ${badge.className}`}
          >
            {badge.label}
          </span>
        ))}

        {canStageOrDiscard && (
          <>
            <button
              type="button"
              disabled={isBusy || !onStageFile}
              onClick={() => onStageFile?.(file.path)}
              aria-label={`${file.path} をステージ (+)`}
              title="ステージ (+)"
              data-testid="wt-stage-btn"
              className="inline-flex items-center gap-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
            >
              <Plus className="h-2.5 w-2.5" />
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onRequestDiscard(file.path)}
              aria-label={`${file.path} の変更を破棄 (↩)`}
              title="変更を破棄 (↩)"
              data-testid="wt-discard-btn"
              className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 font-mono text-[10px] disabled:opacity-40 ${
                isConfirmingDiscard
                  ? "border-red-400 bg-red-500/25 text-red-200"
                  : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:border-red-500/50 hover:text-red-300"
              }`}
            >
              {isConfirmingDiscard ? (
                <Check className="h-2.5 w-2.5" />
              ) : (
                <Undo2 className="h-2.5 w-2.5" />
              )}
            </button>
          </>
        )}

        {file.staged && (
          <button
            type="button"
            disabled={isBusy || !onUnstageFile}
            onClick={() => onUnstageFile?.(file.path)}
            aria-label={`${file.path} をアンステージ (-)`}
            title="アンステージ (-)"
            data-testid="wt-unstage-btn"
            className="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 hover:bg-amber-500/20 disabled:opacity-40"
          >
            <Minus className="h-2.5 w-2.5" />
          </button>
        )}
      </div>
    </li>
  );
}
