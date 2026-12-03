import {
  ChevronDown,
  FileCode2,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Loader2,
  Sparkles,
  Tag,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type AiProviderKind,
  type BriefingGenerationMode,
  type BriefingGranularity,
  type BriefingScenario,
  type BriefingScopeOptions,
  commands,
  type DiffTarget,
  type EffortLevel,
  type GhContextItem,
} from "../../generated/bindings";
import {
  BRIEFING_SCENARIO_LABELS,
  canUseUnitGranularity,
  DEFAULT_BRIEFING_GRANULARITY,
  DEFAULT_BRIEFING_MODE,
  DEFAULT_BRIEFING_SCENARIO,
  DEFAULT_BRIEFING_SCOPE,
  EFFORT_SHORT_LABELS,
  findGhItemByKey,
  formatGhItemOptionLabel,
  formatTargetBadge,
  ghItemToKey,
  hasAnyBriefingScope,
  isOverlayDismissKey,
  isTauriRuntime,
  isUnitGranularity,
  PROVIDER_SHORT_NAMES,
} from "./briefingModel";

export interface BriefMePopoverProps {
  isOpen: boolean;
  onClose: () => void;
  repoPath: string | null;
  target: DiffTarget;
  provider: AiProviderKind;
  modelId?: string;
  effort: EffortLevel;
  ghItems?: GhContextItem[];
  selectedGhItem?: GhContextItem | null;
  onSelectGhItem?: (item: GhContextItem | null) => void;
  scope?: BriefingScopeOptions;
  onChangeScope?: (next: BriefingScopeOptions) => void;
  mode?: BriefingGenerationMode;
  onChangeMode?: (next: BriefingGenerationMode) => void;
  granularity?: BriefingGranularity;
  onChangeGranularity?: (next: BriefingGranularity) => void;
  scenario?: BriefingScenario;
  onChangeScenario?: (next: BriefingScenario) => void;
  rangeLabel?: string | null;
  loading?: boolean;
  error?: string | null;
  onStartWalkthrough: (params: {
    scope: BriefingScopeOptions;
    mode: BriefingGenerationMode;
    granularity: BriefingGranularity;
    scenario?: BriefingScenario;
    rangeLabel?: string | null;
    selectedGhItem: GhContextItem | null;
  }) => void | Promise<void>;
  onOpenPrCompletion?: (item: GhContextItem) => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{
  key: keyof BriefingScopeOptions;
  label: string;
  description: string;
}> = [
  {
    key: "include_pr_overview",
    label: "PR全体の案内と確認順序",
    description: "(誰の困りごと・担当スコープ・全体方針・追う順番)",
  },
  {
    key: "include_file_guide",
    label: "ファイル単位の案内",
    description: "(ファイルの役割・使われる場面・入口からの経路)",
  },
  {
    key: "include_hunk_walkthrough",
    label: "変更箇所ごとの案内",
    description: "(関数の役割・変更前・変更した業務上の理由)",
  },
];

const GENERATION_MODE_OPTIONS: ReadonlyArray<{
  value: BriefingGenerationMode;
  label: string;
}> = [
  {
    value: "on_demand",
    label: "推奨：まずPR全体と確認順序を作り、各ファイルは必要な時だけ生成",
  },
  {
    value: "eager_all",
    label: "選んだ範囲を最初から一括で生成する",
  },
];

const GRANULARITY_OPTIONS: ReadonlyArray<{
  value: BriefingGranularity;
  label: string;
}> = [
  {
    value: "by_file",
    label: "ファイル単位で追う（全体まとめ・変更ファイル順）",
  },
  {
    value: "by_pull_request",
    label: "PR単位で順番を決めて追う（マージPR／スカッシュPR自動判別・なければコミット単位）",
  },
  {
    value: "by_commit",
    label: "コミット単位で順番を決めて細かく追う",
  },
];

const SCENARIO_OPTIONS: readonly BriefingScenario[] = [
  "pr_review",
  "catch_up_range",
  "release_notes",
];

/**
 * Non-modal compact configuration popover anchored beneath `Brief Me`.
 * Allows selecting target PR/Issue, review scope levels, scenario, granularity, and token-saving generation mode.
 */
export function BriefMePopover({
  isOpen,
  onClose,
  repoPath,
  target,
  provider,
  modelId,
  effort,
  ghItems,
  selectedGhItem,
  onSelectGhItem,
  scope,
  onChangeScope,
  mode,
  onChangeMode,
  granularity,
  onChangeGranularity,
  scenario,
  onChangeScenario,
  rangeLabel = null,
  loading = false,
  error = null,
  onStartWalkthrough,
  onOpenPrCompletion,
}: BriefMePopoverProps) {
  const [fetchedGhItems, setFetchedGhItems] = useState<GhContextItem[]>([]);
  const [internalSelectedKey, setInternalSelectedKey] = useState<string>("none");
  const [internalScope, setInternalScope] = useState<BriefingScopeOptions>(DEFAULT_BRIEFING_SCOPE);
  const [internalMode, setInternalMode] = useState<BriefingGenerationMode>(DEFAULT_BRIEFING_MODE);
  const [internalGranularity, setInternalGranularity] = useState<BriefingGranularity>(
    DEFAULT_BRIEFING_GRANULARITY,
  );
  const [internalScenario, setInternalScenario] =
    useState<BriefingScenario>(DEFAULT_BRIEFING_SCENARIO);
  const containerRef = useRef<HTMLElement>(null);

  const effectiveGhItems = ghItems ?? fetchedGhItems;
  const displayGhItems = useMemo(() => {
    if (!selectedGhItem) return effectiveGhItems;
    const selectedKey = ghItemToKey(selectedGhItem);
    if (effectiveGhItems.some((item) => ghItemToKey(item) === selectedKey)) {
      return effectiveGhItems;
    }
    return [selectedGhItem, ...effectiveGhItems];
  }, [effectiveGhItems, selectedGhItem]);
  const effectiveScope = scope ?? internalScope;
  const effectiveMode = mode ?? internalMode;
  const effectiveGranularity = granularity ?? internalGranularity;
  const effectiveScenario = scenario ?? internalScenario;
  const effectiveSelectedKey =
    selectedGhItem !== undefined
      ? selectedGhItem
        ? ghItemToKey(selectedGhItem)
        : "none"
      : internalSelectedKey;

  const selectedItem = useMemo(
    () => findGhItemByKey(displayGhItems, effectiveSelectedKey),
    [displayGhItems, effectiveSelectedKey],
  );
  const canUseUnit = canUseUnitGranularity(target, selectedItem);
  const resolvedGranularity: BriefingGranularity = canUseUnit ? effectiveGranularity : "by_file";
  const showScenarioSection =
    target.kind === "range" || scenario !== undefined || Boolean(rangeLabel?.trim());

  useEffect(() => {
    if (!isOpen || ghItems !== undefined || !repoPath || !isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    commands
      .listPrIssues(repoPath)
      .then((items) => {
        if (!cancelled) {
          setFetchedGhItems(items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchedGhItems([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, ghItems, repoPath]);

  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isOverlayDismissKey(e.key)) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handlePointerDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  function updateScope(key: keyof BriefingScopeOptions) {
    const next: BriefingScopeOptions = {
      ...effectiveScope,
      [key]: !effectiveScope[key],
    };
    if (scope === undefined) {
      setInternalScope(next);
    }
    onChangeScope?.(next);
  }

  function updateMode(nextMode: BriefingGenerationMode) {
    if (mode === undefined) {
      setInternalMode(nextMode);
    }
    onChangeMode?.(nextMode);
  }

  function updateGranularity(nextGranularity: BriefingGranularity) {
    if (isUnitGranularity(nextGranularity) && !canUseUnit) {
      return;
    }
    if (granularity === undefined) {
      setInternalGranularity(nextGranularity);
    }
    onChangeGranularity?.(nextGranularity);
  }

  function updateScenario(nextScenario: BriefingScenario) {
    if (scenario === undefined) {
      setInternalScenario(nextScenario);
    }
    onChangeScenario?.(nextScenario);
  }

  function updateSelectedContext(nextItem: GhContextItem | null) {
    if (selectedGhItem === undefined) {
      setInternalSelectedKey(nextItem ? ghItemToKey(nextItem) : "none");
    }
    if (!canUseUnitGranularity(target, nextItem) && isUnitGranularity(effectiveGranularity)) {
      if (granularity === undefined) {
        setInternalGranularity("by_file");
      }
      onChangeGranularity?.("by_file");
    }
    onSelectGhItem?.(nextItem);
  }

  const canStart = hasAnyBriefingScope(effectiveScope) && !loading;
  const effectiveModelId = modelId?.trim() || "default";

  return (
    <section
      ref={containerRef}
      aria-label="Brief Me 設定（案内範囲と生成方式）"
      data-testid="brief-me-popover"
      className="absolute top-12 right-3 z-50 max-h-[calc(100vh-4rem)] w-[25rem] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-[var(--gb-primary)]/45 bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-2xl"
    >
      {/* Header */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--gb-primary)]" />
          <h2 className="truncate font-semibold text-[13px] text-[var(--gb-fg)]">
            Brief Me 設定（案内範囲と生成方式）
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Brief Me 設定を閉じる"
          data-testid="brief-me-close-btn"
          className="rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* PR / Issue Context Dropdown */}
      <div className="mb-3.5 space-y-1.5">
        <div className="relative">
          <select
            aria-label="PR または Issue を選択"
            data-testid="brief-me-gh-select"
            value={effectiveSelectedKey}
            onChange={(e) => {
              const nextItem = findGhItemByKey(displayGhItems, e.target.value);
              updateSelectedContext(nextItem);
            }}
            className="w-full appearance-none rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1.5 pr-8 pl-2.5 text-xs text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
          >
            <option value="none" className="bg-[var(--gb-surface)] text-[var(--gb-fg)]">
              Diff のみ（{formatTargetBadge(target)}）
            </option>
            {displayGhItems.map((item) => {
              const key = ghItemToKey(item);
              return (
                <option
                  key={key}
                  value={key}
                  className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
                >
                  {formatGhItemOptionLabel(item)}
                </option>
              );
            })}
          </select>
          <ChevronDown
            className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
            aria-hidden="true"
          />
        </div>
        <div className="flex items-center justify-between text-[10px] text-[var(--gb-muted)]">
          <span>
            使用 AI: {PROVIDER_SHORT_NAMES[provider]} {effectiveModelId} ·{" "}
            {EFFORT_SHORT_LABELS[effort]}
          </span>
          <span className="font-mono">{effectiveGhItems.length} 件取得</span>
        </div>
      </div>

      {/* Scope Checkboxes */}
      <div className="mb-3.5 space-y-2 border-t border-[var(--gb-border)] pt-3">
        <div className="font-medium text-[11px] text-[var(--gb-fg)]">
          案内してほしい内容・既定で全選択
        </div>
        <div className="space-y-2">
          {SCOPE_OPTIONS.map((option) => {
            const checked = effectiveScope[option.key];
            return (
              <label
                key={option.key}
                className="flex cursor-pointer items-start gap-2.5 rounded-md px-1 py-0.5 transition-colors hover:bg-[var(--gb-elevated)]/60"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => updateScope(option.key)}
                  data-testid={`brief-me-scope-${option.key}`}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--gb-teal)]"
                />
                <span className="min-w-0 leading-snug">
                  <span className="block font-medium text-xs text-[var(--gb-fg)]">
                    {option.label}
                  </span>
                  <span className="block text-[10px] text-[var(--gb-muted)]">
                    {option.description}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Scenario & Range Label */}
      {showScenarioSection && (
        <div
          data-testid="brief-me-scenario-section"
          className="mb-3.5 space-y-2 border-t border-[var(--gb-border)] pt-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-medium text-[11px] text-[var(--gb-fg)]">説明スタイル</span>
            {rangeLabel?.trim() && (
              <span
                data-testid="brief-me-range-label"
                className="inline-flex items-center gap-1 rounded-full border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/15 px-2 py-0.5 font-mono text-[10px] font-medium text-teal-200"
              >
                {effectiveScenario === "release_notes" ? (
                  <Tag className="h-2.5 w-2.5 shrink-0" />
                ) : (
                  <History className="h-2.5 w-2.5 shrink-0" />
                )}
                <span>{rangeLabel}</span>
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {SCENARIO_OPTIONS.map((option) => {
              const selected = effectiveScenario === option;
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => updateScenario(option)}
                  data-testid={`brief-me-scenario-${option}`}
                  className={`rounded-md border px-2 py-1.5 text-center text-[10.5px] font-medium transition-colors ${
                    selected
                      ? "border-[var(--gb-teal)]/60 bg-[var(--gb-teal)]/15 text-[var(--gb-fg)]"
                      : "border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)]/60 hover:text-[var(--gb-fg)]"
                  }`}
                >
                  {BRIEFING_SCENARIO_LABELS[option]}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Granularity Selection */}
      <div className="mb-3.5 space-y-2 border-t border-[var(--gb-border)] pt-3">
        <div className="font-medium text-[11px] text-[var(--gb-fg)]">進め方の粒度</div>
        <div className="space-y-1.5">
          {GRANULARITY_OPTIONS.map((option) => {
            const selected = resolvedGranularity === option.value;
            const isDisabled = isUnitGranularity(option.value) && !canUseUnit;
            const Icon =
              option.value === "by_pull_request"
                ? GitPullRequest
                : option.value === "by_commit"
                  ? GitCommitHorizontal
                  : FileCode2;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={selected}
                disabled={isDisabled}
                onClick={() => updateGranularity(option.value)}
                data-testid={`brief-me-granularity-${option.value}`}
                className={`flex w-full items-start gap-2.5 rounded-md border px-2.5 py-2 text-left transition-colors ${
                  isDisabled
                    ? "cursor-not-allowed border-[var(--gb-border)]/50 bg-[var(--gb-bg)]/40 text-[var(--gb-muted)]/60 opacity-55"
                    : selected
                      ? "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/10 text-[var(--gb-fg)]"
                      : "border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/50 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)]/60 hover:text-[var(--gb-fg)]"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                    selected
                      ? "border-[var(--gb-teal)] bg-[var(--gb-teal)]/20"
                      : "border-[var(--gb-border)] bg-transparent"
                  }`}
                >
                  {selected && <span className="h-1.5 w-1.5 rounded-full bg-[var(--gb-teal)]" />}
                </span>
                <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
                <span className="min-w-0 leading-snug text-[11px]">{option.label}</span>
              </button>
            );
          })}
        </div>
        {!canUseUnit && (
          <p
            data-testid="brief-me-by-commit-note"
            className="rounded-md border border-[var(--gb-amber)]/35 bg-[var(--gb-amber)]/10 px-2.5 py-1.5 text-[10px] text-amber-200"
          >
            PR またはブランチ範囲／コミット選択時に利用できます
          </p>
        )}
      </div>

      {/* Generation Mode Radio */}
      <div className="mb-4 space-y-2 border-t border-[var(--gb-border)] pt-3">
        <div className="font-medium text-[11px] text-[var(--gb-fg)]">
          大規模PRでのモデル消費を抑える生成方法
        </div>
        <div className="space-y-1.5">
          {GENERATION_MODE_OPTIONS.map((option) => {
            const selected = effectiveMode === option.value;
            return (
              <label
                key={option.value}
                className={`flex cursor-pointer items-start gap-2.5 rounded-md border px-2 py-1.5 transition-colors ${
                  selected
                    ? "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/10 text-[var(--gb-fg)]"
                    : "border-transparent text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)]/60 hover:text-[var(--gb-fg)]"
                }`}
              >
                <input
                  type="radio"
                  name="brief-me-generation-mode"
                  value={option.value}
                  checked={selected}
                  onChange={() => updateMode(option.value)}
                  data-testid={`brief-me-mode-${option.value}`}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--gb-teal)]"
                />
                <span className="leading-snug text-[11px]">{option.label}</span>
              </label>
            );
          })}
        </div>
      </div>

      {error && (
        <div
          data-testid="brief-me-popover-error"
          className="mb-3 rounded-md border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-2.5 py-1.5 text-[11px] text-red-200"
        >
          {error}
        </div>
      )}

      {/* CTA Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--gb-border)] pt-3">
        {selectedItem?.kind === "pull_request" ? (
          <button
            type="button"
            onClick={() => onOpenPrCompletion?.(selectedItem)}
            data-testid="brief-me-pr-completion-btn"
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)]"
          >
            <GitPullRequest className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
            <span>PR レビュー提出 / マージ</span>
          </button>
        ) : (
          <span className="text-[10px] text-[var(--gb-muted)]">
            {!hasAnyBriefingScope(effectiveScope) ? "案内範囲を1つ以上選択してください" : ""}
          </span>
        )}

        <button
          type="button"
          disabled={!canStart}
          onClick={() =>
            void onStartWalkthrough({
              scope: effectiveScope,
              mode: effectiveMode,
              granularity: resolvedGranularity,
              scenario: effectiveScenario,
              rangeLabel: rangeLabel ?? null,
              selectedGhItem: selectedItem,
            })
          }
          data-testid="brief-me-start-btn"
          className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3.5 py-1.5 font-medium text-xs text-white transition-opacity hover:opacity-90 disabled:opacity-45"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Sparkles className="h-3.5 w-3.5" />
          )}
          <span>案内を開始</span>
        </button>
      </div>
    </section>
  );
}
