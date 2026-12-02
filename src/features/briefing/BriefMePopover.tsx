import { GitPullRequest, Loader2, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type AiProviderKind,
  type BriefingGenerationMode,
  type BriefingScopeOptions,
  commands,
  type DiffTarget,
  type EffortLevel,
  type GhContextItem,
} from "../../generated/bindings";
import {
  DEFAULT_BRIEFING_MODE,
  DEFAULT_BRIEFING_SCOPE,
  EFFORT_SHORT_LABELS,
  findGhItemByKey,
  formatGhItemOptionLabel,
  formatTargetBadge,
  ghItemToKey,
  hasAnyBriefingScope,
  isOverlayDismissKey,
  isTauriRuntime,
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
  loading?: boolean;
  error?: string | null;
  onStartWalkthrough: (params: {
    scope: BriefingScopeOptions;
    mode: BriefingGenerationMode;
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

/**
 * Non-modal compact configuration popover anchored beneath `Brief Me`.
 * Allows selecting target PR/Issue, review scope levels, and token-saving generation mode.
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
  loading = false,
  error = null,
  onStartWalkthrough,
  onOpenPrCompletion,
}: BriefMePopoverProps) {
  const [fetchedGhItems, setFetchedGhItems] = useState<GhContextItem[]>([]);
  const [internalSelectedKey, setInternalSelectedKey] = useState<string>("none");
  const [internalScope, setInternalScope] = useState<BriefingScopeOptions>(DEFAULT_BRIEFING_SCOPE);
  const [internalMode, setInternalMode] = useState<BriefingGenerationMode>(DEFAULT_BRIEFING_MODE);
  const containerRef = useRef<HTMLElement>(null);

  const effectiveGhItems = ghItems ?? fetchedGhItems;
  const effectiveScope = scope ?? internalScope;
  const effectiveMode = mode ?? internalMode;
  const effectiveSelectedKey =
    selectedGhItem !== undefined
      ? selectedGhItem
        ? ghItemToKey(selectedGhItem)
        : "none"
      : internalSelectedKey;

  const selectedItem = useMemo(
    () => findGhItemByKey(effectiveGhItems, effectiveSelectedKey),
    [effectiveGhItems, effectiveSelectedKey],
  );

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

  function updateSelectedContext(nextItem: GhContextItem | null) {
    if (selectedGhItem === undefined) {
      setInternalSelectedKey(nextItem ? ghItemToKey(nextItem) : "none");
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
      className="absolute top-12 right-3 z-50 w-[23rem] max-w-[calc(100vw-1.5rem)] rounded-xl border border-[var(--gb-primary)]/45 bg-[var(--gb-surface)] p-4 text-xs text-[var(--gb-fg)] shadow-2xl"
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
        <select
          aria-label="PR または Issue を選択"
          data-testid="brief-me-gh-select"
          value={effectiveSelectedKey}
          onChange={(e) => {
            const nextItem = findGhItemByKey(effectiveGhItems, e.target.value);
            updateSelectedContext(nextItem);
          }}
          className="w-full rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
        >
          <option value="none">Diff のみ（{formatTargetBadge(target)}）</option>
          {effectiveGhItems.map((item) => {
            const key = ghItemToKey(item);
            return (
              <option key={key} value={key}>
                {formatGhItemOptionLabel(item)}
              </option>
            );
          })}
        </select>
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
