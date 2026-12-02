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
import { dispatchGraphMutationRefresh, GraphScreen } from "./GraphScreen";
import {
  buildPreviewCommitDetail,
  buildPreviewRangeDetail,
  PREVIEW_GRAPH_SNAPSHOT,
} from "./mockData";
import { RefsSidebar } from "./RefsSidebar";
import type { PrIssueItem, RecentRepoEntry } from "./types";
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

  it("renders REPOS & REFS sidebar with accurate PR/Issue states, branch ops, stashes, and worktrees", () => {
    const baseSections = {
      local: false,
      remote: false,
      pr_issues: false,
      tags: false,
      stashes: false,
      worktrees: false,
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
      />,
    );

    expect(html).toContain("REPOS &amp; REFS");
    expect(html).toContain("Working Tree");
    expect(html).toContain("LOCAL");
    expect(html).toContain("REMOTE");
    expect(html).toContain("PR &amp; ISSUES (3)");
    expect(html).not.toContain("未接続（Phase 2 で gh 連携）");
    expect(html).toContain("#42");
    expect(html).toContain("一致: feat/full-module-diff");
    expect(html).toContain("→ main");
    expect(html).toContain("#99");
    expect(html).toContain("#18");
    expect(html).not.toMatch(/\sdisabled(?:=|\s|>)/);

    // Branch Checkout & Delete: non-HEAD has Checkout + Delete; HEAD does not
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
    expect(html).toContain("WORKTREES (2)");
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
    expect(emptyGhHtml).toContain("0件 (オープン中の PR / Issue なし)");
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
        collapsedSections={{
          local: false,
          remote: false,
          pr_issues: false,
          tags: false,
          stashes: true,
          worktrees: true,
        }}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );
    expect(cleanHtml).not.toContain("Working Tree");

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
        collapsedSections={{
          local: false,
          remote: false,
          pr_issues: false,
          tags: false,
          stashes: true,
          worktrees: true,
        }}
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

    const horizontalHtml = renderToStaticMarkup(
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

    expect(horizontalHtml).toContain("BRANCH LANES");
    expect(horizontalHtml).toContain("Nov 25");
    expect(horizontalHtml).toContain("Dec 02");
    expect(horizontalHtml).toContain("選択コミット詳細カード");
    expect(horizontalHtml).toContain("Compare main..HEAD");
    expect(horizontalHtml).toContain("Open Full Diff →");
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
    expect(html).toContain("PR &amp; ISSUES (0)");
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
          remote: true,
          pr_issues: true,
          tags: true,
          stashes: true,
          worktrees: false,
        }}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
        worktrees={worktrees}
        onRemoveWorktree={vi.fn()}
        onOpenWorktreeCleanup={vi.fn()}
      />,
    );

    expect(sidebarHtml).toContain("WORKTREES (4)");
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
});
