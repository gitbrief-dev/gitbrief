import { expect, it } from "vitest";
import { documentDiff, openGitBrief } from "../../test/openGitBrief";
import { PREVIEW_GRAPH_SNAPSHOT } from "../graph/mockData";

it("左右で手順の違いを読め、壊れた図は原文を残し、Text に戻れる", async () => {
  const fence = "```mermaid",
    end = "```";
  const file = documentDiff("guide.md", [
    "# 確認手順",
    fence,
    "flowchart LR",
    ["A[申請] --> C[公開]", "A[申請] --> B[承認] --> C[公開]"],
    end,
    "",
    fence,
    ["graph TD; X-->Y", "graph TD; X-->["],
    end,
    "",
    fence,
    "sequenceDiagram",
    "Alice->>Bob: Hello",
    end,
    "",
    [fence, null],
    ["graph LR; Old-->Only", null],
    [end, null],
    "",
    [null, fence],
    [null, "graph LR; New-->Only"],
    [null, end],
    "",
    "```ts",
    "const sample = 1;",
    end,
    "最後の段落",
  ]);
  const { page, external } = await openGitBrief(PREVIEW_GRAPH_SNAPSHOT, [
    file,
    documentDiff("next.md", [["次の文書", "別の手順"]]),
  ]);
  await page
    .getByRole("button", { name: /Open Full Diff/ })
    .first()
    .click();
  await page.getByText("guide.md", { exact: true }).first().click();
  await page.getByRole("button", { name: "Preview" }).click();
  const pane = (label: string) =>
    page.locator("section").and(page.getByLabel(label, { exact: true }));
  const before = pane("変更前"),
    after = pane("変更後");
  const diagrams = async (label: string) =>
    pane(label)
      .locator("img")
      .evaluateAll((images) =>
        images.map((img) => {
          if (!(img instanceof HTMLImageElement)) throw Error("画像を確認できません");
          const svg = decodeURIComponent(img.src.split(",")[1]);
          const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
          return {
            labels: Array.from(doc.querySelectorAll("text"), (node) => node.textContent).join(" "),
            edges: Array.from(doc.querySelectorAll("path.flowchart-link"), (path) =>
              path.id.replace(/^diagram\d+-/, ""),
            ),
            loaded: img.complete && img.naturalWidth > 0,
            change: img.closest("[data-markdown-change]")?.getAttribute("data-markdown-change"),
          };
        }),
      );
  await expect
    .poll(async () => (await diagrams("変更前")).filter((d) => d.loaded).length, { timeout: 10000 })
    .toBe(4);
  await expect
    .poll(async () => (await diagrams("変更後")).filter((d) => d.loaded).length, { timeout: 10000 })
    .toBe(3);
  const [old, now] = await Promise.all([diagrams("変更前"), diagrams("変更後")]);
  expect(old[0]).toMatchObject({
    labels: expect.stringMatching(/申請.*公開/s),
    edges: ["L_A_C_0"],
    change: "delete",
  });
  expect(old[0].labels).not.toContain("承認");
  expect(now[0]).toMatchObject({
    labels: expect.stringContaining("承認"),
    edges: ["L_A_B_0", "L_B_C_0"],
    change: "insert",
  });
  expect(old[2]).toMatchObject({ labels: expect.stringContaining("Hello"), change: undefined });
  expect(now[1].labels).toContain("Hello");
  expect(old[3].labels).toContain("Old");
  expect(now[2].labels).toContain("New");
  expect(await after.textContent()).toContain("graph TD; X-->[");
  expect(await after.textContent()).toContain("描画できません");
  expect(await before.textContent()).not.toContain("描画できません");
  expect(await after.textContent()).toContain("最後の段落");
  expect(await after.textContent()).toContain("const sample = 1;");
  const first = before.locator("img").first();
  const width = await first.evaluate((img) => img.clientWidth);
  await first.click();
  expect(await first.evaluate((img) => img.clientWidth)).toBeGreaterThan(width);
  await first.click();
  expect(await first.evaluate((img) => img.clientWidth)).toBe(width);
  expect(external).toEqual([]);
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page
    .getByText(/B\[承認\]/)
    .first()
    .waitFor();
  // Switch from the pending preview in the same DOM update, before the renderer can reply.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector(".gb-mermaid")?.textContent?.includes("描画しています")) return;
      observer.disconnect();
      const other = Array.from(document.querySelectorAll("button")).find((el) =>
        el.textContent?.includes("next.md"),
      );
      other?.click();
    });
    observer.observe(document.body, { subtree: true, childList: true });
  });
  await page.getByRole("button", { name: "Preview" }).click();
  await page.getByText("別の手順", { exact: true }).first().waitFor();
  await page.getByRole("button", { name: "Preview" }).click();
  await after.getByText("別の手順").waitFor();
  expect(await page.locator("figure, iframe").count()).toBe(0);
  await page.getByText("guide.md", { exact: true }).first().click();
  await page.getByRole("button", { name: "Preview" }).click();
  await expect
    .poll(async () => (await diagrams("変更後")).filter((d) => d.loaded).length, { timeout: 10000 })
    .toBe(3);
  expect(external).toEqual([]);
}, 45000);
