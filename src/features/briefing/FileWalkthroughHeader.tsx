import { ArrowRight, Loader2, Sparkles } from "lucide-react";
import { Fragment } from "react";
import type { FileWalkthroughBriefing } from "../../generated/bindings";

export interface FileWalkthroughHeaderProps {
  walkthrough: FileWalkthroughBriefing;
  onRequestHunkGeneration?: () => void;
  loadingHunks?: boolean;
}

/**
 * File-level walkthrough header rendered above the file Diff,
 * showing the file's business responsibility and caller-to-callee flow path.
 */
export function FileWalkthroughHeader({
  walkthrough,
  onRequestHunkGeneration,
  loadingHunks = false,
}: FileWalkthroughHeaderProps) {
  const seenCounts = new Map<string, number>();
  const callPathItems = walkthrough.call_path.map((step) => {
    const base = `${step.kind}:${step.label}`;
    const count = seenCounts.get(base) ?? 0;
    seenCounts.set(base, count + 1);
    return {
      step,
      key: count === 0 ? base : `${base}#${count}`,
      isFirst: seenCounts.size === 1 && count === 0,
    };
  });

  return (
    <section
      aria-label={`${walkthrough.file_path} のファイルガイド`}
      data-testid="file-walkthrough-header"
      className="mx-3 mt-2 mb-1 space-y-2 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] px-4 py-3 text-xs text-[var(--gb-fg)]"
    >
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[11rem_1fr] sm:items-start">
        <span className="font-medium text-[11px] text-[var(--gb-muted)]">ファイルの責務</span>
        <p className="leading-relaxed text-xs text-[var(--gb-fg)]">{walkthrough.file_role}</p>
      </div>

      {callPathItems.length > 0 && (
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[11rem_1fr] sm:items-center">
          <span className="font-medium text-[11px] text-[var(--gb-muted)]">
            使われる場面と入口からの経路
          </span>
          <div
            data-testid="file-walkthrough-call-path"
            className="flex flex-wrap items-center gap-1.5"
          >
            {callPathItems.map(({ step, key, isFirst }) => (
              <Fragment key={key}>
                {!isFirst && <ArrowRight className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />}
                <span
                  data-current={step.is_current ? "true" : "false"}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                    step.is_current
                      ? "border-[var(--gb-teal)] bg-[var(--gb-teal)]/20 font-semibold text-teal-200"
                      : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-fg)]"
                  }`}
                >
                  {isFirst && <Sparkles className="h-3 w-3 shrink-0 text-[var(--gb-primary)]" />}
                  <span>{step.label}</span>
                </span>
              </Fragment>
            ))}
          </div>
        </div>
      )}

      {walkthrough.hunks.length === 0 && onRequestHunkGeneration && (
        <div className="flex justify-end pt-1">
          <button
            type="button"
            disabled={loadingHunks}
            onClick={onRequestHunkGeneration}
            data-testid="file-walkthrough-generate-hunks-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-primary)]/50 bg-[var(--gb-primary)]/15 px-2.5 py-1 text-[11px] font-medium text-blue-200 hover:bg-[var(--gb-primary)]/25 disabled:opacity-50"
          >
            {loadingHunks ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Sparkles className="h-3 w-3 text-[var(--gb-primary)]" />
            )}
            <span>変更箇所ごとの説明を追加生成</span>
          </button>
        </div>
      )}
    </section>
  );
}
