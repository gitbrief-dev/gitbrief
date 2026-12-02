import {
  type CommitDetail,
  commands,
  type GraphSnapshot,
  type RangeDetail,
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
