import { ChevronLeft, ChevronRight, FolderGit2, GitBranch } from "lucide-react";
import type { RepoSummary } from "../../generated/bindings";

export type TreeOrientation = "vertical" | "horizontal";

interface GraphScreenProps {
  repo: RepoSummary | null;
  orientation: TreeOrientation;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenDiff: () => void;
}

export function GraphScreen({
  repo,
  orientation,
  sidebarOpen,
  onToggleSidebar,
  onOpenDiff,
}: GraphScreenProps) {
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {sidebarOpen ? (
        <aside className="flex w-56 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]">
          <div className="flex h-9 items-center justify-between border-b border-[var(--gb-border)] px-3 text-xs font-semibold text-[var(--gb-muted)]">
            <span>REPOS &amp; REFS</span>
            <button
              type="button"
              onClick={onToggleSidebar}
              className="rounded p-1 hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
              aria-label="サイドバーを閉じる"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-3 text-xs">
            <div>
              <div className="mb-1.5 font-semibold text-[var(--gb-muted)]">LOCAL</div>
              <div className="flex items-center gap-2 rounded bg-[var(--gb-elevated)] px-2 py-1.5 font-mono text-[var(--gb-fg)]">
                <GitBranch className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                <span className="truncate">{repo?.head_branch ?? "未接続"}</span>
              </div>
            </div>
            <div className="text-[var(--gb-muted)]">
              Phase 1（Worker A / C）でローカル・リモート・PR/Issue・タグ・Worktree
              一覧を接続します。
            </div>
          </div>
        </aside>
      ) : (
        <div className="flex w-9 shrink-0 flex-col items-center border-r border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
            aria-label="サイドバーを開く"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}

      <section className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 bg-[var(--gb-bg)] p-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-[var(--gb-primary)]">
          <FolderGit2 className="h-6 w-6" />
        </div>
        <div className="max-w-lg space-y-2">
          <h2 className="text-base font-semibold text-[var(--gb-fg)]">
            Graph 画面（
            {orientation === "vertical" ? "縦ツリー / GitKraken 風" : "横ツリー / GitHub 風"}）
          </h2>
          {repo ? (
            <p className="font-mono text-xs text-[var(--gb-muted)]">
              {repo.name} ({repo.head_branch ?? "detached"}) — {repo.path}
              {repo.is_dirty ? " · 未コミット変更あり" : " · clean"}
            </p>
          ) : (
            <p className="text-xs text-[var(--gb-muted)]">
              上部バーからローカル Git リポジトリを開くと、Phase 0 の libgit2 縦通し（
              <code className="font-mono">open_repository</code>）を確認できます。
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={onOpenDiff}
          className="rounded-md bg-[var(--gb-primary)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
        >
          Open Full Diff →
        </button>
      </section>
    </div>
  );
}
