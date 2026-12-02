import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ArrowDown, ArrowLeft, ArrowUp, FolderOpen, Home, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBriefLogo } from "./app/GitBriefLogo";
import { AiProviderPill } from "./features/briefing/AiProviderPill";
import { BriefingOverlay } from "./features/briefing/BriefingOverlay";
import {
  FALLBACK_PROVIDERS,
  formatBriefingError,
  formatTargetBadge,
  type InlineReviewMessage,
  resolveProviderSelection,
  sortProviders,
} from "./features/briefing/briefingModel";
import { InlineReviewCard } from "./features/briefing/InlineReviewCard";
import { type DiffLayoutMode, DiffScreen } from "./features/diff/DiffScreen";
import { resolveRowLineNumber } from "./features/diff/diffModel";
import { GraphScreen, type TreeOrientation } from "./features/graph/GraphScreen";
import { hasGithubRemote, loadRecentRepos, recordRecentRepo } from "./features/graph/recentRepos";
import type { PrIssueItem, RecentRepoEntry } from "./features/graph/types";
import { VoiceDock } from "./features/voice/VoiceDock";
import {
  type AiProviderKind,
  type CloneRequest_Deserialize,
  type CodeAnchor,
  commands,
  type DiffTarget,
  type EffortLevel,
  type FullFileDiff,
  type GhContextItem,
  type ProviderStatus,
  type RepoSummary,
  type SplitDiffRow,
  type WorkingTreeStatus,
} from "./generated/bindings";

export type ActiveScreen = "graph" | "diff";

interface AnchorThreadState {
  key: string;
  anchor: CodeAnchor;
  sourceLabel: string;
  messages: InlineReviewMessage[];
  sessionId: string | null;
  collapsed: boolean;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function anchorKey(anchor: CodeAnchor): string {
  return `${anchor.file_path}:${anchor.start_line}-${anchor.end_line}`;
}

function extractSymbolsFromFile(file: FullFileDiff | undefined): string[] {
  if (!file || file.is_binary) return [];
  const symbols = new Set<string>();
  const declRe =
    /\b(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|fn|struct|enum|trait|impl|pub\s+fn)\s+([A-Za-z_][A-Za-z0-9_]{2,})/g;
  for (const row of file.rows.slice(0, 400)) {
    const line = row.right_text || row.left_text;
    for (const match of line.matchAll(declRe)) {
      if (match[1]) {
        symbols.add(match[1]);
        if (symbols.size >= 24) return Array.from(symbols);
      }
    }
  }
  return Array.from(symbols);
}

export function App() {
  const [screen, setScreen] = useState<ActiveScreen>("graph");
  const [orientation, setOrientation] = useState<TreeOrientation>("vertical");
  const [diffLayout, setDiffLayout] = useState<DiffLayoutMode>("split");
  const [graphSidebarOpen, setGraphSidebarOpen] = useState(true);
  const [diffSidebarOpen, setDiffSidebarOpen] = useState(true);

  const [providers, setProviders] = useState<ProviderStatus[]>(FALLBACK_PROVIDERS);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [provider, setProvider] = useState<AiProviderKind>("agy");
  const [modelId, setModelId] = useState<string>("gemini-2.5-pro");
  const [effort, setEffort] = useState<EffortLevel>("high");

  const [repoPathInput, setRepoPathInput] = useState("");
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [repo, setRepo] = useState<RepoSummary | null>(null);
  const [workingTreeStatus, setWorkingTreeStatus] = useState<WorkingTreeStatus | null>(null);
  const [ghItems, setGhItems] = useState<GhContextItem[]>([]);
  const [prIssuesLoading, setPrIssuesLoading] = useState(false);
  const [prIssuesError, setPrIssuesError] = useState<string | null>(null);
  const [selectedGhItem, setSelectedGhItem] = useState<GhContextItem | null>(null);
  const [recentRepos, setRecentRepos] = useState<RecentRepoEntry[]>(() => loadRecentRepos());

  const [diffTarget, setDiffTarget] = useState<DiffTarget>({ kind: "working_tree" });
  const [blockStatus, setBlockStatus] = useState<{ current: number; total: number }>({
    current: 0,
    total: 0,
  });
  const [jumpSignal, setJumpSignal] = useState<
    { direction: "prev" | "next"; nonce: number } | undefined
  >(undefined);
  const [scrollToAnchorSignal, setScrollToAnchorSignal] = useState<
    { anchor: CodeAnchor; nonce: number } | undefined
  >(undefined);
  const [diffRefreshKey, setDiffRefreshKey] = useState(0);

  const [briefingOpen, setBriefingOpen] = useState(false);
  const [selectedAnchor, setSelectedAnchor] = useState<CodeAnchor | null>(null);
  const [streamFiles, setStreamFiles] = useState<FullFileDiff[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [threadsByKey, setThreadsByKey] = useState<Record<string, AnchorThreadState>>({});

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const providerRef = useRef(provider);
  providerRef.current = provider;

  const refreshProviders = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setLoadingProviders(true);
    try {
      const list = await commands.listAiProviders();
      if (list.length > 0) {
        const sorted = sortProviders(list);
        setProviders(sorted);
        const resolved = resolveProviderSelection(sorted, providerRef.current);
        setProvider(resolved.provider);
        setModelId(resolved.modelId);
      }
    } catch (err) {
      setErrorMessage(formatBriefingError(err));
    } finally {
      setLoadingProviders(false);
    }
  }, []);

  useEffect(() => {
    void refreshProviders();
  }, [refreshProviders]);

  const handleChangeProvider = useCallback(
    (nextProvider: AiProviderKind) => {
      const resolved = resolveProviderSelection(providers, nextProvider);
      setProvider(resolved.provider);
      setModelId(resolved.modelId);
    },
    [providers],
  );

  const pickDirectoryPath = useCallback(async (): Promise<string | null> => {
    if (!isTauriRuntime()) {
      setErrorMessage(
        "フォルダ選択ダイアログは Tauri デスクトップ起動時（just dev）に動作します。",
      );
      return null;
    }
    const selected = await openDialog({ directory: true, multiple: false });
    return typeof selected === "string" && selected.trim() ? selected.trim() : null;
  }, []);

  const refreshRepoContext = useCallback(async (summary: RepoSummary) => {
    setRepo(summary);
    setRepoPathInput(summary.path);
    setRecentRepos(recordRecentRepo(summary));
    setPrIssuesLoading(true);
    setPrIssuesError(null);

    const [wtResult, ghResult] = await Promise.allSettled([
      commands.getWorkingTreeStatus(summary.path),
      commands.listPrIssues(summary.path),
    ]);

    if (wtResult.status === "fulfilled") {
      setWorkingTreeStatus(wtResult.value);
    } else {
      setWorkingTreeStatus(null);
    }

    if (ghResult.status === "fulfilled") {
      setGhItems(ghResult.value);
      setPrIssuesError(null);
    } else {
      setGhItems([]);
      setPrIssuesError(formatBriefingError(ghResult.reason));
    }
    setPrIssuesLoading(false);
  }, []);

  const openRepoCore = useCallback(
    async (path: string): Promise<RepoSummary> => {
      const trimmed = path.trim();
      if (!trimmed) {
        throw new Error("リポジトリのパスを入力してください。");
      }
      if (!isTauriRuntime()) {
        throw new Error(
          "ローカルリポジトリの読み込みは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      setErrorMessage(null);
      const summary = await commands.openRepository(trimmed);
      setDiffTarget({ kind: "working_tree" });
      setSelectedGhItem(null);
      setSelectedAnchor(null);
      setThreadsByKey({});
      setRepoPickerOpen(false);
      await refreshRepoContext(summary);
      return summary;
    },
    [refreshRepoContext],
  );

  const handleOpenRepo = useCallback(
    async (path: string) => {
      try {
        await openRepoCore(path);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [openRepoCore],
  );

  const cloneRepoCore = useCallback(
    async (request: CloneRequest_Deserialize): Promise<RepoSummary> => {
      if (!isTauriRuntime()) {
        throw new Error(
          "リモートリポジトリのクローンは Tauri デスクトップ起動時（just dev）に動作します。",
        );
      }
      setErrorMessage(null);
      const summary = await commands.cloneRepository(request);
      setDiffTarget({ kind: "working_tree" });
      setSelectedGhItem(null);
      setSelectedAnchor(null);
      setThreadsByKey({});
      setScreen("graph");
      await refreshRepoContext(summary);
      return summary;
    },
    [refreshRepoContext],
  );

  const handleTopbarPickRepoFolder = useCallback(async () => {
    const picked = await pickDirectoryPath();
    if (picked) {
      setRepoPathInput(picked);
      await handleOpenRepo(picked);
    }
  }, [pickDirectoryPath, handleOpenRepo]);

  function triggerJump(direction: "prev" | "next") {
    setJumpSignal((prev) => ({ direction, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  const handleRepoMutated = useCallback(
    async (summaryOverride?: RepoSummary) => {
      if (!isTauriRuntime()) return;
      const targetPath = summaryOverride?.path ?? repo?.path;
      if (!targetPath) return;
      try {
        const nextSummary = summaryOverride ?? (await commands.openRepository(targetPath));
        await refreshRepoContext(nextSummary);
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [repo?.path, refreshRepoContext],
  );

  const handleSelectPrIssue = useCallback(
    async (item: PrIssueItem) => {
      const matched =
        ghItems.find((gh) => gh.number === item.number && (!item.kind || gh.kind === item.kind)) ??
        null;
      setSelectedGhItem(matched);

      if (item.kind === "issue") {
        setBriefingOpen(true);
        return;
      }

      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        const target = await commands.resolvePrDiffTarget(repo.path, item.number);
        setDiffTarget(target);
        setScreen("diff");
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [ghItems, repo],
  );

  const handleOpenPrDiffFromBriefing = useCallback(
    async (item: GhContextItem) => {
      setSelectedGhItem(item);
      if (item.kind !== "pull_request" || !repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        const target = await commands.resolvePrDiffTarget(repo.path, item.number);
        setDiffTarget(target);
        setBriefingOpen(false);
        setScreen("diff");
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [repo],
  );

  const runWorkingTreeUpdate = useCallback(
    async (fn: (repoPath: string) => Promise<WorkingTreeStatus>) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        const nextStatus = await fn(repo.path);
        setWorkingTreeStatus(nextStatus);
        const nextSummary = await commands.openRepository(repo.path);
        setRepo(nextSummary);
        setRecentRepos(recordRecentRepo(nextSummary));
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [repo],
  );

  const handleStageFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.stageFile(rp, path)),
    [runWorkingTreeUpdate],
  );
  const handleUnstageFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.unstageFile(rp, path)),
    [runWorkingTreeUpdate],
  );
  const handleStageAll = useCallback(
    () => runWorkingTreeUpdate((rp) => commands.stageAll(rp)),
    [runWorkingTreeUpdate],
  );
  const handleUnstageAll = useCallback(
    () => runWorkingTreeUpdate((rp) => commands.unstageAll(rp)),
    [runWorkingTreeUpdate],
  );
  const handleDiscardFile = useCallback(
    (path: string) => runWorkingTreeUpdate((rp) => commands.discardFileChanges(rp, path)),
    [runWorkingTreeUpdate],
  );

  const handleCreateCommit = useCallback(
    async (message: string, amend: boolean) => {
      if (!repo || !isTauriRuntime()) return;
      setErrorMessage(null);
      try {
        await commands.createCommit(repo.path, message, amend);
        const nextSummary = await commands.openRepository(repo.path);
        await refreshRepoContext(nextSummary);
        setDiffRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
        throw err;
      }
    },
    [repo, refreshRepoContext],
  );

  const handleStashSave = useCallback(
    (message: string | null, includeUntracked: boolean) =>
      runWorkingTreeUpdate((rp) => commands.stashSave(rp, message, includeUntracked)),
    [runWorkingTreeUpdate],
  );

  const prIssueSidebarItems = useMemo<PrIssueItem[] | undefined>(() => {
    if (!repo || !isTauriRuntime()) return undefined;
    return ghItems.map((item) => ({
      number: item.number,
      title: item.title,
      branch: item.head_ref ?? undefined,
      kind: item.kind,
      baseRef: item.base_ref ?? null,
      url: item.url ?? null,
      state: item.state,
    }));
  }, [repo, ghItems]);

  const activeSymbols = useMemo(() => {
    const targetFile =
      streamFiles.find((f) => f.path === (selectedAnchor?.file_path ?? activeFilePath)) ??
      streamFiles[0];
    return extractSymbolsFromFile(targetFile);
  }, [streamFiles, selectedAnchor?.file_path, activeFilePath]);

  const activeSourceLabel = useMemo(() => {
    const firstPr = ghItems.find((i) => i.kind === "pull_request") ?? ghItems[0];
    if (firstPr) {
      return `${firstPr.kind === "pull_request" ? "PR" : "Issue"} #${firstPr.number}`;
    }
    return formatTargetBadge(diffTarget);
  }, [ghItems, diffTarget]);

  const handleOpenBriefMe = useCallback((target?: DiffTarget) => {
    if (target) {
      setDiffTarget(target);
    }
    setBriefingOpen(true);
  }, []);

  const handleJumpToAnchor = useCallback((anchor: CodeAnchor) => {
    setBriefingOpen(false);
    setScreen("diff");
    setSelectedAnchor(anchor);
    setScrollToAnchorSignal((prev) => ({ anchor, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const handleStartInlineThread = useCallback(
    (anchor: CodeAnchor) => {
      const key = anchorKey(anchor);
      setSelectedAnchor(anchor);
      setThreadsByKey((prev) => {
        const existing = prev[key];
        if (existing) {
          return {
            ...prev,
            [key]: { ...existing, collapsed: false },
          };
        }
        return {
          ...prev,
          [key]: {
            key,
            anchor,
            sourceLabel: activeSourceLabel,
            messages: [],
            sessionId: null,
            collapsed: false,
          },
        };
      });
    },
    [activeSourceLabel],
  );

  const handleVoiceOrTextQuestion = useCallback(
    async (prompt: string, anchorFromDock: CodeAnchor | null, source: "voice" | "text") => {
      const resolvedAnchor: CodeAnchor = anchorFromDock ??
        selectedAnchor ?? {
          file_path: activeFilePath ?? streamFiles[0]?.path ?? "working-tree",
          start_line: 1,
          end_line: 1,
        };

      if (!isTauriRuntime() || !repo) {
        setErrorMessage(
          `AI レビュー質問 (${provider}) を実行するには、Tauri デスクトップアプリでリポジトリを開いてください。`,
        );
        return;
      }

      const key = anchorKey(resolvedAnchor);
      const userMsg: InlineReviewMessage = {
        id: `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: "user",
        content: prompt,
        source,
      };

      const existing = threadsByKey[key];
      const currentSessionId = existing?.sessionId ?? null;

      setThreadsByKey((prev) => {
        const cur = prev[key];
        return {
          ...prev,
          [key]: {
            key,
            anchor: resolvedAnchor,
            sourceLabel: activeSourceLabel,
            messages: [...(cur?.messages ?? []), userMsg],
            sessionId: cur?.sessionId ?? null,
            collapsed: false,
          },
        };
      });
      setSelectedAnchor(resolvedAnchor);

      try {
        const reply = await commands.askReviewQuestion({
          repo_path: repo.path,
          target: diffTarget,
          anchor: resolvedAnchor,
          prompt,
          session_id: currentSessionId,
          provider,
          model_id: modelId,
          effort,
        });
        const assistantMsg: InlineReviewMessage = {
          id: `assistant-${Date.now()}`,
          role: "assistant",
          content: reply.answer,
          suggestedFixSummary: reply.suggested_fix_summary ?? null,
        };
        setThreadsByKey((prev) => {
          const cur = prev[key];
          if (!cur) return prev;
          return {
            ...prev,
            [key]: {
              ...cur,
              sessionId: reply.session_id ?? cur.sessionId,
              messages: [...cur.messages, assistantMsg],
            },
          };
        });
      } catch (err) {
        setErrorMessage(formatBriefingError(err));
      }
    },
    [
      selectedAnchor,
      activeFilePath,
      streamFiles,
      threadsByKey,
      activeSourceLabel,
      repo,
      diffTarget,
      provider,
      modelId,
      effort,
    ],
  );

  const renderInlineSlot = useCallback(
    (filePath: string, row: SplitDiffRow) => {
      const rowLine = resolveRowLineNumber(row);
      if (rowLine === null) return null;

      const matchingThreads = Object.values(threadsByKey).filter(
        (t) => t.anchor.file_path === filePath && t.anchor.end_line === rowLine,
      );
      if (matchingThreads.length === 0) return null;

      return (
        <div className="space-y-2">
          {matchingThreads.map((thread) => (
            <InlineReviewCard
              key={thread.key}
              anchor={thread.anchor}
              sourceLabel={thread.sourceLabel}
              provider={provider}
              modelId={modelId}
              effort={effort}
              messages={thread.messages}
              sessionId={thread.sessionId}
              repoPath={repo?.path ?? null}
              target={diffTarget}
              collapsed={thread.collapsed}
              onCollapse={() =>
                setThreadsByKey((prev) => ({
                  ...prev,
                  [thread.key]: { ...prev[thread.key], collapsed: true },
                }))
              }
              onExpand={() =>
                setThreadsByKey((prev) => ({
                  ...prev,
                  [thread.key]: { ...prev[thread.key], collapsed: false },
                }))
              }
              onChangeProvider={handleChangeProvider}
              onAppendMessage={(msg, nextSessionId) =>
                setThreadsByKey((prev) => {
                  const cur = prev[thread.key];
                  if (!cur) return prev;
                  return {
                    ...prev,
                    [thread.key]: {
                      ...cur,
                      sessionId: nextSessionId ?? cur.sessionId,
                      messages: [...cur.messages, msg],
                    },
                  };
                })
              }
              onFixApplied={() => {
                setDiffTarget({ kind: "working_tree" });
                setDiffRefreshKey((k) => k + 1);
              }}
            />
          ))}
        </div>
      );
    },
    [threadsByKey, provider, modelId, effort, repo?.path, diffTarget, handleChangeProvider],
  );

  const primaryGhNumber = ghItems[0]?.number;

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[var(--gb-bg)] text-[var(--gb-fg)]">
      {/* Shared Top Toolbar */}
      <header className="relative flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 xl:gap-2 xl:px-3">
        <div className="flex min-w-0 shrink-0 items-center gap-1.5 xl:gap-2">
          <button
            type="button"
            onClick={() => setScreen("graph")}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-1 py-0.5 font-semibold text-sm hover:bg-[var(--gb-elevated)]"
            title="Graph ビューへ移動"
          >
            <GitBriefLogo className="h-5 w-5" />
            <span>GitBrief</span>
          </button>

          {repo && (
            <button
              type="button"
              onClick={() => setRepoPickerOpen((prev) => !prev)}
              className="hidden max-w-24 truncate rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--gb-muted)] hover:border-[var(--gb-primary)] hover:text-[var(--gb-fg)] sm:inline-block xl:max-w-40 xl:px-2"
              title={`${repo.path}（クリックでリポジトリ切替 / Welcome Hub）`}
            >
              {repo.name}
            </button>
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

          {/* Inline path form on 2xl+ screens; compact toggle button on narrower windows */}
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
              onClick={() => void handleTopbarPickRepoFolder()}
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
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
            title="リポジトリを開く / 切替 / Clone"
            aria-label="リポジトリを開く / 切替 / Clone"
          >
            <FolderOpen className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
            <span className="hidden xl:inline">{repo ? "切替" : "Open"}</span>
          </button>

          {repoPickerOpen && (
            <div className="absolute top-12 left-3 z-50 flex w-88 max-w-[calc(100vw-1.5rem)] flex-col gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-surface)] p-2.5 shadow-xl">
              <form
                className="flex items-center gap-1.5"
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
                  className="min-w-0 flex-1 rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2 py-1 font-mono text-xs text-[var(--gb-fg)] placeholder:text-[var(--gb-muted)] outline-none focus:border-[var(--gb-primary)]"
                />
                <button
                  type="submit"
                  className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-[var(--gb-primary)] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
                >
                  開く
                </button>
                <button
                  type="button"
                  onClick={() => void handleTopbarPickRepoFolder()}
                  className="shrink-0 whitespace-nowrap rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-primary)]"
                >
                  選択…
                </button>
              </form>

              {recentRepos.length > 0 && (
                <div className="max-h-40 space-y-1 overflow-y-auto border-t border-[var(--gb-border)] pt-2">
                  <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--gb-muted)]">
                    最近開いたリポジトリ
                  </div>
                  {recentRepos.slice(0, 5).map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => void handleOpenRepo(entry.path)}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs hover:bg-[var(--gb-elevated)]"
                    >
                      <span className="truncate font-medium text-[var(--gb-fg)]">{entry.name}</span>
                      <span className="truncate font-mono text-[10px] text-[var(--gb-muted)]">
                        {entry.headBranch ?? "HEAD"}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {repo && (
                <button
                  type="button"
                  onClick={() => {
                    setRepo(null);
                    setWorkingTreeStatus(null);
                    setGhItems([]);
                    setSelectedGhItem(null);
                    setRepoPickerOpen(false);
                    setScreen("graph");
                  }}
                  className="flex items-center justify-center gap-1.5 rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2 py-1 text-xs text-[var(--gb-fg)] hover:border-[var(--gb-teal)]"
                >
                  <Home className="h-3.5 w-3.5 text-[var(--gb-teal)]" />
                  <span>Welcome / クローン画面へ戻る</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Contextual Center Controls */}
        <div className="flex shrink-0 items-center gap-1.5 text-xs xl:gap-2">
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
                  className={`whitespace-nowrap rounded px-2 py-0.5 font-medium xl:px-2.5 ${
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
                  className={`whitespace-nowrap rounded px-2 py-0.5 font-medium xl:px-2.5 ${
                    diffLayout === "unified"
                      ? "bg-[var(--gb-primary)] text-white"
                      : "text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                  }`}
                >
                  Unified
                </button>
              </div>
              <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--gb-success)]/40 bg-[var(--gb-success)]/15 px-2 py-0.5 text-[11px] font-medium text-[var(--gb-success)] xl:px-2.5 xl:text-xs">
                <span className="hidden xl:inline">FULL MODULE · </span>0 LINES HIDDEN
              </span>
              <div className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--gb-fg)] xl:gap-1 xl:px-2">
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
        <div className="flex shrink-0 items-center gap-1.5 xl:gap-2">
          <AiProviderPill
            provider={provider}
            modelId={modelId}
            effort={effort}
            providers={providers}
            loadingProviders={loadingProviders}
            onRefreshProviders={refreshProviders}
            onChangeProvider={handleChangeProvider}
            onChangeModelId={setModelId}
            onChangeEffort={setEffort}
          />
          <button
            type="button"
            onClick={() => setBriefingOpen((prev) => !prev)}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--gb-primary)] px-2 py-1 text-xs font-medium text-white hover:opacity-90 xl:gap-1.5 xl:px-2.5"
            title="Issue/PR と差分からレビュー提出用の説明を生成（Esc で閉じる）"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              Brief Me
              {primaryGhNumber !== undefined && (
                <span className="hidden xl:inline"> (#{primaryGhNumber})</span>
              )}
            </span>
          </button>
        </div>
      </header>

      {errorMessage && (
        <div className="flex items-center justify-between border-b border-[var(--gb-error)]/40 bg-[var(--gb-error)]/15 px-3 py-1.5 text-xs text-[var(--gb-error)]">
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="rounded px-1.5 py-0.5 text-[11px] hover:bg-[var(--gb-error)]/20"
          >
            閉じる
          </button>
        </div>
      )}

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {screen === "graph" ? (
          <GraphScreen
            repo={repo}
            orientation={orientation}
            sidebarOpen={graphSidebarOpen}
            onToggleSidebar={() => setGraphSidebarOpen((prev) => !prev)}
            onChangeOrientation={setOrientation}
            onOpenRepo={openRepoCore}
            onCloneRepo={cloneRepoCore}
            onPickRepoFolder={pickDirectoryPath}
            onSwitchWorktree={(worktreePath) => handleOpenRepo(worktreePath)}
            onSelectPrIssue={handleSelectPrIssue}
            onRepoMutated={handleRepoMutated}
            workingTreeStatus={workingTreeStatus}
            prIssuesOverride={prIssueSidebarItems}
            prIssuesLoading={prIssuesLoading}
            prIssuesError={prIssuesError}
            ghAvailable={hasGithubRemote(workingTreeStatus?.remote_url)}
            onBriefMe={handleOpenBriefMe}
            onOpenDiff={(target) => {
              if (target) {
                setDiffTarget(target);
              }
              setScreen("diff");
            }}
            onOpenFileDiff={(target, filePath) => {
              setDiffTarget(target);
              const anchor: CodeAnchor = { file_path: filePath, start_line: 1, end_line: 1 };
              setSelectedAnchor(anchor);
              setScrollToAnchorSignal((prev) => ({ anchor, nonce: (prev?.nonce ?? 0) + 1 }));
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
            selectedAnchor={selectedAnchor}
            onSelectAnchor={setSelectedAnchor}
            scrollToAnchorSignal={scrollToAnchorSignal}
            onStreamFilesChange={setStreamFiles}
            onActiveFileChange={setActiveFilePath}
            renderInlineSlot={renderInlineSlot}
            refreshKey={diffRefreshKey}
            onStartInlineThread={handleStartInlineThread}
            workingTreeStatus={workingTreeStatus}
            onStageFile={handleStageFile}
            onUnstageFile={handleUnstageFile}
            onStageAll={handleStageAll}
            onUnstageAll={handleUnstageAll}
            onDiscardFile={handleDiscardFile}
            onCommit={handleCreateCommit}
            onStashSave={handleStashSave}
          />
        )}

        <BriefingOverlay
          isOpen={briefingOpen}
          onClose={() => setBriefingOpen(false)}
          repoPath={repo?.path ?? null}
          target={diffTarget}
          provider={provider}
          modelId={modelId}
          effort={effort}
          ghItems={ghItems}
          selectedGhItem={selectedGhItem}
          onSelectGhItem={setSelectedGhItem}
          onOpenPrDiff={handleOpenPrDiffFromBriefing}
          onJumpToAnchor={handleJumpToAnchor}
        />
      </main>

      {screen === "diff" && (
        <VoiceDock
          provider={provider}
          modelId={modelId}
          effort={effort}
          selectedAnchor={selectedAnchor}
          activeFilePath={activeFilePath}
          activeSymbols={activeSymbols}
          onSubmitQuestion={handleVoiceOrTextQuestion}
        />
      )}
    </div>
  );
}
