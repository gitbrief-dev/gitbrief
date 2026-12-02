import { AlertCircle, Cpu, Link2, Loader2, SkipForward, Sparkles } from "lucide-react";

export interface OnDemandFilePromptCardProps {
  filePath: string;
  reason?: string;
  reviewedCount: number;
  loading?: boolean;
  error?: string | null;
  onGenerateFull: () => void;
  onGenerateFileOnly: () => void;
  onSkipFile: () => void;
}

/**
 * Token-saving prompt card shown above an ungenerated file's Diff in `on_demand` mode.
 */
export function OnDemandFilePromptCard({
  filePath,
  reason,
  reviewedCount,
  loading = false,
  error = null,
  onGenerateFull,
  onGenerateFileOnly,
  onSkipFile,
}: OnDemandFilePromptCardProps) {
  return (
    <section
      aria-label={`${filePath} の解説生成確認`}
      data-testid="ondemand-file-prompt-card"
      className="m-3 space-y-3 rounded-xl border border-[var(--gb-primary)]/45 bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-lg"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--gb-primary)]" />
          <h3 className="font-semibold text-sm text-[var(--gb-fg)]">
            このファイルの説明を生成しますか？
          </h3>
        </div>
        <span
          data-testid="ondemand-mode-badge"
          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2.5 py-0.5 text-[11px] font-medium text-teal-200"
        >
          <Cpu className="h-3 w-3 text-[var(--gb-teal)]" />
          <span>省トークン・都度生成モード</span>
        </span>
      </div>

      {/* Reason & Context Carryover */}
      <div className="space-y-1.5 text-xs leading-relaxed">
        {reason?.trim() && (
          <p className="text-[var(--gb-fg)]">
            <span className="font-medium text-[var(--gb-muted)]">読む理由: </span>
            <span>{reason}</span>
          </p>
        )}
        <p className="flex items-center gap-1.5 text-[var(--gb-muted)]">
          <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
          <span>
            「PR全体の目的」と「これまでの確認内容（{reviewedCount}
            件）」を引き継いで解説を作成します
          </span>
        </p>
      </div>

      {error && (
        <div
          data-testid="ondemand-file-error"
          className="flex items-center gap-2 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-3 py-1.5 text-[11px] text-red-200"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
          <span>{error}</span>
        </div>
      )}

      {/* 3 Action Buttons */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          disabled={loading}
          onClick={onGenerateFull}
          data-testid="ondemand-generate-full-btn"
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Sparkles className="h-3.5 w-3.5" />
          )}
          <span>このファイルと変更箇所の説明を生成する</span>
        </button>

        <button
          type="button"
          disabled={loading}
          onClick={onGenerateFileOnly}
          data-testid="ondemand-generate-file-only-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-50"
        >
          <span>ファイル全体の概要だけ生成</span>
        </button>

        <button
          type="button"
          disabled={loading}
          onClick={onSkipFile}
          data-testid="ondemand-skip-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)] disabled:opacity-50"
        >
          <SkipForward className="h-3.5 w-3.5" />
          <span>説明なしでDiffだけ見る／スキップ</span>
        </button>
      </div>
    </section>
  );
}
