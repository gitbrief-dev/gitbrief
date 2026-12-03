import { describe, expect, it } from "vitest";
import type { CommitNode, GhContextItem, RefItem } from "../../generated/bindings";
import {
  buildGraphRangeBriefingContext,
  buildHorizontalBezierPath,
  buildHorizontalGraphLayout,
  buildVerticalBezierPath,
  buildVerticalGraphLayout,
  computeHorizontalVisibleRange,
  countPrHintsInRange,
  extractIssueNumbersFromText,
  extractPrNumberFromCommitText,
  filterCommits,
  formatRelativeTime,
  getCommitDisplayRefs,
  getLaneColor,
  groupRefsByKind,
  HORIZONTAL_INLINE_BADGE_MIN_GAP_X,
  HORIZONTAL_MIN_DATE_TICK_GAP_X,
  HORIZONTAL_REF_BADGE_MIN_GAP_X,
  hasStackedRefPills,
  LANE_COLORS,
  matchesPrIssueFilter,
  matchesRefFilter,
  matchesWorktreeFilter,
  normalizeCommitRange,
  orderCommitsChronologically,
  parseStashIndex,
  resolveCompareBaseTarget,
  resolveLinkedPrForCommit,
  resolvePreviousTagRange,
  selectVisibleHorizontalInlineBadgeOids,
  selectVisibleHorizontalTopRefBadgeOids,
  sliceVerticalRowRefs,
  sortIssues,
  sortLocalBranches,
  sortPullRequests,
  sortRemoteBranches,
  sortStashes,
  sortTags,
  sortWorktrees,
} from "./graphLayout";
import { PREVIEW_GRAPH_SNAPSHOT } from "./mockData";
import {
  deriveRepoFolderName,
  hasGithubRemote,
  loadRecentRepos,
  recordRecentRepo,
  removeRecentRepo,
} from "./recentRepos";
import {
  fallbackWorktreesFromRefs,
  getInitialCleanupSelection,
  getWorktreeDeleteGuardReason,
  getWorktreeStatusBadges,
  isWorktreeProtected,
} from "./worktreeModel";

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

describe("dense repo overlap guards & worktreeModel", () => {
  it("slices vertical ref pills to row budget with overflow refs and preserves remote-only refs", () => {
    const makeRef = (name: string, kind: RefItem["kind"] = "local_branch"): RefItem => ({
      name: `refs/heads/${name}`,
      short_name: name,
      kind,
      target_oid: "aaa1111",
      is_head: false,
      lane_hint: 0,
    });

    const fiveLocal = [
      makeRef("main"),
      makeRef("feat/one"),
      makeRef("feat/two"),
      makeRef("feat/three"),
      makeRef("feat/four"),
    ];
    const stackedNonHead = sliceVerticalRowRefs(fiveLocal, false, true);
    expect(stackedNonHead.visibleRefs.map((r) => r.short_name)).toEqual([
      "main",
      "feat/one",
      "feat/two",
    ]);
    expect(stackedNonHead.overflowRefs.map((r) => r.short_name)).toEqual([
      "feat/three",
      "feat/four",
    ]);

    const stackedHead = sliceVerticalRowRefs(fiveLocal, true, true);
    expect(stackedHead.visibleRefs).toHaveLength(2);
    expect(stackedHead.overflowRefs).toHaveLength(3);

    const remoteOnly = [
      makeRef("origin/a", "remote_branch"),
      makeRef("origin/b", "remote_branch"),
      makeRef("origin/c", "remote_branch"),
      makeRef("origin/d", "remote_branch"),
    ];
    const remoteSlice = sliceVerticalRowRefs(remoteOnly, false, true);
    expect(remoteSlice.visibleRefs).toHaveLength(3);
    expect(remoteSlice.overflowRefs).toHaveLength(1);
  });

  it("enforces horizontal dateTick minimum spacing and culls overlapping inline/top badges while keeping priority nodes", () => {
    const commits: CommitNode[] = Array.from({ length: 8 }, (_, idx) => {
      const rev = 7 - idx;
      const oid = `dense_${String(rev).padStart(4, "0")}`;
      const parentOid = rev > 0 ? `dense_${String(rev - 1).padStart(4, "0")}` : null;
      const day = 10 + rev;
      return makeCommit({
        oid,
        short_oid: oid.slice(0, 7),
        committed_at: `2026-11-${String(day).padStart(2, "0")}T12:00:00Z`,
        parent_oids: parentOid ? [parentOid] : [],
        lane: 1,
        refs: [
          {
            name: `refs/heads/branch-${rev}`,
            short_name: `branch-${rev}-${"x".repeat(40)}`,
            kind: "local_branch",
            target_oid: oid,
            is_head: rev === 7,
            lane_hint: 1,
          },
          ...(rev % 2 === 0
            ? [
                {
                  name: `refs/tags/v0.${rev}.0`,
                  short_name: `v0.${rev}.0`,
                  kind: "tag" as const,
                  target_oid: oid,
                  is_head: false,
                  lane_hint: 1,
                },
              ]
            : []),
        ],
      });
    });

    const layout = buildHorizontalGraphLayout(commits, []);
    for (let i = 1; i < layout.dateTicks.length; i += 1) {
      expect(layout.dateTicks[i].x - layout.dateTicks[i - 1].x).toBeGreaterThanOrEqual(
        HORIZONTAL_MIN_DATE_TICK_GAP_X,
      );
    }

    const selectedOid = "dense_0005"; // adjacent to HEAD (dense_0007) and dense_0006
    const hoveredOid = "dense_0004";
    const visibleInline = selectVisibleHorizontalInlineBadgeOids(
      layout.nodes,
      selectedOid,
      hoveredOid,
    );
    expect(visibleInline.has(selectedOid)).toBe(true);
    expect(visibleInline.has(hoveredOid)).toBe(true);

    // Secondary (non-selected, non-hovered) badges on the same lane maintain >= 165px spacing
    const secondaryNodes = layout.nodes.filter(
      (n) =>
        visibleInline.has(n.commit.oid) &&
        n.commit.oid !== selectedOid &&
        n.commit.oid !== hoveredOid,
    );
    for (let i = 1; i < secondaryNodes.length; i += 1) {
      expect(Math.abs(secondaryNodes[i].x - secondaryNodes[i - 1].x)).toBeGreaterThanOrEqual(
        HORIZONTAL_INLINE_BADGE_MIN_GAP_X,
      );
    }

    const visibleTopRefs = selectVisibleHorizontalTopRefBadgeOids(
      layout.nodes,
      selectedOid,
      hoveredOid,
    );
    expect(visibleTopRefs.has("dense_0007")).toBe(true); // HEAD always preserved
    expect(visibleTopRefs.has(hoveredOid)).toBe(true);
    const secondaryTopNodes = layout.nodes.filter(
      (n) =>
        visibleTopRefs.has(n.commit.oid) &&
        !n.isHead &&
        n.commit.oid !== selectedOid &&
        n.commit.oid !== hoveredOid,
    );
    for (let i = 1; i < secondaryTopNodes.length; i += 1) {
      expect(Math.abs(secondaryTopNodes[i].x - secondaryTopNodes[i - 1].x)).toBeGreaterThanOrEqual(
        HORIZONTAL_REF_BADGE_MIN_GAP_X,
      );
    }
  });

  it("enforces Main/Current worktree guards, monochrome status badges, and initial cleanup selection", () => {
    const entries = [
      {
        path: "/repos/gitbrief",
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
        path: "/repos/worktrees/feat-merged",
        name: "feat-merged",
        branch: "feat/merged",
        head_oid: "bbb2222",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: false,
        is_merged: true,
        can_delete: true,
      },
      {
        path: "/repos/worktrees/feat-dirty",
        name: "feat-dirty",
        branch: "feat/dirty",
        head_oid: "ccc3333",
        is_main: false,
        is_current: false,
        is_dirty: true,
        is_prunable: false,
        is_merged: false,
        can_delete: true,
      },
      {
        path: "/repos/worktrees/stale-wt",
        name: "stale-wt",
        branch: "feat/stale",
        head_oid: "ddd4444",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: true,
        is_merged: false,
        can_delete: true,
      },
    ];

    expect(isWorktreeProtected(entries[0])).toBe(true);
    expect(getWorktreeDeleteGuardReason(entries[0])).toContain("削除できません");
    expect(isWorktreeProtected(entries[1])).toBe(false);
    expect(getWorktreeDeleteGuardReason(entries[1])).toBeNull();

    expect(getWorktreeStatusBadges(entries[0]).map((b) => b.label)).toEqual(["Main", "現在"]);
    expect(getWorktreeStatusBadges(entries[1]).map((b) => b.label)).toEqual(["Merged"]);
    expect(getWorktreeStatusBadges(entries[2]).map((b) => b.label)).toEqual(["Dirty"]);
    expect(getWorktreeStatusBadges(entries[3]).map((b) => b.label)).toEqual(["Prunable"]);

    // Default initial cleanup selection chooses merged/prunable, never protected or dirty
    expect(getInitialCleanupSelection(entries)).toEqual([
      "/repos/worktrees/feat-merged",
      "/repos/worktrees/stale-wt",
    ]);

    // When invoked from PR completion prompt with headRef, prefers matching branch
    expect(getInitialCleanupSelection(entries, "refs/heads/feat/dirty")).toEqual([
      "/repos/worktrees/feat-dirty",
    ]);
    // Never selects protected main branch even if passed as headRef
    expect(getInitialCleanupSelection(entries, "main")).toEqual([
      "/repos/worktrees/feat-merged",
      "/repos/worktrees/stale-wt",
    ]);

    const fallback = fallbackWorktreesFromRefs(PREVIEW_GRAPH_SNAPSHOT.refs);
    expect(fallback).toHaveLength(2);
    expect(fallback[0].is_main).toBe(true);
    expect(fallback[0].can_delete).toBe(false);
    expect(fallback[1].can_delete).toBe(true);
  });
});

describe("range selection, previous-tag release notes, and PR hint counting", () => {
  it("normalizes forward and reverse commit click orders identically and collects commits in range", () => {
    const { commits, refs } = PREVIEW_GRAPH_SNAPSHOT;
    const headOid = commits[0].oid; // d4f8a12 (feat/full-module-diff)
    const olderAncestorOid = commits[5].oid; // e5c78a9

    const forward = normalizeCommitRange(commits, refs, olderAncestorOid, headOid);
    const reverse = normalizeCommitRange(commits, refs, headOid, olderAncestorOid);

    expect(forward).not.toBeNull();
    expect(reverse).toEqual(forward);
    expect(forward).toMatchObject({
      baseOid: olderAncestorOid,
      headOid,
      baseLabel: "e5c78a9",
      headLabel: "feat/full-module-diff",
      scenario: "catch_up_range",
      commitCount: 2,
    });
    expect(forward?.commitOidsInRange).toEqual([commits[0].oid, commits[3].oid]);

    // Same OID or unknown OID returns null
    expect(normalizeCommitRange(commits, refs, headOid, headOid)).toBeNull();
    expect(normalizeCommitRange(commits, refs, headOid, "missing_oid")).toBeNull();

    // Cross-merge range v0.1.0 .. v0.2.0 stops cleanly at v0.1.0's ancestors without leaking 92e7b11
    const v010Oid = commits[4].oid; // f6b90d2
    const v020Oid = commits[1].oid; // 9ab56c7
    const releaseLike = normalizeCommitRange(commits, refs, v020Oid, v010Oid);
    expect(releaseLike?.baseOid).toBe(v010Oid);
    expect(releaseLike?.headOid).toBe(v020Oid);
    expect(releaseLike?.baseLabel).toBe("v0.1.0");
    expect(releaseLike?.headLabel).toBe("v0.2.0");
    expect(releaseLike?.commitOidsInRange).toEqual([commits[1].oid, commits[6].oid]);
  });

  it("resolves previous tag range across multiple tags, parallel branches, and initial tags", () => {
    const { commits, refs } = PREVIEW_GRAPH_SNAPSHOT;

    // Preview snapshot: v0.2.0 -> v0.1.0 (by short name, full name, and commit OID)
    const v020Range = resolvePreviousTagRange(commits, refs, "v0.2.0");
    expect(v020Range).toMatchObject({
      baseOid: commits[4].oid,
      headOid: commits[1].oid,
      baseLabel: "v0.1.0",
      headLabel: "v0.2.0",
      scenario: "release_notes",
      previousTagName: "v0.1.0",
      targetTagName: "v0.2.0",
      commitCount: 2,
    });
    expect(resolvePreviousTagRange(commits, refs, "refs/tags/v0.2.0")).toEqual(v020Range);
    expect(resolvePreviousTagRange(commits, refs, commits[1].oid)).toEqual(v020Range);

    // First release tag (v0.1.0) compares from oldest ancestor commit
    const firstTagRange = resolvePreviousTagRange(commits, refs, "v0.1.0");
    expect(firstTagRange).toMatchObject({
      baseOid: commits[10].oid,
      headOid: commits[4].oid,
      baseLabel: "71a04c8",
      headLabel: "v0.1.0",
      scenario: "release_notes",
      previousTagName: null,
      targetTagName: "v0.1.0",
      commitCount: 3,
    });

    // Multi-tag chain picks the newest reachable ancestor tag (v0.1.5 over v0.1.0)
    const linearCommits: CommitNode[] = [
      makeCommit({
        oid: "c4",
        committed_at: "2026-12-04T10:00:00Z",
        parent_oids: ["c3"],
        refs: [
          {
            name: "refs/tags/v0.3.0",
            short_name: "v0.3.0",
            kind: "tag",
            target_oid: "c4",
            is_head: false,
            lane_hint: 0,
          },
        ],
      }),
      makeCommit({ oid: "c3", committed_at: "2026-12-03T10:00:00Z", parent_oids: ["c2"] }),
      makeCommit({
        oid: "c2",
        committed_at: "2026-12-02T10:00:00Z",
        parent_oids: ["c1"],
        refs: [
          {
            name: "refs/tags/v0.1.5",
            short_name: "v0.1.5",
            kind: "tag",
            target_oid: "c2",
            is_head: false,
            lane_hint: 0,
          },
        ],
      }),
      makeCommit({
        oid: "c1",
        committed_at: "2026-12-01T10:00:00Z",
        parent_oids: [],
        refs: [
          {
            name: "refs/tags/v0.1.0",
            short_name: "v0.1.0",
            kind: "tag",
            target_oid: "c1",
            is_head: false,
            lane_hint: 0,
          },
        ],
      }),
    ];
    const linearRefs = linearCommits.flatMap((c) => c.refs);
    const v030Range = resolvePreviousTagRange(linearCommits, linearRefs, "v0.3.0");
    expect(v030Range).toMatchObject({
      baseOid: "c2",
      headOid: "c4",
      baseLabel: "v0.1.5",
      headLabel: "v0.3.0",
      previousTagName: "v0.1.5",
      targetTagName: "v0.3.0",
      commitOidsInRange: ["c4", "c3"],
      commitCount: 2,
    });

    // Non-ancestor parallel tag fallback chooses closest older tag later in array
    const parallelCommits: CommitNode[] = [
      makeCommit({
        oid: "rel2",
        committed_at: "2026-12-05T10:00:00Z",
        parent_oids: [],
        refs: [
          {
            name: "refs/tags/v2.0.0",
            short_name: "v2.0.0",
            kind: "tag",
            target_oid: "rel2",
            is_head: false,
            lane_hint: 0,
          },
        ],
      }),
      makeCommit({
        oid: "rel1_5",
        committed_at: "2026-12-03T10:00:00Z",
        parent_oids: [],
        refs: [
          {
            name: "refs/tags/v1.5.0",
            short_name: "v1.5.0",
            kind: "tag",
            target_oid: "rel1_5",
            is_head: false,
            lane_hint: 1,
          },
        ],
      }),
      makeCommit({
        oid: "rel1_0",
        committed_at: "2026-12-01T10:00:00Z",
        parent_oids: [],
        refs: [
          {
            name: "refs/tags/v1.0.0",
            short_name: "v1.0.0",
            kind: "tag",
            target_oid: "rel1_0",
            is_head: false,
            lane_hint: 0,
          },
        ],
      }),
    ];
    const parallelRange = resolvePreviousTagRange(
      parallelCommits,
      parallelCommits.flatMap((c) => c.refs),
      "v2.0.0",
    );
    expect(parallelRange?.baseLabel).toBe("v1.5.0");
    expect(parallelRange?.headLabel).toBe("v2.0.0");

    // Non-tag OID returns null
    expect(resolvePreviousTagRange(commits, refs, commits[0].oid)).toBeNull();
  });

  it("counts PR hints from merge commits and (#num) subjects and derives briefing context", () => {
    const sampleCommits: CommitNode[] = [
      makeCommit({
        oid: "m1",
        message_subject: "Merge pull request #41 from kkm-horikawa/core",
        parent_oids: ["p1", "p2"],
      }),
      makeCommit({
        oid: "s1",
        message_subject: "feat(graph): range selector (#52)",
        parent_oids: ["m1"],
      }),
      makeCommit({
        oid: "d1",
        message_subject: "chore: tidy comments",
        parent_oids: ["s1"],
      }),
      makeCommit({
        oid: "outside",
        message_subject: "feat: other PR (#99)",
        parent_oids: ["x1", "x2"],
      }),
    ];

    expect(countPrHintsInRange(sampleCommits, ["m1", "s1", "d1"])).toBe(2);
    expect(countPrHintsInRange(sampleCommits, ["d1"])).toBe(0);

    const v020Range = resolvePreviousTagRange(
      PREVIEW_GRAPH_SNAPSHOT.commits,
      PREVIEW_GRAPH_SNAPSHOT.refs,
      "v0.2.0",
    );
    expect(v020Range).not.toBeNull();
    if (v020Range) {
      expect(buildGraphRangeBriefingContext(PREVIEW_GRAPH_SNAPSHOT.commits, v020Range)).toEqual({
        scenario: "release_notes",
        rangeLabel: "v0.1.0 .. v0.2.0",
        detectedPrCount: 1,
        preferGranularity: "by_pull_request",
      });
    }

    const directRange = normalizeCommitRange(
      PREVIEW_GRAPH_SNAPSHOT.commits,
      PREVIEW_GRAPH_SNAPSHOT.refs,
      PREVIEW_GRAPH_SNAPSHOT.commits[5].oid,
      PREVIEW_GRAPH_SNAPSHOT.commits[0].oid,
    );
    expect(directRange).not.toBeNull();
    if (directRange) {
      expect(buildGraphRangeBriefingContext(PREVIEW_GRAPH_SNAPSHOT.commits, directRange)).toEqual({
        scenario: "catch_up_range",
        rangeLabel: "e5c78a9 .. feat/full-module-diff",
        detectedPrCount: 0,
        preferGranularity: "by_commit",
      });
    }
  });
});

describe("sidebar smart sorting & quick filtering", () => {
  it("sorts local branches by HEAD -> default/primary -> committed_at desc", () => {
    const refs: RefItem[] = [
      {
        name: "refs/heads/aaa-old",
        short_name: "aaa-old",
        kind: "local_branch",
        target_oid: "o1",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-01T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/heads/develop",
        short_name: "develop",
        kind: "local_branch",
        target_oid: "o2",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-02T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/heads/main",
        short_name: "main",
        kind: "local_branch",
        target_oid: "o3",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-03T00:00:00Z",
        is_default_branch: true,
        upstream_gone: false,
      },
      {
        name: "refs/heads/zzz-newest",
        short_name: "zzz-newest",
        kind: "local_branch",
        target_oid: "o4",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-03T10:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/heads/feat/current",
        short_name: "feat/current",
        kind: "local_branch",
        target_oid: "o5",
        is_head: true,
        lane_hint: 1,
        committed_at: "2026-11-10T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
    ];

    expect(sortLocalBranches(refs).map((r) => r.short_name)).toEqual([
      "feat/current",
      "main",
      "develop",
      "zzz-newest",
      "aaa-old",
    ]);
  });

  it("sorts worktrees by current -> dirty -> latest commit timestamp desc", () => {
    const refs: RefItem[] = [
      {
        name: "/repo/wt-recent",
        short_name: "wt-recent",
        kind: "worktree",
        target_oid: "oid-recent",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-03T09:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "/repo/wt-old",
        short_name: "wt-old",
        kind: "worktree",
        target_oid: "oid-old",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-01T09:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
    ];
    const entries = [
      {
        path: "/repo/wt-old",
        name: "wt-old",
        branch: "feat/old",
        head_oid: "oid-old",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: false,
        is_merged: false,
        can_delete: true,
      },
      {
        path: "/repo/wt-dirty",
        name: "wt-dirty",
        branch: "feat/dirty",
        head_oid: "oid-old",
        is_main: false,
        is_current: false,
        is_dirty: true,
        is_prunable: false,
        is_merged: false,
        can_delete: true,
      },
      {
        path: "/repo/wt-recent",
        name: "wt-recent",
        branch: "feat/recent",
        head_oid: "oid-recent",
        is_main: false,
        is_current: false,
        is_dirty: false,
        is_prunable: false,
        is_merged: false,
        can_delete: true,
      },
      {
        path: "/repo/main",
        name: "main",
        branch: "main",
        head_oid: "oid-old",
        is_main: true,
        is_current: true,
        is_dirty: false,
        is_prunable: false,
        is_merged: false,
        can_delete: false,
      },
    ];

    expect(sortWorktrees(entries, refs).map((w) => w.name)).toEqual([
      "main",
      "wt-dirty",
      "wt-recent",
      "wt-old",
    ]);
  });

  it("sorts PRs, Issues, Remotes, Tags, Stashes and filters across all item kinds", () => {
    const prs = [
      {
        number: 10,
        title: "Remote only newer",
        branch: "feat/remote-new",
        kind: "pull_request" as const,
        updatedAt: "2026-12-03T12:00:00Z",
      },
      {
        number: 11,
        title: "Local worktree PR",
        branch: "feat/wt-branch",
        kind: "pull_request" as const,
        updatedAt: "2026-12-01T12:00:00Z",
      },
      {
        number: 12,
        title: "Current HEAD PR (#31)",
        branch: "issue-31-20261203-nav",
        kind: "pull_request" as const,
        updatedAt: "2026-12-02T12:00:00Z",
      },
    ];

    const sortedPrs = sortPullRequests(prs, {
      headBranch: "issue-31-20261203-nav",
      localBranchNames: new Set(["main", "issue-31-20261203-nav"]),
      worktreeBranchNames: new Set(["feat/wt-branch"]),
    });
    expect(sortedPrs.map((p) => p.number)).toEqual([12, 11, 10]);

    const issues = [
      {
        number: 50,
        title: "Unlinked newest issue",
        kind: "issue" as const,
        updatedAt: "2026-12-03T15:00:00Z",
      },
      {
        number: 32,
        title: "Linked via local branch",
        kind: "issue" as const,
        updatedAt: "2026-12-01T00:00:00Z",
      },
      {
        number: 31,
        title: "Linked via current HEAD",
        kind: "issue" as const,
        updatedAt: "2026-11-30T00:00:00Z",
      },
    ];
    const sortedIssues = sortIssues(issues, {
      headBranch: "issue-31-20261203-nav",
      localBranchNames: new Set(["main", "issue-31-20261203-nav", "issue-32-cleanup"]),
      worktreeBranchNames: new Set(),
      openPrs: sortedPrs,
    });
    expect(sortedIssues.items.map((i) => i.number)).toEqual([31, 32, 50]);
    expect(sortedIssues.linkLabelByNumber.get(31)).toBe("HEAD: issue-31-20261203-nav");
    expect(sortedIssues.linkLabelByNumber.get(32)).toBe("issue-32-cleanup");

    expect(extractIssueNumbersFromText("issue-31-20261203-sidebar")).toEqual([31]);
    expect(extractIssueNumbersFromText("Fix layout (#42)")).toEqual([42]);

    const remotes: RefItem[] = [
      {
        name: "refs/remotes/origin/old",
        short_name: "origin/old",
        kind: "remote_branch",
        target_oid: "r1",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-01T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/remotes/origin/new",
        short_name: "origin/new",
        kind: "remote_branch",
        target_oid: "r2",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-03T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
    ];
    expect(sortRemoteBranches(remotes).map((r) => r.short_name)).toEqual([
      "origin/new",
      "origin/old",
    ]);

    const tags: RefItem[] = [
      {
        name: "refs/tags/v0.1.0",
        short_name: "v0.1.0",
        kind: "tag",
        target_oid: "t1",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-11-01T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/tags/v0.5.0",
        short_name: "v0.5.0",
        kind: "tag",
        target_oid: "t2",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-03T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
    ];
    expect(sortTags(tags).map((t) => t.short_name)).toEqual(["v0.5.0", "v0.1.0"]);

    const stashes: RefItem[] = [
      {
        name: "refs/stash@{2}",
        short_name: "stash@{2}",
        kind: "stash",
        target_oid: "s2",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-01T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
      {
        name: "refs/stash@{0}",
        short_name: "stash@{0}",
        kind: "stash",
        target_oid: "s0",
        is_head: false,
        lane_hint: 0,
        committed_at: "2026-12-03T00:00:00Z",
        is_default_branch: false,
        upstream_gone: false,
      },
    ];
    expect(sortStashes(stashes).map((s) => s.short_name)).toEqual(["stash@{0}", "stash@{2}"]);

    expect(matchesRefFilter(remotes[1], "origin/new")).toBe(true);
    expect(matchesRefFilter(remotes[1], "missing")).toBe(false);
    expect(
      matchesWorktreeFilter(
        {
          path: "/repo/wt-nav",
          name: "wt-nav",
          branch: "issue-31-nav",
          head_oid: "abc1234",
          is_main: false,
          is_current: false,
          is_dirty: false,
          is_prunable: false,
          is_merged: false,
          can_delete: true,
        },
        "issue-31",
      ),
    ).toBe(true);
    expect(matchesPrIssueFilter(prs[2], "#12")).toBe(true);
    expect(matchesPrIssueFilter(prs[2], "issue-31")).toBe(true);
    expect(matchesPrIssueFilter(prs[2], "unrelated")).toBe(false);
  });

  it("resolves linked PR for a commit by branch ref, merge/squash subject, and returns null for non-PR commits", () => {
    expect(extractPrNumberFromCommitText("Merge pull request #123 from team/feat-a")).toBe(123);
    expect(extractPrNumberFromCommitText("feat(graph): polish sidebar (#456)")).toBe(456);
    expect(extractPrNumberFromCommitText("chore: wip local cleanup")).toBeNull();

    const ghItems: GhContextItem[] = [
      {
        number: 101,
        kind: "pull_request",
        title: "Open PR A",
        head_ref: "feat/branch-a",
        base_ref: "main",
        url: "https://github.com/example/repo/pull/101",
        state: "OPEN",
        author_login: "dev-a",
        is_bot_author: false,
      },
      {
        number: 202,
        kind: "pull_request",
        title: "Open PR B",
        head_ref: "feat/branch-b",
        base_ref: "main",
        url: "https://github.com/example/repo/pull/202",
        state: "OPEN",
        author_login: "dev-b",
        is_bot_author: false,
      },
    ];

    // 1. Local HEAD branch ref matches PR #202 (never sticks to ghItems[0])
    const commitOnBranchB = makeCommit({
      oid: "bbb2222",
      message_subject: "wip commit on branch b",
      refs: [
        {
          name: "refs/heads/feat/branch-b",
          short_name: "feat/branch-b",
          kind: "local_branch",
          target_oid: "bbb2222",
          is_head: true,
          lane_hint: 1,
          committed_at: "2026-12-03T00:00:00Z",
          is_default_branch: false,
          upstream_gone: false,
        },
      ],
    });
    const resolvedB = resolveLinkedPrForCommit({
      commit: commitOnBranchB,
      refs: commitOnBranchB.refs,
      ghItems,
    });
    expect(resolvedB?.number).toBe(202);
    expect(resolvedB?.isOpenPr).toBe(true);
    expect(resolvedB?.matchSource).toBe("branch_ref");

    // 2. Remote branch ref strips `origin/` prefix to match PR #101
    const commitOnRemoteA = makeCommit({
      oid: "aaa1111",
      message_subject: "commit on remote branch a",
    });
    const remoteRefA: RefItem = {
      name: "refs/remotes/origin/feat/branch-a",
      short_name: "origin/feat/branch-a",
      kind: "remote_branch",
      target_oid: "aaa1111",
      is_head: false,
      lane_hint: 2,
      committed_at: "2026-12-02T00:00:00Z",
      is_default_branch: false,
      upstream_gone: false,
    };
    const resolvedRemoteA = resolveLinkedPrForCommit({
      commit: commitOnRemoteA,
      refs: [remoteRefA],
      ghItems,
    });
    expect(resolvedRemoteA?.number).toBe(101);
    expect(resolvedRemoteA?.isOpenPr).toBe(true);

    // 3. Merged squash commit synthesizes a MERGED GhContextItem for PR #889
    const mergedSquashCommit = makeCommit({
      oid: "ccc3333",
      message_subject: "feat(diff): streamline renderer (#889)",
    });
    const resolvedMerged = resolveLinkedPrForCommit({
      commit: mergedSquashCommit,
      refs: [],
      ghItems,
    });
    expect(resolvedMerged?.number).toBe(889);
    expect(resolvedMerged?.isOpenPr).toBe(false);
    expect(resolvedMerged?.state).toBe("MERGED");
    expect(resolvedMerged?.title).toBe("feat(diff): streamline renderer");
    expect(resolvedMerged?.matchSource).toBe("commit_message");

    // 4. Plain commit without PR branch or PR number returns null (never sticks to PR #101)
    const plainCommit = makeCommit({
      oid: "ddd4444",
      message_subject: "docs: update readme wording",
    });
    expect(
      resolveLinkedPrForCommit({
        commit: plainCommit,
        refs: [],
        ghItems,
      }),
    ).toBeNull();
  });
});
