import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  FullFileDiff,
  ModuleDiffStream,
  RepoSummary,
  SplitDiffRow,
} from "../../generated/bindings";
import { DiffMinimap } from "./DiffMinimap";
import { DiffScreen } from "./DiffScreen";
import {
  buildModuleTree,
  computeMinimapLayout,
  computeUpdatedAnchor,
  computeViewportBand,
  findActiveChangeBlock,
  flattenDiffStream,
  formatDiffTargetLabel,
  getFileStatusMeta,
  getSplitRowCells,
  isLineInAnchor,
  minimapRatioToVirtualIndex,
  resolveNextChangeBlockIndex,
} from "./diffModel";
import { ModuleSidebar } from "./ModuleSidebar";
import { SplitDiffRowView, TokenizedLine, UnifiedDiffRowView } from "./TokenizedLine";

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
  });
});
