import type { CleanupWorktreesResult, WorktreeStatusEntry } from "../../generated/bindings";
import { RepoCleanupModal, type RepoCleanupTab } from "./RepoCleanupModal";

export interface WorktreeCleanupModalProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  worktrees?: WorktreeStatusEntry[];
  initialBranchFilter?: string | null;
  initialTab?: RepoCleanupTab;
  loading?: boolean;
  onRefreshWorktrees?: () => void | Promise<void>;
  onCleanupCompleted?: (result: CleanupWorktreesResult) => void | Promise<void>;
  onAnyCleanupCompleted?: (summary: string) => void | Promise<void>;
}

/**
 * Backward-compatible entrypoint delegating to the unified RepoCleanupModal.
 * Preserves all WorktreeCleanupModal props, test IDs, and callbacks.
 */
export function WorktreeCleanupModal({
  isOpen,
  onClose,
  repoPath,
  worktrees,
  initialBranchFilter = null,
  initialTab,
  loading = false,
  onRefreshWorktrees,
  onCleanupCompleted,
  onAnyCleanupCompleted,
}: WorktreeCleanupModalProps) {
  const handleAnyCompleted = async (summary: string) => {
    if (onAnyCleanupCompleted) {
      await onAnyCleanupCompleted(summary);
      return;
    }
    if (onCleanupCompleted) {
      await onCleanupCompleted({
        removed_paths: [],
        pruned_count: 0,
        deleted_branches: [],
        skipped: [],
        summary,
      });
    }
  };

  return (
    <RepoCleanupModal
      isOpen={isOpen}
      onClose={onClose}
      repoPath={repoPath}
      initialTab={initialTab}
      worktrees={worktrees}
      initialBranchFilter={initialBranchFilter}
      loading={loading}
      onRefreshWorktrees={onRefreshWorktrees}
      onWorktreeCleanupCompleted={onCleanupCompleted}
      onCleanupCompleted={handleAnyCompleted}
      testId="worktree-cleanup-modal"
    />
  );
}
