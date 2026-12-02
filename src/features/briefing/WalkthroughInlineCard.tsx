import { ArrowRight, ArrowRightCircle, Check, Mic, PenLine, Sparkles } from "lucide-react";
import type {
  AiProviderKind,
  CodeAnchor,
  EffortLevel,
  HunkWalkthroughGuide,
} from "../../generated/bindings";
import { EFFORT_SHORT_LABELS, PROVIDER_SHORT_NAMES } from "./briefingModel";

export interface WalkthroughInlineCardProps {
  hunk: HunkWalkthroughGuide;
  totalHunks: number;
  provider: AiProviderKind;
  modelId?: string;
  effort: EffortLevel;
  isActive?: boolean;
  onConfirmAndNext?: () => void;
  onAskWithVoice?: (anchor: CodeAnchor) => void;
  onRequestFix?: (anchor: CodeAnchor, hunk: HunkWalkthroughGuide) => void;
}

/**
 * Hunk-level walkthrough card inserted directly beneath a diff hunk.
 * Presents responsibility, prior behavior, business rationale, and confirm/voice/fix actions.
 */
export function WalkthroughInlineCard({
  hunk,
  totalHunks,
  provider,
  modelId,
  effort,
  isActive = false,
  onConfirmAndNext,
  onAskWithVoice,
  onRequestFix,
}: WalkthroughInlineCardProps) {
  const providerShort = PROVIDER_SHORT_NAMES[provider];
  const effectiveModelId = modelId?.trim() || "Pro";

  return (
    <div
      data-testid="walkthrough-inline-card"
      data-hunk-index={hunk.index}
      className={`mx-3 my-2 rounded-xl border bg-[var(--gb-surface)] px-4 py-3 text-xs shadow-lg ${
        isActive ? "border-cyan-400/75 ring-1 ring-cyan-400/30" : "border-[var(--gb-primary)]/50"
      }`}
    >
      {/* Card Header */}
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ArrowRightCircle className="h-4 w-4 shrink-0 text-[var(--gb-primary)]" />
          <span className="truncate font-semibold text-xs text-[var(--gb-fg)]">
            変更箇所 {hunk.index}/{Math.max(1, totalHunks)} · {hunk.title}
          </span>
        </div>

        <span
          data-testid="walkthrough-inline-provider-pill"
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--gb-primary)]/35 bg-[var(--gb-primary)]/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-200"
        >
          <Sparkles className="h-3 w-3 text-[var(--gb-primary)]" />
          <span>
            {providerShort} {effectiveModelId} · {EFFORT_SHORT_LABELS[effort]}
          </span>
        </span>
      </div>

      {/* 3-Row Structured Business Guide */}
      <dl className="space-y-2 text-xs leading-relaxed">
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[11rem_1fr]">
          <dt className="font-medium text-[var(--gb-muted)]">この処理の責務</dt>
          <dd className="text-[var(--gb-fg)]">{hunk.role}</dd>
        </div>
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[11rem_1fr]">
          <dt className="font-medium text-[var(--gb-muted)]">変更前</dt>
          <dd className="text-[var(--gb-fg)]">{hunk.before_behavior}</dd>
        </div>
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[11rem_1fr]">
          <dt className="font-medium text-[var(--gb-muted)]">なぜ変更したか（業務上の理由）</dt>
          <dd className="text-[var(--gb-fg)]">{hunk.business_reason}</dd>
        </div>
      </dl>

      {/* Action Buttons */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onConfirmAndNext}
          data-testid="walkthrough-confirm-next-btn"
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90"
        >
          <Check className="h-3.5 w-3.5" />
          <span>この変更を確認して次へ</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => onAskWithVoice?.(hunk.anchor)}
          data-testid="walkthrough-voice-ask-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)]"
        >
          <Mic className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
          <span>音声で質問</span>
        </button>

        <button
          type="button"
          onClick={() => onRequestFix?.(hunk.anchor, hunk)}
          data-testid="walkthrough-request-fix-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)]"
        >
          <PenLine className="h-3.5 w-3.5 text-[var(--gb-muted)]" />
          <span>修正を指示</span>
        </button>
      </div>
    </div>
  );
}
