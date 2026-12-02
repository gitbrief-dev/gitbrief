import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ArrowDown, ArrowLeft, ArrowUp, FolderOpen, GitFork, Sparkles } from "lucide-react";
import { useState } from "react";
import { AiProviderPill } from "./features/briefing/AiProviderPill";
import { type DiffLayoutMode, DiffScreen } from "./features/diff/DiffScreen";
import { GraphScreen, type TreeOrientation } from "./features/graph/GraphScreen";
import { VoiceDock } from "./features/voice/VoiceDock";
import {
  type AiProviderKind,
  commands,
  type DiffTarget,
  type EffortLevel,
  type RepoSummary,
} from "./generated/bindings";

export type ActiveScreen = "graph" | "diff";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function App() {
  const [screen, setScreen] = useState<ActiveScreen>("graph");
  const [orientation, setOrientation] = useState<TreeOrientation>("vertical");
  const [diffLayout, setDiffLayout] = useState<DiffLayoutMode>("split");
  const [graphSidebarOpen, setGraphSidebarOpen] = useState(true);
  const [diffSidebarOpen, setDiffSidebarOpen] = useState(true);
  const [provider, setProvider] = useState<AiProviderKind>("agy");
  const [effort, setEffort] = useState<EffortLevel>("high");
  const [repoPathInput, setRepoPathInput] = useState("");
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [repo, setRepo] = useState<RepoSummary | null>(null);
  const [diffTarget, setDiffTarget] = useState<DiffTarget>({ kind: "working_tree" });
  const [blockStatus, setBlockStatus] = useState<{ current: number; total: number }>({
    current: 0,
    total: 0,
  });
  const [jumpSignal, setJumpSignal] = useState<
    { direction: "prev" | "next"; nonce: number } | undefined
  >(undefined);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handlePickRepoFolder() {
    if (!isTauriRuntime()) {
      setErrorMessage(
        "フォルダ選択ダイアログは Tauri デスクトップ起動時（just dev）に動作します。",
      );
      return;
    }
    const selected = await openDialog({ directory: true, multiple: false });
    if (typeof selected === "string" && selected.trim()) {
      setRepoPathInput(selected);
      await handleOpenRepo(selected);
    }
  }

  function triggerJump(direction: "prev" | "next") {
    setJumpSignal((prev) => ({ direction, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  async function handleOpenRepo(path: string) {
    const trimmed = path.trim();
    if (!trimmed) return;
    if (!isTauriRuntime()) {
      setErrorMessage(
        "ローカルリポジトリの読み込みは Tauri デスクトップ起動時（just dev）に動作します。",
      );
      return;
    }
    setErrorMessage(null);
    try {
      const summary = await commands.openRepository(trimmed);
      setRepo(summary);
      setRepoPathInput(summary.path);
      setRepoPickerOpen(false);
      setDiffTarget({ kind: "working_tree" });
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
        const appErr = err as { code: string; message: string };
        setErrorMessage(`${appErr.code}: ${appErr.message}`);
      } else {
        setErrorMessage(String(err));
      }
    }
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--gb-bg)] text-[var(--gb-fg)]">
      {/* Shared Top Toolbar */}
      <header className="relative flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--gb-border)] bg-[var(--gb-surface)] px-3">
        <div className="flex min-w-0 shrink-0 items-center gap-2">
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-semibold text-sm">
            <GitFork className="h-4 w-4 text-[var(--gb-teal)]" />
            <span>GitBrief</span>
          </div>

          {repo && (
            <span
              className="hidden max-w-24 truncate rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--gb-muted)] sm:inline-block xl:max-w-36"
              title={repo.path}
            >
              {repo.name}
            </span>
          )}

          {screen === "diff" && (
            <button
              type="button"
              onClick={() => setScreen("graph")}
              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-1 text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              aria-label="Graph 画面へ戻る"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
          )}

          <div className="flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setScreen("graph")}
              className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                screen === "graph"
                  ? "bg-[var(--gb-primary)] text-white"
                  : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              }`}
            >
              Graph
            </button>
            <button
              type="button"
              onClick={() => setScreen("diff")}
              className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                screen === "diff"
                  ? "bg-[var(--gb-primary)] text-white"
                  : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
              }`}
            >
              Diff
            </button>
          </div>

          {/* Inline path form on 2xl+ screens; compact toggle button on narrower windows (e.g. 1024px) */}
          <form
            className="hidden items-center gap-1 2xl:flex"
            onSubmit={(e) => {
              e.preventDefault();
              void handleOpenRepo(repoPathInput);
            }}
          >
            <input
              type="text"
              value={repoPathInput}
              onChange={(e) => setRepoPathInput(e.target.value)}
              placeholder="/path/to/git/repo"
              className="w-48 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
            />
            <button
              type="submit"
              className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>開く</span>
            </button>
            <button
              type="button"
              onClick={() => void handlePickRepoFolder()}
              className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)]"
              title="フォルダを選択"
              aria-label="フォルダを選択"
            >
              …
            </button>
          </form>

          <button
            type="button"
            onClick={() => setRepoPickerOpen((prev) => !prev)}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)] 2xl:hidden"
            title="リポジトリを開く"
            aria-label="リポジトリを開く"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
            <span className="hidden xl:inline">Open</span>
          </button>

          {repoPickerOpen && (
            <form
              className="absolute top-12 left-3 z-50 flex items-center gap-1.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-surface)] p-2 shadow-xl 2xl:hidden"
              onSubmit={(e) => {
                e.preventDefault();
                void handleOpenRepo(repoPathInput);
              }}
            >
              <input
                type="text"
                value={repoPathInput}
                onChange={(e) => setRepoPathInput(e.target.value)}
                placeholder="/path/to/git/repo"
                className="w-64 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
              />
              <button
                type="submit"
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
              >
                開く
              </button>
              <button
                type="button"
                onClick={() => void handlePickRepoFolder()}
                className="shrink-0 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
              >
                選択…
              </button>
            </form>
          )}
        </div>

        {/* Contextual Center Controls */}
        <div className="flex shrink-0 items-center gap-2 text-xs">
          {screen === "graph" ? (
            <div className="flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5">
              <button
                type="button"
                onClick={() => setOrientation("vertical")}
                className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                  orientation === "vertical"
                    ? "bg-[var(--gb-primary)] text-white"
                    : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
              >
                Vertical
              </button>
              <button
                type="button"
                onClick={() => setOrientation("horizontal")}
                className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                  orientation === "horizontal"
                    ? "bg-[var(--gb-primary)] text-white"
                    : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                }`}
              >
                Horizontal
              </button>
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] p-0.5">
                <button
                  type="button"
                  onClick={() => setDiffLayout("split")}
                  className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                    diffLayout === "split"
                      ? "bg-[var(--gb-primary)] text-white"
                      : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  }`}
                >
                  Split
                </button>
                <button
                  type="button"
                  onClick={() => setDiffLayout("unified")}
                  className={`whitespace-nowrap rounded px-2.5 py-0.5 font-medium ${
                    diffLayout === "unified"
                      ? "bg-[var(--gb-primary)] text-white"
                      : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  }`}
                >
                  Unified
                </button>
              </div>
              <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--gb-success)]/40 bg-[var(--gb-success)]/15 px-2 py-0.5 font-medium text-[var(--gb-success)] xl:px-2.5">
                <span className="hidden xl:inline">FULL MODULE · </span>0 LINES HIDDEN
              </span>
              <div className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--gb-fg)]">
                <span>
                  {blockStatus.current} / {blockStatus.total}
                </span>
                <button
                  type="button"
                  onClick={() => triggerJump("prev")}
                  disabled={blockStatus.total === 0}
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                  aria-label="前の変更ブロック"
                  title="前の変更ブロック"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => triggerJump("next")}
                  disabled={blockStatus.total === 0}
                  className="rounded p-0.5 text-[var(--gb-muted)] hover:text-[var(--gb-fg)] disabled:opacity-40"
                  aria-label="次の変更ブロック"
                  title="次の変更ブロック"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Right: AI Subscription Selector & Brief Me */}
        <div className="flex shrink-0 items-center gap-2">
          <AiProviderPill
            provider={provider}
            effort={effort}
            onChangeProvider={setProvider}
            onChangeEffort={setEffort}
          />
          <button
            type="button"
            disabled
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-medium text-white opacity-75"
            title="Phase 2 で Issue/PR からのレビュー説明生成を接続します"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Brief Me</span>
          </button>
        </div>
      </header>

      {errorMessage && (
        <div className="border-b border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-3 py-1.5 text-xs text-[var(--gb-error)]">
          {errorMessage}
        </div>
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        {screen === "graph" ? (
          <GraphScreen
            repo={repo}
            orientation={orientation}
            sidebarOpen={graphSidebarOpen}
            onToggleSidebar={() => setGraphSidebarOpen((prev) => !prev)}
            onOpenDiff={(target) => {
              if (target) {
                setDiffTarget(target);
              }
              setScreen("diff");
            }}
          />
        ) : (
          <DiffScreen
            repo={repo}
            target={diffTarget}
            layoutMode={diffLayout}
            sidebarOpen={diffSidebarOpen}
            onToggleSidebar={() => setDiffSidebarOpen((prev) => !prev)}
            onBackToGraph={() => setScreen("graph")}
            jumpSignal={jumpSignal}
            onChangeBlockStatus={setBlockStatus}
          />
        )}
      </main>

      {screen === "diff" && <VoiceDock provider={provider} effort={effort} />}
    </div>
  );
}
