import {
  canDiscardEmptyInlineDraft,
  type InlineReviewMessage,
} from "../features/briefing/briefingModel";
import { type DiffSelectionSide, resolveRowLineNumber } from "../features/diff/diffModel";
import type {
  AiProviderKind,
  CodeAnchor,
  HunkWalkthroughGuide,
  SplitDiffRow,
} from "../generated/bindings";

export interface AnchorThreadState {
  key: string;
  anchor: CodeAnchor;
  diffSide?: DiffSelectionSide;
  sourceLabel: string;
  messages: InlineReviewMessage[];
  sessions: Partial<Record<AiProviderKind, string>>;
  collapsed: boolean;
  draftText: string;
  autoFocusInput?: boolean;
  closed?: boolean;
  fixInstruction?: string;
}

export function anchorKey(anchor: CodeAnchor): string {
  return `${anchor.file_path}:${anchor.start_line}-${anchor.end_line}`;
}

function pruneOrCollapseOthers(
  prev: Record<string, AnchorThreadState>,
  activeKey: string,
): Record<string, AnchorThreadState> {
  const next: Record<string, AnchorThreadState> = {};
  for (const [key, entry] of Object.entries(prev)) {
    if (key === activeKey) continue;
    if (canDiscardEmptyInlineDraft(entry.messages, entry.draftText)) {
      continue;
    }
    next[key] = {
      ...entry,
      collapsed: true,
      autoFocusInput: false,
    };
  }
  return next;
}

/**
 * Enforces the single-active-inline-window policy:
 * - Re-clicking the same open line discards empty drafts or collapses active threads.
 * - Clicking a new/closed/collapsed line discards empty drafts elsewhere and collapses non-empty threads.
 */
export function toggleOrFocusInlineThread(
  prev: Record<string, AnchorThreadState>,
  anchor: CodeAnchor,
  sourceLabel: string,
  options?: { forceOpen?: boolean; fixInstruction?: string; diffSide?: DiffSelectionSide },
): Record<string, AnchorThreadState> {
  const key = anchorKey(anchor);
  const existing = prev[key];

  if (existing && !existing.closed && !existing.collapsed && !options?.forceOpen) {
    if (canDiscardEmptyInlineDraft(existing.messages, existing.draftText)) {
      const next = { ...prev };
      delete next[key];
      return next;
    }
    return {
      ...prev,
      [key]: {
        ...existing,
        collapsed: true,
        autoFocusInput: false,
      },
    };
  }

  const next = pruneOrCollapseOthers(prev, key);
  next[key] = {
    key,
    anchor,
    diffSide: options?.diffSide ?? existing?.diffSide ?? "right",
    sourceLabel: existing?.sourceLabel ?? sourceLabel,
    messages: existing?.messages ?? [],
    sessions: existing?.sessions ?? {},
    collapsed: false,
    closed: false,
    draftText: existing?.draftText ?? "",
    autoFocusInput: true,
    fixInstruction: options?.fixInstruction ?? existing?.fixInstruction,
  };
  return next;
}

export function closeInlineThread(
  prev: Record<string, AnchorThreadState>,
  key: string,
): Record<string, AnchorThreadState> {
  const existing = prev[key];
  if (!existing) return prev;
  if (canDiscardEmptyInlineDraft(existing.messages, existing.draftText)) {
    const next = { ...prev };
    delete next[key];
    return next;
  }
  return {
    ...prev,
    [key]: {
      ...existing,
      collapsed: true,
      closed: true,
      autoFocusInput: false,
    },
  };
}

export function expandInlineThread(
  prev: Record<string, AnchorThreadState>,
  key: string,
): Record<string, AnchorThreadState> {
  const existing = prev[key];
  if (!existing) return prev;
  const next = pruneOrCollapseOthers(prev, key);
  next[key] = {
    ...existing,
    collapsed: false,
    closed: false,
    autoFocusInput: true,
  };
  return next;
}

export function updateInlineThreadDraft(
  prev: Record<string, AnchorThreadState>,
  key: string,
  draftText: string,
): Record<string, AnchorThreadState> {
  const existing = prev[key];
  if (!existing || existing.draftText === draftText) return prev;
  return {
    ...prev,
    [key]: {
      ...existing,
      draftText,
    },
  };
}

/**
 * Resolves the exact rendered row line number (`resolveRowLineNumber(row)`) below which each
 * `HunkWalkthroughGuide` should mount, falling back cleanly if the AI's `end_line` exceeds EOF
 * or skips deleted lines.
 */
export function resolveHunkMountLineNumbers(
  fileRows: readonly SplitDiffRow[],
  hunks: readonly HunkWalkthroughGuide[],
): Map<number, HunkWalkthroughGuide[]> {
  const byLine = new Map<number, HunkWalkthroughGuide[]>();
  if (fileRows.length === 0 || hunks.length === 0) return byLine;

  const renderedLines: number[] = [];
  for (const row of fileRows) {
    const ln = resolveRowLineNumber(row);
    if (ln !== null) {
      renderedLines.push(ln);
    }
  }
  if (renderedLines.length === 0) return byLine;

  for (const hunk of hunks) {
    const target = hunk.anchor.end_line;
    let chosen = renderedLines.find((ln) => ln === target);
    if (chosen === undefined) {
      for (const ln of renderedLines) {
        if (ln <= target) {
          chosen = ln;
        }
      }
    }
    if (chosen === undefined) {
      chosen = renderedLines[0];
    }
    const bucket = byLine.get(chosen) ?? [];
    bucket.push(hunk);
    byLine.set(chosen, bucket);
  }
  return byLine;
}
