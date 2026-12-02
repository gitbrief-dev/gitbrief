import type { RepoSummary } from "../../generated/bindings";
import type { RecentRepoEntry } from "./types";

const RECENT_REPOS_STORAGE_KEY = "gitbrief.recent_repos.v1";
const MAX_RECENT_REPOS = 12;

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Load recently opened repositories from localStorage, newest first.
 */
export function loadRecentRepos(): RecentRepoEntry[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_REPOS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentRepoEntry =>
          typeof item === "object" &&
          item !== null &&
          typeof item.path === "string" &&
          item.path.trim().length > 0 &&
          typeof item.name === "string",
      )
      .slice(0, MAX_RECENT_REPOS);
  } catch {
    return [];
  }
}

function saveRecentRepos(entries: RecentRepoEntry[]): RecentRepoEntry[] {
  const trimmed = entries.slice(0, MAX_RECENT_REPOS);
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(RECENT_REPOS_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // Ignore storage quota / restricted environment errors
    }
  }
  return trimmed;
}

/**
 * Record an opened repository at the top of recent history.
 */
export function recordRecentRepo(
  repo: Pick<RepoSummary, "path" | "name" | "head_branch">,
  nowIso: string = new Date().toISOString(),
): RecentRepoEntry[] {
  const normalizedPath = repo.path.trim();
  if (!normalizedPath) return loadRecentRepos();
  const existing = loadRecentRepos().filter((item) => item.path !== normalizedPath);
  const entry: RecentRepoEntry = {
    path: normalizedPath,
    name: repo.name || deriveRepoFolderName(normalizedPath) || normalizedPath,
    headBranch: repo.head_branch ?? null,
    lastOpenedAt: nowIso,
  };
  return saveRecentRepos([entry, ...existing]);
}

/**
 * Remove a repository path from recent history.
 */
export function removeRecentRepo(path: string): RecentRepoEntry[] {
  const next = loadRecentRepos().filter((item) => item.path !== path);
  return saveRecentRepos(next);
}

/**
 * Derive a default folder name from a Git remote URL or local path.
 */
export function deriveRepoFolderName(urlOrPath: string): string {
  const trimmed = urlOrPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":"));
  const segment = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  return segment.replace(/\.git$/i, "");
}

/**
 * Check whether a remote URL points to GitHub.
 */
export function hasGithubRemote(remoteUrl: string | null | undefined): boolean {
  if (!remoteUrl) return false;
  return /github\.com/i.test(remoteUrl);
}
