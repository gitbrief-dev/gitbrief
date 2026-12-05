import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Cloud,
  Eraser,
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
  Search,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, memo, type ReactNode, useEffect, useMemo, useState } from "react";
import type { RefItem, WorktreeStatusEntry } from "../../generated/bindings";
import {
  formatRelativeTime,
  getLaneColor,
  groupRefsByKind,
  matchesPrIssueFilter,
  matchesRefFilter,
  matchesWorktreeFilter,
  parseStashIndex,
  sortIssues,
  sortLocalBranches,
  sortPullRequests,
  sortRemoteBranches,
  sortStashes,
  sortTags,
  sortWorktrees,
} from "./graphLayout";
import type { PrIssueItem, RepoCleanupTab, SidebarSectionKey } from "./types";
import {
  fallbackWorktreesFromRefs,
  getWorktreeDeleteGuardReason,
  getWorktreeStatusBadges,
  isWorktreeProtected,
} from "./worktreeModel";

export const REFS_SECTION_INITIAL_LIMIT = 6;
export const REFS_SECTION_PAGE_STEP = 12;

type PagedSectionKey = "local" | "worktrees" | "pull_requests" | "issues" | "remote" | "tags";

/**
 * Limits initially mounted rows in a sidebar section while pinning active/HEAD entries at the top.
 */
export function sliceVisibleItems<T>(
  items: readonly T[],
  limit: number,
  isPinned: (item: T) => boolean,
  getKey: (item: T) => string,
): { visible: T[]; hiddenCount: number } {
  if (items.length <= limit) {
    return { visible: [...items], hiddenCount: 0 };
  }
  const headSlice = items.slice(0, limit);
  const included = new Set(headSlice.map(getKey));
  const pinned: T[] = [];
  for (let i = limit; i < items.length; i += 1) {
    const item = items[i];
    const key = getKey(item);
    if (isPinned(item) && !included.has(key)) {
      pinned.push(item);
      included.add(key);
    }
  }
  const visible = pinned.length > 0 ? [...pinned, ...headSlice] : headSlice;
  return {
    visible,
    hiddenCount: Math.max(0, items.length - visible.length),
  };
}

/**
 * Limits initially mounted ref rows in large repositories while keeping HEAD and the
 * currently selected ref always visible so sidebar DOM stays small without losing access.
 */
export function sliceVisibleRefs(
  items: readonly RefItem[],
  limit: number,
  activeRefName: string | null,
): { visible: RefItem[]; hiddenCount: number } {
  return sliceVisibleItems(
    items,
    limit,
    (item) => item.is_head || item.name === activeRefName,
    (item) => item.name,
  );
}

export interface RefsSidebarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  refs: RefItem[];
  isDirty: boolean;
  selectedCommitOid: string | null;
  activeRefName: string | null;
  commitLaneByOid: Record<string, number>;
  commitTimeByOid?: Record<string, string>;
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
  onOpenRepoCleanup?: (initialTab?: RepoCleanupTab) => void;
  initialFilterQuery?: string;
  mutationBusy?: boolean;
}

interface SectionBlockProps {
  sectionKey: SidebarSectionKey;
  title: string;
  count?: number;
  filteredCount?: number;
  icon: ReactNode;
  collapsed: boolean;
  muted?: boolean;
  onToggle: (section: SidebarSectionKey) => void;
  headerAction?: ReactNode;
  children: ReactNode;
}

function SectionBlock({
  sectionKey,
  title,
  count,
  filteredCount,
  icon,
  collapsed,
  muted = false,
  onToggle,
  headerAction,
  children,
}: SectionBlockProps) {
  const countBadgeText =
    filteredCount !== undefined && count !== undefined && filteredCount !== count
      ? `${filteredCount}/${count}`
      : count !== undefined
        ? String(count)
        : null;

  return (
    <div
      data-testid={`sidebar-section-${sectionKey}`}
      className={`border-b border-[var(--gb-border)]/40 py-1.5 last:border-b-0 ${
        muted ? "opacity-65 transition-opacity hover:opacity-100" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-1 pr-2">
        <button
          type="button"
          onClick={() => onToggle(sectionKey)}
          className="flex min-w-0 flex-1 items-center justify-between gap-1.5 px-2.5 py-1 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
          aria-expanded={!collapsed}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            {collapsed ? (
              <ChevronRight className="h-3 w-3 shrink-0 opacity-70" />
            ) : (
              <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
            )}
            {icon}
            <span className="truncate">{title}</span>
          </span>
          {countBadgeText !== null && (
            <span
              data-testid={`sidebar-count-${sectionKey}`}
              className="shrink-0 rounded-full border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/80 px-1.5 py-0.2 font-mono text-[10px] font-medium text-[var(--gb-muted)]"
            >
              {countBadgeText}
            </span>
          )}
        </button>
        {headerAction && <div className="shrink-0">{headerAction}</div>}
      </div>
      {!collapsed && <div className="mt-1 space-y-0.5 px-2">{children}</div>}
    </div>
  );
}

const DEFAULT_SECTION_LIMITS: Record<PagedSectionKey, number> = {
  local: REFS_SECTION_INITIAL_LIMIT,
  worktrees: REFS_SECTION_INITIAL_LIMIT,
  pull_requests: REFS_SECTION_INITIAL_LIMIT,
  issues: REFS_SECTION_INITIAL_LIMIT,
  remote: REFS_SECTION_INITIAL_LIMIT,
  tags: REFS_SECTION_INITIAL_LIMIT,
};

export const RefsSidebar = memo(function RefsSidebar({
  sidebarOpen,
  onToggleSidebar,
  refs,
  isDirty,
  selectedCommitOid,
  activeRefName,
  commitLaneByOid,
  commitTimeByOid,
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
  onOpenRepoCleanup,
  initialFilterQuery = "",
  mutationBusy = false,
}: RefsSidebarProps) {
  const [filterQuery, setFilterQuery] = useState(initialFilterQuery);
  const [confirmDeleteBranch, setConfirmDeleteBranch] = useState<string | null>(null);
  const [confirmDropStash, setConfirmDropStash] = useState<number | null>(null);
  const [confirmDeleteWorktreePath, setConfirmDeleteWorktreePath] = useState<string | null>(null);
  const [deleteWorktreeBranch, setDeleteWorktreeBranch] = useState(false);
  const [stashFormOpen, setStashFormOpen] = useState(false);
  const [stashMessage, setStashMessage] = useState("");
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(true);
  const [sectionLimits, setSectionLimits] =
    useState<Record<PagedSectionKey, number>>(DEFAULT_SECTION_LIMITS);

  // Reset expanded windows when refs array changes (repo switch / refresh) to keep DOM bounded.
  useEffect(() => {
    void refs;
    setSectionLimits(DEFAULT_SECTION_LIMITS);
  }, [refs]);

  // Collapse a section's pagination back to initial size when user collapses that section.
  useEffect(() => {
    setSectionLimits((prev) => {
      const next: Record<PagedSectionKey, number> = {
        local: collapsedSections.local ? REFS_SECTION_INITIAL_LIMIT : prev.local,
        worktrees: collapsedSections.worktrees ? REFS_SECTION_INITIAL_LIMIT : prev.worktrees,
        pull_requests: collapsedSections.pull_requests
          ? REFS_SECTION_INITIAL_LIMIT
          : prev.pull_requests,
        issues: collapsedSections.issues ? REFS_SECTION_INITIAL_LIMIT : prev.issues,
        remote: collapsedSections.remote ? REFS_SECTION_INITIAL_LIMIT : prev.remote,
        tags: collapsedSections.tags ? REFS_SECTION_INITIAL_LIMIT : prev.tags,
      };
      if (
        next.local === prev.local &&
        next.worktrees === prev.worktrees &&
        next.pull_requests === prev.pull_requests &&
        next.issues === prev.issues &&
        next.remote === prev.remote &&
        next.tags === prev.tags
      ) {
        return prev;
      }
      return next;
    });
  }, [
    collapsedSections.local,
    collapsedSections.worktrees,
    collapsedSections.pull_requests,
    collapsedSections.issues,
    collapsedSections.remote,
    collapsedSections.tags,
  ]);

  const grouped = useMemo(() => groupRefsByKind(refs), [refs]);

  const sortedLocal = useMemo(
    () => sortLocalBranches(grouped.local, commitTimeByOid),
    [grouped.local, commitTimeByOid],
  );
  const sortedRemote = useMemo(
    () => sortRemoteBranches(grouped.remote, commitTimeByOid),
    [grouped.remote, commitTimeByOid],
  );
  const sortedTags = useMemo(
    () => sortTags(grouped.tags, commitTimeByOid),
    [grouped.tags, commitTimeByOid],
  );
  const sortedStashes = useMemo(
    () => sortStashes(grouped.stashes, commitTimeByOid),
    [grouped.stashes, commitTimeByOid],
  );

  const rawWorktreeEntries = useMemo(
    () => worktrees ?? fallbackWorktreesFromRefs(grouped.worktrees),
    [worktrees, grouped.worktrees],
  );
  const sortedWorktrees = useMemo(
    () => sortWorktrees(rawWorktreeEntries, refs, commitTimeByOid),
    [rawWorktreeEntries, refs, commitTimeByOid],
  );

  const headBranchName = useMemo(
    () => sortedLocal.find((r) => r.is_head)?.short_name ?? null,
    [sortedLocal],
  );
  const localBranchNames = useMemo(
    () => new Set(sortedLocal.map((r) => r.short_name)),
    [sortedLocal],
  );
  const worktreeBranchNames = useMemo(() => {
    const names = new Set<string>();
    for (const wt of sortedWorktrees) {
      if (wt.branch) names.add(wt.branch);
    }
    return names;
  }, [sortedWorktrees]);

  const { pullRequests: sortedPullRequests, issuesResult: sortedIssuesResult } = useMemo(() => {
    const rawPrs: PrIssueItem[] = [];
    const rawIssues: PrIssueItem[] = [];
    for (const item of prIssues) {
      if (item.kind === "issue") {
        rawIssues.push(item);
      } else {
        rawPrs.push(item);
      }
    }
    const pullRequests = sortPullRequests(rawPrs, {
      headBranch: headBranchName,
      localBranchNames,
      worktreeBranchNames,
    });
    const issuesResult = sortIssues(rawIssues, {
      headBranch: headBranchName,
      localBranchNames,
      worktreeBranchNames,
      openPrs: pullRequests,
    });
    return { pullRequests, issuesResult };
  }, [prIssues, headBranchName, localBranchNames, worktreeBranchNames]);

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const isFiltering = normalizedFilter.length > 0;

  const filteredLocal = useMemo(
    () =>
      isFiltering ? sortedLocal.filter((r) => matchesRefFilter(r, normalizedFilter)) : sortedLocal,
    [sortedLocal, isFiltering, normalizedFilter],
  );
  const filteredWorktrees = useMemo(
    () =>
      isFiltering
        ? sortedWorktrees.filter((w) => matchesWorktreeFilter(w, normalizedFilter))
        : sortedWorktrees,
    [sortedWorktrees, isFiltering, normalizedFilter],
  );
  const filteredPullRequests = useMemo(
    () =>
      isFiltering
        ? sortedPullRequests.filter((p) => matchesPrIssueFilter(p, normalizedFilter))
        : sortedPullRequests,
    [sortedPullRequests, isFiltering, normalizedFilter],
  );
  const filteredIssues = useMemo(
    () =>
      isFiltering
        ? sortedIssuesResult.items.filter((i) => matchesPrIssueFilter(i, normalizedFilter))
        : sortedIssuesResult.items,
    [sortedIssuesResult.items, isFiltering, normalizedFilter],
  );
  const filteredStashes = useMemo(
    () =>
      isFiltering
        ? sortedStashes.filter((s) => matchesRefFilter(s, normalizedFilter))
        : sortedStashes,
    [sortedStashes, isFiltering, normalizedFilter],
  );
  const filteredRemote = useMemo(
    () =>
      isFiltering
        ? sortedRemote.filter((r) => matchesRefFilter(r, normalizedFilter))
        : sortedRemote,
    [sortedRemote, isFiltering, normalizedFilter],
  );
  const filteredTags = useMemo(
    () =>
      isFiltering ? sortedTags.filter((t) => matchesRefFilter(t, normalizedFilter)) : sortedTags,
    [sortedTags, isFiltering, normalizedFilter],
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

  const localSlice = sliceVisibleRefs(filteredLocal, sectionLimits.local, activeRefName);
  const worktreeSlice = sliceVisibleItems(
    filteredWorktrees,
    sectionLimits.worktrees,
    (w) => w.is_current,
    (w) => w.path,
  );
  const prSlice = sliceVisibleItems(
    filteredPullRequests,
    sectionLimits.pull_requests,
    (p) => Boolean(headBranchName && p.branch === headBranchName),
    (p) => `pr-${p.number}`,
  );
  const issueSlice = sliceVisibleItems(
    filteredIssues,
    sectionLimits.issues,
    () => false,
    (i) => `issue-${i.number}`,
  );
  const remoteSlice = sliceVisibleRefs(filteredRemote, sectionLimits.remote, activeRefName);
  const tagSlice = sliceVisibleRefs(filteredTags, sectionLimits.tags, activeRefName);

  const totalFilteredMatches =
    filteredLocal.length +
    filteredWorktrees.length +
    filteredPullRequests.length +
    filteredIssues.length +
    filteredStashes.length +
    filteredRemote.length +
    filteredTags.length;

  const isSectionCollapsed = (key: SidebarSectionKey, matchCount: number): boolean => {
    if (isFiltering && matchCount > 0) return false;
    return collapsedSections[key];
  };

  const renderPaginationControls = (key: PagedSectionKey, hiddenCount: number) => {
    const isExpanded = sectionLimits[key] > REFS_SECTION_INITIAL_LIMIT;
    if (hiddenCount <= 0 && !isExpanded) return null;
    const step = Math.min(hiddenCount, REFS_SECTION_PAGE_STEP);
    const moreLabel =
      hiddenCount <= REFS_SECTION_PAGE_STEP
        ? `+ 残り ${hiddenCount} 件を表示`
        : `+${step} 件を表示（残り ${hiddenCount} 件）`;

    return (
      <div className="mt-1 flex items-center gap-1">
        {hiddenCount > 0 && (
          <button
            type="button"
            data-testid={`refs-show-more-${key}`}
            onClick={() =>
              setSectionLimits((prev) => ({
                ...prev,
                [key]: prev[key] + REFS_SECTION_PAGE_STEP,
              }))
            }
            className="min-w-0 flex-1 rounded border border-[var(--gb-border)]/70 bg-[var(--gb-bg)]/70 px-2 py-1 text-center font-mono text-[10.5px] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-primary)]/60 hover:text-[var(--gb-fg)]"
          >
            {moreLabel}
          </button>
        )}
        {isExpanded && (
          <button
            type="button"
            data-testid={`refs-collapse-${key}`}
            onClick={() =>
              setSectionLimits((prev) => ({
                ...prev,
                [key]: REFS_SECTION_INITIAL_LIMIT,
              }))
            }
            className="shrink-0 rounded border border-[var(--gb-border)]/60 bg-[var(--gb-bg)]/50 px-2 py-1 text-[10px] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-border)] hover:text-[var(--gb-fg)]"
          >
            折りたたむ
          </button>
        )}
      </div>
    );
  };

  const resolveRefColor = (refItem: RefItem): string => {
    const lane = refItem.lane_hint ?? commitLaneByOid[refItem.target_oid] ?? 0;
    return getLaneColor(lane);
  };

  const buildRefTooltip = (refItem: RefItem): string => {
    const iso = refItem.committed_at ?? commitTimeByOid?.[refItem.target_oid];
    const rel = iso ? ` · ${formatRelativeTime(iso)}` : "";
    const gone = refItem.upstream_gone ? " · upstream gone" : "";
    return `${refItem.short_name} (${refItem.name}) → ${refItem.target_oid.slice(0, 7)}${rel}${gone}`;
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
          className={`group relative flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-xs transition-colors ${
            isActive
              ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]"
              : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70 hover:text-[var(--gb-fg)]"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectRef(refItem)}
            title={buildRefTooltip(refItem)}
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden py-0.5 text-left"
          >
            {iconNode}
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
              {refItem.short_name}
            </span>
          </button>

          {refItem.is_head ? (
            <span className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--gb-muted)]">
              HEAD
            </span>
          ) : (
            <>
              {refItem.upstream_gone && (
                <span
                  title="リモート追跡ブランチが削除済み (gone)"
                  className="shrink-0 rounded border border-[var(--gb-amber)]/35 bg-[var(--gb-amber)]/10 px-1 py-0.2 font-mono text-[9px] text-[var(--gb-amber)] group-hover:opacity-0"
                >
                  gone
                </span>
              )}
              {(onCheckoutRef || (allowDelete && onDeleteBranch)) && (
                <div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1 rounded bg-[var(--gb-elevated)]/95 pl-1 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                  {onCheckoutRef && (
                    <button
                      type="button"
                      disabled={mutationBusy}
                      onClick={() => void onCheckoutRef(checkoutTarget)}
                      aria-label={`チェックアウト ${refItem.short_name}`}
                      title={`${refItem.short_name} をチェックアウト`}
                      className="rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/90 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-fg)] hover:border-[var(--gb-primary)] disabled:opacity-40"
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
                      className="rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-error)]/15 hover:text-[var(--gb-error)] disabled:opacity-40"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
            </>
          )}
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

  const renderPullRequestsBody = () => {
    if (prIssuesLoading) {
      return (
        <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
          <span>PR / Issue を読み込み中...</span>
        </div>
      );
    }

    if (sortedPullRequests.length === 0) {
      if (ghAvailable === false || prIssuesError) {
        return (
          <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
            {prIssuesError || "gh CLI 未接続・GitHub リモートなし"}
          </div>
        );
      }
      return (
        <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          0件 (オープン中の PR なし)
        </div>
      );
    }

    return (
      <>
        {prSlice.visible.map((item) => {
          const isHeadMatch = Boolean(headBranchName && item.branch === headBranchName);
          const matchedLocalBranch = item.branch
            ? sortedLocal.find((r) => r.short_name === item.branch)
            : undefined;
          const matchedWorktree =
            !matchedLocalBranch && item.branch && worktreeBranchNames.has(item.branch);

          return (
            <div
              key={`pr-${item.number}`}
              className={`group flex min-w-0 items-start gap-1 rounded-md transition-colors ${
                isHeadMatch
                  ? "bg-[var(--gb-elevated)]/80 ring-1 ring-[var(--gb-teal)]/35"
                  : "hover:bg-[var(--gb-elevated)]/70"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelectPrIssue?.(item)}
                title={`#${item.number} ${item.title}${item.branch ? ` [${item.branch}]` : ""}${item.baseRef ? ` (base: ${item.baseRef})` : ""}`}
                className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden px-2 py-1 text-left text-xs text-[var(--gb-fg)]/90 hover:text-[var(--gb-fg)]"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <GitPullRequest
                    className={`h-3.5 w-3.5 shrink-0 ${
                      isHeadMatch || matchedLocalBranch || matchedWorktree
                        ? "text-[var(--gb-teal)]"
                        : "text-[var(--gb-primary)]"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-mono text-[var(--gb-muted)]">#{item.number}</span>{" "}
                    {item.title}
                  </span>
                </div>

                {(matchedLocalBranch || matchedWorktree || item.branch || item.baseRef) && (
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 overflow-hidden pl-5 font-mono text-[10px] text-[var(--gb-muted)]">
                    {isHeadMatch && (
                      <span className="shrink-0 rounded border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/20 px-1 py-0.2 font-semibold text-[var(--gb-teal)]">
                        HEAD
                      </span>
                    )}
                    {matchedLocalBranch && (
                      <span
                        title={matchedLocalBranch.short_name}
                        className="max-w-full truncate rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/15 px-1 py-0.2 text-[var(--gb-teal)]"
                      >
                        一致: {matchedLocalBranch.short_name}
                      </span>
                    )}
                    {!matchedLocalBranch && matchedWorktree && item.branch && (
                      <span
                        title={item.branch}
                        className="max-w-full truncate rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-teal)]/15 px-1 py-0.2 text-[var(--gb-teal)]"
                      >
                        WT: {item.branch}
                      </span>
                    )}
                    {!matchedLocalBranch && !matchedWorktree && item.branch && (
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
                  className="mt-1 mr-1 shrink-0 rounded p-1 text-[var(--gb-muted)] opacity-60 transition-opacity hover:bg-[var(--gb-bg)] hover:text-[var(--gb-fg)] group-hover:opacity-100"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          );
        })}
        {renderPaginationControls("pull_requests", prSlice.hiddenCount)}
      </>
    );
  };

  const renderIssuesBody = () => {
    if (prIssuesLoading) {
      return (
        <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
          <span>PR / Issue を読み込み中...</span>
        </div>
      );
    }

    if (sortedIssuesResult.items.length === 0) {
      if (ghAvailable === false || prIssuesError) {
        return (
          <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
            {prIssuesError || "gh CLI 未接続・GitHub リモートなし"}
          </div>
        );
      }
      return (
        <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
          0件 (オープン中の Issue なし)
        </div>
      );
    }

    return (
      <>
        {issueSlice.visible.map((item) => {
          const linkedLabel = sortedIssuesResult.linkLabelByNumber.get(item.number);

          return (
            <div
              key={`issue-${item.number}`}
              className="group flex min-w-0 items-start gap-1 rounded-md hover:bg-[var(--gb-elevated)]/70"
            >
              <button
                type="button"
                onClick={() => onSelectPrIssue?.(item)}
                title={`#${item.number} ${item.title}${linkedLabel ? ` (${linkedLabel})` : ""}`}
                className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden px-2 py-1 text-left text-xs text-[var(--gb-fg)]/90 hover:text-[var(--gb-fg)]"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <CircleDot className="h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-mono text-[var(--gb-muted)]">#{item.number}</span>{" "}
                    {item.title}
                  </span>
                </div>

                {linkedLabel && (
                  <div className="flex min-w-0 max-w-full items-center gap-1 overflow-hidden pl-5 font-mono text-[10px]">
                    <span
                      title={linkedLabel}
                      className="max-w-full truncate rounded border border-[var(--gb-success)]/35 bg-[var(--gb-success)]/12 px-1 py-0.2 text-[var(--gb-success)]"
                    >
                      紐づき: {linkedLabel}
                    </span>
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
                  className="mt-1 mr-1 shrink-0 rounded p-1 text-[var(--gb-muted)] opacity-60 transition-opacity hover:bg-[var(--gb-bg)] hover:text-[var(--gb-fg)] group-hover:opacity-100"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          );
        })}
        {renderPaginationControls("issues", issueSlice.hiddenCount)}
      </>
    );
  };

  const handleOpenCleanup = (tab: RepoCleanupTab) => {
    if (onOpenRepoCleanup) {
      onOpenRepoCleanup(tab);
    } else {
      onOpenWorktreeCleanup?.();
    }
  };

  const hasCleanupEntry = Boolean(onOpenRepoCleanup || onOpenWorktreeCleanup);

  return (
    <aside
      aria-label="REPOS & REFS"
      className="flex w-64 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]"
    >
      {/* Header with Repo Cleanup entry & collapse button */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--gb-border)] px-3 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)]">
        <span className="truncate">REPOS &amp; REFS</span>
        <div className="flex shrink-0 items-center gap-1">
          {hasCleanupEntry && (
            <button
              type="button"
              data-testid="sidebar-cleanup-btn"
              onClick={() => handleOpenCleanup("branches")}
              aria-label="リポジトリ整理 / Cleanup"
              title="不要なブランチ・リモート参照・Worktree・Stash をまとめて整理"
              className="flex items-center gap-1 rounded border border-[var(--gb-border)]/80 bg-[var(--gb-elevated)] px-1.5 py-0.5 text-[10.5px] font-medium tracking-normal text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-teal)] hover:text-[var(--gb-teal)]"
            >
              <Eraser className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />
              <span>整理</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleSidebar}
            className="rounded p-1 hover:bg-[var(--gb-elevated)] hover:text-[var(--gb-fg)]"
            aria-label="サイドバーを閉じる"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Quick Filter Input */}
      <div className="shrink-0 border-b border-[var(--gb-border)]/60 px-2 py-1.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--gb-muted)]" />
          <input
            type="search"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            data-testid="sidebar-quick-filter"
            aria-label="ブランチ・PR・Issue を絞り込み"
            placeholder="ブランチ / #PR / Issue を絞り込み..."
            className="w-full rounded-md border border-[var(--gb-border)]/80 bg-[var(--gb-bg)] py-1 pr-6 pl-6.5 text-[11px] text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
          />
          {isFiltering && (
            <button
              type="button"
              onClick={() => setFilterQuery("")}
              aria-label="絞り込みをクリア"
              className="absolute right-1.5 rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto py-1">
        {isDirty && !isFiltering && (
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

        {isFiltering && totalFilteredMatches === 0 && (
          <div
            data-testid="sidebar-filter-empty"
            className="flex flex-col items-center gap-1.5 px-3 py-6 text-center text-[11px] text-[var(--gb-muted)]"
          >
            <span>「{filterQuery}」に一致する項目がありません</span>
            <button
              type="button"
              onClick={() => setFilterQuery("")}
              className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              絞り込みをクリア
            </button>
          </div>
        )}

        {/* 1. LOCAL */}
        {(!isFiltering || filteredLocal.length > 0) && (
          <SectionBlock
            sectionKey="local"
            title="LOCAL"
            count={sortedLocal.length}
            filteredCount={isFiltering ? filteredLocal.length : undefined}
            icon={<Monitor className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("local", filteredLocal.length)}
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
            {filteredLocal.length === 0 ? (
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
                {renderPaginationControls("local", localSlice.hiddenCount)}
              </>
            )}
          </SectionBlock>
        )}

        {/* 2. WORKTREES */}
        {(!isFiltering || filteredWorktrees.length > 0) && (
          <SectionBlock
            sectionKey="worktrees"
            title="WORKTREES"
            count={worktreesLoading && !worktrees ? undefined : sortedWorktrees.length}
            filteredCount={isFiltering ? filteredWorktrees.length : undefined}
            icon={<Folder className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("worktrees", filteredWorktrees.length)}
            muted={!isFiltering && sortedWorktrees.length === 0 && !worktreesLoading}
            onToggle={onToggleSection}
            headerAction={
              hasCleanupEntry ? (
                <button
                  type="button"
                  onClick={() => handleOpenCleanup("worktrees")}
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
            {worktreesLoading && sortedWorktrees.length === 0 ? (
              <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-[var(--gb-muted)]">
                <Loader2 className="h-3 w-3 animate-spin text-[var(--gb-primary)]" />
                <span>Worktree を読み込み中...</span>
              </div>
            ) : filteredWorktrees.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">Worktree なし</div>
            ) : (
              <>
                {worktreeSlice.visible.map((entry) => {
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
                        className={`group relative flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-1 text-xs transition-colors ${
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

                        {protectedEntry ? (
                          onRemoveWorktree && (
                            <button
                              type="button"
                              disabled
                              title={guardReason ?? "削除不可"}
                              aria-label={`削除不可: ${guardReason ?? entry.name}`}
                              className="shrink-0 cursor-not-allowed rounded border border-[var(--gb-border)]/50 bg-[var(--gb-bg)]/50 p-1 text-[var(--gb-muted)]/50"
                            >
                              <Lock className="h-3 w-3" />
                            </button>
                          )
                        ) : (
                          <div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1 rounded bg-[var(--gb-elevated)]/95 pl-1 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
                                className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
                              >
                                切替
                              </button>
                            )}
                            {onRemoveWorktree && (
                              <button
                                type="button"
                                disabled={mutationBusy}
                                onClick={() => {
                                  setDeleteWorktreeBranch(false);
                                  setConfirmDeleteWorktreePath(
                                    isConfirmingDelete ? null : entry.path,
                                  );
                                }}
                                aria-label={`Worktree 削除 ${entry.name}`}
                                title={
                                  entry.is_dirty
                                    ? "Dirty 状態のため強制確認ステップを開きます"
                                    : `${entry.name} を削除`
                                }
                                className="rounded p-1 text-[var(--gb-muted)] hover:bg-[var(--gb-error)]/15 hover:text-[var(--gb-error)] disabled:opacity-40"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        )}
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
                })}
                {renderPaginationControls("worktrees", worktreeSlice.hiddenCount)}
              </>
            )}
          </SectionBlock>
        )}

        {/* 3. PULL REQUESTS */}
        {(!isFiltering || filteredPullRequests.length > 0) && (
          <SectionBlock
            sectionKey="pull_requests"
            title="PULL REQUESTS"
            count={prIssuesLoading || prIssuesError ? undefined : sortedPullRequests.length}
            filteredCount={isFiltering ? filteredPullRequests.length : undefined}
            icon={<GitPullRequest className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("pull_requests", filteredPullRequests.length)}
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
            {renderPullRequestsBody()}
          </SectionBlock>
        )}

        {/* 4. ISSUES */}
        {(!isFiltering || filteredIssues.length > 0) && (
          <SectionBlock
            sectionKey="issues"
            title="ISSUES"
            count={prIssuesLoading || prIssuesError ? undefined : sortedIssuesResult.items.length}
            filteredCount={isFiltering ? filteredIssues.length : undefined}
            icon={<CircleDot className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("issues", filteredIssues.length)}
            onToggle={onToggleSection}
          >
            {renderIssuesBody()}
          </SectionBlock>
        )}

        {/* 5. STASHES (muted when 0 items, hidden during filter if 0 matches) */}
        {(!isFiltering || filteredStashes.length > 0) &&
          (sortedStashes.length > 0 || Boolean(onStashSave) || stashFormOpen) && (
            <SectionBlock
              sectionKey="stashes"
              title="STASHES"
              count={sortedStashes.length}
              filteredCount={isFiltering ? filteredStashes.length : undefined}
              icon={<Archive className="h-3.5 w-3.5 shrink-0" />}
              collapsed={isSectionCollapsed("stashes", filteredStashes.length)}
              muted={!isFiltering && sortedStashes.length === 0 && !stashFormOpen}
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

              {filteredStashes.length === 0 ? (
                <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">スタッシュなし</div>
              ) : (
                filteredStashes.map((refItem, idx) => {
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
                        title={buildRefTooltip(refItem)}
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
          )}

        {/* 6. REMOTES (collapsed by default) */}
        {(!isFiltering || filteredRemote.length > 0) && (
          <SectionBlock
            sectionKey="remote"
            title="REMOTES"
            count={sortedRemote.length}
            filteredCount={isFiltering ? filteredRemote.length : undefined}
            icon={<Cloud className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("remote", filteredRemote.length)}
            onToggle={onToggleSection}
          >
            {filteredRemote.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
                リモートブランチなし
              </div>
            ) : (
              <>
                {remoteSlice.visible.map((refItem) =>
                  renderBranchRow(
                    refItem,
                    <span className="h-2 w-2 shrink-0 rotate-45 border border-[var(--gb-muted)]/70" />,
                    false,
                  ),
                )}
                {renderPaginationControls("remote", remoteSlice.hiddenCount)}
              </>
            )}
          </SectionBlock>
        )}

        {/* 7. TAGS (collapsed by default) */}
        {(!isFiltering || filteredTags.length > 0) && (
          <SectionBlock
            sectionKey="tags"
            title="TAGS"
            count={sortedTags.length}
            filteredCount={isFiltering ? filteredTags.length : undefined}
            icon={<Tag className="h-3.5 w-3.5 shrink-0" />}
            collapsed={isSectionCollapsed("tags", filteredTags.length)}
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
            {filteredTags.length === 0 ? (
              <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">タグなし</div>
            ) : (
              <>
                {tagSlice.visible.map((refItem) => {
                  const isActive = activeRefName === refItem.name;
                  return (
                    <div
                      key={refItem.name}
                      className={`group relative flex min-w-0 items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-xs ${
                        isActive
                          ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]"
                          : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => onSelectRef(refItem)}
                        title={buildRefTooltip(refItem)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden py-0.5 text-left"
                      >
                        <Tag className="h-3 w-3 shrink-0 text-[var(--gb-amber)]/80" />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                          {refItem.short_name}
                        </span>
                      </button>
                      {(onCompareTagWithPrevious || onCheckoutRef) && (
                        <div className="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1 rounded bg-[var(--gb-elevated)]/95 pl-1 opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                          {onCompareTagWithPrevious && (
                            <button
                              type="button"
                              onClick={() => onCompareTagWithPrevious(refItem)}
                              aria-label="前回タグから比較"
                              title={`${refItem.short_name} の前回リリースからの変更を比較`}
                              className="rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/90 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-amber)] hover:border-[var(--gb-amber)] hover:bg-[var(--gb-amber)]/15"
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
                              className="shrink-0 rounded border border-[var(--gb-border)]/80 bg-[var(--gb-bg)]/90 px-1.5 py-0.5 text-[10px] font-medium text-[var(--gb-muted)] hover:border-[var(--gb-amber)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                            >
                              Checkout
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {renderPaginationControls("tags", tagSlice.hiddenCount)}
              </>
            )}
          </SectionBlock>
        )}
      </div>
    </aside>
  );
});
