import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitPullRequest,
  Loader2,
  MessagesSquare,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GhContextItem,
  IssueDiscussionsPayload_Serialize,
  IssueReadingOverview_Serialize,
  ReviewDocument_Serialize,
} from "../../generated/bindings";
import { formatBriefingError, isTauriRuntime } from "./briefingModel";
import { IssueDiscussionsPane } from "./IssueDiscussionsPane";
import {
  buildGhContextItemFromLinkedPr,
  invokeLoadIssueDiscussions,
  invokeLoadIssueReadingOverview,
  invokeLoadLinkedReviewPr,
  normalizeGhStateBadge,
  shouldFetchIssueDiscussions,
  shouldFetchLinkedPrBody,
} from "./prReadingHelpers";
import { ReviewDocumentPane } from "./ReviewDocumentPane";
import { ReviewMarkdown } from "./ReviewMarkdown";
import { followReviewLink } from "./reviewLinks";
import "./prReading.css";

export type IssueRightTab = "linked_prs" | "discussions";
export type IssueMobileTab = "issue" | IssueRightTab;

export interface IssueReadingWorkspaceProps {
  repoPath: string;
  issueNumber: number;
  onOpenLinkedPr?: (prItem: GhContextItem) => void;
  onOpenPrDiff?: (prNumber: number) => void | Promise<void>;
  onBriefMePr?: (prItem: GhContextItem) => void;
  onOverviewLoaded?: (overview: IssueReadingOverview_Serialize) => void;
  /** Optional pre-seeded overview for SSR / unit tests. */
  initialOverview?: IssueReadingOverview_Serialize | null;
  /** Optional pre-seeded right tab for SSR / unit tests. */
  initialRightTab?: IssueRightTab;
  /** Optional pre-seeded discussions payload for SSR / unit tests. */
  initialDiscussions?: IssueDiscussionsPayload_Serialize | null;
  /** Optional pre-expanded PR numbers for SSR / unit tests. */
  initialExpandedPrNumbers?: readonly number[];
  /** Optional pre-loaded linked PR documents for SSR / unit tests. */
  initialPrDocs?: Readonly<Record<number, ReviewDocument_Serialize>>;
}

export function IssueReadingWorkspace({
  repoPath,
  issueNumber,
  onOpenLinkedPr,
  onOpenPrDiff,
  onBriefMePr,
  onOverviewLoaded,
  initialOverview = null,
  initialRightTab = "linked_prs",
  initialDiscussions = null,
  initialExpandedPrNumbers = [],
  initialPrDocs,
}: IssueReadingWorkspaceProps) {
  const [overview, setOverview] = useState<IssueReadingOverview_Serialize | null>(initialOverview);
  const [overviewError, setOverviewError] = useState("");
  const [retryCount, setRetryCount] = useState(0);

  const [rightTab, setRightTab] = useState<IssueRightTab>(initialRightTab);
  const [mobileTab, setMobileTab] = useState<IssueMobileTab>("issue");
  const [linkError, setLinkError] = useState("");

  // Accordion & lazy PR body cache (scoped to this modal session)
  const [expandedPrs, setExpandedPrs] = useState<ReadonlySet<number>>(
    () => new Set(initialExpandedPrNumbers),
  );
  const [prDocsByNumber, setPrDocsByNumber] = useState<Record<number, ReviewDocument_Serialize>>(
    () => (initialPrDocs ? { ...initialPrDocs } : {}),
  );
  const [loadingPrNumbers, setLoadingPrNumbers] = useState<ReadonlySet<number>>(() => new Set());
  const [prErrorsByNumber, setPrErrorsByNumber] = useState<Record<number, string>>({});
  const [openingDiffPrNumber, setOpeningDiffPrNumber] = useState<number | null>(null);

  // Lazy Discussions state (scoped to this modal session; fetched ONLY when user activates Discussions tab)
  const [discussions, setDiscussions] = useState<IssueDiscussionsPayload_Serialize | null>(
    initialDiscussions,
  );
  const [discussionsLoading, setDiscussionsLoading] = useState(false);
  const [discussionsError, setDiscussionsError] = useState("");
  const [discussionsRetry, setDiscussionsRetry] = useState(0);
  const [discussionsRequested, setDiscussionsRequested] = useState(
    initialRightTab === "discussions" && initialDiscussions === null,
  );

  const activeSessionRef = useRef(true);
  useEffect(() => {
    activeSessionRef.current = true;
    return () => {
      activeSessionRef.current = false;
    };
  }, []);

  // Load lightweight Issue overview ONLY (no PR bodies, no discussions).
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryCount explicitly retries overview loading.
  useEffect(() => {
    if (initialOverview) {
      setOverview(initialOverview);
      onOverviewLoaded?.(initialOverview);
      return;
    }
    if (!isTauriRuntime()) return;
    let current = true;
    setOverview(null);
    setOverviewError("");
    setExpandedPrs(new Set());
    setPrDocsByNumber({});
    setLoadingPrNumbers(new Set());
    setPrErrorsByNumber({});
    setDiscussions(null);
    setDiscussionsLoading(false);
    setDiscussionsError("");
    setDiscussionsRequested(false);
    setRightTab("linked_prs");
    setMobileTab("issue");

    invokeLoadIssueReadingOverview(repoPath, issueNumber)
      .then((next) => {
        if (!current) return;
        setOverview(next);
        onOverviewLoaded?.(next);
      })
      .catch((err) => {
        if (current) setOverviewError(formatBriefingError(err));
      });
    return () => {
      current = false;
    };
  }, [repoPath, issueNumber, retryCount, initialOverview]);

  // Lazily fetch discussions ONLY after user selects the Discussions tab.
  // biome-ignore lint/correctness/useExhaustiveDependencies: discussionsRetry explicitly retries discussions fetch.
  useEffect(() => {
    if (!shouldFetchIssueDiscussions({ discussionsRequested, cachedPayload: discussions })) return;
    if (!isTauriRuntime()) return;
    let current = true;
    setDiscussionsLoading(true);
    setDiscussionsError("");

    invokeLoadIssueDiscussions(repoPath, issueNumber)
      .then((payload) => {
        if (!current) return;
        setDiscussions(payload);
      })
      .catch((err) => {
        if (current) setDiscussionsError(formatBriefingError(err));
      })
      .finally(() => {
        if (current) setDiscussionsLoading(false);
      });

    return () => {
      current = false;
    };
  }, [discussionsRequested, discussions, repoPath, issueNumber, discussionsRetry]);

  const loadLinkedPrBody = useCallback(
    (prNumber: number) => {
      if (!isTauriRuntime()) return;
      setPrErrorsByNumber((prev) => {
        if (!(prNumber in prev)) return prev;
        const next = { ...prev };
        delete next[prNumber];
        return next;
      });
      setLoadingPrNumbers((prev) => {
        const next = new Set(prev);
        next.add(prNumber);
        return next;
      });

      invokeLoadLinkedReviewPr(repoPath, prNumber)
        .then((doc) => {
          if (!activeSessionRef.current) return;
          setPrDocsByNumber((prev) => ({ ...prev, [prNumber]: doc }));
        })
        .catch((err) => {
          if (!activeSessionRef.current) return;
          setPrErrorsByNumber((prev) => ({ ...prev, [prNumber]: formatBriefingError(err) }));
        })
        .finally(() => {
          if (!activeSessionRef.current) return;
          setLoadingPrNumbers((prev) => {
            if (!prev.has(prNumber)) return prev;
            const next = new Set(prev);
            next.delete(prNumber);
            return next;
          });
        });
    },
    [repoPath],
  );

  function handleTogglePrRow(prNumber: number) {
    const isCurrentlyExpanded = expandedPrs.has(prNumber);
    setExpandedPrs((prev) => {
      const next = new Set(prev);
      if (isCurrentlyExpanded) {
        next.delete(prNumber);
      } else {
        next.add(prNumber);
      }
      return next;
    });
    if (
      shouldFetchLinkedPrBody({
        isCurrentlyExpanded,
        prNumber,
        cachedPrDocs: prDocsByNumber,
        loadingPrNumbers,
      })
    ) {
      loadLinkedPrBody(prNumber);
    }
  }

  function selectRightTab(next: IssueRightTab) {
    setRightTab(next);
    setMobileTab(next);
    if (next === "discussions") {
      setDiscussionsRequested(true);
    }
  }

  function selectMobileTab(next: IssueMobileTab) {
    setMobileTab(next);
    if (next === "linked_prs" || next === "discussions") {
      setRightTab(next);
      if (next === "discussions") {
        setDiscussionsRequested(true);
      }
    }
  }

  async function handleJumpPrDiff(prNumber: number) {
    if (!onOpenPrDiff || openingDiffPrNumber !== null) return;
    setOpeningDiffPrNumber(prNumber);
    try {
      await onOpenPrDiff(prNumber);
    } catch (err) {
      setLinkError(formatBriefingError(err));
    } finally {
      if (activeSessionRef.current) {
        setOpeningDiffPrNumber(null);
      }
    }
  }

  if (!overview) {
    return (
      <div role="status" className="gb-review-loading" data-testid="issue-reading-loading">
        {!overviewError && isTauriRuntime() && (
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin text-[var(--gb-teal)]" />
        )}
        {overviewError ||
          (isTauriRuntime()
            ? `Issue #${issueNumber} を取得中…`
            : "GitBrief で開くと、Issue 原文と関連 PR・ディスカッションを表示します。")}
        {overviewError && (
          <button type="button" onClick={() => setRetryCount((n) => n + 1)}>
            再取得
          </button>
        )}
      </div>
    );
  }

  const linkedPrCount = overview.linked_prs.length;

  return (
    <div className="gb-review-workspace" data-testid="issue-reading-workspace">
      {linkError && (
        <p role="alert" className="gb-review-error">
          {linkError}
        </p>
      )}

      {/* Narrow-width 3-tab switcher (<= 700px) */}
      <nav className="gb-reading-tabs" aria-label="表示するペイン" data-testid="issue-mobile-tabs">
        <button
          type="button"
          aria-pressed={mobileTab === "issue"}
          onClick={() => selectMobileTab("issue")}
        >
          Issue 本文
        </button>
        <button
          type="button"
          aria-pressed={mobileTab === "linked_prs"}
          onClick={() => selectMobileTab("linked_prs")}
        >
          関連 PR ({linkedPrCount})
        </button>
        <button
          type="button"
          aria-pressed={mobileTab === "discussions"}
          onClick={() => selectMobileTab("discussions")}
        >
          ディスカッション
        </button>
      </nav>

      <div className="gb-review-panes">
        {/* Left Pane: Issue original Markdown */}
        <ReviewDocumentPane
          doc={overview.issue}
          source="issue"
          active={mobileTab === "issue"}
          onError={setLinkError}
        />

        {/* Right Pane: Segmented tabs [ 関連 PR (N) | ディスカッション ] */}
        <section
          aria-label="関連 PR とディスカッション"
          data-testid="issue-right-pane"
          className={`gb-review-pane gb-right-pane ${mobileTab !== "issue" ? "is-active" : ""}`}
        >
          <header className="gb-right-pane-header">
            <div
              role="tablist"
              aria-label="Issue 関連タブ"
              className="gb-right-pane-tabs"
              data-testid="issue-right-tabs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "linked_prs"}
                data-testid="issue-tab-linked-prs"
                onClick={() => selectRightTab("linked_prs")}
              >
                <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
                <span>関連 PR ({linkedPrCount})</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === "discussions"}
                data-testid="issue-tab-discussions"
                onClick={() => selectRightTab("discussions")}
              >
                <MessagesSquare className="h-3.5 w-3.5 shrink-0" />
                <span>ディスカッション</span>
              </button>
            </div>
          </header>

          <div className="gb-right-pane-body">
            {rightTab === "linked_prs" ? (
              linkedPrCount === 0 ? (
                <div className="gb-pane-empty" data-testid="issue-linked-prs-empty">
                  <GitPullRequest className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
                  <span>この Issue に紐づく Pull Request はまだありません。</span>
                </div>
              ) : (
                <div className="gb-accordion-list" data-testid="issue-linked-prs-list">
                  {overview.linked_prs.map((pr) => {
                    const expanded = expandedPrs.has(pr.number);
                    const prDoc = prDocsByNumber[pr.number] ?? null;
                    const loadingPr = loadingPrNumbers.has(pr.number);
                    const prError = prErrorsByNumber[pr.number] ?? "";
                    const badge = normalizeGhStateBadge(pr.state);
                    const prContextItem = buildGhContextItemFromLinkedPr(pr);
                    const diffBusy = openingDiffPrNumber === pr.number;

                    return (
                      <section
                        key={pr.number}
                        data-testid={`issue-linked-pr-item-${pr.number}`}
                        className={`gb-accordion-item ${expanded ? "is-expanded" : ""}`}
                      >
                        <button
                          type="button"
                          aria-expanded={expanded}
                          data-testid={`issue-linked-pr-toggle-${pr.number}`}
                          onClick={() => handleTogglePrRow(pr.number)}
                          className="gb-accordion-trigger"
                        >
                          <span className="gb-accordion-chevron" aria-hidden="true">
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </span>
                          <span className={`gb-state-badge is-${badge.tone}`}>{badge.label}</span>
                          <span className="gb-pr-number-pill">#{pr.number}</span>
                          <span className="gb-accordion-main">
                            <span className="gb-accordion-title">{pr.title}</span>
                            <span className="gb-accordion-sub">
                              {pr.head_ref && (
                                <span className="inline-flex min-w-0 items-center gap-1 font-mono">
                                  <GitBranch className="h-3 w-3 shrink-0" />
                                  <span className="truncate">
                                    {pr.base_ref ? `${pr.head_ref} → ${pr.base_ref}` : pr.head_ref}
                                  </span>
                                </span>
                              )}
                              {pr.author_login && <span>@{pr.author_login}</span>}
                            </span>
                          </span>
                        </button>

                        {expanded && (
                          <div
                            className="gb-accordion-body"
                            data-testid={`issue-linked-pr-body-${pr.number}`}
                          >
                            <div className="gb-accordion-actions gb-linked-pr-actions">
                              {onOpenLinkedPr && (
                                <button
                                  type="button"
                                  data-testid={`issue-linked-pr-open-${pr.number}`}
                                  onClick={() => onOpenLinkedPr(prContextItem)}
                                  className="gb-secondary-action-btn"
                                >
                                  <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                                  <span>PR を開く</span>
                                </button>
                              )}
                              {onOpenPrDiff && (
                                <button
                                  type="button"
                                  disabled={openingDiffPrNumber !== null}
                                  data-testid={`issue-linked-pr-diff-${pr.number}`}
                                  onClick={() => void handleJumpPrDiff(pr.number)}
                                  className="gb-teal-action-btn"
                                >
                                  {diffBusy ? (
                                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                                  ) : (
                                    <FileDiff className="h-3.5 w-3.5 shrink-0" />
                                  )}
                                  <span>差分を見る</span>
                                </button>
                              )}
                              {onBriefMePr && (
                                <button
                                  type="button"
                                  data-testid={`issue-linked-pr-brief-${pr.number}`}
                                  onClick={() => onBriefMePr(prContextItem)}
                                  className="gb-primary-action-btn"
                                >
                                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                                  <span>この PR を Brief Me</span>
                                </button>
                              )}
                              {pr.url && (
                                <a
                                  href={pr.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => followReviewLink(e, setLinkError)}
                                  className="gb-inline-ext-link"
                                >
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                  <span>GitHub</span>
                                </a>
                              )}
                            </div>

                            {loadingPr && !prDoc ? (
                              <div
                                role="status"
                                className="gb-pane-loading"
                                data-testid={`issue-linked-pr-loading-${pr.number}`}
                              >
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--gb-teal)]" />
                                <span>PR #{pr.number} の本文を取得中…</span>
                              </div>
                            ) : prError && !prDoc ? (
                              <div role="alert" className="gb-pane-error">
                                <span>{prError}</span>
                                <button type="button" onClick={() => loadLinkedPrBody(pr.number)}>
                                  再取得
                                </button>
                              </div>
                            ) : prDoc ? (
                              <div className="gb-review-markdown gb-embedded-pr-markdown">
                                {prDoc.body.trim() ? (
                                  <ReviewMarkdown
                                    body={prDoc.body}
                                    url={prDoc.url}
                                    resolvedImages={prDoc.resolved_images}
                                    onError={setLinkError}
                                  />
                                ) : (
                                  <p className="text-[var(--gb-muted)]">本文に記載がありません。</p>
                                )}
                              </div>
                            ) : (
                              <p className="text-[var(--gb-muted)]">
                                GitBrief で開くと PR #{pr.number} の本文を表示します。
                              </p>
                            )}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              )
            ) : (
              <IssueDiscussionsPane
                payload={discussions}
                loading={discussionsLoading}
                error={discussionsError}
                onRetry={() => setDiscussionsRetry((n) => n + 1)}
                onLinkError={setLinkError}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
