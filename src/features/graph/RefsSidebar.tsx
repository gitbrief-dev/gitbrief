import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Cloud,
  ExternalLink,
  FileDiff,
  Folder,
  GitBranchPlus,
  GitPullRequest,
  Loader2,
  Lock,
  Monitor,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
} from "lucide-react";
import { type FormEvent, memo, type ReactNode, useEffect, useMemo, useState } from "react";
import type { RefItem, WorktreeStatusEntry } from "../../generated/bindings";
import { getLaneColor, groupRefsByKind, parseStashIndex } from "./graphLayout";
import type { PrIssueItem, SidebarSectionKey } from "./types";
import {
  fallbackWorktreesFromRefs,
  getWorktreeDeleteGuardReason,
  getWorktreeStatusBadges,
  isWorktreeProtected,
} from "./worktreeModel";

export const REFS_SECTION_INITIAL_LIMIT = 40;
export const REFS_SECTION_PAGE_STEP = 60;

/**
 * Limits initially mounted ref rows in large repositories while keeping HEAD and the
 * currently selected ref always visible so sidebar DOM stays small without losing access.
 */
export function sliceVisibleRefs(
  items: readonly RefItem[],
  limit: number,
  activeRefName: string | null,
): { visible: RefItem[]; hiddenCount: number } {
  if (items.length <= limit) {
    return { visible: items as RefItem[], hiddenCount: 0 };
  }
  const headSlice = items.slice(0, limit);
  const included = new Set(headSlice.map((item) => item.name));
  const pinned: RefItem[] = [];
  for (let i = limit; i < items.length; i += 1) {
    const item = items[i];
    if ((item.is_head || item.name === activeRefName) && !included.has(item.name)) {
      pinned.push(item);
      included.add(item.name);
    }
  }
  const visible = pinned.length > 0 ? [...pinned, ...headSlice] : headSlice;
  return {
    visible,
    hiddenCount: Math.max(0, items.length - visible.length),
  };
}

export interface RefsSidebarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  refs: RefItem[];
  isDirty: boolean;
  selectedCommitOid: string | null;
  activeRefName: string | null;
  commitLaneByOid: Record<string, number>;
  prIssues: PrIssueItem[];
  prIssuesLoading?: boolean;
  prIssuesError?: string | null;
  ghAvailable?: boolean;
  onRefreshPrIssues?: () => void;
  collapsedSections: Record<SidebarSectionKey, boolean>;
  onToggleSection: (section: SidebarSectionKey) => void;
  onSelectRef: (refItem: RefItem) => void;
  onCompareTagWithPrevious?: (refItem: RefItem) => void;
  onOpenWorkingTreeDiff: () => void;
  onSelectPrIssue?: (item: PrIssueItem) => void;
  onCheckoutRef?: ((refName: string) => Promise<void>) | ((refName: string) => void);
  onDeleteBranch?:
    | ((branchName: string, force: boolean) => Promise<boolean>)
    | ((branchName: string, force: boolean) => Promise<void>)
    | ((branchName: string, force: boolean) => boolean)
    | ((branchName: string, force: boolean) => void);
  onOpenCreateBranch?: () => void;
  onOpenCreateTag?: () => void;
  onStashSave?:
    | ((message: string | null, includeUntracked: boolean) => Promise<boolean>)
    | ((message: string | null, includeUntracked: boolean) => Promise<void>)
    | ((message: string | null, includeUntracked: boolean) => boolean)
    | ((message: string | null, includeUntracked: boolean) => void);
  onStashApply?:
    | ((stashIndex: number, pop: boolean) => Promise<void>)
    | ((stashIndex: number, pop: boolean) => void);
  onStashDrop?: ((stashIndex: number) => Promise<void>) | ((stashIndex: number) => void);
  onSwitchWorktree?: ((worktreePath: string) => Promise<void>) | ((worktreePath: string) => void);
  worktrees?: WorktreeStatusEntry[];
  worktreesLoading?: boolean;
  onRemoveWorktree?:
    | ((worktreePath: string, force: boolean, deleteBranch: boolean) => Promise<boolean>)
    | ((worktreePath: string, force: boolean, deleteBranch: boolean) => Promise<void>)
    | ((worktreePath: string, force: boolean, deleteBranch: boolean) => boolean)
    | ((worktreePath: string, force: boolean, deleteBranch: boolean) => void);
  onOpenWorktreeCleanup?: () => void;
  mutationBusy?: boolean;
}

interface SectionBlockProps {
  sectionKey: SidebarSectionKey;
  title: string;
  count?: number;
  icon: ReactNode;
  collapsed: boolean;
  onToggle: (section: SidebarSectionKey) => void;
  headerAction?: ReactNode;
  children: ReactNode;
}

function SectionBlock({
  sectionKey,
  title,
  count,
  icon,
  collapsed,
  onToggle,
  headerAction,
  children,
}: SectionBlockProps) {
  return (
    <div className="border-b border-[var(--gb-border)]/40 py-2 last:border-b-0">
      <div className="flex items-center justify-between pr-2">
        <button
          type="button"
          onClick={() => onToggle(sectionKey)}
          className="flex min-w-0 flex-1 items-center justify-between px-3 py-1 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          aria-expanded={!collapsed}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            {icon}
            <span className="truncate">
              {title}
              {count !== undefined ? ` (${count})` : ""}
            </span>
          </span>
          {collapsed ? (
            <ChevronRight className="h-3 w-3 shrink-0 opacity-70" />
          ) : (
            <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
          )}
        </button>
        {headerAction && <div className="shrink-0">{headerAction}</div>}
      </div>
      {!collapsed && <div className="mt-1 space-y-0.5 px-2">{children}</div>}
    </div>
  );
}

export const RefsSidebar = memo(function RefsSidebar({
  sidebarOpen,
  onToggleSidebar,
  refs,
  isDirty,
  selectedCommitOid,
  activeRefName,
  commitLaneByOid,
  prIssues,
  prIssuesLoading = false,
  prIssuesError = null,
  ghAvailable,
  onRefreshPrIssues,
  collapsedSections,
  onToggleSection,
  onSelectRef,
  onCompareTagWithPrevious,
  onOpenWorkingTreeDiff,
  onSelectPrIssue,
  onCheckoutRef,
  onDeleteBranch,
  onOpenCreateBranch,
  onOpenCreateTag,
  onStashSave,
  onStashApply,
  onStashDrop,
  onSwitchWorktree,
  worktrees,
  worktreesLoading = false,
  onRemoveWorktree,
  onOpenWorktreeCleanup,
  mutationBusy = false,
}: RefsSidebarProps) {
  const [confirmDeleteBranch, setConfirmDeleteBranch] = useState<string | null>(null);
  const [confirmDropStash, setConfirmDropStash] = useState<number | null>(null);
  const [confirmDeleteWorktreePath, setConfirmDeleteWorktreePath] = useState<string | null>(null);
  const [deleteWorktreeBranch, setDeleteWorktreeBranch] = useState(false);
  const [stashFormOpen, setStashFormOpen] = useState(false);
  const [stashMessage, setStashMessage] = useState("");
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(true);
  const [sectionLimits, setSectionLimits] = useState<{
    local: number;
    remote: number;
    tags: number;
  }>({
    local: REFS_SECTION_INITIAL_LIMIT,
    remote: REFS_SECTION_INITIAL_LIMIT,
    tags: REFS_SECTION_INITIAL_LIMIT,
  });

  // Reset expanded ref windows on repo/refs refresh so large-repo DOM stays bounded.
  useEffect(() => {
    void refs;
    setSectionLimits({
      local: REFS_SECTION_INITIAL_LIMIT,
      remote: REFS_SECTION_INITIAL_LIMIT,
      tags: REFS_SECTION_INITIAL_LIMIT,
    });
  }, [refs]);

  // Collapse section window back to initial size when user collapses a section.
  useEffect(() => {
    setSectionLimits((prev) => {
      const nextLocal = collapsedSections.local ? REFS_SECTION_INITIAL_LIMIT : prev.local;
      const nextRemote = collapsedSections.remote ? REFS_SECTION_INITIAL_LIMIT : prev.remote;
      const nextTags = collapsedSections.tags ? REFS_SECTION_INITIAL_LIMIT : prev.tags;
      if (nextLocal === prev.local && nextRemote === prev.remote && nextTags === prev.tags) {
        return prev;
      }
      return { local: nextLocal, remote: nextRemote, tags: nextTags };
    });
  }, [collapsedSections.local, collapsedSections.remote, collapsedSections.tags]);

  const grouped = useMemo(() => groupRefsByKind(refs), [refs]);
  const worktreeEntries = useMemo(
    () => worktrees ?? fallbackWorktreesFromRefs(grouped.worktrees),
    [worktrees, grouped.worktrees],
  );

  if (!sidebarOpen) {
    return (
      <div className="flex w-9 shrink-0 flex-col items-center border-r border-[var(--gb-border)] bg-[var(--gb-surface)] py-2">
        <button
          type="button"
          onClick={onToggleSidebar}
          className="rounded p-1.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="サイドバーを開く"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    );
  }

  const localSlice = sliceVisibleRefs(grouped.local, sectionLimits.local, activeRefName);
  const remoteSlice = sliceVisibleRefs(grouped.remote, sectionLimits.remote, activeRefName);
  const tagSlice = sliceVisibleRefs(grouped.tags, sectionLimits.tags, activeRefName);

  const renderShowMoreRow = (key: "local" | "remote" | "tags", hiddenCount: number) => {
    if (hiddenCount <= 0) return null;
    const step = Math.min(hiddenCount, REFS_SECTION_PAGE_STEP);
    return (
      <button
        type="button"
        data-testid={`refs-show-more-${key}`}
        onClick={() =>
          setSectionLimits((prev) => ({
            ...prev,
            [key]: prev[key] + REFS_SECTION_PAGE_STEP,
          }))
        }
        className="mt-1 w-full rounded border border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/70 px-2 py-1 text-center font-mono text-[10.5px] text-[var(--gb-muted)] hover:border-[var(--gb-primary)]/60 hover:text-[var(--gb-fg)]"
      >
        さらに +{step} 件表示（残り {hiddenCount} 件）
      </button>
    );
  };

  const resolveRefColor = (refItem: RefItem): string => {
    const lane = refItem.lane_hint ?? commitLaneByOid[refItem.target_oid] ?? 0;
    return getLaneColor(lane);
  };

  async function handleStashSubmit(e: FormEvent) {
    e.preventDefault();
    if (!onStashSave) return;
    const msg = stashMessage.trim() || null;
    const result = await onStashSave(msg, stashIncludeUntracked);
    if (result !== false) {
      setStashMessage("");
      setStashFormOpen(false);
    }
  }

  const renderBranchRow = (refItem: RefItem, iconNode: ReactNode, allowDelete: boolean) => {
    const isActive =
      activeRefName === refItem.name ||
      (activeRefName === null && refItem.is_head && selectedCommitOid === refItem.target_oid);
    const isConfirmingDelete = allowDelete && confirmDeleteBranch === refItem.short_name;
    const checkoutTarget = refItem.kind === "remote_branch" ? refItem.name : refItem.short_name;

    return (
      <div key={refItem.name} className="min-w-0 space-y-1">
        <div
          className={`group flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-xs transition-colors ${
            isActive
              ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]"
              : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70 hover:text-[var(--gb-fg)]"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectRef(refItem)}
            title={`${refItem.short_name} (${refItem.name}) → ${refItem.target_oid.slice(0, 7)}`}
            className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden py-0.5 text-left"
          >
            {iconNode}
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
              {refItem.short_name}
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {refItem.is_head ? (
              <span className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--gb-muted)]">
                HEAD
              </span>
            ) : (
              <>
                {onCheckoutRef && (
                  <button
                    type="button"
                    disabled={mutationBusy}
                    onClick={() => void onCheckoutRef(checkoutTarget)}
                    aria-label={`チェックアウト ${refItem.short_name}`}
                    title={`${refItem.short_name} をチェックアウト`}
                    className="rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/80 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] opacity-85 transition-opacity hover:border-[var(--gb-primary)] hover:opacity-100 disabled:opacity-40"
                  >
                    Checkout
                  </button>
                )}
                {allowDelete && onDeleteBranch && (
                  <button
                    type="button"
                    disabled={mutationBusy}
                    onClick={() =>
                      setConfirmDeleteBranch(isConfirmingDelete ? null : refItem.short_name)
                    }
                    aria-label={`削除 ${refItem.short_name}`}
                    title={`${refItem.short_name} を削除`}
                    className="rounded p-1 text-[var(--gb-muted)] opacity-75 hover:bg-[var(--gb-error)]/15 hover:text-[var(--gb-error)] hover:opacity-100 disabled:opacity-40"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {isConfirmingDelete && onDeleteBranch && (
          <div className="flex items-center justify-between gap-1 rounded border border-[var(--gb-error)]/40 bg-[var(--gb-error)]/10 px-2 py-1 text-[10.5px]">
            <span className="truncate text-[var(--gb-error)]">削除?</span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={mutationBusy}
                onClick={async () => {
                  const ok = await onDeleteBranch(refItem.short_name, false);
                  if (ok !== false) setConfirmDeleteBranch(null);
                }}
                className="rounded bg-[var(--gb-error)] px-1.5 py-0.5 font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                削除
              </button>
              <button
                type="button"
                disabled={mutationBusy}
                onClick={async () => {
                  const ok = await onDeleteBranch(refItem.short_name, true);
                  if (ok !== false) setConfirmDeleteBranch(null);
                }}
                title="未マージでも強制削除 (-D)"
                className="rounded border border-[var(--gb-error)]/60 px-1.5 py-0.5 font-medium text-[var(--gb-error)] hover:bg-[var(--gb-error)]/20 disabled:opacity-50"
              >
                強制
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteBranch(null)}
                className="rounded px-1 py-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              >
                取消
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderPrIssuesBody = () => {
    if (prIssuesLoading) {
      return (
        <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
          <span>PR / Issue を読み込み中...</span>
        </div>
      );
    }

    if (prIssues.length === 0) {
      if (ghAvailable === false || prIssuesError) {
        return (
          <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
            gh CLI 未接続・GitHub リモートなし
          </div>
        );
      }
      return (
        <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          0件 (オープン中の PR / Issue なし)
        </div>
      );
    }

    return prIssues.map((item) => {
      const matchedBranch = item.branch
        ? grouped.local.find((r) => r.short_name === item.branch)
        : undefined;
      const isIssue = item.kind === "issue";

      return (
        <div
          key={`${item.kind ?? "pr"}-${item.number}`}
          className="flex min-w-0 items-start gap-1 rounded-md hover:bg-[var(--gb-elevated)]/70"
        >
          <button
            type="button"
            onClick={() => onSelectPrIssue?.(item)}
            title={`#${item.number} ${item.title}${item.branch ? ` [${item.branch}]` : ""}${item.baseRef ? ` (base: ${item.baseRef})` : ""}`}
            className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden px-2 py-1 text-left text-xs text-[var(--gb-fg)]/90 hover:text-[var(--gb-fg)]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {isIssue ? (
                <CircleDot className="h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
              ) : (
                <GitPullRequest
                  className={`h-3.5 w-3.5 shrink-0 ${
                    matchedBranch ? "text-[var(--gb-teal)]" : "text-[var(--gb-primary)]"
                  }`}
                />
              )}
              <span className="min-w-0 flex-1 truncate">
                <span className="font-mono text-[var(--gb-muted)]">#{item.number}</span>{" "}
                {item.title}
              </span>
            </div>

            {(matchedBranch || item.branch || item.baseRef) && (
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 overflow-hidden pl-5 font-mono text-[10px] text-[var(--gb-muted)]">
                {matchedBranch && (
                  <span
                    title={matchedBranch.short_name}
                    className="max-w-full truncate rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/15 px-1 py-0.2 text-[var(--gb-teal)]"
                  >
                    一致: {matchedBranch.short_name}
                  </span>
                )}
                {!matchedBranch && item.branch && (
                  <span title={item.branch} className="max-w-full truncate">
                    {item.branch}
                  </span>
                )}
                {item.baseRef && (
                  <span title={item.baseRef} className="max-w-full truncate">
                    → {item.baseRef}
                  </span>
                )}
              </div>
            )}
          </button>

          {item.url && (
            <a
              href={item.url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              aria-label={`#${item.number} を GitHub で開く`}
              title="GitHub で開く"
              className="mt-1 mr-1 shrink-0 rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-bg)] hover:text-[var(--gb-fg)]"
            >
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      );
    });
  };

  return (
    <aside
      aria-label="REPOS & REFS"
      className="flex w-60 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]"
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--gb-border)] px-3 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
        <span>REPOS &amp; REFS</span>
        <button
          type="button"
          onClick={onToggleSidebar}
          className="rounded p-1 hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
          aria-label="サイドバーを閉じる"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto py-1">
        {isDirty && (
          <div className="border-b border-[var(--gb-border)]/60 px-2 py-2">
            <button
              type="button"
              onClick={onOpenWorkingTreeDiff}
              className="flex w-full items-center justify-between gap-2 rounded-md border border-[var(--gb-amber)]/35 bg-[var(--gb-amber)]/10 px-2.5 py-1.5 text-left text-xs text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-amber)]/70 hover:bg-[var(--gb-amber)]/20"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--gb-amber)]" />
                <span className="truncate font-medium">Working Tree</span>
              </span>
              <span className="shrink-0 rounded bg-[var(--gb-amber)]/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--gb-amber)]">
                未コミット
              </span>
            </button>
          </div>
        )}

        <SectionBlock
          sectionKey="local"
          title="LOCAL"
          icon={<Monitor className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.local}
          onToggle={onToggleSection}
          headerAction={
            onOpenCreateBranch ? (
              <button
                type="button"
                onClick={onOpenCreateBranch}
                aria-label="新規ブランチを作成"
                title="+ Branch"
                className="rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
              >
                <GitBranchPlus className="h-3.5 w-3.5" />
              </button>
            ) : undefined
          }
        >
          {grouped.local.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">ブランチなし</div>
          ) : (
            <>
              {localSlice.visible.map((refItem) =>
                renderBranchRow(
                  refItem,
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: resolveRefColor(refItem) }}
                  />,
                  true,
                ),
              )}
              {renderShowMoreRow("local", localSlice.hiddenCount)}
            </>
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="remote"
          title="REMOTE"
          icon={<Cloud className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.remote}
          onToggle={onToggleSection}
        >
          {grouped.remote.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">リモートブランチなし</div>
          ) : (
            <>
              {remoteSlice.visible.map((refItem) =>
                renderBranchRow(
                  refItem,
                  <span className="h-2 w-2 shrink-0 rotate-45 border border-[var(--gb-muted)]/70" />,
                  false,
                ),
              )}
              {renderShowMoreRow("remote", remoteSlice.hiddenCount)}
            </>
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="pr_issues"
          title="PR & ISSUES"
          count={prIssuesLoading ? undefined : prIssues.length}
          icon={<GitPullRequest className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.pr_issues}
          onToggle={onToggleSection}
          headerAction={
            onRefreshPrIssues ? (
              <button
                type="button"
                onClick={onRefreshPrIssues}
                aria-label="PR / Issue を再読込"
                title="PR / Issue を手動再読込"
                className="rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
              >
                <RefreshCw className={`h-3 w-3 ${prIssuesLoading ? "animate-spin" : ""}`} />
              </button>
            ) : undefined
          }
        >
          {renderPrIssuesBody()}
        </SectionBlock>

        <SectionBlock
          sectionKey="tags"
          title="TAGS"
          icon={<Tag className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.tags}
          onToggle={onToggleSection}
          headerAction={
            onOpenCreateTag ? (
              <button
                type="button"
                onClick={onOpenCreateTag}
                aria-label="新規タグを作成"
                title="+ Tag"
                className="rounded p-0.5 text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            ) : undefined
          }
        >
          {grouped.tags.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">タグなし</div>
          ) : (
            <>
              {tagSlice.visible.map((refItem) => {
                const isActive = activeRefName === refItem.name;
                return (
                  <div
                    key={refItem.name}
                    className={`flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-xs ${
                      isActive
                        ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]"
                        : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectRef(refItem)}
                      title={`${refItem.short_name} (${refItem.name}) → ${refItem.target_oid.slice(0, 7)}`}
                      className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden py-0.5 text-left"
                    >
                      <Tag className="h-3 w-3 shrink-0 text-[var(--gb-amber)]/80" />
                      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                        {refItem.short_name}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      {onCompareTagWithPrevious && (
                        <button
                          type="button"
                          onClick={() => onCompareTagWithPrevious(refItem)}
                          aria-label="前回タグから比較"
                          title={`${refItem.short_name} の前回リリースからの変更を比較`}
                          className="rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/80 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-amber)] hover:border-[var(--gb-amber)] hover:bg-[var(--gb-amber)]/15"
                        >
                          前回比
                        </button>
                      )}
                      {onCheckoutRef && (
                        <button
                          type="button"
                          disabled={mutationBusy}
                          onClick={() => void onCheckoutRef(refItem.name)}
                          aria-label={`タグ ${refItem.short_name} をチェックアウト`}
                          title="Detached HEAD でチェックアウト"
                          className="shrink-0 rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/80 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-muted)] hover:border-[var(--gb-amber)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                        >
                          Checkout
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {renderShowMoreRow("tags", tagSlice.hiddenCount)}
            </>
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="stashes"
          title="STASHES"
          count={grouped.stashes.length}
          icon={<Archive className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.stashes}
          onToggle={onToggleSection}
          headerAction={
            onStashSave ? (
              <button
                type="button"
                onClick={() => {
                  if (collapsedSections.stashes) {
                    onToggleSection("stashes");
                  }
                  setStashFormOpen((prev) => !prev);
                }}
                aria-label="Stash 保存"
                title="+ Stash 保存"
                className="flex items-center gap-0.5 rounded border border-[var(--gb-border)]/70 bg-[var(--gb-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-purple)]"
              >
                <Plus className="h-2.5 w-2.5 text-[var(--gb-purple)]" />
                <span>Stash</span>
              </button>
            ) : undefined
          }
        >
          {stashFormOpen && onStashSave && (
            <form
              onSubmit={(e) => void handleStashSubmit(e)}
              className="mb-1.5 space-y-1.5 rounded-md border border-[var(--gb-purple)]/40 bg-[var(--gb-bg)] p-2 text-[11px]"
            >
              <input
                type="text"
                value={stashMessage}
                onChange={(e) => setStashMessage(e.target.value)}
                placeholder="Stash メッセージ（任意）"
                aria-label="Stash メッセージ"
                className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-[11px] text-[var(--gb-fg)] outline-none focus:border-[var(--gb-purple)]"
              />
              <label className="flex items-center gap-1.5 text-[10.5px] text-[var(--gb-muted)]">
                <input
                  type="checkbox"
                  checked={stashIncludeUntracked}
                  onChange={(e) => setStashIncludeUntracked(e.target.checked)}
                  className="accent-[var(--gb-purple)]"
                />
                <span>untracked も含む</span>
              </label>
              <div className="flex items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={() => setStashFormOpen(false)}
                  className="rounded px-2 py-0.5 text-[10.5px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={mutationBusy}
                  className="rounded bg-[var(--gb-purple)] px-2 py-0.5 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                >
                  保存
                </button>
              </div>
            </form>
          )}

          {grouped.stashes.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">スタッシュなし</div>
          ) : (
            grouped.stashes.map((refItem, idx) => {
              const stashIndex = parseStashIndex(refItem, idx);
              const isConfirmingDrop = confirmDropStash === stashIndex;
              return (
                <div
                  key={refItem.name}
                  className="space-y-1 rounded-md border border-transparent px-1.5 py-1 hover:border-[var(--gb-border)]/60 hover:bg-[var(--gb-elevated)]/60"
                >
                  <button
                    type="button"
                    onClick={() => onSelectRef(refItem)}
                    className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden text-left text-xs text-[var(--gb-fg)]/90"
                    title={`${refItem.short_name} (${refItem.name}) → ${refItem.target_oid.slice(0, 7)}`}
                  >
                    <Archive className="h-3 w-3 shrink-0 text-[var(--gb-purple)]" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                      {refItem.short_name}
                    </span>
                  </button>

                  {(onStashApply || onStashDrop) && (
                    <div className="flex items-center gap-1 pl-4">
                      {onStashApply && (
                        <>
                          <button
                            type="button"
                            disabled={mutationBusy}
                            onClick={() => void onStashApply(stashIndex, false)}
                            aria-label={`Apply stash@{${stashIndex}}`}
                            className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
                          >
                            Apply
                          </button>
                          <button
                            type="button"
                            disabled={mutationBusy}
                            onClick={() => void onStashApply(stashIndex, true)}
                            aria-label={`Pop stash@{${stashIndex}}`}
                            className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-teal)] hover:border-[var(--gb-teal)] disabled:opacity-40"
                          >
                            Pop
                          </button>
                        </>
                      )}
                      {onStashDrop &&
                        (isConfirmingDrop ? (
                          <>
                            <button
                              type="button"
                              disabled={mutationBusy}
                              onClick={() => {
                                void onStashDrop(stashIndex);
                                setConfirmDropStash(null);
                              }}
                              aria-label={`Confirm Drop stash@{${stashIndex}}`}
                              className="rounded bg-[var(--gb-error)] px-1.5 py-0.5 text-[10px] font-semibold text-white hover:opacity-90 disabled:opacity-40"
                            >
                              破棄確定
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDropStash(null)}
                              className="rounded px-1 py-0.5 text-[10px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={mutationBusy}
                            onClick={() => setConfirmDropStash(stashIndex)}
                            aria-label={`Drop stash@{${stashIndex}}`}
                            className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-error)]/90 hover:border-[var(--gb-error)] disabled:opacity-40"
                          >
                            Drop
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="worktrees"
          title="WORKTREES"
          count={worktreesLoading && !worktrees ? undefined : worktreeEntries.length}
          icon={<Folder className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.worktrees}
          onToggle={onToggleSection}
          headerAction={
            onOpenWorktreeCleanup ? (
              <button
                type="button"
                onClick={onOpenWorktreeCleanup}
                aria-label="Worktree 一括掃除 / Prune"
                title="不要な Worktree を一括掃除 / Prune"
                className="flex items-center gap-1 rounded border border-[var(--gb-border)]/70 bg-[var(--gb-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
              >
                <Trash2 className="h-2.5 w-2.5 text-[var(--gb-muted)]" />
                <span>掃除</span>
              </button>
            ) : undefined
          }
        >
          {worktreesLoading && worktreeEntries.length === 0 ? (
            <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--gb-muted)]">
              <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
              <span>Worktree を読み込み中...</span>
            </div>
          ) : worktreeEntries.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">Worktree なし</div>
          ) : (
            worktreeEntries.map((entry) => {
              const protectedEntry = isWorktreeProtected(entry);
              const guardReason = getWorktreeDeleteGuardReason(entry);
              const badges = getWorktreeStatusBadges(entry);
              const isConfirmingDelete =
                !protectedEntry && confirmDeleteWorktreePath === entry.path;
              const fallbackRef = grouped.worktrees.find((r) => r.name === entry.path);
              const displayLabel = entry.branch || entry.name;
              const fullTooltip = `${entry.name}${entry.branch ? ` [${entry.branch}]` : ""} — ${entry.path}${guardReason ? ` (${guardReason})` : ""}`;

              return (
                <div key={entry.path} className="min-w-0 space-y-1">
                  <div
                    className={`flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-1 text-xs transition-colors ${
                      entry.is_current
                        ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-teal)]/40"
                        : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70 hover:text-[var(--gb-fg)]"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (!entry.is_current && !entry.is_prunable && onSwitchWorktree) {
                          void onSwitchWorktree(entry.path);
                        } else if (fallbackRef) {
                          onSelectRef(fallbackRef);
                        }
                      }}
                      title={fullTooltip}
                      className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden text-left"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Folder className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                          {displayLabel}
                        </span>
                      </span>
                      {badges.length > 0 && (
                        <span className="flex min-w-0 flex-wrap items-center gap-1 pl-4">
                          {badges.map((badge) => (
                            <span
                              key={badge.key}
                              title={badge.tooltip}
                              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1 py-0.2 font-mono text-[9.5px] text-[var(--gb-muted)]"
                            >
                              {badge.label}
                            </span>
                          ))}
                        </span>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {!entry.is_current && !entry.is_prunable && (
                        <button
                          type="button"
                          onClick={() => {
                            if (onSwitchWorktree) {
                              void onSwitchWorktree(entry.path);
                            } else if (fallbackRef) {
                              onSelectRef(fallbackRef);
                            }
                          }}
                          title={`ワークツリーへ切り替え: ${entry.path}`}
                          className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--gb-muted)] hover:border-[var(--gb-teal)] hover:text-[var(--gb-fg)]"
                        >
                          切替
                        </button>
                      )}

                      {onRemoveWorktree &&
                        (protectedEntry ? (
                          <button
                            type="button"
                            disabled
                            title={guardReason ?? "削除不可"}
                            aria-label={`削除不可: ${guardReason ?? entry.name}`}
                            className="cursor-not-allowed rounded border border-[var(--gb-border)]/50 bg-[var(--gb-bg)]/50 p-1 text-[var(--gb-muted)]/50"
                          >
                            <Lock className="h-3 w-3" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={mutationBusy}
                            onClick={() => {
                              setDeleteWorktreeBranch(false);
                              setConfirmDeleteWorktreePath(isConfirmingDelete ? null : entry.path);
                            }}
                            aria-label={`Worktree 削除 ${entry.name}`}
                            title={
                              entry.is_dirty
                                ? "Dirty 状態のため強制確認ステップを開きます"
                                : `${entry.name} を削除`
                            }
                            className="rounded p-1 text-[var(--gb-muted)] opacity-75 hover:bg-[var(--gb-error)]/15 hover:text-[var(--gb-error)] hover:opacity-100 disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        ))}
                    </div>
                  </div>

                  {isConfirmingDelete && onRemoveWorktree && (
                    <div className="space-y-1 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1.5 text-[10.5px]">
                      <div className="text-[var(--gb-fg)]">
                        {entry.is_dirty
                          ? "Dirty (未コミット変更あり): 強制削除しますか？"
                          : `${entry.name} を削除しますか？`}
                      </div>
                      {entry.branch && (
                        <label className="flex items-center gap-1.5 text-[10px] text-[var(--gb-muted)]">
                          <input
                            type="checkbox"
                            checked={deleteWorktreeBranch}
                            onChange={(e) => setDeleteWorktreeBranch(e.target.checked)}
                            className="accent-[var(--gb-primary)]"
                          />
                          <span className="truncate">ブランチ ({entry.branch}) も削除</span>
                        </label>
                      )}
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={mutationBusy}
                          onClick={async () => {
                            const ok = await onRemoveWorktree(
                              entry.path,
                              entry.is_dirty,
                              deleteWorktreeBranch,
                            );
                            if (ok !== false) {
                              setConfirmDeleteWorktreePath(null);
                            }
                          }}
                          className="rounded bg-[var(--gb-error)] px-1.5 py-0.5 font-medium text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {entry.is_dirty ? "強制削除" : "削除"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteWorktreePath(null)}
                          className="rounded px-1.5 py-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </SectionBlock>
      </div>
    </aside>
  );
});
