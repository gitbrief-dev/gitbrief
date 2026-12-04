import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, isTauriRuntime, resolveSidebarPrIssueModalItem, resolveTopbarGhContext } from "./App";
import {
  cancelPendingIdleMemoryRelease,
  scheduleIdleMemoryRelease,
  schedulePostPaintTask,
  triggerIdleMemoryReleaseNow,
} from "./app/idleMemory";
import {
  type AnchorThreadState,
  closeInlineThread,
  expandInlineThread,
  resolveHunkMountLineNumbers,
  toggleOrFocusInlineThread,
  updateInlineThreadDraft,
} from "./app/inlineThreadPolicy";
import {
  detectDesktopPlatform,
  resolveWindowChromeConfig,
  WindowControlButtons,
  WindowResizeHandles,
} from "./app/WindowChrome";
import {
  type AiProviderKind,
  type CodeAnchor,
  commands,
  type EffortLevel,
  type HunkWalkthroughGuide,
  type ModuleDiffStream,
  type SplitDiffRow,
} from "./generated/bindings";

const originalWindow = globalThis.window;

afterEach(() => {
  cancelPendingIdleMemoryRelease();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
});

describe("GitBrief v0.2.0 contracts, runtime & inline window policy", () => {
  it("detects non-Tauri test runtime safely", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("exposes generated IPC contract types cleanly", () => {
    const defaultProvider: AiProviderKind = "agy";
    const defaultEffort: EffortLevel = "high";
    const emptyStream: ModuleDiffStream = {
      target: { kind: "working_tree" },
      files: [],
      total_rows: 0,
      total_additions: 0,
      total_deletions: 0,
      minimap: [],
    };
    expect(defaultProvider).toBe("agy");
    expect(defaultEffort).toBe("high");
    expect(emptyStream.files).toHaveLength(0);
  });

  it("enforces single-active inline window policy across lines and drafts", () => {
    const a1: CodeAnchor = { file_path: "src/a.ts", start_line: 10, end_line: 10 };
    const a2: CodeAnchor = { file_path: "src/a.ts", start_line: 25, end_line: 25 };

    // Opening line 1 creates an open draft thread.
    let threads: Record<string, AnchorThreadState> = toggleOrFocusInlineThread({}, a1, "PR #8");
    expect(Object.keys(threads)).toEqual(["src/a.ts:10-10"]);

    // Re-clicking empty line 1 discards it cleanly.
    threads = toggleOrFocusInlineThread(threads, a1, "PR #8");
    expect(Object.keys(threads)).toHaveLength(0);

    // Clicking line 2 after leaving an empty draft on line 1 discards line 1.
    threads = toggleOrFocusInlineThread({}, a1, "PR #8");
    threads = toggleOrFocusInlineThread(threads, a2, "PR #8");
    expect(Object.keys(threads)).toEqual(["src/a.ts:25-25"]);

    // Non-empty conversation on line 2 auto-collapses when line 1 opens.
    threads = updateInlineThreadDraft(threads, "src/a.ts:25-25", "質問の途中");
    threads = toggleOrFocusInlineThread(threads, a1, "PR #8");
    expect(threads["src/a.ts:25-25"]?.collapsed).toBe(true);
    expect(threads["src/a.ts:10-10"]?.collapsed).toBe(false);

    // Expanding line 2 discards empty line 1 and expands line 2.
    threads = expandInlineThread(threads, "src/a.ts:25-25");
    expect(threads["src/a.ts:10-10"]).toBeUndefined();
    expect(threads["src/a.ts:25-25"]?.collapsed).toBe(false);

    // Closing non-empty line 2 hides it while retaining its draft/history.
    threads = closeInlineThread(threads, "src/a.ts:25-25");
    expect(threads["src/a.ts:25-25"]?.closed).toBe(true);
  });

  it("maps hunk walkthrough cards onto exact or nearest rendered diff lines", () => {
    const rows: SplitDiffRow[] = [
      {
        row_index: 0,
        kind: "context",
        left_line_no: 10,
        right_line_no: 10,
        left_text: "a",
        right_text: "a",
        left_tokens: [],
        right_tokens: [],
      },
      {
        row_index: 1,
        kind: "insert",
        left_line_no: null,
        right_line_no: 14,
        left_text: "",
        right_text: "b",
        left_tokens: [],
        right_tokens: [],
      },
    ];
    const hunks: HunkWalkthroughGuide[] = [
      {
        index: 1,
        title: "Hunk 1",
        anchor: { file_path: "src/a.ts", start_line: 14, end_line: 14 },
        role: "r",
        before_behavior: "b",
        business_reason: "y",
      },
      {
        index: 2,
        title: "Hunk 2 beyond EOF",
        anchor: { file_path: "src/a.ts", start_line: 99, end_line: 120 },
        role: "r2",
        before_behavior: "b2",
        business_reason: "y2",
      },
    ];

    const mapped = resolveHunkMountLineNumbers(rows, hunks);
    expect(mapped.get(14)?.map((h) => h.index)).toEqual([1, 2]);
  });

  it("renders root App shell with unified repo switcher, single orientation toggle, and Agent Bot topbar trigger cleanly in SSR", () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('data-testid="topbar-repo-switcher"');
    expect(html).toContain('data-testid="topbar-orientation-toggle"');
    expect(html).toContain('data-testid="topbar-agent-bot-btn"');
    expect(html).toContain('aria-label="設定を開く"');
    // No duplicate raw path input / separate "切替" / "…" buttons in topbar header
    expect(html).not.toContain('placeholder="/path/to/git/repo"');
    expect(html).not.toContain('aria-label="フォルダを選択"');
    expect(html).not.toContain(">切替<");
    // Only one Vertical / Horizontal toggle across the entire Graph screen shell
    expect(html.match(/aria-label="グラフレイアウト切替"/g) ?? []).toHaveLength(1);
    // Topbar carries integrated titlebar drag-region attribute; non-Tauri SSR omits custom window controls
    expect(html).toContain('data-tauri-drag-region="deep"');
    expect(html).not.toContain('data-testid="window-controls"');
    expect(html).not.toContain('data-testid="window-resize-handles"');
    expect(html).not.toMatch(/whisper/i);
  });

  it("resolves Linux/macOS/non-Tauri custom titlebar chrome policies and renders controls + 8-way resize handles", () => {
    expect(detectDesktopPlatform("Linux x86_64")).toBe("linux");
    expect(detectDesktopPlatform("MacIntel Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toBe("macos");
    expect(detectDesktopPlatform("Win32")).toBe("other");

    // Non-Tauri browser/test runtime disables all native window chrome controls
    expect(
      resolveWindowChromeConfig({ tauriRuntime: false, platform: "linux", isMaximized: false }),
    ).toEqual({
      platform: "linux",
      showCustomWindowControls: false,
      showCustomResizeHandles: false,
      showOuterFrameBorder: false,
      useMacOverlayPadding: false,
    });

    // Tauri Linux (restored): custom controls + 8-way resize handles + 1px outer frame border
    expect(
      resolveWindowChromeConfig({ tauriRuntime: true, platform: "linux", isMaximized: false }),
    ).toEqual({
      platform: "linux",
      showCustomWindowControls: true,
      showCustomResizeHandles: true,
      showOuterFrameBorder: true,
      useMacOverlayPadding: false,
    });

    // Tauri Linux (maximized): keep custom controls, hide resize handles & outer border
    expect(
      resolveWindowChromeConfig({ tauriRuntime: true, platform: "linux", isMaximized: true }),
    ).toEqual({
      platform: "linux",
      showCustomWindowControls: true,
      showCustomResizeHandles: false,
      showOuterFrameBorder: false,
      useMacOverlayPadding: false,
    });

    // Tauri macOS: overlay traffic light padding only, no custom controls/resize handles
    expect(
      resolveWindowChromeConfig({ tauriRuntime: true, platform: "macos", isMaximized: false }),
    ).toEqual({
      platform: "macos",
      showCustomWindowControls: false,
      showCustomResizeHandles: false,
      showOuterFrameBorder: false,
      useMacOverlayPadding: true,
    });

    const restoredControlsHtml = renderToStaticMarkup(
      createElement(WindowControlButtons, {
        isMaximized: false,
        onMinimize: vi.fn(),
        onToggleMaximize: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(restoredControlsHtml).toContain('data-testid="window-minimize-btn"');
    expect(restoredControlsHtml).toContain('aria-label="ウィンドウを最大化"');
    expect(restoredControlsHtml).toContain('data-testid="window-close-btn"');
    expect(restoredControlsHtml).toContain('data-tauri-drag-region="false"');

    const maximizedControlsHtml = renderToStaticMarkup(
      createElement(WindowControlButtons, {
        isMaximized: true,
        onMinimize: vi.fn(),
        onToggleMaximize: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(maximizedControlsHtml).toContain('aria-label="ウィンドウを元のサイズに戻す"');

    const resizeHtml = renderToStaticMarkup(
      createElement(WindowResizeHandles, { onStartResize: vi.fn() }),
    );
    for (const dir of [
      "North",
      "South",
      "West",
      "East",
      "NorthWest",
      "NorthEast",
      "SouthWest",
      "SouthEast",
    ]) {
      expect(resizeHtml).toContain(`data-testid="window-resize-${dir}"`);
    }
    // Right edge stays slim (3px) so DiffMinimap & scrollbars are never obstructed
    expect(resizeHtml).toContain("w-[3px]");
  });

  it("debounces, coalesces, cancels, and swallows errors for idle memory release", async () => {
    const releaseSpy = vi.spyOn(commands, "releaseIdleMemory").mockResolvedValue(null);

    // Outside Tauri runtime: no-op
    await triggerIdleMemoryReleaseNow("non_tauri");
    expect(releaseSpy).not.toHaveBeenCalled();

    // Inside Tauri runtime: coalesces rapid triggers into one call with latest reason
    (globalThis as { window?: unknown }).window = { __TAURI_INTERNALS__: {} };
    vi.useFakeTimers();

    scheduleIdleMemoryRelease("leave:diff->graph", 300);
    vi.advanceTimersByTime(150);
    scheduleIdleMemoryRelease("welcome_return", 300);
    vi.advanceTimersByTime(299);
    expect(releaseSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith("welcome_return");

    // Cancellation prevents firing
    scheduleIdleMemoryRelease("modal_close", 300);
    cancelPendingIdleMemoryRelease();
    vi.advanceTimersByTime(500);
    await Promise.resolve();
    expect(releaseSpy).toHaveBeenCalledTimes(1);

    // Errors are swallowed so housekeeping never breaks user actions
    releaseSpy.mockRejectedValueOnce(new Error("ipc unavailable"));
    await expect(triggerIdleMemoryReleaseNow("window_hidden")).resolves.toBeUndefined();
    expect(releaseSpy).toHaveBeenCalledTimes(2);

    // Paint-deferred scheduling waits for requestAnimationFrame before arming debounce timer
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafIdSeq = 0;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = ++rafIdSeq;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id);
    };

    try {
      scheduleIdleMemoryRelease("welcome_return", 500);
      expect(rafQueue.size).toBe(1);
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
      // Still waiting for browser paint frame
      expect(releaseSpy).toHaveBeenCalledTimes(2);

      // Flush rAF -> arms 500ms timer
      const [[firstId, firstCb]] = Array.from(rafQueue.entries());
      rafQueue.delete(firstId);
      firstCb(16);
      vi.advanceTimersByTime(499);
      await Promise.resolve();
      expect(releaseSpy).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(1);
      await Promise.resolve();
      expect(releaseSpy).toHaveBeenCalledTimes(3);
      expect(releaseSpy).toHaveBeenLastCalledWith("welcome_return");

      // Cancelling while awaiting rAF aborts cleanly
      scheduleIdleMemoryRelease("leave:diff->graph", 500);
      expect(rafQueue.size).toBe(1);
      cancelPendingIdleMemoryRelease();
      expect(rafQueue.size).toBe(0);

      // schedulePostPaintTask runs once via rAF when visible and supports cancellation
      const postPaintSpy = vi.fn();
      const cancelVisibleTask = schedulePostPaintTask(postPaintSpy);
      expect(rafQueue.size).toBe(1);
      cancelVisibleTask();
      expect(rafQueue.size).toBe(0);
      expect(postPaintSpy).not.toHaveBeenCalled();

      schedulePostPaintTask(postPaintSpy);
      const [[taskRafId, taskRafCb]] = Array.from(rafQueue.entries());
      rafQueue.delete(taskRafId);
      taskRafCb(16);
      expect(postPaintSpy).toHaveBeenCalledTimes(1);

      // When document.hidden is true, rAF is paused by browsers/WebKitGTK so we must arm timer immediately
      const prevDocument = globalThis.document;
      (globalThis as { document?: unknown }).document = { hidden: true };
      try {
        scheduleIdleMemoryRelease("window_hidden", 500);
        expect(rafQueue.size).toBe(0);
        vi.advanceTimersByTime(500);
        await Promise.resolve();
        expect(releaseSpy).toHaveBeenCalledTimes(4);
        expect(releaseSpy).toHaveBeenLastCalledWith("window_hidden");

        const hiddenPostPaintSpy = vi.fn();
        schedulePostPaintTask(hiddenPostPaintSpy);
        expect(rafQueue.size).toBe(0);
        vi.advanceTimersByTime(16);
        expect(hiddenPostPaintSpy).toHaveBeenCalledTimes(1);
      } finally {
        if (prevDocument === undefined) {
          Reflect.deleteProperty(globalThis, "document");
        } else {
          globalThis.document = prevDocument;
        }
      }
    } finally {
      if (prevRaf === undefined) {
        Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      } else {
        globalThis.requestAnimationFrame = prevRaf;
      }
      if (prevCaf === undefined) {
        Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
      } else {
        globalThis.cancelAnimationFrame = prevCaf;
      }
    }
  });

  it("derives topbar PR/Brief Me context strictly from selectedGhItem without sticking to unrelated PRs", () => {
    const pr20 = {
      number: 20,
      kind: "pull_request" as const,
      title: "Second PR",
      head_ref: "feat/second",
      base_ref: "main",
      url: "https://github.com/example/repo/pull/20",
      state: "OPEN",
      author_login: "dev",
      is_bot_author: false,
    };
    const issue30 = {
      number: 30,
      kind: "issue" as const,
      title: "Track UX fix",
      head_ref: null,
      base_ref: null,
      url: "https://github.com/example/repo/issues/30",
      state: "OPEN",
      author_login: "dev",
      is_bot_author: false,
    };

    expect(
      resolveTopbarGhContext({
        selectedGhItem: pr20,
        diffTarget: { kind: "commit", oid: "1111111abcdef" },
      }),
    ).toEqual({
      primaryPrItem: pr20,
      primaryGhNumber: 20,
      activeSourceLabel: "PR #20",
    });

    // Issue selection hides unrelated PR completion button while keeping Issue #30 on Brief Me
    expect(
      resolveTopbarGhContext({
        selectedGhItem: issue30,
        diffTarget: { kind: "working_tree" },
      }),
    ).toEqual({
      primaryPrItem: null,
      primaryGhNumber: 30,
      activeSourceLabel: "Issue #30",
    });

    // Non-PR commit selection clears both PR button and Brief Me PR number badge
    expect(
      resolveTopbarGhContext({
        selectedGhItem: null,
        diffTarget: { kind: "commit", oid: "abcdef1234567890" },
      }),
    ).toEqual({
      primaryPrItem: null,
      primaryGhNumber: undefined,
      activeSourceLabel: "abcdef1",
    });
  });

  it("resolves clicked sidebar Issue and PR rows into unified 2-pane modal items preserving loaded GitHub metadata", () => {
    const loadedItems = [
      {
        number: 50,
        kind: "issue" as const,
        title: "2ペイン詳細ビュー",
        head_ref: null,
        base_ref: null,
        url: "https://github.com/gitbrief-dev/gitbrief/issues/50",
        state: "OPEN",
        author_login: "kkm-horikawa",
        is_bot_author: false,
      },
      {
        number: 51,
        kind: "pull_request" as const,
        title: "2ペイン実装PR",
        head_ref: "issue-50-detail-view",
        base_ref: "main",
        url: "https://github.com/gitbrief-dev/gitbrief/pull/51",
        state: "OPEN",
        author_login: "gitbrief-agent[bot]",
        is_bot_author: true,
      },
    ];

    expect(
      resolveSidebarPrIssueModalItem(
        { number: 50, kind: "issue", title: "2ペイン詳細ビュー" },
        loadedItems,
      ),
    ).toEqual(loadedItems[0]);

    expect(
      resolveSidebarPrIssueModalItem(
        {
          number: 51,
          kind: "pull_request",
          title: "2ペイン実装PR",
          branch: "issue-50-detail-view",
        },
        loadedItems,
      ),
    ).toEqual(loadedItems[1]);

    // Fallback when item is not yet in loaded ghItems
    expect(
      resolveSidebarPrIssueModalItem(
        {
          number: 99,
          kind: "issue",
          title: "未キャッシュの課題",
          url: "https://github.com/gitbrief-dev/gitbrief/issues/99",
          state: "OPEN",
        },
        loadedItems,
      ),
    ).toEqual({
      number: 99,
      kind: "issue",
      title: "未キャッシュの課題",
      head_ref: null,
      base_ref: null,
      url: "https://github.com/gitbrief-dev/gitbrief/issues/99",
      state: "OPEN",
      author_login: null,
      is_bot_author: false,
    });
  });
});
