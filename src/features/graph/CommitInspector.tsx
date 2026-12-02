import {
  ChevronLeft,
  ChevronRight,
  Folder,
  GitCompareArrows,
  Loader2,
  Sparkles,
} from "lucide-react";
import type {
  ChangedModuleSummary,
  CommitDetail,
  CommitNode,
  DiffTarget,
  FileChangeStatus,
  RangeDetail,
} from "../../generated/bindings";
import { formatRelativeTime } from "./graphLayout";
import type { CompareRangeTarget } from "./types";

interface CommitInspectorProps {
  open: boolean;
  onToggleOpen: () => void;
  selectedCommit: CommitNode | null;
  commitDetail: CommitDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  compareMode: boolean;
  compareTarget: CompareRangeTarget | null;
  rangeDetail: RangeDetail | null;
  rangeLoading: boolean;
  rangeError: string | null;
  onToggleCompare: () => void;
  onOpenDiff: (target?: DiffTarget) => void;
  onBriefMe?: (target?: DiffTarget) => void;
}

const STATUS_BADGE: Record<FileChangeStatus, { letter: string; className: string }> = {
  added: { letter: "A", className: "text-[var(--gb-success)]" },
  modified: { letter: "M", className: "text-[var(--gb-amber)]" },
  deleted: { letter: "D", className: "text-[var(--gb-error)]" },
  renamed: { letter: "R", className: "text-[var(--gb-primary)]" },
};

function renderModuleTree(modules: ChangedModuleSummary[]) {
  if (modules.length === 0) {
    return (
      <div className="rounded border border-[var(--gb-border)]/60 bg-[var(--gb-bg)]/50 px-3 py-2 text-xs text-[var(--gb-muted)]">
        変更ファイルはありません
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {modules.map((mod) => (
        <div key={mod.module_path} className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-[var(--gb-fg)]">
            <span className="flex min-w-0 items-center gap-1.5">
              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
              <span className="truncate font-mono text-[11.5px]">
                {mod.module_path === "." ? "./ (root)" : mod.module_path}
              </span>
            </span>
            <span className="shrink-0 font-mono text-[11px] text-[var(--gb-muted)]">
              {mod.files.length}
            </span>
          </div>

          <div className="space-y-0.5 pl-4">
            {mod.files.map((file) => {
              const badge = STATUS_BADGE[file.status];
              return (
                <div
                  key={file.path}
                  className="flex items-center justify-between gap-2 rounded px-1.5 py-0.5 text-xs hover:bg-[var(--gb-elevated)]/60"
                  title={file.path}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`w-3 shrink-0 font-mono text-[11px] font-bold ${badge.className}`}
                    >
                      {badge.letter}
                    </span>
                    <span className="truncate font-mono text-[11.5px] text-[var(--gb-fg)]/90">
                      {file.file_name}
                    </span>
                  </span>

                  {file.is_binary ? (
                    <span className="shrink-0 rounded border border-[var(--gb-border)] px-1 font-mono text-[10px] text-[var(--gb-muted)]">
                      BIN
                    </span>
                  ) : (
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
                      <span className="text-[var(--gb-success)]">+{file.additions}</span>
                      <span className="text-[var(--gb-error)]">-{file.deletions}</span>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function CommitInspector({
  open,
  onToggleOpen,
  selectedCommit,
  commitDetail,
  detailLoading,
  detailError,
  compareMode,
  compareTarget,
  rangeDetail,
  rangeLoading,
  rangeError,
  onToggleCompare,
  onOpenDiff,
  onBriefMe,
}: CommitInspectorProps) {
  if (!open) {
    return (
      <div className="flex w-9 shrink-0 flex-col items-center border-l border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
        <button
          type="button"
          onClick={onToggleOpen}
          className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="コミットインスペクタを開く"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
      </div>
    );
  }

  const activeModules = compareMode ? (rangeDetail?.modules ?? []) : (commitDetail?.modules ?? []);
  const activeFileCount = compareMode
    ? (rangeDetail?.changed_files_count ??
      activeModules.reduce((acc, m) => acc + m.files.length, 0))
    : (commitDetail?.commit.changed_files_count ??
      selectedCommit?.changed_files_count ??
      activeModules.reduce((acc, m) => acc + m.files.length, 0));

  const isLoading = compareMode ? rangeLoading : detailLoading;
  const activeError = compareMode ? rangeError : detailError;

  const resolveActiveTarget = (): DiffTarget | undefined => {
    if (compareMode && compareTarget) {
      return {
        kind: "range",
        base_oid: compareTarget.baseOid,
        head_oid: compareTarget.headOid,
      };
    }
    if (selectedCommit) {
      return { kind: "commit", oid: selectedCommit.oid };
    }
    return undefined;
  };

  const handleOpenDiffClick = () => {
    onOpenDiff(resolveActiveTarget());
  };

  const handleBriefMeClick = () => {
    onBriefMe?.(resolveActiveTarget());
  };

  return (
    <aside
      aria-label="COMMIT INSPECTOR"
      className="flex w-80 shrink-0 flex-col border-l border-[var(--gb-border)] bg-[var(--gb-surface)]"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--gb-border)] px-3">
        <span className="font-mono text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
          COMMIT {selectedCommit ? selectedCommit.short_oid : "—"}
        </span>
        <button
          type="button"
          onClick={onToggleOpen}
          className="rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="コミットインスペクタを閉じる"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {!selectedCommit ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-[var(--gb-muted)]">
          コミットを選択すると変更モジュールと詳細を表示します。
        </div>
      ) : (
        <>
          <div className="flex-1 space-y-4 overflow-y-auto p-3.5">
            {compareTarget && (
              <button
                type="button"
                onClick={onToggleCompare}
                aria-pressed={compareMode}
                className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  compareMode
                    ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/15 text-[var(--gb-fg)]"
                    : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)]/85 hover:border-[var(--gb-primary)]/60"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
                  <span className="truncate font-mono text-[11.5px]">
                    Compare {compareTarget.baseLabel}..{compareTarget.headLabel}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[var(--gb-muted)]">
                  {compareMode ? "ON" : "OFF"}
                </span>
              </button>
            )}

            <div className="space-y-2 border-b border-[var(--gb-border)]/70 pb-3.5">
              <h3 className="text-[13.5px] font-semibold leading-snug text-[var(--gb-fg)]">
                {selectedCommit.message_subject}
              </h3>
              {selectedCommit.message_body && (
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--gb-muted)]">
                  {selectedCommit.message_body}
                </p>
              )}
              <div className="flex items-center justify-between pt-1 text-xs text-[var(--gb-muted)]">
                <span className="flex items-center gap-2">
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--gb-elevated)] font-mono text-[10px] font-semibold text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]">
                    {selectedCommit.author_name.slice(0, 1).toUpperCase()}
                  </span>
                  <span>
                    {selectedCommit.author_name} ·{" "}
                    <span title={selectedCommit.committed_at}>
                      {formatRelativeTime(selectedCommit.committed_at)}
                    </span>
                  </span>
                </span>
              </div>
            </div>

            {compareMode && rangeDetail && (
              <div className="flex items-center justify-between rounded-md border border-[var(--gb-primary)]/30 bg-[var(--gb-primary)]/10 px-2.5 py-1.5 font-mono text-[11px]">
                <span className="text-[var(--gb-fg)]">
                  {rangeDetail.base_oid.slice(0, 7)}..
                  {rangeDetail.head_oid.slice(0, 7)}
                </span>
                <span className="flex items-center gap-2">
                  <span className="text-[var(--gb-success)]">+{rangeDetail.additions}</span>
                  <span className="text-[var(--gb-error)]">-{rangeDetail.deletions}</span>
                </span>
              </div>
            )}

            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
                <span>CHANGED MODULES ({activeFileCount} files)</span>
                {isLoading && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--gb-primary)]" />
                )}
              </div>

              {activeError ? (
                <div className="rounded border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 p-2 text-xs text-[var(--gb-error)]">
                  {activeError}
                </div>
              ) : (
                renderModuleTree(activeModules)
              )}
            </div>
          </div>

          <div className="shrink-0 space-y-2 border-t border-[var(--gb-border)] p-3.5">
            <button
              type="button"
              onClick={handleOpenDiffClick}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            >
              <span>Open Full Diff →</span>
            </button>
            <button
              type="button"
              disabled={!onBriefMe}
              onClick={handleBriefMeClick}
              title={
                onBriefMe
                  ? "選択中のコミット／範囲を AI がレビュー説明します"
                  : "AI ブリーフィング接続準備中"
              }
              className={`flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium ${
                onBriefMe
                  ? "border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 text-[var(--gb-teal)] hover:bg-[var(--gb-teal)]/25"
                  : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] opacity-80"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
              <span>Brief Me</span>
            </button>
          </div>
        </>
      )}
    </aside>
  );
}
