import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CleanupBranchEntry_Serialize,
  type CleanupStashEntry,
  commands,
  type DeleteLocalBranchesResult,
  type DropStashesResult,
  type PruneRemoteRefsResult,
  type RepoCleanupScanResult_Serialize,
  type WorktreeStatusEntry_Serialize,
} from "../../generated/bindings";
import { deleteLocalBranches, dropStashes, pruneRemoteRefs, scanRepoCleanup } from "./cleanupApi";
import {
  buildStashDropTargets,
  countBranchCategories,
  filterCleanupBranches,
  formatProtectionPolicySummary,
  getInitialBranchSelection,
  isBranchProtected,
} from "./cleanupModel";
import { RepoCleanupModal } from "./RepoCleanupModal";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";

function makeSampleBranches(): CleanupBranchEntry_Serialize[] {
  return [
    {
      name: "main",
      target_oid: "1111111111111111111111111111111111111111",
      short_oid: "1111111",
      last_commit_at: "2026-12-01T10:00:00Z",
      last_commit_subject: "chore: release baseline",
      days_since_commit: 2,
      upstream: "origin/main",
      is_head: true,
      is_default: true,
      is_merged: true,
      is_gone: false,
      is_stale: false,
      in_worktree: false,
      worktree_path: null,
      category: "protected",
      protection_reasons: ["current_head", "default_branch", "protected_rule"],
      protection_summary: "現在の HEAD / デフォルトブランチ / 保護ブランチ",
      can_delete: false,
      default_selected: false,
    },
    {
      name: "release/v1.0",
      target_oid: "2222222222222222222222222222222222222222",
      short_oid: "2222222",
      last_commit_at: "2026-10-01T08:00:00Z",
      last_commit_subject: "chore: cut v1.0",
      days_since_commit: 63,
      upstream: "origin/release/v1.0",
      is_head: false,
      is_default: false,
      is_merged: true,
      is_gone: false,
      is_stale: true,
      in_worktree: false,
      worktree_path: null,
      category: "protected",
      protection_reasons: ["protected_rule"],
      protection_summary: "保護ブランチ",
      can_delete: false,
      default_selected: false,
    },
    {
      name: "feat/in-active-wt",
      target_oid: "3333333333333333333333333333333333333333",
      short_oid: "3333333",
      last_commit_at: "2026-11-30T09:00:00Z",
      last_commit_subject: "feat: active worktree branch",
      days_since_commit: 3,
      upstream: null,
      is_head: false,
      is_default: false,
      is_merged: true,
      is_gone: false,
      is_stale: false,
      in_worktree: true,
      worktree_path: "/repo/worktrees/active-wt",
      category: "protected",
      protection_reasons: ["active_worktree"],
      protection_summary: "ワークツリーで使用中",
      can_delete: false,
      default_selected: false,
    },
    {
      name: "feat/merged-ok",
      target_oid: "4444444444444444444444444444444444444444",
      short_oid: "4444444",
      last_commit_at: "2026-11-25T12:00:00Z",
      last_commit_subject: "feat: clean merged feature",
      days_since_commit: 8,
      upstream: "origin/feat/merged-ok",
      is_head: false,
      is_default: false,
      is_merged: true,
      is_gone: false,
      is_stale: false,
      in_worktree: false,
      worktree_path: null,
      category: "merged",
      protection_reasons: [],
      protection_summary: null,
      can_delete: true,
      default_selected: true,
    },
    {
      name: "feat/squashed-gone",
      target_oid: "5555555555555555555555555555555555555555",
      short_oid: "5555555",
      last_commit_at: "2026-11-20T12:00:00Z",
      last_commit_subject: "feat: squash merged on remote",
      days_since_commit: 13,
      upstream: "origin/feat/squashed-gone",
      is_head: false,
      is_default: false,
      is_merged: false,
      is_gone: true,
      is_stale: false,
      in_worktree: false,
      worktree_path: null,
      category: "gone",
      protection_reasons: [],
      protection_summary: null,
      can_delete: true,
      default_selected: true,
    },
    {
      name: "feat/old-stale",
      target_oid: "6666666666666666666666666666666666666666",
      short_oid: "6666666",
      last_commit_at: "2026-09-01T12:00:00Z",
      last_commit_subject: "wip: stale experiment",
      days_since_commit: 93,
      upstream: null,
      is_head: false,
      is_default: false,
      is_merged: false,
      is_gone: false,
      is_stale: true,
      in_worktree: false,
      worktree_path: null,
      category: "stale",
      protection_reasons: [],
      protection_summary: null,
      can_delete: true,
      default_selected: false,
    },
  ];
}

function makeSampleScan(): RepoCleanupScanResult_Serialize {
  const worktrees: WorktreeStatusEntry_Serialize[] = [
    {
      path: "/repo/sample",
      name: "sample",
      branch: "main",
      head_oid: "1111111",
      is_main: true,
      is_current: true,
      is_dirty: false,
      is_prunable: false,
      is_merged: false,
      can_delete: false,
    },
    {
      path: "/repo/worktrees/merged-wt",
      name: "merged-wt",
      branch: "feat/merged-ok",
      head_oid: "4444444",
      is_main: false,
      is_current: false,
      is_dirty: false,
      is_prunable: false,
      is_merged: true,
      can_delete: true,
    },
  ];

  const stashes: CleanupStashEntry[] = [
    {
      index: 0,
      oid: "aaaaaaa111111111111111111111111111111111",
      short_oid: "aaaaaaa",
      created_at: "2026-12-02T14:00:00Z",
      message: "On main: latest wip",
    },
    {
      index: 1,
      oid: "bbbbbbb222222222222222222222222222222222",
      short_oid: "bbbbbbb",
      created_at: "2026-11-28T09:30:00Z",
      message: "On feat: older wip",
    },
  ];

  return {
    repo_path: "/repo/sample",
    stale_days_threshold: 30,
    remote_name: "origin",
    protection: {
      default_branch: "main",
      default_branch_source: "origin_head",
      protection_source: "fallback_defaults",
      protected_patterns: ["main", "master", "develop", "release/*"],
      fallback_notice:
        "GitHub の保護ブランチ設定を取得できなかったため、既定の保護ルール (main / master / develop / release/*) を適用しています",
    },
    branches: makeSampleBranches(),
    stale_remote_refs: [
      {
        remote_name: "origin",
        ref_name: "origin/feat/old-remote",
        short_name: "feat/old-remote",
      },
    ],
    remote_scan_error: null,
    worktrees,
    stashes,
  };
}

describe("cleanupModel", () => {
  it("protects HEAD/default/protected/worktree branches and pre-selects only merged/gone", () => {
    const branches = makeSampleBranches();
    expect(isBranchProtected(branches[0])).toBe(true);
    expect(isBranchProtected(branches[1])).toBe(true);
    expect(isBranchProtected(branches[2])).toBe(true);
    expect(isBranchProtected(branches[3])).toBe(false);

    const initial = getInitialBranchSelection(branches);
    expect(initial).toEqual(["feat/merged-ok", "feat/squashed-gone"]);
    expect(initial).not.toContain("main");
    expect(initial).not.toContain("release/v1.0");
    expect(initial).not.toContain("feat/in-active-wt");
    expect(initial).not.toContain("feat/old-stale");

    const counts = countBranchCategories(branches);
    expect(counts).toEqual({
      all: 6,
      candidates: 2,
      merged: 1,
      gone: 1,
      stale: 1,
      active: 0,
      protected: 3,
    });
  });

  it("filters branches by category and search query", () => {
    const branches = makeSampleBranches();
    expect(filterCleanupBranches(branches, "gone", "").map((b) => b.name)).toEqual([
      "feat/squashed-gone",
    ]);
    expect(filterCleanupBranches(branches, "stale", "").map((b) => b.name)).toEqual([
      "feat/old-stale",
    ]);
    expect(filterCleanupBranches(branches, "protected", "").map((b) => b.name)).toEqual([
      "main",
      "release/v1.0",
      "feat/in-active-wt",
    ]);
    expect(filterCleanupBranches(branches, "all", "squash").map((b) => b.name)).toEqual([
      "feat/squashed-gone",
    ]);
  });

  it("builds stash drop targets strictly in descending index order with OIDs", () => {
    const scan = makeSampleScan();
    const targets = buildStashDropTargets(scan.stashes, new Set([0, 1]));
    expect(targets).toEqual([
      { index: 1, expected_oid: "bbbbbbb222222222222222222222222222222222" },
      { index: 0, expected_oid: "aaaaaaa111111111111111111111111111111111" },
    ]);
  });

  it("formats protection policy summary clearly", () => {
    const scan = makeSampleScan();
    const text = formatProtectionPolicySummary(scan.protection);
    expect(text).toContain("デフォルト: main");
    expect(text).toContain("既定の保護ルール適用中");
    expect(text).toContain("release/*");
  });
});

describe("RepoCleanupModal & WorktreeCleanupModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders branches tab with protection guards, fallback notice, and default selection count", () => {
    const scan = makeSampleScan();
    const html = renderToStaticMarkup(
      <RepoCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/sample"
        initialTab="branches"
        scanOverride={scan}
      />,
    );

    expect(html).toContain('data-testid="repo-cleanup-modal"');
    expect(html).toContain('data-testid="cleanup-protection-banner"');
    expect(html).toContain("既定の保護ルール");
    expect(html).toContain('disabled="" aria-label="ブランチ選択: main"');
    expect(html).toContain('disabled="" aria-label="ブランチ選択: release/v1.0"');
    expect(html).toContain('disabled="" aria-label="ブランチ選択: feat/in-active-wt"');
    expect(html).toContain("選択したブランチを削除 (2)");
    expect(html).toContain("リモート削除済み (Gone) の 1 件を強制削除する");
    expect(html).toContain("保護理由: 現在の HEAD / デフォルトブランチ / 保護ブランチ");
  });

  it("renders remotes, worktrees, and stashes tabs and unmounts cleanly when closed", () => {
    const scan = makeSampleScan();

    const remotesHtml = renderToStaticMarkup(
      <RepoCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/sample"
        initialTab="remotes"
        scanOverride={scan}
      />,
    );
    expect(remotesHtml).toContain("origin/feat/old-remote");
    expect(remotesHtml).toContain("fetch --prune を実行 (1 件)");

    const stashesHtml = renderToStaticMarkup(
      <RepoCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/sample"
        initialTab="stashes"
        scanOverride={scan}
      />,
    );
    expect(stashesHtml).toContain("stash@{0}");
    expect(stashesHtml).toContain("stash@{1}");
    expect(stashesHtml).toContain("On main: latest wip");
    expect(stashesHtml).toContain("大きいインデックスから降順");

    const worktreeWrapperHtml = renderToStaticMarkup(
      <WorktreeCleanupModal
        isOpen={true}
        onClose={vi.fn()}
        repoPath="/repo/sample"
        worktrees={scan.worktrees}
        initialBranchFilter="feat/merged-ok"
      />,
    );
    expect(worktreeWrapperHtml).toContain('data-testid="worktree-cleanup-modal"');
    expect(worktreeWrapperHtml).toContain("Worktree 一括掃除 / Prune");
    expect(worktreeWrapperHtml).toContain("feat/merged-ok");

    const closedHtml = renderToStaticMarkup(
      <RepoCleanupModal
        isOpen={false}
        onClose={vi.fn()}
        repoPath="/repo/sample"
        scanOverride={scan}
      />,
    );
    expect(closedHtml).toBe("");
  });

  it("wraps cleanup IPC commands cleanly", async () => {
    const scan = makeSampleScan();
    const deleteRes: DeleteLocalBranchesResult = {
      deleted: ["feat/merged-ok"],
      skipped: [{ target: "main", reason: "保護対象のため削除拒否" }],
      summary: "ローカルブランチ削除 1 件・スキップ 1 件",
    };
    const pruneRes: PruneRemoteRefsResult = {
      remote_name: "origin",
      pruned_refs: ["origin/feat/old-remote"],
      pruned_count: 1,
      summary: "リモート 'origin' の古い追跡参照を 1 件整理しました",
    };
    const dropRes: DropStashesResult = {
      dropped_indices: [0, 1],
      skipped: [],
      summary: "Stash を 2 件削除しました",
    };

    const scanSpy = vi.spyOn(commands, "scanRepoCleanup").mockResolvedValue(scan);
    const deleteSpy = vi.spyOn(commands, "deleteLocalBranches").mockResolvedValue(deleteRes);
    const pruneSpy = vi.spyOn(commands, "pruneRemoteRefs").mockResolvedValue(pruneRes);
    const dropSpy = vi.spyOn(commands, "dropStashes").mockResolvedValue(dropRes);

    await expect(scanRepoCleanup("/repo/sample", 30)).resolves.toEqual(scan);
    await expect(
      deleteLocalBranches({
        repo_path: "/repo/sample",
        branch_names: ["feat/merged-ok", "main"],
        force_gone: true,
        force_unmerged: false,
      }),
    ).resolves.toEqual(deleteRes);
    await expect(pruneRemoteRefs("/repo/sample", "origin")).resolves.toEqual(pruneRes);
    await expect(
      dropStashes({
        repo_path: "/repo/sample",
        targets: [
          { index: 1, expected_oid: "bbbbbbb" },
          { index: 0, expected_oid: "aaaaaaa" },
        ],
      }),
    ).resolves.toEqual(dropRes);

    expect(scanSpy).toHaveBeenCalledWith("/repo/sample", 30);
    expect(deleteSpy).toHaveBeenCalledOnce();
    expect(pruneSpy).toHaveBeenCalledWith("/repo/sample", "origin");
    expect(dropSpy).toHaveBeenCalledOnce();
  });
});
