import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  Compass,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Info,
  Loader2,
  PlusCircle,
  RefreshCw,
  Sparkles,
  Tag,
  Target,
  Wrench,
} from "lucide-react";
import type {
  BriefingScenario,
  OverviewChangeCategory,
  PrOverviewBriefing,
  RecommendedFileStep,
} from "../../generated/bindings";
import {
  BRIEFING_SCENARIO_LABELS,
  FILE_STEP_PRIORITY_META,
  formatTourUnitTitle,
  isUnitGranularity,
  OVERVIEW_CHANGE_CATEGORY_META,
} from "./briefingModel";

const SCENARIO_SECTION_HEADINGS: Record<
  BriefingScenario,
  { problemHeading: string; approachHeading: string }
> = {
  pr_review: {
    problemHeading: "誰のどんな困りごとを解決するか",
    approachHeading: "全体としてどういうアプローチで解決するか",
  },
  catch_up_range: {
    problemHeading: "この期間で進んだこと（キャッチアップ要約）",
    approachHeading: "全体的な変化の傾向と確認ポイント",
  },
  release_notes: {
    problemHeading: "前回リリースからの主な変更点",
    approachHeading: "リリース全体の方針・アップグレード時の注意点",
  },
};

function renderHighlightCategoryIcon(category: OverviewChangeCategory) {
  switch (category) {
    case "new_feature":
      return <PlusCircle className="h-3.5 w-3.5 shrink-0 text-emerald-300" />;
    case "bug_fix":
      return <Wrench className="h-3.5 w-3.5 shrink-0 text-amber-200" />;
    case "improvement":
      return <Sparkles className="h-3.5 w-3.5 shrink-0 text-sky-300" />;
    case "breaking_or_note":
      return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-300" />;
  }
}

export interface RecommendedFileOrderListProps {
  steps: readonly RecommendedFileStep[];
  skippedByPath?: Record<string, boolean>;
  onToggleSkipFile: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  testIdPrefix: "pr-overview-file" | "commit-overview-file";
  emptyMessage?: string;
}

/**
 * Shared checkable/skippable file order list used by both PR overview and commit overview panels.
 */
export function RecommendedFileOrderList({
  steps,
  skippedByPath = {},
  onToggleSkipFile,
  onSelectFile,
  testIdPrefix,
  emptyMessage = "対象ファイルの一覧はありません。",
}: RecommendedFileOrderListProps) {
  if (steps.length === 0) {
    return (
      <p className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)]/50 px-3 py-2 text-[var(--gb-muted)]">
        {emptyMessage}
      </p>
    );
  }

  return (
    <ul data-testid={`${testIdPrefix}-order`} className="space-y-1.5">
      {steps.map((step) => {
        const isSkipped = skippedByPath[step.file_path] ?? step.default_skip;
        const priorityMeta = FILE_STEP_PRIORITY_META[step.priority];
        return (
          <li
            key={step.file_path}
            data-testid={`${testIdPrefix}-row-${step.step_index}`}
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
                data-testid={`${testIdPrefix}-checkbox-${step.step_index}`}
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
              <span className="min-w-0 flex-1 text-xs text-[var(--gb-muted)]">{step.reason}</span>
            </div>

            <button
              type="button"
              onClick={() => onToggleSkipFile(step.file_path)}
              data-testid={`${testIdPrefix}-skip-${step.step_index}`}
              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-0.5 text-[11px] text-[var(--gb-muted)] hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
            >
              {isSkipped ? "対象に戻す" : "スキップ"}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export interface PrOverviewGuidePanelProps {
  overview: PrOverviewBriefing | null;
  skippedByPath?: Record<string, boolean>;
  skippedByCommitOid?: Record<string, boolean>;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onToggleSkipFile: (filePath: string) => void;
  onSelectFile?: (filePath: string) => void;
  onToggleSkipCommit?: (oid: string) => void;
  onSelectCommit?: (oid: string) => void;
  onConfirmOverviewAndStart: () => void;
}

/**
 * Wide non-modal PR overview guide panel rendered above the Diff area for Step 1 (`PR全体`).
 * Presents user problem, overall approach, scope badge, and recommended checkable/skippable file or commit order.
 */
export function PrOverviewGuidePanel({
  overview,
  skippedByPath = {},
  skippedByCommitOid = {},
  loading = false,
  error = null,
  onRetry,
  onToggleSkipFile,
  onSelectFile,
  onToggleSkipCommit,
  onSelectCommit,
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

  const isUnitOrder = isUnitGranularity(overview.granularity);
  const isByPullRequest = overview.granularity === "by_pull_request";
  const scenarioHeadings =
    SCENARIO_SECTION_HEADINGS[overview.scenario] ?? SCENARIO_SECTION_HEADINGS.pr_review;
  const hasActiveFile = overview.file_order.some((step) => {
    const isSkipped = skippedByPath[step.file_path] ?? step.default_skip;
    return !isSkipped;
  });
  const hasActiveCommit = overview.commit_order.some((step) => {
    const isSkipped = skippedByCommitOid[step.oid] ?? step.default_skip;
    return !isSkipped;
  });

  return (
    <section
      aria-label="PR全体ガイド"
      data-testid="pr-overview-guide-panel"
      className="m-3 space-y-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-lg"
    >
      {/* Title & Scope / Scenario / Granularity Note Pills */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-teal-200">
            {overview.source_label}
          </span>
          {overview.scenario !== "pr_review" && (
            <span
              data-testid="pr-overview-scenario-badge"
              className="inline-flex items-center gap-1 rounded-full border border-sky-500/45 bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-medium text-sky-200"
            >
              {overview.scenario === "release_notes" ? (
                <Tag className="h-3 w-3 shrink-0" />
              ) : (
                <History className="h-3 w-3 shrink-0" />
              )}
              <span>{BRIEFING_SCENARIO_LABELS[overview.scenario]}</span>
            </span>
          )}
          <h2 className="font-semibold text-sm text-[var(--gb-fg)]">{overview.title}</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {overview.scope_badge.trim() && (
            <div
              data-testid="pr-overview-scope-badge"
              className="inline-flex max-w-full items-center rounded-full border border-[var(--gb-amber)]/45 bg-[var(--gb-amber)]/15 px-3 py-1 text-[11px] font-medium text-amber-200"
            >
              担当スコープ: {overview.scope_badge}
            </div>
          )}
        </div>

        {overview.granularity_note?.trim() && (
          <div
            data-testid="pr-overview-granularity-note"
            className="flex items-start gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-2 text-[11px] text-sky-200"
          >
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300" />
            <span>{overview.granularity_note}</span>
          </div>
        )}
      </div>

      {/* Problem & Approach Cards */}
      <div className="space-y-2.5">
        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-[var(--gb-teal)]">
            <Target className="h-3.5 w-3.5 shrink-0" />
            <span>{scenarioHeadings.problemHeading}</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{overview.who_and_problem}</p>
        </div>

        <div className="rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3">
          <h3 className="mb-1.5 flex items-center gap-1.5 font-semibold text-xs text-sky-300">
            <Compass className="h-3.5 w-3.5 shrink-0" />
            <span>{scenarioHeadings.approachHeading}</span>
          </h3>
          <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{overview.overall_approach}</p>
        </div>
      </div>

      {/* Scenario Highlights */}
      {overview.highlights.length > 0 && (
        <div data-testid="pr-overview-highlights" className="space-y-2">
          <h3 className="font-semibold text-xs text-[var(--gb-fg)]">主な変更ハイライト</h3>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {(() => {
              const seen = new Map<string, number>();
              return overview.highlights.map((item) => {
                const base = `${item.category}:${item.title}:${item.related_ref ?? ""}`;
                const count = seen.get(base) ?? 0;
                seen.set(base, count + 1);
                const key = count === 0 ? base : `${base}#${count}`;
                const categoryMeta =
                  OVERVIEW_CHANGE_CATEGORY_META[item.category] ??
                  OVERVIEW_CHANGE_CATEGORY_META.improvement;
                return (
                  <div
                    key={key}
                    data-testid={`pr-overview-highlight-${seen.size + count}`}
                    className="space-y-1.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-3"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {renderHighlightCategoryIcon(item.category)}
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${categoryMeta.badgeClass}`}
                      >
                        {categoryMeta.label}
                      </span>
                      <span className="font-semibold text-xs text-[var(--gb-fg)]">
                        {item.title}
                      </span>
                      {item.related_ref?.trim() && (
                        <span className="ml-auto rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--gb-muted)]">
                          {item.related_ref}
                        </span>
                      )}
                    </div>
                    <p className="leading-relaxed text-xs text-[var(--gb-muted)]">{item.detail}</p>
                  </div>
                );
              });
            })()}
          </div>
        </div>
      )}

      {isUnitOrder ? (
        <>
          {/* Recommended Commit / PR Order */}
          <div className="space-y-2">
            <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
              {isByPullRequest
                ? "AIが提案する追うべき PR 順序（チェックを外してスキップ可能）"
                : "AIが提案する追うべきコミット順序（チェックを外してスキップ可能）"}
            </h3>

            {overview.commit_order.length === 0 ? (
              <p className="rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)]/50 px-3 py-2 text-[var(--gb-muted)]">
                {isByPullRequest
                  ? "対象 PR の一覧はありません。"
                  : "対象コミットの一覧はありません。"}
              </p>
            ) : (
              <ul data-testid="pr-overview-commit-order" className="space-y-1.5">
                {overview.commit_order.map((step) => {
                  const isSkipped = skippedByCommitOid[step.oid] ?? step.default_skip;
                  const priorityMeta = FILE_STEP_PRIORITY_META[step.priority];
                  const unitTitle = formatTourUnitTitle(step);
                  const isPrRow = step.pr_number != null || step.unit_target?.kind === "range";
                  const UnitIcon = isPrRow ? GitPullRequest : GitCommitHorizontal;
                  return (
                    <li
                      key={step.oid}
                      data-testid={`pr-overview-commit-row-${step.step_index}`}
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
                          onChange={() => onToggleSkipCommit?.(step.oid)}
                          aria-label={`${unitTitle} ${step.message_subject} を確認対象に含める`}
                          data-testid={`pr-overview-commit-checkbox-${step.step_index}`}
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--gb-primary)] sm:mt-0"
                        />
                        <button
                          type="button"
                          onClick={() => onSelectCommit?.(step.oid)}
                          className="inline-flex max-w-full min-w-0 shrink-0 items-center gap-1.5 text-left font-mono font-semibold text-xs text-[var(--gb-fg)] hover:text-[var(--gb-primary)]"
                        >
                          <UnitIcon className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                          <span className="truncate">
                            {step.step_index}. {unitTitle} {step.message_subject}
                          </span>
                        </button>
                        <span
                          className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${priorityMeta.badgeClass}`}
                        >
                          {priorityMeta.label}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--gb-muted)]">
                          {step.changed_files_count} files +{step.additions} -{step.deletions}
                        </span>
                        <span className="min-w-0 flex-1 text-xs text-[var(--gb-muted)]">
                          {step.reason}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => onToggleSkipCommit?.(step.oid)}
                        data-testid={`pr-overview-commit-skip-${step.step_index}`}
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

          {/* Primary CTA for Commit / PR Order */}
          <div className="flex justify-end pt-1">
            <button
              type="button"
              disabled={!hasActiveCommit && overview.commit_order.length > 0}
              onClick={onConfirmOverviewAndStart}
              data-testid="pr-overview-start-commits-btn"
              className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-4 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              <Check className="h-3.5 w-3.5" />
              <span>
                {isByPullRequest
                  ? "全体を確認して 1つ目の PR へ"
                  : "PR全体を確認して 1つ目のコミットへ"}
              </span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </>
      ) : (
        <>
          {/* Recommended File Order */}
          <div className="space-y-2">
            <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
              AIが提案する追うべきファイル順序（チェックを外してスキップ可能）
            </h3>

            <RecommendedFileOrderList
              steps={overview.file_order}
              skippedByPath={skippedByPath}
              onToggleSkipFile={onToggleSkipFile}
              onSelectFile={onSelectFile}
              testIdPrefix="pr-overview-file"
            />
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
        </>
      )}
    </section>
  );
}
