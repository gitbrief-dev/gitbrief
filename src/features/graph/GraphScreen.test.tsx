import { Children, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  type CleanupWorktreesResult,
  type CommitDetail_Serialize,
  commands,
  type DiffTarget,
  type WorkingTreeStatus_Serialize,
  type WorktreeStatusEntry_Serialize,
} from "../../generated/bindings";
import { WorkingTreeBotActions, WorkingTreePanel } from "../diff/WorkingTreePanel";
import {
  checkoutRef,
  cleanupWorktrees,
  cloneRepository,
  createBranch,
  createTag,
  deleteBranch,
  fetchCommitDetail,
  fetchGraphSnapshot,
  fetchPrIssues,
  fetchRangeDetail,
  fetchWorkingTreeStatus,
  formatGraphError,
  gitFetch,
  gitPull,
  gitPush,
  isTauriRuntime,
  listWorktrees,
  openRepository,
  removeWorktree,
  resolvePrDiffTarget,
  stashApply,
  stashDrop,
  stashSave,
} from "./api";
import { CommitInspector } from "./CommitInspector";
import {
  dispatchGraphMutationRefresh,
  dispatchGraphRangeBriefMe,
  executeGraphBotPush,
  GraphScreen,
  INITIAL_COLLAPSED_SECTIONS,
  resolveCleanupModalLaunch,
  resolveCommitClickTransition,
  resolveInitialSelectedCommitOid,
  resolveRangeToHeadTransition,
  resolveSelectionAfterOrientationSwitch,
  SYNC_STATUS_AUTO_DISMISS_MS,
  shouldAutoDismissSyncStatus,
  upsertBoundedRecord,
} from "./GraphScreen";
import {
  formatSyncBannerMessage,
  GraphToolbar,
  GraphToolbarBotControls,
  SYNC_BANNER_HEADLINE_MAX_CHARS,
} from "./GraphToolbar";
import {
  buildGraphRangeBriefingContext,
  normalizeCommitRange,
  resolvePreviousTagRange,
} from "./graphLayout";
import {
  buildPreviewCommitDetail,
  buildPreviewRangeDetail,
  PREVIEW_GRAPH_SNAPSHOT,
} from "./mockData";
import {
  REFS_SECTION_INITIAL_LIMIT,
  RefsSidebar,
  sliceVisibleItems,
  sliceVisibleRefs,
} from "./RefsSidebar";
import type { GraphBriefingContext, PrIssueItem, RecentRepoEntry } from "./types";
import { WelcomeRepoHub } from "./WelcomeRepoHub";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";

describe("GraphScreen & subcomponents", () => {
  it("renders WelcomeRepoHub when repo/snapshot is null and never leaks dummy commits", () => {
    const emptyHtml = renderToStaticMarkup(
      <GraphScreen
        repo={null}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    );

    expect(emptyHtml).toContain("リポジトリを開いて GitBrief を始める");
    expect(emptyHtml).toContain("ローカルリポジトリを開く");
    expect(emptyHtml).toContain("リモートからクローン");
    expect(emptyHtml).toContain("最近開いたリポジトリ");
    expect(emptyHtml).not.toContain("d4f8a12");
    expect(emptyHtml).not.toContain("プレビューデータ表示中");

    // Even when repo summary is passed in non-Tauri runtime without snapshotOverride,
    // no dummy commits should be rendered.
    const nonTauriRepoHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    );
    expect(nonTauriRepoHtml).toContain("リポジトリを開いて GitBrief を始める");
    expect(nonTauriRepoHtml).toContain("gitbrief");
    expect(nonTauriRepoHtml).not.toContain("d4f8a12");
  });

  it("renders WelcomeRepoHub with recent repos, delete actions, and clone inputs", () => {
    const recentRepos: RecentRepoEntry[] = [
      {
        path: "/Users/m-horikawa/repos/kkm-horikawa/gitbrief",
        name: "gitbrief",
        headBranch: "feat/phase3",
        lastOpenedAt: "2026-12-02T14:00:00Z",
      },
    ];

    const hubHtml = renderToStaticMarkup(
      <WelcomeRepoHub
        recentRepos={recentRepos}
        tauriActive={true}
        onOpenRepo={vi.fn()}
        onCloneRepo={vi.fn()}
        onRemoveRecentRepo={vi.fn()}
      />,
    );

    expect(hubHtml).toContain("gitbrief");
    expect(hubHtml).toContain("feat/phase3");
    expect(hubHtml).toContain("/Users/m-horikawa/repos/kkm-horikawa/gitbrief");
    expect(hubHtml).toContain('aria-label="履歴から削除: gitbrief"');
    expect(hubHtml).toContain("フォルダ選択…");
    expect(hubHtml).toContain("参照…");
    expect(hubHtml).toContain("クローンして開く");
  });

  it("renders REPOS & REFS sidebar in work-priority section order with PR/Issue split, hover actions, quick filter, and cleanup entry", () => {
    const baseSections = {
      local: false,
      worktrees: false,
      pull_requests: false,
      issues: false,
      stashes: false,
      remote: false,
      tags: false,
    };

    const prItems: PrIssueItem[] = [
      {
        number: 42,
        title: "Full Module Diff",
        branch: "feat/full-module-diff",
        kind: "pull_request",
        baseRef: "main",
        url: "https://github.com/kkm-horikawa/gitbrief/pull/42",
      },
      {
        number: 99,
        title: "Remote-only PR without local branch",
        branch: "feat/remote-only",
        kind: "pull_request",
        baseRef: "main",
      },
      {
        number: 18,
        title: "Graph Switch Issue",
        kind: "issue",
      },
    ];

    const html = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={true}
        selectedCommitOid={PREVIEW_GRAPH_SNAPSHOT.commits[0].oid}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={prItems}
        collapsedSections={baseSections}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onCompareTagWithPrevious={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        onSelectPrIssue={vi.fn()}
        onCheckoutRef={vi.fn()}
        onDeleteBranch={vi.fn()}
        onOpenCreateBranch={vi.fn()}
        onOpenCreateTag={vi.fn()}
        onStashSave={vi.fn()}
        onStashApply={vi.fn()}
        onStashDrop={vi.fn()}
        onSwitchWorktree={vi.fn()}
        onOpenRepoCleanup={vi.fn()}
      />,
    );

    expect(html).toContain("REPOS &amp; REFS");
    expect(html).toContain('data-testid="sidebar-cleanup-btn"');
    expect(html).toContain('data-testid="sidebar-quick-filter"');
    expect(html).toContain("Working Tree");
    expect(html).toContain("LOCAL");
    expect(html).toContain("WORKTREES");
    expect(html).toContain("PULL REQUESTS");
    expect(html).toContain("ISSUES");
    expect(html).toContain("STASHES");
    expect(html).toContain("REMOTES");
    expect(html).toContain("TAGS");

    // Verify section order: LOCAL -> WORKTREES -> PULL REQUESTS -> ISSUES -> STASHES -> REMOTES -> TAGS
    const idxLocal = html.indexOf('data-testid="sidebar-section-local"');
    const idxWorktrees = html.indexOf('data-testid="sidebar-section-worktrees"');
    const idxPrs = html.indexOf('data-testid="sidebar-section-pull_requests"');
    const idxIssues = html.indexOf('data-testid="sidebar-section-issues"');
    const idxStashes = html.indexOf('data-testid="sidebar-section-stashes"');
    const idxRemote = html.indexOf('data-testid="sidebar-section-remote"');
    const idxTags = html.indexOf('data-testid="sidebar-section-tags"');
    expect(idxLocal).toBeGreaterThan(-1);
    expect(idxLocal).toBeLessThan(idxWorktrees);
    expect(idxWorktrees).toBeLessThan(idxPrs);
    expect(idxPrs).toBeLessThan(idxIssues);
    expect(idxIssues).toBeLessThan(idxStashes);
    expect(idxStashes).toBeLessThan(idxRemote);
    expect(idxRemote).toBeLessThan(idxTags);

    expect(html).toContain('data-testid="sidebar-count-pull_requests"');
    expect(html).toContain('data-testid="sidebar-count-issues"');
    expect(html).not.toContain("未接続（Phase 2 で gh 連携）");
    expect(html).toContain("#42");
    expect(html).toContain("一致: feat/full-module-diff");
    expect(html).toContain("→ main");
    expect(html).toContain("#99");
    expect(html).toContain("#18");
    expect(html).toContain('aria-label="前回タグから比較"');
    expect(html).not.toMatch(/\sdisabled(?:=|\s|>)/);

    // Branch Checkout & Delete: hover/focus reveal, non-HEAD has Checkout + Delete; HEAD does not
    expect(html).toContain("group-hover:opacity-100");
    expect(html).toContain("group-focus-within:opacity-100");
    expect(html).toContain('aria-label="チェックアウト main"');
    expect(html).toContain('aria-label="削除 main"');
    expect(html).not.toContain('aria-label="削除 feat/full-module-diff"');
    expect(html).toContain('aria-label="チェックアウト origin/main"');

    // Stashes: + Stash save + Apply / Pop / Drop
    expect(html).toContain('aria-label="Stash 保存"');
    expect(html).toContain('aria-label="Apply stash@{0}"');
    expect(html).toContain('aria-label="Pop stash@{0}"');
    expect(html).toContain('aria-label="Drop stash@{0}"');

    // Worktrees
    expect(html).toContain('data-testid="sidebar-count-worktrees"');
    expect(html).toContain("切替");

    // Empty / Loading / Unavailable PR states
    const emptyGhHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        ghAvailable={true}
        collapsedSections={baseSections}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(emptyGhHtml).toContain("0件 (オープン中の PR なし)");
    expect(emptyGhHtml).toContain("0件 (オープン中の Issue なし)");
    expect(emptyGhHtml).not.toContain("未接続（Phase 2 で gh 連携）");

    const unavailableGhHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        ghAvailable={false}
        collapsedSections={baseSections}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(unavailableGhHtml).toContain("gh CLI 未接続・GitHub リモートなし");

    const loadingGhHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        prIssuesLoading={true}
        collapsedSections={baseSections}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(loadingGhHtml).toContain("PR / Issue を読み込み中...");
  });

  it("omits Working Tree entry when repo is clean and collapses to narrow strip", () => {
    const cleanHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={INITIAL_COLLAPSED_SECTIONS}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(cleanHtml).not.toContain("Working Tree");
    // REMOTES and TAGS are collapsed by default with count badges
    expect(INITIAL_COLLAPSED_SECTIONS.remote).toBe(true);
    expect(INITIAL_COLLAPSED_SECTIONS.tags).toBe(true);
    expect(cleanHtml).toContain('data-testid="sidebar-count-remote"');
    expect(cleanHtml).toContain('data-testid="sidebar-count-tags"');
    expect(cleanHtml).not.toContain('aria-label="チェックアウト origin/main"');

    const collapsedHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={true}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={INITIAL_COLLAPSED_SECTIONS}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(collapsedHtml).toContain("サイドバーを開く");
    expect(collapsedHtml).not.toContain("LOCAL");
  });

  it("renders CommitInspector with Copy SHA, commit actions, clickable module files, and compare mode", () => {
    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const mainCommit = PREVIEW_GRAPH_SNAPSHOT.commits[1];
    const detail = buildPreviewCommitDetail(headCommit);
    const rangeDetail = buildPreviewRangeDetail(mainCommit.oid, headCommit.oid);

    const singleHtml = renderToStaticMarkup(
      <CommitInspector
        open={true}
        onToggleOpen={vi.fn()}
        selectedCommit={headCommit}
        commitDetail={detail}
        detailLoading={false}
        detailError={null}
        compareMode={false}
        compareTarget={{
          baseOid: mainCommit.oid,
          baseLabel: "main",
          headOid: headCommit.oid,
          headLabel: "HEAD",
        }}
        rangeDetail={null}
        rangeLoading={false}
        rangeError={null}
        onToggleCompare={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFileDiff={vi.fn()}
        onCheckoutCommit={vi.fn()}
        onCreateBranchFromCommit={vi.fn()}
        onCreateTagFromCommit={vi.fn()}
      />,
    );

    expect(singleHtml).toContain("COMMIT d4f8a12");
    expect(singleHtml).toContain("Copy SHA");
    expect(singleHtml).toContain("ブランチ作成");
    expect(singleHtml).toContain("タグ作成");
    expect(singleHtml).toContain("チェックアウト (Detached)");
    expect(singleHtml).toContain("Compare main..HEAD");
    expect(singleHtml).toContain("CHANGED MODULES (4 files)");
    expect(singleHtml).toContain("fullFileRenderer.ts");
    expect(singleHtml).toContain('title="src/diff-engine/fullFileRenderer.ts の Diff を開く"');
    expect(singleHtml).toContain("Open Full Diff →");

    const compareHtml = renderToStaticMarkup(
      <CommitInspector
        open={true}
        onToggleOpen={vi.fn()}
        selectedCommit={headCommit}
        commitDetail={detail}
        detailLoading={false}
        detailError={null}
        compareMode={true}
        compareTarget={{
          baseOid: mainCommit.oid,
          baseLabel: "main",
          headOid: headCommit.oid,
          headLabel: "HEAD",
        }}
        rangeDetail={rangeDetail}
        rangeLoading={false}
        rangeError={null}
        onToggleCompare={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    );

    expect(compareHtml).toContain('aria-pressed="true"');
    expect(compareHtml).toContain("CHANGED MODULES (5 files)");
    expect(compareHtml).toContain("VoiceDock.tsx");
    expect(compareHtml).toContain("+95");
    expect(compareHtml).toContain("-25");
  });

  it("renders GraphScreen action bar, sync badges, search, and vertical/horizontal graphs with snapshotOverride", () => {
    const onOpenDiff: (target?: DiffTarget) => void = vi.fn();
    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const detail = buildPreviewCommitDetail(headCommit);
    const wtStatus: WorkingTreeStatus_Serialize = {
      repo_path: PREVIEW_GRAPH_SNAPSHOT.repo.path,
      head_branch: "feat/full-module-diff",
      ahead: 3,
      behind: 2,
      remote_name: "origin",
      remote_url: "https://github.com/kkm-horikawa/gitbrief.git",
      files: [],
      staged_count: 2,
      unstaged_count: 4,
    };

    const verticalHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        detailOverride={detail}
        workingTreeStatus={wtStatus}
      />,
    );

    expect(verticalHtml).toContain('aria-label="コミットを検索"');
    expect(verticalHtml).toContain("HEAD へジャンプ");
    expect(verticalHtml).toContain("Working Tree (2 staged / 4 unstaged)");
    expect(verticalHtml).toContain("Fetch");
    expect(verticalHtml).toContain("Pull");
    expect(verticalHtml).toContain("↓2");
    expect(verticalHtml).toContain("Push");
    expect(verticalHtml).toContain("↑3");
    expect(verticalHtml).toContain("+ Branch");
    expect(verticalHtml).toContain("+ Tag");
    expect(verticalHtml).toContain("Working Tree へ戻る");
    expect(verticalHtml).toContain("GRAPH");
    expect(verticalHtml).toContain("COMMIT MESSAGE");
    expect(verticalHtml).toContain("<svg");
    expect(verticalHtml).toContain("<path");
    expect(verticalHtml).toContain("d4f8a12");
    expect(verticalHtml).toContain("COMMIT d4f8a12");
    expect(verticalHtml).toContain("Open Full Diff →");
    expect(verticalHtml).not.toContain("プレビューデータ表示中");

    const horizontalInitialHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        detailOverride={detail}
      />,
    );

    expect(horizontalInitialHtml).toContain("BRANCH LANES");
    expect(horizontalInitialHtml).toContain("Nov 25");
    expect(horizontalInitialHtml).toContain("Dec 02");
    expect(horizontalInitialHtml).toContain('data-testid="graph-range-select-toggle"');
    expect(horizontalInitialHtml).toContain('data-testid="horizontal-graph-hint-bar"');
    expect(horizontalInitialHtml).toContain(
      "コミットをクリックで詳細 · Shift+クリックで2点間の範囲選択",
    );
    expect(horizontalInitialHtml).not.toContain("選択コミット詳細カード");
    expect(horizontalInitialHtml).not.toContain("Compare main..HEAD");

    const horizontalSelectedHeadHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={headCommit.oid}
        detailOverride={detail}
      />,
    );

    expect(horizontalSelectedHeadHtml).toContain("選択コミット詳細カード");
    expect(horizontalSelectedHeadHtml).toContain("Compare main..HEAD");
    expect(horizontalSelectedHeadHtml).toContain("Open Full Diff →");
    expect(horizontalSelectedHeadHtml).toContain('aria-label="選択を解除"');
    expect(horizontalSelectedHeadHtml).not.toContain('data-testid="select-to-head-range-btn"');

    const olderCommit = PREVIEW_GRAPH_SNAPSHOT.commits[3];
    const horizontalSelectedOlderHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={olderCommit.oid}
        detailOverride={buildPreviewCommitDetail(olderCommit)}
      />,
    );

    expect(horizontalSelectedOlderHtml).toContain("選択コミット詳細カード");
    expect(horizontalSelectedOlderHtml).toContain('data-testid="select-to-head-range-btn"');
    expect(horizontalSelectedOlderHtml).toContain("HEAD までを追う");
  });

  it("renders snapshotOverride with has_more button and omits preview banner", () => {
    const html = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{ ...PREVIEW_GRAPH_SNAPSHOT, has_more: true }}
      />,
    );

    expect(html).not.toContain("プレビューデータ表示中");
    expect(html).toContain("さらに過去のコミットを読み込む (+500)");
    expect(html).toContain("PULL REQUESTS");
    expect(html).toContain("ISSUES");
    expect(html).not.toContain('aria-label="グラフレイアウト切替"');
  });

  it("wraps all Phase 3 Git & graph IPC commands and formats AppError payloads cleanly", async () => {
    expect(isTauriRuntime()).toBe(false);
    expect(formatGraphError({ code: "git_error", message: "bad ref" })).toBe("git_error: bad ref");
    expect(formatGraphError(new Error("boom"))).toBe("boom");

    const repoSummary = PREVIEW_GRAPH_SNAPSHOT.repo;
    const wtStatus: WorkingTreeStatus_Serialize = {
      repo_path: repoSummary.path,
      head_branch: "main",
      ahead: 1,
      behind: 0,
      remote_name: "origin",
      remote_url: "https://github.com/kkm-horikawa/gitbrief.git",
      files: [],
      staged_count: 0,
      unstaged_count: 0,
    };

    const openSpy = vi.spyOn(commands, "openRepository").mockResolvedValue(repoSummary);
    const cloneSpy = vi.spyOn(commands, "cloneRepository").mockResolvedValue(repoSummary);
    const snapSpy = vi
      .spyOn(commands, "getGraphSnapshot")
      .mockResolvedValue(PREVIEW_GRAPH_SNAPSHOT);
    const detailSpy = vi
      .spyOn(commands, "getCommitDetail")
      .mockResolvedValue(
        buildPreviewCommitDetail(PREVIEW_GRAPH_SNAPSHOT.commits[0]) as CommitDetail_Serialize,
      );
    const rangeSpy = vi
      .spyOn(commands, "getRangeDetail")
      .mockResolvedValue(buildPreviewRangeDetail("base123", "head456"));
    const wtSpy = vi.spyOn(commands, "getWorkingTreeStatus").mockResolvedValue(wtStatus);
    const checkoutSpy = vi.spyOn(commands, "checkoutRef").mockResolvedValue(repoSummary);
    const createBranchSpy = vi.spyOn(commands, "createBranch").mockResolvedValue(repoSummary);
    const deleteBranchSpy = vi.spyOn(commands, "deleteBranch").mockResolvedValue(repoSummary);
    const createTagSpy = vi.spyOn(commands, "createTag").mockResolvedValue(repoSummary);
    const fetchSpy = vi
      .spyOn(commands, "gitFetch")
      .mockResolvedValue({ action: "fetch", summary: "fetched", ahead: 0, behind: 0 });
    const pullSpy = vi
      .spyOn(commands, "gitPull")
      .mockResolvedValue({ action: "pull", summary: "pulled", ahead: 0, behind: 0 });
    const pushSpy = vi
      .spyOn(commands, "gitPush")
      .mockResolvedValue({ action: "push", summary: "pushed", ahead: 0, behind: 0 });
    const stashSaveSpy = vi.spyOn(commands, "stashSave").mockResolvedValue(wtStatus);
    const stashApplySpy = vi.spyOn(commands, "stashApply").mockResolvedValue(wtStatus);
    const stashDropSpy = vi.spyOn(commands, "stashDrop").mockResolvedValue(repoSummary);
    const prSpy = vi.spyOn(commands, "listPrIssues").mockResolvedValue([]);
    const resolvePrSpy = vi
      .spyOn(commands, "resolvePrDiffTarget")
      .mockResolvedValue({ kind: "range", base_oid: "base", head_oid: "head" });

    await expect(openRepository("/repo")).resolves.toEqual(repoSummary);
    await expect(
      cloneRepository({
        url: "https://example.com/r.git",
        destination_dir: "/tmp",
        folder_name: null,
      }),
    ).resolves.toEqual(repoSummary);
    await expect(fetchGraphSnapshot("/repo", 500)).resolves.toEqual(PREVIEW_GRAPH_SNAPSHOT);
    await expect(fetchCommitDetail("/repo", "abc")).resolves.toHaveProperty("modules");
    await expect(fetchRangeDetail("/repo", "base123", "head456")).resolves.toMatchObject({
      base_oid: "base123",
      head_oid: "head456",
    });
    await expect(fetchWorkingTreeStatus("/repo")).resolves.toEqual(wtStatus);
    await expect(checkoutRef("/repo", "main")).resolves.toEqual(repoSummary);
    await expect(createBranch("/repo", "feat/x", "HEAD", true)).resolves.toEqual(repoSummary);
    await expect(deleteBranch("/repo", "feat/old", false)).resolves.toEqual(repoSummary);
    await expect(createTag("/repo", "v1.0.0", "abc", "release")).resolves.toEqual(repoSummary);
    await expect(gitFetch("/repo")).resolves.toMatchObject({ action: "fetch" });
    await expect(gitPull("/repo")).resolves.toMatchObject({ action: "pull" });
    await expect(gitPush("/repo")).resolves.toMatchObject({ action: "push" });
    await expect(stashSave("/repo", "wip", true)).resolves.toEqual(wtStatus);
    await expect(stashApply("/repo", 0, true)).resolves.toEqual(wtStatus);
    await expect(stashDrop("/repo", 0)).resolves.toEqual(repoSummary);
    await expect(fetchPrIssues("/repo")).resolves.toEqual([]);
    await expect(resolvePrDiffTarget("/repo", 42)).resolves.toEqual({
      kind: "range",
      base_oid: "base",
      head_oid: "head",
    });

    expect(openSpy).toHaveBeenCalledWith("/repo");
    expect(cloneSpy).toHaveBeenCalledWith({
      url: "https://example.com/r.git",
      destination_dir: "/tmp",
      folder_name: null,
    });
    expect(snapSpy).toHaveBeenCalledWith("/repo", 500);
    expect(detailSpy).toHaveBeenCalledWith("/repo", "abc");
    expect(rangeSpy).toHaveBeenCalledWith("/repo", "base123", "head456");
    expect(wtSpy).toHaveBeenCalledWith("/repo");
    expect(checkoutSpy).toHaveBeenCalledWith("/repo", "main");
    expect(createBranchSpy).toHaveBeenCalledWith("/repo", "feat/x", "HEAD", true);
    expect(deleteBranchSpy).toHaveBeenCalledWith("/repo", "feat/old", false);
    expect(createTagSpy).toHaveBeenCalledWith("/repo", "v1.0.0", "abc", "release");
    expect(fetchSpy).toHaveBeenCalledWith("/repo");
    expect(pullSpy).toHaveBeenCalledWith("/repo");
    expect(pushSpy).toHaveBeenCalledWith("/repo");
    expect(stashSaveSpy).toHaveBeenCalledWith("/repo", "wip", true);
    expect(stashApplySpy).toHaveBeenCalledWith("/repo", 0, true);
    expect(stashDropSpy).toHaveBeenCalledWith("/repo", 0);
    expect(prSpy).toHaveBeenCalledWith("/repo");
    expect(resolvePrSpy).toHaveBeenCalledWith("/repo", 42);

    vi.restoreAllMocks();
  });

  it("omits worktree/stash pills from commit rows and culls horizontal 1,000-commit render", () => {
    const headWithWorktree = {
      ...PREVIEW_GRAPH_SNAPSHOT.commits[0],
      refs: [
        ...PREVIEW_GRAPH_SNAPSHOT.commits[0].refs,
        {
          name: "worktree/gitbrief-wt",
          short_name: "gitbrief-wt",
          kind: "worktree" as const,
          target_oid: PREVIEW_GRAPH_SNAPSHOT.commits[0].oid,
          is_head: false,
          lane_hint: 1,
        },
        {
          name: "refs/stash@{0}",
          short_name: "stash@{0}",
          kind: "stash" as const,
          target_oid: PREVIEW_GRAPH_SNAPSHOT.commits[0].oid,
          is_head: false,
          lane_hint: 1,
        },
      ],
    };

    const verticalHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{
          ...PREVIEW_GRAPH_SNAPSHOT,
          commits: [headWithWorktree, ...PREVIEW_GRAPH_SNAPSHOT.commits.slice(1)],
        }}
      />,
    );
    expect(verticalHtml).not.toContain("gitbrief-wt");
    expect(verticalHtml).not.toContain("stash@{0}");

    // 1,000 commits in Horizontal mode should cull offscreen nodes instead of rendering all 1,000
    const manyCommits = Array.from({ length: 1000 }, (_, idx) => {
      const rev = 999 - idx;
      const oid = `oid_${String(rev).padStart(6, "0")}`;
      const parentOid = rev > 0 ? `oid_${String(rev - 1).padStart(6, "0")}` : null;
      return {
        oid,
        short_oid: oid.slice(0, 7),
        message_subject: `commit ${rev}`,
        message_body: "",
        author_name: "m-horikawa",
        author_email: "m@example.com",
        committed_at: "2026-12-02T12:00:00Z",
        parent_oids: parentOid ? [parentOid] : [],
        refs: [],
        lane: rev % 3,
        additions: 1,
        deletions: 0,
        changed_files_count: 1,
      };
    });

    const horizontalHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{
          repo: PREVIEW_GRAPH_SNAPSHOT.repo,
          refs: [],
          commits: manyCommits,
          has_more: false,
        }}
      />,
    );

    const renderedButtons = (horizontalHtml.match(/aria-label="oid_/g) ?? []).length;
    expect(renderedButtons).toBeGreaterThan(5);
    expect(renderedButtons).toBeLessThan(35);
    expect(horizontalHtml.length).toBeLessThan(40_000);
  });

  it("truncates 131-char branch names, renders +N overflow in Vertical/Horizontal/RefsSidebar, and keeps PR refresh decoupled", () => {
    const longBranch = `feat/${"very-long-segment-".repeat(7)}end`;
    expect(longBranch.length).toBeGreaterThanOrEqual(131);

    const crowdedCommits = Array.from({ length: 6 }, (_, idx) => {
      const oid = `crowded_${String(idx).padStart(4, "0")}`;
      const parentOid = idx < 5 ? `crowded_${String(idx + 1).padStart(4, "0")}` : null;
      return {
        oid,
        short_oid: oid.slice(0, 7),
        message_subject: `feat: dense commit ${idx} ${"details ".repeat(8)}`,
        message_body: "",
        author_name: "m-horikawa",
        author_email: "m@example.com",
        committed_at: `2026-12-0${Math.max(1, 6 - idx)}T10:00:00Z`,
        parent_oids: parentOid ? [parentOid] : [],
        lane: idx === 0 ? 0 : 1,
        additions: 12,
        deletions: 3,
        changed_files_count: 2,
        refs:
          idx === 0
            ? [
                {
                  name: `refs/heads/${longBranch}`,
                  short_name: longBranch,
                  kind: "local_branch" as const,
                  target_oid: oid,
                  is_head: true,
                  lane_hint: 0,
                },
                {
                  name: "refs/heads/release/v0.2.0",
                  short_name: "release/v0.2.0",
                  kind: "local_branch" as const,
                  target_oid: oid,
                  is_head: false,
                  lane_hint: 0,
                },
                {
                  name: "refs/heads/hotfix/a",
                  short_name: "hotfix/a",
                  kind: "local_branch" as const,
                  target_oid: oid,
                  is_head: false,
                  lane_hint: 0,
                },
                {
                  name: "refs/tags/v0.2.0-rc1",
                  short_name: "v0.2.0-rc1",
                  kind: "tag" as const,
                  target_oid: oid,
                  is_head: false,
                  lane_hint: 0,
                },
              ]
            : [
                {
                  name: `refs/heads/side-${idx}-${longBranch.slice(0, 40)}`,
                  short_name: `side-${idx}-${longBranch.slice(0, 40)}`,
                  kind: "local_branch" as const,
                  target_oid: oid,
                  is_head: false,
                  lane_hint: 1,
                },
              ],
      };
    });

    const verticalLongHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onRefreshPrIssues={vi.fn()}
        prIssuesOverride={[
          {
            number: 101,
            title: `Long PR ${longBranch}`,
            branch: longBranch,
            kind: "pull_request",
            baseRef: "main",
            url: "https://github.com/gitbrief-dev/gitbrief/pull/101",
          },
        ]}
        snapshotOverride={{
          repo: PREVIEW_GRAPH_SNAPSHOT.repo,
          refs: crowdedCommits.flatMap((c) => c.refs),
          commits: crowdedCommits,
          has_more: false,
        }}
      />,
    );

    expect(verticalLongHtml).toContain("max-w-[155px]");
    expect(verticalLongHtml).toContain("flex-nowrap");
    expect(verticalLongHtml).toContain(`title="${longBranch}"`);
    expect(verticalLongHtml).toContain('data-testid="ref-overflow-badge"');
    expect(verticalLongHtml).toContain(">+2<");
    expect(verticalLongHtml).toContain('aria-label="PR / Issue を再読込"');
    expect(verticalLongHtml).toContain(`aria-label="チェックアウト side-1-`);
    expect(verticalLongHtml).toContain('aria-label="#101 を GitHub で開く"');

    const horizontalLongHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{
          repo: PREVIEW_GRAPH_SNAPSHOT.repo,
          refs: crowdedCommits.flatMap((c) => c.refs),
          commits: crowdedCommits,
          has_more: false,
        }}
      />,
    );

    expect(horizontalLongHtml).toContain("max-w-[145px]");
    expect(horizontalLongHtml).toContain("z-20");
    expect(horizontalLongHtml).toContain(`title="${longBranch}"`);
    // Adjacent secondary branch tip badges spaced by ~64-80px (< 165px) are culled
    expect(horizontalLongHtml).not.toContain("crowded_0004");
  });

  it("renders WORKTREES badges, Main/Current delete guards, WorktreeCleanupModal, and wraps worktree IPC commands", async () => {
    const worktrees: WorktreeStatusEntry_Serialize[] = [
      {
        path: "/repo/gitbrief",
        name: "gitbrief",
        branch: "main",
        head_oid: "aaa1111",
        is_main: true,
        is_current: true,
        is_dirty: false,
        is_prunable: false,
        is_merged: false,
        can_delete: false,
      },
      {
        path: "/repo/worktrees/merged-branch",
        name: "merged-branch",
        branch: "feat/merged-branch",
        head_oid: "bbb2222",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: false,
        is_merged: true,
        can_delete: true,
      },
      {
        path: "/repo/worktrees/dirty-branch",
        name: "dirty-branch",
        branch: "feat/dirty-branch",
        head_oid: "ccc3333",
        is_main: false,
        is_current: false,
        is_dirty: true,
        is_prunable: false,
        is_merged: false,
        can_delete: true,
      },
      {
        path: "/repo/worktrees/prunable-branch",
        name: "prunable-branch",
        branch: "feat/prunable",
        head_oid: "ddd4444",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: true,
        is_merged: false,
        can_delete: true,
      },
    ];

    const sidebarHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={{
          local: true,
          worktrees: false,
          pull_requests: true,
          issues: true,
          stashes: true,
          remote: true,
          tags: true,
        }}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        worktrees={worktrees}
        onRemoveWorktree={vi.fn()}
        onOpenWorktreeCleanup={vi.fn()}
      />,
    );

    expect(sidebarHtml).toContain("WORKTREES");
    expect(sidebarHtml).toContain('data-testid="sidebar-count-worktrees"');
    expect(sidebarHtml).toContain('aria-label="Worktree 一括掃除 / Prune"');
    expect(sidebarHtml).toContain(">Main<");
    expect(sidebarHtml).toContain(">現在<");
    expect(sidebarHtml).toContain(">Merged<");
    expect(sidebarHtml).toContain(">Dirty<");
    expect(sidebarHtml).toContain(">Prunable<");
    expect(sidebarHtml).toContain(
      'aria-label="削除不可: メインかつ現在開いているワークツリーのため削除できません"',
    );
    expect(sidebarHtml).toContain('aria-label="Worktree 削除 merged-branch"');
    expect(sidebarHtml).toContain('aria-label="Worktree 削除 dirty-branch"');

    const modalHtml = renderToStaticMarkup(
      <WorktreeCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/gitbrief"
        worktrees={worktrees}
        initialBranchFilter="feat/dirty-branch"
      />,
    );

    expect(modalHtml).toContain('data-testid="worktree-cleanup-modal"');
    expect(modalHtml).toContain("Worktree 一括掃除 / Prune");
    expect(modalHtml).toContain("feat/dirty-branch");
    expect(modalHtml).toContain("prune のみ実行");
    expect(modalHtml).toContain("紐づくローカルブランチも同時に削除");
    expect(modalHtml).toContain("未コミット変更 (Dirty) を含む 1 件も強制削除する");
    expect(modalHtml).toContain('disabled="" aria-label="選択: gitbrief"');
    expect(modalHtml).toContain('aria-label="個別削除: merged-branch"');
    expect(`${sidebarHtml}${modalHtml}`).not.toMatch(/whisper/i);

    // Sidebar header "整理" launches the branches tab; WORKTREES "掃除" and PR completion launch worktrees tab
    const headerLaunch = resolveCleanupModalLaunch("sidebar_header");
    expect(headerLaunch).toEqual({ initialTab: "branches", branchFilter: null });
    const branchesTabModalHtml = renderToStaticMarkup(
      <WorktreeCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/gitbrief"
        worktrees={worktrees}
        initialBranchFilter={headerLaunch.branchFilter}
        initialTab={headerLaunch.initialTab}
        onAnyCleanupCompleted={vi.fn()}
      />,
    );
    expect(branchesTabModalHtml).toContain(
      'role="tab" aria-selected="true" data-testid="cleanup-tab-branches"',
    );
    expect(branchesTabModalHtml).toContain(
      'role="tab" aria-selected="false" data-testid="cleanup-tab-worktrees"',
    );

    const worktreeLaunch = resolveCleanupModalLaunch("worktrees_section");
    expect(worktreeLaunch).toEqual({ initialTab: "worktrees", branchFilter: null });
    const worktreesTabModalHtml = renderToStaticMarkup(
      <WorktreeCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/gitbrief"
        worktrees={worktrees}
        initialBranchFilter={worktreeLaunch.branchFilter}
        initialTab={worktreeLaunch.initialTab}
        onAnyCleanupCompleted={vi.fn()}
      />,
    );
    expect(worktreesTabModalHtml).toContain(
      'role="tab" aria-selected="true" data-testid="cleanup-tab-worktrees"',
    );
    expect(worktreesTabModalHtml).toContain(
      'role="tab" aria-selected="false" data-testid="cleanup-tab-branches"',
    );
    expect(resolveCleanupModalLaunch("pr_completion", "feat/dirty-branch")).toEqual({
      initialTab: "worktrees",
      branchFilter: "feat/dirty-branch",
    });

    const cleanupRes: CleanupWorktreesResult = {
      removed_paths: ["/repo/worktrees/merged-branch"],
      pruned_count: 1,
      deleted_branches: ["feat/merged-branch"],
      skipped: [],
      summary: "1件のワークツリーを削除しました",
    };
    const listSpy = vi.spyOn(commands, "listWorktrees").mockResolvedValue(worktrees);
    const removeSpy = vi.spyOn(commands, "removeWorktree").mockResolvedValue(cleanupRes);
    const cleanupSpy = vi.spyOn(commands, "cleanupWorktrees").mockResolvedValue(cleanupRes);

    await expect(listWorktrees("/repo/gitbrief")).resolves.toEqual(worktrees);
    await expect(
      removeWorktree("/repo/gitbrief", "/repo/worktrees/merged-branch", false, true),
    ).resolves.toEqual(cleanupRes);
    await expect(
      cleanupWorktrees({
        repo_path: "/repo/gitbrief",
        worktree_paths: ["/repo/worktrees/merged-branch"],
        prune_only: false,
        force: false,
        delete_branches: true,
      }),
    ).resolves.toEqual(cleanupRes);

    expect(listSpy).toHaveBeenCalledWith("/repo/gitbrief");
    expect(removeSpy).toHaveBeenCalledWith(
      "/repo/gitbrief",
      "/repo/worktrees/merged-branch",
      false,
      true,
    );
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("triggers graph/worktree reload without waiting on hanging gh PR refresh in dispatchGraphMutationRefresh", () => {
    const clearCaches = vi.fn();
    const bumpReloadNonce = vi.fn();
    // Simulate a hanging background PR/gh fetch that never resolves
    const neverResolvingMutation = vi.fn(() => new Promise<void>(() => {}));

    dispatchGraphMutationRefresh({
      summary: PREVIEW_GRAPH_SNAPSHOT.repo,
      clearCaches,
      bumpReloadNonce,
      onRepoMutated: neverResolvingMutation,
    });

    expect(clearCaches).toHaveBeenCalledTimes(1);
    expect(bumpReloadNonce).toHaveBeenCalledTimes(1);
    expect(neverResolvingMutation).toHaveBeenCalledWith(PREVIEW_GRAPH_SNAPSHOT.repo);
  });

  it("renders range banner, FROM/TO badges, tag release comparison, CommitInspector range-to-head, and passes scenario context to onBriefMe", () => {
    const { commits, refs, repo } = PREVIEW_GRAPH_SNAPSHOT;
    const releaseRange = resolvePreviousTagRange(commits, refs, "v0.2.0");
    expect(releaseRange).not.toBeNull();
    if (!releaseRange) return;

    const releaseRangeDetail = buildPreviewRangeDetail(releaseRange.baseOid, releaseRange.headOid);
    const horizontalReleaseHtml = renderToStaticMarkup(
      <GraphScreen
        repo={repo}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialRangeSelection={releaseRange}
        rangeDetailOverride={releaseRangeDetail}
      />,
    );

    expect(horizontalReleaseHtml).toContain('data-testid="graph-range-banner"');
    expect(horizontalReleaseHtml).toContain("リリース変更点");
    expect(horizontalReleaseHtml).toContain("リリース差分: v0.1.0 .. v0.2.0");
    expect(horizontalReleaseHtml).toContain("2 commits");
    expect(horizontalReleaseHtml).toContain("1 PRs");
    expect(horizontalReleaseHtml).toContain("5 files");
    expect(horizontalReleaseHtml).toContain("+95");
    expect(horizontalReleaseHtml).toContain("-25");
    expect(horizontalReleaseHtml).toContain('data-testid="graph-range-brief-me-btn"');
    expect(horizontalReleaseHtml).toContain("この範囲を Brief Me");
    expect(horizontalReleaseHtml).toContain("Diff を見る");
    expect(horizontalReleaseHtml).toContain('data-testid="sidebar-count-tags"');
    expect(horizontalReleaseHtml).toContain('data-testid="graph-range-badge-from"');
    expect(horizontalReleaseHtml).toContain('data-testid="graph-range-badge-to"');
    expect(horizontalReleaseHtml).not.toContain("選択コミット詳細カード");

    const catchUpRange = normalizeCommitRange(commits, refs, commits[5].oid, commits[0].oid);
    expect(catchUpRange).not.toBeNull();
    if (!catchUpRange) return;

    const verticalCatchUpHtml = renderToStaticMarkup(
      <GraphScreen
        repo={repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialRangeSelection={catchUpRange}
        rangeDetailOverride={buildPreviewRangeDetail(catchUpRange.baseOid, catchUpRange.headOid)}
      />,
    );

    expect(verticalCatchUpHtml).toContain('data-testid="graph-range-banner"');
    expect(verticalCatchUpHtml).toContain("範囲キャッチアップ");
    expect(verticalCatchUpHtml).toContain("e5c78a9 .. feat/full-module-diff");
    expect(verticalCatchUpHtml).toContain('data-testid="graph-range-badge-from"');
    expect(verticalCatchUpHtml).toContain('data-testid="graph-range-badge-to"');

    // CommitInspector displays "HEAD までを追う" for non-HEAD commits
    const olderCommit = commits[3];
    const inspectorHtml = renderToStaticMarkup(
      <CommitInspector
        open={true}
        onToggleOpen={vi.fn()}
        selectedCommit={olderCommit}
        isHeadCommit={false}
        commitDetail={buildPreviewCommitDetail(olderCommit)}
        detailLoading={false}
        detailError={null}
        compareMode={false}
        compareTarget={null}
        rangeDetail={null}
        rangeLoading={false}
        rangeError={null}
        onToggleCompare={vi.fn()}
        onSelectRangeToHead={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    );
    expect(inspectorHtml).toContain('data-testid="select-to-head-range-btn"');
    expect(inspectorHtml).toContain("HEAD までを追う");

    // Pure state transitions: initial horizontal selection, orientation switch, Shift+click, picker, HEAD range, onBriefMe
    expect(
      resolveInitialSelectedCommitOid({
        snapshot: PREVIEW_GRAPH_SNAPSHOT,
        orientation: "horizontal",
      }),
    ).toBeNull();
    expect(
      resolveInitialSelectedCommitOid({
        snapshot: PREVIEW_GRAPH_SNAPSHOT,
        orientation: "vertical",
      }),
    ).toBe(commits[0].oid);

    const switchedToHoriz = resolveSelectionAfterOrientationSwitch({
      prevOrientation: "vertical",
      nextOrientation: "horizontal",
      selectedCommitOid: commits[0].oid,
      rangeSelection: null,
      rangePickerActive: false,
      snapshot: PREVIEW_GRAPH_SNAPSHOT,
    });
    expect(switchedToHoriz).toMatchObject({ shouldUpdate: true, selectedCommitOid: null });

    const switchedWithRange = resolveSelectionAfterOrientationSwitch({
      prevOrientation: "vertical",
      nextOrientation: "horizontal",
      selectedCommitOid: releaseRange.headOid,
      rangeSelection: releaseRange,
      rangePickerActive: false,
      snapshot: PREVIEW_GRAPH_SNAPSHOT,
    });
    expect(switchedWithRange.shouldUpdate).toBe(false);

    // Shift+Click when a commit is already selected immediately resolves catch_up_range
    const shiftSelected = resolveCommitClickTransition({
      commits,
      refs,
      clickedCommit: commits[5],
      shiftKey: true,
      rangePickerActive: false,
      rangeAnchorOid: null,
      selectedCommitOid: commits[0].oid,
    });
    expect(shiftSelected.rangeSelection).toMatchObject({
      baseOid: commits[5].oid,
      headOid: commits[0].oid,
      scenario: "catch_up_range",
    });
    expect(shiftSelected.rangePickerActive).toBe(false);

    // 2-step Range Picker flow
    const step1 = resolveCommitClickTransition({
      commits,
      refs,
      clickedCommit: commits[5],
      shiftKey: false,
      rangePickerActive: true,
      rangeAnchorOid: null,
      selectedCommitOid: null,
    });
    expect(step1).toMatchObject({
      rangePickerActive: true,
      rangeAnchorOid: commits[5].oid,
      rangeSelection: null,
    });
    const step2 = resolveCommitClickTransition({
      commits,
      refs,
      clickedCommit: commits[0],
      shiftKey: false,
      rangePickerActive: step1.rangePickerActive,
      rangeAnchorOid: step1.rangeAnchorOid,
      selectedCommitOid: step1.selectedCommitOid,
    });
    expect(step2.rangeSelection?.scenario).toBe("catch_up_range");
    expect(step2.rangePickerActive).toBe(false);

    // HEAD までを追う transition
    const toHead = resolveRangeToHeadTransition({
      commits,
      refs,
      fromOid: commits[3].oid,
      headCommitOid: commits[0].oid,
    });
    expect(toHead.rangeSelection).toMatchObject({
      baseOid: commits[3].oid,
      headOid: commits[0].oid,
      scenario: "catch_up_range",
    });

    // onBriefMe receives DiffTarget + GraphBriefingContext for release_notes & catch_up_range
    const onBriefMeSpy = vi.fn<(target?: DiffTarget, context?: GraphBriefingContext) => void>();
    dispatchGraphRangeBriefMe({
      commits,
      range: releaseRange,
      onBriefMe: onBriefMeSpy,
    });
    expect(onBriefMeSpy).toHaveBeenCalledWith(
      {
        kind: "range",
        base_oid: releaseRange.baseOid,
        head_oid: releaseRange.headOid,
      },
      buildGraphRangeBriefingContext(commits, releaseRange),
    );
    expect(onBriefMeSpy.mock.calls[0]?.[1]).toMatchObject({
      scenario: "release_notes",
      rangeLabel: "v0.1.0 .. v0.2.0",
      detectedPrCount: 1,
      preferGranularity: "by_pull_request",
    });

    dispatchGraphRangeBriefMe({
      commits,
      range: catchUpRange,
      onBriefMe: onBriefMeSpy,
    });
    expect(onBriefMeSpy.mock.calls[1]?.[1]).toMatchObject({
      scenario: "catch_up_range",
      rangeLabel: "e5c78a9 .. feat/full-module-diff",
      detectedPrCount: 0,
      preferGranularity: "by_commit",
    });

    // GraphToolbar range picker guide states (step 1: pick start; step 2: pick end or HEAD)
    const toolbarStep1Html = renderToStaticMarkup(
      <GraphToolbar
        headBranch="main"
        searchQuery=""
        onChangeSearchQuery={vi.fn()}
        totalCommitCount={10}
        filteredCommitCount={10}
        hasHeadCommit={true}
        onJumpToHead={vi.fn()}
        rangePickerActive={true}
        rangeAnchorLabel={null}
        onToggleRangePicker={vi.fn()}
        onCancelRangePicker={vi.fn()}
        isDirty={false}
        stagedCount={0}
        unstagedCount={0}
        ahead={0}
        behind={0}
        remoteName="origin"
        syncBusyAction={null}
        syncStatusMessage={null}
        syncErrorMessage={null}
        onDismissSyncMessage={vi.fn()}
        onGitFetch={vi.fn()}
        onGitPull={vi.fn()}
        onGitPush={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        onCreateBranch={vi.fn(async () => true)}
        onCreateTag={vi.fn(async () => true)}
        defaultTargetOid={null}
        defaultTargetLabel={null}
        activeInlineForm={null}
        onChangeActiveInlineForm={vi.fn()}
        mutationBusy={false}
      />,
    );
    expect(toolbarStep1Html).toContain('data-testid="graph-range-select-toggle"');
    expect(toolbarStep1Html).toContain('aria-pressed="true"');
    expect(toolbarStep1Html).toContain("始点をクリック");
    expect(toolbarStep1Html).not.toContain('aria-label="グラフレイアウト切替"');

    const toolbarStep2Html = renderToStaticMarkup(
      <GraphToolbar
        headBranch="main"
        searchQuery=""
        onChangeSearchQuery={vi.fn()}
        totalCommitCount={10}
        filteredCommitCount={10}
        hasHeadCommit={true}
        onJumpToHead={vi.fn()}
        rangePickerActive={true}
        rangeAnchorLabel="78a12e3"
        rangeAnchorIsHead={false}
        onToggleRangePicker={vi.fn()}
        onSelectRangeToHead={vi.fn()}
        onCancelRangePicker={vi.fn()}
        isDirty={false}
        stagedCount={0}
        unstagedCount={0}
        ahead={0}
        behind={0}
        remoteName="origin"
        syncBusyAction={null}
        syncStatusMessage={null}
        syncErrorMessage={null}
        onDismissSyncMessage={vi.fn()}
        onGitFetch={vi.fn()}
        onGitPull={vi.fn()}
        onGitPush={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        onCreateBranch={vi.fn(async () => true)}
        onCreateTag={vi.fn(async () => true)}
        defaultTargetOid={null}
        defaultTargetLabel={null}
        activeInlineForm={null}
        onChangeActiveInlineForm={vi.fn()}
        mutationBusy={false}
      />,
    );
    expect(toolbarStep2Html).toContain("FROM 78a12e3");
    expect(toolbarStep2Html).toContain("終点をクリック または HEAD まで選択");
    expect(toolbarStep2Html).toContain('data-testid="graph-range-picker-to-head-btn"');

    const combinedHtml = `${horizontalReleaseHtml}${verticalCatchUpHtml}${inspectorHtml}${toolbarStep1Html}${toolbarStep2Html}`;
    expect(combinedHtml).not.toMatch(/whisper/i);
    expect(combinedHtml).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("renders Agent Bot Push / PR / setup entry points across GraphScreen, GraphToolbar, and WorkingTreePanel (configured & unconfigured)", async () => {
    function findByTestId(
      node: unknown,
      testId: string,
    ): ReactElement<Record<string, unknown>> | null {
      if (!isValidElement(node)) {
        return null;
      }
      const props = node.props as Record<string, unknown>;
      if (props["data-testid"] === testId) {
        return node as ReactElement<Record<string, unknown>>;
      }
      for (const child of Children.toArray(props.children as never)) {
        const match = findByTestId(child, testId);
        if (match) return match;
      }
      return null;
    }

    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const detail = buildPreviewCommitDetail(headCommit);
    const sampleWtStatus: WorkingTreeStatus_Serialize = {
      repo_path: PREVIEW_GRAPH_SNAPSHOT.repo.path,
      head_branch: "feat/agent-bot-workflow",
      ahead: 2,
      behind: 0,
      remote_name: "origin",
      remote_url: "https://github.com/gitbrief-dev/gitbrief.git",
      files: [],
      staged_count: 0,
      unstaged_count: 0,
    };

    // 1. Unconfigured GraphScreen & GraphToolbar
    const onOpenSetupToolbar = vi.fn();
    const graphUnconfiguredHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        detailOverride={detail}
        workingTreeStatus={sampleWtStatus}
        agentBotConfigured={false}
        onOpenAgentBotSetup={onOpenSetupToolbar}
      />,
    );

    expect(graphUnconfiguredHtml).toContain('data-testid="graph-bot-setup-btn"');
    expect(graphUnconfiguredHtml).toContain("Bot連携");
    expect(graphUnconfiguredHtml).not.toContain('data-testid="graph-bot-push-btn"');
    expect(graphUnconfiguredHtml).not.toContain('data-testid="graph-bot-pr-btn"');

    const unconfiguredControls = GraphToolbarBotControls({
      agentBotConfigured: false,
      isBotPushBusy: false,
      disabled: false,
      onOpenAgentBotSetup: onOpenSetupToolbar,
    });
    const setupBtn = findByTestId(unconfiguredControls, "graph-bot-setup-btn");
    expect(setupBtn).not.toBeNull();
    expect(setupBtn?.props.disabled).toBe(false);
    (setupBtn?.props.onClick as (() => void) | undefined)?.();
    expect(onOpenSetupToolbar).toHaveBeenCalledTimes(1);

    // Omitting onOpenAgentBotSetup keeps unconfigured button safely disabled
    const disabledControls = GraphToolbarBotControls({
      agentBotConfigured: false,
      isBotPushBusy: false,
      disabled: false,
    });
    expect(findByTestId(disabledControls, "graph-bot-setup-btn")?.props.disabled).toBe(true);

    // 2. Configured GraphScreen & GraphToolbar
    const onPushAsBotToolbar = vi.fn();
    const onCreateBotPrToolbar = vi.fn();
    const graphConfiguredHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        workingTreeStatus={sampleWtStatus}
        agentBotConfigured={true}
        botActorLogin="gitbrief-agent[bot]"
        onGitPushAsBot={onPushAsBotToolbar}
        onOpenCreateBotPr={onCreateBotPrToolbar}
      />,
    );

    expect(graphConfiguredHtml).toContain('data-testid="graph-bot-push-btn"');
    expect(graphConfiguredHtml).toContain("Bot Push");
    expect(graphConfiguredHtml).toContain('data-testid="graph-bot-pr-btn"');
    expect(graphConfiguredHtml).toContain("Bot PR作成");
    expect(graphConfiguredHtml).toContain("gitbrief-agent[bot]");
    expect(graphConfiguredHtml).not.toContain('data-testid="graph-bot-setup-btn"');

    // Responsive 1024px-1440px checks: Row 1 & Row 2 wrap cleanly and buttons prevent internal wrapping
    expect(graphConfiguredHtml).toContain("flex min-w-0 flex-1 flex-wrap items-center gap-2");
    expect(graphConfiguredHtml).toContain("min-w-[120px]");
    expect(graphConfiguredHtml).toContain("shrink-0 items-center gap-1 whitespace-nowrap");
    expect(graphConfiguredHtml).toContain("xl:inline-flex");

    const configuredControls = GraphToolbarBotControls({
      agentBotConfigured: true,
      botActorLogin: "gitbrief-agent[bot]",
      isBotPushBusy: false,
      disabled: false,
      onGitPushAsBot: onPushAsBotToolbar,
      onOpenCreateBotPr: onCreateBotPrToolbar,
    });
    const botPushBtn = findByTestId(configuredControls, "graph-bot-push-btn");
    const botPrBtn = findByTestId(configuredControls, "graph-bot-pr-btn");
    (botPushBtn?.props.onClick as (() => void) | undefined)?.();
    (botPrBtn?.props.onClick as (() => void) | undefined)?.();
    expect(onPushAsBotToolbar).toHaveBeenCalledTimes(1);
    expect(onCreateBotPrToolbar).toHaveBeenCalledTimes(1);

    // 3. Busy states via syncBusyAction="push_bot" and botSyncBusy=true
    const toolbarBusyHtml = renderToStaticMarkup(
      <GraphToolbar
        headBranch="feat/agent-bot-workflow"
        searchQuery=""
        onChangeSearchQuery={vi.fn()}
        totalCommitCount={10}
        filteredCommitCount={10}
        hasHeadCommit={true}
        onJumpToHead={vi.fn()}
        isDirty={false}
        stagedCount={0}
        unstagedCount={0}
        ahead={2}
        behind={0}
        remoteName="origin"
        syncBusyAction="push_bot"
        agentBotConfigured={true}
        botActorLogin="gitbrief-agent[bot]"
        syncStatusMessage={null}
        syncErrorMessage={null}
        onDismissSyncMessage={vi.fn()}
        onGitFetch={vi.fn()}
        onGitPull={vi.fn()}
        onGitPush={vi.fn()}
        onGitPushAsBot={vi.fn()}
        onOpenCreateBotPr={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        onCreateBranch={vi.fn(async () => true)}
        onCreateTag={vi.fn(async () => true)}
        defaultTargetOid={null}
        defaultTargetLabel={null}
        activeInlineForm={null}
        onChangeActiveInlineForm={vi.fn()}
        mutationBusy={false}
      />,
    );
    expect(toolbarBusyHtml).toContain("animate-spin");
    expect(toolbarBusyHtml).toContain('data-testid="graph-bot-push-btn"');
    expect(toolbarBusyHtml).toContain('disabled=""');

    // 4. executeGraphBotPush custom callback & Tauri command fallback
    const busyStates: Array<string | null> = [];
    const customPushSpy = vi.fn(async () => {});
    const setStatusSpy = vi.fn();
    const setErrorSpy = vi.fn();
    const countsSpy = vi.fn();
    const refreshSpy = vi.fn(async () => {});

    await executeGraphBotPush({
      activeRepoPath: "/repo/gitbrief",
      tauriActive: false,
      onGitPushAsBot: customPushSpy,
      setSyncBusyAction: (a) => busyStates.push(a),
      setSyncStatusMessage: setStatusSpy,
      setSyncErrorMessage: setErrorSpy,
      onSyncCountsUpdated: countsSpy,
      refreshAfterMutation: refreshSpy,
    });
    expect(customPushSpy).toHaveBeenCalledTimes(1);
    expect(busyStates).toEqual(["push_bot", null]);

    const tauriPushSpy = vi.fn(async () => ({
      action: "push_bot",
      summary: "gitbrief-agent[bot] 名義で push 完了",
      ahead: 0,
      behind: 0,
    }));
    await executeGraphBotPush({
      activeRepoPath: "/repo/gitbrief",
      tauriActive: true,
      pushBranchAsBot: tauriPushSpy,
      setSyncBusyAction: (a) => busyStates.push(a),
      setSyncStatusMessage: setStatusSpy,
      setSyncErrorMessage: setErrorSpy,
      onSyncCountsUpdated: countsSpy,
      refreshAfterMutation: refreshSpy,
    });
    expect(tauriPushSpy).toHaveBeenCalledWith("/repo/gitbrief");
    expect(countsSpy).toHaveBeenCalledWith(0, 0);
    expect(setStatusSpy).toHaveBeenCalledWith("gitbrief-agent[bot] 名義で push 完了");
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    await executeGraphBotPush({
      activeRepoPath: "/repo/gitbrief",
      tauriActive: false,
      setSyncBusyAction: (a) => busyStates.push(a),
      setSyncStatusMessage: setStatusSpy,
      setSyncErrorMessage: setErrorSpy,
      onSyncCountsUpdated: countsSpy,
      refreshAfterMutation: refreshSpy,
    });
    expect(setErrorSpy).toHaveBeenCalledWith(
      "Bot 名義の Push 操作は Tauri デスクトップ起動時に動作します。",
    );

    // 5. WorkingTreePanel Bot action strip (unconfigured & configured, sidebar & top)
    const onWtPushAsBot = vi.fn();
    const onWtCreateBotPr = vi.fn();
    const onWtSetup = vi.fn();

    const wtUnconfiguredHtml = renderToStaticMarkup(
      <WorkingTreePanel
        variant="sidebar"
        status={sampleWtStatus}
        agentBotConfigured={false}
        onOpenAgentBotSetup={onWtSetup}
      />,
    );
    expect(wtUnconfiguredHtml).toContain('data-testid="wt-bot-actions"');
    expect(wtUnconfiguredHtml).toContain('data-testid="wt-bot-setup-btn"');
    expect(wtUnconfiguredHtml).toContain("Agent Bot 設定（自己PR回避）");
    expect(wtUnconfiguredHtml).toContain("未設定");
    expect(wtUnconfiguredHtml).not.toContain('data-testid="wt-bot-push-btn"');

    const wtUnconfiguredActions = WorkingTreeBotActions({
      agentBotConfigured: false,
      isBusy: false,
      isBotPushBusy: false,
      onOpenAgentBotSetup: onWtSetup,
    });
    (
      findByTestId(wtUnconfiguredActions, "wt-bot-setup-btn")?.props.onClick as
        | (() => void)
        | undefined
    )?.();
    expect(onWtSetup).toHaveBeenCalledTimes(1);

    const wtConfiguredHtml = renderToStaticMarkup(
      <WorkingTreePanel
        variant="sidebar"
        status={sampleWtStatus}
        agentBotConfigured={true}
        botActorLogin="gitbrief-agent[bot]"
        onPushAsBot={onWtPushAsBot}
        onOpenCreateBotPr={onWtCreateBotPr}
        onOpenAgentBotSetup={onWtSetup}
      />,
    );
    expect(wtConfiguredHtml).toContain("Bot 名義公開");
    expect(wtConfiguredHtml).toContain("gitbrief-agent[bot]");
    expect(wtConfiguredHtml).toContain('data-testid="wt-bot-push-btn"');
    expect(wtConfiguredHtml).toContain("Bot として Push");
    expect(wtConfiguredHtml).toContain("↑2");
    expect(wtConfiguredHtml).toContain('data-testid="wt-bot-pr-btn"');
    expect(wtConfiguredHtml).toContain("Bot として PR 作成");
    expect(wtConfiguredHtml).toContain('data-testid="wt-bot-settings-link"');

    const wtConfiguredBusyHtml = renderToStaticMarkup(
      <WorkingTreePanel
        variant="top"
        status={sampleWtStatus}
        agentBotConfigured={true}
        botActorLogin="gitbrief-agent[bot]"
        botActionBusy={true}
        onPushAsBot={onWtPushAsBot}
        onOpenCreateBotPr={onWtCreateBotPr}
      />,
    );
    expect(wtConfiguredBusyHtml).toContain("animate-spin");
    expect(wtConfiguredBusyHtml).toContain('disabled=""');

    const wtConfiguredActions = WorkingTreeBotActions({
      agentBotConfigured: true,
      botActorLogin: "gitbrief-agent[bot]",
      ahead: 2,
      isBusy: false,
      isBotPushBusy: false,
      onPushAsBot: onWtPushAsBot,
      onOpenCreateBotPr: onWtCreateBotPr,
      onOpenAgentBotSetup: onWtSetup,
    });
    (
      findByTestId(wtConfiguredActions, "wt-bot-push-btn")?.props.onClick as
        | (() => void)
        | undefined
    )?.();
    (
      findByTestId(wtConfiguredActions, "wt-bot-pr-btn")?.props.onClick as (() => void) | undefined
    )?.();
    (
      findByTestId(wtConfiguredActions, "wt-bot-settings-link")?.props.onClick as
        | (() => void)
        | undefined
    )?.();
    expect(onWtPushAsBot).toHaveBeenCalledTimes(1);
    expect(onWtCreateBotPr).toHaveBeenCalledTimes(1);
    expect(onWtSetup).toHaveBeenCalledTimes(2);

    const allBotHtml = `${graphUnconfiguredHtml}${graphConfiguredHtml}${toolbarBusyHtml}${wtUnconfiguredHtml}${wtConfiguredHtml}${wtConfiguredBusyHtml}`;
    expect(allBotHtml).not.toMatch(/whisper/i);
    expect(allBotHtml).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("bounds GraphScreen LRU detail caches, slices large ref lists, and windows SVG without blur filters", () => {
    // 1. Bounded LRU record evicts oldest entries and promotes re-accessed keys
    let cache: Record<string, number> = {};
    cache = upsertBoundedRecord(cache, "c1", 1, 3);
    cache = upsertBoundedRecord(cache, "c2", 2, 3);
    cache = upsertBoundedRecord(cache, "c3", 3, 3);
    expect(Object.keys(cache)).toEqual(["c1", "c2", "c3"]);
    // Re-access c1 to promote it, then insert c4 -> c2 must be evicted
    cache = upsertBoundedRecord(cache, "c1", 10, 3);
    cache = upsertBoundedRecord(cache, "c4", 4, 3);
    expect(Object.keys(cache)).toEqual(["c3", "c1", "c4"]);
    expect(cache.c1).toBe(10);
    expect(cache.c2).toBeUndefined();

    // 2. Large ref lists are sliced in RefsSidebar (6 initial items) while keeping HEAD & active ref pinned
    expect(REFS_SECTION_INITIAL_LIMIT).toBe(6);
    const manyTags = Array.from({ length: 120 }, (_, idx) => ({
      name: `refs/tags/v0.${String(idx).padStart(3, "0")}.0`,
      short_name: `v0.${String(idx).padStart(3, "0")}.0`,
      kind: "tag" as const,
      target_oid: `tag_oid_${idx}`,
      is_head: false,
      lane_hint: 0,
      committed_at: `2026-10-${String((idx % 28) + 1).padStart(2, "0")}T12:00:00Z`,
      is_default_branch: false,
      upstream_gone: false,
    }));
    const sliced = sliceVisibleRefs(manyTags, REFS_SECTION_INITIAL_LIMIT, "refs/tags/v0.115.0");
    expect(sliced.visible).toHaveLength(REFS_SECTION_INITIAL_LIMIT + 1);
    expect(sliced.visible[0]?.name).toBe("refs/tags/v0.115.0");
    expect(sliced.hiddenCount).toBe(120 - (REFS_SECTION_INITIAL_LIMIT + 1));

    const manyPrs: PrIssueItem[] = Array.from({ length: 10 }, (_, idx) => ({
      number: 100 + idx,
      title: `PR item ${idx}`,
      branch: `feat/pr-${idx}`,
      kind: "pull_request",
    }));
    const prSliceTest = sliceVisibleItems(
      manyPrs,
      REFS_SECTION_INITIAL_LIMIT,
      (p) => p.number === 109,
      (p) => `pr-${p.number}`,
    );
    expect(prSliceTest.visible[0]?.number).toBe(109);
    expect(prSliceTest.hiddenCount).toBe(3);

    const sidebarHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={manyTags}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={manyPrs}
        collapsedSections={{
          local: true,
          worktrees: true,
          pull_requests: false,
          issues: true,
          stashes: true,
          remote: true,
          tags: false,
        }}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(sidebarHtml).toContain('data-testid="refs-show-more-tags"');
    expect(sidebarHtml).toContain("残り 114 件");
    expect(sidebarHtml).toContain('data-testid="refs-show-more-pull_requests"');
    expect(sidebarHtml).toContain("+ 残り 4 件を表示");

    // Quick filter auto-expands matching collapsed REMOTES section and renders gone badge
    const goneLocalRef = {
      name: "refs/heads/feat/pruned-branch",
      short_name: "feat/pruned-branch",
      kind: "local_branch" as const,
      target_oid: "gone123",
      is_head: false,
      lane_hint: 0,
      committed_at: "2026-12-03T10:00:00Z",
      is_default_branch: false,
      upstream_gone: true,
    };
    const filteredSidebarHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={[...PREVIEW_GRAPH_SNAPSHOT.refs, goneLocalRef]}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={INITIAL_COLLAPSED_SECTIONS}
        initialFilterQuery="origin/main"
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(filteredSidebarHtml).toContain("origin/main");
    expect(filteredSidebarHtml).not.toContain('data-testid="sidebar-section-tags"');

    const goneSidebarHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={[goneLocalRef]}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={INITIAL_COLLAPSED_SECTIONS}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(goneSidebarHtml).toContain(">gone<");

    const emptyFilterHtml = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={false}
        selectedCommitOid={null}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={INITIAL_COLLAPSED_SECTIONS}
        initialFilterQuery="nonexistent-xyz-999"
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(emptyFilterHtml).toContain('data-testid="sidebar-filter-empty"');

    // 3. Vertical graph windows SVG height & Horizontal graph omits blur filters / backdrop-blur
    const commits200 = Array.from({ length: 200 }, (_, idx) => {
      const rev = 199 - idx;
      const oid = `v_oid_${String(rev).padStart(4, "0")}`;
      const parentOid = rev > 0 ? `v_oid_${String(rev - 1).padStart(4, "0")}` : null;
      return {
        oid,
        short_oid: oid.slice(0, 7),
        message_subject: `commit ${rev}`,
        message_body: "",
        author_name: "author",
        author_email: "author@example.com",
        committed_at: "2026-12-02T12:00:00Z",
        parent_oids: parentOid ? [parentOid] : [],
        refs: [],
        lane: rev % 2,
        additions: 1,
        deletions: 0,
        changed_files_count: 1,
      };
    });

    const verticalLargeHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{
          repo: PREVIEW_GRAPH_SNAPSHOT.repo,
          refs: [],
          commits: commits200,
          has_more: false,
        }}
      />,
    );
    const svgHeightMatch = verticalLargeHtml.match(/<svg[^>]*height="(\d+)"/);
    expect(svgHeightMatch).not.toBeNull();
    // 200 commits * 42px = 8,400px total height; windowed SVG height must be far smaller
    expect(Number(svgHeightMatch?.[1] ?? 99999)).toBeLessThan(2000);

    const horizontalLargeHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        snapshotOverride={{
          repo: PREVIEW_GRAPH_SNAPSHOT.repo,
          refs: [],
          commits: commits200,
          has_more: false,
        }}
      />,
    );
    expect(horizontalLargeHtml).not.toContain("feGaussianBlur");
    expect(horizontalLargeHtml).not.toContain("backdrop-blur");

    // 4. CommitInspector renders commitDetail.commit.message_body even when snapshot omits message_body
    const snapshotCommitNoBody = {
      ...PREVIEW_GRAPH_SNAPSHOT.commits[0],
      message_body: "",
    };
    const fullDetail = buildPreviewCommitDetail(PREVIEW_GRAPH_SNAPSHOT.commits[0]);
    const inspectorWithDetailBody = renderToStaticMarkup(
      <CommitInspector
        open={true}
        onToggleOpen={vi.fn()}
        selectedCommit={snapshotCommitNoBody}
        commitDetail={fullDetail}
        detailLoading={false}
        detailError={null}
        compareMode={false}
        compareTarget={null}
        rangeDetail={null}
        rangeLoading={false}
        rangeError={null}
        onToggleCompare={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    );
    expect(inspectorWithDetailBody).toContain(fullDetail.commit.message_body);
  });

  it("shows direct PR open and Brief Me (#N) actions in both vertical and horizontal Graph views only when the selected commit has a linked PR", () => {
    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const nonPrCommit = PREVIEW_GRAPH_SNAPSHOT.commits[PREVIEW_GRAPH_SNAPSHOT.commits.length - 1];
    const openPrs = [
      {
        number: 42,
        kind: "pull_request" as const,
        title: "Full module diff viewer",
        head_ref: "feat/full-module-diff",
        base_ref: "main",
        url: "https://github.com/example/repo/pull/42",
        state: "OPEN",
        author_login: "dev",
        is_bot_author: false,
      },
    ];

    // Vertical: selected commit matches open PR #42 by branch ref
    const verticalWithPrHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        onOpenLinkedPr={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={headCommit.oid}
        ghItemsOverride={openPrs}
      />,
    );
    expect(verticalWithPrHtml).toContain('data-testid="commit-inspector-linked-pr"');
    expect(verticalWithPrHtml).toContain('data-testid="commit-inspector-open-pr-btn"');
    expect(verticalWithPrHtml).toContain("PR #42 を開く（原文・レビュー）");
    expect(verticalWithPrHtml).toContain("Brief Me (#42)");

    // Vertical: non-PR commit hides linked PR card and uses plain Brief Me
    const verticalWithoutPrHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="vertical"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        onOpenLinkedPr={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={nonPrCommit.oid}
        ghItemsOverride={openPrs}
      />,
    );
    expect(verticalWithoutPrHtml).not.toContain('data-testid="commit-inspector-linked-pr"');
    expect(verticalWithoutPrHtml).not.toContain('data-testid="commit-inspector-open-pr-btn"');
    expect(verticalWithoutPrHtml).not.toContain("Brief Me (#42)");

    // Horizontal: selected commit with linked PR renders direct open PR + Brief Me (#42)
    const horizontalWithPrHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        onOpenLinkedPr={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={headCommit.oid}
        ghItemsOverride={openPrs}
      />,
    );
    expect(horizontalWithPrHtml).toContain('data-testid="horizontal-open-pr-btn"');
    expect(horizontalWithPrHtml).toContain("PR #42 を開く（原文・レビュー）");
    expect(horizontalWithPrHtml).toContain("Brief Me (#42)");

    // Horizontal: non-PR commit omits unrelated PR open button
    const horizontalWithoutPrHtml = renderToStaticMarkup(
      <GraphScreen
        repo={PREVIEW_GRAPH_SNAPSHOT.repo}
        orientation="horizontal"
        sidebarOpen={false}
        onToggleSidebar={vi.fn()}
        onOpenDiff={vi.fn()}
        onBriefMe={vi.fn()}
        onOpenLinkedPr={vi.fn()}
        snapshotOverride={PREVIEW_GRAPH_SNAPSHOT}
        initialSelectedCommitOid={nonPrCommit.oid}
        ghItemsOverride={openPrs}
      />,
    );
    expect(horizontalWithoutPrHtml).not.toContain('data-testid="horizontal-open-pr-btn"');
    expect(horizontalWithoutPrHtml).not.toContain("Brief Me (#42)");
  });

  it("caps massive multi-line sync messages in GraphToolbar banner to a compact single line with bounded scrollable details", () => {
    // 1. Pure formatter: concise single-line message has no details
    const concise = formatSyncBannerMessage("Pull 完了: 42件のファイルを更新 (+1280 -340)");
    expect(concise.headline).toBe("Pull 完了: 42件のファイルを更新 (+1280 -340)");
    expect(concise.hasDetails).toBe(false);
    expect(concise.extraLineCount).toBe(0);

    // 2. Pure formatter: massive 200-line output condenses to first line + extra line count
    const massiveLines = [
      "Updating a1b2c3d..e4f5a6b",
      "Fast-forward",
      ...Array.from(
        { length: 198 },
        (_, i) => ` src/file_${String(i).padStart(3, "0")}.ts | 10 +++++-----`,
      ),
    ];
    const massiveRaw = massiveLines.join("\n");
    const formattedMassive = formatSyncBannerMessage(massiveRaw);
    expect(formattedMassive.headline).toBe("Updating a1b2c3d..e4f5a6b");
    expect(formattedMassive.headline).not.toContain("\n");
    expect(formattedMassive.hasDetails).toBe(true);
    expect(formattedMassive.extraLineCount).toBe(199);

    // 3. Pure formatter: single ultra-long line truncates cleanly with ellipsis
    const ultraLong = `Pull 完了: ${"segment/".repeat(40)}tail`;
    const formattedLong = formatSyncBannerMessage(ultraLong);
    expect(formattedLong.headline.length).toBeLessThanOrEqual(SYNC_BANNER_HEADLINE_MAX_CHARS);
    expect(formattedLong.headline.endsWith("…")).toBe(true);
    expect(formattedLong.hasDetails).toBe(true);
    expect(formattedLong.extraLineCount).toBe(0);

    // 4. Auto-dismiss guard only fires for green status banner when details are collapsed
    expect(SYNC_STATUS_AUTO_DISMISS_MS).toBeGreaterThanOrEqual(5000);
    expect(
      shouldAutoDismissSyncStatus({
        syncStatusMessage: "Pull 完了: すでに最新です",
        syncErrorMessage: null,
        syncDetailsExpanded: false,
      }),
    ).toBe(true);
    expect(
      shouldAutoDismissSyncStatus({
        syncStatusMessage: "Pull 完了: すでに最新です",
        syncErrorMessage: null,
        syncDetailsExpanded: true,
      }),
    ).toBe(false);
    expect(
      shouldAutoDismissSyncStatus({
        syncStatusMessage: "Pull 完了",
        syncErrorMessage: "git_error: conflict",
        syncDetailsExpanded: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoDismissSyncStatus({
        syncStatusMessage: null,
        syncErrorMessage: null,
        syncDetailsExpanded: false,
      }),
    ).toBe(false);

    const baseToolbarProps = {
      headBranch: "main",
      searchQuery: "",
      onChangeSearchQuery: vi.fn(),
      totalCommitCount: 10,
      filteredCommitCount: 10,
      hasHeadCommit: true,
      onJumpToHead: vi.fn(),
      isDirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      ahead: 0,
      behind: 0,
      remoteName: "origin",
      syncBusyAction: null,
      onDismissSyncMessage: vi.fn(),
      onGitFetch: vi.fn(),
      onGitPull: vi.fn(),
      onGitPush: vi.fn(),
      onOpenWorkingTreeDiff: vi.fn(),
      onCreateBranch: vi.fn().mockResolvedValue(true),
      onCreateTag: vi.fn().mockResolvedValue(true),
      defaultTargetOid: null,
      defaultTargetLabel: null,
      activeInlineForm: null,
      onChangeActiveInlineForm: vi.fn(),
      mutationBusy: false,
    };

    // 5. Concise green banner: single line, no detail toggle, dismiss button present
    const conciseHtml = renderToStaticMarkup(
      <GraphToolbar
        {...baseToolbarProps}
        syncStatusMessage="Pull 完了: 42件のファイルを更新 (+1280 -340)"
        syncErrorMessage={null}
      />,
    );
    expect(conciseHtml).toContain('data-testid="graph-sync-banner"');
    expect(conciseHtml).toContain('role="status"');
    expect(conciseHtml).toContain("Pull 完了: 42件のファイルを更新 (+1280 -340)");
    expect(conciseHtml).toContain("truncate whitespace-nowrap");
    expect(conciseHtml).toContain('data-testid="graph-sync-banner-dismiss"');
    expect(conciseHtml).not.toContain('data-testid="graph-sync-banner-toggle"');
    expect(conciseHtml).not.toContain('data-testid="graph-sync-banner-details"');

    // 6. Massive multi-line notice (collapsed default): keeps single-line headline, omits lines 2..200
    const collapsedMassiveHtml = renderToStaticMarkup(
      <GraphToolbar {...baseToolbarProps} syncStatusMessage={massiveRaw} syncErrorMessage={null} />,
    );
    expect(collapsedMassiveHtml).toContain('data-testid="graph-sync-banner"');
    expect(collapsedMassiveHtml).toContain("Updating a1b2c3d..e4f5a6b");
    expect(collapsedMassiveHtml).toContain('data-testid="graph-sync-banner-extra-lines"');
    expect(collapsedMassiveHtml).toContain("+199行");
    expect(collapsedMassiveHtml).toContain('data-testid="graph-sync-banner-toggle"');
    expect(collapsedMassiveHtml).toContain('aria-expanded="false"');
    expect(collapsedMassiveHtml).not.toContain("src/file_197.ts");
    expect(collapsedMassiveHtml).not.toContain('data-testid="graph-sync-banner-details"');

    // 7. Massive multi-line notice (expanded): bounded scrollable <pre> with max-h-36 & overflow-y-auto
    const expandedMassiveHtml = renderToStaticMarkup(
      <GraphToolbar
        {...baseToolbarProps}
        syncStatusMessage={null}
        syncErrorMessage={massiveRaw}
        initialSyncDetailsExpanded={true}
      />,
    );
    expect(expandedMassiveHtml).toContain('role="alert"');
    expect(expandedMassiveHtml).toContain('aria-expanded="true"');
    expect(expandedMassiveHtml).toContain('data-testid="graph-sync-banner-details"');
    expect(expandedMassiveHtml).toContain("max-h-36");
    expect(expandedMassiveHtml).toContain("overflow-y-auto");
    expect(expandedMassiveHtml).toContain("src/file_197.ts");
  });
});
