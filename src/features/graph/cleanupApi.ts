import {
  commands,
  type DeleteLocalBranchesRequest,
  type DeleteLocalBranchesResult,
  type DropStashesRequest_Deserialize,
  type DropStashesResult,
  type PruneRemoteRefsResult,
  type RepoCleanupScanResult_Serialize,
} from "../../generated/bindings";

export async function scanRepoCleanup(
  repoPath: string,
  staleDays: number | null = 30,
): Promise<RepoCleanupScanResult_Serialize> {
  return commands.scanRepoCleanup(repoPath, staleDays);
}

export async function deleteLocalBranches(
  request: DeleteLocalBranchesRequest,
): Promise<DeleteLocalBranchesResult> {
  return commands.deleteLocalBranches(request);
}

export async function pruneRemoteRefs(
  repoPath: string,
  remoteName: string | null = null,
): Promise<PruneRemoteRefsResult> {
  return commands.pruneRemoteRefs(repoPath, remoteName);
}

export async function dropStashes(
  request: DropStashesRequest_Deserialize,
): Promise<DropStashesResult> {
  return commands.dropStashes(request);
}
