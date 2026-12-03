import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Loader2,
  Lock,
  ShieldCheck,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type {
  AgentBotStatus,
  AiProviderKind,
  CreateBotPullRequestRequest,
  CreateBotPullRequestResult,
} from "../../generated/bindings";
import { mergeDictatedText, VoiceDictateButton } from "../voice/VoiceDictateButton";
import {
  buildCreateBotPrRequest,
  formatAgentAuthError,
  invokeCreatePullRequestAsBot,
  invokeGetAgentBotStatus,
  isOverlayDismissKey,
  isSafeExternalUrl,
  isTauriRuntime,
  NON_TAURI_AGENT_AUTH_GUIDANCE,
  resolveBotActorLogin,
  resolveHeadBranchCandidates,
  sanitizeAgentAuthUiText,
  validateCreateBotPrInput,
} from "./agentAuthModel";

export interface CreateBotPrModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  agentBotStatus?: AgentBotStatus | null;
  currentHeadBranch?: string | null;
  headBranchCandidates?: readonly string[];
  baseBranchCandidates?: readonly string[];
  defaultBaseBranch?: string;
  initialHeadBranch?: string | null;
  initialTitle?: string;
  initialBody?: string;
  initialPushFirst?: boolean;
  initialDraft?: boolean;
  provider?: AiProviderKind;
  modelId?: string;
  availableModelIds?: readonly string[];
  onPrCreated?: (result: CreateBotPullRequestResult) => void | Promise<void>;
  onProceedToReview?: (result: CreateBotPullRequestResult) => void;
  onOpenAgentBotSetup?: () => void;
  onCreatePullRequestAsBot?: (
    request: CreateBotPullRequestRequest,
  ) => Promise<CreateBotPullRequestResult>;
  initialCreatedResult?: CreateBotPullRequestResult | null;
}

/**
 * Laptop-friendly modal for pushing the active branch and opening a Pull Request
 * under the user's personal Agent Bot identity so the human reviewer can Approve safely.
 */
export function CreateBotPrModal({
  isOpen,
  onClose,
  repoPath,
  agentBotStatus: agentBotStatusProp,
  currentHeadBranch = null,
  headBranchCandidates = [],
  baseBranchCandidates = [],
  defaultBaseBranch = "main",
  initialHeadBranch = null,
  initialTitle = "",
  initialBody = "",
  initialPushFirst = true,
  initialDraft = false,
  provider = "agy",
  modelId = "",
  availableModelIds = [],
  onPrCreated,
  onProceedToReview,
  onOpenAgentBotSetup,
  onCreatePullRequestAsBot,
  initialCreatedResult = null,
}: CreateBotPrModalProps) {
  const candidates = resolveHeadBranchCandidates({
    headBranchCandidates,
    currentHeadBranch,
    initialHeadBranch,
  });
  const baseCandidates = resolveHeadBranchCandidates({
    headBranchCandidates: baseBranchCandidates,
    currentHeadBranch: defaultBaseBranch,
  });

  const [loadedBotStatus, setLoadedBotStatus] = useState<AgentBotStatus | null>(
    agentBotStatusProp ?? null,
  );
  const [headBranch, setHeadBranch] = useState<string>(
    initialHeadBranch?.trim() || currentHeadBranch?.trim() || candidates[0] || "",
  );
  const [baseBranch, setBaseBranch] = useState<string>(defaultBaseBranch || "main");
  const [title, setTitle] = useState<string>(initialTitle);
  const [body, setBody] = useState<string>(initialBody);
  const [pushFirst, setPushFirst] = useState<boolean>(initialPushFirst);
  const [draft, setDraft] = useState<boolean>(initialDraft);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<CreateBotPullRequestResult | null>(
    initialCreatedResult,
  );

  useEffect(() => {
    if (agentBotStatusProp !== undefined) {
      setLoadedBotStatus(agentBotStatusProp);
    }
  }, [agentBotStatusProp]);

  useEffect(() => {
    setCreatedResult(initialCreatedResult);
  }, [initialCreatedResult]);

  const firstCandidate = candidates[0] ?? "";

  useEffect(() => {
    if (!isOpen) return;
    const nextHead = initialHeadBranch?.trim() || currentHeadBranch?.trim() || firstCandidate || "";
    setHeadBranch(nextHead);
    setBaseBranch(defaultBaseBranch || "main");
    setTitle(initialTitle);
    setBody(initialBody);
    setPushFirst(initialPushFirst);
    setDraft(initialDraft);
    setError(null);
    setCreatedResult(initialCreatedResult);
  }, [
    isOpen,
    initialHeadBranch,
    currentHeadBranch,
    firstCandidate,
    defaultBaseBranch,
    initialTitle,
    initialBody,
    initialPushFirst,
    initialDraft,
    initialCreatedResult,
  ]);

  useEffect(() => {
    if (!isOpen || agentBotStatusProp !== undefined || !isTauriRuntime()) return;
    let cancelled = false;
    invokeGetAgentBotStatus()
      .then((status) => {
        if (!cancelled) {
          setLoadedBotStatus(status);
        }
      })
      .catch(() => {
        // Keep null if Agent Bot status cannot be fetched yet.
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, agentBotStatusProp]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isOverlayDismissKey(event.key)) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const effectiveBotStatus = agentBotStatusProp ?? loadedBotStatus;
  const botActorLogin = resolveBotActorLogin(effectiveBotStatus);
  const viewerLogin = effectiveBotStatus?.viewer_login?.trim() || null;
  const tauriActive = isTauriRuntime();
  const canSubmitViaHandler = Boolean(onCreatePullRequestAsBot) || tauriActive;
  const isBotConfigured = effectiveBotStatus ? effectiveBotStatus.configured : true;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;

    const validationError = validateCreateBotPrInput({
      repoPath,
      headBranch,
      baseBranch,
      title,
    });
    if (validationError) {
      setError(validationError);
      return;
    }

    if (!canSubmitViaHandler) {
      setError(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const request = buildCreateBotPrRequest({
        repoPath: repoPath ?? "",
        headBranch,
        baseBranch,
        title,
        body,
        draft,
        pushFirst,
      });
      const result = onCreatePullRequestAsBot
        ? await onCreatePullRequestAsBot(request)
        : await invokeCreatePullRequestAsBot(request);
      setCreatedResult(result);
      await onPrCreated?.(result);
    } catch (err) {
      setError(formatAgentAuthError(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Agent Bot 名義で Push & Pull Request 作成"
      data-testid="create-bot-pr-modal"
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-10 pb-8"
    >
      <button
        type="button"
        aria-label="背景をクリックして閉じる"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 bg-black/70"
      />

      <div className="relative z-10 flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-elevated)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <GitPullRequest className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
            <h2 className="truncate font-semibold text-sm text-[var(--gb-fg)]">
              Agent Bot 名義で Push & Pull Request 作成
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Bot PR 作成モーダルを閉じる"
            data-testid="bot-pr-close-btn"
            className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          >
            <X className="h-3.5 w-3.5" />
            <span className="font-mono text-[10px]">Esc</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4"
        >
          {/* Role Separation Banner */}
          <div
            data-testid="bot-pr-role-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/10 px-3.5 py-2 text-[11px]"
          >
            <div className="flex items-center gap-1.5">
              <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span className="text-[var(--gb-muted)]">Push & PR 作成者:</span>
              <span
                data-testid="bot-pr-actor-display"
                className="font-mono font-semibold text-[var(--gb-teal)]"
              >
                {botActorLogin ?? "未連携 (Agent Bot)"}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span className="text-[var(--gb-muted)]">Approve 担当:</span>
              <span
                data-testid="bot-pr-viewer-display"
                className="font-mono font-semibold text-[var(--gb-teal)]"
              >
                {viewerLogin ? `@${viewerLogin}（本人）` : "人間アカウント（未確認）"}
              </span>
            </div>
          </div>

          {!tauriActive && !onCreatePullRequestAsBot && (
            <div
              data-testid="bot-pr-non-tauri-notice"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-2 text-[11px] text-[var(--gb-muted)]"
            >
              <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span>{NON_TAURI_AGENT_AUTH_GUIDANCE}</span>
            </div>
          )}

          {effectiveBotStatus && !isBotConfigured && (
            <div
              data-testid="bot-pr-unconfigured-warning"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--gb-amber)]/45 bg-[var(--gb-amber)]/10 px-3 py-2 text-[11px] text-amber-200"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]" />
                <span>
                  Agent Bot が未設定です。先に個人 GitHub App Bot を設定すると Bot 名義で PR
                  を作成できます。
                </span>
              </div>
              {onOpenAgentBotSetup && (
                <button
                  type="button"
                  onClick={onOpenAgentBotSetup}
                  data-testid="bot-pr-open-setup-btn"
                  className="shrink-0 rounded border border-[var(--gb-amber)]/55 bg-[var(--gb-surface)] px-2.5 py-1 font-medium text-[11px] text-amber-100 hover:bg-[var(--gb-elevated)]"
                >
                  Agent Bot 設定を開く
                </button>
              )}
            </div>
          )}

          {error && (
            <div
              data-testid="bot-pr-error"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3 py-2 text-red-200"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--gb-error)]" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {createdResult && (
            <div
              data-testid="bot-pr-created-result"
              className="space-y-2 rounded-lg border border-[var(--gb-success)]/45 bg-[var(--gb-success)]/10 p-3 text-emerald-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold text-xs">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--gb-success)]" />
                  <span>
                    PR #{createdResult.pr_number}: {createdResult.title}
                  </span>
                </div>
                {onProceedToReview && (
                  <button
                    type="button"
                    onClick={() => onProceedToReview(createdResult)}
                    data-testid="bot-pr-proceed-review-btn"
                    className="rounded border border-[var(--gb-success)]/60 bg-[var(--gb-surface)] px-2.5 py-1 font-medium text-[11px] text-emerald-200 hover:bg-[var(--gb-elevated)]"
                  >
                    この PR をレビューへ
                  </button>
                )}
              </div>

              <div className="font-mono text-[11px] opacity-90">
                作成者: {createdResult.author_login} · {createdResult.head_branch} →{" "}
                {createdResult.base_branch}
              </div>

              {createdResult.summary && (
                <p className="text-[11px] leading-snug opacity-95">
                  {sanitizeAgentAuthUiText(createdResult.summary)}
                </p>
              )}

              {isSafeExternalUrl(createdResult.url) && (
                <a
                  href={createdResult.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="bot-pr-created-url"
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-300 hover:underline"
                >
                  <ExternalLink className="h-3 w-3 shrink-0" />
                  <span>{createdResult.url}</span>
                </a>
              )}
            </div>
          )}

          {/* Head & Base Branches */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="bot-pr-head-input"
                  className="text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  作業ブランチ (Head)
                </label>
                {candidates.length > 0 && (
                  <div className="relative">
                    <select
                      aria-label="作業ブランチ候補"
                      value={candidates.includes(headBranch) ? headBranch : ""}
                      onChange={(e) => {
                        if (e.target.value) {
                          setHeadBranch(e.target.value);
                        }
                      }}
                      data-testid="bot-pr-head-select"
                      className="max-w-[160px] appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-0.5 pr-6 pl-1.5 font-mono text-[10px] text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
                    >
                      <option value="" className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
                        候補から選択...
                      </option>
                      {candidates.map((branch) => (
                        <option
                          key={branch}
                          value={branch}
                          className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                        >
                          {branch}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute top-1/2 right-1.5 h-3 w-3 -translate-y-1/2 text-[var(--gb-muted)]"
                      aria-hidden="true"
                    />
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 focus-within:border-[var(--gb-primary)]">
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
                <input
                  id="bot-pr-head-input"
                  type="text"
                  value={headBranch}
                  onChange={(e) => setHeadBranch(e.target.value)}
                  placeholder="feat/agent-bot-hooks"
                  data-testid="bot-pr-head-input"
                  className="w-full bg-transparent font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none"
                />
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="bot-pr-base-input"
                  className="text-[11px] font-medium text-[var(--gb-muted)]"
                >
                  マージ先ブランチ (Base)
                </label>
                {baseCandidates.length > 1 && (
                  <div className="relative">
                    <select
                      aria-label="マージ先ブランチ候補"
                      value={baseCandidates.includes(baseBranch) ? baseBranch : ""}
                      onChange={(e) => {
                        if (e.target.value) {
                          setBaseBranch(e.target.value);
                        }
                      }}
                      data-testid="bot-pr-base-select"
                      className="max-w-[140px] appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-0.5 pr-6 pl-1.5 font-mono text-[10px] text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
                    >
                      <option value="" className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
                        候補...
                      </option>
                      {baseCandidates.map((branch) => (
                        <option
                          key={branch}
                          value={branch}
                          className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                        >
                          {branch}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute top-1/2 right-1.5 h-3 w-3 -translate-y-1/2 text-[var(--gb-muted)]"
                      aria-hidden="true"
                    />
                  </div>
                )}
              </div>
              <input
                id="bot-pr-base-input"
                type="text"
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                placeholder="main"
                data-testid="bot-pr-base-input"
                className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
              />
            </div>
          </div>

          {/* PR Title + VoiceDictateButton (kind="pr_description") */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="bot-pr-title-input"
                className="text-[11px] font-medium text-[var(--gb-muted)]"
              >
                PR タイトル
              </label>
              <VoiceDictateButton
                kind="pr_description"
                repoPath={repoPath}
                provider={provider}
                modelId={modelId}
                availableModelIds={availableModelIds}
                disabled={submitting}
                label="音声でタイトル"
                onApplyText={(text) => setTitle((prev) => mergeDictatedText(prev, text, true))}
              />
            </div>
            <input
              id="bot-pr-title-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="feat(auth): 個人 GitHub App Bot 経由の Push / PR 作成と自己 PR ガードを追加"
              data-testid="bot-pr-title-input"
              className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
            />
          </div>

          {/* PR Description (Markdown) + VoiceDictateButton (kind="pr_description") */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="bot-pr-body-input"
                className="text-[11px] font-medium text-[var(--gb-muted)]"
              >
                PR 説明文 (Markdown)
              </label>
              <VoiceDictateButton
                kind="pr_description"
                repoPath={repoPath}
                provider={provider}
                modelId={modelId}
                availableModelIds={availableModelIds}
                disabled={submitting}
                label="音声でPR文を整形"
                onApplyText={(text) => setBody((prev) => mergeDictatedText(prev, text))}
              />
            </div>
            <textarea
              id="bot-pr-body-input"
              rows={6}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="## 何ができるようになったか&#10;- Agent Bot 名義でブランチ Push と PR 作成を実行"
              data-testid="bot-pr-body-input"
              className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-3 py-2 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
            />
          </div>

          {/* Footer checkboxes & submit actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--gb-border)]/70 pt-3">
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--gb-fg)]">
                <input
                  type="checkbox"
                  checked={pushFirst}
                  onChange={(e) => setPushFirst(e.target.checked)}
                  data-testid="bot-pr-push-first-checkbox"
                  className="h-3.5 w-3.5 accent-[var(--gb-primary)]"
                />
                <span>先に Bot 名義でブランチを Push</span>
              </label>

              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--gb-fg)]">
                <input
                  type="checkbox"
                  checked={draft}
                  onChange={(e) => setDraft(e.target.checked)}
                  data-testid="bot-pr-draft-checkbox"
                  className="h-3.5 w-3.5 accent-[var(--gb-primary)]"
                />
                <span>Draft PR</span>
              </label>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                data-testid="bot-pr-cancel-btn"
                className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-fg)]/40"
              >
                キャンセル
              </button>

              <button
                type="submit"
                disabled={submitting || (!onCreatePullRequestAsBot && !isBotConfigured)}
                data-testid="bot-pr-submit-btn"
                className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-semibold text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Bot className="h-3.5 w-3.5" />
                )}
                <span>{pushFirst ? "Bot 名義で Push & PR 作成" : "Bot 名義で PR 作成"}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
