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
  const { page } = await openGitBrief({ ...PREVIEW_GRAPH_SNAPSHOT, commits, refs: head.refs }, [
    documentDiff("guide.md", [["変更前", "変更後"]]),
  ]);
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
    await page.getByText("変更後", { exact: true }).first().waitFor();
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
  await button(/^Horizontal$/).click();
  await node(4).waitFor();
  await node(4).click();
  await full.waitFor();
  await page.waitForTimeout(450);
  await checkReturn(4, false);
  await button(/^Vertical$/).click();
  await button(/さらに過去/).click();
  const search = page.getByPlaceholder(/メッセージ/);
  await search.fill("訂正");
  await node(503).click();
  await node(507).click({ modifiers: ["Shift"] });
  await button(/Diff を見る/).click();
  await back.click();
  expect(await search.inputValue()).toBe("訂正");
  await page.getByTestId("graph-range-badge-from").waitFor();
  await page.getByTestId("graph-range-badge-to").waitFor();
}, 45000);
