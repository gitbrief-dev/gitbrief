import type {
  ChangedModuleSummary,
  CodeAnchor,
  DiffRowKind,
  DiffTarget,
  FileChangeStatus,
  FullFileDiff,
  MinimapMarker,
  MinimapMarkerKind,
  ModuleDiffStream,
  SplitDiffRow,
  TokenSpan,
  WorkingTreeFile,
} from "../../generated/bindings";

export type DiffLayoutMode = "split" | "unified";

export type DiffSelectionSide = "left" | "right";

export type DiffSelectionMode = "none" | "focus" | "range";

export interface LineSelectionState {
  mode: DiffSelectionMode;
  isStart: boolean;
  isEnd: boolean;
}

export type ModuleSelection =
  | { kind: "all" }
  | { kind: "module"; modulePath: string }
  | { kind: "file"; filePath: string };

export const FILE_HEADER_HEIGHT = 36;
export const DIFF_ROW_HEIGHT = 22;
export const COLLAPSED_HUNK_HEIGHT = 28;
export const NOTICE_ROW_HEIGHT = 56;
export const HUNK_CONTEXT_LINES = 3;
export const MIN_COLLAPSE_LINES = 4;

export interface ModuleTreeNode {
  modulePath: string;
  label: string;
  files: FullFileDiff[];
  additions: number;
  deletions: number;
}

export interface FileStatusMeta {
  badge: "M" | "A" | "D" | "R";
  tag: "MOD" | "ADD" | "DEL" | "REN";
  badgeClass: string;
  tagClass: string;
}

export interface SplitRowCells {
  leftLineNo: number | null;
  rightLineNo: number | null;
  leftText: string;
  rightText: string;
  leftTokens: TokenSpan[];
  rightTokens: TokenSpan[];
  isLeftHatched: boolean;
  isRightHatched: boolean;
  leftTone: "neutral" | "delete";
  rightTone: "neutral" | "insert";
}

export type FlattenedDiffItem =
  | {
      kind: "file-header";
      id: string;
      file: FullFileDiff;
      streamRowIndex: number;
    }
  | {
      kind: "split-row";
      id: string;
      file: FullFileDiff;
      row: SplitDiffRow;
      streamRowIndex: number;
      changeBlockIndex: number | null;
    }
  | {
      kind: "unified-row";
      id: string;
      file: FullFileDiff;
      row: SplitDiffRow;
      side: "context" | "delete" | "insert";
      lineNoOld: number | null;
      lineNoNew: number | null;
      marker: " " | "-" | "+";
      text: string;
      tokens: TokenSpan[];
      streamRowIndex: number;
      changeBlockIndex: number | null;
      isLastRowOfSplit: boolean;
    }
  | {
      kind: "collapsed-hunk";
      id: string;
      hunkId: string;
      file: FullFileDiff;
      hiddenCount: number;
      startRowIndex: number;
      endRowIndex: number;
      streamRowIndex: number;
    }
  | {
      kind: "binary-notice";
      id: string;
      file: FullFileDiff;
      streamRowIndex: number;
      changeBlockIndex: number | null;
    }
  | {
      kind: "empty-file-notice";
      id: string;
      file: FullFileDiff;
      streamRowIndex: number;
    };

export interface ChangeBlock {
  /** 1-based index displayed in N / M navigation */
  index: number;
  filePath: string;
  virtualIndex: number;
  startLine: number | null;
  endLine: number | null;
  kind: DiffRowKind | "binary";
  streamRowIndex: number;
}

export interface FlattenedDiffResult {
  items: FlattenedDiffItem[];
  changeBlocks: ChangeBlock[];
  fileStartVirtualIndex: ReadonlyMap<string, number>;
  streamRowToVirtualIndex: Int32Array;
  virtualIndexToStreamRow: Int32Array;
  totalStreamRows: number;
  hiddenLineCount: number;
}

export interface FlattenOptions {
  layoutMode: DiffLayoutMode;
  hunkOnly?: boolean;
  expandedHunkIds?: ReadonlySet<string>;
}

export interface MinimapBar {
  id: string;
  topPct: number;
  heightPct: number;
  kind: MinimapMarkerKind;
  filePath: string;
  rowOffset: number;
}

/**
 * Returns visual badge and header tag metadata for a Git file status.
 */
export function canPreviewMarkdown(file: FullFileDiff): boolean {
  return !file.is_binary && /\.(md|markdown)$/i.test(file.path);
}

export function getFileStatusMeta(status: FileChangeStatus): FileStatusMeta {
  switch (status) {
    case "added":
      return {
        badge: "A",
        tag: "ADD",
        badgeClass: "border-emerald-500/40 bg-emerald-500/15 text-emerald-400",
        tagClass: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
      };
    case "deleted":
      return {
        badge: "D",
        tag: "DEL",
        badgeClass: "border-red-500/40 bg-red-500/15 text-red-400",
        tagClass: "border-red-500/40 bg-red-500/15 text-red-300",
      };
    case "renamed":
      return {
        badge: "R",
        tag: "REN",
        badgeClass: "border-blue-500/40 bg-blue-500/15 text-blue-400",
        tagClass: "border-blue-500/40 bg-blue-500/15 text-blue-300",
      };
    case "modified":
      return {
        badge: "M",
        tag: "MOD",
        badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-400",
        tagClass: "border-amber-500/40 bg-amber-500/15 text-amber-300",
      };
  }
}

/**
 * Formats a DiffTarget into a compact label for file headers and sub-toolbars.
 */
export function formatDiffTargetLabel(target: DiffTarget): string {
  switch (target.kind) {
    case "working_tree":
      return "working tree";
    case "commit":
      return target.oid.slice(0, 7);
    case "range":
      return `${formatOidOrRef(target.base_oid)}..${formatOidOrRef(target.head_oid)}`;
  }
}

function formatOidOrRef(value: string): string {
  return /^[0-9a-f]{12,}$/i.test(value) ? value.slice(0, 7) : value;
}

/**
 * Groups changed files by directory (`module_path`) in deterministic order.
 */
export function buildModuleTree(files: readonly FullFileDiff[]): ModuleTreeNode[] {
  const byModule = new Map<string, FullFileDiff[]>();
  for (const file of files) {
    const key = file.module_path || ".";
    const existing = byModule.get(key);
    if (existing) {
      existing.push(file);
    } else {
      byModule.set(key, [file]);
    }
  }

  return Array.from(byModule.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([modulePath, moduleFiles]) => {
      const sortedFiles = [...moduleFiles].sort((a, b) => a.path.localeCompare(b.path));
      let additions = 0;
      let deletions = 0;
      for (const f of sortedFiles) {
        additions += f.additions;
        deletions += f.deletions;
      }
      const label = modulePath === "." ? "./ (root)" : `${modulePath.replace(/\/+$/, "")}/`;
      return {
        modulePath,
        label,
        files: sortedFiles,
        additions,
        deletions,
      };
    });
}

/**
 * Computes left/right Split cell rendering state including diagonal empty-side hatching.
 */
export function getSplitRowCells(row: SplitDiffRow): SplitRowCells {
  const leftLineNo = row.left_line_no ?? null;
  const rightLineNo = row.right_line_no ?? null;
  const isLeftHatched = row.kind === "insert" || (row.kind !== "context" && leftLineNo === null);
  const isRightHatched = row.kind === "delete" || (row.kind !== "context" && rightLineNo === null);
  const rightText = row.kind === "context" ? row.right_text || row.left_text : row.right_text;

  return {
    leftLineNo,
    rightLineNo,
    leftText: row.left_text,
    rightText,
    leftTokens: row.left_tokens,
    rightTokens: row.right_tokens,
    isLeftHatched,
    isRightHatched,
    leftTone: row.kind === "delete" || row.kind === "modify" ? "delete" : "neutral",
    rightTone: row.kind === "insert" || row.kind === "modify" ? "insert" : "neutral",
  };
}

interface VisibleSlice {
  kind: "rows";
  start: number;
  end: number;
}

interface CollapsedSlice {
  kind: "collapsed";
  hunkId: string;
  start: number;
  end: number;
}

type RowSlice = VisibleSlice | CollapsedSlice;

function computeVisibleSlices(
  file: FullFileDiff,
  hunkOnly: boolean,
  expandedHunkIds: ReadonlySet<string>,
): { slices: RowSlice[]; hiddenLineCount: number } {
  const rowCount = file.rows.length;
  if (rowCount === 0) {
    return { slices: [], hiddenLineCount: 0 };
  }
  if (!hunkOnly) {
    return {
      slices: [{ kind: "rows", start: 0, end: rowCount }],
      hiddenLineCount: 0,
    };
  }

  const keep = new Uint8Array(rowCount);
  for (let i = 0; i < rowCount; i++) {
    if (file.rows[i].kind !== "context") {
      const from = Math.max(0, i - HUNK_CONTEXT_LINES);
      const to = Math.min(rowCount - 1, i + HUNK_CONTEXT_LINES);
      for (let j = from; j <= to; j++) {
        keep[j] = 1;
      }
    }
  }

  // If the file has no changed rows at all, keep all lines or collapse after context.
  const slices: RowSlice[] = [];
  let hiddenLineCount = 0;
  let i = 0;

  while (i < rowCount) {
    if (keep[i] === 1) {
      const start = i;
      while (i < rowCount && keep[i] === 1) {
        i++;
      }
      slices.push({ kind: "rows", start, end: i });
      continue;
    }

    const gapStart = i;
    while (i < rowCount && keep[i] === 0) {
      i++;
    }
    const gapEnd = i;
    const gapLen = gapEnd - gapStart;
    const hunkId = `${file.path}:${gapStart}:${gapEnd}`;

    if (gapLen < MIN_COLLAPSE_LINES || expandedHunkIds.has(hunkId)) {
      slices.push({ kind: "rows", start: gapStart, end: gapEnd });
    } else {
      hiddenLineCount += gapLen;
      slices.push({ kind: "collapsed", hunkId, start: gapStart, end: gapEnd });
    }
  }

  return { slices, hiddenLineCount };
}

/**
 * Flattens a ModuleDiffStream into virtualized items, extracts change blocks,
 * and builds bidirectional stream-row <-> virtual-index lookup tables.
 */
export function flattenDiffStream(
  stream: ModuleDiffStream,
  options: FlattenOptions,
): FlattenedDiffResult {
  const { layoutMode, hunkOnly = false, expandedHunkIds = new Set<string>() } = options;
  const items: FlattenedDiffItem[] = [];
  const changeBlocks: ChangeBlock[] = [];
  const fileStartVirtualIndex = new Map<string, number>();
  const virtualIndexToStreamRowBuf: number[] = [];

  let runningStreamRows = 0;
  for (const file of stream.files) {
    runningStreamRows += file.rows.length;
  }
  const totalStreamRows = Math.max(stream.total_rows, runningStreamRows);
  const streamRowToVirtualIndex = new Int32Array(totalStreamRows).fill(-1);

  const pushItem = (item: FlattenedDiffItem, mapStreamRows?: readonly number[]) => {
    const virtualIndex = items.length;
    items.push(item);
    virtualIndexToStreamRowBuf.push(item.streamRowIndex);
    if (mapStreamRows) {
      for (const sr of mapStreamRows) {
        if (sr >= 0 && sr < streamRowToVirtualIndex.length && streamRowToVirtualIndex[sr] === -1) {
          streamRowToVirtualIndex[sr] = virtualIndex;
        }
      }
    }
    return virtualIndex;
  };

  let fileStreamStart = 0;

  for (let fileIndex = 0; fileIndex < stream.files.length; fileIndex += 1) {
    const file = stream.files[fileIndex];
    fileStartVirtualIndex.set(file.path, items.length);
    pushItem({
      kind: "file-header",
      id: `hdr:${fileIndex}`,
      file,
      streamRowIndex: fileStreamStart,
    });

    if (file.is_binary) {
      const blockNumber = changeBlocks.length + 1;
      const vIdx = pushItem({
        kind: "binary-notice",
        id: `bin:${fileIndex}`,
        file,
        streamRowIndex: fileStreamStart,
        changeBlockIndex: blockNumber,
      });
      changeBlocks.push({
        index: blockNumber,
        filePath: file.path,
        virtualIndex: vIdx,
        startLine: null,
        endLine: null,
        kind: "binary",
        streamRowIndex: fileStreamStart,
      });
      fileStreamStart += file.rows.length;
      continue;
    }

    if (file.rows.length === 0) {
      pushItem({
        kind: "empty-file-notice",
        id: `empty:${fileIndex}`,
        file,
        streamRowIndex: fileStreamStart,
      });
      continue;
    }

    const { slices } = computeVisibleSlices(file, hunkOnly, expandedHunkIds);

    for (const slice of slices) {
      if (slice.kind === "collapsed") {
        const coveredRows: number[] = [];
        for (let r = slice.start; r < slice.end; r++) {
          coveredRows.push(fileStreamStart + r);
        }
        pushItem(
          {
            kind: "collapsed-hunk",
            id: `hunk:${fileIndex}:${slice.start}:${slice.end}`,
            hunkId: slice.hunkId,
            file,
            hiddenCount: slice.end - slice.start,
            startRowIndex: slice.start,
            endRowIndex: slice.end,
            streamRowIndex: fileStreamStart + slice.start,
          },
          coveredRows,
        );
        continue;
      }

      if (layoutMode === "split") {
        emitSplitSlice(
          file,
          fileIndex,
          slice.start,
          slice.end,
          fileStreamStart,
          items.length,
          changeBlocks,
          pushItem,
        );
      } else {
        emitUnifiedSlice(
          file,
          fileIndex,
          slice.start,
          slice.end,
          fileStreamStart,
          changeBlocks,
          pushItem,
        );
      }
    }

    fileStreamStart += file.rows.length;
  }

  let hiddenLineCount = 0;
  for (const item of items) {
    if (item.kind === "collapsed-hunk") {
      hiddenLineCount += item.hiddenCount;
    }
  }

  fillUnmappedStreamRows(streamRowToVirtualIndex, items.length);

  return {
    items,
    changeBlocks,
    fileStartVirtualIndex,
    streamRowToVirtualIndex,
    virtualIndexToStreamRow: Int32Array.from(virtualIndexToStreamRowBuf),
    totalStreamRows,
    hiddenLineCount,
  };
}

function emitSplitSlice(
  file: FullFileDiff,
  fileIndex: number,
  start: number,
  end: number,
  fileStreamStart: number,
  _currentLen: number,
  changeBlocks: ChangeBlock[],
  pushItem: (item: FlattenedDiffItem, mapStreamRows?: readonly number[]) => number,
): void {
  let activeBlock: ChangeBlock | null = null;

  for (let r = start; r < end; r++) {
    const row = file.rows[r];
    const streamRowIndex = fileStreamStart + r;
    const isChanged = row.kind !== "context";

    if (!isChanged) {
      activeBlock = null;
      pushItem(
        {
          kind: "split-row",
          id: `s:${fileIndex}:${row.row_index}`,
          file,
          row,
          streamRowIndex,
          changeBlockIndex: null,
        },
        [streamRowIndex],
      );
      continue;
    }

    const lineNo = resolveRowLineNumber(row);
    if (!activeBlock) {
      const blockIndex = changeBlocks.length + 1;
      const vIdx = pushItem(
        {
          kind: "split-row",
          id: `s:${fileIndex}:${row.row_index}`,
          file,
          row,
          streamRowIndex,
          changeBlockIndex: blockIndex,
        },
        [streamRowIndex],
      );
      activeBlock = {
        index: blockIndex,
        filePath: file.path,
        virtualIndex: vIdx,
        startLine: lineNo,
        endLine: lineNo,
        kind: row.kind,
        streamRowIndex,
      };
      changeBlocks.push(activeBlock);
    } else {
      if (lineNo !== null) {
        if (activeBlock.startLine === null) {
          activeBlock.startLine = lineNo;
        }
        activeBlock.endLine = lineNo;
      }
      pushItem(
        {
          kind: "split-row",
          id: `s:${fileIndex}:${row.row_index}`,
          file,
          row,
          streamRowIndex,
          changeBlockIndex: activeBlock.index,
        },
        [streamRowIndex],
      );
    }
  }
}

function emitUnifiedSlice(
  file: FullFileDiff,
  fileIndex: number,
  start: number,
  end: number,
  fileStreamStart: number,
  changeBlocks: ChangeBlock[],
  pushItem: (item: FlattenedDiffItem, mapStreamRows?: readonly number[]) => number,
): void {
  let i = start;
  while (i < end) {
    const row = file.rows[i];
    if (row.kind === "context") {
      const streamRowIndex = fileStreamStart + i;
      pushItem(
        {
          kind: "unified-row",
          id: `u:${fileIndex}:${row.row_index}:c`,
          file,
          row,
          side: "context",
          lineNoOld: row.left_line_no ?? null,
          lineNoNew: row.right_line_no ?? null,
          marker: " ",
          text: row.right_text || row.left_text,
          tokens: row.right_tokens.length > 0 ? row.right_tokens : row.left_tokens,
          streamRowIndex,
          changeBlockIndex: null,
          isLastRowOfSplit: true,
        },
        [streamRowIndex],
      );
      i++;
      continue;
    }

    // Group contiguous changed SplitDiffRows so unified mode shows all '-' before '+'.
    const blockStart = i;
    while (i < end && file.rows[i].kind !== "context") {
      i++;
    }
    const blockEnd = i;
    const blockIndex = changeBlocks.length + 1;
    let firstVirtualIndex = -1;
    let startLine: number | null = null;
    let endLine: number | null = null;

    // Emit deleted / left sides first
    for (let r = blockStart; r < blockEnd; r++) {
      const changeRow = file.rows[r];
      if (changeRow.kind !== "delete" && changeRow.kind !== "modify") continue;
      const streamRowIndex = fileStreamStart + r;
      const hasInsertAfter = changeRow.kind === "modify";
      const lineNo = changeRow.left_line_no ?? null;
      if (startLine === null && lineNo !== null) startLine = lineNo;
      if (lineNo !== null) endLine = lineNo;

      const vIdx = pushItem(
        {
          kind: "unified-row",
          id: `u:${fileIndex}:${changeRow.row_index}:d`,
          file,
          row: changeRow,
          side: "delete",
          lineNoOld: changeRow.left_line_no ?? null,
          lineNoNew: null,
          marker: "-",
          text: changeRow.left_text,
          tokens: changeRow.left_tokens,
          streamRowIndex,
          changeBlockIndex: blockIndex,
          isLastRowOfSplit: !hasInsertAfter,
        },
        [streamRowIndex],
      );
      if (firstVirtualIndex === -1) firstVirtualIndex = vIdx;
    }

    // Emit inserted / right sides second
    for (let r = blockStart; r < blockEnd; r++) {
      const changeRow = file.rows[r];
      if (changeRow.kind !== "insert" && changeRow.kind !== "modify") continue;
      const streamRowIndex = fileStreamStart + r;
      const lineNo = changeRow.right_line_no ?? null;
      if (startLine === null && lineNo !== null) startLine = lineNo;
      if (lineNo !== null) endLine = lineNo;

      const vIdx = pushItem(
        {
          kind: "unified-row",
          id: `u:${fileIndex}:${changeRow.row_index}:i`,
          file,
          row: changeRow,
          side: "insert",
          lineNoOld: null,
          lineNoNew: changeRow.right_line_no ?? null,
          marker: "+",
          text: changeRow.right_text,
          tokens: changeRow.right_tokens,
          streamRowIndex,
          changeBlockIndex: blockIndex,
          isLastRowOfSplit: true,
        },
        [streamRowIndex],
      );
      if (firstVirtualIndex === -1) firstVirtualIndex = vIdx;
    }

    if (firstVirtualIndex !== -1) {
      changeBlocks.push({
        index: blockIndex,
        filePath: file.path,
        virtualIndex: firstVirtualIndex,
        startLine,
        endLine,
        kind: file.rows[blockStart].kind,
        streamRowIndex: fileStreamStart + blockStart,
      });
    }
  }
}

function fillUnmappedStreamRows(mapping: Int32Array, totalItems: number): void {
  if (mapping.length === 0) return;
  let lastValid = 0;
  for (let i = 0; i < mapping.length; i++) {
    if (mapping[i] === -1) {
      mapping[i] = Math.min(lastValid, Math.max(0, totalItems - 1));
    } else {
      lastValid = mapping[i];
    }
  }
}

export interface VirtualItemViewportRange {
  index: number;
  start: number;
  end: number;
  size: number;
}

export interface ViewportBand {
  topPct: number;
  heightPct: number;
}

/**
 * Resolves the shared row-space denominator used by both minimap markers and the viewport band.
 */
export function resolveMinimapMaxRow(markers: readonly MinimapMarker[], totalRows: number): number {
  let maxRow = Math.max(1, totalRows);
  for (const m of markers) {
    const end = m.row_offset + Math.max(1, m.row_span);
    if (end > maxRow) maxRow = end;
  }
  return maxRow;
}

/**
 * Converts backend MinimapMarker coordinates into percentage bars for vertical rendering.
 */
export function computeMinimapLayout(
  markers: readonly MinimapMarker[],
  totalRows: number,
): MinimapBar[] {
  if (markers.length === 0) return [];
  const maxRow = resolveMinimapMaxRow(markers, totalRows);

  const seen = new Map<string, number>();
  return markers.map((marker) => {
    const topPct = Math.max(0, Math.min(100, (marker.row_offset / maxRow) * 100));
    const rawHeightPct = (Math.max(1, marker.row_span) / maxRow) * 100;
    const heightPct = Math.max(0.4, Math.min(100 - topPct, rawHeightPct));
    const baseKey = `${marker.kind}:${marker.file_path}:${marker.row_offset}:${marker.row_span}`;
    const count = seen.get(baseKey) ?? 0;
    seen.set(baseKey, count + 1);
    return {
      id: count === 0 ? baseKey : `${baseKey}#${count}`,
      topPct,
      heightPct,
      kind: marker.kind,
      filePath: marker.file_path,
      rowOffset: marker.row_offset,
    };
  });
}

/**
 * Converts a normalized vertical pointer position (0..1) on the minimap to a virtual list index.
 */
export function minimapRatioToVirtualIndex(ratio: number, result: FlattenedDiffResult): number {
  if (result.items.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, ratio));
  if (result.totalStreamRows > 0 && result.streamRowToVirtualIndex.length > 0) {
    const targetStreamRow = Math.min(
      result.streamRowToVirtualIndex.length - 1,
      Math.round(clamped * (result.streamRowToVirtualIndex.length - 1)),
    );
    return result.streamRowToVirtualIndex[targetStreamRow] ?? 0;
  }
  return Math.min(result.items.length - 1, Math.round(clamped * (result.items.length - 1)));
}

/**
 * Computes the scrollTop offset that places a target virtual row at the vertical center
 * of the visible code area (below any sticky file header).
 */
export function computeCenteredMinimapScrollOffset(params: {
  itemOffset: number;
  itemHeight: number;
  clientHeight: number;
  stickyHeaderHeight: number;
}): number {
  const { itemOffset, itemHeight, clientHeight, stickyHeaderHeight } = params;
  const visibleCodeHeight = Math.max(DIFF_ROW_HEIGHT, clientHeight - stickyHeaderHeight);
  return Math.max(0, itemOffset - stickyHeaderHeight - (visibleCodeHeight - itemHeight) / 2);
}

function resolveItemStreamRowBounds(item: FlattenedDiffItem): { start: number; end: number } {
  switch (item.kind) {
    case "split-row":
      return { start: item.streamRowIndex, end: item.streamRowIndex + 1 };
    case "unified-row":
      if (item.row.kind === "modify") {
        return item.side === "delete"
          ? { start: item.streamRowIndex, end: item.streamRowIndex + 0.5 }
          : { start: item.streamRowIndex + 0.5, end: item.streamRowIndex + 1 };
      }
      return { start: item.streamRowIndex, end: item.streamRowIndex + 1 };
    case "collapsed-hunk":
      return { start: item.streamRowIndex, end: item.streamRowIndex + item.hiddenCount };
    case "file-header":
    case "binary-notice":
    case "empty-file-notice":
      return { start: item.streamRowIndex, end: item.streamRowIndex };
  }
}

function interpolateItemStreamRow(
  item: FlattenedDiffItem,
  vi: VirtualItemViewportRange,
  yPx: number,
): number {
  const bounds = resolveItemStreamRowBounds(item);
  const span = bounds.end - bounds.start;
  if (span <= 0) return bounds.start;
  const height = Math.max(1, vi.size);
  const frac = Math.max(0, Math.min(1, (yPx - vi.start) / height));
  return bounds.start + frac * span;
}

/**
 * Computes the pixel-accurate minimap viewport band from the visible scroll window
 * `[scrollTop + stickyHeaderHeight, scrollTop + clientHeight]`, excluding overscan items
 * and rows occluded behind the sticky file header.
 */
export function computePreciseViewportBand(params: {
  virtualItems: readonly VirtualItemViewportRange[];
  scrollTop: number;
  clientHeight: number;
  stickyHeaderHeight: number;
  result: FlattenedDiffResult;
  maxRow?: number;
}): ViewportBand {
  const { virtualItems, scrollTop, clientHeight, stickyHeaderHeight, result, maxRow } = params;
  const itemCount = result.items.length;
  if (itemCount === 0 || virtualItems.length === 0 || clientHeight <= 0) {
    return { topPct: 0, heightPct: 100 };
  }

  const viewTop = Math.max(0, scrollTop + Math.max(0, stickyHeaderHeight));
  const viewBottom = Math.max(viewTop, scrollTop + clientHeight);

  let firstVisible: VirtualItemViewportRange | null = null;
  let lastVisible: VirtualItemViewportRange | null = null;
  for (const vi of virtualItems) {
    if (vi.end > viewTop && firstVisible === null) {
      firstVisible = vi;
    }
    if (vi.start < viewBottom) {
      lastVisible = vi;
    }
  }

  const topVi = firstVisible ?? virtualItems[virtualItems.length - 1];
  const bottomVi = lastVisible ?? topVi;
  const safeTopIdx = Math.max(0, Math.min(itemCount - 1, topVi.index));
  const safeBottomIdx = Math.max(safeTopIdx, Math.min(itemCount - 1, bottomVi.index));

  if (result.totalStreamRows > 0) {
    const denom = Math.max(1, maxRow ?? result.totalStreamRows);
    const startRow = Math.max(
      0,
      Math.min(denom, interpolateItemStreamRow(result.items[safeTopIdx], topVi, viewTop)),
    );
    const endRow = Math.max(
      startRow,
      Math.min(denom, interpolateItemStreamRow(result.items[safeBottomIdx], bottomVi, viewBottom)),
    );
    const topPct = Math.max(0, Math.min(100, (startRow / denom) * 100));
    const heightPct = Math.max(0, Math.min(100 - topPct, ((endRow - startRow) / denom) * 100));
    return { topPct, heightPct };
  }

  const startFrac = Math.max(0, Math.min(1, (viewTop - topVi.start) / Math.max(1, topVi.size)));
  const endFrac = Math.max(
    0,
    Math.min(1, (viewBottom - bottomVi.start) / Math.max(1, bottomVi.size)),
  );
  const startPos = Math.max(0, Math.min(itemCount, safeTopIdx + startFrac));
  const endPos = Math.max(startPos, Math.min(itemCount, safeBottomIdx + endFrac));
  const topPct = Math.max(0, Math.min(100, (startPos / itemCount) * 100));
  const heightPct = Math.max(0, Math.min(100 - topPct, ((endPos - startPos) / itemCount) * 100));
  return { topPct, heightPct };
}

/**
 * Computes the viewport indicator rectangle (percentage) on the minimap from visible virtual indices.
 */
export function computeViewportBand(
  startVirtualIndex: number,
  endVirtualIndex: number,
  result: FlattenedDiffResult,
): ViewportBand {
  const itemCount = result.items.length;
  if (itemCount === 0) {
    return { topPct: 0, heightPct: 100 };
  }

  const safeStart = Math.max(0, Math.min(itemCount - 1, startVirtualIndex));
  const safeEnd = Math.max(safeStart, Math.min(itemCount - 1, endVirtualIndex));

  if (result.totalStreamRows > 0 && result.virtualIndexToStreamRow.length === itemCount) {
    const startRow = result.virtualIndexToStreamRow[safeStart];
    const endRow = result.virtualIndexToStreamRow[safeEnd];
    const total = Math.max(1, result.totalStreamRows);
    const topPct = Math.max(0, Math.min(100, (startRow / total) * 100));
    const spanRows = Math.max(1, endRow - startRow + 1);
    const heightPct = Math.max(0, Math.min(100 - topPct, (spanRows / total) * 100));
    return { topPct, heightPct };
  }

  const topPct = Math.max(0, Math.min(100, (safeStart / itemCount) * 100));
  const heightPct = Math.max(
    0,
    Math.min(100 - topPct, ((safeEnd - safeStart + 1) / itemCount) * 100),
  );
  return { topPct, heightPct };
}

interface SelectionLike {
  readonly rangeCount: number;
  readonly anchorNode: Node | null;
  readonly focusNode: Node | null;
  removeAllRanges: () => void;
}

function isEditableOrInlineSlotNode(node: Node | null): boolean {
  if (!node) return false;
  const el =
    node.nodeType === 1
      ? (node as Element)
      : ((node as { parentElement?: Element | null }).parentElement ?? null);
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  if (typeof el.closest === "function") {
    return Boolean(
      el.closest("input, textarea, [contenteditable='true'], [data-diff-inline-slot]"),
    );
  }
  return false;
}

/**
 * Clears a native DOM Selection when it intersects the virtualized diff code container
 * (preventing WebKitGTK from promoting detached virtual-row endpoints to the parent
 * container and highlighting all visible rows during fast scroll), while preserving
 * selections inside inline review inputs/textareas or outside the diff viewport.
 */
export function clearStaleDiffSelection(
  container: Pick<Node, "contains"> | null,
  selection: SelectionLike | null | undefined,
  activeElement?: Element | null,
): boolean {
  if (!container || !selection || selection.rangeCount === 0) {
    return false;
  }
  if (isEditableOrInlineSlotNode(activeElement ?? null)) {
    return false;
  }
  const anchor = selection.anchorNode;
  const focus = selection.focusNode;
  if (isEditableOrInlineSlotNode(anchor) || isEditableOrInlineSlotNode(focus)) {
    return false;
  }
  const anchorInside =
    anchor !== null && (anchor === (container as unknown as Node) || container.contains(anchor));
  const focusInside =
    focus !== null && (focus === (container as unknown as Node) || container.contains(focus));
  if (!anchorInside && !focusInside) {
    return false;
  }
  selection.removeAllRanges();
  return true;
}

/**
 * Resolves the 1-based next or previous change block index (with wrap-around).
 */
export function resolveNextChangeBlockIndex(
  current: number,
  total: number,
  direction: "prev" | "next",
): number {
  if (total <= 0) return 0;
  if (direction === "next") {
    if (current <= 0 || current >= total) return 1;
    return current + 1;
  }
  if (current <= 1 || current > total) return total;
  return current - 1;
}

/**
 * Determines which 1-based change block is currently active near the top of the viewport.
 */
export function findActiveChangeBlock(
  topVirtualIndex: number,
  items: readonly FlattenedDiffItem[],
  changeBlocks: readonly ChangeBlock[],
): number {
  if (changeBlocks.length === 0 || items.length === 0) return 0;
  const safeIdx = Math.max(0, Math.min(items.length - 1, topVirtualIndex));
  const item = items[safeIdx];
  if (
    (item.kind === "split-row" || item.kind === "unified-row" || item.kind === "binary-notice") &&
    item.changeBlockIndex !== null
  ) {
    return item.changeBlockIndex;
  }

  // Find the nearest upcoming change block at or below the top row, or fall back to the last preceding one.
  for (const block of changeBlocks) {
    if (block.virtualIndex >= safeIdx) {
      return block.index;
    }
  }
  return changeBlocks[changeBlocks.length - 1].index;
}

/**
 * Finds the file owning the given virtual item index for sticky header display.
 */
export function findActiveFileAtVirtualIndex(
  virtualIndex: number,
  items: readonly FlattenedDiffItem[],
): FullFileDiff | null {
  if (items.length === 0) return null;
  const safeIdx = Math.max(0, Math.min(items.length - 1, virtualIndex));
  return items[safeIdx]?.file ?? null;
}

/**
 * Resolves the canonical line number for a SplitDiffRow (prefers right/new line, falls back to left/old).
 */
export function resolveRowLineNumber(
  row: SplitDiffRow,
  side?: "context" | "delete" | "insert",
): number | null {
  if (side === "delete") {
    return row.left_line_no ?? row.right_line_no ?? null;
  }
  return row.right_line_no ?? row.left_line_no ?? null;
}

/**
 * Computes the next CodeAnchor when clicking a line with optional Shift range selection.
 */
export function computeUpdatedAnchor(
  filePath: string,
  lineNo: number,
  shiftKey: boolean,
  currentAnchor: CodeAnchor | null | undefined,
): CodeAnchor | null {
  if (shiftKey && currentAnchor && currentAnchor.file_path === filePath) {
    return {
      file_path: filePath,
      start_line: Math.min(currentAnchor.start_line, lineNo),
      end_line: Math.max(currentAnchor.end_line, lineNo),
    };
  }
  if (
    !shiftKey &&
    currentAnchor &&
    currentAnchor.file_path === filePath &&
    currentAnchor.start_line === lineNo &&
    currentAnchor.end_line === lineNo
  ) {
    return null;
  }
  return {
    file_path: filePath,
    start_line: lineNo,
    end_line: lineNo,
  };
}

/**
 * Checks whether a line belongs to the currently selected CodeAnchor.
 */
export function isLineInAnchor(
  filePath: string,
  lineNo: number | null,
  anchor: CodeAnchor | null | undefined,
): boolean {
  if (!anchor || lineNo === null) return false;
  const start = Math.min(anchor.start_line, anchor.end_line);
  const end = Math.max(anchor.start_line, anchor.end_line);
  return anchor.file_path === filePath && lineNo >= start && lineNo <= end;
}

/**
 * Checks whether two CodeAnchors refer to the exact same file and line range.
 */
export function isSameAnchor(
  a: CodeAnchor | null | undefined,
  b: CodeAnchor | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.file_path === b.file_path && a.start_line === b.start_line && a.end_line === b.end_line;
}

/**
 * Checks whether a CodeAnchor spans multiple lines.
 */
export function isMultiLineAnchor(anchor: CodeAnchor | null | undefined): boolean {
  if (!anchor) return false;
  return anchor.end_line > anchor.start_line;
}

/**
 * Computes a normalized CodeAnchor for a mouse drag from `originLine` to `currentLine`.
 */
export function computeDraggedAnchor(
  filePath: string,
  originLine: number,
  currentLine: number,
): CodeAnchor {
  return {
    file_path: filePath,
    start_line: Math.min(originLine, currentLine),
    end_line: Math.max(originLine, currentLine),
  };
}

/**
 * Resolves focus vs. range selection mode and start/end boundary flags for a rendered line.
 */
export function getLineSelectionState(
  filePath: string,
  lineNo: number | null,
  anchor: CodeAnchor | null | undefined,
): LineSelectionState {
  if (!anchor || !isLineInAnchor(filePath, lineNo, anchor)) {
    return { mode: "none", isStart: false, isEnd: false };
  }
  const start = Math.min(anchor.start_line, anchor.end_line);
  const end = Math.max(anchor.start_line, anchor.end_line);
  const isRange = end > start;
  return {
    mode: isRange ? "range" : "focus",
    isStart: lineNo === start,
    isEnd: lineNo === end,
  };
}

/**
 * Resolves the line number on the requested Split side (`left` = old, `right` = new).
 */
export function resolveRowLineNumberForSide(
  row: SplitDiffRow,
  side: DiffSelectionSide,
): number | null {
  return side === "left" ? (row.left_line_no ?? null) : (row.right_line_no ?? null);
}

/**
 * Infers whether an external CodeAnchor corresponds to the left (deleted) or right (added/context) side.
 */
export function inferAnchorSideForFile(
  file: FullFileDiff | null | undefined,
  anchor: CodeAnchor | null | undefined,
): DiffSelectionSide {
  if (!file || !anchor || file.path !== anchor.file_path) {
    return "right";
  }
  const start = Math.min(anchor.start_line, anchor.end_line);
  const end = Math.max(anchor.start_line, anchor.end_line);
  let hasRight = false;
  let hasLeft = false;
  for (const row of file.rows) {
    if (
      row.right_line_no !== null &&
      row.right_line_no !== undefined &&
      row.right_line_no >= start &&
      row.right_line_no <= end
    ) {
      hasRight = true;
      break;
    }
    if (
      row.left_line_no !== null &&
      row.left_line_no !== undefined &&
      row.left_line_no >= start &&
      row.left_line_no <= end
    ) {
      hasLeft = true;
    }
  }
  if (!hasRight && hasLeft) {
    return "left";
  }
  return "right";
}

/**
 * Formats an anchor line span (`L71` or `L71–L75`).
 */
export function formatAnchorLineRangeLabel(anchor: CodeAnchor): string {
  const start = Math.min(anchor.start_line, anchor.end_line);
  const end = Math.max(anchor.start_line, anchor.end_line);
  return end > start ? `L${start}–L${end}` : `L${start}`;
}

/**
 * Extracts actual code lines within `anchor.start_line..=anchor.end_line` for the chosen side,
 * joined by `\n`. Used to prefill GitHub PR Suggestion blocks.
 */
export function extractSelectedLinesText(
  file: FullFileDiff | null | undefined,
  anchor: CodeAnchor | null | undefined,
  side: DiffSelectionSide,
): string {
  if (!file || !anchor || file.is_binary || file.path !== anchor.file_path) {
    return "";
  }
  const startLine = Math.min(anchor.start_line, anchor.end_line);
  const endLine = Math.max(anchor.start_line, anchor.end_line);
  const lines: string[] = [];

  for (const row of file.rows) {
    if (side === "left") {
      if (row.kind === "insert") continue;
      const lineNo = row.left_line_no ?? null;
      if (lineNo !== null && lineNo >= startLine && lineNo <= endLine) {
        lines.push(row.left_text);
      }
    } else {
      if (row.kind === "delete") continue;
      const lineNo = row.right_line_no ?? null;
      if (lineNo !== null && lineNo >= startLine && lineNo <= endLine) {
        lines.push(row.kind === "context" ? row.right_text || row.left_text : row.right_text);
      }
    }
  }

  return lines.join("\n");
}

/**
 * Estimates height for a flattened virtual row.
 */
export function estimateFlattenedItemHeight(item: FlattenedDiffItem): number {
  switch (item.kind) {
    case "file-header":
      return FILE_HEADER_HEIGHT;
    case "collapsed-hunk":
      return COLLAPSED_HUNK_HEIGHT;
    case "binary-notice":
    case "empty-file-notice":
      return NOTICE_ROW_HEIGHT;
    case "split-row":
    case "unified-row":
      return DIFF_ROW_HEIGHT;
  }
}

/**
 * Splits a repository-relative file path into `(modulePath, fileName)` matching backend rules.
 */
export function splitModuleAndName(path: string): { modulePath: string; fileName: string } {
  const normalized = path.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) {
    return { modulePath: ".", fileName: normalized };
  }
  const parent = normalized.slice(0, lastSlash);
  const fileName = normalized.slice(lastSlash + 1);
  return {
    modulePath: parent.length > 0 ? parent : ".",
    fileName,
  };
}

function compareCatalogFiles(a: FullFileDiff, b: FullFileDiff): number {
  const modCmp = a.module_path.localeCompare(b.module_path);
  return modCmp !== 0 ? modCmp : a.path.localeCompare(b.path);
}

/**
 * Converts lightweight `WorkingTreeFile` entries into `FullFileDiff` catalog skeletons
 * so the MODULES sidebar can render without eagerly diffing all files.
 */
export function workingTreeFilesToCatalog(files: readonly WorkingTreeFile[]): FullFileDiff[] {
  return files
    .map((file): FullFileDiff => {
      const { modulePath, fileName } = splitModuleAndName(file.path);
      return {
        path: file.path,
        old_path: file.old_path ?? null,
        module_path: modulePath,
        file_name: fileName,
        status: file.status,
        is_binary: file.is_binary,
        old_line_count: 0,
        new_line_count: 0,
        additions: 0,
        deletions: 0,
        hidden_lines: 0,
        rows: [],
      };
    })
    .sort(compareCatalogFiles);
}

/**
 * Flattens lightweight `ChangedModuleSummary[]` from CommitDetail / RangeDetail into
 * `FullFileDiff` catalog skeletons preserving per-file addition/deletion counts.
 */
export function changedModulesToCatalog(modules: readonly ChangedModuleSummary[]): FullFileDiff[] {
  const files: FullFileDiff[] = [];
  for (const mod of modules) {
    for (const file of mod.files) {
      files.push({
        path: file.path,
        old_path: file.old_path ?? null,
        module_path: file.module_path || mod.module_path || ".",
        file_name: file.file_name,
        status: file.status,
        is_binary: file.is_binary,
        old_line_count: 0,
        new_line_count: 0,
        additions: file.additions,
        deletions: file.deletions,
        hidden_lines: 0,
        rows: [],
      });
    }
  }
  return files.sort(compareCatalogFiles);
}

/**
 * Strips full row arrays from a `FullFileDiff` so sidebar catalogs retain only lightweight
 * file metadata and never accumulate previously opened file contents in memory.
 */
export function toCatalogSkeleton(file: FullFileDiff): FullFileDiff {
  if (file.rows.length === 0) return file;
  return {
    ...file,
    rows: [],
  };
}

/**
 * Merges loaded `FullFileDiff` metadata (additions/deletions/line counts) into an existing
 * lightweight catalog while stripping `rows` so previously viewed files can be garbage collected.
 */
export function mergeLoadedFilesIntoCatalog(
  catalog: readonly FullFileDiff[],
  loadedFiles: readonly FullFileDiff[],
): FullFileDiff[] {
  if (catalog.length === 0) return loadedFiles.map(toCatalogSkeleton);
  if (loadedFiles.length === 0) return catalog.map(toCatalogSkeleton);
  const byPath = new Map(loadedFiles.map((file) => [file.path, file]));
  let changed = false;
  const merged = catalog.map((item) => {
    const loaded = byPath.get(item.path);
    if (!loaded) return toCatalogSkeleton(item);
    changed = true;
    return toCatalogSkeleton(loaded);
  });
  return changed ? merged : catalog.map(toCatalogSkeleton);
}

/**
 * Resolves the default initial sidebar selection for a Diff target:
 * prefers `selectedAnchor.file_path` (file or module), otherwise picks the first single file.
 */
export function resolvePreferredInitialSelection(
  catalog: readonly FullFileDiff[],
  selectedAnchor?: CodeAnchor | null,
): ModuleSelection {
  if (catalog.length === 0) {
    return { kind: "all" };
  }
  const preferredPath = selectedAnchor?.file_path?.trim();
  if (preferredPath) {
    if (catalog.some((file) => file.path === preferredPath)) {
      return { kind: "file", filePath: preferredPath };
    }
    if (catalog.some((file) => file.module_path === preferredPath)) {
      return { kind: "module", modulePath: preferredPath };
    }
  }
  return { kind: "file", filePath: catalog[0].path };
}

/**
 * Builds an empty `ModuleDiffStream` for targets with zero changed files.
 */
export function createEmptyDiffStream(target: DiffTarget): ModuleDiffStream {
  return {
    target,
    files: [],
    total_rows: 0,
    total_additions: 0,
    total_deletions: 0,
    minimap: [],
  };
}
