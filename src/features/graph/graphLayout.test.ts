import { describe, expect, it } from "vitest";
import type { CommitNode, RefItem } from "../../generated/bindings";
import {
  buildHorizontalBezierPath,
  buildHorizontalGraphLayout,
  buildVerticalBezierPath,
  buildVerticalGraphLayout,
  computeHorizontalVisibleRange,
  filterCommits,
  formatRelativeTime,
  getCommitDisplayRefs,
  getLaneColor,
  groupRefsByKind,
  hasStackedRefPills,
  LANE_COLORS,
  orderCommitsChronologically,
  parseStashIndex,
  resolveCompareBaseTarget,
} from "./graphLayout";
import { PREVIEW_GRAPH_SNAPSHOT } from "./mockData";
import {
  deriveRepoFolderName,
  hasGithubRemote,
  loadRecentRepos,
  recordRecentRepo,
  removeRecentRepo,
} from "./recentRepos";

function makeCommit(overrides: Partial<CommitNode> & { oid: string }): CommitNode {
  return {
    short_oid: overrides.oid.slice(0, 7),
    message_subject: "commit message",
    message_body: "",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-12-01T10:00:00Z",
    parent_oids: [],
    refs: [],
    lane: 0,
    additions: 10,
    deletions: 2,
    changed_files_count: 1,
    ...overrides,
  };
}

describe("graphLayout pure geometry & helpers", () => {
  it("assigns deterministic theme colors per lane including wrap-around", () => {
    expect(getLaneColor(0)).toBe("#3b82f6");
    expect(getLaneColor(1)).toBe("#14b8a6");
    expect(getLaneColor(2)).toBe("#a855f7");
    expect(getLaneColor(3)).toBe("#f59e0b");
    expect(getLaneColor(LANE_COLORS.length)).toBe(LANE_COLORS[0]);
    expect(getLaneColor(LANE_COLORS.length + 2)).toBe(LANE_COLORS[2]);
  });

  it("builds vertical straight paths for same-lane edges and cubic Beziers across lanes", () => {
    const straight = buildVerticalBezierPath(14, 21, 14, 63, 0, 0, true);
    expect(straight).toBe("M 14 21 L 14 63");

    const branchMergeIn = buildVerticalBezierPath(30, 27, 14, 150, 1, 0, true);
    expect(branchMergeIn).toContain("C ");
    expect(branchMergeIn.startsWith("M 30 27 L 30")).toBe(true);
    expect(branchMergeIn.endsWith("14 150")).toBe(true);

    const forkOut = buildVerticalBezierPath(14, 27, 46, 150, 0, 2, false);
    expect(forkOut).toContain("C ");
    expect(forkOut.startsWith("M 14 27 C ")).toBe(true);
    expect(forkOut.endsWith("L 46 150")).toBe(true);
  });

  it("computes vertical layout coordinates and truncated parent stubs", () => {
    const commits: CommitNode[] = [
      makeCommit({
        oid: "aaaaaaa1111111",
        lane: 1,
        parent_oids: ["bbbbbbb2222222"],
        refs: [
          {
            name: "refs/heads/feat",
            short_name: "feat",
            kind: "local_branch",
            target_oid: "aaaaaaa1111111",
            is_head: true,
            lane_hint: 1,
          },
        ],
      }),
      makeCommit({
        oid: "bbbbbbb2222222",
        lane: 0,
        parent_oids: ["missing3333333"],
      }),
    ];

    const layout = buildVerticalGraphLayout(commits);
    expect(layout.nodes).toHaveLength(2);
    // First row has stacked ref pills (height 54 -> center y = 27), second row height 42 -> center y = 54 + 21 = 75
    expect(layout.nodeByOid.aaaaaaa1111111.y).toBe(27);
    expect(layout.nodeByOid.bbbbbbb2222222.y).toBe(75);
    expect(layout.totalHeight).toBe(96);

    const normalEdge = layout.edges.find((e) => !e.isTruncatedStub);
    expect(normalEdge).toBeDefined();
    expect(normalEdge?.path).toContain("C ");

    const stubEdge = layout.edges.find((e) => e.isTruncatedStub);
    expect(stubEdge).toBeDefined();
    expect(stubEdge?.toOid).toBe("missing3333333");
  });

  it("orders commits chronologically left-to-right and guarantees parents sit left of children even on equal timestamps", () => {
    const sharedTs = "2026-12-01T12:00:00Z";
    const child = makeCommit({
      oid: "child1111",
      committed_at: sharedTs,
      parent_oids: ["parent000"],
      lane: 1,
    });
    const parent = makeCommit({
      oid: "parent000",
      committed_at: sharedTs,
      parent_oids: [],
      lane: 0,
    });

    const ordered = orderCommitsChronologically([child, parent]);
    expect(ordered.map((c) => c.oid)).toEqual(["parent000", "child1111"]);

    const hLayout = buildHorizontalGraphLayout([child, parent], []);
    expect(hLayout.nodeByOid.parent000.x).toBeLessThan(hLayout.nodeByOid.child1111.x);
  });

  it("builds horizontal cubic Bezier paths, lane headers, and date ruler ticks", () => {
    const straight = buildHorizontalBezierPath(40, 85, 120, 85, 0, 0);
    expect(straight).toBe("M 40 85 L 120 85");

    const fork = buildHorizontalBezierPath(40, 85, 220, 167, 0, 1);
    expect(fork).toContain("C ");
    expect(fork.endsWith("L 220 167")).toBe(true);

    const merge = buildHorizontalBezierPath(120, 167, 300, 85, 1, 0);
    expect(merge).toContain("C ");
    expect(merge.startsWith("M 120 167 L ")).toBe(true);

    const hLayout = buildHorizontalGraphLayout(
      PREVIEW_GRAPH_SNAPSHOT.commits,
      PREVIEW_GRAPH_SNAPSHOT.refs,
    );

    expect(hLayout.lanes.length).toBeGreaterThanOrEqual(4);
    expect(hLayout.lanes[0].label).toBe("main");
    expect(hLayout.lanes[1].label).toBe("feat/full-module-diff");
    expect(hLayout.dateTicks.length).toBeGreaterThanOrEqual(2);
    expect(hLayout.edges.length).toBeGreaterThan(0);

    for (const node of hLayout.nodes) {
      for (const parentOid of node.commit.parent_oids) {
        const parentNode = hLayout.nodeByOid[parentOid];
        if (parentNode) {
          expect(parentNode.x).toBeLessThan(node.x);
        }
      }
    }
  });

  it("groups refs by kind and resolves main..HEAD compare targets", () => {
    const grouped = groupRefsByKind(PREVIEW_GRAPH_SNAPSHOT.refs);
    expect(grouped.local.length).toBe(4);
    expect(grouped.remote.length).toBe(2);
    expect(grouped.tags.length).toBe(2);
    expect(grouped.stashes.length).toBe(1);
    expect(grouped.worktrees.length).toBe(2);

    const headCommit = PREVIEW_GRAPH_SNAPSHOT.commits[0];
    const compare = resolveCompareBaseTarget(
      PREVIEW_GRAPH_SNAPSHOT.commits,
      PREVIEW_GRAPH_SNAPSHOT.refs,
      headCommit,
    );
    expect(compare).toEqual({
      baseOid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
      baseLabel: "main",
      headOid: headCommit.oid,
      headLabel: "HEAD",
    });

    // When selected commit IS main, falls back to first parent
    const mainCommit = PREVIEW_GRAPH_SNAPSHOT.commits[1];
    const fallbackCompare = resolveCompareBaseTarget(
      PREVIEW_GRAPH_SNAPSHOT.commits,
      PREVIEW_GRAPH_SNAPSHOT.refs,
      mainCommit,
    );
    expect(fallbackCompare?.baseOid).toBe(mainCommit.parent_oids[0]);
    expect(fallbackCompare?.headOid).toBe(mainCommit.oid);
  });

  it("formats relative timestamps cleanly", () => {
    const now = Date.parse("2026-12-02T15:00:00Z");
    const sampleRefs: RefItem[] = [];
    expect(sampleRefs).toHaveLength(0);
    expect(formatRelativeTime("2026-12-02T14:48:00Z", now)).toBe("12m ago");
    expect(formatRelativeTime("2026-12-02T13:00:00Z", now)).toBe("2h ago");
    expect(formatRelativeTime("2026-11-30T15:00:00Z", now)).toBe("2d ago");
  });

  it("excludes worktree and stash refs from commit display pills", () => {
    const commit = makeCommit({
      oid: "abc1234",
      refs: [
        {
          name: "refs/heads/main",
          short_name: "main",
          kind: "local_branch",
          target_oid: "abc1234",
          is_head: false,
          lane_hint: 0,
        },
        {
          name: "worktree/gitbrief",
          short_name: "gitbrief",
          kind: "worktree",
          target_oid: "abc1234",
          is_head: false,
          lane_hint: 0,
        },
        {
          name: "refs/stash@{0}",
          short_name: "stash@{0}",
          kind: "stash",
          target_oid: "abc1234",
          is_head: false,
          lane_hint: 0,
        },
      ],
    });

    const displayRefs = getCommitDisplayRefs(commit);
    expect(displayRefs.map((r) => r.kind)).toEqual(["local_branch"]);

    const onlyWorktree = makeCommit({
      oid: "def5678",
      refs: [
        {
          name: "worktree/gitbrief",
          short_name: "gitbrief",
          kind: "worktree",
          target_oid: "def5678",
          is_head: false,
          lane_hint: 0,
        },
      ],
    });
    expect(getCommitDisplayRefs(onlyWorktree)).toHaveLength(0);
    expect(hasStackedRefPills(onlyWorktree)).toBe(false);
  });

  it("emits periodic date ruler ticks across same-day commits and computes visible range", () => {
    const sameDayCommits: CommitNode[] = Array.from({ length: 16 }, (_, idx) => {
      const rev = 15 - idx;
      const oid = `commit_${String(rev).padStart(4, "0")}`;
      const parentOid = rev > 0 ? `commit_${String(rev - 1).padStart(4, "0")}` : null;
      return makeCommit({
        oid,
        short_oid: oid.slice(0, 7),
        committed_at: `2026-12-02T${String(10 + Math.floor(rev / 4)).padStart(2, "0")}:${String((rev % 4) * 15).padStart(2, "0")}:00Z`,
        parent_oids: parentOid ? [parentOid] : [],
        lane: 0,
      });
    });

    const hLayout = buildHorizontalGraphLayout(sameDayCommits, []);
    expect(hLayout.dateTicks.length).toBeGreaterThanOrEqual(4);
    expect(hLayout.dateTicks[0].label).toBe("Dec 02");
    expect(hLayout.dateTicks[1].label).toContain("Dec 02 ");
    expect(hLayout.dateTicks[hLayout.dateTicks.length - 1].x).toBeGreaterThan(500);

    const range = computeHorizontalVisibleRange(400, 1200, 208, 280);
    expect(range).toEqual({ startX: 120, endX: 1672 });
  });

  it("filters commits by message, author, SHA, or ref name and parses stash index", () => {
    const commits = PREVIEW_GRAPH_SNAPSHOT.commits;
    expect(filterCommits(commits, "")).toHaveLength(commits.length);
    expect(filterCommits(commits, "a-tanaka").every((c) => c.author_name === "a-tanaka")).toBe(
      true,
    );
    expect(filterCommits(commits, "d4f8a12").map((c) => c.short_oid)).toEqual(["d4f8a12"]);
    expect(filterCommits(commits, "v0.2.0").map((c) => c.short_oid)).toEqual(["9ab56c7"]);
    expect(filterCommits(commits, "MINIMAP").length).toBeGreaterThanOrEqual(2);

    expect(
      parseStashIndex(
        {
          name: "refs/stash@{3}",
          short_name: "stash@{3}",
          kind: "stash",
          target_oid: "abc",
          is_head: false,
          lane_hint: 0,
        },
        0,
      ),
    ).toBe(3);
    expect(
      parseStashIndex(
        {
          name: "refs/stash",
          short_name: "stash@{1}: wip",
          kind: "stash",
          target_oid: "abc",
          is_head: false,
          lane_hint: 0,
        },
        0,
      ),
    ).toBe(1);
  });

  it("derives clone folder names, detects GitHub remotes, and persists recent repos", () => {
    expect(deriveRepoFolderName("https://github.com/kkm-horikawa/gitbrief.git")).toBe("gitbrief");
    expect(deriveRepoFolderName("git@github.com:kkm-horikawa/gitbrief.git/")).toBe("gitbrief");
    expect(hasGithubRemote("https://github.com/kkm-horikawa/gitbrief.git")).toBe(true);
    expect(hasGithubRemote("https://gitlab.com/org/repo.git")).toBe(false);
    expect(hasGithubRemote(null)).toBe(false);

    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };

    try {
      expect(loadRecentRepos()).toEqual([]);
      recordRecentRepo(
        { path: "/repos/a", name: "a", head_branch: "main" },
        "2026-12-01T10:00:00Z",
      );
      recordRecentRepo(
        { path: "/repos/b", name: "b", head_branch: "feat/x" },
        "2026-12-02T10:00:00Z",
      );
      const list = loadRecentRepos();
      expect(list.map((r) => r.path)).toEqual(["/repos/b", "/repos/a"]);

      const afterDelete = removeRecentRepo("/repos/b");
      expect(afterDelete.map((r) => r.path)).toEqual(["/repos/a"]);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
