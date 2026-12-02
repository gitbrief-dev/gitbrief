import { ChevronLeft, ChevronRight, FileCode2 } from "lucide-react";
import type { RepoSummary } from "../../generated/bindings";

export type DiffLayoutMode = "split" | "unified";

interface DiffScreenProps {
  repo: RepoSummary | null;
  layoutMode: DiffLayoutMode;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onBackToGraph: () => void;
}

export function DiffScreen({
  repo,
  layoutMode,
  sidebarOpen,
  onToggleSidebar,
  onBackToGraph,
}: DiffScreenProps) {
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {sidebarOpen ? (
        <aside className="flex w-56 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]">
          <div className="flex h-9 items-center justify-between border-b border-[var(--gb-border)] px-3 text-xs font-semibold text-[var(--gb-muted)]">
            <span>MODULES</span>
            <button
              type="button"
              onClick={onToggleSidebar}
              className="rounded p-1 hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
              aria-label="モジュールツリーを閉じる"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex-1 p-3 text-xs text-[var(--gb-muted)]">
            サイドバーを閉じると横幅 100% のフルスクリーン Diff になります。Phase 1（Worker B /
            D）でモジュール単位の連続 Diff ストリームを接続します。
          </div>
        </aside>
      ) : (
        <div className="flex w-9 shrink-0 flex-col items-center border-r border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
            aria-label="モジュールツリーを開く"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}

      <section className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 bg-[var(--gb-bg)] p-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-[var(--gb-teal)]">
          <FileCode2 className="h-6 w-6" />
        </div>
        <div className="max-w-lg space-y-2">
          <h2 className="text-base font-semibold text-[var(--gb-fg)]">
            フルスクリーン Diff 画面（{layoutMode === "split" ? "Split 左右比較" : "Unified 1列"} ·
            カットなし全行）
          </h2>
          <p className="text-xs text-[var(--gb-muted)]">
            {repo
              ? `対象リポジトリ: ${repo.name} — Phase 1 で get_module_diff (0 lines hidden) と変更ミニマップを実装します。`
              : "リポジトリを選択すると、全行省略なしのモジュール連続 Diff とミニマップをここに表示します。"}
          </p>
        </div>
        <button
          type="button"
          onClick={onBackToGraph}
          className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-4 py-2 text-xs font-medium text-[var(--gb-fg)] hover:bg-[var(--gb-elevated)]"
        >
          ← Graph 画面へ戻る
        </button>
      </section>
    </div>
  );
}
