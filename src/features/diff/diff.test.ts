import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  commands,
  type FullFileDiff,
  type ModuleDiffStream,
  type RepoSummary,
  type SplitDiffRow,
  type WorkingTreeStatus,
  type WorkingTreeStatus_Serialize,
} from "../../generated/bindings";
import { DiffMinimap } from "./DiffMinimap";
import {
  DiffScreen,
  FileStreamHeader,
  hasDynamicDiffRowMeasurement,
  loadTargetDiffCatalog,
} from "./DiffScreen";
import {
  buildModuleTree,
  changedModulesToCatalog,
  clearStaleDiffSelection,
  computeCenteredMinimapScrollOffset,
  computeDraggedAnchor,
  computeMinimapLayout,
  computePreciseViewportBand,
  computeUpdatedAnchor,
  computeViewportBand,
  createEmptyDiffStream,
  DIFF_ROW_HEIGHT,
  type DiffSelectionSide,
  extractSelectedLinesText,
  FILE_HEADER_HEIGHT,
  findActiveChangeBlock,
  flattenDiffStream,
  formatAnchorLineRangeLabel,
  formatDiffTargetLabel,
  getFileStatusMeta,
  getLineSelectionState,
  getSplitRowCells,
  inferAnchorSideForFile,
  isLineInAnchor,
  isMultiLineAnchor,
  isSameAnchor,
  mergeLoadedFilesIntoCatalog,
  minimapRatioToVirtualIndex,
  resolveMinimapMaxRow,
  resolveNextChangeBlockIndex,
  resolvePreferredInitialSelection,
  resolveRowLineNumberForSide,
  splitModuleAndName,
  toCatalogSkeleton,
  type VirtualItemViewportRange,
  workingTreeFilesToCatalog,
} from "./diffModel";
import { ModuleSidebar } from "./ModuleSidebar";
import { SplitDiffRowView, TokenizedLine, UnifiedDiffRowView } from "./TokenizedLine";
import { WorkingTreePanel } from "./WorkingTreePanel";
import {
  canSubmitCommit,
  formatWorkingTreeError,
  getWorkingTreeFileBadges,
  summarizeWorkingTreeCounts,
} from "./workingTreeModel";

function makeContextRow(rowIndex: number, lineNo: number, text: string): SplitDiffRow {
  return {
    row_index: rowIndex,
    kind: "context",
    left_line_no: lineNo,
    right_line_no: lineNo,
    left_text: text,
    right_text: text,
    left_tokens: [],
    right_tokens: [],
  };
}

function makeSampleStream(): ModuleDiffStream {
  const file1: FullFileDiff = {
    path: "src/diff-engine/fullFileRenderer.ts",
    old_path: null,
    module_path: "src/diff-engine",
    file_name: "fullFileRenderer.ts",
    status: "modified",
    is_binary: false,
    old_line_count: 14,
    new_line_count: 16,
    additions: 4,
    deletions: 2,
    hidden_lines: 0,
    rows: [
      makeContextRow(0, 1, "export function renderDiffRows(lines) {"),
      makeContextRow(1, 2, "  const frag = createFragment();"),
      makeContextRow(2, 3, "  // setup"),
      makeContextRow(3, 4, "  // prep"),
      makeContextRow(4, 5, "  // ready"),
      {
        row_index: 5,
        kind: "modify",
        left_line_no: 6,
        right_line_no: 6,
        left_text: "  const oldText = row.before;",
        right_text: "  const prevLine = row.leftText;",
        left_tokens: [
          { text: "  const ", changed: false },
          { text: "oldText", changed: true },
          { text: " = row.", changed: false },
          { text: "before", changed: true },
          { text: ";", changed: false },
        ],
        right_tokens: [
          { text: "  const ", changed: false },
          { text: "prevLine", changed: true },
          { text: " = row.", changed: false },
          { text: "leftText", changed: true },
          { text: ";", changed: false },
        ],
      },
      {
        row_index: 6,
        kind: "delete",
        left_line_no: 7,
        right_line_no: null,
        left_text: "  const deprecated = true;",
        right_text: "",
        left_tokens: [],
        right_tokens: [],
      },
      makeContextRow(7, 8, "  const visible = lines;"),
      makeContextRow(8, 9, "  // c1"),
      makeContextRow(9, 10, "  // c2"),
      makeContextRow(10, 11, "  // c3"),
      makeContextRow(11, 12, "  // c4"),
      makeContextRow(12, 13, "  // c5"),
      makeContextRow(13, 14, "  // c6"),
      makeContextRow(14, 15, "  // c7"),
      makeContextRow(15, 16, "  // c8"),
      {
        row_index: 16,
        kind: "insert",
        left_line_no: null,
        right_line_no: 16,
        left_text: "",
        right_text: "  for (const row of visible) {",
        left_tokens: [],
        right_tokens: [],
      },
    ],
  };

  const file2: FullFileDiff = {
    path: "src/graph/layoutSwitcher.ts",
    old_path: null,
    module_path: "src/graph",
    file_name: "layoutSwitcher.ts",
    status: "added",
    is_binary: false,
    old_line_count: 0,
    new_line_count: 2,
    additions: 2,
    deletions: 0,
    hidden_lines: 0,
    rows: [
      {
        row_index: 17,
        kind: "insert",
        left_line_no: null,
        right_line_no: 1,
        left_text: "",
        right_text: "export const LAYOUT = 'horizontal';",
        left_tokens: [],
        right_tokens: [],
      },
      {
        row_index: 18,
        kind: "insert",
        left_line_no: null,
        right_line_no: 2,
        left_text: "",
        right_text: "export const DEFAULT = 'vertical';",
        left_tokens: [],
        right_tokens: [],
      },
    ],
  };

  const binaryFile: FullFileDiff = {
    path: "assets/logo.png",
    old_path: null,
    module_path: "assets",
    file_name: "logo.png",
    status: "modified",
    is_binary: true,
    old_line_count: 0,
    new_line_count: 0,
    additions: 0,
    deletions: 0,
    hidden_lines: 0,
    rows: [],
  };

  return {
    target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
    files: [file1, file2, binaryFile],
    total_rows: 19,
    total_additions: 6,
    total_deletions: 2,
    minimap: [
      { row_offset: 0, row_span: 1, kind: "file_boundary", file_path: file1.path },
      { row_offset: 5, row_span: 1, kind: "modify", file_path: file1.path },
      { row_offset: 6, row_span: 1, kind: "del", file_path: file1.path },
      { row_offset: 16, row_span: 1, kind: "add", file_path: file1.path },
      { row_offset: 17, row_span: 1, kind: "file_boundary", file_path: file2.path },
      { row_offset: 17, row_span: 2, kind: "add", file_path: file2.path },
    ],
  };
}

describe("diffModel: module tree & metadata", () => {
  it("groups files by module_path and aggregates additions/deletions", () => {
    const stream = makeSampleStream();
    const tree = buildModuleTree(stream.files);
    expect(tree.map((n) => n.modulePath)).toEqual(["assets", "src/diff-engine", "src/graph"]);
    expect(tree[1].label).toBe("src/diff-engine/");
    expect(tree[1].additions).toBe(4);
    expect(tree[1].deletions).toBe(2);
    expect(tree[2].files[0].status).toBe("added");
  });

  it("formats target labels and status badges accurately", () => {
    expect(formatDiffTargetLabel({ kind: "working_tree" })).toBe("working tree");
    expect(formatDiffTargetLabel({ kind: "commit", oid: "1234567890abcdef" })).toBe("1234567");
    expect(formatDiffTargetLabel({ kind: "range", base_oid: "main", head_oid: "HEAD" })).toBe(
      "main..HEAD",
    );

    expect(getFileStatusMeta("modified").tag).toBe("MOD");
    expect(getFileStatusMeta("added").badge).toBe("A");
    expect(getFileStatusMeta("deleted").badge).toBe("D");
    expect(getFileStatusMeta("renamed").badge).toBe("R");
  });
});

describe("diffModel: flattening, hunk collapsing, and change blocks", () => {
  it("flattens Split mode with zero hidden lines and extracts contiguous change blocks", () => {
    const stream = makeSampleStream();
    const result = flattenDiffStream(stream, { layoutMode: "split", hunkOnly: false });

    expect(result.hiddenLineCount).toBe(0);
    // 3 file headers + 17 rows in file1 + 2 rows in file2 + 1 binary notice = 23 items
    expect(result.items).toHaveLength(23);
    expect(result.items[0].kind).toBe("file-header");
    expect(result.items[result.items.length - 1].kind).toBe("binary-notice");

    // Change blocks:
    // 1: file1 rows 5-6 (modify + delete contiguous)
    // 2: file1 row 16 (insert)
    // 3: file2 rows 0-1 (insert)
    // 4: binaryFile
    expect(result.changeBlocks).toHaveLength(4);
    expect(result.changeBlocks[0]).toMatchObject({
      index: 1,
      filePath: "src/diff-engine/fullFileRenderer.ts",
      virtualIndex: 6, // header(0) + 5 context rows(1..5) + modify(6)
    });
    expect(result.changeBlocks[1]).toMatchObject({
      index: 2,
      virtualIndex: 17,
    });
    expect(result.changeBlocks[2]).toMatchObject({
      index: 3,
      filePath: "src/graph/layoutSwitcher.ts",
      virtualIndex: 19,
    });
    expect(result.changeBlocks[3]).toMatchObject({
      index: 4,
      filePath: "assets/logo.png",
      kind: "binary",
    });
  });

  it("flattens Unified mode by ordering deletions before insertions in contiguous blocks", () => {
    const stream = makeSampleStream();
    const result = flattenDiffStream(stream, { layoutMode: "unified", hunkOnly: false });

    // In file1 block (modify row 5 + delete row 6), Unified emits:
    // - modify(5) old, - delete(6) old, + modify(5) new
    const blockItems = result.items.slice(6, 9);
    expect(blockItems.map((item) => (item.kind === "unified-row" ? item.marker : ""))).toEqual([
      "-",
      "-",
      "+",
    ]);
    expect(blockItems[0].kind === "unified-row" && blockItems[0].lineNoOld).toBe(6);
    expect(blockItems[1].kind === "unified-row" && blockItems[1].lineNoOld).toBe(7);
    expect(blockItems[2].kind === "unified-row" && blockItems[2].lineNoNew).toBe(6);
    expect(blockItems[2].kind === "unified-row" && blockItems[2].isLastRowOfSplit).toBe(true);
  });

  it("collapses long unchanged runs in hunkOnly mode and allows expanding them", () => {
    const base = makeSampleStream();
    // Add extra context rows so the gap outside ±3 context exceeds MIN_COLLAPSE_LINES (4)
    const fileWithLongGap: FullFileDiff = {
      ...base.files[0],
      rows: [
        ...base.files[0].rows.slice(0, 12),
        makeContextRow(12, 13, "  // extra 1"),
        makeContextRow(13, 14, "  // extra 2"),
        makeContextRow(14, 15, "  // extra 3"),
        ...base.files[0].rows.slice(12),
      ],
    };
    const stream: ModuleDiffStream = {
      ...base,
      files: [fileWithLongGap],
      total_rows: fileWithLongGap.rows.length,
    };

    const collapsed = flattenDiffStream(stream, { layoutMode: "split", hunkOnly: true });

    const hunkItems = collapsed.items.filter((i) => i.kind === "collapsed-hunk");
    expect(hunkItems.length).toBe(1);
    expect(collapsed.hiddenLineCount).toBeGreaterThanOrEqual(4);

    const firstHunkId = hunkItems[0].kind === "collapsed-hunk" ? hunkItems[0].hunkId : "";
    const expanded = flattenDiffStream(stream, {
      layoutMode: "split",
      hunkOnly: true,
      expandedHunkIds: new Set([firstHunkId]),
    });
    expect(expanded.hiddenLineCount).toBe(0);
  });
});

describe("diffModel: split hatching, minimap math, navigation & anchors", () => {
  it("computes empty-side hatching for insert and delete rows", () => {
    const stream = makeSampleStream();
    const rows = stream.files[0].rows;

    const contextCells = getSplitRowCells(rows[0]);
    expect(contextCells.isLeftHatched).toBe(false);
    expect(contextCells.isRightHatched).toBe(false);

    const modifyCells = getSplitRowCells(rows[5]);
    expect(modifyCells.isLeftHatched).toBe(false);
    expect(modifyCells.isRightHatched).toBe(false);
    expect(modifyCells.leftTone).toBe("delete");
    expect(modifyCells.rightTone).toBe("insert");

    const deleteCells = getSplitRowCells(rows[6]);
    expect(deleteCells.isLeftHatched).toBe(false);
    expect(deleteCells.isRightHatched).toBe(true);

    const insertCells = getSplitRowCells(rows[16]);
    expect(insertCells.isLeftHatched).toBe(true);
    expect(insertCells.isRightHatched).toBe(false);
  });

  it("calculates minimap bar positions, click-ratio jumps, and viewport bands", () => {
    const stream = makeSampleStream();
    const flattened = flattenDiffStream(stream, { layoutMode: "split" });
    const bars = computeMinimapLayout(stream.minimap, flattened.totalStreamRows);

    expect(bars).toHaveLength(stream.minimap.length);
    expect(bars[0].topPct).toBe(0);
    expect(bars[1].kind).toBe("modify");
    expect(bars[1].topPct).toBeCloseTo((5 / 19) * 100, 3);

    expect(minimapRatioToVirtualIndex(0, flattened)).toBe(1); // streamRow 0 -> virtualIndex 1 (after file1 header)
    expect(minimapRatioToVirtualIndex(1, flattened)).toBeGreaterThan(15);

    const band = computeViewportBand(1, 10, flattened);
    expect(band.topPct).toBeGreaterThanOrEqual(0);
    expect(band.heightPct).toBeGreaterThanOrEqual(4);
    expect(band.topPct + band.heightPct).toBeLessThanOrEqual(100);
  });

  it("navigates prev/next change blocks with wrap-around and tracks active block", () => {
    const stream = makeSampleStream();
    const flattened = flattenDiffStream(stream, { layoutMode: "split" });

    expect(resolveNextChangeBlockIndex(0, 4, "next")).toBe(1);
    expect(resolveNextChangeBlockIndex(1, 4, "next")).toBe(2);
    expect(resolveNextChangeBlockIndex(4, 4, "next")).toBe(1);
    expect(resolveNextChangeBlockIndex(1, 4, "prev")).toBe(4);
    expect(resolveNextChangeBlockIndex(3, 4, "prev")).toBe(2);
    expect(resolveNextChangeBlockIndex(0, 0, "next")).toBe(0);

    expect(findActiveChangeBlock(6, flattened.items, flattened.changeBlocks)).toBe(1);
    expect(findActiveChangeBlock(10, flattened.items, flattened.changeBlocks)).toBe(2);
    expect(findActiveChangeBlock(22, flattened.items, flattened.changeBlocks)).toBe(4);
  });

  it("updates CodeAnchor on click and Shift+click range selection", () => {
    const path = "src/diff-engine/fullFileRenderer.ts";
    const first = computeUpdatedAnchor(path, 48, false, null);
    expect(first).toEqual({ file_path: path, start_line: 48, end_line: 48 });

    const range = computeUpdatedAnchor(path, 52, true, first);
    expect(range).toEqual({ file_path: path, start_line: 48, end_line: 52 });
    expect(isLineInAnchor(path, 50, range)).toBe(true);
    expect(isLineInAnchor(path, 53, range)).toBe(false);

    // Clicking the same single line toggles selection off
    expect(computeUpdatedAnchor(path, 48, false, first)).toBeNull();
  });
});

describe("Diff UI component rendering", () => {
  it("renders word-level TokenSpan highlights with <mark> tags", () => {
    const html = renderToStaticMarkup(
      createElement(TokenizedLine, {
        text: "const prevLine = row.leftText;",
        tokens: [
          { text: "const ", changed: false },
          { text: "prevLine", changed: true },
          { text: " = row.", changed: false },
          { text: "leftText", changed: true },
          { text: ";", changed: false },
        ],
        tone: "insert",
      }),
    );

    expect(html).toContain("<mark");
    expect(html).toContain("bg-emerald-500/35");
    expect(html).toContain(">prevLine</mark>");
    expect(html).toContain(">leftText</mark>");
  });

  it("renders SplitDiffRowView with diagonal hatch style on empty opposing cell", () => {
    const insertRow = makeSampleStream().files[0].rows[16];
    const html = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: insertRow,
        isSelected: false,
        onSelectLine: vi.fn(),
      }),
    );

    expect(html).toContain("repeating-linear-gradient");
    expect(html).toContain("for (const row of visible)");
    expect(html).toContain(">16</span>");
  });

  it("renders UnifiedDiffRowView with old/new gutters and marker", () => {
    const modifyRow = makeSampleStream().files[0].rows[5];
    const html = renderToStaticMarkup(
      createElement(UnifiedDiffRowView, {
        side: "delete",
        lineNoOld: 6,
        lineNoNew: null,
        marker: "-",
        text: modifyRow.left_text,
        tokens: modifyRow.left_tokens,
        isSelected: true,
        onSelectLine: vi.fn(),
      }),
    );

    expect(html).toContain('data-unified-side="delete"');
    expect(html).toContain(">-</span>");
    expect(html).toContain("bg-red-500/35");
    expect(html).toContain(">oldText</mark>");
  });

  it("renders ModuleSidebar open and collapsed states plus DiffMinimap and DiffScreen", () => {
    const stream = makeSampleStream();
    const sidebarOpenHtml = renderToStaticMarkup(
      createElement(ModuleSidebar, {
        files: stream.files,
        selection: { kind: "all" },
        activeFilePath: stream.files[0].path,
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onSelect: vi.fn(),
      }),
    );
    expect(sidebarOpenHtml).toContain("MODULES (3)");
    expect(sidebarOpenHtml).toContain("All Modules Stream");
    expect(sidebarOpenHtml).toContain("fullFileRenderer.ts");
    expect(sidebarOpenHtml).toContain("+4");
    expect(sidebarOpenHtml).toContain("-2");

    const sidebarClosedHtml = renderToStaticMarkup(
      createElement(ModuleSidebar, {
        files: stream.files,
        selection: { kind: "all" },
        activeFilePath: null,
        sidebarOpen: false,
        onToggleSidebar: vi.fn(),
        onSelect: vi.fn(),
      }),
    );
    expect(sidebarClosedHtml).toContain("モジュールツリーを開く");
    expect(sidebarClosedHtml).not.toContain("All Modules Stream");

    const minimapHtml = renderToStaticMarkup(
      createElement(DiffMinimap, {
        bars: computeMinimapLayout(stream.minimap, stream.total_rows),
        viewportBand: { topPct: 10, heightPct: 25 },
        totalRows: stream.total_rows,
        onJumpRatio: vi.fn(),
      }),
    );
    expect(minimapHtml).toContain('role="slider"');
    expect(minimapHtml).toContain("top:10%");

    const repo: RepoSummary | null = null;
    const standaloneScreenHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo,
        layoutMode: "split",
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
      }),
    );
    expect(standaloneScreenHtml).toContain("Full Module");
    expect(standaloneScreenHtml).toContain("0 / 0");

    const topbarIntegratedHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo,
        layoutMode: "split",
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        onChangeBlockStatus: vi.fn(),
      }),
    );
    expect(topbarIntegratedHtml).toContain("Full Module");
    expect(topbarIntegratedHtml).not.toContain('data-testid="change-block-counter"');
    expect(topbarIntegratedHtml).toContain('data-testid="diff-wrap-toggle"');
    expect(topbarIntegratedHtml).toContain(">Scroll<");
    expect(topbarIntegratedHtml).not.toContain('data-testid="working-tree-panel"');
  });

  it("renders wrap mode classes, Copy Path button, and inline review triggers on diff rows", () => {
    const stream = makeSampleStream();
    const modifyRow = stream.files[0].rows[5];

    const wrappedLineHtml = renderToStaticMarkup(
      createElement(TokenizedLine, {
        text: "const longLine = true;",
        tokens: [{ text: "const longLine = true;", changed: true }],
        tone: "insert",
        wrapLines: true,
      }),
    );
    expect(wrappedLineHtml).toContain("whitespace-pre-wrap break-words");

    const wrappedSplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: modifyRow,
        isSelected: false,
        wrapLines: true,
        onSelectLine: vi.fn(),
        onStartInlineThread: vi.fn(),
      }),
    );
    expect(wrappedSplitHtml).toContain("min-h-[22px]");
    expect(wrappedSplitHtml).toContain("whitespace-pre-wrap break-words");
    expect(wrappedSplitHtml).toContain('data-testid="inline-thread-trigger"');
    expect(wrappedSplitHtml).toContain("group-hover/pane:opacity-100");
    expect(wrappedSplitHtml).toContain("focus-visible:opacity-100");
    expect(wrappedSplitHtml).toContain("L6 でインラインレビューを開始");

    const scrollUnifiedHtml = renderToStaticMarkup(
      createElement(UnifiedDiffRowView, {
        side: "insert",
        lineNoOld: null,
        lineNoNew: 16,
        marker: "+",
        text: "  for (const row of visible) {",
        tokens: [],
        isSelected: false,
        wrapLines: false,
        onSelectLine: vi.fn(),
        onStartInlineThread: vi.fn(),
      }),
    );
    expect(scrollUnifiedHtml).toContain("h-[22px]");
    expect(scrollUnifiedHtml).toContain("overflow-x-auto");
    expect(scrollUnifiedHtml).toContain('data-testid="inline-thread-trigger"');
    expect(scrollUnifiedHtml).toContain("L16 でインラインレビューを開始");

    const headerHtml = renderToStaticMarkup(
      createElement(FileStreamHeader, {
        file: stream.files[0],
        targetLabel: "working tree",
      }),
    );
    expect(headerHtml).toContain('data-testid="copy-path-btn"');
    expect(headerHtml).toContain("Copy Path");
    expect(headerHtml).toContain("src/diff-engine/fullFileRenderer.ts のパスをコピー");

    const wrappedScreenHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo: null,
        layoutMode: "split",
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        initialWrapLines: true,
      }),
    );
    expect(wrappedScreenHtml).toContain('data-testid="diff-wrap-toggle"');
    expect(wrappedScreenHtml).toContain('aria-pressed="true"');
    expect(wrappedScreenHtml).toContain(">Wrap<");
  });
});

describe("WorkingTree model & WorkingTreePanel rendering", () => {
  const sampleStatus: WorkingTreeStatus = {
    repo_path: "/repo/gitbrief",
    head_branch: "feat/phase3",
    ahead: 2,
    behind: 1,
    remote_name: "origin",
    remote_url: "https://github.com/gitbrief-dev/gitbrief.git",
    staged_count: 2,
    unstaged_count: 2,
    files: [
      {
        path: "src/features/diff/DiffScreen.tsx",
        old_path: null,
        status: "modified",
        staged: true,
        unstaged: true,
        untracked: false,
        is_binary: false,
      },
      {
        path: "src/features/diff/WorkingTreePanel.tsx",
        old_path: null,
        status: "added",
        staged: false,
        unstaged: false,
        untracked: true,
        is_binary: false,
      },
      {
        path: "README.md",
        old_path: null,
        status: "modified",
        staged: true,
        unstaged: false,
        untracked: false,
        is_binary: false,
      },
    ],
  };

  it("computes working tree badges, counts, commit readiness, and error messages", () => {
    expect(getWorkingTreeFileBadges(sampleStatus.files[0]).map((b) => b.label)).toEqual([
      "Staged",
      "Unstaged",
    ]);
    expect(getWorkingTreeFileBadges(sampleStatus.files[1]).map((b) => b.label)).toEqual([
      "Untracked",
    ]);
    expect(getWorkingTreeFileBadges(sampleStatus.files[2]).map((b) => b.label)).toEqual(["Staged"]);

    expect(summarizeWorkingTreeCounts(sampleStatus)).toEqual({
      stagedCount: 2,
      unstagedCount: 2,
      totalFiles: 3,
    });

    expect(canSubmitCommit(sampleStatus, "", false)).toBe(false);
    expect(canSubmitCommit(sampleStatus, "   ", false)).toBe(false);
    expect(canSubmitCommit(sampleStatus, "feat: add staging panel", false)).toBe(true);

    const emptyStagedStatus: WorkingTreeStatus = {
      ...sampleStatus,
      staged_count: 0,
      files: [sampleStatus.files[1]],
    };
    expect(canSubmitCommit(emptyStagedStatus, "feat: amend commit", false)).toBe(false);
    expect(canSubmitCommit(emptyStagedStatus, "feat: amend commit", true)).toBe(true);

    expect(formatWorkingTreeError({ code: "git_error", message: "nothing to commit" })).toBe(
      "git_error: nothing to commit",
    );
  });

  it("renders WorkingTreePanel with staging badges, actions, commit/amend/stash controls, and integrates with DiffScreen", () => {
    const panelHtml = renderToStaticMarkup(
      createElement(WorkingTreePanel, {
        status: sampleStatus,
        activeFilePath: "src/features/diff/DiffScreen.tsx",
        onJumpToFile: vi.fn(),
        onStageFile: vi.fn(),
        onUnstageFile: vi.fn(),
        onStageAll: vi.fn(),
        onUnstageAll: vi.fn(),
        onDiscardFile: vi.fn(),
        onCommit: vi.fn(),
        onStashSave: vi.fn(),
      }),
    );

    expect(panelHtml).toContain('data-testid="working-tree-panel"');
    expect(panelHtml).toContain("feat/phase3");
    expect(panelHtml).toContain("↑2 ↓1");
    expect(panelHtml).toContain("Staged 2");
    expect(panelHtml).toContain("Unstaged 2");
    expect(panelHtml).toContain("全てステージ");
    expect(panelHtml).toContain("全てアンステージ");
    expect(panelHtml).toContain(">Staged<");
    expect(panelHtml).toContain(">Unstaged<");
    expect(panelHtml).toContain(">Untracked<");
    expect(panelHtml).toContain('data-testid="wt-stage-btn"');
    expect(panelHtml).toContain('data-testid="wt-unstage-btn"');
    expect(panelHtml).toContain('data-testid="wt-discard-btn"');
    expect(panelHtml).toContain('data-testid="wt-commit-message"');
    expect(panelHtml).toContain('data-testid="wt-amend-checkbox"');
    expect(panelHtml).toContain('data-testid="wt-commit-btn"');
    expect(panelHtml).toContain('data-testid="wt-stash-save-btn"');
    expect(panelHtml).toContain("Stash 保存");

    const diffWithWtHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo: null,
        layoutMode: "split",
        sidebarOpen: false,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        workingTreeStatus: sampleStatus,
        onStageFile: vi.fn(),
        onUnstageFile: vi.fn(),
        onStageAll: vi.fn(),
        onUnstageAll: vi.fn(),
        onDiscardFile: vi.fn(),
        onCommit: vi.fn(),
        onStashSave: vi.fn(),
      }),
    );
    expect(diffWithWtHtml).toContain('data-testid="working-tree-toggle"');
    expect(diffWithWtHtml).toContain("Changes (3)");
    expect(diffWithWtHtml).toContain('aria-pressed="false"');
    expect(diffWithWtHtml).not.toContain('data-testid="working-tree-panel"');

    const diffWithOpenWtHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo: null,
        layoutMode: "split",
        sidebarOpen: false,
        initialWorkingTreeOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        workingTreeStatus: sampleStatus,
        onStageFile: vi.fn(),
        onUnstageFile: vi.fn(),
        onStageAll: vi.fn(),
        onUnstageAll: vi.fn(),
        onDiscardFile: vi.fn(),
        onCommit: vi.fn(),
        onStashSave: vi.fn(),
      }),
    );
    expect(diffWithOpenWtHtml).toContain('aria-pressed="true"');
    expect(diffWithOpenWtHtml).toContain('data-testid="working-tree-right-sidebar"');
    expect(diffWithOpenWtHtml).toContain('data-testid="working-tree-panel"');
    expect(diffWithOpenWtHtml).toContain('data-variant="sidebar"');
    expect(diffWithOpenWtHtml).toContain('data-testid="wt-close-btn"');
    expect(diffWithOpenWtHtml).toContain("src/features/diff/WorkingTreePanel.tsx");
  });
});

describe("Diff default single-file catalog & Plan 2-4 slots", () => {
  const sampleWorkingTree: WorkingTreeStatus_Serialize = {
    repo_path: "/repo/gitbrief",
    head_branch: "feat/v020",
    ahead: 0,
    behind: 0,
    remote_name: "origin",
    remote_url: "https://github.com/gitbrief-dev/gitbrief.git",
    staged_count: 1,
    unstaged_count: 1,
    files: [
      {
        path: "src/z/last.ts",
        old_path: null,
        status: "modified",
        staged: false,
        unstaged: true,
        untracked: false,
        is_binary: false,
      },
      {
        path: "README.md",
        old_path: null,
        status: "modified",
        staged: true,
        unstaged: false,
        untracked: false,
        is_binary: false,
      },
    ],
  };

  it("builds lightweight catalogs and resolves single-file default selection", () => {
    expect(splitModuleAndName("README.md")).toEqual({ modulePath: ".", fileName: "README.md" });
    expect(splitModuleAndName("src/features/diff/DiffScreen.tsx")).toEqual({
      modulePath: "src/features/diff",
      fileName: "DiffScreen.tsx",
    });

    const wtCatalog = workingTreeFilesToCatalog(sampleWorkingTree.files);
    expect(wtCatalog.map((f) => f.path)).toEqual(["README.md", "src/z/last.ts"]);
    expect(wtCatalog[0].rows).toHaveLength(0);

    // Default initial selection must pick a single file, NOT "all"
    expect(resolvePreferredInitialSelection(wtCatalog, null)).toEqual({
      kind: "file",
      filePath: "README.md",
    });
    expect(
      resolvePreferredInitialSelection(wtCatalog, {
        file_path: "src/z/last.ts",
        start_line: 12,
        end_line: 12,
      }),
    ).toEqual({
      kind: "file",
      filePath: "src/z/last.ts",
    });
    expect(
      resolvePreferredInitialSelection(wtCatalog, {
        file_path: "src/z",
        start_line: 1,
        end_line: 1,
      }),
    ).toEqual({
      kind: "module",
      modulePath: "src/z",
    });
    expect(resolvePreferredInitialSelection([], null)).toEqual({ kind: "all" });

    const stream = makeSampleStream();
    const merged = mergeLoadedFilesIntoCatalog(wtCatalog, [stream.files[0]]);
    expect(merged).toHaveLength(2);

    const modCatalog = changedModulesToCatalog([
      {
        module_path: "src/briefing",
        additions: 15,
        deletions: 3,
        files: [
          {
            path: "src/briefing/mod.rs",
            old_path: null,
            file_name: "mod.rs",
            module_path: "src/briefing",
            status: "modified",
            additions: 15,
            deletions: 3,
            is_binary: false,
          },
        ],
      },
    ]);
    expect(modCatalog).toHaveLength(1);
    expect(modCatalog[0].additions).toBe(15);
    expect(createEmptyDiffStream({ kind: "working_tree" }).files).toHaveLength(0);
  });

  it("loads lightweight target catalogs without eagerly fetching full-repo diffs", async () => {
    const wtSpy = vi.spyOn(commands, "getWorkingTreeStatus").mockResolvedValue(sampleWorkingTree);
    const commitSpy = vi.spyOn(commands, "getCommitDetail").mockResolvedValue({
      commit: {
        oid: "abc1234",
        short_oid: "abc1234",
        message_subject: "feat: split diff",
        message_body: "",
        author_name: "m-horikawa",
        author_email: "m@example.com",
        committed_at: "2026-12-02T10:00:00Z",
        parent_oids: [],
        refs: [],
        lane: 0,
        additions: 10,
        deletions: 2,
        changed_files_count: 1,
      },
      modules: [
        {
          module_path: "src/core",
          additions: 10,
          deletions: 2,
          files: [
            {
              path: "src/core/engine.ts",
              old_path: null,
              file_name: "engine.ts",
              module_path: "src/core",
              status: "modified",
              additions: 10,
              deletions: 2,
              is_binary: false,
            },
          ],
        },
      ],
    });
    const rangeSpy = vi.spyOn(commands, "getRangeDetail").mockResolvedValue({
      base_oid: "main",
      head_oid: "HEAD",
      additions: 4,
      deletions: 1,
      changed_files_count: 1,
      modules: [
        {
          module_path: "src/graph",
          additions: 4,
          deletions: 1,
          files: [
            {
              path: "src/graph/GraphScreen.tsx",
              old_path: null,
              file_name: "GraphScreen.tsx",
              module_path: "src/graph",
              status: "modified",
              additions: 4,
              deletions: 1,
              is_binary: false,
            },
          ],
        },
      ],
    });
    const moduleDiffSpy = vi.spyOn(commands, "getModuleDiff");

    // Reuses passed workingTreeStatus without calling IPC
    const fromProp = await loadTargetDiffCatalog(
      "/repo/gitbrief",
      { kind: "working_tree" },
      sampleWorkingTree,
      false,
    );
    expect(fromProp.map((f) => f.path)).toEqual(["README.md", "src/z/last.ts"]);
    expect(wtSpy).not.toHaveBeenCalled();

    // Calls getWorkingTreeStatus when forced or missing
    const fromWtCmd = await loadTargetDiffCatalog(
      "/repo/gitbrief",
      { kind: "working_tree" },
      null,
      false,
    );
    expect(wtSpy).toHaveBeenCalledWith("/repo/gitbrief");
    expect(fromWtCmd).toHaveLength(2);

    const fromCommit = await loadTargetDiffCatalog("/repo/gitbrief", {
      kind: "commit",
      oid: "abc1234",
    });
    expect(commitSpy).toHaveBeenCalledWith("/repo/gitbrief", "abc1234");
    expect(resolvePreferredInitialSelection(fromCommit, null)).toEqual({
      kind: "file",
      filePath: "src/core/engine.ts",
    });

    const fromRange = await loadTargetDiffCatalog("/repo/gitbrief", {
      kind: "range",
      base_oid: "main",
      head_oid: "HEAD",
    });
    expect(rangeSpy).toHaveBeenCalledWith("/repo/gitbrief", "main", "HEAD");
    expect(resolvePreferredInitialSelection(fromRange, null)).toEqual({
      kind: "file",
      filePath: "src/graph/GraphScreen.tsx",
    });

    // Catalog resolution never triggers full getModuleDiff
    expect(moduleDiffSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("renders ModuleSidebar tour badges, DiffScreen slots, and cyan highlighted anchors without Whisper/emoji", () => {
    const stream = makeSampleStream();
    const sidebarHtml = renderToStaticMarkup(
      createElement(ModuleSidebar, {
        files: stream.files,
        controlledSelection: { kind: "file", filePath: stream.files[0].path },
        activeFilePath: stream.files[0].path,
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onSelectionChange: vi.fn(),
        tourStepsByPath: {
          [stream.files[0].path]: { stepIndex: 1, priority: "must_review" },
          [stream.files[1].path]: { stepIndex: 2, reviewed: true, priority: "related" },
          [stream.files[2].path]: { stepIndex: 3, skipped: true, priority: "skip_recommended" },
        },
      }),
    );

    expect(sidebarHtml).toContain('data-testid="tour-step-badge"');
    expect(sidebarHtml).toContain(">1<");
    expect(sidebarHtml).toContain('data-testid="tour-step-reviewed"');
    expect(sidebarHtml).toContain("確認済み");
    expect(sidebarHtml).toContain('data-testid="tour-step-skipped"');
    expect(sidebarHtml).toContain("スキップ");
    expect(sidebarHtml).toContain("opacity-60");

    const screenWithSlotsHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo: null,
        layoutMode: "split",
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        tourBarSlot: createElement("div", { "data-testid": "mock-tour-bar" }, "ガイド付きレビュー"),
        topBannerSlot: createElement(
          "div",
          { "data-testid": "mock-top-banner" },
          "このファイルの説明を生成しますか？",
        ),
        highlightedAnchor: {
          file_path: stream.files[0].path,
          start_line: 6,
          end_line: 7,
        },
        renderHunkAfterAnchorSlot: vi.fn(),
      }),
    );
    expect(screenWithSlotsHtml).toContain('data-testid="diff-tour-bar-slot"');
    expect(screenWithSlotsHtml).toContain("ガイド付きレビュー");
    expect(screenWithSlotsHtml).toContain('data-testid="diff-top-banner-slot"');
    expect(screenWithSlotsHtml).toContain("このファイルの説明を生成しますか？");

    const splitHighlightHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: stream.files[0].rows[5],
        isSelected: false,
        isHighlighted: true,
        showHighlightedBadge: true,
        onSelectLine: vi.fn(),
      }),
    );
    expect(splitHighlightHtml).toContain('data-highlighted="true"');
    expect(splitHighlightHtml).toContain("ring-cyan-400/80");
    expect(splitHighlightHtml).toContain("border-l-cyan-400");
    expect(splitHighlightHtml).toContain('data-testid="highlighted-anchor-badge"');
    expect(splitHighlightHtml).toContain("指差し確認中");

    const unifiedHighlightHtml = renderToStaticMarkup(
      createElement(UnifiedDiffRowView, {
        side: "insert",
        lineNoOld: null,
        lineNoNew: 6,
        marker: "+",
        text: stream.files[0].rows[5].right_text,
        tokens: stream.files[0].rows[5].right_tokens,
        isSelected: false,
        isHighlighted: true,
        showHighlightedBadge: true,
        onSelectLine: vi.fn(),
      }),
    );
    expect(unifiedHighlightHtml).toContain('data-highlighted="true"');
    expect(unifiedHighlightHtml).toContain("指差し確認中");

    expect(`${sidebarHtml}${screenWithSlotsHtml}${splitHighlightHtml}`).not.toMatch(/whisper/i);
  });

  it("extracts selected lines text by side, computes drag ranges, and resolves selection states", () => {
    const stream = makeSampleStream();
    const file = stream.files[0];

    const rightRangeAnchor = computeDraggedAnchor(file.path, 8, 5);
    expect(rightRangeAnchor).toEqual({
      file_path: file.path,
      start_line: 5,
      end_line: 8,
    });
    expect(isMultiLineAnchor(rightRangeAnchor)).toBe(true);
    expect(isMultiLineAnchor({ file_path: file.path, start_line: 5, end_line: 5 })).toBe(false);
    expect(
      isSameAnchor(rightRangeAnchor, { file_path: file.path, start_line: 5, end_line: 8 }),
    ).toBe(true);
    expect(
      isSameAnchor(rightRangeAnchor, { file_path: file.path, start_line: 5, end_line: 7 }),
    ).toBe(false);
    expect(formatAnchorLineRangeLabel(rightRangeAnchor)).toBe("L5–L8");
    expect(formatAnchorLineRangeLabel({ file_path: file.path, start_line: 5, end_line: 5 })).toBe(
      "L5",
    );

    const rightSide: DiffSelectionSide = "right";
    expect(
      extractSelectedLinesText(
        file,
        { file_path: file.path, start_line: 5, end_line: 8 },
        rightSide,
      ),
    ).toBe(
      ["  // ready", "  const prevLine = row.leftText;", "  const visible = lines;"].join("\n"),
    );

    const leftSide: DiffSelectionSide = "left";
    expect(
      extractSelectedLinesText(
        file,
        { file_path: file.path, start_line: 6, end_line: 8 },
        leftSide,
      ),
    ).toBe(
      [
        "  const oldText = row.before;",
        "  const deprecated = true;",
        "  const visible = lines;",
      ].join("\n"),
    );

    expect(
      extractSelectedLinesText(
        file,
        { file_path: "other.ts", start_line: 1, end_line: 2 },
        "right",
      ),
    ).toBe("");
    expect(
      extractSelectedLinesText(
        stream.files[2],
        { file_path: stream.files[2].path, start_line: 1, end_line: 1 },
        "right",
      ),
    ).toBe("");

    expect(getLineSelectionState(file.path, 5, rightRangeAnchor)).toEqual({
      mode: "range",
      isStart: true,
      isEnd: false,
    });
    expect(getLineSelectionState(file.path, 6, rightRangeAnchor)).toEqual({
      mode: "range",
      isStart: false,
      isEnd: false,
    });
    expect(getLineSelectionState(file.path, 8, rightRangeAnchor)).toEqual({
      mode: "range",
      isStart: false,
      isEnd: true,
    });
    expect(
      getLineSelectionState(file.path, 6, { file_path: file.path, start_line: 6, end_line: 6 }),
    ).toEqual({
      mode: "focus",
      isStart: true,
      isEnd: true,
    });

    const deleteRow = file.rows[6];
    expect(resolveRowLineNumberForSide(deleteRow, "left")).toBe(7);
    expect(resolveRowLineNumberForSide(deleteRow, "right")).toBeNull();
    expect(inferAnchorSideForFile(file, { file_path: file.path, start_line: 6, end_line: 6 })).toBe(
      "right",
    );
    expect(
      inferAnchorSideForFile(file, { file_path: file.path, start_line: 16, end_line: 16 }),
    ).toBe("right");
    expect(inferAnchorSideForFile(file, { file_path: file.path, start_line: 7, end_line: 7 })).toBe(
      "left",
    );
  });

  it("renders yellow focus and amber range highlights while preserving emerald/red diff colors and range action trigger", () => {
    const stream = makeSampleStream();
    const contextRow = stream.files[0].rows[0];
    const modifyRow = stream.files[0].rows[5];
    const insertRow = stream.files[0].rows[16];
    const deleteRow = stream.files[0].rows[6];

    // Backward-compatible focus mode via isSelected only
    const legacyFocusSplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: contextRow,
        isSelected: true,
        onSelectLine: vi.fn(),
      }),
    );
    expect(legacyFocusSplitHtml).toContain('data-selection-mode="focus"');
    expect(legacyFocusSplitHtml).toContain("bg-yellow-300/20");
    expect(legacyFocusSplitHtml).toContain("text-yellow-100");
    expect(legacyFocusSplitHtml).toContain("border-l-yellow-300/90");
    expect(legacyFocusSplitHtml).toContain("ring-yellow-300/60");
    expect(legacyFocusSplitHtml).toContain("bg-yellow-300/[0.08]");

    // Focus on modify/insert/delete must preserve emerald & red backgrounds
    const focusInsertSplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: insertRow,
        isSelected: true,
        selectionMode: "focus",
        selectionSide: "right",
        onSelectLine: vi.fn(),
      }),
    );
    expect(focusInsertSplitHtml).toContain("bg-emerald-500/18");
    expect(focusInsertSplitHtml).toContain("text-emerald-400");
    expect(focusInsertSplitHtml).toContain("bg-yellow-300/20");
    expect(focusInsertSplitHtml).toContain("border-l-yellow-300/90");
    expect(focusInsertSplitHtml).not.toContain("bg-yellow-300/[0.08]");

    const focusDeleteUnifiedHtml = renderToStaticMarkup(
      createElement(UnifiedDiffRowView, {
        side: "delete",
        lineNoOld: deleteRow.left_line_no ?? null,
        lineNoNew: null,
        marker: "-",
        text: deleteRow.left_text,
        tokens: deleteRow.left_tokens,
        isSelected: true,
        selectionMode: "focus",
        selectionSide: "left",
        onSelectLine: vi.fn(),
      }),
    );
    expect(focusDeleteUnifiedHtml).toContain("bg-red-500/18");
    expect(focusDeleteUnifiedHtml).toContain("text-red-400");
    expect(focusDeleteUnifiedHtml).toContain("bg-yellow-300/20");
    expect(focusDeleteUnifiedHtml).not.toContain("bg-yellow-300/[0.08]");

    // Multi-line range selection: start, end with compact action trigger, and green/red preserved
    const rangeStartSplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: contextRow,
        isSelected: true,
        selectionMode: "range",
        selectionSide: "right",
        isSelectionStart: true,
        isSelectionEnd: false,
        onSelectLine: vi.fn(),
      }),
    );
    expect(rangeStartSplitHtml).toContain('data-selection-mode="range"');
    expect(rangeStartSplitHtml).toContain("bg-amber-400/35");
    expect(rangeStartSplitHtml).toContain("text-amber-50");
    expect(rangeStartSplitHtml).toContain("border-l-amber-400");
    expect(rangeStartSplitHtml).toContain("border-t-amber-400/85");
    expect(rangeStartSplitHtml).toContain("ring-amber-400/55");
    expect(rangeStartSplitHtml).toContain("bg-amber-400/18");

    const rangeEndModifySplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: modifyRow,
        isSelected: true,
        selectionMode: "range",
        selectionSide: "right",
        isSelectionStart: false,
        isSelectionEnd: true,
        rangeActionLabel: "L1–L6 にコメント / AI質問",
        onRangeActionClick: vi.fn(),
        onSelectLine: vi.fn(),
      }),
    );
    expect(rangeEndModifySplitHtml).toContain("bg-emerald-500/18");
    expect(rangeEndModifySplitHtml).toContain("bg-red-500/18");
    expect(rangeEndModifySplitHtml).toContain("border-b-amber-400/85");
    expect(rangeEndModifySplitHtml).toContain('data-testid="range-selection-action-btn"');
    expect(rangeEndModifySplitHtml).toContain("L1–L6 にコメント / AI質問");

    const rangeUnifiedInsertHtml = renderToStaticMarkup(
      createElement(UnifiedDiffRowView, {
        side: "insert",
        lineNoOld: null,
        lineNoNew: 16,
        marker: "+",
        text: insertRow.right_text,
        tokens: insertRow.right_tokens,
        isSelected: true,
        selectionMode: "range",
        selectionSide: "right",
        isSelectionStart: false,
        isSelectionEnd: true,
        rangeActionLabel: "L14–L16 にコメント / AI質問",
        onRangeActionClick: vi.fn(),
        onSelectLine: vi.fn(),
      }),
    );
    expect(rangeUnifiedInsertHtml).toContain("bg-emerald-500/18");
    expect(rangeUnifiedInsertHtml).toContain("bg-amber-400/35");
    expect(rangeUnifiedInsertHtml).toContain("border-b-amber-400/85");
    expect(rangeUnifiedInsertHtml).toContain("L14–L16 にコメント / AI質問");
    expect(rangeUnifiedInsertHtml).not.toContain("bg-amber-400/18");

    // Highlighted insert row must keep emerald background and subtle cyan overlay
    const highlightedInsertSplitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: insertRow,
        isSelected: false,
        isHighlighted: true,
        showHighlightedBadge: true,
        onSelectLine: vi.fn(),
      }),
    );
    expect(highlightedInsertSplitHtml).toContain("bg-cyan-500/[0.06]");
    expect(highlightedInsertSplitHtml).toContain("bg-emerald-500/18");

    // DiffScreen selectedAnchor chip shows line span and side
    const screenAnchorChipHtml = renderToStaticMarkup(
      createElement(DiffScreen, {
        repo: null,
        layoutMode: "split",
        sidebarOpen: true,
        onToggleSidebar: vi.fn(),
        onBackToGraph: vi.fn(),
        selectedAnchor: {
          file_path: "src/diff-engine/fullFileRenderer.ts",
          start_line: 71,
          end_line: 75,
        },
        selectedSide: "left",
      }),
    );
    expect(screenAnchorChipHtml).toContain("fullFileRenderer.ts:L71–L75 (LEFT)");
    expect(
      `${legacyFocusSplitHtml}${focusInsertSplitHtml}${focusDeleteUnifiedHtml}${rangeStartSplitHtml}${rangeEndModifySplitHtml}${rangeUnifiedInsertHtml}${screenAnchorChipHtml}`,
    ).not.toMatch(/whisper/i);
  });
});

describe("diffModel: memory-bounded catalog, context dedup fallback & typed index maps", () => {
  it("strips diff rows from catalog skeletons when merging loaded files", () => {
    const stream = makeSampleStream();
    const loadedFile = stream.files[0];
    expect(loadedFile.rows.length).toBeGreaterThan(0);

    const skeleton = toCatalogSkeleton(loadedFile);
    expect(skeleton.rows).toEqual([]);
    expect(skeleton.additions).toBe(loadedFile.additions);
    expect(skeleton.deletions).toBe(loadedFile.deletions);

    // Merging into an empty catalog must still drop rows so catalog never pins diff payloads
    const fromEmpty = mergeLoadedFilesIntoCatalog([], [loadedFile, stream.files[1]]);
    expect(fromEmpty).toHaveLength(2);
    expect(fromEmpty.every((file) => file.rows.length === 0)).toBe(true);

    // Merging into an existing catalog updates stats while keeping rows empty
    const existingCatalog = [
      {
        ...skeleton,
        additions: 0,
        deletions: 0,
        old_line_count: 0,
        new_line_count: 0,
      },
    ];
    const updated = mergeLoadedFilesIntoCatalog(existingCatalog, [loadedFile]);
    expect(updated).toHaveLength(1);
    expect(updated[0].rows).toEqual([]);
    expect(updated[0].additions).toBe(loadedFile.additions);
    expect(updated[0].new_line_count).toBe(loadedFile.new_line_count);
  });

  it("reconstructs right-side text from left_text for deduplicated context rows", () => {
    const dedupContextRow: SplitDiffRow = {
      row_index: 0,
      kind: "context",
      left_line_no: 12,
      right_line_no: 12,
      left_text: "const shared = computeValue();",
      right_text: "",
      left_tokens: [],
      right_tokens: [],
    };

    const cells = getSplitRowCells(dedupContextRow);
    expect(cells.leftText).toBe("const shared = computeValue();");
    expect(cells.rightText).toBe("const shared = computeValue();");

    // Split view renders the deduplicated context text on both left and right panes
    const splitHtml = renderToStaticMarkup(
      createElement(SplitDiffRowView, {
        row: dedupContextRow,
        isSelected: false,
        onSelectLine: vi.fn(),
      }),
    );
    expect((splitHtml.match(/const shared = computeValue\(\);/g) ?? []).length).toBe(2);

    const file: FullFileDiff = {
      ...makeSampleStream().files[0],
      rows: [dedupContextRow],
    };
    expect(
      extractSelectedLinesText(
        file,
        { file_path: file.path, start_line: 12, end_line: 12 },
        "right",
      ),
    ).toBe("const shared = computeValue();");
    expect(
      extractSelectedLinesText(
        file,
        { file_path: file.path, start_line: 12, end_line: 12 },
        "left",
      ),
    ).toBe("const shared = computeValue();");

    // Unified mode flattening also recovers text from left_text when right_text is empty
    const unified = flattenDiffStream(
      {
        ...makeSampleStream(),
        files: [file],
        total_rows: 1,
      },
      { layoutMode: "unified" },
    );
    const unifiedRow = unified.items.find((item) => item.kind === "unified-row");
    expect(unifiedRow?.kind === "unified-row" ? unifiedRow.text : "").toBe(
      "const shared = computeValue();",
    );
  });

  it("uses compact file-indexed item IDs and Int32Array row mappings in flattenDiffStream", () => {
    const stream = makeSampleStream();
    const flattened = flattenDiffStream(stream, { layoutMode: "split" });

    expect(flattened.streamRowToVirtualIndex).toBeInstanceOf(Int32Array);
    expect(flattened.virtualIndexToStreamRow).toBeInstanceOf(Int32Array);
    expect(flattened.streamRowToVirtualIndex[0]).toBe(1);
    expect(flattened.virtualIndexToStreamRow[1]).toBe(0);

    const ids = flattened.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    const firstRowItem = flattened.items.find((item) => item.kind === "split-row");
    expect(firstRowItem?.id).toBe("s:0:0");
  });

  it("enables dynamic row measurement only when wrap or inline/hunk slots are active", () => {
    expect(
      hasDynamicDiffRowMeasurement({
        wrapLines: false,
        hasInlineSlot: false,
        hasHunkAfterAnchorSlot: false,
      }),
    ).toBe(false);
    expect(
      hasDynamicDiffRowMeasurement({
        wrapLines: true,
        hasInlineSlot: false,
        hasHunkAfterAnchorSlot: false,
      }),
    ).toBe(true);
    expect(
      hasDynamicDiffRowMeasurement({
        wrapLines: false,
        hasInlineSlot: true,
        hasHunkAfterAnchorSlot: false,
      }),
    ).toBe(true);
    expect(
      hasDynamicDiffRowMeasurement({
        wrapLines: false,
        hasInlineSlot: false,
        hasHunkAfterAnchorSlot: true,
      }),
    ).toBe(true);
  });
});

describe("diffModel: pixel-accurate minimap viewport band & WebKitGTK selection leak guard", () => {
  function makeLargeSingleFileStream(totalRows: number): ModuleDiffStream {
    const rows: SplitDiffRow[] = [];
    for (let i = 0; i < totalRows; i += 1) {
      const isModifyBeforeViewport = i >= 995 && i <= 999;
      const isModifyInsideViewport = i === 1024;
      const isModifyAfterViewport = i === 1050;
      if (isModifyBeforeViewport || isModifyInsideViewport || isModifyAfterViewport) {
        rows.push({
          row_index: i,
          kind: "modify",
          left_line_no: i + 1,
          right_line_no: i + 1,
          left_text: `const oldVal_${i} = 1;`,
          right_text: `const newVal_${i} = 2;`,
          left_tokens: [],
          right_tokens: [],
        });
      } else {
        rows.push(makeContextRow(i, i + 1, `const unchanged_${i} = true;`));
      }
    }
    return {
      target: { kind: "working_tree" },
      files: [
        {
          path: "src/large/module.ts",
          old_path: null,
          module_path: "src/large",
          file_name: "module.ts",
          status: "modified",
          is_binary: false,
          old_line_count: totalRows,
          new_line_count: totalRows,
          additions: 7,
          deletions: 7,
          hidden_lines: 0,
          rows,
        },
      ],
      total_rows: totalRows,
      total_additions: 7,
      total_deletions: 7,
      minimap: [
        { row_offset: 0, row_span: 1, kind: "file_boundary", file_path: "src/large/module.ts" },
        { row_offset: 995, row_span: 5, kind: "modify", file_path: "src/large/module.ts" },
        { row_offset: 1024, row_span: 1, kind: "modify", file_path: "src/large/module.ts" },
        { row_offset: 1050, row_span: 1, kind: "modify", file_path: "src/large/module.ts" },
      ],
    };
  }

  it("excludes overscan rows and sticky header occlusion so markers outside visible lines never enter the minimap frame", () => {
    const totalRows = 1700;
    const stream = makeLargeSingleFileStream(totalRows);
    const flattened = flattenDiffStream(stream, { layoutMode: "split" });
    const maxRow = resolveMinimapMaxRow(stream.minimap, flattened.totalStreamRows);
    const bars = computeMinimapLayout(stream.minimap, flattened.totalStreamRows);

    // Viewport displays lines 1005..1045 (0-based streamRow 1004..1044, 41 rows) below 36px sticky header.
    // Virtualizer mounts 12 overscan rows above and below (virtual indices 993..1057).
    const firstVisibleStreamRow = 1004;
    const visibleLineCount = 41;
    const firstVisibleRowStartPx = FILE_HEADER_HEIGHT + firstVisibleStreamRow * DIFF_ROW_HEIGHT;
    const scrollTop = firstVisibleRowStartPx - FILE_HEADER_HEIGHT;
    const clientHeight = FILE_HEADER_HEIGHT + visibleLineCount * DIFF_ROW_HEIGHT;

    const virtualItems: VirtualItemViewportRange[] = [];
    for (let vIdx = 993; vIdx <= 1057; vIdx += 1) {
      const start = FILE_HEADER_HEIGHT + (vIdx - 1) * DIFF_ROW_HEIGHT;
      virtualItems.push({
        index: vIdx,
        start,
        end: start + DIFF_ROW_HEIGHT,
        size: DIFF_ROW_HEIGHT,
      });
    }

    const band = computePreciseViewportBand({
      virtualItems,
      scrollTop,
      clientHeight,
      stickyHeaderHeight: FILE_HEADER_HEIGHT,
      result: flattened,
      maxRow,
    });

    expect(band.topPct).toBeCloseTo((1004 / totalRows) * 100, 4);
    expect(band.heightPct).toBeCloseTo((41 / totalRows) * 100, 4);
    // Must not inflate a 2.41% viewport to 4%
    expect(band.heightPct).toBeLessThan(3);

    const beforeBar = bars[1]; // rows 995..999 (above visible line 1005, inside overscan!)
    const insideBar = bars[2]; // row 1024 (visible line 1025)
    const afterBar = bars[3]; // row 1050 (below visible line 1045, inside bottom overscan!)

    expect(beforeBar.topPct + beforeBar.heightPct).toBeLessThan(band.topPct);
    expect(insideBar.topPct).toBeGreaterThanOrEqual(band.topPct);
    expect(insideBar.topPct).toBeLessThanOrEqual(band.topPct + band.heightPct);
    expect(afterBar.topPct).toBeGreaterThan(band.topPct + band.heightPct);
  });

  it("centers minimap click jumps in the visible code area below the sticky header", () => {
    const clientHeight = FILE_HEADER_HEIGHT + 40 * DIFF_ROW_HEIGHT;
    const targetRowOffsetPx = FILE_HEADER_HEIGHT + 1000 * DIFF_ROW_HEIGHT;
    const centeredScrollTop = computeCenteredMinimapScrollOffset({
      itemOffset: targetRowOffsetPx,
      itemHeight: DIFF_ROW_HEIGHT,
      clientHeight,
      stickyHeaderHeight: FILE_HEADER_HEIGHT,
    });

    // Visible code center should align with the target row midpoint.
    const visibleCodeCenterPx =
      centeredScrollTop + FILE_HEADER_HEIGHT + (clientHeight - FILE_HEADER_HEIGHT) / 2;
    expect(visibleCodeCenterPx).toBeCloseTo(targetRowOffsetPx + DIFF_ROW_HEIGHT / 2, 4);
  });

  it("maps unified modify rows and collapsed hunks accurately in computePreciseViewportBand", () => {
    const stream = makeSampleStream();
    const unified = flattenDiffStream(stream, { layoutMode: "unified" });
    let cursorY = 0;
    const allVirtualItems: VirtualItemViewportRange[] = unified.items.map((item, idx) => {
      const size =
        item.kind === "file-header"
          ? FILE_HEADER_HEIGHT
          : item.kind === "binary-notice" || item.kind === "empty-file-notice"
            ? 56
            : DIFF_ROW_HEIGHT;
      const range = { index: idx, start: cursorY, end: cursorY + size, size };
      cursorY += size;
      return range;
    });

    const topBand = computePreciseViewportBand({
      virtualItems: allVirtualItems,
      scrollTop: 0,
      clientHeight: FILE_HEADER_HEIGHT + 5 * DIFF_ROW_HEIGHT,
      stickyHeaderHeight: FILE_HEADER_HEIGHT,
      result: unified,
    });
    expect(topBand.topPct).toBeCloseTo(0, 4);
    expect(topBand.heightPct).toBeGreaterThan(0);
    expect(topBand.topPct + topBand.heightPct).toBeLessThanOrEqual(100);
  });

  it("renders DiffMinimap with overflow-hidden, minimum frame height, and no transition lag", () => {
    const stream = makeSampleStream();
    const html = renderToStaticMarkup(
      createElement(DiffMinimap, {
        bars: computeMinimapLayout(stream.minimap, stream.total_rows),
        viewportBand: { topPct: 10, heightPct: 2.5 },
        totalRows: stream.total_rows,
        onJumpRatio: vi.fn(),
      }),
    );
    expect(html).toContain('data-testid="minimap-viewport-frame"');
    expect(html).toContain("overflow-hidden");
    expect(html).toContain("min-height:6px");
    expect(html).not.toContain("transition-[top,height]");
  });

  it("clears native selections inside the virtualized diff container while preserving sidebar and inline input selections", () => {
    const makeNode = (tagName: string, inInlineSlot = false): Node => {
      const node = {
        nodeType: 1,
        tagName,
        isContentEditable: false,
        closest: (selector: string) => {
          if (inInlineSlot && selector.includes("data-diff-inline-slot")) return {};
          if (tagName === "TEXTAREA" && selector.includes("textarea")) return {};
          if (tagName === "INPUT" && selector.includes("input")) return {};
          return null;
        },
      };
      return node as unknown as Node;
    };

    const codeSpan = makeNode("SPAN");
    const inlineTextarea = makeNode("TEXTAREA", true);
    const outsideSpan = makeNode("SPAN");
    const container = {
      contains: (node: Node | null) => node === codeSpan || node === inlineTextarea,
    };

    // 1. Selection inside code row -> cleared
    const removeCodeRanges = vi.fn();
    expect(
      clearStaleDiffSelection(container, {
        rangeCount: 1,
        anchorNode: codeSpan,
        focusNode: codeSpan,
        removeAllRanges: removeCodeRanges,
      }),
    ).toBe(true);
    expect(removeCodeRanges).toHaveBeenCalledTimes(1);

    // 2. Selection promoted directly to container node (WebKitGTK detached row leak) -> cleared
    const removeContainerRanges = vi.fn();
    expect(
      clearStaleDiffSelection(container, {
        rangeCount: 1,
        anchorNode: container as unknown as Node,
        focusNode: codeSpan,
        removeAllRanges: removeContainerRanges,
      }),
    ).toBe(true);
    expect(removeContainerRanges).toHaveBeenCalledTimes(1);

    // 3. Selection inside inline review card textarea -> preserved
    const removeInlineRanges = vi.fn();
    expect(
      clearStaleDiffSelection(
        container,
        {
          rangeCount: 1,
          anchorNode: inlineTextarea,
          focusNode: inlineTextarea,
          removeAllRanges: removeInlineRanges,
        },
        inlineTextarea as unknown as Element,
      ),
    ).toBe(false);
    expect(removeInlineRanges).not.toHaveBeenCalled();

    // 4. Selection outside diff container (e.g. sidebar) -> preserved
    const removeOutsideRanges = vi.fn();
    expect(
      clearStaleDiffSelection(container, {
        rangeCount: 1,
        anchorNode: outsideSpan,
        focusNode: outsideSpan,
        removeAllRanges: removeOutsideRanges,
      }),
    ).toBe(false);
    expect(removeOutsideRanges).not.toHaveBeenCalled();
  });
});
