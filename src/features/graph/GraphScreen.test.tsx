import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { type CommitDetail_Serialize, commands, type DiffTarget } from "../../generated/bindings";
import {
  fetchCommitDetail,
  fetchGraphSnapshot,
  fetchRangeDetail,
  formatGraphError,
  isTauriRuntime,
} from "./api";
import { CommitInspector } from "./CommitInspector";
import { GraphScreen } from "./GraphScreen";
import {
  buildPreviewCommitDetail,
  buildPreviewRangeDetail,
  PREVIEW_GRAPH_SNAPSHOT,
} from "./mockData";
import { RefsSidebar } from "./RefsSidebar";

describe("GraphScreen & subcomponents", () => {
  it("renders REPOS & REFS sidebar with all sections and Working Tree when dirty", () => {
    const html = renderToStaticMarkup(
      <RefsSidebar
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        refs={PREVIEW_GRAPH_SNAPSHOT.refs}
        isDirty={true}
        selectedCommitOid={PREVIEW_GRAPH_SNAPSHOT.commits[0].oid}
        activeRefName={null}
        commitLaneByOid={{}}
        prIssues={[]}
        collapsedSections={{
          local: false,
          remote: false,
          pr_issues: false,
          tags: false,
          stashes: false,
          worktrees: false,
        }}
        onToggleSection={vi.fn()}
        onSelectRef={vi.fn()}
        onOpenWorkingTreeDiff={vi.fn()}
      />,
    );

    expect(html).toContain("REPOS &amp; REFS");
    expect(html).toContain("Working Tree");
    expect(html).toContain("LOCAL");
    expect(html).toContain("REMOTE");
    expect(html).toContain("PR &amp; ISSUES (0)");
    expect(html).toContain("未接続（Phase 2 で gh 連携）");
    expect(html).toContain("TAGS");
    expect(html).toContain("STASHES (1)");
    expect(html).toContain("WORKTREES (2)");
    expect(html).toContain("feat/full-module-diff");
    expect(html).toContain("v0.2.0");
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

  it("renders CommitInspector in single-commit mode and range compare mode", () => {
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
      />,
    );

    expect(singleHtml).toContain("COMMIT d4f8a12");
    expect(singleHtml).toContain("Compare main..HEAD");
    expect(singleHtml).toContain("CHANGED MODULES (4 files)");
    expect(singleHtml).toContain("fullFileRenderer.ts");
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

  it("renders GraphScreen safely in vertical and horizontal modes without Tauri runtime", () => {
    const onOpenDiff: (target?: DiffTarget) => void = vi.fn();
    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const detail = buildPreviewCommitDetail(headCommit);

    const verticalHtml = renderToStaticMarkup(
      <GraphScreen
        repo={null}
        orientation="vertical"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
        detailOverride={detail}
      />,
    );

    expect(verticalHtml).toContain("GRAPH");
    expect(verticalHtml).toContain("COMMIT MESSAGE");
    expect(verticalHtml).toContain("AUTHOR");
    expect(verticalHtml).toContain("TIME");
    expect(verticalHtml).toContain("CHANGES");
    expect(verticalHtml).toContain("<svg");
    expect(verticalHtml).toContain("<path");
    expect(verticalHtml).toContain("d4f8a12");
    expect(verticalHtml).toContain("COMMIT d4f8a12");
    expect(verticalHtml).toContain("Open Full Diff →");

    const horizontalHtml = renderToStaticMarkup(
      <GraphScreen
        repo={null}
        orientation="horizontal"
        sidebarOpen={true}
        onToggleSidebar={vi.fn()}
        onOpenDiff={onOpenDiff}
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

  it("wraps IPC commands and formats AppError payloads cleanly", async () => {
    expect(isTauriRuntime()).toBe(false);
    expect(formatGraphError({ code: "git_error", message: "bad ref" })).toBe("git_error: bad ref");
    expect(formatGraphError(new Error("boom"))).toBe("boom");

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

    await expect(fetchGraphSnapshot("/repo", 500)).resolves.toEqual(PREVIEW_GRAPH_SNAPSHOT);
    await expect(fetchCommitDetail("/repo", "abc")).resolves.toHaveProperty("modules");
    await expect(fetchRangeDetail("/repo", "base123", "head456")).resolves.toMatchObject({
      base_oid: "base123",
      head_oid: "head456",
    });

    expect(snapSpy).toHaveBeenCalledWith("/repo", 500);
    expect(detailSpy).toHaveBeenCalledWith("/repo", "abc");
    expect(rangeSpy).toHaveBeenCalledWith("/repo", "base123", "head456");

    snapSpy.mockRestore();
    detailSpy.mockRestore();
    rangeSpy.mockRestore();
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
});
