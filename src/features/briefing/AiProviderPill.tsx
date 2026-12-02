import { Sparkles, Zap } from "lucide-react";
import type { AiProviderKind, EffortLevel } from "../../generated/bindings";

interface AiProviderPillProps {
  provider: AiProviderKind;
  effort: EffortLevel;
  onChangeProvider: (provider: AiProviderKind) => void;
  onChangeEffort: (effort: EffortLevel) => void;
}

const PROVIDER_LABELS: Record<AiProviderKind, string> = {
  agy: "Gemini (agy)",
  claude: "Claude",
  codex: "Codex",
};

const EFFORT_OPTIONS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export function AiProviderPill({
  provider,
  effort,
  onChangeProvider,
  onChangeEffort,
}: AiProviderPillProps) {
  return (
    <div className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs">
      <Sparkles className="h-3.5 w-3.5 text-[var(--gb-primary)]" />
      <select
        aria-label="AI プロバイダ選択"
        value={provider}
        onChange={(e) => onChangeProvider(e.target.value as AiProviderKind)}
        className="bg-transparent font-medium text-[var(--gb-fg)] outline-none"
      >
        {(Object.keys(PROVIDER_LABELS) as AiProviderKind[]).map((key) => (
          <option key={key} value={key} className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
            {PROVIDER_LABELS[key]}
          </option>
        ))}
      </select>
      <span className="text-[var(--gb-border)]">|</span>
      <Zap className="h-3.5 w-3.5 text-[var(--gb-amber)]" />
      <select
        aria-label="エフォートレベル選択"
        value={effort}
        onChange={(e) => onChangeEffort(e.target.value as EffortLevel)}
        className="bg-transparent font-mono text-[var(--gb-fg)] uppercase outline-none"
      >
        {EFFORT_OPTIONS.map((level) => (
          <option key={level} value={level} className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
            {level}
          </option>
        ))}
      </select>
    </div>
  );
}
