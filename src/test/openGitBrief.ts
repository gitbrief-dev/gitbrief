import { chromium } from "playwright-core";
import { createServer } from "vite";
import { onTestFinished } from "vitest";
import type { DiffTarget, FullFileDiff, GraphSnapshot } from "../generated/bindings";

/** Run the real application in Chrome, serving only local repository data at the IPC boundary. */
export async function openGitBrief(
  snapshot: GraphSnapshot,
  files: FullFileDiff[],
  getDiff: (target: DiffTarget) => FullFileDiff[] = () => files,
) {
  const server = await createServer({
    cacheDir: `node_modules/.vite-gitbrief-${process.env.VITEST_POOL_ID}`,
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
  });
  onTestFinished(() => server.close());
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error("GitBrief のテスト画面を起動できません");
  const browser = await chromium.launch(
    process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" },
  );
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const external: string[] = [];
  await page.route("**/*", (route) => {
    const request = route.request().url();
    if (request.startsWith(url)) return route.continue();
    external.push(request);
    return route.abort();
  });
  await page.exposeFunction("readHistory", (limit: number) => ({
    ...snapshot,
    commits: snapshot.commits.slice(0, limit),
    has_more: snapshot.commits.length > limit,
  }));
  await page.exposeFunction("readChanges", getDiff);
  await page.addInitScript(
    ({ snapshot, files }) => {
      const repo = window as unknown as Window & {
        readHistory: (limit: number) => Promise<GraphSnapshot>;
        readChanges: (target: DiffTarget) => Promise<FullFileDiff[]>;
      };
      const modules = [{ module_path: "docs", additions: 1, deletions: 1, files }];
      Object.assign(window, {
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: "main" } },
          transformCallback: () => 1,
          unregisterCallback: () => {},
          async invoke(
            command: string,
            args: {
              repoPath: string;
              limit: number;
              oid: string;
              baseOid: string;
              headOid: string;
              request: { file_filter: string; target: DiffTarget };
            },
          ) {
            switch (command) {
              case "get_working_tree_status":
                return { repo_path: args.repoPath, files: [], ahead: 0, behind: 0 };
              case "get_voice_model_status":
                return { state: "ready", progress_pct: 100 };
              case "open_repository":
                return { ...snapshot.repo, path: args.repoPath };
              case "get_graph_snapshot":
                return repo.readHistory(args.limit);
              case "get_commit_detail":
                return { commit: snapshot.commits.find((c) => c.oid === args.oid), modules };
              case "get_range_detail":
                return {
                  base_oid: args.baseOid,
                  head_oid: args.headOid,
                  modules,
                  additions: 1,
                  deletions: 1,
                  changed_files_count: files.length,
                };
              case "get_module_diff":
                return {
                  target: args.request.target,
                  files: (await repo.readChanges(args.request.target)).filter(
                    (f) => !args.request.file_filter || f.path === args.request.file_filter,
                  ),
                  total_rows: 1,
                  total_additions: 1,
                  total_deletions: 1,
                  minimap: [],
                };
              case "list_ai_providers":
              case "list_worktrees":
              case "list_pr_issues":
                return [];
              default:
                return null;
            }
          },
        },
      });
    },
    { snapshot, files },
  );
  await page.goto(url);
  await page.getByPlaceholder("/Users/you/repos/owner/project").fill("/projects/manual");
  await page.getByRole("button", { name: "ローカルリポジトリを開く" }).click();
  await page
    .getByRole("button", { name: /Open Full Diff/ })
    .first()
    .waitFor();
  return { page, external };
}

/** An aligned local document with one changed line per differing pair. */
export function documentDiff(
  name: string,
  lines: (string | [string | null, string | null])[],
): FullFileDiff {
  let left = 0;
  let right = 0;
  const rows = lines.map((line, row_index) => {
    const [before, after] = typeof line === "string" ? [line, line] : line;
    const kind: FullFileDiff["rows"][number]["kind"] =
      before === after
        ? "context"
        : before === null
          ? "insert"
          : after === null
            ? "delete"
            : "modify";
    return {
      row_index,
      kind,
      left_line_no: before === null ? null : ++left,
      right_line_no: after === null ? null : ++right,
      left_text: before ?? "",
      right_text: after ?? "",
      left_tokens: [],
      right_tokens: [],
    };
  });
  return {
    path: `docs/${name}`,
    old_path: null,
    module_path: "docs",
    file_name: name,
    status: "modified",
    is_binary: false,
    old_line_count: left,
    new_line_count: right,
    additions: rows.filter((r) => r.kind === "insert" || r.kind === "modify").length,
    deletions: rows.filter((r) => r.kind === "delete" || r.kind === "modify").length,
    hidden_lines: 0,
    rows,
  };
}
