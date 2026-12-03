import type {
  BranchCleanupCategory,
  BranchProtectionReason,
  CleanupBranchEntry,
  CleanupProtectionPolicy,
  CleanupStashEntry,
  DefaultBranchSource,
  ProtectionRuleSource,
  RepoCleanupScanResult,
  StashDropTarget_Deserialize,
} from "../../generated/bindings";

export type RepoCleanupTab = "branches" | "remotes" | "worktrees" | "stashes";

export type BranchFilterKind = "all" | "candidates" | "merged" | "gone" | "stale" | "protected";

export interface BranchCategoryCounts {
  all: number;
  candidates: number;
  merged: number;
  gone: number;
  stale: number;
  active: number;
  protected: number;
}

export interface BranchBadge {
  key: string;
  label: string;
  tooltip: string;
  tone: "protected" | "candidate" | "warn" | "neutral";
}

export function isBranchProtected(entry: CleanupBranchEntry): boolean {
  return !entry.can_delete || entry.protection_reasons.length > 0;
}

export function getInitialBranchSelection(branches: readonly CleanupBranchEntry[]): string[] {
  return branches
    .filter((entry) => !isBranchProtected(entry) && entry.default_selected)
    .map((entry) => entry.name);
}

export function countBranchCategories(
  branches: readonly CleanupBranchEntry[],
): BranchCategoryCounts {
  let merged = 0;
  let gone = 0;
  let stale = 0;
  let active = 0;
  let protectedCount = 0;
  let candidates = 0;

  for (const entry of branches) {
    if (isBranchProtected(entry)) {
      protectedCount += 1;
      continue;
    }
    if (entry.is_merged) merged += 1;
    if (entry.is_gone) gone += 1;
    if (entry.is_stale) stale += 1;
    if (entry.is_merged || entry.is_gone) candidates += 1;
    if (entry.category === "active") active += 1;
  }

  return {
    all: branches.length,
    candidates,
    merged,
    gone,
    stale,
    active,
    protected: protectedCount,
  };
}

export function filterCleanupBranches(
  branches: readonly CleanupBranchEntry[],
  filter: BranchFilterKind,
  query: string,
): CleanupBranchEntry[] {
  const normalizedQuery = query.trim().toLowerCase();

  return branches.filter((entry) => {
    const matchesCategory = matchBranchFilter(entry, filter);
    if (!matchesCategory) return false;
    if (!normalizedQuery) return true;
    return (
      entry.name.toLowerCase().includes(normalizedQuery) ||
      entry.last_commit_subject.toLowerCase().includes(normalizedQuery) ||
      (entry.upstream?.toLowerCase().includes(normalizedQuery) ?? false)
    );
  });
}

function matchBranchFilter(entry: CleanupBranchEntry, filter: BranchFilterKind): boolean {
  switch (filter) {
    case "all":
      return true;
    case "candidates":
      return !isBranchProtected(entry) && (entry.is_merged || entry.is_gone);
    case "merged":
      return !isBranchProtected(entry) && entry.is_merged;
    case "gone":
      return !isBranchProtected(entry) && entry.is_gone;
    case "stale":
      return !isBranchProtected(entry) && entry.is_stale;
    case "protected":
      return isBranchProtected(entry);
  }
}

export function getBranchStatusBadges(entry: CleanupBranchEntry): BranchBadge[] {
  const badges: BranchBadge[] = [];

  if (entry.is_head) {
    badges.push({
      key: "head",
      label: "HEAD",
      tooltip: "現在チェックアウト中のブランチのため削除できません",
      tone: "protected",
    });
  }
  if (entry.is_default) {
    badges.push({
      key: "default",
      label: "Default",
      tooltip: "リポジトリのデフォルトブランチのため削除できません",
      tone: "protected",
    });
  }
  if (entry.protection_reasons.includes("protected_rule")) {
    badges.push({
      key: "protected_rule",
      label: "保護",
      tooltip: entry.protection_summary ?? "保護ブランチ設定により削除できません",
      tone: "protected",
    });
  }
  if (entry.in_worktree) {
    badges.push({
      key: "worktree",
      label: "Worktree",
      tooltip: entry.worktree_path
        ? `ワークツリー (${entry.worktree_path}) で使用中のため削除できません`
        : "ワークツリーで使用中のため削除できません",
      tone: "protected",
    });
  }
  if (entry.is_merged && !isBranchProtected(entry)) {
    badges.push({
      key: "merged",
      label: "Merged",
      tooltip: "デフォルトブランチへマージ済みです",
      tone: "candidate",
    });
  }
  if (entry.is_gone && !isBranchProtected(entry)) {
    badges.push({
      key: "gone",
      label: "Gone",
      tooltip: "リモート追跡先が削除済みです（Squash マージ後の残骸など）",
      tone: "candidate",
    });
  }
  if (entry.is_stale && !isBranchProtected(entry)) {
    badges.push({
      key: "stale",
      label: `${entry.days_since_commit}日未更新`,
      tooltip: `最終コミットから ${entry.days_since_commit} 日経過しています`,
      tone: "warn",
    });
  }

  return badges;
}

export function getProtectionReasonLabel(reason: BranchProtectionReason): string {
  switch (reason) {
    case "current_head":
      return "現在の HEAD";
    case "default_branch":
      return "デフォルトブランチ";
    case "protected_rule":
      return "保護ブランチ";
    case "active_worktree":
      return "ワークツリーで使用中";
  }
}

export function getDefaultBranchSourceLabel(source: DefaultBranchSource): string {
  switch (source) {
    case "origin_head":
      return "origin/HEAD から解決";
    case "git_hub_api":
      return "GitHub API から解決";
    case "fallback_name":
      return "ローカル既定名から解決";
    case "current_head":
      return "現在の HEAD から補完";
  }
}

export function getProtectionSourceLabel(source: ProtectionRuleSource): string {
  switch (source) {
    case "git_hub_api":
      return "GitHub 保護ルール適用中";
    case "fallback_defaults":
      return "既定の保護ルール適用中";
  }
}

export function formatProtectionPolicySummary(policy: CleanupProtectionPolicy): string {
  const defPart = policy.default_branch
    ? `デフォルト: ${policy.default_branch}（${getDefaultBranchSourceLabel(policy.default_branch_source)}）`
    : "デフォルトブランチ未検出";
  const rulePart =
    policy.protected_patterns.length > 0
      ? `保護パターン: ${policy.protected_patterns.join(", ")}`
      : "追加保護パターンなし";
  return `${defPart} / ${getProtectionSourceLabel(policy.protection_source)}（${rulePart}）`;
}

export function formatIsoDateShort(iso: string): string {
  if (!iso) return "-";
  const match = iso.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (!match) return iso;
  return `${match[1]} ${match[2]}`;
}

export function formatRelativeDays(days: number): string {
  if (days <= 0) return "今日";
  return `${days}日前`;
}

export function getBranchCategoryLabel(category: BranchCleanupCategory): string {
  switch (category) {
    case "protected":
      return "保護";
    case "merged":
      return "Merged";
    case "gone":
      return "Gone";
    case "stale":
      return "Stale";
    case "active":
      return "作業中";
  }
}

export function buildStashDropTargets(
  stashes: readonly CleanupStashEntry[],
  selectedIndices: ReadonlySet<number>,
): StashDropTarget_Deserialize[] {
  return stashes
    .filter((entry) => selectedIndices.has(entry.index))
    .sort((a, b) => b.index - a.index)
    .map((entry) => ({
      index: entry.index,
      expected_oid: entry.oid || null,
    }));
}

export function countTabBadges(
  scan: RepoCleanupScanResult | null,
  worktreesCount: number,
): Record<RepoCleanupTab, number> {
  const branchCounts = scan ? countBranchCategories(scan.branches) : null;
  return {
    branches: branchCounts ? branchCounts.candidates : 0,
    remotes: scan ? scan.stale_remote_refs.length : 0,
    worktrees: scan ? scan.worktrees.length : worktreesCount,
    stashes: scan ? scan.stashes.length : 0,
  };
}
