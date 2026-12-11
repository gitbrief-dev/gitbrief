import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FullFileDiff, SplitDiffRow, TokenSpan } from "../../generated/bindings";
import { MarkdownDiffPreview } from "./MarkdownDiffPreview";

function reviewDocument(rows: SplitDiffRow[], status: FullFileDiff["status"] = "modified") {
  return renderToStaticMarkup(
    <MarkdownDiffPreview
      file={{
        path: "docs/guide.md",
        old_path: null,
        module_path: "docs",
        file_name: "guide.md",
        status,
        is_binary: false,
        old_line_count: rows.filter((row) => row.left_line_no != null).length,
        new_line_count: rows.filter((row) => row.right_line_no != null).length,
        additions: rows.filter((row) => row.kind === "insert" || row.kind === "modify").length,
        deletions: rows.filter((row) => row.kind === "delete" || row.kind === "modify").length,
        hidden_lines: 0,
        rows,
      }}
    />,
  );
}

function row(
  kind: SplitDiffRow["kind"],
  left: [number, string] | null,
  right: [number, string] | null,
  leftTokens: TokenSpan[] = [],
  rightTokens: TokenSpan[] = [],
): SplitDiffRow {
  return {
    kind,
    row_index: 0,
    left_line_no: left?.[0] ?? null,
    left_text: left?.[1] ?? "",
    left_tokens: leftTokens,
    right_line_no: right?.[0] ?? null,
    right_text: right?.[1] ?? "",
    right_tokens: rightTokens,
  };
}

describe("文書の変更を普段読む形で見比べる", () => {
  it("複数行の段落と行番号がずれた先の変更をそれぞれの側で辿れる", () => {
    const html = reviewDocument([
      row("context", [1, "# 申請手順"], [1, ""]),
      row("context", [2, ""], [2, ""]),
      row("context", [3, "共通の案内。"], [3, ""]),
      row(
        "modify",
        [4, "窓口へ **持参** する。"],
        [4, "窓口へ **送付** する。"],
        [
          { text: "窓口へ **", changed: false },
          { text: "持参", changed: true },
          { text: "** する。", changed: false },
        ],
        [
          { text: "窓口へ **", changed: false },
          { text: "送付", changed: true },
          { text: "** する。", changed: false },
        ],
      ),
      row("context", [5, ""], [5, ""]),
      row("context", [6, "- 共通の項目"], [6, ""]),
      row("insert", null, [7, "- 追加の項目"]),
      row("context", [7, "- 共通の次の項目"], [8, ""]),
      row("context", [8, ""], [9, ""]),
      row(
        "modify",
        [9, "受付は &amp; 月曜。"],
        [10, "受付は &amp; 金曜。"],
        [
          { text: "受付は &amp; ", changed: false },
          { text: "月曜", changed: true },
          { text: "。", changed: false },
        ],
        [
          { text: "受付は &amp; ", changed: false },
          { text: "金曜", changed: true },
          { text: "。", changed: false },
        ],
      ),
      row("context", [10, ""], [11, ""]),
      row("context", [11, "| 区分 | 内容 |"], [12, ""]),
      row("context", [12, "| --- | --- |"], [13, ""]),
      row("delete", [13, "| 旧 | 廃止 |"], null),
      row("context", [14, "| 共通 | 継続 |"], [14, ""]),
    ]);

    expect(html).toContain('aria-label="変更前"');
    expect(html).toContain('aria-label="変更後"');
    expect(html.match(/<h1>申請手順<\/h1>/g)).toHaveLength(2);
    expect(html).toContain(
      '共通の案内。\n窓口へ <strong><mark data-markdown-change="delete">持参</mark></strong> する。',
    );
    expect(html).toContain('<strong><mark data-markdown-change="insert">送付</mark></strong>');
    expect(html).toContain("<li>共通の項目</li>");
    expect(html).toContain('<li><mark data-markdown-change="insert">追加の項目</mark></li>');
    expect(html).toContain("<li>共通の次の項目</li>");
    expect(html).toContain('受付は &amp; <mark data-markdown-change="delete">月曜</mark>。');
    expect(html).toContain('受付は &amp; <mark data-markdown-change="insert">金曜</mark>。');
    expect(html.match(/<th>区分<\/th>/g)).toHaveLength(2);
    expect(html).toContain('<td><mark data-markdown-change="delete">廃止</mark></td>');
    expect(html).toContain("<td>継続</td>");
  });

  it("文書全体の追加と削除は空の文書と区別できる", () => {
    const added = reviewDocument([row("insert", null, [1, "新しい文書"])], "added");
    expect(added).toContain("変更前の文書はありません");
    expect(added).toContain('<mark data-markdown-change="insert">新しい文書</mark>');

    const deleted = reviewDocument([row("delete", [1, "削除した文書"], null)], "deleted");
    expect(deleted).toContain("変更後の文書はありません");
    expect(deleted).toContain('<mark data-markdown-change="delete">削除した文書</mark>');
  });

  it("文字参照そのものが変わったときに、表示した文字だけに色を付ける", () => {
    const html = reviewDocument([
      row("context", [1, "共通の案内。"], [1, ""]),
      row(
        "modify",
        [2, "窓口 &copy;"],
        [2, "窓口 &reg;"],
        [
          { text: "窓口 &", changed: false },
          { text: "copy", changed: true },
          { text: ";", changed: false },
        ],
        [
          { text: "窓口 &", changed: false },
          { text: "reg", changed: true },
          { text: ";", changed: false },
        ],
      ),
    ]);
    expect(html).toContain('共通の案内。\n窓口 <mark data-markdown-change="delete">©</mark>');
    expect(html).toContain('共通の案内。\n窓口 <mark data-markdown-change="insert">®</mark>');
  });

  it("文書中のリンクや外部画像をプレビューだけで開かない", () => {
    const html = reviewDocument(
      [
        row("insert", null, [1, "[資料](https://example.test/report)"]),
        row("insert", null, [2, "![説明図](https://example.test/image.png)"]),
      ],
      "added",
    );
    expect(html).toContain("資料");
    expect(html).toContain("説明図");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<img");
  });
});
