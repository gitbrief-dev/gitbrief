import type { RefItem, WorktreeStatusEntry } from "../../generated/bindings";

export interface WorktreeStatusBadge {
  key: "main" | "current" | "dirty" | "merged" | "prunable";
  label: string;
  tooltip: string;
}

/**
 * Returns true if the worktree must never be deleted (main or currently open worktree).
 */
export function isWorktreeProtected(entry: WorktreeStatusEntry): boolean {
  return entry.is_main || entry.is_current || !entry.can_delete;
}

/**
 * Returns the localized guard reason for a protected worktree, or null when deletable.
 */
export function getWorktreeDeleteGuardReason(entry: WorktreeStatusEntry): string | null {
  if (entry.is_main && entry.is_current) {
    return "メインかつ現在開いているワークツリーのため削除できません";
  }
  if (entry.is_main) {
    return "メインワークツリーのため削除できません";
  }
  if (entry.is_current) {
    return "現在開いているワークツリーのため削除できません";
  }
  if (!entry.can_delete) {
    return "削除保護対象のワークツリーです";
  }
  return null;
}

/**
 * Returns monochrome status badges for a worktree row.
 */
export function getWorktreeStatusBadges(entry: WorktreeStatusEntry): WorktreeStatusBadge[] {
  const badges: WorktreeStatusBadge[] = [];
  if (entry.is_main) {
    badges.push({
      key: "main",
      label: "Main",
      tooltip: "メインワークツリーのため削除できません",
    });
  }
  if (entry.is_current) {
    badges.push({
      key: "current",
      label: "現在",
      tooltip: "現在開いているワークツリーのため削除できません",
    });
  }
  if (entry.is_dirty) {
    badges.push({
      key: "dirty",
      label: "Dirty",
      tooltip: "未コミット変更が残っています（削除時は強制確認が必要）",
    });
  }
  if (entry.is_merged) {
    badges.push({
      key: "merged",
      label: "Merged",
      tooltip: "HEAD へマージ済みのブランチです",
    });
  }
  if (entry.is_prunable) {
    badges.push({
      key: "prunable",
      label: "Prunable",
      tooltip: "実体ディレクトリが消失しているため Prune 可能です",
    });
  }
  return badges;
}

export function normalizeBranchMatchName(branch: string | null | undefined): string {
  if (!branch) return "";
  return branch.replace(/^refs\/heads\//, "").trim();
}

/**
 * Computes initial selected worktree paths for WorktreeCleanupModal:
 * - Never includes protected (Main / Current) worktrees.
 * - Prefers worktrees matching `preferredHeadRef` (e.g. merged/closed PR head branch).
 * - Otherwise selects clean `Merged` or `Prunable` candidates.
 */
export function getInitialCleanupSelection(
  entries: readonly WorktreeStatusEntry[],
  preferredHeadRef?: string | null,
): string[] {
  const normalizedTarget = normalizeBranchMatchName(preferredHeadRef);
  if (normalizedTarget) {
    const matched = entries
      .filter(
        (entry) =>
          !isWorktreeProtected(entry) &&
          normalizeBranchMatchName(entry.branch) === normalizedTarget,
      )
      .map((entry) => entry.path);
    if (matched.length > 0) {
      return matched;
    }
  }

  return entries
    .filter((entry) => !isWorktreeProtected(entry) && (entry.is_prunable || entry.is_merged))
    .map((entry) => entry.path);
}

/**
 * Converts `worktree` RefItem fallback entries (used by preview/snapshotOverride)
 * into `WorktreeStatusEntry[]` when live `listWorktrees` data is not supplied.
 */
export function fallbackWorktreesFromRefs(refs: readonly RefItem[]): WorktreeStatusEntry[] {
  return refs
    .filter((refItem) => refItem.kind === "worktree")
    .map((refItem) => {
      const isMain = refItem.name === "worktree/main";
      const isCurrent = refItem.is_head;
      return {
        path: refItem.name,
        name: refItem.short_name,
        branch: null,
        head_oid: refItem.target_oid,
        is_main: isMain,
        is_current: isCurrent,
        is_dirty: false,
        is_prunable: false,
        is_merged: false,
        can_delete: !(isMain || isCurrent),
      };
    });
}
