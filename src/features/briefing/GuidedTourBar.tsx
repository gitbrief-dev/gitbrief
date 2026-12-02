import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckSquare,
  GitCommitHorizontal,
  GitPullRequest,
  SkipForward,
  Sparkles,
  X,
} from "lucide-react";
import { Fragment, useMemo } from "react";
import type { ActiveTourStep, TourTrailStep } from "./briefingModel";

export interface GuidedTourBarProps {
  steps: readonly TourTrailStep[];
  activeStep: ActiveTourStep;
  onSelectStep: (step: TourTrailStep) => void;
  onMarkReviewed?: () => void;
  onSkipCurrentFile?: () => void;
  onSkipCurrentCommit?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onOpenPrCompletion?: () => void;
  onClose: () => void;
  canPrev?: boolean;
  canNext?: boolean;
}

function getVisibleTrailItems(
  steps: readonly TourTrailStep[],
  currentIdx: number,
): Array<
  { kind: "step"; step: TourTrailStep } | { kind: "ellipsis"; key: string; hiddenCount: number }
> {
  if (steps.length <= 6) {
    return steps.map((step) => ({ kind: "step", step }));
  }

  const keepIndices = new Set<number>();
  keepIndices.add(0);
  for (let offset = -1; offset <= 1; offset += 1) {
    const idx = currentIdx + offset;
    if (idx >= 0 && idx < steps.length) {
      keepIndices.add(idx);
    }
  }
  const sorted = Array.from(keepIndices).sort((a, b) => a - b);
  const result: Array<
    { kind: "step"; step: TourTrailStep } | { kind: "ellipsis"; key: string; hiddenCount: number }
  > = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const idx = sorted[i];
    if (i > 0 && idx - sorted[i - 1] > 1) {
      result.push({
        kind: "ellipsis",
        key: `gap-${sorted[i - 1]}-${idx}`,
        hiddenCount: idx - sorted[i - 1] - 1,
      });
    }
    result.push({ kind: "step", step: steps[idx] });
  }

  const lastKept = sorted[sorted.length - 1] ?? 0;
  if (lastKept < steps.length - 1) {
    result.push({
      kind: "ellipsis",
      key: `gap-tail-${lastKept}`,
      hiddenCount: steps.length - 1 - lastKept,
    });
  }
  return result;
}

function isPrUnitTrailStep(step: TourTrailStep | null | undefined): boolean {
  if (step?.kind !== "commit_overview") return false;
  return (
    step.prNumber != null || step.unitTarget?.kind === "range" || step.title.startsWith("PR #")
  );
}

/**
 * Slim guided review bar displaying overall tour progress, clickable step breadcrumb trail,
 * reviewed/skip controls, and step navigation.
 */
export function GuidedTourBar({
  steps,
  activeStep,
  onSelectStep,
  onMarkReviewed,
  onSkipCurrentFile,
  onSkipCurrentCommit,
  onPrev,
  onNext,
  onOpenPrCompletion,
  onClose,
  canPrev,
  canNext,
}: GuidedTourBarProps) {
  const currentIdx = useMemo(() => {
    const idx = steps.findIndex((s) => s.isCurrent);
    return Math.max(idx, 0);
  }, [steps]);

  const currentStep = steps[currentIdx] ?? null;
  const totalSteps = steps.length;
  const stepNumber = currentStep?.stepNumber ?? 1;
  const visibleItems = useMemo(() => getVisibleTrailItems(steps, currentIdx), [steps, currentIdx]);

  const isFileStep = activeStep.kind === "file";
  const isCommitStep = activeStep.kind === "commit_overview";
  const isCurrentPrUnit = isPrUnitTrailStep(currentStep);
  const showFileSkipAction = Boolean(
    onSkipCurrentFile && isFileStep && currentStep && !currentStep.generated,
  );
  const showCommitSkipAction = Boolean(onSkipCurrentCommit && isCommitStep);
  const resolvedCanPrev = canPrev ?? currentIdx > 0;
  const resolvedCanNext = canNext ?? steps.slice(currentIdx + 1).some((s) => !s.skipped);

  const currentSummaryTitle = useMemo(() => {
    if (!currentStep) return "PR全体";
    if (
      currentStep.kind === "file" &&
      currentStep.totalHunks &&
      currentStep.totalHunks > 0 &&
      currentStep.activeHunkIndex
    ) {
      return `${currentStep.title} · 変更箇所 ${currentStep.activeHunkIndex}/${currentStep.totalHunks}`;
    }
    return currentStep.title;
  }, [currentStep]);

  return (
    <div
      data-testid="guided-tour-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-surface)] px-3 py-1.5 text-xs"
    >
      {/* Left: Badge + Step Indicator + Clickable Trail */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2.5 py-0.5 font-medium text-[11px] text-teal-200">
          <Sparkles className="h-3 w-3 text-[var(--gb-teal)]" />
          <span>ガイド付きレビュー</span>
        </span>

        <span
          data-testid="guided-tour-step-counter"
          className="shrink-0 font-mono text-[11px] text-[var(--gb-fg)]"
        >
          Step {stepNumber} / {Math.max(1, totalSteps)} · {currentSummaryTitle}
        </span>

        <nav
          aria-label="レビュー手順ステップ"
          data-testid="guided-tour-trail"
          className="flex min-w-0 flex-wrap items-center gap-1"
        >
          {visibleItems.map((item, idx) => {
            if (item.kind === "ellipsis") {
              return (
                <span
                  key={item.key}
                  className="px-1 font-mono text-[10px] text-[var(--gb-muted)]"
                  title={`他 ${item.hiddenCount} ステップ`}
                >
                  … (+{item.hiddenCount})
                </span>
              );
            }

            const { step } = item;
            const hunkSuffix =
              step.isCurrent && step.totalHunks && step.totalHunks > 0 && step.activeHunkIndex
                ? ` · 変更箇所 ${step.activeHunkIndex}/${step.totalHunks}`
                : (step.kind === "file" || step.kind === "commit_overview") &&
                    !step.generated &&
                    !step.skipped
                  ? " (未生成)"
                  : "";

            return (
              <Fragment key={step.id}>
                {idx > 0 && <ArrowRight className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />}
                <button
                  type="button"
                  onClick={() => onSelectStep(step)}
                  data-testid={`guided-tour-step-${step.stepNumber}`}
                  data-step-kind={step.kind}
                  aria-current={step.isCurrent ? "step" : undefined}
                  className={`inline-flex max-w-60 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                    step.isCurrent
                      ? "border-[var(--gb-primary)] bg-[var(--gb-primary)] font-medium text-white"
                      : step.skipped
                        ? "border-transparent bg-transparent text-[var(--gb-muted)]/70 line-through hover:text-[var(--gb-muted)]"
                        : step.reviewed
                          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300 hover:border-emerald-400/60"
                          : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:border-[var(--gb-primary)]/60 hover:text-[var(--gb-fg)]"
                  }`}
                >
                  {step.reviewed && !step.isCurrent && (
                    <Check className="h-3 w-3 shrink-0 text-emerald-400" />
                  )}
                  {step.kind === "commit_overview" &&
                    (isPrUnitTrailStep(step) ? (
                      <GitPullRequest
                        className={`h-3 w-3 shrink-0 ${step.isCurrent ? "text-white" : "text-[var(--gb-teal)]"}`}
                        aria-hidden="true"
                      />
                    ) : (
                      <GitCommitHorizontal
                        className={`h-3 w-3 shrink-0 ${step.isCurrent ? "text-white" : "text-[var(--gb-teal)]"}`}
                        aria-hidden="true"
                      />
                    ))}
                  <span className="truncate">
                    {step.stepNumber}. {step.title}
                    {hunkSuffix}
                  </span>
                </button>
              </Fragment>
            );
          })}
        </nav>
      </div>

      {/* Right: Reviewed / Skip + Prev / Next + Close */}
      <div className="flex shrink-0 items-center gap-1.5">
        {showCommitSkipAction && (
          <button
            type="button"
            onClick={onSkipCurrentCommit}
            data-testid="guided-tour-skip-commit-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <SkipForward className="h-3 w-3 text-[var(--gb-muted)]" />
            <span>{isCurrentPrUnit ? "この PR をスキップ" : "このコミットをスキップ"}</span>
          </button>
        )}

        {showFileSkipAction ? (
          <button
            type="button"
            onClick={onSkipCurrentFile}
            data-testid="guided-tour-skip-file-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
          >
            <SkipForward className="h-3 w-3 text-[var(--gb-muted)]" />
            <span>このファイルをスキップ</span>
          </button>
        ) : (
          onMarkReviewed && (
            <button
              type="button"
              onClick={onMarkReviewed}
              data-testid="guided-tour-mark-reviewed-btn"
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
                currentStep?.reviewed
                  ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-300"
                  : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
              }`}
            >
              <CheckSquare className="h-3 w-3" />
              <span>
                {currentStep?.reviewed
                  ? "確認済み"
                  : isCommitStep
                    ? isCurrentPrUnit
                      ? "この PR を確認済みにする"
                      : "このコミットを確認済みにする"
                    : "確認済みにする"}
              </span>
            </button>
          )
        )}

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onPrev}
            disabled={!resolvedCanPrev}
            data-testid="guided-tour-prev-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
          >
            <ArrowLeft className="h-3 w-3" />
            <span>前へ</span>
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!resolvedCanNext}
            data-testid="guided-tour-next-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
          >
            <span>次へ</span>
            <ArrowRight className="h-3 w-3" />
          </button>
        </div>

        {onOpenPrCompletion && (
          <button
            type="button"
            onClick={onOpenPrCompletion}
            data-testid="guided-tour-pr-complete-btn"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2.5 py-1 text-[11px] font-medium text-teal-200 hover:bg-[var(--gb-teal)]/25"
          >
            <GitPullRequest className="h-3 w-3" />
            <span>PR 完了</span>
          </button>
        )}

        <button
          type="button"
          onClick={onClose}
          aria-label="ガイド付きレビューを閉じる"
          data-testid="guided-tour-close-btn"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
