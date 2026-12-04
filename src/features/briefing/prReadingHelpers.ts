import {
  commands,
  type DiffTarget,
  type GhContextItem,
  type IssueDiscussionsPayload_Serialize,
  type IssueReadingOverview_Serialize,
  type PrReadingDocuments_Serialize,
  type ReviewDocument_Serialize,
} from "../../generated/bindings";

export type GhStateTone = "open" | "merged" | "closed" | "draft";

export interface GhStateBadge {
  label: string;
  tone: GhStateTone;
}

export function normalizeGhStateBadge(state: string | null | undefined): GhStateBadge {
  const upper = (state ?? "").trim().toUpperCase();
  if (upper === "MERGED") {
    return { label: "Merged", tone: "merged" };
  }
  if (upper === "CLOSED") {
    return { label: "Closed", tone: "closed" };
  }
  if (upper === "DRAFT") {
    return { label: "Draft", tone: "draft" };
  }
  return { label: "Open", tone: "open" };
}

export function formatReadingTimestamp(
  isoString: string | null | undefined,
  nowMs = Date.now(),
): string {
  const raw = (isoString ?? "").trim();
  if (!raw) return "";
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) return raw;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "たった今";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}時間前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}日前`;
  const date = new Date(ts);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}/${m}/${d}`;
}

export interface LinkedPrMetadataLike {
  number: number;
  title: string;
  state: string;
  url: string;
  head_ref: string | null;
  base_ref: string | null;
  author_login: string | null;
}

export function buildGhContextItemFromLinkedPr(pr: LinkedPrMetadataLike): GhContextItem {
  const login = pr.author_login?.trim() || null;
  return {
    number: pr.number,
    kind: "pull_request",
    title: pr.title,
    head_ref: pr.head_ref,
    base_ref: pr.base_ref,
    url: pr.url,
    state: pr.state || "OPEN",
    author_login: login,
    is_bot_author: Boolean(login?.toLowerCase().endsWith("[bot]")),
  };
}

/**
 * Lazy-load gate for expanding a linked PR row in Issue view.
 * Returns true ONLY when expanding an uncached, non-loading PR row.
 */
export function shouldFetchLinkedPrBody(params: {
  isCurrentlyExpanded: boolean;
  prNumber: number;
  cachedPrDocs: Readonly<Record<number, unknown>>;
  loadingPrNumbers: ReadonlySet<number>;
}): boolean {
  const { isCurrentlyExpanded, prNumber, cachedPrDocs, loadingPrNumbers } = params;
  return !isCurrentlyExpanded && !(prNumber in cachedPrDocs) && !loadingPrNumbers.has(prNumber);
}

/**
 * Lazy-load gate for the Discussions tab in Issue view.
 * Returns true ONLY after the user explicitly opens the Discussions tab and no cached payload exists.
 */
export function shouldFetchIssueDiscussions(params: {
  discussionsRequested: boolean;
  cachedPayload: unknown;
}): boolean {
  return params.discussionsRequested && params.cachedPayload === null;
}

/**
 * Lazy-load gate for the Related Issue tab in PR view.
 * Returns true ONLY after the user activates the Related Issue tab and the selected URL is uncached.
 */
export function shouldFetchPrLinkedIssue(params: {
  issueTabActivated: boolean;
  selectedIssueUrl: string;
  cachedIssueDocs: Readonly<Record<string, unknown>>;
}): boolean {
  const { issueTabActivated, selectedIssueUrl, cachedIssueDocs } = params;
  return issueTabActivated && Boolean(selectedIssueUrl) && !(selectedIssueUrl in cachedIssueDocs);
}

export function invokeLoadPrReadingDocuments(
  repoPath: string,
  prNumber: number,
): Promise<PrReadingDocuments_Serialize> {
  return commands.loadPrReadingDocuments(repoPath, prNumber);
}

export function invokeLoadIssueReadingOverview(
  repoPath: string,
  issueNumber: number,
): Promise<IssueReadingOverview_Serialize> {
  return commands.loadIssueReadingOverview(repoPath, issueNumber);
}

export function invokeLoadLinkedReviewPr(
  repoPath: string,
  prNumber: number,
): Promise<ReviewDocument_Serialize> {
  return commands.loadLinkedReviewPr(repoPath, prNumber);
}

export function invokeLoadIssueDiscussions(
  repoPath: string,
  issueNumber: number,
): Promise<IssueDiscussionsPayload_Serialize> {
  return commands.loadIssueDiscussions(repoPath, issueNumber);
}

export function invokeLoadLinkedReviewIssue(
  repoPath: string,
  issueUrl: string,
): Promise<ReviewDocument_Serialize> {
  return commands.loadLinkedReviewIssue(repoPath, issueUrl);
}

export function invokeResolveCommitDiffTarget(
  repoPath: string,
  commitOid: string,
  prNumber: number | null,
): Promise<DiffTarget> {
  return commands.resolveCommitDiffTarget(repoPath, commitOid, prNumber);
}
