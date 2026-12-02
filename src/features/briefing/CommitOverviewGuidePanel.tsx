import {
  AlertCircle,
  ArrowRight,
  Check,
  Cpu,
  GitCommitHorizontal,
  GitPullRequest,
  Layers,
  Link2,
  Loader2,
  RefreshCw,
  SkipForward,
  Sparkles,
  Target,
} from "lucide-react";
import type { CommitWalkthroughBriefing, RecommendedCommitStep } from "../../generated/bindings";
import { FILE_STEP_PRIORITY_META, formatTourUnitTitle } from "./briefingModel";
import { RecommendedFileOrderList } from "./PrOverviewGuidePanel";

export interface CommitOverviewGuidePanelProps {
  commitStep: RecommendedCommitStep;
  walkthrough: CommitWalkthroughBriefing | null;
  reviewedCommitsCount?: number;
  skippedByPath?: Record<string, boolean>;
  loading?: boolean;
  error?: string | null;
  onGenerate: () => void;
  onRetry?: () => void;
  onSkipCommit: () => void;
  onToggleSkipFile: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  onConfirmCommitAndStart: () => void;
}

/**
 * Wide non-modal guide banner for a single commit in `by_commit` walkthrough mode.
 * Handles loading, error, on-demand generation prompt, and generated commit walkthrough with checkable file order.
 */
export function CommitOverviewGuidePanel({
  commitStep,
  walkthrough,
  reviewedCommitsCount = 0,
  skippedByPath = {},
  loading = false,
  error = null,
  onGenerate,
  onRetry,
  onSkipCommit,
  onToggleSkipFile,
  onSelectFile,
  onConfirmCommitAndStart,
}: CommitOverviewGuidePanelProps) {
  const priorityMeta = FILE_STEP_PRIORITY_META[commitStep.priority];
  const isPrUnit = commitStep.pr_number != null || commitStep.unit_target?.kind === "range";
  const unitLabel = formatTourUnitTitle(commitStep);
  const unitNoun = isPrUnit ? "PR" : "コミット";
  const UnitIcon = isPrUnit ? GitPullRequest : GitCommitHorizontal;

  if (loading && !walkthrough) {
    return (
      <section
        data-testid="commit-overview-loading"
        className="m-3 flex items-center gap-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] px-5 py-6 text-xs text-[var(--gb-muted)]"
      >
        <Loader2 className="h-5 w-5 animate-spin text-[var(--gb-primary)]" />
        <span>
          {unitLabel} ({commitStep.message_subject})
          の変更概要と追うべきファイル順序を生成しています...
        </span>
      </section>
    );
  }

  if (error && !walkthrough) {
    return (
      <section
        data-testid="commit-overview-error"
        className="m-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-4 py-3 text-xs"
      >
        <div className="flex items-center gap-2 text-red-200">
          <AlertCircle className="h-4 w-4 shrink-0 text-[var(--gb-error)]" />
          <span>{error}</span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSkipCommit}
            data-testid="commit-skip-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1 text-xs text-[var(--gb-muted)] hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
          >
            <SkipForward className="h-3.5 w-3.5" />
            <span>
              {isPrUnit ? "説明なしでこの PR をスキップ" : "説明なしでこのコミットをスキップ"}
            </span>
          </button>
          <button
            type="button"
            onClick={onRetry ?? onGenerate}
            data-testid="commit-overview-retry-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>再試行</span>
          </button>
        </div>
      </section>
    );
  }

  if (!walkthrough) {
    return (
      <section
        aria-label={`${unitLabel} ${unitNoun}説明生成確認`}
        data-testid="commit-overview-prompt"
        className="m-3 space-y-3 rounded-xl border border-[var(--gb-primary)]/45 bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-lg"
      >
        {/* Header Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <UnitIcon className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
            <span className="rounded border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-teal-200">
              {unitLabel}
            </span>
            <h3 className="truncate font-semibold text-sm text-[var(--gb-fg)]">
              {commitStep.message_subject}
            </h3>
          </div>
          <span
            data-testid="commit-ondemand-mode-badge"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2.5 py-0.5 text-[11px] font-medium text-teal-200"
          >
            <Cpu className="h-3 w-3 text-[var(--gb-teal)]" />
            <span>省トークン・都度生成モード</span>
          </span>
        </div>

        {/* Commit / PR Metadata & Context Carryover */}
        <div className="space-y-1.5 text-xs leading-relaxed">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${priorityMeta.badgeClass}`}
            >
              {priorityMeta.label}
            </span>
            <span className="font-mono text-[11px] text-[var(--gb-muted)]">
              {commitStep.changed_files_count} files +{commitStep.additions} -{commitStep.deletions}
            </span>
            {commitStep.reason.trim() && (
              <span className="text-[var(--gb-fg)]">
                <span className="font-medium text-[var(--gb-muted)]">読む理由: </span>
                <span>{commitStep.reason}</span>
              </span>
            )}
          </div>

          <p
            data-testid="commit-context-carryover-badge"
            className="flex items-center gap-1.5 text-[var(--gb-muted)]"
          >
            <Link2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            <span>
              {isPrUnit
                ? `「全体の目的」と「確認済み PR（${reviewedCommitsCount}件）」を引き継いで解説を作成します`
                : `「PR全体の目的」と「確認済みコミット（${reviewedCommitsCount}件）」を引き継いで解説を作成します`}
            </span>
          </p>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            disabled={loading}
            onClick={onGenerate}
            data-testid="commit-generate-btn"
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {isPrUnit
                ? "この PR の説明と追う順番を生成する"
                : "このコミットの説明と追う順番を生成する"}
            </span>
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={onSkipCommit}
            data-testid="commit-skip-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)] disabled:opacity-50"
          >
            <SkipForward className="h-3.5 w-3.5" />
            <span>
              {isPrUnit ? "説明なしでこの PR をスキップ" : "説明なしでこのコミットをスキップ"}
            </span>
          </button>
        </div>
      </section>
    );
  }

  const displayOidBadge = isPrUnit ? unitLabel : walkthrough.short_oid;

  return (
    <section
      aria-label={`${displayOidBadge} ${unitNoun}ガイド`}
      data-testid="commit-overview-guide-panel"
      className="m-3 space-y-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-lg"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <UnitIcon className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
          <span className="rounded border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-teal-200">
            {displayOidBadge}
          </span>
          <h2 className="font-semibold text-sm text-[var(--gb-fg)]">
            {walkthrough.message_subject}
          </h2>
          <span
            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${priorityMeta.badgeClass}`}
          >
            {priorityMeta.label}
          </span>
          <span className="font-mono text-[11px] text-[var(--gb-muted)]">
            {commitStep.changed_files_count} files +{commitStep.additions} -{commitStep.deletions}
          </span>
        </div>
      </div>

      {/* Error Banner (if regeneration failed while walkthrough already exists) */}
      {error && (
        <div
          data-testid="commit-overview-error"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3 py-2 text-xs"
        >
          <div className="flex items-center gap-2 text-red-200">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={onRetry ?? onGenerate}
            data-testid="commit-overview-retry-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <RefreshCw className="h-3 w-3" />
            <span>再試行</span>
          </button>
        </div>
      )}

      {/* Commit / PR Explanation Cards */}
      <div className="space-y-2.5">
        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-teal)]">
            <Target className="h-3.5 w-3.5 shrink-0" />
            <span>{isPrUnit ? "なぜこの PR が必要か" : "なぜこのコミットが必要か"}</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">
            {walkthrough.why_this_commit}
          </p>
        </div>

        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-sky-300">
            <Layers className="h-3.5 w-3.5 shrink-0" />
            <span>{isPrUnit ? "この PR で変えたこと" : "このコミットで変えたこと"}</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{walkthrough.what_changed}</p>
        </div>

        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-amber-200">
            <Link2 className="h-3.5 w-3.5 shrink-0" />
            <span>次工程への引き継ぎ要点</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">
            {walkthrough.context_takeaway}
          </p>
        </div>
      </div>

      {/* Recommended File Order Within Commit / PR */}
      <div className="space-y-2">
        <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
          {isPrUnit
            ? "この PR 内で追うファイル順序（チェックを外してスキップ可能）"
            : "このコミット内で追うファイル順序（チェックを外してスキップ可能）"}
        </h3>

        <RecommendedFileOrderList
          steps={walkthrough.file_order}
          skippedByPath={skippedByPath}
          onToggleSkipFile={onToggleSkipFile}
          onSelectFile={onSelectFile}
          testIdPrefix="commit-overview-file"
        />
      </div>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          onClick={onSkipCommit}
          data-testid="commit-skip-after-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
        >
          <SkipForward className="h-3.5 w-3.5" />
          <span>{isPrUnit ? "この PR をスキップ" : "このコミットをスキップ"}</span>
        </button>

        <button
          type="button"
          onClick={onConfirmCommitAndStart}
          data-testid="commit-start-files-btn"
          className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-4 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90"
        >
          <Check className="h-3.5 w-3.5" />
          <span>
            {isPrUnit
              ? "この PR の概要を確認して 1つ目のファイルへ"
              : "このコミットの概要を確認して 1つ目のファイルへ"}
          </span>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </section>
  );
}
