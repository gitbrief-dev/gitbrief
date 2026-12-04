import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commands,
  type GhContextItem,
  type IssueDiscussionsPayload_Serialize,
  type IssueReadingOverview_Serialize,
  type PrCommitItem,
  type PrReadingDocuments_Serialize,
  type ReviewDocument_Serialize,
} from "../../generated/bindings";
import { IssueDiscussionsPane } from "./IssueDiscussionsPane";
import { IssueReadingWorkspace } from "./IssueReadingWorkspace";
import { PrCommitListPane } from "./PrCommitListPane";
import { PrCompletionModal } from "./PrCompletionModal";
import { PrReadingWorkspace } from "./PrReadingWorkspace";
import {
  buildGhContextItemFromLinkedPr,
  formatReadingTimestamp,
  invokeLoadIssueDiscussions,
  invokeLoadIssueReadingOverview,
  invokeLoadLinkedReviewIssue,
  invokeLoadLinkedReviewPr,
  invokeLoadPrReadingDocuments,
  invokeResolveCommitDiffTarget,
  normalizeGhStateBadge,
  shouldFetchIssueDiscussions,
  shouldFetchLinkedPrBody,
  shouldFetchPrLinkedIssue,
} from "./prReadingHelpers";
import { getShortcutHeadingPattern, ReviewDocumentPane } from "./ReviewDocumentPane";
import { ReviewMarkdown, reviewWebUrl } from "./ReviewMarkdown";

const SAMPLE_ISSUE_DOC: ReviewDocument_Serialize = {
  number: 50,
  title: "開発者が一覧から課題や変更依頼を選んだとき詳細と関連情報を左右で見比べたい",
  body: "## 背景\n\n一覧クリックで詳細を2ペインで確認したい。\n\n## クローズ条件\n\n- [x] Issue と PR を左右で見比べられる",
  url: "https://github.com/gitbrief-dev/gitbrief/issues/50",
  resolved_images: {},
};

const SAMPLE_PR_DOC: ReviewDocument_Serialize = {
  number: 51,
  title: "Issue/PR 2ペイン詳細ビューを追加する",
  body: "## 概要\n\n左に原文、右にコミットと関連Issueを表示します。\n\n## 実機確認\n\n- [x] 3サイズで確認済み",
  url: "https://github.com/gitbrief-dev/gitbrief/pull/51",
  resolved_images: {},
};

const SAMPLE_COMMITS: PrCommitItem[] = [
  {
    oid: "1111111111111111111111111111111111111111",
    short_oid: "1111111",
    subject: "Issue と PR の遅延取得契約を追加する",
    body: "モーダル起動時の過剰なAPI呼び出しを防ぐため、\n関連PR本文とディスカッションを遅延取得に分離した。",
    author: "m-horikawa",
    committed_at: "2026-12-04T02:30:00Z",
    additions: 124,
    deletions: 18,
    changed_files: 4,
  },
  {
    oid: "2222222222222222222222222222222222222222",
    short_oid: "2222222",
    subject: "2ペイン詳細モーダルと狭幅3タブ切替を実装する",
    body: "",
    author: "gitbrief-agent[bot]",
    committed_at: "2026-12-04T02:45:00Z",
    additions: 240,
    deletions: 42,
    changed_files: 6,
  },
];

const SAMPLE_PR_READING_DOCS: PrReadingDocuments_Serialize = {
  pr: SAMPLE_PR_DOC,
  issues: [
    {
      number: 50,
      title: SAMPLE_ISSUE_DOC.title,
      url: SAMPLE_ISSUE_DOC.url,
    },
    {
      number: 52,
      title: "関連する別の課題",
      url: "https://github.com/gitbrief-dev/gitbrief/issues/52",
    },
  ],
  commits: SAMPLE_COMMITS,
};

const SAMPLE_ISSUE_OVERVIEW: IssueReadingOverview_Serialize = {
  issue: SAMPLE_ISSUE_DOC,
  state: "OPEN",
  has_discussions_enabled: false,
  linked_prs: [
    {
      number: 51,
      title: "Issue/PR 2ペイン詳細ビューを追加する",
      state: "OPEN",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/51",
      head_ref: "issue-50-detail-view",
      base_ref: "main",
      author_login: "gitbrief-agent[bot]",
    },
    {
      number: 49,
      title: "事前の型整備",
      state: "MERGED",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/49",
      head_ref: "feat/prep",
      base_ref: "main",
      author_login: "m-horikawa",
    },
  ],
};

const SAMPLE_ISSUE_ITEM: GhContextItem = {
  number: 50,
  kind: "issue",
  title: SAMPLE_ISSUE_DOC.title,
  head_ref: null,
  base_ref: null,
  url: SAMPLE_ISSUE_DOC.url,
  state: "OPEN",
  author_login: "m-horikawa",
  is_bot_author: false,
};

const SAMPLE_PR_ITEM: GhContextItem = {
  number: 51,
  kind: "pull_request",
  title: SAMPLE_PR_DOC.title,
  head_ref: "issue-50-detail-view",
  base_ref: "main",
  url: SAMPLE_PR_DOC.url,
  state: "OPEN",
  author_login: "gitbrief-agent[bot]",
  is_bot_author: true,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PR原文のMarkdown", () => {
  const url = "https://github.com/example/repo/pull/7";
  it("keeps GFM and source lines while sanitizing raw HTML and non-web links", () => {
    const body =
      '## 完了条件\n\n- [x] 確認済み\n\n|項目|結果|\n|---|---|\n|入力|成功|\n\n<script>alert(1)</script>\n\n<img alt="図" src="https://example.org/c.png" onerror="alert(2)">\n\n[外部](javascript:alert(3))';
    const html = renderToStaticMarkup(<ReviewMarkdown body={body} url={url} onError={() => {}} />);
    expect(html).toContain('data-line="1"');
    expect(html).toContain("完了条件</h2>");
    expect(html).toContain("<table");
    expect(html).toContain('type="checkbox"');
    expect(html).not.toMatch(/<script|onerror|javascript:|alert\(1\)/i);
  });
  it("resolves relative source links and images without command or file protocols", () => {
    expect(reviewWebUrl("docs/p.png", url, true)).toBe(
      "https://github.com/example/repo/raw/HEAD/docs/p.png",
    );
    expect(reviewWebUrl("docs/readme.md", url)).toBe(
      "https://github.com/example/repo/blob/HEAD/docs/readme.md",
    );
    expect(reviewWebUrl("file:///tmp/key", url)).toBe("");
    expect(reviewWebUrl("https://user:pass@example.org", url)).toBe("");
  });
  it("rewrites private repository attachment URLs for both Markdown and raw HTML img tags", () => {
    const mdRaw = "https://github.com/user-attachments/assets/4788b55d-93a6-4e1e-9341-b86113d1dcb8";
    const htmlRaw =
      "https://github.com/example/repo/assets/123/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const mdSigned =
      "https://private-user-images.githubusercontent.com/1/1-4788b55d-93a6-4e1e-9341-b86113d1dcb8.png?jwt=abc&sig=1";
    const htmlSigned =
      "https://private-user-images.githubusercontent.com/1/2-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png?jwt=xyz&sig=2";
    const body = `![確認](${mdRaw})\n\n<img alt="実画面" src="${htmlRaw}" />`;
    const html = renderToStaticMarkup(
      <ReviewMarkdown
        body={body}
        url={url}
        resolvedImages={{ [mdRaw]: mdSigned, [htmlRaw]: htmlSigned }}
        onError={() => {}}
      />,
    );
    expect(html).toContain(
      "https://private-user-images.githubusercontent.com/1/1-4788b55d-93a6-4e1e-9341-b86113d1dcb8.png?jwt=abc&amp;sig=1",
    );
    expect(html).toContain(
      "https://private-user-images.githubusercontent.com/1/2-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png?jwt=xyz&amp;sig=2",
    );
    expect(html).not.toContain(mdRaw);
    expect(html).not.toContain(htmlRaw);
  });
});

describe("Issue #50 遅延取得ゲートと IPC バインディング", () => {
  it("gates linked PR body fetch strictly to expanding uncached non-loading rows", () => {
    expect(
      shouldFetchLinkedPrBody({
        isCurrentlyExpanded: false,
        prNumber: 51,
        cachedPrDocs: {},
        loadingPrNumbers: new Set(),
      }),
    ).toBe(true);
    // Collapsing an expanded row never fetches
    expect(
      shouldFetchLinkedPrBody({
        isCurrentlyExpanded: true,
        prNumber: 51,
        cachedPrDocs: {},
        loadingPrNumbers: new Set(),
      }),
    ).toBe(false);
    // Cached PR row hits session cache without re-fetching
    expect(
      shouldFetchLinkedPrBody({
        isCurrentlyExpanded: false,
        prNumber: 51,
        cachedPrDocs: { 51: SAMPLE_PR_DOC },
        loadingPrNumbers: new Set(),
      }),
    ).toBe(false);
    // In-flight PR row is not double-fetched
    expect(
      shouldFetchLinkedPrBody({
        isCurrentlyExpanded: false,
        prNumber: 51,
        cachedPrDocs: {},
        loadingPrNumbers: new Set([51]),
      }),
    ).toBe(false);
  });

  it("gates Issue discussions and PR linked Issue fetches strictly to explicit tab activation", () => {
    // Issue Discussions tab: never fetched before tab click, fetched once, cached afterwards
    expect(shouldFetchIssueDiscussions({ discussionsRequested: false, cachedPayload: null })).toBe(
      false,
    );
    expect(shouldFetchIssueDiscussions({ discussionsRequested: true, cachedPayload: null })).toBe(
      true,
    );
    expect(
      shouldFetchIssueDiscussions({
        discussionsRequested: true,
        cachedPayload: { discussions_enabled: false, comments: [], discussions: [] },
      }),
    ).toBe(false);

    // PR Related Issue tab: never fetched on initial Commits tab, fetched on tab click, cached afterwards
    expect(
      shouldFetchPrLinkedIssue({
        issueTabActivated: false,
        selectedIssueUrl: SAMPLE_ISSUE_DOC.url,
        cachedIssueDocs: {},
      }),
    ).toBe(false);
    expect(
      shouldFetchPrLinkedIssue({
        issueTabActivated: true,
        selectedIssueUrl: "",
        cachedIssueDocs: {},
      }),
    ).toBe(false);
    expect(
      shouldFetchPrLinkedIssue({
        issueTabActivated: true,
        selectedIssueUrl: SAMPLE_ISSUE_DOC.url,
        cachedIssueDocs: {},
      }),
    ).toBe(true);
    expect(
      shouldFetchPrLinkedIssue({
        issueTabActivated: true,
        selectedIssueUrl: SAMPLE_ISSUE_DOC.url,
        cachedIssueDocs: { [SAMPLE_ISSUE_DOC.url]: SAMPLE_ISSUE_DOC },
      }),
    ).toBe(false);
  });

  it("invokes exact generated IPC commands for Issue overview, lazy PR, lazy discussions, lazy issue, and commit diff", async () => {
    const prDocsSpy = vi
      .spyOn(commands, "loadPrReadingDocuments")
      .mockResolvedValue(SAMPLE_PR_READING_DOCS);
    const issueOverviewSpy = vi
      .spyOn(commands, "loadIssueReadingOverview")
      .mockResolvedValue(SAMPLE_ISSUE_OVERVIEW);
    const linkedPrSpy = vi.spyOn(commands, "loadLinkedReviewPr").mockResolvedValue(SAMPLE_PR_DOC);
    const discussionsSpy = vi.spyOn(commands, "loadIssueDiscussions").mockResolvedValue({
      discussions_enabled: false,
      comments: [],
      discussions: [],
    });
    const linkedIssueSpy = vi
      .spyOn(commands, "loadLinkedReviewIssue")
      .mockResolvedValue(SAMPLE_ISSUE_DOC);
    const commitDiffSpy = vi
      .spyOn(commands, "resolveCommitDiffTarget")
      .mockResolvedValue({ kind: "commit", oid: SAMPLE_COMMITS[0].oid });

    expect(await invokeLoadPrReadingDocuments("/repo", 51)).toEqual(SAMPLE_PR_READING_DOCS);
    expect(prDocsSpy).toHaveBeenCalledWith("/repo", 51);

    expect(await invokeLoadIssueReadingOverview("/repo", 50)).toEqual(SAMPLE_ISSUE_OVERVIEW);
    expect(issueOverviewSpy).toHaveBeenCalledWith("/repo", 50);

    expect(await invokeLoadLinkedReviewPr("/repo", 51)).toEqual(SAMPLE_PR_DOC);
    expect(linkedPrSpy).toHaveBeenCalledWith("/repo", 51);

    expect(await invokeLoadIssueDiscussions("/repo", 50)).toEqual({
      discussions_enabled: false,
      comments: [],
      discussions: [],
    });
    expect(discussionsSpy).toHaveBeenCalledWith("/repo", 50);

    expect(await invokeLoadLinkedReviewIssue("/repo", SAMPLE_ISSUE_DOC.url)).toEqual(
      SAMPLE_ISSUE_DOC,
    );
    expect(linkedIssueSpy).toHaveBeenCalledWith("/repo", SAMPLE_ISSUE_DOC.url);

    expect(await invokeResolveCommitDiffTarget("/repo", SAMPLE_COMMITS[0].oid, 51)).toEqual({
      kind: "commit",
      oid: SAMPLE_COMMITS[0].oid,
    });
    expect(commitDiffSpy).toHaveBeenCalledWith("/repo", SAMPLE_COMMITS[0].oid, 51);
  });

  it("formats state badges, timestamps, shortcut heading patterns, and linked PR GhContextItem cleanly", () => {
    expect(normalizeGhStateBadge("OPEN")).toEqual({ label: "Open", tone: "open" });
    expect(normalizeGhStateBadge("MERGED")).toEqual({ label: "Merged", tone: "merged" });
    expect(normalizeGhStateBadge("CLOSED")).toEqual({ label: "Closed", tone: "closed" });
    expect(normalizeGhStateBadge("DRAFT")).toEqual({ label: "Draft", tone: "draft" });

    const now = Date.parse("2026-12-04T03:00:00Z");
    expect(formatReadingTimestamp("2026-12-04T02:59:30Z", now)).toBe("たった今");
    expect(formatReadingTimestamp("2026-12-04T02:45:00Z", now)).toBe("15分前");
    expect(formatReadingTimestamp("2026-12-04T00:00:00Z", now)).toBe("3時間前");
    expect(formatReadingTimestamp("2026-12-01T03:00:00Z", now)).toBe("3日前");
    expect(formatReadingTimestamp("2026-01-15T03:00:00Z", now)).toBe("2026/01/15");

    expect(getShortcutHeadingPattern("issue").test("クローズ条件")).toBe(true);
    expect(getShortcutHeadingPattern("issue").test("完了条件")).toBe(true);
    expect(getShortcutHeadingPattern("pr").test("実機確認")).toBe(true);

    expect(buildGhContextItemFromLinkedPr(SAMPLE_ISSUE_OVERVIEW.linked_prs[0])).toEqual({
      number: 51,
      kind: "pull_request",
      title: "Issue/PR 2ペイン詳細ビューを追加する",
      head_ref: "issue-50-detail-view",
      base_ref: "main",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/51",
      state: "OPEN",
      author_login: "gitbrief-agent[bot]",
      is_bot_author: true,
    });
  });
});

describe("Issue #50 2ペイン詳細ビュー UI コンポーネント", () => {
  it("renders PR commits accordion initially collapsed and reveals full message + Diff jump button when expanded", () => {
    const collapsedHtml = renderToStaticMarkup(
      createElement(PrCommitListPane, {
        commits: SAMPLE_COMMITS,
        onOpenCommitDiff: vi.fn(),
      }),
    );
    expect(collapsedHtml).toContain('data-testid="pr-commits-list"');
    expect(collapsedHtml).toContain("1111111");
    expect(collapsedHtml).toContain("Issue と PR の遅延取得契約を追加する");
    expect(collapsedHtml).toContain("+124");
    expect(collapsedHtml).toContain("-18");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain('data-testid="pr-commit-body-1111111"');
    expect(collapsedHtml).not.toContain("このコミットの変更点を見る (Diff) →");

    const expandedHtml = renderToStaticMarkup(
      createElement(PrCommitListPane, {
        commits: SAMPLE_COMMITS,
        onOpenCommitDiff: vi.fn(),
        initialExpandedOids: [SAMPLE_COMMITS[0].oid],
      }),
    );
    expect(expandedHtml).toContain('data-testid="pr-commit-body-1111111"');
    expect(expandedHtml).toContain("モーダル起動時の過剰なAPI呼び出しを防ぐため");
    expect(expandedHtml).toContain('data-testid="pr-commit-diff-btn-1111111"');
    expect(expandedHtml).toContain("このコミットの変更点を見る (Diff) →");
    // Second commit stays collapsed
    expect(expandedHtml).not.toContain('data-testid="pr-commit-body-2222222"');

    const emptyHtml = renderToStaticMarkup(createElement(PrCommitListPane, { commits: [] }));
    expect(emptyHtml).toContain('data-testid="pr-commits-empty"');
  });

  it("renders IssueDiscussionsPane safely when GitHub Discussions are disabled without any error state", () => {
    const disabledWithComments: IssueDiscussionsPayload_Serialize = {
      discussions_enabled: false,
      comments: [
        {
          id: "c-1",
          author: "kkm-horikawa",
          body: "### 解決策の案\n\n遅延取得を徹底してください。",
          created_at: "2026-12-04T02:40:00Z",
          url: "https://github.com/gitbrief-dev/gitbrief/issues/50#issuecomment-1",
          resolved_images: {},
        },
      ],
      discussions: [],
    };
    const disabledHtml = renderToStaticMarkup(
      createElement(IssueDiscussionsPane, {
        payload: disabledWithComments,
        loading: false,
        error: "",
        onRetry: vi.fn(),
        onLinkError: vi.fn(),
      }),
    );
    expect(disabledHtml).toContain('data-testid="issue-discussions-content"');
    expect(disabledHtml).toContain("Issue コメント (1)");
    expect(disabledHtml).toContain("@kkm-horikawa");
    expect(disabledHtml).toContain("遅延取得を徹底してください。");
    expect(disabledHtml).not.toContain('role="alert"');
    expect(disabledHtml).not.toContain("関連 Discussions");

    const disabledEmptyHtml = renderToStaticMarkup(
      createElement(IssueDiscussionsPane, {
        payload: { discussions_enabled: false, comments: [], discussions: [] },
        loading: false,
        error: "",
        onRetry: vi.fn(),
        onLinkError: vi.fn(),
      }),
    );
    expect(disabledEmptyHtml).toContain('data-testid="issue-discussions-empty"');
    expect(disabledEmptyHtml).toContain("この Issue へのコメントはまだありません。");
    expect(disabledEmptyHtml).not.toContain('role="alert"');

    const loadingHtml = renderToStaticMarkup(
      createElement(IssueDiscussionsPane, {
        payload: null,
        loading: true,
        error: "",
        onRetry: vi.fn(),
        onLinkError: vi.fn(),
      }),
    );
    expect(loadingHtml).toContain('data-testid="issue-discussions-loading"');
    expect(loadingHtml).toContain("ディスカッション・コメントを取得中…");

    const enabledWithDiscussions: IssueDiscussionsPayload_Serialize = {
      discussions_enabled: true,
      comments: [],
      discussions: [
        {
          number: 12,
          title: "遅延取得アーキテクチャの議論",
          body: "Issue 起動を軽量に保つ設計案です。",
          url: "https://github.com/gitbrief-dev/gitbrief/discussions/12",
          author: "reviewer",
          created_at: "2026-12-04T02:10:00Z",
          category: "Ideas",
          is_answered: true,
          resolved_images: {},
          comments: [
            {
              id: "dc-1",
              author: "m-horikawa",
              body: "タブ切替時に取得する案を採用します。",
              created_at: "2026-12-04T02:20:00Z",
              url: "https://github.com/gitbrief-dev/gitbrief/discussions/12#discussioncomment-1",
              is_answer: true,
              resolved_images: {},
              replies: [
                {
                  id: "dr-1",
                  author: "reviewer",
                  body: "了解です！",
                  created_at: "2026-12-04T02:25:00Z",
                  url: "https://github.com/gitbrief-dev/gitbrief/discussions/12#discussioncomment-2",
                  resolved_images: {},
                },
              ],
            },
          ],
        },
      ],
    };
    const enabledHtml = renderToStaticMarkup(
      createElement(IssueDiscussionsPane, {
        payload: enabledWithDiscussions,
        loading: false,
        error: "",
        onRetry: vi.fn(),
        onLinkError: vi.fn(),
      }),
    );
    expect(enabledHtml).toContain("関連 Discussions (1)");
    expect(enabledHtml).toContain("Discussion #12");
    expect(enabledHtml).toContain("Ideas");
    expect(enabledHtml).toContain("回答済み");
    expect(enabledHtml).toContain("タブ切替時に取得する案を採用します。");
    expect(enabledHtml).toContain("了解です！");
  });

  it("renders IssueReadingWorkspace with 2 panes, collapsed linked PRs, expanded PR actions, and narrow 3-tab switcher", () => {
    const collapsedHtml = renderToStaticMarkup(
      createElement(IssueReadingWorkspace, {
        repoPath: "/repo/gitbrief",
        issueNumber: 50,
        initialOverview: SAMPLE_ISSUE_OVERVIEW,
        onOpenLinkedPr: vi.fn(),
        onOpenPrDiff: vi.fn(),
        onBriefMePr: vi.fn(),
      }),
    );
    expect(collapsedHtml).toContain('data-testid="issue-reading-workspace"');
    expect(collapsedHtml).toContain('data-testid="review-document-pane-issue"');
    expect(collapsedHtml).toContain("Issue #50");
    expect(collapsedHtml).toContain("クローズ条件");
    expect(collapsedHtml).toContain('data-testid="issue-tab-linked-prs"');
    expect(collapsedHtml).toContain("関連 PR (2)");
    expect(collapsedHtml).toContain('data-testid="issue-tab-discussions"');
    expect(collapsedHtml).toContain("ディスカッション");
    // Narrow-width 3-tab switcher
    expect(collapsedHtml).toContain('data-testid="issue-mobile-tabs"');
    expect(collapsedHtml).toContain("Issue 本文");
    // All linked PRs start collapsed
    expect(collapsedHtml).toContain('data-testid="issue-linked-pr-toggle-51"');
    expect(collapsedHtml).not.toContain('data-testid="issue-linked-pr-body-51"');

    const expandedHtml = renderToStaticMarkup(
      createElement(IssueReadingWorkspace, {
        repoPath: "/repo/gitbrief",
        issueNumber: 50,
        initialOverview: SAMPLE_ISSUE_OVERVIEW,
        initialExpandedPrNumbers: [51],
        initialPrDocs: { 51: SAMPLE_PR_DOC },
        onOpenLinkedPr: vi.fn(),
        onOpenPrDiff: vi.fn(),
        onBriefMePr: vi.fn(),
      }),
    );
    expect(expandedHtml).toContain('data-testid="issue-linked-pr-body-51"');
    expect(expandedHtml).toContain('data-testid="issue-linked-pr-open-51"');
    expect(expandedHtml).toContain("PR を開く");
    expect(expandedHtml).toContain('data-testid="issue-linked-pr-diff-51"');
    expect(expandedHtml).toContain("差分を見る");
    expect(expandedHtml).toContain('data-testid="issue-linked-pr-brief-51"');
    expect(expandedHtml).toContain("この PR を Brief Me");
    expect(expandedHtml).toContain("左に原文、右にコミットと関連Issueを表示します。");
  });

  it("renders PrReadingWorkspace defaulting to Commits tab and switching cleanly to Related Issue tab with AI summary", () => {
    const commitsTabHtml = renderToStaticMarkup(
      createElement(PrReadingWorkspace, {
        repoPath: "/repo/gitbrief",
        prNumber: 51,
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        initialDocs: SAMPLE_PR_READING_DOCS,
        onOpenCommitDiff: vi.fn(),
      }),
    );
    expect(commitsTabHtml).toContain('data-testid="pr-reading-workspace"');
    expect(commitsTabHtml).toContain('data-testid="review-document-pane-pr"');
    expect(commitsTabHtml).toContain('data-testid="pr-mobile-tabs"');
    expect(commitsTabHtml).toContain("PR 本文");
    expect(commitsTabHtml).toContain("コミット (2)");
    expect(commitsTabHtml).toContain("関連 Issue (2)");
    expect(commitsTabHtml).toMatch(
      /role="tab"[^>]*aria-selected="true"[^>]*data-testid="pr-tab-commits"/,
    );
    expect(commitsTabHtml).toMatch(
      /role="tab"[^>]*aria-selected="false"[^>]*data-testid="pr-tab-issue"/,
    );
    expect(commitsTabHtml).toContain('data-testid="pr-commits-list"');
    expect(commitsTabHtml).not.toContain('data-testid="pr-linked-issue-panel"');

    const issueTabHtml = renderToStaticMarkup(
      createElement(PrReadingWorkspace, {
        repoPath: "/repo/gitbrief",
        prNumber: 51,
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        initialDocs: SAMPLE_PR_READING_DOCS,
        initialRightTab: "issue",
        initialIssueDoc: SAMPLE_ISSUE_DOC,
        onOpenCommitDiff: vi.fn(),
      }),
    );
    expect(issueTabHtml).toContain('data-testid="pr-linked-issue-panel"');
    expect(issueTabHtml).toContain("IssueとPRを要約");
    expect(issueTabHtml).toContain('aria-label="関連 Issue を選択"');
    expect(issueTabHtml).toContain("#50");
    expect(issueTabHtml).toContain("#52");
    expect(issueTabHtml).toContain("一覧クリックで詳細を2ペインで確認したい。");
  });

  it("renders PrCompletionModal cleanly in both Issue mode and PR mode with Brief Me launch buttons", () => {
    const issueModalHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: SAMPLE_ISSUE_ITEM,
        onOpenBriefMe: vi.fn(),
        onOpenPrDiff: vi.fn(),
        onSwitchItem: vi.fn(),
      }),
    );
    expect(issueModalHtml).toContain('data-testid="pr-completion-modal"');
    expect(issueModalHtml).toContain("Issue #50");
    expect(issueModalHtml).toContain(SAMPLE_ISSUE_DOC.title);
    expect(issueModalHtml).toContain('data-testid="reading-modal-state-badge"');
    expect(issueModalHtml).toContain('data-testid="reading-modal-brief-me-btn"');
    expect(issueModalHtml).toContain("Brief Me");
    // Issue mode does NOT show PR-only header Diff button or PR completion footer
    expect(issueModalHtml).not.toContain('data-testid="reading-modal-pr-diff-btn"');
    expect(issueModalHtml).not.toContain('data-testid="pr-quick-lgtm-btn"');

    const prModalHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: SAMPLE_PR_ITEM,
        onOpenBriefMe: vi.fn(),
        onOpenPrDiff: vi.fn(),
        onOpenCommitDiff: vi.fn(),
      }),
    );
    expect(prModalHtml).toContain('data-testid="pr-completion-modal"');
    expect(prModalHtml).toContain('data-testid="reading-modal-header"');
    expect(prModalHtml).toContain("flex-col gap-2");
    expect(prModalHtml).toContain("sm:flex-row");
    expect(prModalHtml).toContain("PR #51: Issue/PR 2ペイン詳細ビューを追加する");
    expect(prModalHtml).toContain("issue-50-detail-view → main");
    expect(prModalHtml).toContain('data-testid="reading-modal-pr-diff-btn"');
    expect(prModalHtml).toContain("差分を見る");
    expect(prModalHtml).toContain('data-testid="reading-modal-brief-me-btn"');
    expect(prModalHtml).toContain("Brief Me");
    expect(prModalHtml).toContain('data-testid="pr-quick-lgtm-btn"');
    expect(prModalHtml).toContain("LGTM (Approve)");
  });

  it("includes narrow viewport (<= 700px) 3-tab responsive CSS rules without horizontal overflow", () => {
    const cssPath = resolve(process.cwd(), "src/features/briefing/prReading.css");
    const css = readFileSync(cssPath, "utf8");
    expect(css).toContain("@media (max-width: 700px)");
    expect(css).toContain(".gb-reading-tabs");
    expect(css).toContain(".gb-right-pane > header.gb-right-pane-header");
    expect(css).toContain("overflow-wrap: anywhere");

    const paneHtml = renderToStaticMarkup(
      createElement(ReviewDocumentPane, {
        doc: SAMPLE_ISSUE_DOC,
        source: "issue",
        active: true,
        onError: vi.fn(),
      }),
    );
    expect(paneHtml).toContain("Issue #50");
  });
});
