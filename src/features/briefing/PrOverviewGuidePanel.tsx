import { AlertCircle, ArrowRight, Check, Compass, Loader2, RefreshCw, Target } from "lucide-react";
import type { PrOverviewBriefing } from "../../generated/bindings";
import { FILE_STEP_PRIORITY_META } from "./briefingModel";

export interface PrOverviewGuidePanelProps {
  overview: PrOverviewBriefing | null;
  skippedByPath?: Record<string, boolean>;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onToggleSkipFile: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  onConfirmOverviewAndStart: () => void;
}

/**
 * Wide non-modal PR overview guide panel rendered above the Diff area for Step 1 (`PR全体`).
 * Presents user problem, overall approach, scope badge, and recommended checkable/skippable file order.
 */
export function PrOverviewGuidePanel({
  overview,
  skippedByPath = {},
  loading = false,
  error = null,
  onRetry,
  onToggleSkipFile,
  onSelectFile,
  onConfirmOverviewAndStart,
}: PrOverviewGuidePanelProps) {
  if (loading && !overview) {
    return (
      <section
        data-testid="pr-overview-loading"
        className="m-3 flex items-center gap-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] px-5 py-6 text-xs text-[var(--gb-muted)]"
      >
        <Loader2 className="h-5 w-5 animate-spin text-[var(--gb-primary)]" />
        <span>PR 全体の目的と追うべきファイル順序を生成しています...</span>
      </section>
    );
  }

  if (error && !overview) {
    return (
      <section
        data-testid="pr-overview-error"
        className="m-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-4 py-3 text-xs"
      >
        <div className="flex items-center gap-2 text-red-200">
          <AlertCircle className="h-4 w-4 shrink-0 text-[var(--gb-error)]" />
          <span>{error}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>再試行</span>
          </button>
        )}
      </section>
    );
  }

  if (!overview) {
    return null;
  }

  const hasActiveFile = overview.file_order.some((step) => {
    const isSkipped = skippedByPath[step.file_path] ?? step.default_skip;
    return !isSkipped;
  });

  return (
    <section
      aria-label="PR全体ガイド"
      data-testid="pr-overview-guide-panel"
      className="m-3 space-y-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-lg"
    >
      {/* Title & Amber Scope Pill */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-teal-200">
            {overview.source_label}
          </span>
          <h2 className="font-semibold text-sm text-[var(--gb-fg)]">{overview.title}</h2>
        </div>

        {overview.scope_badge.trim() && (
          <div
            data-testid="pr-overview-scope-badge"
            className="inline-flex max-w-full items-center rounded-full border border-[var(--gb-amber)]/45 bg-[var(--gb-amber)]/15 px-3 py-1 text-[11px] font-medium text-amber-200"
          >
            担当スコープ: {overview.scope_badge}
          </div>
        )}
      </div>

      {/* Problem & Approach Cards */}
      <div className="space-y-2.5">
        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-teal)]">
            <Target className="h-3.5 w-3.5 shrink-0" />
            <span>誰のどんな困りごとを解決するか</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{overview.who_and_problem}</p>
        </div>

        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-sky-300">
            <Compass className="h-3.5 w-3.5 shrink-0" />
            <span>全体としてどういうアプローチで解決するか</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{overview.overall_approach}</p>
        </div>
      </div>

      {/* Recommended File Order */}
      <div className="space-y-2">
        <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
          AIが提案する追うべきファイル順序（チェックを外してスキップ可能）
        </h3>

        {overview.file_order.length === 0 ? (
          <p className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)]/50 px-3 py-2 text-[var(--gb-muted)]">
            対象ファイルの一覧はありません。
          </p>
        ) : (
          <ul data-testid="pr-overview-file-order" className="space-y-1.5">
            {overview.file_order.map((step) => {
              const isSkipped = skippedByPath[step.file_path] ?? step.default_skip;
              const priorityMeta = FILE_STEP_PRIORITY_META[step.priority];
              return (
                <li
                  key={step.file_path}
                  data-testid={`pr-overview-file-row-${step.step_index}`}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 transition-colors ${
                    isSkipped
                      ? "border-[var(--gb-border)]/50 bg-[var(--gb-bg)]/35 opacity-60"
                      : "border-[var(--gb-border)] bg-[var(--gb-bg)]/70"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
                    <input
                      type="checkbox"
                      checked={!isSkipped}
                      onChange={() => onToggleSkipFile(step.file_path)}
                      aria-label={`${step.file_path} を確認対象に含める`}
                      data-testid={`pr-overview-file-checkbox-${step.step_index}`}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--gb-primary)] sm:mt-0"
                    />
                    <button
                      type="button"
                      onClick={() => onSelectFile?.(step.file_path)}
                      className="shrink-0 text-left font-mono font-semibold text-xs text-[var(--gb-fg)] hover:text-[var(--gb-primary)]"
                    >
                      {step.step_index}. {step.file_path}
                    </button>
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${priorityMeta.badgeClass}`}
                    >
                      {priorityMeta.label}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--gb-muted)]">
                      +{step.additions} -{step.deletions}
                    </span>
                    <span className="min-w-0 flex-1 text-xs text-[var(--gb-muted)]">
                      {step.reason}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => onToggleSkipFile(step.file_path)}
                    data-testid={`pr-overview-file-skip-${step.step_index}`}
                    className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--gb-muted)] hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
                  >
                    {isSkipped ? "対象に戻す" : "スキップ"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Primary CTA */}
      <div className="flex justify-end pt-1">
        <button
          type="button"
          disabled={!hasActiveFile && overview.file_order.length > 0}
          onClick={onConfirmOverviewAndStart}
          data-testid="pr-overview-start-files-btn"
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-4 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-45"
        >
          <Check className="h-3.5 w-3.5" />
          <span>PR全体を確認して 1つ目のファイルへ</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </section>
  );
}
