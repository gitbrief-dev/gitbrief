import type { WorkingTreeFile, WorkingTreeStatus } from "../../generated/bindings";

export interface WorkingTreeBadge {
  key: "staged" | "unstaged" | "untracked";
  label: "Staged" | "Unstaged" | "Untracked";
  className: string;
}

/**
 * Returns the state badges (`Staged`, `Unstaged`, `Untracked`) applicable to a WorkingTreeFile.
 * A partially staged file carries both `Staged` and `Unstaged`.
 */
export function getWorkingTreeFileBadges(file: WorkingTreeFile): WorkingTreeBadge[] {
  const badges: WorkingTreeBadge[] = [];
  if (file.staged) {
    badges.push({
      key: "staged",
      label: "Staged",
      className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
    });
  }
  if (file.unstaged) {
    badges.push({
      key: "unstaged",
      label: "Unstaged",
      className: "border-amber-500/40 bg-amber-500/15 text-amber-300",
    });
  }
  if (file.untracked) {
    badges.push({
      key: "untracked",
      label: "Untracked",
      className: "border-purple-500/40 bg-purple-500/15 text-purple-300",
    });
  }
  return badges;
}

/**
 * Counts staged and unstaged/untracked files using both summary counters and file flags.
 */
export function summarizeWorkingTreeCounts(status: WorkingTreeStatus): {
  stagedCount: number;
  unstagedCount: number;
  totalFiles: number;
} {
  const stagedFromFiles = status.files.filter((f) => f.staged).length;
  const unstagedFromFiles = status.files.filter((f) => f.unstaged || f.untracked).length;
  return {
    stagedCount: Math.max(status.staged_count, stagedFromFiles),
    unstagedCount: Math.max(status.unstaged_count, unstagedFromFiles),
    totalFiles: status.files.length,
  };
}

/**
 * Determines whether a commit can be executed with the current WorkingTreeStatus, message, and amend flag.
 */
export function canSubmitCommit(
  status: WorkingTreeStatus,
  message: string,
  amend: boolean,
): boolean {
  if (message.trim().length === 0) {
    return false;
  }
  if (amend) {
    return true;
  }
  const { stagedCount } = summarizeWorkingTreeCounts(status);
  return stagedCount > 0;
}

/**
 * Formats an error thrown by a Git working-tree operation into a readable string.
 */
export function formatWorkingTreeError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    return `${appErr.code}: ${appErr.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
