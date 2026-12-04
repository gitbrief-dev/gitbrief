import {
  ChevronDown,
  CircleDot,
  CornerDownLeft,
  GitCommitHorizontal,
  Loader2,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AiProviderKind,
  commands,
  type EffortLevel,
  type PrReadingDocuments_Serialize,
  type PrReadingSummary_Serialize,
  type ReviewDocument_Serialize,
  type ReviewSource,
} from "../../generated/bindings";
import { formatBriefingError, isTauriRuntime } from "./briefingModel";
import { PrCommitListPane } from "./PrCommitListPane";
import {
  invokeLoadLinkedReviewIssue,
  invokeLoadPrReadingDocuments,
  shouldFetchPrLinkedIssue,
} from "./prReadingHelpers";
import {
  type ReviewDocumentFocus,
  ReviewDocumentPane,
  reviewSourceLabel,
} from "./ReviewDocumentPane";
import "./prReading.css";

const SUMMARY_LABELS = {
  situation: "誰が・どんなとき",
  goal: "実現したいこと",
  solution: "選んだ解決策",
  implementation: "どう実現したか",
} as const;

type AiSettings = { provider: AiProviderKind; modelId: string; effort: EffortLevel };

export type PrRightTab = "commits" | "issue";
export type PrMobileTab = "pr" | PrRightTab;

export interface PrReadingWorkspaceProps extends AiSettings {
  repoPath: string;
  prNumber: number;
  onOpenCommitDiff?: (commitOid: string, prNumber: number) => void | Promise<void>;
  /** Optional pre-seeded PR documents for SSR / unit tests. */
  initialDocs?: PrReadingDocuments_Serialize | null;
  /** Optional pre-seeded right tab for SSR / unit tests. */
  initialRightTab?: PrRightTab;
  /** Optional pre-seeded linked Issue body for SSR / unit tests. */
  initialIssueDoc?: ReviewDocument_Serialize | null;
}

function ReviewSummarySection({
  pr,
  issue,
  linkedNumber,
  ready,
  onFocus,
  provider,
  modelId,
  effort,
}: {
  pr: ReviewDocument_Serialize;
  issue: ReviewDocument_Serialize | null;
  linkedNumber: number | undefined;
  ready: boolean;
  onFocus: (target: ReviewDocumentFocus) => void;
} & AiSettings) {
  const [summary, setSummary] = useState<PrReadingSummary_Serialize | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);

  async function summarize() {
    if (busy || !ready) return;
    if (summary) {
      setExpanded(!expanded);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await commands.summarizeReviewDocuments({
        pr,
        issue,
        provider,
        model_id: modelId,
        effort,
      });
      setSummary(data);
      setExpanded(true);
    } catch (e) {
      setError(formatBriefingError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="原文の要約" className="gb-review-summary">
      <div className="gb-review-summary-label">
        <span>
          {linkedNumber ? `Issue #${linkedNumber} と PR #${pr.number}` : `PR #${pr.number}`}
        </span>
        <button
          type="button"
          aria-expanded={expanded}
          disabled={!ready || busy}
          data-testid="pr-reading-summarize-btn"
          onClick={() => void summarize()}
        >
          {busy ? <Loader2 className="animate-spin" /> : <Sparkles />}
          {busy
            ? "要約を生成中…"
            : summary
              ? expanded
                ? "要約を閉じる"
                : "要約を表示"
              : linkedNumber
                ? "IssueとPRを要約"
                : "PRを要約"}
        </button>
      </div>
      {error && (
        <p role="alert" className="gb-review-error">
          {error}
        </p>
      )}
      {summary && expanded && (
        <div className="gb-review-summary-scroll">
          <dl>
            {(Object.keys(SUMMARY_LABELS) as (keyof typeof SUMMARY_LABELS)[]).map((key) => {
              const claim = summary[key];
              const target =
                claim.source && claim.line != null
                  ? { source: claim.source, line: claim.line }
                  : null;
              return (
                <div key={key}>
                  <dt>
                    {SUMMARY_LABELS[key]}
                    {target && (
                      <button
                        type="button"
                        aria-label={`${SUMMARY_LABELS[key]}の根拠を${reviewSourceLabel(target.source)}で読む`}
                        onClick={() => onFocus(target)}
                      >
                        {reviewSourceLabel(target.source)} #
                        {claim.source === "pr" ? pr.number : issue?.number}
                        <CornerDownLeft />
                      </button>
                    )}
                  </dt>
                  <dd>{claim.text}</dd>
                </div>
              );
            })}
          </dl>
          {summary.shortened && <p>長い本文は先頭と末尾から要約しています。</p>}
        </div>
      )}
    </section>
  );
}

export function PrReadingWorkspace({
  repoPath,
  prNumber,
  onOpenCommitDiff,
  initialDocs = null,
  initialRightTab = "commits",
  initialIssueDoc = null,
  ...settings
}: PrReadingWorkspaceProps) {
  const [docs, setDocs] = useState<PrReadingDocuments_Serialize | null>(initialDocs);
  const [selectedIssueUrl, setSelectedIssueUrl] = useState(() => initialDocs?.issues[0]?.url ?? "");
  const [issueDocsByUrl, setIssueDocsByUrl] = useState<Record<string, ReviewDocument_Serialize>>(
    () =>
      initialIssueDoc && initialDocs?.issues[0]?.url
        ? { [initialDocs.issues[0].url]: initialIssueDoc }
        : {},
  );
  const [issueLoading, setIssueLoading] = useState(false);
  const [prError, setPrError] = useState("");
  const [issueError, setIssueError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [retry, setRetry] = useState(0);
  const [issueRetry, setIssueRetry] = useState(0);

  const [rightTab, setRightTab] = useState<PrRightTab>(initialRightTab);
  const [mobileTab, setMobileTab] = useState<PrMobileTab>("pr");
  const [issueTabActivated, setIssueTabActivated] = useState(initialRightTab === "issue");
  const [focus, setFocus] = useState<ReviewDocumentFocus | null>(null);
  const [openingCommitOid, setOpeningCommitOid] = useState<string | null>(null);

  const activeSessionRef = useRef(true);
  useEffect(() => {
    activeSessionRef.current = true;
    return () => {
      activeSessionRef.current = false;
    };
  }, []);

  // Load PR body + commits + lightweight linked issue metadata ONLY (do NOT fetch linked issue body here!).
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry explicitly reloads PR documents.
  useEffect(() => {
    if (initialDocs) {
      setDocs(initialDocs);
      setSelectedIssueUrl(initialDocs.issues[0]?.url ?? "");
      return;
    }
    if (!isTauriRuntime()) return;
    let current = true;
    setDocs(null);
    setSelectedIssueUrl("");
    setIssueDocsByUrl({});
    setIssueLoading(false);
    setPrError("");
    setIssueError("");
    setRightTab("commits");
    setMobileTab("pr");
    setIssueTabActivated(false);

    invokeLoadPrReadingDocuments(repoPath, prNumber)
      .then((next) => {
        if (!current) return;
        setDocs(next);
        setSelectedIssueUrl(next.issues[0]?.url ?? "");
      })
      .catch((e) => {
        if (current) setPrError(formatBriefingError(e));
      });
    return () => {
      current = false;
    };
  }, [repoPath, prNumber, retry, initialDocs]);

  const currentIssueDoc = selectedIssueUrl ? (issueDocsByUrl[selectedIssueUrl] ?? null) : null;

  // Lazily fetch linked Issue body ONLY after user switches to the Related Issue tab.
  // biome-ignore lint/correctness/useExhaustiveDependencies: issueRetry explicitly retries loading the selected issue.
  useEffect(() => {
    if (
      !shouldFetchPrLinkedIssue({
        issueTabActivated,
        selectedIssueUrl,
        cachedIssueDocs: issueDocsByUrl,
      })
    ) {
      return;
    }
    if (!isTauriRuntime()) return;
    let current = true;
    setIssueLoading(true);
    setIssueError("");
    setFocus(null);

    invokeLoadLinkedReviewIssue(repoPath, selectedIssueUrl)
      .then((next) => {
        if (!current) return;
        setIssueDocsByUrl((prev) => ({ ...prev, [selectedIssueUrl]: next }));
      })
      .catch((e) => {
        if (current) setIssueError(formatBriefingError(e));
      })
      .finally(() => {
        if (current) setIssueLoading(false);
      });

    return () => {
      current = false;
    };
  }, [repoPath, selectedIssueUrl, issueTabActivated, currentIssueDoc, issueRetry]);

  function selectRightTab(next: PrRightTab) {
    setRightTab(next);
    setMobileTab(next);
    if (next === "issue") {
      setIssueTabActivated(true);
    }
  }

  function selectMobileTab(next: PrMobileTab) {
    setMobileTab(next);
    if (next === "commits" || next === "issue") {
      setRightTab(next);
      if (next === "issue") {
        setIssueTabActivated(true);
      }
    }
  }

  async function handleOpenCommitDiff(commitOid: string) {
    if (!onOpenCommitDiff || openingCommitOid !== null) return;
    setOpeningCommitOid(commitOid);
    setLinkError("");
    try {
      await onOpenCommitDiff(commitOid, prNumber);
    } catch (err) {
      setLinkError(formatBriefingError(err));
    } finally {
      if (activeSessionRef.current) {
        setOpeningCommitOid(null);
      }
    }
  }

  if (!docs) {
    return (
      <div role="status" className="gb-review-loading" data-testid="pr-reading-loading">
        {!prError && isTauriRuntime() && (
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin text-[var(--gb-teal)]" />
        )}
        {prError ||
          (isTauriRuntime()
            ? `PR #${prNumber} の原文とコミット一覧を取得中…`
            : "GitBrief で開くと、PR 原文・コミット一覧・関連 Issue を表示します。")}
        {prError && (
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            再取得
          </button>
        )}
      </div>
    );
  }

  const hasIssue = docs.issues.length > 0;
  const linkedIssueNumber = docs.issues.find((i) => i.url === selectedIssueUrl)?.number;
  const commitCount = docs.commits.length;
  const issueCount = docs.issues.length;

  const issueControls = (
    <>
      {docs.issues.length > 1 && (
        <div className="relative mt-1.5 inline-block max-w-full">
          <select
            aria-label="関連 Issue を選択"
            value={selectedIssueUrl}
            onChange={(e) => {
              setSelectedIssueUrl(e.target.value);
              setIssueError("");
            }}
            className="w-full appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pr-7 pl-2 text-xs text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
          >
            {docs.issues.map((item) => {
              let repoPrefix = "";
              try {
                repoPrefix = new URL(item.url).pathname.split("/").slice(1, 3).join("/");
              } catch {
                repoPrefix = "";
              }
              return (
                <option
                  key={item.url}
                  value={item.url}
                  className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                >
                  {repoPrefix ? `${repoPrefix} ` : ""}#{item.number} {item.title}
                </option>
              );
            })}
          </select>
          <ChevronDown
            className="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
            aria-hidden="true"
          />
        </div>
      )}
      {hasIssue && !currentIssueDoc && (
        <p role="status" className="mt-1.5 flex items-center gap-1.5 text-[var(--gb-muted)]">
          {issueLoading && (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--gb-teal)]" />
          )}
          <span>
            {issueError || (issueLoading ? "Issue 本文を取得中…" : "Issue 本文を読み込みます…")}
          </span>
          {issueError && (
            <button type="button" onClick={() => setIssueRetry((n) => n + 1)}>
              再取得
            </button>
          )}
        </p>
      )}
    </>
  );

  function handleSummaryFocus(target: ReviewDocumentFocus) {
    setFocus(target);
    const targetSource: ReviewSource = target.source;
    if (targetSource === "pr") {
      setMobileTab("pr");
    } else {
      setRightTab("issue");
      setMobileTab("issue");
      setIssueTabActivated(true);
    }
  }

  return (
    <div className="gb-review-workspace" data-testid="pr-reading-workspace">
      {linkError && (
        <p role="alert" className="gb-review-error">
          {linkError}
        </p>
      )}

      {/* Narrow-width 3-tab switcher (<= 700px) */}
      <nav className="gb-reading-tabs" aria-label="表示するペイン" data-testid="pr-mobile-tabs">
        <button
          type="button"
          aria-pressed={mobileTab === "pr"}
          onClick={() => selectMobileTab("pr")}
        >
          PR 本文
        </button>
        <button
          type="button"
          aria-pressed={mobileTab === "commits"}
          onClick={() => selectMobileTab("commits")}
        >
          コミット ({commitCount})
        </button>
        <button
          type="button"
          aria-pressed={mobileTab === "issue"}
          onClick={() => selectMobileTab("issue")}
        >
          関連 Issue ({issueCount})
        </button>
      </nav>

      <div className="gb-review-panes">
        {/* Left Pane: PR original Markdown */}
        <ReviewDocumentPane
          doc={docs.pr}
          source="pr"
          focus={focus}
          active={mobileTab === "pr"}
          onError={setLinkError}
        />

        {/* Right Pane: Segmented tabs [ コミット (N) | 関連 Issue (M) ] */}
        <section
          aria-label="コミット一覧と関連 Issue"
          data-testid="pr-right-pane"
          className={`gb-review-pane gb-right-pane ${mobileTab !== "pr" ? "is-active" : ""}`}
        >
          <header className="gb-right-pane-header">
            <div
              role="tablist"
              aria-label="PR 関連タブ"
              className="gb-right-pane-tabs"
              data-testid="pr-right-tabs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "commits"}
                data-testid="pr-tab-commits"
                onClick={() => selectRightTab("commits")}
              >
                <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span>コミット ({commitCount})</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "issue"}
                data-testid="pr-tab-issue"
                onClick={() => selectRightTab("issue")}
              >
                <CircleDot className="h-3.5 w-3.5 shrink-0" />
                <span>関連 Issue ({issueCount})</span>
              </button>
            </div>
          </header>

          <div className="gb-right-pane-body">
            {rightTab === "commits" ? (
              <PrCommitListPane
                commits={docs.commits}
                openingCommitOid={openingCommitOid}
                onOpenCommitDiff={onOpenCommitDiff ? handleOpenCommitDiff : undefined}
              />
            ) : (
              <div className="gb-linked-issue-tab" data-testid="pr-linked-issue-panel">
                <ReviewSummarySection
                  key={`${selectedIssueUrl}:${settings.provider}:${settings.modelId}:${settings.effort}`}
                  pr={docs.pr}
                  issue={currentIssueDoc}
                  linkedNumber={linkedIssueNumber}
                  ready={!hasIssue || Boolean(currentIssueDoc)}
                  {...settings}
                  onFocus={handleSummaryFocus}
                />

                {hasIssue ? (
                  <ReviewDocumentPane
                    key={selectedIssueUrl}
                    doc={currentIssueDoc}
                    source="issue"
                    focus={focus}
                    active={true}
                    selector={issueControls}
                    onError={setLinkError}
                  />
                ) : (
                  <div className="gb-pane-empty" data-testid="pr-linked-issue-empty">
                    <CircleDot className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
                    <span>この PR に紐づく Issue はありません。</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
