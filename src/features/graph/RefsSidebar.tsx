import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  FileDiff,
  Folder,
  GitPullRequest,
  Monitor,
  Tag,
} from "lucide-react";
import type { ReactNode } from "react";
import type { RefItem } from "../../generated/bindings";
import { getLaneColor, groupRefsByKind } from "./graphLayout";
import type { PrIssueItem, SidebarSectionKey } from "./types";

interface RefsSidebarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  refs: RefItem[];
  isDirty: boolean;
  selectedCommitOid: string | null;
  activeRefName: string | null;
  commitLaneByOid: Record<string, number>;
  prIssues: PrIssueItem[];
  collapsedSections: Record<SidebarSectionKey, boolean>;
  onToggleSection: (section: SidebarSectionKey) => void;
  onSelectRef: (refItem: RefItem) => void;
  onOpenWorkingTreeDiff: () => void;
}

interface SectionBlockProps {
  sectionKey: SidebarSectionKey;
  title: string;
  count?: number;
  icon: ReactNode;
  collapsed: boolean;
  onToggle: (section: SidebarSectionKey) => void;
  children: ReactNode;
}

function SectionBlock({
  sectionKey,
  title,
  count,
  icon,
  collapsed,
  onToggle,
  children,
}: SectionBlockProps) {
  return (
    <div className="border-b border-[var(--gb-border)]/40 py-2 last:border-b-0">
      <button
        type="button"
        onClick={() => onToggle(sectionKey)}
        className="flex w-full items-center justify-between px-3 py-1 text-[11px] font-semibold tracking-wider text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
        aria-expanded={!collapsed}
      >
        <span className="flex items-center gap-1.5">
          {icon}
          <span>
            {title}
            {count !== undefined ? ` (${count})` : ""}
          </span>
        </span>
        {collapsed ? (
          <ChevronRight className="h-3 w-3 opacity-70" />
        ) : (
          <ChevronDown className="h-3 w-3 opacity-70" />
        )}
      </button>
      {!collapsed && <div className="mt-1 space-y-0.5 px-2">{children}</div>}
    </div>
  );
}

export function RefsSidebar({
  sidebarOpen,
  onToggleSidebar,
  refs,
  isDirty,
  selectedCommitOid,
  activeRefName,
  commitLaneByOid,
  prIssues,
  collapsedSections,
  onToggleSection,
  onSelectRef,
  onOpenWorkingTreeDiff,
}: RefsSidebarProps) {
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

  const grouped = groupRefsByKind(refs);

  const resolveRefColor = (refItem: RefItem): string => {
    const lane = refItem.lane_hint ?? commitLaneByOid[refItem.target_oid] ?? 0;
    return getLaneColor(lane);
  };

  const renderRefButton = (refItem: RefItem, iconNode: ReactNode) => {
    const isActive =
      activeRefName === refItem.name ||
      (activeRefName === null && refItem.is_head && selectedCommitOid === refItem.target_oid);

    return (
      <button
        key={refItem.name}
        type="button"
        onClick={() => onSelectRef(refItem)}
        title={`${refItem.name} → ${refItem.target_oid.slice(0, 7)}`}
        className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors ${
          isActive
            ? "bg-[var(--gb-elevated)] text-[var(--gb-fg)] ring-1 ring-[var(--gb-border)]"
            : "text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70 hover:text-[var(--gb-fg)]"
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {iconNode}
          <span className="truncate font-mono text-[11.5px]">{refItem.short_name}</span>
        </span>
        {refItem.is_head && (
          <span className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--gb-muted)]">
            HEAD
          </span>
        )}
      </button>
    );
  };

  return (
    <aside
      aria-label="REPOS & REFS"
      className="flex w-56 shrink-0 flex-col border-r border-[var(--gb-border)] bg-[var(--gb-surface)]"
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
        >
          {grouped.local.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">ブランチなし</div>
          ) : (
            grouped.local.map((refItem) =>
              renderRefButton(
                refItem,
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: resolveRefColor(refItem) }}
                />,
              ),
            )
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
            grouped.remote.map((refItem) =>
              renderRefButton(
                refItem,
                <span className="h-2 w-2 shrink-0 rotate-45 border border-[var(--gb-muted)]/70" />,
              ),
            )
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="pr_issues"
          title="PR & ISSUES"
          count={prIssues.length === 0 ? 0 : undefined}
          icon={<GitPullRequest className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.pr_issues}
          onToggle={onToggleSection}
        >
          {prIssues.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">
              未接続（Phase 2 で gh 連携）
            </div>
          ) : (
            prIssues.map((item) => {
              const matchedBranch = item.branch
                ? grouped.local.find((r) => r.short_name === item.branch)
                : undefined;
              return (
                <button
                  key={item.number}
                  type="button"
                  onClick={() => {
                    if (matchedBranch) onSelectRef(matchedBranch);
                  }}
                  disabled={!matchedBranch}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-[var(--gb-fg)]/85 hover:bg-[var(--gb-elevated)]/70 disabled:cursor-default disabled:opacity-75"
                >
                  <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--gb-muted)]" />
                  <span className="truncate">
                    <span className="font-mono text-[var(--gb-muted)]">#{item.number}</span>{" "}
                    {item.title}
                  </span>
                </button>
              );
            })
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="tags"
          title="TAGS"
          icon={<Tag className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.tags}
          onToggle={onToggleSection}
        >
          {grouped.tags.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">タグなし</div>
          ) : (
            grouped.tags.map((refItem) =>
              renderRefButton(
                refItem,
                <Tag className="h-3 w-3 shrink-0 text-[var(--gb-amber)]/80" />,
              ),
            )
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="stashes"
          title="STASHES"
          count={grouped.stashes.length}
          icon={<Archive className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.stashes}
          onToggle={onToggleSection}
        >
          {grouped.stashes.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">スタッシュなし</div>
          ) : (
            grouped.stashes.map((refItem) =>
              renderRefButton(
                refItem,
                <Archive className="h-3 w-3 shrink-0 text-[var(--gb-purple)]" />,
              ),
            )
          )}
        </SectionBlock>

        <SectionBlock
          sectionKey="worktrees"
          title="WORKTREES"
          count={grouped.worktrees.length}
          icon={<Folder className="h-3.5 w-3.5" />}
          collapsed={collapsedSections.worktrees}
          onToggle={onToggleSection}
        >
          {grouped.worktrees.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-[var(--gb-muted)]">Worktree なし</div>
          ) : (
            grouped.worktrees.map((refItem) =>
              renderRefButton(
                refItem,
                <Folder className="h-3 w-3 shrink-0 text-[var(--gb-teal)]" />,
              ),
            )
          )}
        </SectionBlock>
      </div>
    </aside>
  );
}
