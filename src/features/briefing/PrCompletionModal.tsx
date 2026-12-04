import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Bot,
  CheckCircle2,
  CircleDot,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquareCheck,
  MessageSquareQuote,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import type {
  AgentBotStatus,
  AiProviderKind,
  ClosePrRequest,
  EffortLevel,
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
  buildConfirmCommentAndMergeNote,
  buildLgtmReviewRequest,
  executeConfirmCommentAndMerge,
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
  resolvePrApprovalEligibility,
} from "./briefingModel";
import { normalizeGhStateBadge } from "./prReadingHelpers";
import { followReviewLink } from "./reviewLinks";

const PrReadingWorkspace = lazy(async () => ({
  default: (await import("./PrReadingWorkspace")).PrReadingWorkspace,
}));
const IssueReadingWorkspace = lazy(async () => ({
  default: (await import("./IssueReadingWorkspace")).IssueReadingWorkspace,
}));

export type { ActiveReviewThreadSummary };

export interface PrCompletionModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  prItem: GhContextItem | null;
  agentBotStatus?: AgentBotStatus | null;
  onOpenAgentBotSetup?: () => void;
  provider?: AiProviderKind;
  modelId?: string;
  effort?: EffortLevel;
  availableModelIds?: readonly string[];
  activeThreads?: readonly ActiveReviewThreadSummary[];
  linkedWorktreePath?: string | null;
  onRequestWorktreeCleanup?: (headRef: string | null) => void;
  onPrMutated?: (result: PrActionResult) => void | Promise<void>;
  onSubmitReview?: (request: SubmitPrReviewRequest) => Promise<PrActionResult>;
  onMergePr?: (request: MergePrRequest) => Promise<PrActionResult>;
  onClosePr?: (request: ClosePrRequest) => Promise<PrActionResult>;
  onOpenPrDiff?: (prNumber: number) => void | Promise<void>;
  onOpenCommitDiff?: (commitOid: string, prNumber: number) => void | Promise<void>;
  onOpenBriefMe?: (item: GhContextItem) => void;
  onSwitchItem?: (item: GhContextItem) => void;
  initialActionResult?: PrActionResult | null;
}

const VERDICT_OPTIONS: readonly PrReviewVerdict[] = ["approve", "request_changes", "comment"];
const MERGE_METHOD_OPTIONS: readonly MergePrMethod[] = ["merge", "squash", "rebase"];

/**
 * PR review submission (`LGTM (Approve)` / detailed verdict with quote insertion),
 * creator-aware Bot approval / self-PR safety guard (`--comment` + Merge and Agent Bot setup),
 * `Merge PR`, `Close PR`, and post-completion worktree cleanup prompt modal.
 */
export function PrCompletionModal({
  isOpen,
  onClose,
  repoPath,
  prItem,
  agentBotStatus = null,
  onOpenAgentBotSetup,
  provider = "agy",
  modelId = "",
  effort = "high",
  availableModelIds = [],
  activeThreads = [],
  linkedWorktreePath = null,
  onRequestWorktreeCleanup,
  onPrMutated,
  onSubmitReview,
  onMergePr,
  onClosePr,
  onOpenPrDiff,
  onOpenCommitDiff,
  onOpenBriefMe,
  onSwitchItem,
  initialActionResult = null,
}: PrCompletionModalProps) {
  const [drawer, setDrawer] = useState<"review" | "merge" | "more" | null>(null);
  const [verdict, setVerdict] = useState<PrReviewVerdict>("approve");
  const [reviewBody, setReviewBody] = useState("");
  const [mergeMethod, setMergeMethod] = useState<MergePrMethod>("squash");
  const [mergeDeleteBranch, setMergeDeleteBranch] = useState(true);
  const [closeComment, setCloseComment] = useState("");
  const [closeDeleteBranch, setCloseDeleteBranch] = useState(false);

  const [dictating, setDictating] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<string | null>(null);
  const [openingPrDiff, setOpeningPrDiff] = useState(false);
  const [issueLiveState, setIssueLiveState] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<PrActionResult | null>(initialActionResult);

  const targetItemKey = prItem ? `${prItem.kind}:${prItem.number}` : null;
  const approval = resolvePrApprovalEligibility(prItem, agentBotStatus);
  const effectiveVerdict: PrReviewVerdict =
    !approval.canApprove && verdict === "approve" ? "comment" : verdict;

  useEffect(() => {
    setActionResult(initialActionResult);
    if (!isOpen && targetItemKey === null) return;
    setError(null);
    setDrawer(null);
    setDictating(false);
    setReviewBody("");
    setCloseComment("");
    setSubmittingAction(null);
    setOpeningPrDiff(false);
    setIssueLiveState(null);
    setVerdict("approve");
  }, [isOpen, targetItemKey, initialActionResult]);

  useEffect(() => {
    if (!approval.canApprove && verdict === "approve") {
      setVerdict("comment");
    }
  }, [approval.canApprove, verdict]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOverlayDismissKey(e.key) && !dictating && !submittingAction) {
        e.preventDefault();
        if (drawer) setDrawer(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, drawer, dictating, submittingAction]);

  if (!isOpen) {
    return null;
  }

  const isIssueMode = prItem?.kind === "issue";
  const issueNumber = isIssueMode ? prItem.number : null;
  const prNumber = prItem?.kind === "pull_request" ? prItem.number : null;
  const branchSummary = !isIssueMode && prItem ? formatGhBranchSummary(prItem) : null;
  const stateBadge = prItem
    ? normalizeGhStateBadge(isIssueMode ? (issueLiveState ?? prItem.state) : prItem.state)
    : null;
  const canInvokeSubmit =
    !isIssueMode &&
    !isPrClosedOrMergedResult(actionResult) &&
    Boolean(prNumber) &&
    (Boolean(onSubmitReview) || (Boolean(repoPath) && isTauriRuntime()));
  const canInvokeMerge =
    !isIssueMode &&
    !isPrClosedOrMergedResult(actionResult) &&
    Boolean(prNumber) &&
    (Boolean(onMergePr) || (Boolean(repoPath) && isTauriRuntime()));
  const canInvokeClose =
    !isIssueMode &&
    !isPrClosedOrMergedResult(actionResult) &&
    Boolean(prNumber) &&
    (Boolean(onClosePr) || (Boolean(repoPath) && isTauriRuntime()));
  const canInvokeConfirmAndMerge = canInvokeSubmit && canInvokeMerge;
  const isBusy = submittingAction !== null || dictating || openingPrDiff;
  const selfApproveDisabledTooltip = !approval.canApprove
    ? "自分が作成した PR は GitHub 仕様上 Approve できません。確認済みコメントを投稿して Merge をご利用ください。"
    : undefined;
  const defaultConfirmNote = buildConfirmCommentAndMergeNote({
    customComment: reviewBody,
    authorLogin: approval.authorLogin,
    viewerLogin: approval.viewerLogin,
  });

  async function executeAction(actionName: string, runner: () => Promise<PrActionResult>) {
    if (isBusy) return;
    setError(null);
    setSubmittingAction(actionName);
    try {
      const result = await runner();
      setActionResult(result);
      setDrawer(null);
      await onPrMutated?.(result);
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setSubmittingAction(null);
    }
  }

  async function handleQuickLgtm() {
    if (!prNumber) return;
    if (!approval.canApprove) {
      setError(approval.reason);
      return;
    }
    const req = buildLgtmReviewRequest(repoPath ?? "", prNumber);
    await executeAction("lgtm", () =>
      onSubmitReview ? onSubmitReview(req) : invokeSubmitPrReview(req),
    );
  }

  async function handleSubmitDetailedReview() {
    if (!prNumber) return;
    if (effectiveVerdict === "approve" && !approval.canApprove) {
      setError(approval.reason);
      return;
    }
    if (effectiveVerdict === "request_changes" && !reviewBody.trim()) {
      setError("Request Changes の場合は修正理由のコメントを入力してください。");
      return;
    }
    const req: SubmitPrReviewRequest = {
      repo_path: repoPath ?? "",
      pr_number: prNumber,
      verdict: effectiveVerdict,
      body: reviewBody.trim(),
    };
    await executeAction("review", () =>
      onSubmitReview ? onSubmitReview(req) : invokeSubmitPrReview(req),
    );
  }

  async function handleConfirmCommentAndMerge() {
    if (!prNumber) return;
    await executeAction("confirm_and_merge", () =>
      executeConfirmCommentAndMerge({
        repoPath: repoPath ?? "",
        prNumber,
        commentBody: reviewBody,
        authorLogin: approval.authorLogin,
        viewerLogin: approval.viewerLogin,
        mergeMethod,
        deleteBranch: mergeDeleteBranch,
        submitReview: onSubmitReview,
        mergePr: onMergePr,
      }),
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

  async function handleOpenPrDiffAction(targetPrNum: number) {
    if (!onOpenPrDiff || isBusy) return;
    setError(null);
    setOpeningPrDiff(true);
    try {
      await onOpenPrDiff(targetPrNum);
    } catch (err) {
      setError(formatBriefingError(err));
    } finally {
      setOpeningPrDiff(false);
    }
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
      aria-label="Issue・PR レビュー"
      data-testid="pr-completion-modal"
      className="fixed inset-0 z-50 flex items-stretch justify-center px-2 py-3 sm:px-4 sm:py-4"
    >
      <button
        type="button"
        aria-label="背景をクリックして閉じる"
        tabIndex={-1}
        disabled={isBusy}
        onClick={onClose}
        className="fixed inset-0 bg-black/70"
      />

      <div className="relative z-10 flex h-full w-full max-w-[1720px] flex-col overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Header */}
        <div
          data-testid="reading-modal-header"
          className="flex shrink-0 flex-col gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-4 sm:py-3"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
            {isIssueMode ? (
              <CircleDot className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gb-success)] sm:mt-0" />
            ) : (
              <GitPullRequest className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gb-teal)] sm:mt-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="min-w-0 break-words font-semibold text-sm text-[var(--gb-fg)]">
                  {isIssueMode && issueNumber ? (
                    <>
                      <span>Issue #{issueNumber}</span>
                      <span className="ml-2 font-normal text-xs text-[var(--gb-muted)]">
                        {prItem.title}
                      </span>
                    </>
                  ) : (
                    <>
                      Issue・PR レビュー
                      <span className="ml-2 font-normal text-xs text-[var(--gb-muted)]">
                        {prItem && prItem.kind === "pull_request"
                          ? `PR #${prItem.number}: ${prItem.title}`
                          : "PR レビュー提出・完了アクション"}
                      </span>
                    </>
                  )}
                </h2>
                {stateBadge && (
                  <span
                    data-testid="reading-modal-state-badge"
                    className={`gb-state-badge is-${stateBadge.tone}`}
                  >
                    {stateBadge.label}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--gb-muted)]">
                {branchSummary && (
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono">
                    <GitBranch className="h-3 w-3 shrink-0" />
                    <span className="truncate">{branchSummary}</span>
                  </span>
                )}
                {isSafeExternalUrl(prItem?.url) && (
                  <a
                    href={prItem.url}
                    onClick={(e) => followReviewLink(e, (m) => setError(m))}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 font-mono text-blue-300 hover:underline"
                  >
                    <ExternalLink className="h-3 w-3 shrink-0" />
                    <span>GitHub で開く</span>
                  </a>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            {prNumber && onOpenPrDiff && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleOpenPrDiffAction(prNumber)}
                data-testid="reading-modal-pr-diff-btn"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-2.5 py-1 text-xs font-medium text-teal-200 transition-colors hover:bg-[var(--gb-teal)]/25 disabled:opacity-40"
              >
                {openingPrDiff ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <FileDiff className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>差分を見る</span>
              </button>
            )}
            {prItem && onOpenBriefMe && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onOpenBriefMe(prItem)}
                data-testid="reading-modal-brief-me-btn"
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>Brief Me</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={isBusy}
              aria-label={isIssueMode ? "Issue 詳細モーダルを閉じる" : "PR 完了モーダルを閉じる"}
              data-testid="pr-completion-close-btn"
              className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              <X className="h-3.5 w-3.5" />
              <span className="font-mono text-[10px]">Esc</span>
            </button>
          </div>
        </div>

        {isIssueMode && issueNumber && repoPath && (
          <Suspense
            fallback={
              <p role="status" className="p-3 text-[var(--gb-muted)]">
                Issue ビューを準備中…
              </p>
            }
          >
            <IssueReadingWorkspace
              key={`${repoPath}:issue:${issueNumber}`}
              repoPath={repoPath}
              issueNumber={issueNumber}
              onOpenLinkedPr={onSwitchItem}
              onOpenPrDiff={onOpenPrDiff ? handleOpenPrDiffAction : undefined}
              onBriefMePr={onOpenBriefMe}
              onOverviewLoaded={(ov) => setIssueLiveState(ov.state)}
            />
          </Suspense>
        )}

        {!isIssueMode && prNumber && repoPath && (
          <Suspense
            fallback={
              <p role="status" className="p-3 text-[var(--gb-muted)]">
                原文ビューを準備中…
              </p>
            }
          >
            <PrReadingWorkspace
              key={`${repoPath}:pr:${prNumber}`}
              repoPath={repoPath}
              prNumber={prNumber}
              provider={provider}
              modelId={modelId}
              effort={effort}
              onOpenCommitDiff={onOpenCommitDiff}
            />
          </Suspense>
        )}
        <div className="shrink-0 max-h-[32%] overflow-y-auto px-3">
          {!isIssueMode && !prNumber && (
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
              className="flex items-start gap-2 rounded-lg border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3 py-2 text-red-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gb-error)]" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {actionResult && (
            <div
              data-testid="pr-action-result"
              className="space-y-2 rounded-lg border border-[var(--gb-success)]/45 bg-[var(--gb-success)]/10 p-3 text-emerald-200"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-start gap-2 font-medium sm:items-center">
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gb-success)] sm:mt-0" />
                  <span className="min-w-0 break-words">{actionResult.summary}</span>
                </div>
                {isSafeExternalUrl(actionResult.url) && (
                  <a
                    href={actionResult.url}
                    onClick={(e) => followReviewLink(e, (m) => setError(m))}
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
                  <div className="flex min-w-0 items-start gap-2 sm:items-center">
                    <FolderGit2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--gb-amber)] sm:mt-0" />
                    <div className="min-w-0">
                      <div className="font-medium">作業用ワークツリーを掃除しますか？</div>
                      <div className="break-all font-mono text-[10px] text-[var(--gb-muted)]">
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
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-amber)]/50 bg-[var(--gb-amber)]/15 px-3 py-1 font-medium text-[11px] text-amber-200 hover:bg-[var(--gb-amber)]/25 sm:w-auto"
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    <span>ワークツリーを整理する</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        {!isIssueMode && (
          <>
            <div
              hidden={!drawer}
              className="gb-action-drawer min-h-0 max-h-[50%] overflow-y-auto border-t border-[var(--gb-border)] bg-[var(--gb-surface)] p-3"
            >
              <div className="mb-2 flex items-center justify-between gap-2 text-[var(--gb-muted)]">
                <span>
                  PR #{prNumber} {branchSummary}
                </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setDrawer(null)}
                  aria-label="操作パネルを閉じる"
                >
                  戻る
                </button>
              </div>
              <div hidden={drawer !== "merge"}>
                {/* Self-Authored PR Safety Guard */}
                {prNumber && approval.status === "self_authored" && (
                  <section
                    data-testid="pr-self-authored-guard"
                    className="space-y-2.5 rounded-lg border border-[var(--gb-amber)]/50 bg-[var(--gb-amber)]/10 p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5 font-semibold text-xs text-amber-200">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--gb-amber)]" />
                        <span className="break-words">自己 PR 検知（Approve 不可）</span>
                      </div>
                      {approval.authorLogin && (
                        <span className="max-w-full truncate rounded-full border border-[var(--gb-amber)]/40 bg-[var(--gb-amber)]/15 px-2 py-0.5 font-mono text-[11px] text-amber-100">
                          作成: @{approval.authorLogin}
                        </span>
                      )}
                    </div>

                    <p className="break-words text-[11px] leading-relaxed text-amber-100/90">
                      {approval.reason}
                    </p>

                    <div className="flex flex-col gap-2">
                      <button
                        type="button"
                        disabled={!canInvokeConfirmAndMerge || isBusy}
                        onClick={() => void handleConfirmCommentAndMerge()}
                        data-testid="pr-confirm-comment-merge-btn"
                        title={`確認済みコメント（--comment）を投稿後に ${MERGE_PR_METHOD_LABELS[mergeMethod]} でマージします`}
                        className="inline-flex w-full max-w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-amber)]/60 bg-[var(--gb-amber)]/20 px-3 py-2 text-center font-semibold text-xs text-amber-100 whitespace-normal transition-colors hover:bg-[var(--gb-amber)]/30 disabled:opacity-40"
                      >
                        {submittingAction === "confirm_and_merge" ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                        ) : (
                          <MessageSquareCheck className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]" />
                        )}
                        <span>確認済みコメントを投稿して Merge</span>
                      </button>

                      <p
                        data-testid="pr-confirm-comment-note"
                        className="break-words text-[10px] leading-relaxed text-amber-200/80"
                      >
                        送信内容: 「{defaultConfirmNote}」 → {MERGE_PR_METHOD_LABELS[mergeMethod]}
                      </p>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onOpenAgentBotSetup?.()}
                        data-testid="pr-open-agent-bot-setup-btn"
                        className="inline-flex w-full max-w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-center font-medium text-[11px] text-[var(--gb-fg)] whitespace-normal transition-colors hover:border-[var(--gb-teal)] disabled:opacity-40"
                      >
                        <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                        <span>次回から Agent Bot 名義で PR を作成する設定</span>
                      </button>
                    </div>
                  </section>
                )}
              </div>
              <div hidden={drawer !== "review"}>
                {/* Detailed Review Submission */}
                <section className="space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
                      詳細レビューを提出
                    </h3>
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                      <VoiceDictateButton
                        kind="pr_reply"
                        repoPath={repoPath}
                        provider={provider}
                        modelId={modelId}
                        availableModelIds={availableModelIds}
                        onBusyChange={setDictating}
                        disabled={submittingAction !== null}
                        label="音声でレビュー入力"
                        onApplyText={(text) =>
                          setReviewBody((prev) => mergeDictatedText(prev, text))
                        }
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
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-left text-[11px] text-[var(--gb-fg)] whitespace-normal hover:border-[var(--gb-primary)] disabled:opacity-40"
                      >
                        <MessageSquareQuote className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                        <span>
                          確認スレッドから引用を挿入
                          {activeThreads.length > 0 ? ` (${activeThreads.length}件)` : ""}
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {VERDICT_OPTIONS.map((option) => {
                      const isDisabled = option === "approve" && !approval.canApprove;
                      const selected = !isDisabled && effectiveVerdict === option;
                      return (
                        <button
                          key={option}
                          type="button"
                          disabled={isDisabled}
                          onClick={() => {
                            if (!isDisabled) {
                              setVerdict(option);
                            }
                          }}
                          title={isDisabled ? selfApproveDisabledTooltip : undefined}
                          aria-pressed={selected}
                          data-testid={`pr-verdict-${option}`}
                          className={`rounded-md border px-2.5 py-1 font-medium text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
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

                  {!approval.canApprove && (
                    <p className="break-words text-[10px] text-amber-200/85">
                      自己 PR のため Approve は無効です（Comment または Request Changes
                      を選択できます）。
                    </p>
                  )}

                  <textarea
                    rows={4}
                    value={reviewBody}
                    onChange={(e) => setReviewBody(e.target.value)}
                    placeholder="レビューコメント（Markdown 対応）を入力..."
                    aria-label="レビューコメント"
                    data-testid="pr-review-body-input"
                    className="w-full min-w-0 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-2 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
                  />

                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!canInvokeSubmit || isBusy}
                      onClick={() => void handleSubmitDetailedReview()}
                      data-testid="pr-submit-review-btn"
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-40 sm:w-auto"
                    >
                      {submittingAction === "review" ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      ) : (
                        <Send className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>レビューを提出</span>
                    </button>
                  </div>
                </section>
              </div>
              <div hidden={drawer !== "merge"}>
                {/* Merge PR */}
                <section className="min-w-0 space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
                  <h3 className="flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-fg)]">
                    <GitMerge className="h-3.5 w-3.5 shrink-0 text-[var(--gb-purple)]" />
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

                  <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[11px] text-[var(--gb-muted)]">
                    <input
                      type="checkbox"
                      checked={mergeDeleteBranch}
                      onChange={(e) => setMergeDeleteBranch(e.target.checked)}
                      data-testid="pr-merge-delete-branch-checkbox"
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--gb-purple)]"
                    />
                    <span className="min-w-0 break-words">
                      マージ後にリモート/ローカルブランチを削除
                    </span>
                  </label>

                  <button
                    type="button"
                    disabled={!canInvokeMerge || isBusy}
                    onClick={() => void handleMergePr()}
                    data-testid="pr-merge-btn"
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-purple)]/60 bg-[var(--gb-purple)]/20 px-3 py-1.5 font-medium text-xs text-purple-200 transition-colors hover:bg-[var(--gb-purple)]/30 disabled:opacity-40"
                  >
                    {submittingAction === "merge" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <GitMerge className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>Merge PR</span>
                  </button>
                </section>
              </div>
              <div hidden={drawer !== "more"}>
                {/* Close PR */}
                <section className="min-w-0 space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-fg)]">
                      <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
                      <span>Close PR</span>
                    </h3>
                    <VoiceDictateButton
                      kind="pr_reply"
                      repoPath={repoPath}
                      provider={provider}
                      modelId={modelId}
                      availableModelIds={availableModelIds}
                      disabled={submittingAction !== null}
                      onBusyChange={setDictating}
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
                    className="w-full min-w-0 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1.5 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-error)]"
                  />

                  <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[11px] text-[var(--gb-muted)]">
                    <input
                      type="checkbox"
                      checked={closeDeleteBranch}
                      onChange={(e) => setCloseDeleteBranch(e.target.checked)}
                      data-testid="pr-close-delete-branch-checkbox"
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--gb-error)]"
                    />
                    <span className="min-w-0 break-words">クローズ後にブランチを削除</span>
                  </label>

                  <button
                    type="button"
                    disabled={!canInvokeClose || isBusy}
                    onClick={() => void handleClosePr()}
                    data-testid="pr-close-pr-btn"
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--gb-error)]/55 bg-[var(--gb-error)]/15 px-3 py-1.5 font-medium text-xs text-red-200 transition-colors hover:bg-[var(--gb-error)]/25 disabled:opacity-40"
                  >
                    {submittingAction === "close" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <Archive className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>Close PR</span>
                  </button>
                </section>
              </div>
            </div>
            <footer className="gb-review-footer">
              <div className="mr-auto min-w-0 text-[11px] text-[var(--gb-muted)]">
                {approval.status === "bot_authored" ? (
                  <span data-testid="pr-bot-authored-banner">
                    <Bot className="inline" /> 作成: {approval.authorLogin}（Agent Bot） · @
                    {approval.viewerLogin} で Approve 可
                  </span>
                ) : approval.status === "self_authored" ? (
                  "自己 PR（Approve 不可）"
                ) : approval.authorLogin ? (
                  `作成: @${approval.authorLogin} · ログイン中 @${approval.viewerLogin ?? "未確認"} で Approve 可`
                ) : (
                  "レビュー"
                )}
              </div>
              <button
                type="button"
                disabled={!canInvokeSubmit || isBusy}
                onClick={() => {
                  setVerdict("comment");
                  setDrawer("review");
                }}
              >
                コメント
              </button>
              <button
                type="button"
                disabled={!canInvokeSubmit || isBusy}
                onClick={() => {
                  setVerdict("request_changes");
                  setDrawer("review");
                }}
              >
                変更を依頼
              </button>
              <button
                type="button"
                className="gb-approve"
                disabled={!canInvokeSubmit || !approval.canApprove || isBusy}
                title={selfApproveDisabledTooltip}
                data-testid="pr-quick-lgtm-btn"
                onClick={() => void handleQuickLgtm()}
              >
                <CheckCircle2 /> LGTM (Approve)
              </button>
              <button
                type="button"
                className="gb-merge"
                disabled={!canInvokeMerge || isBusy}
                onClick={() => setDrawer(drawer === "merge" ? null : "merge")}
              >
                <GitMerge /> マージ…
              </button>
              <button
                type="button"
                disabled={!canInvokeClose || isBusy}
                aria-label="その他の操作"
                onClick={() => setDrawer(drawer === "more" ? null : "more")}
              >
                •••
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
