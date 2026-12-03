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
  it("rewrites private repository attachment URLs for both Markdown and raw HTML img tags", () => {
    const mdRaw = "https://github.com/user-attachments/assets/4788b55d-93a6-4e1e-9341-b86113d1dcb8";
    const htmlRaw =
      "https://github.com/example/repo/assets/123/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const mdSigned =
      "https://private-user-images.githubusercontent.com/1/1-4788b55d-93a6-4e1e-9341-b86113d1dcb8.png?jwt=abc&sig=1";
    const htmlSigned =
      "https://private-user-images.githubusercontent.com/1/2-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png?jwt=xyz&sig=2";
    const body = `![確認](${mdRaw})\n\n<img alt="実画面" src="${htmlRaw}" />`;
    const html = renderToStaticMarkup(
      <ReviewMarkdown
        body={body}
        url={url}
        resolvedImages={{ [mdRaw]: mdSigned, [htmlRaw]: htmlSigned }}
        onError={() => {}}
      />,
    );
    expect(html).toContain(
      "https://private-user-images.githubusercontent.com/1/1-4788b55d-93a6-4e1e-9341-b86113d1dcb8.png?jwt=abc&amp;sig=1",
    );
    expect(html).toContain(
      "https://private-user-images.githubusercontent.com/1/2-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png?jwt=xyz&amp;sig=2",
    );
    expect(html).not.toContain(mdRaw);
    expect(html).not.toContain(htmlRaw);
  });
});
