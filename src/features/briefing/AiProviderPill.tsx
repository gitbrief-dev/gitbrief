import { Check, ChevronDown, RefreshCw, Sparkles, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AiProviderKind,
  commands,
  type EffortLevel,
  type ProviderStatus,
} from "../../generated/bindings";
import {
  EFFORT_OPTIONS,
  EFFORT_SHORT_LABELS,
  FALLBACK_PROVIDERS,
  formatBriefingError,
  getAuthStatusMeta,
  isOverlayDismissKey,
  isTauriRuntime,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_SHORT_NAMES,
  resolveModelId,
  resolveModelLabel,
  resolveModelOption,
  resolveProviderSelection,
  resolveProviderStatus,
  sortProviders,
} from "./briefingModel";

export interface AiProviderPillProps {
  provider: AiProviderKind;
  effort: EffortLevel;
  onChangeProvider: (provider: AiProviderKind) => void;
  onChangeEffort: (effort: EffortLevel) => void;
  modelId?: string;
  onChangeModelId?: (modelId: string) => void;
  providers?: ProviderStatus[];
  onRefreshProviders?: () => void | Promise<void>;
  loadingProviders?: boolean;
  initialOpen?: boolean;
}

/**
 * Floating topbar selector pill for AI provider (`agy` / `claude` / `codex`),
 * subscription auth status badge, dynamic model list, and 5-level effort selector.
 */
export function AiProviderPill({
  provider,
  effort,
  onChangeProvider,
  onChangeEffort,
  modelId,
  onChangeModelId,
  providers,
  onRefreshProviders,
  loadingProviders,
  initialOpen = false,
}: AiProviderPillProps) {
  const [open, setOpen] = useState(initialOpen);
  const [internalProviders, setInternalProviders] = useState<ProviderStatus[]>(FALLBACK_PROVIDERS);
  const [internalModelId, setInternalModelId] = useState<string | undefined>(modelId);
  const [internalLoading, setInternalLoading] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const loadProvidersFromBackend = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setInternalLoading(true);
    setRefreshError(null);
    try {
      const list = await commands.listAiProviders();
      if (list.length > 0) {
        setInternalProviders(sortProviders(list));
      }
    } catch (err) {
      setRefreshError(formatBriefingError(err));
    } finally {
      setInternalLoading(false);
    }
  }, []);

  useEffect(() => {
    if (providers !== undefined) return;
    void loadProvidersFromBackend();
  }, [providers, loadProvidersFromBackend]);

  useEffect(() => {
    if (modelId !== undefined) {
      setInternalModelId(modelId);
    }
  }, [modelId]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOverlayDismissKey(e.key)) {
        setOpen(false);
      }
    };
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  const sortedProviders = useMemo(
    () => sortProviders(providers ?? internalProviders),
    [providers, internalProviders],
  );
  const activeProviderStatus = useMemo(
    () => resolveProviderStatus(sortedProviders, provider),
    [sortedProviders, provider],
  );
  const activeModelId = resolveModelId(activeProviderStatus, modelId ?? internalModelId);
  const activeModelLabel = resolveModelLabel(activeProviderStatus, activeModelId);
  const activeModelOption = resolveModelOption(activeProviderStatus, activeModelId);
  const authMeta = getAuthStatusMeta(activeProviderStatus.status);
  const isRefreshing = loadingProviders ?? internalLoading;

  function handleSelectProvider(nextProvider: AiProviderKind) {
    const selection = resolveProviderSelection(sortedProviders, nextProvider);
    onChangeProvider(selection.provider);
    if (modelId === undefined) {
      setInternalModelId(selection.modelId);
    }
    onChangeModelId?.(selection.modelId);
  }

  function handleSelectModel(nextModelId: string) {
    if (modelId === undefined) {
      setInternalModelId(nextModelId);
    }
    onChangeModelId?.(nextModelId);
  }

  async function handleRefreshClick() {
    if (onRefreshProviders) {
      await onRefreshProviders();
      return;
    }
    await loadProvidersFromBackend();
  }

  const supportedEfforts = activeModelOption?.supported_efforts;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="AI プロバイダ・モデル・エフォート設定"
        data-testid="ai-provider-pill-trigger"
        className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)]/70 xl:gap-1.5 xl:px-2.5"
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
        <span className="font-medium">{PROVIDER_SHORT_NAMES[provider]}</span>
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${authMeta.dotClass}`}
          title={authMeta.label}
        />
        <span className="hidden text-[var(--gb-border)] sm:inline">|</span>
        <span className="hidden max-w-12 truncate text-[var(--gb-fg)] sm:inline-block xl:max-w-20 2xl:max-w-28">
          {activeModelLabel}
        </span>
        <ChevronDown className="hidden h-3 w-3 shrink-0 text-[var(--gb-muted)] sm:block" />
        <span className="text-[var(--gb-border)]">|</span>
        <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]" />
        <span className="font-medium">{EFFORT_SHORT_LABELS[effort]}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="AI プロバイダ設定"
          data-testid="ai-provider-popover"
          className="absolute top-full right-0 z-50 mt-1.5 w-80 max-w-[calc(100vw-1rem)] rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] p-3 text-xs shadow-2xl"
        >
          <div className="mb-2.5 flex items-center justify-between">
            <span className="font-semibold text-[11px] tracking-wider text-[var(--gb-muted)] uppercase">
              AI Provider &amp; Reasoning
            </span>
            <button
              type="button"
              onClick={() => void handleRefreshClick()}
              disabled={isRefreshing}
              aria-label="プロバイダ状態を再取得"
              title="認証状態とモデルを再取得"
              className="flex items-center gap-1 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${isRefreshing ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>

          {refreshError && (
            <div className="mb-2 rounded border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-2 py-1 text-[11px] text-[var(--gb-error)]">
              {refreshError}
            </div>
          )}

          {activeProviderStatus.provider === "claude" &&
            activeProviderStatus.status === "login_required" && (
              <p className="my-2 text-xs">
                Claude Code CLI で <code>claude auth login</code> を実行してから Refresh
                を押してください。
              </p>
            )}
          {/* Provider List (Gemini agy prioritized first) */}
          <div className="space-y-1">
            {sortedProviders.map((item) => {
              const selected = item.provider === provider;
              const statusMeta = getAuthStatusMeta(item.status);
              return (
                <button
                  key={item.provider}
                  type="button"
                  onClick={() => handleSelectProvider(item.provider)}
                  data-provider={item.provider}
                  aria-pressed={selected}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                    selected
                      ? "border-[var(--gb-primary)] bg-[var(--gb-primary)]/15 text-[var(--gb-fg)]"
                      : "border-[var(--gb-border)] bg-[var(--gb-elevated)]/60 text-[var(--gb-fg)] hover:border-[var(--gb-muted)]/60"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                    <div className="min-w-0">
                      <div className="truncate font-medium">
                        {PROVIDER_DISPLAY_NAMES[item.provider]}
                      </div>
                      {item.cli_version && (
                        <div className="truncate font-mono text-[10px] text-[var(--gb-muted)]">
                          {item.cli_version}
                        </div>
                      )}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${statusMeta.badgeClass}`}
                  >
                    {statusMeta.label}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Dynamic Model Selector */}
          <div className="mt-3 border-t border-[var(--gb-border)] pt-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-semibold text-[11px] tracking-wider text-[var(--gb-muted)] uppercase">
                Model
              </span>
              <span className="font-mono text-[10px] text-[var(--gb-muted)]">
                {activeProviderStatus.models.length} available
              </span>
            </div>
            {activeProviderStatus.models.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                {activeProviderStatus.models.map((option) => {
                  const isModelSelected = option.id === activeModelId;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => handleSelectModel(option.id)}
                      data-model-id={option.id}
                      aria-pressed={isModelSelected}
                      className={`flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1 text-left transition-colors ${
                        isModelSelected
                          ? "border-[var(--gb-primary)]/70 bg-[var(--gb-primary)]/15 text-[var(--gb-fg)]"
                          : "border-transparent bg-[var(--gb-elevated)]/70 text-[var(--gb-muted)] hover:border-[var(--gb-border)] hover:text-[var(--gb-fg)]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--gb-fg)]">
                          {option.label}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--gb-muted)]">
                          {option.id}
                        </div>
                      </div>
                      {isModelSelected && (
                        <Check className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1.5 text-[11px] text-[var(--gb-muted)]">
                利用可能なモデルが取得できませんでした
              </p>
            )}
          </div>

          {/* 5-Stage Effort Level Selector */}
          <div className="mt-3 border-t border-[var(--gb-border)] pt-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-semibold text-[11px] tracking-wider text-[var(--gb-muted)] uppercase">
                Effort Level
              </span>
              <span className="font-mono text-[10px] text-[var(--gb-amber)]">
                {EFFORT_SHORT_LABELS[effort]}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1">
              {EFFORT_OPTIONS.map((level) => {
                const isEffortSelected = effort === level;
                const isSupported =
                  !supportedEfforts ||
                  supportedEfforts.length === 0 ||
                  supportedEfforts.includes(level);
                return (
                  <button
                    key={level}
                    type="button"
                    disabled={!isSupported}
                    onClick={() => onChangeEffort(level)}
                    data-effort={level}
                    aria-pressed={isEffortSelected}
                    className={`rounded-md border px-1 py-1 text-center font-medium text-[11px] transition-colors ${
                      isEffortSelected
                        ? "border-[var(--gb-amber)]/70 bg-[var(--gb-amber)]/20 text-[var(--gb-amber)]"
                        : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                    } disabled:cursor-not-allowed disabled:opacity-35`}
                  >
                    {EFFORT_SHORT_LABELS[level]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
