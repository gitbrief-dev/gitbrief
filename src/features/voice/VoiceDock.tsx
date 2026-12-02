import { Mic } from "lucide-react";
import type { AiProviderKind, EffortLevel } from "../../generated/bindings";

interface VoiceDockProps {
  provider: AiProviderKind;
  effort: EffortLevel;
}

export function VoiceDock({ provider, effort }: VoiceDockProps) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 flex justify-center px-4">
      <div className="pointer-events-auto flex items-center gap-3 rounded-full border border-[var(--gb-border)] bg-[var(--gb-surface)]/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur">
        <button
          type="button"
          disabled
          className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--gb-primary)]/20 text-[var(--gb-primary)]"
          title="Phase 2 でローカル Whisper 音声入力を接続します"
        >
          <Mic className="h-3.5 w-3.5" />
        </button>
        <span className="text-[var(--gb-muted)]">
          音声レビュー（ローカル Whisper · Phase 2 接続予定）
        </span>
        <span className="rounded bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[var(--gb-fg)]">
          {provider} · {effort}
        </span>
      </div>
    </div>
  );
}
