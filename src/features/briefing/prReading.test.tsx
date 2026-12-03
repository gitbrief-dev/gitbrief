import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewMarkdown, reviewWebUrl } from "./ReviewMarkdown";

describe("PR原文のMarkdown", () => {
  const url = "https://github.com/example/repo/pull/7";
  it("keeps GFM and source lines while sanitizing raw HTML and non-web links", () => {
    const body =
      '## 完了条件\n\n- [x] 確認済み\n\n|項目|結果|\n|---|---|\n|入力|成功|\n\n<script>alert(1)</script>\n\n<img alt="図" src="https://example.org/c.png" onerror="alert(2)">\n\n[外部](javascript:alert(3))';
    const html = renderToStaticMarkup(<ReviewMarkdown body={body} url={url} onError={() => {}} />);
    expect(html).toContain('data-line="1"');
    expect(html).toContain("完了条件</h2>");
    expect(html).toContain("<table");
    expect(html).toContain('type="checkbox"');
    expect(html).not.toMatch(/<script|onerror|javascript:|alert\(1\)/i);
  });
  it("resolves relative source links and images without command or file protocols", () => {
    expect(reviewWebUrl("docs/p.png", url, true)).toBe(
      "https://github.com/example/repo/raw/HEAD/docs/p.png",
    );
    expect(reviewWebUrl("docs/readme.md", url)).toBe(
      "https://github.com/example/repo/blob/HEAD/docs/readme.md",
    );
    expect(reviewWebUrl("file:///tmp/key", url)).toBe("");
    expect(reviewWebUrl("https://user:pass@example.org", url)).toBe("");
  });
});
