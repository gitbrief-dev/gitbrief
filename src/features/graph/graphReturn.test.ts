import { expect, it } from "vitest";
import { documentDiff, openGitBrief } from "../../test/openGitBrief";
import { PREVIEW_GRAPH_SNAPSHOT } from "./mockData";

it("差分から選んだ履歴と周辺に戻り、検索した古い範囲も再度開ける", async () => {
  const head = PREVIEW_GRAPH_SNAPSHOT.commits[0];
  const id = (index: number) => String(index).padStart(7, "0");
  const commits = Array.from({ length: 600 }, (_, i) => ({
    ...head,
    refs: i === 0 ? head.refs : [],
    lane: 0,
    oid: i === 0 ? head.oid : id(i),
    short_oid: i === 0 ? head.short_oid : id(i),
    message_subject: i < 500 ? "変更" : "訂正",
    parent_oids: i === 599 ? [] : [id(i + 1)],
  }));
  const changes = (text: string) => [documentDiff("guide.md", [["変更前", text]])];
  const { page } = await openGitBrief(
    { ...PREVIEW_GRAPH_SNAPSHOT, commits, refs: head.refs },
    changes("変更後"),
    (target) => changes(target.kind === "commit" ? `本文${target.oid}` : "範囲の本文"),
  );
  const button = (name: RegExp) => page.getByRole("button", { name });
  const node = (n: number) => button(new RegExp(`^${id(n)} `));
  const back = button(/Graph 画面へ戻る/);
  const full = button(/Open Full Diff/).first();
  const position = async (n: number) =>
    node(n).evaluate((el) => {
      const { x, y } = el.getBoundingClientRect();
      return [Math.round(x), Math.round(y)];
    });
  const checkReturn = async (n: number, tab: boolean) => {
    await node(n).click();
    const before = await position(n);
    await (tab ? button(/^Diff$/) : full).click();
    await page
      .getByText(`本文${id(n)}`, { exact: true })
      .first()
      .waitFor();
    await (tab ? button(/^Graph$/) : back).click();
    await full.waitFor();
    expect(await node(n).getAttribute("aria-pressed")).toBe("true");
    expect(await position(n)).toEqual(before);
    for (const neighbor of [n - 1, n + 1]) {
      const [x, y] = await position(neighbor);
      expect(x).toBeGreaterThan(240);
      expect(x).toBeLessThan(1440);
      expect(y).toBeGreaterThan(120);
      expect(y).toBeLessThan(900);
    }
  };
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, 1800);
  await node(50).waitFor();
  await checkReturn(50, false);
  await checkReturn(51, true);
  await button(/Working Tree へ戻る/).click();
  await back.click();
  expect(await node(51).getAttribute("aria-pressed")).toBe("true");
  await page.getByText("guide.md", { exact: true }).first().click();
  await back.click();
  expect(await node(51).getAttribute("aria-pressed")).toBe("true");
  await button(/^Horizontal$/).click();
  await button(/HEAD へジャンプ/).click();
  await node(4).waitFor();
  await node(4).click();
  await full.waitFor();
  await page.mouse.move(900, 450);
  await page.mouse.wheel(-150, 0);
  await node(4).hover();
  await checkReturn(4, false);
  await full.click();
  await page.setViewportSize({ width: 1024, height: 680 });
  await back.click();
  await full.waitFor();
  expect((await position(4))[0]).toBeLessThan(1000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await button(/^Vertical$/).click();
  await button(/さらに過去/).click();
  const search = page.getByPlaceholder(/メッセージ/);
  await search.fill("訂正");
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, -40000);
  await node(503).click();
  await node(507).click({ modifiers: ["Shift"] });
  const anchor = await position(503);
  await button(/Diff を見る/).click();
  await page.getByText("範囲の本文", { exact: true }).first().waitFor();
  await back.click();
  expect(await position(503)).toEqual(anchor);
  expect(await search.inputValue()).toBe("訂正");
  await page.getByTestId("graph-range-badge-from").waitFor();
  await page.getByTestId("graph-range-badge-to").waitFor();
  expect(await node(503).getAttribute("aria-pressed")).toBe("true");
  await button(/Diff を見る/).click();
  await page
    .getByText(/0000507.*0000503/)
    .first()
    .waitFor();
  await back.click();
  await button(/^Horizontal$/).click();
  await node(503).hover();
  const horizontal = await position(503);
  await button(/Diff を見る/).click();
  await back.click();
  expect(await position(503)).toEqual(horizontal);
  await button(/Diff を見る/).click();
  commits.splice(503, 1);
  await back.click();
  await page.getByText(/選択していた変更が見つからない/).waitFor();
  expect(await button(/Diff を見る/).count()).toBe(0);
  expect(
    await page
      .locator("main button[aria-pressed=true]")
      .filter({ hasText: /変更|訂正/ })
      .count(),
  ).toBe(0);
  await button(/^Vertical$/).click();
  await button(/リポジトリ切替/)
    .first()
    .click();
  await button(/Welcome .*クローン画面へ戻る/).click();
  await page.getByPlaceholder("/Users/you/repos/owner/project").fill("/projects/other");
  await button(/^ローカルリポジトリを開く$/).click();
  expect(await search.inputValue()).toBe("");
  expect(await button(/^d4f8a12 /).getAttribute("aria-pressed")).toBe("true");
}, 45000);
