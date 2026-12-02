import {
  type CleanupWorktreesRequest,
  type CleanupWorktreesResult,
  type CloneRequest_Deserialize,
  type CommitDetail,
  commands,
  type DiffTarget,
  type GhContextItem,
  type GitSyncResult,
  type GraphSnapshot,
  type RangeDetail,
  type RepoSummary,
  type WorkingTreeStatus,
  type WorktreeStatusEntry,
} from "../../generated/bindings";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function formatGraphError(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    return `${appErr.code}: ${appErr.message}`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export async function openRepository(repoPath: string): Promise<RepoSummary> {
  return commands.openRepository(repoPath);
}

export async function cloneRepository(request: CloneRequest_Deserialize): Promise<RepoSummary> {
  return commands.cloneRepository(request);
}

export async function fetchGraphSnapshot(repoPath: string, limit = 500): Promise<GraphSnapshot> {
  return commands.getGraphSnapshot(repoPath, limit);
}

export async function fetchCommitDetail(repoPath: string, oid: string): Promise<CommitDetail> {
  return commands.getCommitDetail(repoPath, oid);
}

export async function fetchRangeDetail(
  repoPath: string,
  baseOid: string,
  headOid: string,
): Promise<RangeDetail> {
  return commands.getRangeDetail(repoPath, baseOid, headOid);
}

export async function fetchWorkingTreeStatus(repoPath: string): Promise<WorkingTreeStatus> {
  return commands.getWorkingTreeStatus(repoPath);
}

export async function checkoutRef(repoPath: string, refName: string): Promise<RepoSummary> {
  return commands.checkoutRef(repoPath, refName);
}

export async function createBranch(
  repoPath: string,
  branchName: string,
  startPoint: string | null,
  checkout: boolean,
): Promise<RepoSummary> {
  return commands.createBranch(repoPath, branchName, startPoint, checkout);
}

export async function deleteBranch(
  repoPath: string,
  branchName: string,
  force: boolean,
): Promise<RepoSummary> {
  return commands.deleteBranch(repoPath, branchName, force);
}

export async function createTag(
  repoPath: string,
  tagName: string,
  targetOid: string | null,
  message: string | null,
): Promise<RepoSummary> {
  return commands.createTag(repoPath, tagName, targetOid, message);
}

export async function gitFetch(repoPath: string): Promise<GitSyncResult> {
  return commands.gitFetch(repoPath);
}

export async function gitPull(repoPath: string): Promise<GitSyncResult> {
  return commands.gitPull(repoPath);
}

export async function gitPush(repoPath: string): Promise<GitSyncResult> {
  return commands.gitPush(repoPath);
}

export async function stashSave(
  repoPath: string,
  message: string | null,
  includeUntracked: boolean,
): Promise<WorkingTreeStatus> {
  return commands.stashSave(repoPath, message, includeUntracked);
}

export async function stashApply(
  repoPath: string,
  stashIndex: number,
  pop: boolean,
): Promise<WorkingTreeStatus> {
  return commands.stashApply(repoPath, stashIndex, pop);
}

export async function stashDrop(repoPath: string, stashIndex: number): Promise<RepoSummary> {
  return commands.stashDrop(repoPath, stashIndex);
}

export async function fetchPrIssues(repoPath: string): Promise<GhContextItem[]> {
  return commands.listPrIssues(repoPath);
}

export async function resolvePrDiffTarget(repoPath: string, prNumber: number): Promise<DiffTarget> {
  return commands.resolvePrDiffTarget(repoPath, prNumber);
}

export async function listWorktrees(repoPath: string): Promise<WorktreeStatusEntry[]> {
  return commands.listWorktrees(repoPath);
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  force: boolean,
  deleteBranch: boolean,
): Promise<CleanupWorktreesResult> {
  return commands.removeWorktree(repoPath, worktreePath, force, deleteBranch);
}

export async function cleanupWorktrees(
  request: CleanupWorktreesRequest,
): Promise<CleanupWorktreesResult> {
  return commands.cleanupWorktrees(request);
}
