import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileCode,
  Folder,
  FolderOpen,
  Layers,
  Search,
  SkipForward,
  X,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { FullFileDiff } from "../../generated/bindings";
import {
  buildModuleTree,
  getFileStatusMeta,
  type ModuleSelection,
  type ModuleTreeNode,
} from "./diffModel";

export type { ModuleSelection };

export type TourStepPriority = "must_review" | "related" | "skip_recommended";

export interface ModuleTourStepMeta {
  stepIndex: number;
  skipped?: boolean;
  reviewed?: boolean;
  priority?: TourStepPriority;
}

export interface ModuleSidebarProps {
  files: readonly FullFileDiff[];
  selection?: ModuleSelection;
  activeFilePath: string | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onSelect?: (selection: ModuleSelection) => void;
  controlledSelection?: ModuleSelection;
  onSelectionChange?: (next: ModuleSelection) => void;
  tourStepsByPath?: Record<string, ModuleTourStepMeta>;
}

const DEFAULT_SELECTION: ModuleSelection = { kind: "all" };

/**
 * Collapsible left `MODULES` sidebar matching the fullscreen Diff specification.
 */
export const ModuleSidebar = memo(function ModuleSidebar({
  files,
  selection,
  activeFilePath,
  sidebarOpen,
  onToggleSidebar,
  onSelect,
  controlledSelection,
  onSelectionChange,
  tourStepsByPath,
}: ModuleSidebarProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedModules, setCollapsedModules] = useState<ReadonlySet<string>>(() => new Set());
  const effectiveSelection = controlledSelection ?? selection ?? DEFAULT_SELECTION;

  const handleSelect = (next: ModuleSelection) => {
    onSelectionChange?.(next);
    onSelect?.(next);
  };

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) => f.path.toLowerCase().includes(q) || f.file_name.toLowerCase().includes(q),
    );
  }, [files, searchQuery]);

  const modules = useMemo(() => buildModuleTree(filteredFiles), [filteredFiles]);

  if (!sidebarOpen) {
    return (
      <div className="flex w-9 shrink-0 flex-col items-center border-r border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
        <button
          type="button"
          onClick={onToggleSidebar}
          className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="モジュールツリーを開く"
          title="MODULES サイドバーを開く"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <span className="mt-4 select-none [writing-mode:vertical-rl] text-[10px] font-semibold tracking-wider text-[var(--gb-muted)]">
          MODULES ({files.length})
        </span>
      </div>
    );
  }

  const toggleModuleCollapse = (modulePath: string) => {
    setCollapsedModules((prev) => {
      const next = new Set(prev);
      if (next.has(modulePath)) {
        next.delete(modulePath);
      } else {
        next.add(modulePath);
      }
      return next;
    });
  };

  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--gb-border)] px-3 text-[11px] font-semibold tracking-wide text-[var(--gb-muted)]">
        <span>MODULES ({files.length})</span>
        <button
          type="button"
          onClick={onToggleSidebar}
          className="rounded p-1 hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="モジュールツリーを閉じる"
          title="サイドバーを閉じる"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Quick file filter */}
      <div className="border-b border-[var(--gb-border)] p-2">
        <div className="flex items-center gap-1.5 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1">
          <Search className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter modules or files..."
            aria-label="ファイル検索"
            className="min-w-0 flex-1 bg-transparent text-[11px] text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              aria-label="検索をクリア"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* All Modules Stream */}
      <div className="border-b border-[var(--gb-border)] p-1.5">
        <button
          type="button"
          onClick={() => handleSelect({ kind: "all" })}
          className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors ${
            effectiveSelection.kind === "all"
              ? "bg-[var(--gb-primary)]/20 text-[var(--gb-fg)] ring-1 ring-[var(--gb-primary)]/50"
              : "text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          }`}
        >
          <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--gb-primary)]" />
          <span className="truncate">All Modules Stream</span>
        </button>
      </div>

      {/* Directory & File Tree */}
      <nav className="min-h-0 flex-1 overflow-y-auto p-1.5 text-xs" aria-label="変更モジュール一覧">
        {modules.length === 0 ? (
          <div className="px-2 py-4 text-center text-[11px] text-[var(--gb-muted)]">
            {files.length === 0 ? "変更ファイルがありません" : "一致するファイルがありません"}
          </div>
        ) : (
          <div className="space-y-1">
            {modules.map((mod) => (
              <ModuleBranch
                key={mod.modulePath}
                node={mod}
                collapsed={collapsedModules.has(mod.modulePath)}
                selection={effectiveSelection}
                activeFilePath={activeFilePath}
                tourStepsByPath={tourStepsByPath}
                onToggleCollapse={() => toggleModuleCollapse(mod.modulePath)}
                onSelect={handleSelect}
              />
            ))}
          </div>
        )}
      </nav>
    </aside>
  );
});

interface ModuleBranchProps {
  node: ModuleTreeNode;
  collapsed: boolean;
  selection: ModuleSelection;
  activeFilePath: string | null;
  tourStepsByPath?: Record<string, ModuleTourStepMeta>;
  onToggleCollapse: () => void;
  onSelect: (selection: ModuleSelection) => void;
}

function getTourStepBadgeClass(priority?: TourStepPriority): string {
  switch (priority) {
    case "must_review":
      return "border-cyan-400/60 bg-cyan-500/20 text-cyan-200";
    case "skip_recommended":
      return "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]";
    default:
      return "border-[var(--gb-primary)]/60 bg-[var(--gb-primary)]/20 text-sky-200";
  }
}

function renderTourStepIndicator(tourStep: ModuleTourStepMeta | undefined) {
  if (!tourStep) return null;

  if (tourStep.skipped) {
    return (
      <span
        data-testid="tour-step-skipped"
        title={`Step ${tourStep.stepIndex} · スキップ`}
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1 py-0.5 text-[9.5px] font-medium leading-none text-[var(--gb-muted)]"
      >
        <SkipForward className="h-2.5 w-2.5" />
        <span>スキップ</span>
      </span>
    );
  }

  if (tourStep.reviewed) {
    return (
      <span
        data-testid="tour-step-reviewed"
        title={`Step ${tourStep.stepIndex} · 確認済み`}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-emerald-500/50 bg-emerald-500/15 text-emerald-400"
      >
        <Check className="h-2.5 w-2.5" aria-hidden="true" />
        <span className="sr-only">確認済み</span>
      </span>
    );
  }

  if (tourStep.stepIndex > 0) {
    return (
      <span
        data-testid="tour-step-badge"
        title={`Step ${tourStep.stepIndex}`}
        className={`inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full border px-1 font-mono text-[10px] font-semibold leading-none tabular-nums ${getTourStepBadgeClass(
          tourStep.priority,
        )}`}
      >
        {tourStep.stepIndex}
      </span>
    );
  }

  return null;
}

function ModuleBranch({
  node,
  collapsed,
  selection,
  activeFilePath,
  tourStepsByPath,
  onToggleCollapse,
  onSelect,
}: ModuleBranchProps) {
  const isModuleSelected = selection.kind === "module" && selection.modulePath === node.modulePath;

  return (
    <div>
      <div
        className={`group flex items-center gap-1 rounded px-1 py-1 ${
          isModuleSelected
            ? "bg-[var(--gb-primary)]/20 text-[var(--gb-fg)]"
            : "text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
        }`}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          className="rounded p-0.5 hover:bg-[var(--gb-border)]/50"
          aria-label={`${node.label} を${collapsed ? "展開" : "折りたたむ"}`}
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </button>
        <button
          type="button"
          onClick={() => onSelect({ kind: "module", modulePath: node.modulePath })}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={`${node.label} のみ表示 (+${node.additions} -${node.deletions})`}
        >
          {collapsed ? (
            <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]/80" />
          ) : (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]/80" />
          )}
          <span className="truncate font-mono text-[11px]">{node.label}</span>
        </button>
      </div>

      {!collapsed && (
        <div className="mt-0.5 space-y-0.5 pl-4">
          {node.files.map((file) => {
            const meta = getFileStatusMeta(file.status);
            const isSelected =
              (selection.kind === "file" && selection.filePath === file.path) ||
              (selection.kind === "all" && activeFilePath === file.path);
            const isPinnedFile = selection.kind === "file" && selection.filePath === file.path;
            const tourStep = tourStepsByPath?.[file.path];

            return (
              <button
                key={file.path}
                type="button"
                onClick={() => onSelect({ kind: "file", filePath: file.path })}
                className={`flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left transition-colors ${
                  isPinnedFile
                    ? "bg-[var(--gb-primary)]/25 text-[var(--gb-fg)] ring-1 ring-[var(--gb-primary)]/60"
                    : isSelected
                      ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)]"
                      : "text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)]/70 hover:text-[var(--gb-fg)]"
                } ${tourStep?.skipped ? "opacity-60" : ""}`}
                title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
              >
                <span
                  className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold ${meta.badgeClass}`}
                >
                  {meta.badge}
                </span>
                <FileCode className="hidden h-3 w-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                  {file.file_name}
                </span>
                {renderTourStepIndicator(tourStep)}
                <span className="shrink-0 font-mono text-[10px] tabular-nums">
                  <span className="text-emerald-400">+{file.additions}</span>{" "}
                  <span className="text-red-400">-{file.deletions}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
