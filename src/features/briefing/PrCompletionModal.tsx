import {
  AlertCircle,
  Archive,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquareQuote,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type {
  AiProviderKind,
  ClosePrRequest,
  GhContextItem,
  MergePrMethod,
  MergePrRequest,
  PrActionResult,
  PrReviewVerdict,
  SubmitPrReviewRequest,
} from "../../generated/bindings";
import { mergeDictatedText, VoiceDictateButton } from "../voice/VoiceDictateButton";
import {
  type ActiveReviewThreadSummary,
  buildLgtmReviewRequest,
  formatBriefingError,
  formatGhBranchSummary,
  formatReviewThreadQuote,
  invokeClosePullRequest,
  invokeMergePullRequest,
  invokeSubmitPrReview,
  isOverlayDismissKey,
  isPrClosedOrMergedResult,
  isSafeExternalUrl,
  isTauriRuntime,
  MERGE_PR_METHOD_LABELS,
  PR_REVIEW_VERDICT_LABELS,
} from "./briefingModel";

export type { ActiveReviewThreadSummary };

export interface PrCompletionModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  prItem: GhContextItem | null;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  activeThreads?: readonly ActiveReviewThreadSummary[];
  linkedWorktreePath?: string | null;
  onRequestWorktreeCleanup?: (headRef: string | null) => void;
  onPrMutated?: (result: PrActionResult) => void | Promise<void>;
  onSubmitReview?: (request: SubmitPrReviewRequest) => Promise<PrActionResult>;
  onMergePr?: (request: MergePrRequest) => Promise<PrActionResult>;
  onClosePr?: (request: ClosePrRequest) => Promise<PrActionResult>;
  initialActionResult?: PrActionResult | null;
}

const VERDICT_OPTIONS: readonly PrReviewVerdict[] = ["approve", "request_changes", "comment"];
const MERGE_METHOD_OPTIONS: readonly MergePrMethod[] = ["merge", "squash", "rebase"];

/**
 * PR review submission (`LGTM (Approve)` / detailed verdict with quote insertion),
 * `Merge PR`, `Close PR`, and post-completion worktree cleanup prompt modal.
 */
export function PrCompletionModal({
  isOpen,
  onClose,
  repoPath,
  prItem,
  provider = "agy",
  modelId = "",
  availableModelIds = [],
  activeThreads = [],
  linkedWorktreePath = null,
  onRequestWorktreeCleanup,
  onPrMutated,
  onSubmitReview,
  onMergePr,
  onClosePr,
  initialActionResult = null,
}: PrCompletionModalProps) {
  const [verdict, setVerdict] = useState<PrReviewVerdict>("approve");
  const [reviewBody, setReviewBody] = useState("");
  const [mergeMethod, setMergeMethod] = useState<MergePrMethod>("squash");
  const [mergeDeleteBranch, setMergeDeleteBranch] = useState(true);
  const [closeComment, setCloseComment] = useState("");
  const [closeDeleteBranch, setCloseDeleteBranch] = useState(false);

  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<PrActionResult | null>(initialActionResult);

  useEffect(() => {
    setActionResult(initialActionResult);
  }, [initialActionResult]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOverlayDismissKey(e.key)) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const prNumber = prItem?.kind === "pull_request" ? prItem.number : null;
  const branchSummary = prItem ? formatGhBranchSummary(prItem) : null;
  const canInvokeSubmit =
    Boolean(prNumber) && (Boolean(onSubmitReview) || (Boolean(repoPath) && isTauriRuntime()));
  const canInvokeMerge =
    Boolean(prNumber) && (Boolean(onMergePr) || (Boolean(repoPath) && isTauriRuntime()));
  const canInvokeClose =
    Boolean(prNumber) && (Boolean(onClosePr) || (Boolean(repoPath) && isTauriRuntime()));
  const isBusy = submittingAction !== null;

  async function executeAction(actionName: string, runner: () => Promise<PrActionResult>) {
    if (isBusy) return;
    setError(null);
    setSubmittingAction(actionName);
    try {
      const result = await runner();
      setActionResult(result);
      await onPrMutated?.(result);
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setSubmittingAction(null);
    }
  }

  async function handleQuickLgtm() {
    if (!prNumber) return;
    const req = buildLgtmReviewRequest(repoPath ?? "", prNumber);
    await executeAction("lgtm", () =>
      onSubmitReview ? onSubmitReview(req) : invokeSubmitPrReview(req),
    );
  }

  async function handleSubmitDetailedReview() {
    if (!prNumber) return;
    if (verdict === "request_changes" && !reviewBody.trim()) {
      setError("Request Changes の場合は修正理由のコメントを入力してください。");
      return;
    }
    const req: SubmitPrReviewRequest = {
      repo_path: repoPath ?? "",
      pr_number: prNumber,
      verdict,
      body: reviewBody.trim(),
    };
    await executeAction("review", () =>
      onSubmitReview ? onSubmitReview(req) : invokeSubmitPrReview(req),
    );
  }

  async function handleMergePr() {
    if (!prNumber) return;
    const req: MergePrRequest = {
      repo_path: repoPath ?? "",
      pr_number: prNumber,
      method: mergeMethod,
      delete_branch: mergeDeleteBranch,
    };
    await executeAction("merge", () => (onMergePr ? onMergePr(req) : invokeMergePullRequest(req)));
  }

  async function handleClosePr() {
    if (!prNumber) return;
    const req: ClosePrRequest = {
      repo_path: repoPath ?? "",
      pr_number: prNumber,
      comment: closeComment.trim() || null,
      delete_branch: closeDeleteBranch,
    };
    await executeAction("close", () => (onClosePr ? onClosePr(req) : invokeClosePullRequest(req)));
  }

  function handleInsertThreadQuotes() {
    if (activeThreads.length === 0) return;
    const quoted = activeThreads.map(formatReviewThreadQuote).join("\n\n");
    setReviewBody((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${quoted}` : quoted));
  }

  const showCleanupPrompt =
    isPrClosedOrMergedResult(actionResult) &&
    (Boolean(linkedWorktreePath) || Boolean(onRequestWorktreeCleanup));
  const cleanupHeadRef = actionResult?.head_ref ?? prItem?.head_ref ?? null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="PR レビュー提出と完了アクション"
      data-testid="pr-completion-modal"
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-12 pb-10"
    >
      <button
        type="button"
        aria-label="背景をクリックして閉じる"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 bg-black/60 backdrop-blur-xs"
      />

      <div className="relative z-10 flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-elevated)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <GitPullRequest className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
            <div className="min-w-0">
              <h2 className="truncate font-semibold text-sm text-[var(--gb-fg)]">
                {prItem && prItem.kind === "pull_request"
                  ? `PR #${prItem.number}: ${prItem.title}`
                  : "PR レビュー提出・完了アクション"}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--gb-muted)]">
                {branchSummary && (
                  <span className="inline-flex items-center gap-1 font-mono">
                    <GitBranch className="h-3 w-3" />
                    <span>{branchSummary}</span>
                  </span>
                )}
                {isSafeExternalUrl(prItem?.url) && (
                  <a
                    href={prItem.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-blue-300 hover:underline"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>GitHub で開く</span>
                  </a>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="PR 完了モーダルを閉じる"
            data-testid="pr-completion-close-btn"
            className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
            <span className="font-mono text-[10px]">Esc</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {!prNumber && (
            <div
              data-testid="pr-completion-no-pr"
              className="rounded-lg border border-dashed border-[var(--gb-border)] bg-[var(--gb-bg)]/60 p-4 text-center text-[var(--gb-muted)]"
            >
              対象の Pull Request を選択すると、レビュー提出・マージ・クローズを実行できます。
            </div>
          )}

          {error && (
            <div
              data-testid="pr-completion-error"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3 py-2 text-red-200"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--gb-error)]" />
              <span>{error}</span>
            </div>
          )}

          {actionResult && (
            <div
              data-testid="pr-action-result"
              className="space-y-2 rounded-lg border border-[var(--gb-success)]/45 bg-[var(--gb-success)]/10 p-3 text-emerald-200"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--gb-success)]" />
                  <span>{actionResult.summary}</span>
                </div>
                {isSafeExternalUrl(actionResult.url) && (
                  <a
                    href={actionResult.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-blue-300 hover:underline"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>確認</span>
                  </a>
                )}
              </div>

              {showCleanupPrompt && (
                <div
                  data-testid="pr-worktree-cleanup-prompt"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-2 text-[var(--gb-fg)]"
                >
                  <div className="flex items-center gap-2">
                    <FolderGit2 className="h-4 w-4 shrink-0 text-[var(--gb-amber)]" />
                    <div>
                      <div className="font-medium">作業用ワークツリーを掃除しますか？</div>
                      <div className="font-mono text-[10px] text-[var(--gb-muted)]">
                        {linkedWorktreePath
                          ? linkedWorktreePath
                          : cleanupHeadRef
                            ? `関連ブランチ: ${cleanupHeadRef}`
                            : "不要になった作業用ワークツリーを確認できます"}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRequestWorktreeCleanup?.(cleanupHeadRef)}
                    data-testid="pr-worktree-cleanup-btn"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-amber)]/50 bg-[var(--gb-amber)]/15 px-3 py-1 font-medium text-[11px] text-amber-200 hover:bg-[var(--gb-amber)]/25"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>ワークツリーを整理する</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* 1-Click Quick LGTM */}
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
            <div>
              <h3 className="font-semibold text-xs text-[var(--gb-fg)]">クイック承認</h3>
              <p className="text-[11px] text-[var(--gb-muted)]">
                問題なければ 1 クリックで Approve レビューを送信します。
              </p>
            </div>
            <button
              type="button"
              disabled={!canInvokeSubmit || isBusy}
              onClick={() => void handleQuickLgtm()}
              data-testid="pr-quick-lgtm-btn"
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-success)] px-3.5 py-1.5 font-semibold text-xs text-slate-950 transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {submittingAction === "lgtm" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              <span>LGTM (Approve)</span>
            </button>
          </section>

          {/* Detailed Review Submission */}
          <section className="space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-xs text-[var(--gb-fg)]">詳細レビューを提出</h3>
              <div className="flex flex-wrap items-center gap-1.5">
                <VoiceDictateButton
                  kind="pr_reply"
                  repoPath={repoPath}
                  provider={provider}
                  modelId={modelId}
                  availableModelIds={availableModelIds}
                  disabled={isBusy}
                  label="音声でレビュー入力"
                  onApplyText={(text) => setReviewBody((prev) => mergeDictatedText(prev, text))}
                />
                <button
                  type="button"
                  disabled={activeThreads.length === 0}
                  onClick={handleInsertThreadQuotes}
                  data-testid="pr-insert-quote-btn"
                  title={
                    activeThreads.length > 0
                      ? "アクティブな確認スレッドの質問・回答を Markdown 引用として挿入"
                      : "引用できる確認スレッドがまだありません"
                  }
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
                >
                  <MessageSquareQuote className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                  <span>
                    確認スレッドから引用を挿入
                    {activeThreads.length > 0 ? ` (${activeThreads.length}件)` : ""}
                  </span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {VERDICT_OPTIONS.map((option) => {
                const selected = verdict === option;
                return (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setVerdict(option)}
                    aria-pressed={selected}
                    data-testid={`pr-verdict-${option}`}
                    className={`rounded-md border px-2.5 py-1 font-medium text-[11px] transition-colors ${
                      selected
                        ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
                        : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                    }`}
                  >
                    {PR_REVIEW_VERDICT_LABELS[option]}
                  </button>
                );
              })}
            </div>

            <textarea
              rows={4}
              value={reviewBody}
              onChange={(e) => setReviewBody(e.target.value)}
              placeholder="レビューコメント（Markdown 対応）を入力..."
              aria-label="レビューコメント"
              data-testid="pr-review-body-input"
              className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-2 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
            />

            <div className="flex justify-end">
              <button
                type="button"
                disabled={!canInvokeSubmit || isBusy}
                onClick={() => void handleSubmitDetailedReview()}
                data-testid="pr-submit-review-btn"
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {submittingAction === "review" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                <span>レビューを提出</span>
              </button>
            </div>
          </section>

          {/* Merge PR & Close PR */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* Merge PR */}
            <section className="space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
              <h3 className="flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-fg)]">
                <GitMerge className="h-3.5 w-3.5 text-[var(--gb-purple)]" />
                <span>Merge PR</span>
              </h3>

              <div className="flex flex-wrap gap-1.5">
                {MERGE_METHOD_OPTIONS.map((method) => {
                  const selected = mergeMethod === method;
                  return (
                    <button
                      key={method}
                      type="button"
                      onClick={() => setMergeMethod(method)}
                      aria-pressed={selected}
                      data-testid={`pr-merge-method-${method}`}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                        selected
                          ? "border-[var(--gb-purple)] bg-[var(--gb-purple)]/20 text-[var(--gb-fg)]"
                          : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                      }`}
                    >
                      {MERGE_PR_METHOD_LABELS[method]}
                    </button>
                  );
                })}
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[var(--gb-muted)]">
                <input
                  type="checkbox"
                  checked={mergeDeleteBranch}
                  onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                  data-testid="pr-merge-delete-branch-checkbox"
                  className="h-3.5 w-3.5 accent-[var(--gb-purple)]"
                />
                <span>マージ後にリモート/ローカルブランチを削除</span>
              </label>

              <button
                type="button"
                disabled={!canInvokeMerge || isBusy}
                onClick={() => void handleMergePr()}
                data-testid="pr-merge-btn"
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-purple)]/60 bg-[var(--gb-purple)]/20 px-3 py-1.5 font-medium text-xs text-purple-200 transition-colors hover:bg-[var(--gb-purple)]/30 disabled:opacity-40"
              >
                {submittingAction === "merge" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <GitMerge className="h-3.5 w-3.5" />
                )}
                <span>Merge PR</span>
              </button>
            </section>

            {/* Close PR */}
            <section className="space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-fg)]">
                  <Archive className="h-3.5 w-3.5 text-[var(--gb-error)]" />
                  <span>Close PR</span>
                </h3>
                <VoiceDictateButton
                  kind="pr_reply"
                  repoPath={repoPath}
                  provider={provider}
                  modelId={modelId}
                  availableModelIds={availableModelIds}
                  disabled={isBusy}
                  label="音声入力"
                  onApplyText={(text) =>
                    setCloseComment((prev) => mergeDictatedText(prev, text, true))
                  }
                />
              </div>

              <input
                type="text"
                value={closeComment}
                onChange={(e) => setCloseComment(e.target.value)}
                placeholder="クローズ理由コメント（任意）..."
                aria-label="クローズコメント"
                data-testid="pr-close-comment-input"
                className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1.5 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-error)]"
              />

              <label className="flex cursor-pointer items-center gap-2 text-[11px] text-[var(--gb-muted)]">
                <input
                  type="checkbox"
                  checked={closeDeleteBranch}
                  onChange={(e) => setCloseDeleteBranch(e.target.checked)}
                  data-testid="pr-close-delete-branch-checkbox"
                  className="h-3.5 w-3.5 accent-[var(--gb-error)]"
                />
                <span>クローズ後にブランチを削除</span>
              </label>

              <button
                type="button"
                disabled={!canInvokeClose || isBusy}
                onClick={() => void handleClosePr()}
                data-testid="pr-close-pr-btn"
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-error)]/55 bg-[var(--gb-error)]/15 px-3 py-1.5 font-medium text-xs text-red-200 transition-colors hover:bg-[var(--gb-error)]/25 disabled:opacity-40"
              >
                {submittingAction === "close" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Archive className="h-3.5 w-3.5" />
                )}
                <span>Close PR</span>
              </button>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
