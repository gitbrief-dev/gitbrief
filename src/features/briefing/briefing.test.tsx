import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentBotStatus,
  type CodeAnchor,
  type CommitWalkthroughBriefing_Serialize,
  commands,
  type FileWalkthroughBriefing_Serialize,
  type GhContextItem,
  type PrActionResult_Serialize,
  type PrOverviewBriefing_Serialize,
  type ProviderStatus,
  type ReviewBriefing_Serialize,
  type SendFixResult_Serialize,
  type VoiceReviewReply_Serialize,
} from "../../generated/bindings";
import { AiProviderPill } from "./AiProviderPill";
import { BriefingOverlay } from "./BriefingOverlay";
import { BriefMePopover } from "./BriefMePopover";
import {
  applyCommitWalkthroughResult,
  applyFileWalkthroughResult,
  BRIEFING_SCENARIO_LABELS,
  buildConfirmCommentAndMergeNote,
  buildConfirmCommentReviewRequest,
  buildFixInstruction,
  buildGhInlineCommentBody,
  buildLgtmReviewRequest,
  buildPreviewBriefing,
  buildPreviewPostPrInlineCommentResult,
  buildReviewedCommitsContext,
  buildReviewedContexts,
  buildTourStepsByPath,
  buildTourTrailSteps,
  canDiscardEmptyInlineDraft,
  canUseByCommitGranularity,
  canUseUnitGranularity,
  confirmCurrentHunkAndAdvance,
  createInitialTourState,
  DEFAULT_BRIEFING_GRANULARITY,
  DEFAULT_BRIEFING_MODE,
  DEFAULT_BRIEFING_SCENARIO,
  DEFAULT_BRIEFING_SCOPE,
  executeConfirmCommentAndMerge,
  filterOpenPullRequests,
  findFirstActiveCommitOid,
  findFirstActiveFilePath,
  formatCodeAnchorChip,
  formatCodeAnchorLines,
  formatDiffSideLabel,
  formatGhBranchSummary,
  formatGhItemOptionLabel,
  formatGhSuggestionBlock,
  formatReviewedCommitsForRequest,
  formatReviewThreadQuote,
  formatTourUnitTitle,
  getAlternativeProviders,
  getAuthStatusMeta,
  hasInlineCardDraftContent,
  invokeAskReviewQuestion,
  invokeClosePullRequest,
  invokeGenerateBriefing,
  invokeGenerateCommitWalkthrough,
  invokeGenerateFileWalkthrough,
  invokeGeneratePrOverview,
  invokeMergePullRequest,
  invokePostPrInlineComment,
  invokeSendFixToAgent,
  invokeSubmitPrReview,
  isOverlayDismissKey,
  isPrClosedOrMergedResult,
  isSafeExternalUrl,
  isSuggestionSupportedOnSide,
  isUnitGranularity,
  markCurrentTourStepReviewed,
  NO_REPO_BRIEFING_NOTICE,
  navigateTourStep,
  normalizeGithubLogin,
  OVERVIEW_CHANGE_CATEGORY_META,
  resolveInlineDraftTextForParent,
  resolveModelId,
  resolveModelLabel,
  resolvePrApprovalEligibility,
  resolveProviderSelection,
  resolveProviderStatus,
  resolveWalkthroughSession,
  selectTourStep,
  setCommitWalkthroughLoading,
  setFileWalkthroughLoading,
  skipCurrentTourCommitAndAdvance,
  skipCurrentTourFileAndAdvance,
  sortProviders,
  toggleTourCommitSkip,
  toggleTourFileSkip,
} from "./briefingModel";
import { CommitOverviewGuidePanel } from "./CommitOverviewGuidePanel";
import { FileWalkthroughHeader } from "./FileWalkthroughHeader";
import { GuidedTourBar } from "./GuidedTourBar";
import { InlineReviewCard, type InlineReviewMessage } from "./InlineReviewCard";
import { OnDemandFilePromptCard } from "./OnDemandFilePromptCard";
import { PrCompletionModal } from "./PrCompletionModal";
import { PrOverviewGuidePanel } from "./PrOverviewGuidePanel";
import { WalkthroughInlineCard } from "./WalkthroughInlineCard";

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;

function assertCleanReviewUi(html: string): void {
  expect(html).not.toMatch(/whisper/i);
  expect(html).not.toMatch(EMOJI_PATTERN);
}

const SAMPLE_PROVIDERS: ProviderStatus[] = [
  {
    provider: "codex",
    status: "cli_not_found",
    cli_version: null,
    default_model_id: "gpt-5-codex",
    models: [
      {
        id: "gpt-5-codex",
        label: "GPT-5 Codex",
        supported_efforts: ["low", "medium", "high"],
      },
    ],
  },
  {
    provider: "claude",
    status: "login_required",
    cli_version: "claude 2.1.0",
    default_model_id: "claude-sonnet-4-5",
    models: [
      {
        id: "claude-sonnet-4-5",
        label: "Sonnet 4.5",
        supported_efforts: ["low", "medium", "high", "max"],
      },
    ],
  },
  {
    provider: "agy",
    status: "ready",
    cli_version: "agy 1.4.2",
    default_model_id: "gemini-2.5-pro",
    models: [
      {
        id: "gemini-2.5-pro",
        label: "Pro",
        supported_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "gemini-2.5-flash",
        label: "Flash",
        supported_efforts: ["low", "medium", "high"],
      },
    ],
  },
];

const SAMPLE_GH_ITEMS: GhContextItem[] = [
  {
    number: 42,
    kind: "pull_request",
    title: "待機フリーズ解消と段階的レビュー導線",
    head_ref: "feat/full-module-diff",
    base_ref: "main",
    url: "https://github.com/gitbrief-dev/gitbrief/pull/42",
    state: "OPEN",
    author_login: "gitbrief-agent[bot]",
    is_bot_author: true,
  },
  {
    number: 18,
    kind: "issue",
    title: "Graph horizontal lane switching",
    head_ref: null,
    base_ref: null,
    url: "https://github.com/gitbrief-dev/gitbrief/issues/18",
    state: "OPEN",
    author_login: null,
    is_bot_author: false,
  },
];

const SAMPLE_ANCHOR: CodeAnchor = {
  file_path: "src/diff-engine/fullFileRenderer.ts",
  start_line: 48,
  end_line: 52,
};

const SAMPLE_OVERVIEW: PrOverviewBriefing_Serialize = {
  title: "PR #42 全体ガイド・待機フリーズ解消と段階的レビュー導線の土台づくり",
  source_label: "PR #42",
  scope_badge: "一部スコープ（裏側の待たせない仕組みと案内UI）",
  who_and_problem:
    "レビューを始めた利用者が、音声準備や生成待ちで画面が止まらず、大きなPRでも迷わず確認できるようにします。",
  overall_approach:
    "重い処理を裏側へ切り離しつつ、まずPR全体と追う順番を案内し、各ファイルは必要な時だけ説明を生成します。",
  granularity: "by_file",
  scenario: "pr_review",
  granularity_note: null,
  highlights: [],
  commit_order: [],
  file_order: [
    {
      step_index: 1,
      file_path: "src-tauri/src/features/briefing/mod.rs",
      priority: "must_review",
      reason: "利用者の確認指示を受け取り、裏側でAIへ橋渡しする窓口です。",
      default_skip: false,
      additions: 38,
      deletions: 18,
    },
    {
      step_index: 2,
      file_path: "src-tauri/src/features/voice/model.rs",
      priority: "related",
      reason: "音声認識の準備中に画面操作を止めないよう更新されています。",
      default_skip: false,
      additions: 42,
      deletions: 15,
    },
    {
      step_index: 3,
      file_path: "Cargo.lock",
      priority: "skip_recommended",
      reason: "依存更新のみのため既定でスキップ推奨です。",
      default_skip: true,
      additions: 327,
      deletions: 3,
    },
  ],
  provider: "agy",
  model_id: "gemini-2.5-pro",
  effort: "high",
  session_id: "sess-overview-1",
};

const SAMPLE_FILE_WALKTHROUGH: FileWalkthroughBriefing_Serialize = {
  file_path: "src-tauri/src/features/briefing/mod.rs",
  file_role:
    "レビュー担当者からの確認指示を受け取り、変更差分をもとにAIへの依頼と結果の受け渡しを行います。",
  call_path: [
    { label: "利用者が Brief Me を押す", kind: "entry", is_current: false },
    { label: "説明パネル画面", kind: "ui", is_current: false },
    { label: "このファイル: 説明依頼の橋渡し", kind: "handler", is_current: true },
    { label: "選んだ AI (Gemini / Claude)", kind: "service", is_current: false },
  ],
  hunks: [
    {
      index: 1,
      title: "説明依頼の受付処理 (generate_briefing)",
      anchor: {
        file_path: "src-tauri/src/features/briefing/mod.rs",
        start_line: 71,
        end_line: 75,
      },
      role: "PRやIssueの背景と変更差分を受け取り、分かりやすい説明結果を返す窓口です。",
      before_behavior:
        "画面操作と同じ処理の流れの中で応答を待っていたため、画面が止まって見えていました。",
      business_reason:
        "説明を作っているあいだも、利用者が他のコードや差分を快適に読み進められるようにするためです。",
    },
    {
      index: 2,
      title: "依頼文の組み立て (build_prompt)",
      anchor: {
        file_path: "src-tauri/src/features/briefing/mod.rs",
        start_line: 79,
        end_line: 81,
      },
      role: "リポジトリ名と確認対象をまとめて依頼文を生成します。",
      before_behavior: "同期処理向けの単一書式のみを組み立てていました。",
      business_reason: "段階的な案内で前回の確認内容を引き継ぐためです。",
    },
  ],
  context_takeaway: "説明生成の受付処理が非同期化され、裏側実行へ切り替わりました。",
  session_id: "sess-file-1",
  provider: "agy",
  model_id: "gemini-2.5-pro",
  effort: "high",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("briefingModel: provider sorting, auth badges, models & anchors", () => {
  it("sorts providers with agy (Gemini) first and maps auth badges accurately", () => {
    const sorted = sortProviders(SAMPLE_PROVIDERS);
    expect(sorted.map((p) => p.provider)).toEqual(["agy", "claude", "codex"]);

    expect(getAuthStatusMeta("ready").label).toBe("Ready");
    expect(getAuthStatusMeta("login_required").label).toBe("LoginRequired");
    expect(getAuthStatusMeta("cli_not_found").label).toBe("CliNotFound");

    const agyStatus = resolveProviderStatus(SAMPLE_PROVIDERS, "agy");
    expect(resolveModelId(agyStatus)).toBe("gemini-2.5-pro");
    expect(resolveModelId(agyStatus, "gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(resolveModelLabel(agyStatus, "gemini-2.5-flash")).toBe("Flash");

    expect(getAlternativeProviders("agy")).toEqual(["claude", "codex"]);
    expect(getAlternativeProviders("claude")).toEqual(["agy", "codex"]);
    expect(getAlternativeProviders("codex")).toEqual(["agy", "claude"]);

    expect(resolveProviderSelection(SAMPLE_PROVIDERS, "claude")).toEqual({
      provider: "claude",
      modelId: "claude-sonnet-4-5",
    });
    expect(resolveProviderSelection(SAMPLE_PROVIDERS, "agy")).toEqual({
      provider: "agy",
      modelId: "gemini-2.5-pro",
    });
    expect(isOverlayDismissKey("Escape")).toBe(true);
    expect(isOverlayDismissKey("Enter")).toBe(false);
  });

  it("formats CodeAnchor chips, checks empty inline drafts, and builds fix instructions cleanly", () => {
    expect(formatCodeAnchorLines(SAMPLE_ANCHOR)).toBe("L48–L52");
    expect(formatCodeAnchorChip(SAMPLE_ANCHOR)).toBe("fullFileRenderer.ts L48–L52");
    expect(formatCodeAnchorLines({ file_path: "src/App.tsx", start_line: 10, end_line: 10 })).toBe(
      "L10",
    );
    expect(canDiscardEmptyInlineDraft([], "   ")).toBe(true);
    expect(canDiscardEmptyInlineDraft([], "質問")).toBe(false);

    const messages: InlineReviewMessage[] = [
      { id: "1", role: "user", content: "Cache computeWordDiff", source: "voice" },
      {
        id: "2",
        role: "assistant",
        content: "Memoize results in an LRU cache.",
        suggestedFixSummary: "Wrap computeWordDiff with an LRU cache keyed by line hashes.",
      },
    ];
    expect(buildFixInstruction(messages)).toBe(
      "Wrap computeWordDiff with an LRU cache keyed by line hashes.",
    );
  });

  it("invokes legacy briefing, 4-stage walkthrough, and PR completion Tauri commands", async () => {
    const mockBriefing: ReviewBriefing_Serialize = buildPreviewBriefing({
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      provider: "agy",
      modelId: "gemini-2.5-pro",
      effort: "high",
      selectedItem: SAMPLE_GH_ITEMS[0],
    });
    const briefSpy = vi.spyOn(commands, "generateBriefing").mockResolvedValue(mockBriefing);

    const generated = await invokeGenerateBriefing({
      repo_path: "/repo/gitbrief",
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      issue_number: null,
      pr_number: 42,
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
    });
    expect(briefSpy).toHaveBeenCalledTimes(1);
    expect(generated.source_label).toBe("PR #42");

    const mockReply: VoiceReviewReply_Serialize = {
      answer: "Use a bounded Map cache.",
      suggested_fix_summary: "Add 256-entry LRU cache",
      session_id: "sess-1",
    };
    const askSpy = vi.spyOn(commands, "askReviewQuestion").mockResolvedValue(mockReply);
    const reply = await invokeAskReviewQuestion({
      repo_path: "/repo/gitbrief",
      target: { kind: "working_tree" },
      anchor: SAMPLE_ANCHOR,
      prompt: "Should we cache it?",
      session_id: null,
      provider: "claude",
      model_id: "claude-sonnet-4-5",
      effort: "high",
    });
    expect(askSpy).toHaveBeenCalledTimes(1);
    expect(reply.session_id).toBe("sess-1");

    const mockFix: SendFixResult_Serialize = {
      summary: "Added LRU cache to computeWordDiff.",
      session_id: "sess-1",
      applied: true,
    };
    const fixSpy = vi.spyOn(commands, "sendFixToAgent").mockResolvedValue(mockFix);
    const fixRes = await invokeSendFixToAgent({
      repo_path: "/repo/gitbrief",
      target: { kind: "working_tree" },
      anchor: SAMPLE_ANCHOR,
      instruction: "Add LRU cache",
      session_id: "sess-1",
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
    });
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(fixRes.applied).toBe(true);

    const overviewSpy = vi.spyOn(commands, "generatePrOverview").mockResolvedValue(SAMPLE_OVERVIEW);
    const overview = await invokeGeneratePrOverview({
      repo_path: "/repo/gitbrief",
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      issue_number: null,
      pr_number: 42,
      scope: DEFAULT_BRIEFING_SCOPE,
      mode: DEFAULT_BRIEFING_MODE,
      granularity: "by_file",
      scenario: "pr_review",
      range_label: null,
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
    });
    expect(overviewSpy).toHaveBeenCalledTimes(1);
    expect(overview.file_order).toHaveLength(3);

    const walkthroughSpy = vi
      .spyOn(commands, "generateFileWalkthrough")
      .mockResolvedValue(SAMPLE_FILE_WALKTHROUGH);
    const fileGuide = await invokeGenerateFileWalkthrough({
      repo_path: "/repo/gitbrief",
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      file_path: "src-tauri/src/features/briefing/mod.rs",
      issue_number: null,
      pr_number: 42,
      include_hunk_walkthrough: true,
      pr_goal_context: "PR #42",
      reviewed_contexts: [],
      session_id: "sess-overview-1",
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
    });
    expect(walkthroughSpy).toHaveBeenCalledTimes(1);
    expect(fileGuide.hunks).toHaveLength(2);

    const actionRes: PrActionResult_Serialize = {
      action: "merge",
      pr_number: 42,
      summary: "PR #42 を Squash マージしました",
      head_ref: "feat/full-module-diff",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/42",
    };
    const submitSpy = vi.spyOn(commands, "submitPrReview").mockResolvedValue({
      ...actionRes,
      action: "approve",
    });
    const mergeSpy = vi.spyOn(commands, "mergePullRequest").mockResolvedValue(actionRes);
    const closeSpy = vi.spyOn(commands, "closePullRequest").mockResolvedValue({
      ...actionRes,
      action: "close",
    });

    await invokeSubmitPrReview(buildLgtmReviewRequest("/repo/gitbrief", 42));
    expect(submitSpy).toHaveBeenCalledWith({
      repo_path: "/repo/gitbrief",
      pr_number: 42,
      verdict: "approve",
      body: "LGTM",
    });

    const merged = await invokeMergePullRequest({
      repo_path: "/repo/gitbrief",
      pr_number: 42,
      method: "squash",
      delete_branch: true,
    });
    expect(mergeSpy).toHaveBeenCalledTimes(1);
    expect(isPrClosedOrMergedResult(merged)).toBe(true);

    const closed = await invokeClosePullRequest({
      repo_path: "/repo/gitbrief",
      pr_number: 42,
      comment: "別PRへ統合",
      delete_branch: false,
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(isPrClosedOrMergedResult(closed)).toBe(true);
    expect(isPrClosedOrMergedResult({ ...actionRes, action: "squash" })).toBe(true);
    expect(isPrClosedOrMergedResult({ ...actionRes, action: "rebase" })).toBe(true);
    expect(isPrClosedOrMergedResult({ ...actionRes, action: "approve" })).toBe(false);
  });

  it("manages 4-stage walkthrough tour state transitions, skip tracking, hunk progression, and reviewed context aggregation", () => {
    let state = createInitialTourState({
      overview: SAMPLE_OVERVIEW,
      scope: DEFAULT_BRIEFING_SCOPE,
      mode: DEFAULT_BRIEFING_MODE,
      selectedGhItem: SAMPLE_GH_ITEMS[0],
    });

    expect(state.activeStep).toEqual({ kind: "overview" });
    expect(findFirstActiveFilePath(state)).toBe("src-tauri/src/features/briefing/mod.rs");

    const sidebarMeta = buildTourStepsByPath(state);
    expect(sidebarMeta["Cargo.lock"].skipped).toBe(true);
    expect(sidebarMeta["src-tauri/src/features/briefing/mod.rs"].priority).toBe("must_review");

    // Advance from overview to first non-skipped file
    state = navigateTourStep(state, "next");
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src-tauri/src/features/briefing/mod.rs",
      activeHunkIndex: 1,
    });

    // Apply generated file walkthrough and step through hunks 1 -> 2 -> next file
    state = applyFileWalkthroughResult(
      state,
      "src-tauri/src/features/briefing/mod.rs",
      SAMPLE_FILE_WALKTHROUGH,
    );
    expect(buildReviewedContexts(state, "src-tauri/src/features/voice/model.rs")).toEqual([
      {
        file_path: "src-tauri/src/features/briefing/mod.rs",
        summary: SAMPLE_FILE_WALKTHROUGH.context_takeaway,
      },
    ]);

    state = confirmCurrentHunkAndAdvance(state);
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src-tauri/src/features/briefing/mod.rs",
      activeHunkIndex: 2,
    });

    state = confirmCurrentHunkAndAdvance(state);
    expect(state.filesByPath["src-tauri/src/features/briefing/mod.rs"].reviewed).toBe(true);
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src-tauri/src/features/voice/model.rs",
      activeHunkIndex: 1,
    });

    // Skip current file and check trail
    state = skipCurrentTourFileAndAdvance(state);
    expect(state.filesByPath["src-tauri/src/features/voice/model.rs"].skipped).toBe(true);

    // Toggle Cargo.lock back in
    state = toggleTourFileSkip(state, "Cargo.lock");
    expect(state.filesByPath["Cargo.lock"].skipped).toBe(false);

    const trail = buildTourTrailSteps(state);
    expect(trail).toHaveLength(4);
    expect(trail[0].title).toBe("PR全体");
    expect(trail[1].reviewed).toBe(true);

    const quote = formatReviewThreadQuote({
      anchor: SAMPLE_ANCHOR,
      question: "キャッシュ上限は必要ですか？",
      answer: "256件上限を設定しました。",
    });
    expect(quote).toContain("fullFileRenderer.ts L48–L52");
    expect(quote).toContain("Q: キャッシュ上限は必要ですか？");
    expect(quote).toContain("A: 256件上限を設定しました。");
  });
});

describe("AiProviderPill rendering", () => {
  it("renders trigger pill and floating popover with prioritized providers, auth badges, models, and 5 effort levels", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(AiProviderPill, {
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        providers: SAMPLE_PROVIDERS,
        onChangeProvider: vi.fn(),
        onChangeModelId: vi.fn(),
        onChangeEffort: vi.fn(),
      }),
    );

    expect(closedHtml).toContain("Gemini");
    expect(closedHtml).toContain("Pro");
    expect(closedHtml).toContain("High");
    expect(closedHtml).not.toContain('data-testid="ai-provider-popover"');

    const openHtml = renderToStaticMarkup(
      createElement(AiProviderPill, {
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        providers: SAMPLE_PROVIDERS,
        onChangeProvider: vi.fn(),
        onChangeModelId: vi.fn(),
        onChangeEffort: vi.fn(),
        initialOpen: true,
      }),
    );

    expect(openHtml).toContain('data-testid="ai-provider-popover"');
    expect(openHtml).toContain("Gemini (agy)");
    expect(openHtml).toContain("Claude");
    expect(openHtml).toContain("Codex");
    expect(openHtml.indexOf("Gemini (agy)")).toBeLessThan(openHtml.indexOf("Claude"));
    expect(openHtml.indexOf("Claude")).toBeLessThan(openHtml.indexOf("Codex"));
    expect(openHtml).toContain("Ready");
    expect(openHtml).toContain("LoginRequired");
    expect(openHtml).toContain("CliNotFound");
    expect(openHtml).toContain("gemini-2.5-pro");
    expect(openHtml).toContain("gemini-2.5-flash");
    expect(openHtml).toContain(">Low<");
    expect(openHtml).toContain(">Med<");
    expect(openHtml).toContain(">High<");
    expect(openHtml).toContain(">XHigh<");
    expect(openHtml).toContain(">Max<");
    assertCleanReviewUi(openHtml);
  });
});

describe("BriefingOverlay rendering (legacy fallback compatibility)", () => {
  it("renders nothing when closed and renders 1. Goal / 2. Key Changes / 3. What to Verify with anchor chips when open", () => {
    const closedHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: false,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "working_tree" },
        provider: "agy",
        effort: "high",
      }),
    );
    expect(closedHtml).toBe("");

    const initialBriefing = buildPreviewBriefing({
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      provider: "agy",
      modelId: "gemini-2.5-pro",
      effort: "high",
      selectedItem: SAMPLE_GH_ITEMS[0],
    });

    const openHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        initialBriefing,
        onJumpToAnchor: vi.fn(),
      }),
    );

    expect(openHtml).toContain('data-testid="briefing-overlay"');
    expect(openHtml).toContain("PR #42: 待機フリーズ解消と段階的レビュー導線");
    expect(openHtml).toContain("Issue #18: Graph horizontal lane switching");
    expect(openHtml).toContain("1. Goal");
    expect(openHtml).toContain("2. Key Changes");
    expect(openHtml).toContain("3. What to Verify");
    expect(openHtml).toContain("fullFileRenderer.ts L48–L52");
    expect(openHtml).toContain("Esc");
    expect(openHtml).toContain("src/diff-engine/fullFileRenderer.ts L48 へジャンプ");
    assertCleanReviewUi(openHtml);
  });

  it("shows real-repo guidance instead of dummy preview data when repoPath is null or outside Tauri", () => {
    const noRepoHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: null,
        target: { kind: "working_tree" },
        provider: "agy",
        effort: "high",
      }),
    );

    expect(noRepoHtml).toContain('data-testid="briefing-no-repo-notice"');
    expect(noRepoHtml).toContain(NO_REPO_BRIEFING_NOTICE);
    expect(noRepoHtml).not.toContain("src/diff-engine/fullFileRenderer.ts");
    expect(noRepoHtml).not.toContain("Preview Demo");
    expect(noRepoHtml).toContain('data-testid="briefing-generate-btn"');
    expect(noRepoHtml).toContain("disabled");

    const nonTauriWithRepoHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "working_tree" },
        provider: "agy",
        effort: "high",
      }),
    );

    expect(nonTauriWithRepoHtml).toContain('data-testid="briefing-tauri-notice"');
    expect(nonTauriWithRepoHtml).not.toContain("src/diff-engine/fullFileRenderer.ts");
    expect(nonTauriWithRepoHtml).not.toContain("Preview Demo");
  });

  it("displays GhContextItem base_ref, url, and PR diff jump controls when selected", () => {
    expect(formatGhBranchSummary(SAMPLE_GH_ITEMS[0])).toBe("feat/full-module-diff → main");
    expect(formatGhBranchSummary(SAMPLE_GH_ITEMS[1])).toBeNull();
    expect(formatGhItemOptionLabel(SAMPLE_GH_ITEMS[0])).toBe(
      "PR #42: 待機フリーズ解消と段階的レビュー導線 (feat/full-module-diff → main)",
    );
    expect(isSafeExternalUrl("https://github.com/gitbrief-dev/gitbrief/pull/42")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);

    const selectedPrHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: SAMPLE_GH_ITEMS[0],
        onSelectGhItem: vi.fn(),
        onOpenPrDiff: vi.fn(),
      }),
    );

    expect(selectedPrHtml).toContain('data-testid="briefing-selected-gh-meta"');
    expect(selectedPrHtml).toContain("PR #42 · OPEN");
    expect(selectedPrHtml).toContain('data-testid="briefing-gh-branch-ref"');
    expect(selectedPrHtml).toContain("feat/full-module-diff → main");
    expect(selectedPrHtml).toContain('data-testid="briefing-gh-url"');
    expect(selectedPrHtml).toContain('href="https://github.com/gitbrief-dev/gitbrief/pull/42"');
    expect(selectedPrHtml).toContain('data-testid="briefing-open-pr-diff-btn"');
    expect(selectedPrHtml).toContain("PR 差分を表示");
    expect(selectedPrHtml).toContain("Brief Me 生成");
  });
});

describe("InlineReviewCard rendering & close controls", () => {
  it("renders header, close buttons on both expanded and collapsed headers, voice thread, and actions", () => {
    const messages: InlineReviewMessage[] = [
      {
        id: "u1",
        role: "user",
        content: "Why call computeWordDiff inside the loop? Should we cache it?",
        source: "voice",
      },
      {
        id: "a1",
        role: "assistant",
        content: "Memoizing results in an LRU cache eliminates redundant diffing.",
        suggestedFixSummary: "Add an LRU cache keyed by line hashes.",
      },
    ];

    const expandedHtml = renderToStaticMarkup(
      createElement(InlineReviewCard, {
        anchor: SAMPLE_ANCHOR,
        sourceLabel: "Issue #42 Briefing & Voice",
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        messages,
        onCollapse: vi.fn(),
        onClose: vi.fn(),
        onChangeProvider: vi.fn(),
        onFixApplied: vi.fn(),
      }),
    );

    expect(expandedHtml).toContain('data-testid="inline-review-card"');
    expect(expandedHtml).toContain('aria-label="インラインコメントを閉じる"');
    expect(expandedHtml).toContain('data-testid="inline-review-close-btn"');
    expect(expandedHtml).toContain('data-testid="inline-mode-ai-btn"');
    expect(expandedHtml).toContain('data-testid="inline-mode-gh-btn"');
    expect(expandedHtml).toContain("AI 質問・修正");
    expect(expandedHtml).toContain("GitHub コメント / 修正提案");
    expect(expandedHtml).toContain("Issue #42 Briefing &amp; Voice · L48–L52");
    expect(expandedHtml).toContain("Gemini Pro · High");
    expect(expandedHtml).toContain("Why call computeWordDiff inside the loop?");
    expect(expandedHtml).toContain("Fix Proposal:");
    expect(expandedHtml).toContain("Send Fix to Gemini");
    expect(expandedHtml).toContain("Switch:");
    expect(expandedHtml).toContain("Claude");
    expect(expandedHtml).toContain("Codex");
    expect(expandedHtml).toContain("Explain More");
    expect(expandedHtml).toContain("Collapse");
    expect(expandedHtml).toContain('data-testid="voice-dictate-btn"');
    expect(expandedHtml).toContain('aria-label="音声"');
    assertCleanReviewUi(expandedHtml);

    const collapsedHtml = renderToStaticMarkup(
      createElement(InlineReviewCard, {
        anchor: SAMPLE_ANCHOR,
        sourceLabel: "Issue #42 Briefing & Voice",
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        messages,
        collapsed: true,
        onExpand: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(collapsedHtml).toContain('data-testid="inline-review-card-collapsed"');
    expect(collapsedHtml).toContain("Expand");
    expect(collapsedHtml).toContain('aria-label="インラインコメントを閉じる"');
    expect(collapsedHtml).toContain('data-testid="inline-review-close-btn"');
    expect(collapsedHtml).not.toContain("Send Fix to Gemini");
    assertCleanReviewUi(collapsedHtml);
  });

  it("supports GitHub inline comment & Suggestion composition helpers, draft retention, and postPrInlineComment invocation", async () => {
    const mixedGhItems: GhContextItem[] = [
      ...SAMPLE_GH_ITEMS,
      {
        number: 99,
        kind: "pull_request",
        title: "Merged PR",
        head_ref: "old",
        base_ref: "main",
        url: "https://github.com/gitbrief-dev/gitbrief/pull/99",
        state: "MERGED",
        author_login: null,
        is_bot_author: false,
      },
    ];
    const openPrs = filterOpenPullRequests(mixedGhItems);
    expect(openPrs.map((p) => p.number)).toEqual([42]);

    expect(isSuggestionSupportedOnSide("right")).toBe(true);
    expect(isSuggestionSupportedOnSide("left")).toBe(false);
    expect(formatDiffSideLabel("right")).toBe("RIGHT（追加/現在側）");
    expect(formatDiffSideLabel("left")).toBe("LEFT（削除側）");

    expect(formatGhSuggestionBlock("const x = 1;\n")).toBe("```suggestion\nconst x = 1;\n```");
    expect(formatGhSuggestionBlock("const fence = '```';")).toBe(
      "````suggestion\nconst fence = '```';\n````",
    );

    expect(
      buildGhInlineCommentBody({
        comment: "null チェックを追加してください",
        suggestionEnabled: true,
        suggestionCode: "if (!value) return;",
        side: "right",
      }),
    ).toBe("null チェックを追加してください\n\n```suggestion\nif (!value) return;\n```");

    expect(
      buildGhInlineCommentBody({
        comment: "",
        suggestionEnabled: true,
        suggestionCode: "if (!value) return;",
        side: "right",
      }),
    ).toBe("```suggestion\nif (!value) return;\n```");

    expect(
      buildGhInlineCommentBody({
        comment: "すでに埋込み済み\n\n```suggestion\nconst a = 1;\n```",
        suggestionEnabled: true,
        suggestionCode: "const a = 2;",
        side: "right",
      }),
    ).toBe("すでに埋込み済み\n\n```suggestion\nconst a = 1;\n```");

    expect(
      buildGhInlineCommentBody({
        comment: "削除理由の確認",
        suggestionEnabled: true,
        suggestionCode: "unused",
        side: "left",
      }),
    ).toBe("削除理由の確認");

    expect(
      hasInlineCardDraftContent({
        aiDraft: "  ",
        ghComment: "",
        ghSuggestionEnabled: false,
      }),
    ).toBe(false);
    expect(
      hasInlineCardDraftContent({
        aiDraft: "",
        ghComment: "PR に指摘を入力中",
        ghSuggestionEnabled: false,
      }),
    ).toBe(true);
    expect(
      hasInlineCardDraftContent({
        aiDraft: "",
        ghComment: "",
        ghSuggestionEnabled: true,
      }),
    ).toBe(true);
    expect(
      resolveInlineDraftTextForParent({
        aiDraft: "",
        ghComment: "指摘案",
        ghSuggestionEnabled: false,
        ghSuggestionCode: "",
      }),
    ).toBe("指摘案");

    const postSpy = vi.spyOn(commands, "postPrInlineComment").mockResolvedValue({
      comment_id: "123456",
      pr_number: 42,
      url: "https://github.com/gitbrief-dev/gitbrief/pull/42#discussion_r123456",
      summary: "PR #42 にインラインコメントを投稿しました",
    });

    const req = {
      repo_path: "/repo/gitbrief",
      pr_number: 42,
      file_path: "src/diff-engine/fullFileRenderer.ts",
      start_line: 71,
      end_line: 75,
      side: "right" as const,
      body: "提案です\n\n```suggestion\nconst next = 1;\n```",
    };
    const posted = await invokePostPrInlineComment(req);
    expect(postSpy).toHaveBeenCalledWith(req);
    expect(posted.pr_number).toBe(42);
    expect(posted.comment_id).toBe("123456");

    const preview = buildPreviewPostPrInlineCommentResult(
      req,
      "https://github.com/gitbrief-dev/gitbrief/pull/42",
    );
    expect(preview.pr_number).toBe(42);
    expect(preview.url).toBe("https://github.com/gitbrief-dev/gitbrief/pull/42");
    expect(preview.summary).toContain("L71–L75");
    expect(preview.summary).toContain("RIGHT");
  });

  it("renders InlineReviewCard GitHub mode with Open PR selector, LEFT/RIGHT side note, Suggestion control, and result link", () => {
    const ghRightHtml = renderToStaticMarkup(
      createElement(InlineReviewCard, {
        anchor: {
          file_path: "src/diff-engine/fullFileRenderer.ts",
          start_line: 71,
          end_line: 75,
        },
        sourceLabel: "PR #42",
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        messages: [],
        diffSide: "right",
        selectedLinesText: "const a = 1;\nconst b = 2;",
        activePrNumber: null,
        availablePrs: SAMPLE_GH_ITEMS,
        initialMode: "github",
        initialGhResult: {
          comment_id: "9001",
          pr_number: 42,
          url: "https://github.com/gitbrief-dev/gitbrief/pull/42#discussion_r9001",
          summary: "PR #42 (L71–L75) にインラインコメントを投稿しました",
        },
        onCollapse: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(ghRightHtml).toContain('data-testid="inline-mode-ai-btn"');
    expect(ghRightHtml).toContain('data-testid="inline-mode-gh-btn"');
    expect(ghRightHtml).toContain('data-testid="inline-gh-form"');
    expect(ghRightHtml).toContain("src/diff-engine/fullFileRenderer.ts · L71–L75");
    expect(ghRightHtml).toContain("RIGHT（追加/現在側）");
    expect(ghRightHtml).toContain('data-testid="inline-gh-pr-select"');
    expect(ghRightHtml).toContain("PR #42: 待機フリーズ解消と段階的レビュー導線");
    expect(ghRightHtml).not.toContain("Issue #18");
    expect(ghRightHtml).toContain('aria-label="GitHub レビューコメントを入力"');
    expect(ghRightHtml).toContain('data-testid="inline-gh-suggestion-toggle"');
    expect(ghRightHtml).toContain("修正提案を追加 (Suggestion)");
    expect(ghRightHtml).toContain('data-testid="inline-gh-result"');
    expect(ghRightHtml).toContain('data-testid="inline-gh-result-link"');
    expect(ghRightHtml).toContain("GitHub で開く");
    expect(ghRightHtml).toContain('data-testid="voice-dictate-btn"');
    expect(ghRightHtml).toContain('aria-label="音声でコメント"');
    expect(ghRightHtml).toContain("音声でコメント");
    assertCleanReviewUi(ghRightHtml);

    const ghLeftHtml = renderToStaticMarkup(
      createElement(InlineReviewCard, {
        anchor: {
          file_path: "src/diff-engine/fullFileRenderer.ts",
          start_line: 7,
          end_line: 7,
        },
        sourceLabel: "working tree",
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        messages: [],
        diffSide: "left",
        activePrNumber: null,
        availablePrs: [],
        initialMode: "github",
      }),
    );

    expect(ghLeftHtml).toContain("LEFT（削除側）");
    expect(ghLeftHtml).toContain('data-testid="inline-gh-no-pr-notice"');
    expect(ghLeftHtml).toContain('data-testid="inline-gh-left-suggestion-note"');
    expect(ghLeftHtml).not.toContain('data-testid="inline-gh-suggestion-toggle"');
    assertCleanReviewUi(ghLeftHtml);
  });
});

describe("4-Stage Walkthrough UI Components (Plans 1–4) & PR Completion Modal", () => {
  it("renders Plan 1 BriefMePopover with defaults, scope checkboxes, generation mode radios, and PR completion button", () => {
    expect(
      renderToStaticMarkup(
        createElement(BriefMePopover, {
          isOpen: false,
          onClose: vi.fn(),
          repoPath: "/repo/gitbrief",
          target: { kind: "working_tree" },
          provider: "agy",
          effort: "high",
          onStartWalkthrough: vi.fn(),
        }),
      ),
    ).toBe("");

    const popoverHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: SAMPLE_GH_ITEMS[0],
        onStartWalkthrough: vi.fn(),
        onOpenPrCompletion: vi.fn(),
      }),
    );

    expect(popoverHtml).toContain('data-testid="brief-me-popover"');
    expect(popoverHtml).toContain("Brief Me 設定（案内範囲と生成方式）");
    expect(popoverHtml).toContain("PR全体の案内と確認順序");
    expect(popoverHtml).toContain("ファイル単位の案内");
    expect(popoverHtml).toContain("変更箇所ごとの案内");
    expect(popoverHtml).toContain("推奨：まずPR全体と確認順序を作り、各ファイルは必要な時だけ生成");
    expect(popoverHtml).toContain("選んだ範囲を最初から一括で生成する");
    expect(popoverHtml).toContain("案内を開始");
    expect(popoverHtml).toContain("PR レビュー提出 / マージ");
    expect(popoverHtml).toContain("appearance-none");
    expect(popoverHtml).toContain("[color-scheme:dark]");
    expect(popoverHtml).toContain("bg-[var(--gb-surface)] text-[var(--gb-fg)]");
    assertCleanReviewUi(popoverHtml);

    // Merged linked PR not in open ghItems is still rendered as selected option in BriefMePopover
    const mergedLinkedPr = {
      number: 777,
      kind: "pull_request" as const,
      title: "Historical merged PR",
      head_ref: null,
      base_ref: null,
      url: null,
      state: "MERGED",
      author_login: null,
      is_bot_author: false,
    };
    const mergedPopoverHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "commit", oid: "abcdef1234567890" },
        provider: "agy",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: mergedLinkedPr,
        onStartWalkthrough: vi.fn(),
        onOpenPrCompletion: vi.fn(),
      }),
    );
    expect(mergedPopoverHtml).toContain("PR #777");
    expect(mergedPopoverHtml).toContain("Historical merged PR");

    // Non-PR commit selection defaults BriefMePopover to "Diff のみ (Commit abcdef1)"
    const commitOnlyPopoverHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "commit", oid: "abcdef1234567890" },
        provider: "agy",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: null,
        onStartWalkthrough: vi.fn(),
      }),
    );
    expect(commitOnlyPopoverHtml).toContain("Diff のみ（abcdef1）");
  });

  it("renders Plan 2 GuidedTourBar and PrOverviewGuidePanel", () => {
    const tourState = createInitialTourState({
      overview: SAMPLE_OVERVIEW,
      selectedGhItem: SAMPLE_GH_ITEMS[0],
    });
    const steps = buildTourTrailSteps(tourState);

    const barHtml = renderToStaticMarkup(
      createElement(GuidedTourBar, {
        steps,
        activeStep: tourState.activeStep,
        onSelectStep: vi.fn(),
        onMarkReviewed: vi.fn(),
        onSkipCurrentFile: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(barHtml).toContain('data-testid="guided-tour-bar"');
    expect(barHtml).toContain("ガイド付きレビュー");
    expect(barHtml).toContain("Step 1 / 4 · PR全体");
    expect(barHtml).toContain("1. PR全体");
    expect(barHtml).toContain("2. briefing/mod.rs (未生成)");
    expect(barHtml).toContain("確認済みにする");
    expect(barHtml).toContain("前へ");
    expect(barHtml).toContain("次へ");
    assertCleanReviewUi(barHtml);

    const overviewHtml = renderToStaticMarkup(
      createElement(PrOverviewGuidePanel, {
        overview: SAMPLE_OVERVIEW,
        onToggleSkipFile: vi.fn(),
        onConfirmOverviewAndStart: vi.fn(),
      }),
    );

    expect(overviewHtml).toContain('data-testid="pr-overview-guide-panel"');
    expect(overviewHtml).toContain("担当スコープ:");
    expect(overviewHtml).toContain("誰のどんな困りごとを解決するか");
    expect(overviewHtml).toContain("全体としてどういうアプローチで解決するか");
    expect(overviewHtml).toContain(
      "AIが提案する追うべきファイル順序（チェックを外してスキップ可能）",
    );
    expect(overviewHtml).toContain("要確認");
    expect(overviewHtml).toContain("関連");
    expect(overviewHtml).toContain("定型・スキップ推奨");
    expect(overviewHtml).toContain("PR全体を確認して 1つ目のファイルへ");
    assertCleanReviewUi(overviewHtml);
  });

  it("renders Plan 3 OnDemandFilePromptCard and ungenerated file skip state in GuidedTourBar", () => {
    let state = createInitialTourState({
      overview: SAMPLE_OVERVIEW,
      selectedGhItem: SAMPLE_GH_ITEMS[0],
    });
    state = navigateTourStep(state, "next");
    const steps = buildTourTrailSteps(state);

    const ungeneratedBarHtml = renderToStaticMarkup(
      createElement(GuidedTourBar, {
        steps,
        activeStep: state.activeStep,
        onSelectStep: vi.fn(),
        onSkipCurrentFile: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(ungeneratedBarHtml).toContain("このファイルをスキップ");
    assertCleanReviewUi(ungeneratedBarHtml);

    const promptHtml = renderToStaticMarkup(
      createElement(OnDemandFilePromptCard, {
        filePath: "src-tauri/src/features/briefing/mod.rs",
        reason: "利用者の確認指示を受け取り、裏側でAIへ橋渡しする窓口です。",
        reviewedCount: 2,
        onGenerateFull: vi.fn(),
        onGenerateFileOnly: vi.fn(),
        onSkipFile: vi.fn(),
      }),
    );

    expect(promptHtml).toContain('data-testid="ondemand-file-prompt-card"');
    expect(promptHtml).toContain("このファイルの説明を生成しますか？");
    expect(promptHtml).toContain("省トークン・都度生成モード");
    expect(promptHtml).toContain("読む理由:");
    expect(promptHtml).toContain(
      "「PR全体の目的」と「これまでの確認内容（2件）」を引き継いで解説を作成します",
    );
    expect(promptHtml).toContain("このファイルと変更箇所の説明を生成する");
    expect(promptHtml).toContain("ファイル全体の概要だけ生成");
    expect(promptHtml).toContain("説明なしでDiffだけ見る／スキップ");
    assertCleanReviewUi(promptHtml);
  });

  it("renders Plan 4 FileWalkthroughHeader and WalkthroughInlineCard", () => {
    const headerHtml = renderToStaticMarkup(
      createElement(FileWalkthroughHeader, {
        walkthrough: SAMPLE_FILE_WALKTHROUGH,
      }),
    );

    expect(headerHtml).toContain('data-testid="file-walkthrough-header"');
    expect(headerHtml).toContain("ファイルの責務");
    expect(headerHtml).toContain("使われる場面と入口からの経路");
    expect(headerHtml).toContain('data-current="true"');
    expect(headerHtml).toContain("このファイル: 説明依頼の橋渡し");
    assertCleanReviewUi(headerHtml);

    const cardHtml = renderToStaticMarkup(
      createElement(WalkthroughInlineCard, {
        hunk: SAMPLE_FILE_WALKTHROUGH.hunks[0],
        totalHunks: SAMPLE_FILE_WALKTHROUGH.hunks.length,
        provider: "agy",
        modelId: "Pro",
        effort: "high",
        isActive: true,
        onConfirmAndNext: vi.fn(),
        onAskWithVoice: vi.fn(),
        onRequestFix: vi.fn(),
      }),
    );

    expect(cardHtml).toContain('data-testid="walkthrough-inline-card"');
    expect(cardHtml).toContain("変更箇所 1/2 · 説明依頼の受付処理 (generate_briefing)");
    expect(cardHtml).toContain("Gemini Pro · High");
    expect(cardHtml).toContain("この処理の責務");
    expect(cardHtml).toContain("変更前");
    expect(cardHtml).toContain("なぜ変更したか（業務上の理由）");
    expect(cardHtml).toContain("この変更を確認して次へ");
    expect(cardHtml).toContain("音声で質問");
    expect(cardHtml).toContain("修正を指示");
    assertCleanReviewUi(cardHtml);
  });

  it("renders Issue F PrCompletionModal with LGTM, detailed review quote button, Merge/Close controls, and worktree cleanup prompt", () => {
    expect(
      renderToStaticMarkup(
        createElement(PrCompletionModal, {
          isOpen: false,
          onClose: vi.fn(),
          repoPath: "/repo/gitbrief",
          prItem: SAMPLE_GH_ITEMS[0],
        }),
      ),
    ).toBe("");

    const modalHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: SAMPLE_GH_ITEMS[0],
        activeThreads: [
          {
            anchor: SAMPLE_ANCHOR,
            question: "このキャッシュサイズは適切ですか？",
            answer: "256件でメモリ上限とヒット率を両立できます。",
          },
        ],
        linkedWorktreePath: "/Users/dev/worktrees/gitbrief/feat-full-module-diff",
        onRequestWorktreeCleanup: vi.fn(),
        initialActionResult: {
          action: "merge",
          pr_number: 42,
          summary: "PR #42 を Squash マージしました",
          head_ref: "feat/full-module-diff",
          url: "https://github.com/gitbrief-dev/gitbrief/pull/42",
        },
      }),
    );

    expect(modalHtml).toContain('data-testid="pr-completion-modal"');
    expect(modalHtml).toContain("PR #42: 待機フリーズ解消と段階的レビュー導線");
    expect(modalHtml).toContain("LGTM (Approve)");
    expect(modalHtml).toContain("Approve");
    expect(modalHtml).toContain("Request Changes");
    expect(modalHtml).toContain("Comment");
    expect(modalHtml).toContain("確認スレッドから引用を挿入 (1件)");
    expect(modalHtml).toContain("Merge commit");
    expect(modalHtml).toContain("Squash");
    expect(modalHtml).toContain("Rebase");
    expect(modalHtml).toContain("マージ後にリモート/ローカルブランチを削除");
    expect(modalHtml).toContain("Merge PR");
    expect(modalHtml).toContain("Close PR");
    expect(modalHtml).toContain('data-testid="pr-worktree-cleanup-prompt"');
    expect(modalHtml).toContain("作業用ワークツリーを掃除しますか？");
    expect(modalHtml).toContain("ワークツリーを整理する");
    assertCleanReviewUi(modalHtml);
  });
});

const SAMPLE_BY_COMMIT_OVERVIEW: PrOverviewBriefing_Serialize = {
  title: "PR #42 コミット単位ガイド・段階的レビュー導線の構築",
  source_label: "PR #42",
  scope_badge: "PR全体（3コミット構成）",
  who_and_problem:
    "大きなPRをいきなりファイル単位で見ると背景が追いづらいため、作業の積み上げ順に沿って変更意図を説明できるようにします。",
  overall_approach:
    "土台となる型定義の追加からUI実装、最後に定型更新の順でコミットごとに案内します。",
  granularity: "by_commit",
  scenario: "pr_review",
  granularity_note: null,
  highlights: [],
  file_order: [],
  commit_order: [
    {
      step_index: 1,
      oid: "1111111111111111111111111111111111111111",
      short_oid: "1111111",
      message_subject: "feat(briefing): コミット単位案内用の型と基本状態を追加",
      priority: "must_review",
      reason: "後続UIすべての土台となる状態モデルとコマンド契約を定義しています。",
      default_skip: false,
      changed_files_count: 2,
      additions: 65,
      deletions: 12,
      pr_number: null,
      unit_target: null,
    },
    {
      step_index: 2,
      oid: "2222222222222222222222222222222222222222",
      short_oid: "2222222",
      message_subject: "chore: ロックファイルの自動更新",
      priority: "skip_recommended",
      reason: "自動生成されたロックファイル更新のみのため既定スキップ推奨です。",
      default_skip: true,
      changed_files_count: 1,
      additions: 120,
      deletions: 4,
      pr_number: null,
      unit_target: null,
    },
    {
      step_index: 3,
      oid: "3333333333333333333333333333333333333333",
      short_oid: "3333333",
      message_subject: "feat(ui): コミット案内パネルと進捗バーを接続",
      priority: "related",
      reason: "利用者が画面上でコミットごとの説明とファイル順序を確認できるようにします。",
      default_skip: false,
      changed_files_count: 1,
      additions: 48,
      deletions: 6,
      pr_number: null,
      unit_target: null,
    },
  ],
  provider: "agy",
  model_id: "gemini-2.5-pro",
  effort: "high",
  session_id: "sess-commit-overview-1",
};

const SAMPLE_COMMIT_WALKTHROUGH_1: CommitWalkthroughBriefing_Serialize = {
  commit_oid: "1111111111111111111111111111111111111111",
  short_oid: "1111111",
  message_subject: "feat(briefing): コミット単位案内用の型と基本状態を追加",
  why_this_commit:
    "PR全体の方針を受け、まず各コミットと配下ファイルを管理する状態モデルが必要です。",
  what_changed: "ブリーフィング用の状態管理と契約呼び出しヘルパを追加しました。",
  file_order: [
    {
      step_index: 1,
      file_path: "src/features/briefing/briefingModel.ts",
      priority: "must_review",
      reason: "コミット単位の状態遷移ロジックがまとまっています。",
      default_skip: false,
      additions: 55,
      deletions: 10,
    },
    {
      step_index: 2,
      file_path: "src/features/briefing/briefing.test.tsx",
      priority: "related",
      reason: "状態遷移を検証するテストを追加しています。",
      default_skip: false,
      additions: 10,
      deletions: 2,
    },
  ],
  context_takeaway: "コミット配下のファイル順序と引き継ぎ文脈を管理する状態基盤が整いました。",
  provider: "agy",
  model_id: "gemini-2.5-pro",
  effort: "high",
  session_id: "sess-commit-1",
};

const SAMPLE_COMMIT_1_FILE_1_WALKTHROUGH: FileWalkthroughBriefing_Serialize = {
  file_path: "src/features/briefing/briefingModel.ts",
  file_role: "ガイド付きレビューの状態遷移と引き継ぎコンテキスト集計を担います。",
  call_path: [
    { label: "利用者がコミットを確認", kind: "entry", is_current: false },
    { label: "このファイル: 状態遷移モデル", kind: "model", is_current: true },
  ],
  hunks: [
    {
      index: 1,
      title: "コミット単位の初期状態構築",
      anchor: {
        file_path: "src/features/briefing/briefingModel.ts",
        start_line: 10,
        end_line: 20,
      },
      role: "PR全体の提案からコミット順序とスキップ初期値を構築します。",
      before_behavior: "ファイル一覧のみをフラットに保持していました。",
      business_reason: "大きいPRでもコミットの脈絡に沿って順番に確認できるようにするためです。",
    },
    {
      index: 2,
      title: "確認済みコミットの文脈引き継ぎ",
      anchor: {
        file_path: "src/features/briefing/briefingModel.ts",
        start_line: 40,
        end_line: 52,
      },
      role: "完了したコミットの要点を次のコミット説明生成へ渡します。",
      before_behavior: "ファイル単位の要点のみを引き継いでいました。",
      business_reason: "前段コミットの意図を踏まえた連続した説明を作るためです。",
    },
  ],
  context_takeaway: "状態遷移モデルでコミット配下のファイル完了時にコミット確認済みへ進みます。",
  session_id: "sess-commit1-file1",
  provider: "agy",
  model_id: "gemini-2.5-pro",
  effort: "high",
};

describe("Commit-by-commit Review Mode (Frontend Briefing)", () => {
  it("invokes generateCommitWalkthrough and validates granularity eligibility helper", async () => {
    expect(DEFAULT_BRIEFING_GRANULARITY).toBe("by_file");
    expect(canUseByCommitGranularity({ kind: "working_tree" }, null)).toBe(false);
    expect(canUseByCommitGranularity({ kind: "working_tree" }, SAMPLE_GH_ITEMS[1])).toBe(false);
    expect(canUseByCommitGranularity({ kind: "working_tree" }, SAMPLE_GH_ITEMS[0])).toBe(true);
    expect(
      canUseByCommitGranularity({ kind: "range", base_oid: "main", head_oid: "HEAD" }, null),
    ).toBe(true);
    expect(canUseByCommitGranularity({ kind: "commit", oid: "1111111" }, null)).toBe(true);

    const spy = vi
      .spyOn(commands, "generateCommitWalkthrough")
      .mockResolvedValue(SAMPLE_COMMIT_WALKTHROUGH_1);

    const res = await invokeGenerateCommitWalkthrough({
      repo_path: "/repo/gitbrief",
      target: { kind: "range", base_oid: "main", head_oid: "HEAD" },
      commit_oid: SAMPLE_COMMIT_WALKTHROUGH_1.commit_oid,
      unit_target: null,
      unit_label: null,
      pr_number: 42,
      issue_number: null,
      include_file_guide: true,
      include_hunk_walkthrough: true,
      pr_goal_context: "PR #42",
      reviewed_commits: [],
      session_id: "sess-commit-overview-1",
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.short_oid).toBe("1111111");
    expect(res.file_order).toHaveLength(2);
  });

  it("manages by_commit tour state transitions, commit/file walkthroughs, skips, trail expansion, and context carryover", () => {
    const c1Oid = SAMPLE_BY_COMMIT_OVERVIEW.commit_order[0].oid;
    const c2Oid = SAMPLE_BY_COMMIT_OVERVIEW.commit_order[1].oid;
    const c3Oid = SAMPLE_BY_COMMIT_OVERVIEW.commit_order[2].oid;

    let state = createInitialTourState({
      overview: SAMPLE_BY_COMMIT_OVERVIEW,
      scope: DEFAULT_BRIEFING_SCOPE,
      mode: DEFAULT_BRIEFING_MODE,
      selectedGhItem: SAMPLE_GH_ITEMS[0],
    });

    expect(state.granularity).toBe("by_commit");
    expect(state.activeStep).toEqual({ kind: "overview" });
    expect(state.commitOrderOids).toEqual([c1Oid, c2Oid, c3Oid]);
    expect(state.commitsByOid[c2Oid].skipped).toBe(true);
    expect(findFirstActiveCommitOid(state)).toBe(c1Oid);
    expect(buildTourStepsByPath(state)).toEqual({});

    // When include_pr_overview is false, start directly at first active commit
    const noOverviewState = createInitialTourState({
      overview: SAMPLE_BY_COMMIT_OVERVIEW,
      scope: { ...DEFAULT_BRIEFING_SCOPE, include_pr_overview: false },
    });
    expect(noOverviewState.activeStep).toEqual({
      kind: "commit_overview",
      commitOid: c1Oid,
    });

    // Advance from overview -> commit 1 overview
    state = confirmCurrentHunkAndAdvance(state);
    expect(state.overviewReviewed).toBe(true);
    expect(state.activeStep).toEqual({ kind: "commit_overview", commitOid: c1Oid });

    // If commit 1 is still ungenerated, navigate next skips to commit 3 (since commit 2 is default_skip)
    const skippedAhead = navigateTourStep(state, "next");
    expect(skippedAhead.activeStep).toEqual({ kind: "commit_overview", commitOid: c3Oid });
    expect(skippedAhead.commitsByOid[c1Oid].reviewed).toBe(false);

    // Loading & applying commit 1 walkthrough initializes its filesByPath
    state = setCommitWalkthroughLoading(state, c1Oid, true, null);
    expect(state.commitsByOid[c1Oid].loading).toBe(true);
    state = applyCommitWalkthroughResult(state, c1Oid, SAMPLE_COMMIT_WALKTHROUGH_1);
    expect(state.commitsByOid[c1Oid].loading).toBe(false);
    expect(state.commitsByOid[c1Oid].fileOrderPaths).toEqual([
      "src/features/briefing/briefingModel.ts",
      "src/features/briefing/briefing.test.tsx",
    ]);
    expect(findFirstActiveFilePath(state)).toBe("src/features/briefing/briefingModel.ts");

    // Sidebar step meta uses active commit's filesByPath
    const commitSidebarMeta = buildTourStepsByPath(state);
    expect(commitSidebarMeta["src/features/briefing/briefingModel.ts"]).toEqual({
      stepIndex: 1,
      skipped: false,
      reviewed: false,
      priority: "must_review",
    });

    // Trail expands overview + commits + generated files under commit 1
    const trailBeforeFile = buildTourTrailSteps(state);
    expect(
      trailBeforeFile.map((s) => ({ kind: s.kind, title: s.title, skipped: s.skipped })),
    ).toEqual([
      { kind: "overview", title: "PR全体", skipped: false },
      { kind: "commit_overview", title: "1111111", skipped: false },
      { kind: "file", title: "briefing/briefingModel.ts", skipped: false },
      { kind: "file", title: "briefing/briefing.test.tsx", skipped: false },
      { kind: "commit_overview", title: "2222222", skipped: true },
      { kind: "commit_overview", title: "3333333", skipped: false },
    ]);

    // Advancing from commit_overview enters 1st active file without prematurely marking commit reviewed
    state = confirmCurrentHunkAndAdvance(state);
    expect(state.commitsByOid[c1Oid].reviewed).toBe(false);
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefingModel.ts",
      commitOid: c1Oid,
      activeHunkIndex: 1,
    });

    // File loading & walkthrough result inside commit
    state = setFileWalkthroughLoading(
      state,
      "src/features/briefing/briefingModel.ts",
      true,
      null,
      c1Oid,
    );
    expect(
      state.commitsByOid[c1Oid].filesByPath["src/features/briefing/briefingModel.ts"].loading,
    ).toBe(true);
    state = applyFileWalkthroughResult(
      state,
      "src/features/briefing/briefingModel.ts",
      SAMPLE_COMMIT_1_FILE_1_WALKTHROUGH,
      c1Oid,
    );
    expect(buildReviewedContexts(state, "src/features/briefing/briefing.test.tsx", c1Oid)).toEqual([
      {
        file_path: "src/features/briefing/briefingModel.ts",
        summary: SAMPLE_COMMIT_1_FILE_1_WALKTHROUGH.context_takeaway,
      },
    ]);

    // Step through hunk 1 -> hunk 2 -> next file in commit 1
    state = confirmCurrentHunkAndAdvance(state);
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefingModel.ts",
      commitOid: c1Oid,
      activeHunkIndex: 2,
    });
    state = confirmCurrentHunkAndAdvance(state);
    expect(
      state.commitsByOid[c1Oid].filesByPath["src/features/briefing/briefingModel.ts"].reviewed,
    ).toBe(true);
    expect(state.activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefing.test.tsx",
      commitOid: c1Oid,
      activeHunkIndex: 1,
    });

    // Navigating prev from commit 1's 1st file vs 2nd file
    const prevFromSecondFile = navigateTourStep(state, "prev");
    expect(prevFromSecondFile.activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefingModel.ts",
      commitOid: c1Oid,
      activeHunkIndex: 1,
    });
    expect(navigateTourStep(prevFromSecondFile, "prev").activeStep).toEqual({
      kind: "commit_overview",
      commitOid: c1Oid,
    });

    // Skipping the last active file in commit 1 marks commit 1 reviewed and advances to commit 3
    const afterSkipLastFile = skipCurrentTourFileAndAdvance(state);
    expect(
      afterSkipLastFile.commitsByOid[c1Oid].filesByPath["src/features/briefing/briefing.test.tsx"]
        .skipped,
    ).toBe(true);
    expect(afterSkipLastFile.commitsByOid[c1Oid].reviewed).toBe(true);
    expect(afterSkipLastFile.activeStep).toEqual({
      kind: "commit_overview",
      commitOid: c3Oid,
    });

    // Confirming the last active file in commit 1 also marks commit 1 reviewed and advances to commit 3
    state = confirmCurrentHunkAndAdvance(state);
    expect(
      state.commitsByOid[c1Oid].filesByPath["src/features/briefing/briefing.test.tsx"].reviewed,
    ).toBe(true);
    expect(state.commitsByOid[c1Oid].reviewed).toBe(true);
    expect(state.activeStep).toEqual({ kind: "commit_overview", commitOid: c3Oid });

    // Prev from commit 3 returns to commit 1's last active file
    expect(navigateTourStep(state, "prev").activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefing.test.tsx",
      commitOid: c1Oid,
      activeHunkIndex: 1,
    });

    // Reviewed commits context includes commit 1
    expect(buildReviewedCommitsContext(state, c3Oid)).toEqual([
      {
        short_oid: "1111111",
        message_subject: "feat(briefing): コミット単位案内用の型と基本状態を追加",
        context_takeaway: SAMPLE_COMMIT_WALKTHROUGH_1.context_takeaway,
      },
    ]);
    expect(formatReviewedCommitsForRequest(state, c3Oid)).toEqual([
      `1111111 (feat(briefing): コミット単位案内用の型と基本状態を追加): ${SAMPLE_COMMIT_WALKTHROUGH_1.context_takeaway}`,
    ]);

    // Toggle commit 2 back in, then skip commit 3 and advance -> enters commit 2? Wait: commit 2 precedes commit 3,
    // so skipping commit 2 advances to commit 3, and toggling file skip in commit 1 works independently.
    state = toggleTourCommitSkip(state, c2Oid);
    expect(state.commitsByOid[c2Oid].skipped).toBe(false);
    state = selectTourStep(state, { kind: "commit_overview", commitOid: c2Oid });
    state = skipCurrentTourCommitAndAdvance(state);
    expect(state.commitsByOid[c2Oid].skipped).toBe(true);
    expect(state.activeStep).toEqual({ kind: "commit_overview", commitOid: c3Oid });

    // Confirming ungenerated commit 3 marks it reviewed
    state = markCurrentTourStepReviewed(state);
    expect(state.commitsByOid[c3Oid].reviewed).toBe(true);
    expect(buildReviewedCommitsContext(state)).toHaveLength(2);

    // Confirming commit_overview when all files inside commit are skipped advances to next commit
    let allSkippedCommitState = createInitialTourState({
      overview: SAMPLE_BY_COMMIT_OVERVIEW,
      scope: { ...DEFAULT_BRIEFING_SCOPE, include_pr_overview: false },
    });
    allSkippedCommitState = applyCommitWalkthroughResult(
      allSkippedCommitState,
      c1Oid,
      SAMPLE_COMMIT_WALKTHROUGH_1,
    );
    allSkippedCommitState = toggleTourFileSkip(
      allSkippedCommitState,
      "src/features/briefing/briefingModel.ts",
      c1Oid,
    );
    allSkippedCommitState = toggleTourFileSkip(
      allSkippedCommitState,
      "src/features/briefing/briefing.test.tsx",
      c1Oid,
    );
    allSkippedCommitState = confirmCurrentHunkAndAdvance(allSkippedCommitState);
    expect(allSkippedCommitState.commitsByOid[c1Oid].reviewed).toBe(true);
    expect(allSkippedCommitState.activeStep).toEqual({
      kind: "commit_overview",
      commitOid: c3Oid,
    });
  });

  it("renders BriefMePopover granularity options and disables by_commit/by_pull_request for working_tree without PR", () => {
    const workingTreeHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "working_tree" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: SAMPLE_GH_ITEMS[1], // Issue, not PR
        onStartWalkthrough: vi.fn(),
      }),
    );

    expect(workingTreeHtml).toContain("進め方の粒度");
    expect(workingTreeHtml).toContain('data-testid="brief-me-granularity-by_file"');
    expect(workingTreeHtml).toContain('data-testid="brief-me-granularity-by_pull_request"');
    expect(workingTreeHtml).toContain('data-testid="brief-me-granularity-by_commit"');
    expect(workingTreeHtml).toContain("ファイル単位で追う（全体まとめ・変更ファイル順）");
    expect(workingTreeHtml).toContain(
      "PR単位で順番を決めて追う（マージPR／スカッシュPR自動判別・なければコミット単位）",
    );
    expect(workingTreeHtml).toContain("コミット単位で順番を決めて細かく追う");
    expect(workingTreeHtml).toContain('data-testid="brief-me-by-commit-note"');
    expect(workingTreeHtml).toContain("PR またはブランチ範囲／コミット選択時に利用できます");
    expect(workingTreeHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="brief-me-granularity-by_pull_request"/,
    );
    expect(workingTreeHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="brief-me-granularity-by_commit"/,
    );
    assertCleanReviewUi(workingTreeHtml);

    const prSelectedHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "working_tree" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: SAMPLE_GH_ITEMS[0], // Pull Request
        granularity: "by_commit",
        onStartWalkthrough: vi.fn(),
      }),
    );

    expect(prSelectedHtml).not.toContain('data-testid="brief-me-by-commit-note"');
    expect(prSelectedHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="brief-me-granularity-by_commit"/,
    );
    expect(prSelectedHtml).toMatch(
      /<button[^>]*aria-pressed="true"[^>]*data-testid="brief-me-granularity-by_commit"/,
    );
    assertCleanReviewUi(prSelectedHtml);

    const rangeTargetHtml = renderToStaticMarkup(
      createElement(BriefMePopover, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "range", base_oid: "v0.1.0", head_oid: "v0.2.0" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
        ghItems: SAMPLE_GH_ITEMS,
        selectedGhItem: null,
        granularity: "by_pull_request",
        scenario: "release_notes",
        rangeLabel: "v0.1.0 .. v0.2.0",
        onStartWalkthrough: vi.fn(),
      }),
    );

    expect(rangeTargetHtml).not.toContain('data-testid="brief-me-by-commit-note"');
    expect(rangeTargetHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="brief-me-granularity-by_pull_request"/,
    );
    expect(rangeTargetHtml).toMatch(
      /<button[^>]*aria-pressed="true"[^>]*data-testid="brief-me-granularity-by_pull_request"/,
    );
    expect(rangeTargetHtml).toContain('data-testid="brief-me-scenario-section"');
    expect(rangeTargetHtml).toContain('data-testid="brief-me-range-label"');
    expect(rangeTargetHtml).toContain("v0.1.0 .. v0.2.0");
    expect(rangeTargetHtml).toContain("通常レビュー");
    expect(rangeTargetHtml).toContain("範囲キャッチアップ");
    expect(rangeTargetHtml).toContain("リリース差分要約");
    expect(rangeTargetHtml).toMatch(
      /<button[^>]*aria-pressed="true"[^>]*data-testid="brief-me-scenario-release_notes"/,
    );
    assertCleanReviewUi(rangeTargetHtml);
  });

  it("renders PrOverviewGuidePanel commit_order and GuidedTourBar commit pills", () => {
    const tourState = createInitialTourState({
      overview: SAMPLE_BY_COMMIT_OVERVIEW,
      selectedGhItem: SAMPLE_GH_ITEMS[0],
    });
    const overviewHtml = renderToStaticMarkup(
      createElement(PrOverviewGuidePanel, {
        overview: SAMPLE_BY_COMMIT_OVERVIEW,
        onToggleSkipFile: vi.fn(),
        onToggleSkipCommit: vi.fn(),
        onSelectCommit: vi.fn(),
        onConfirmOverviewAndStart: vi.fn(),
      }),
    );

    expect(overviewHtml).toContain(
      "AIが提案する追うべきコミット順序（チェックを外してスキップ可能）",
    );
    expect(overviewHtml).toContain('data-testid="pr-overview-commit-order"');
    expect(overviewHtml).toContain('data-testid="pr-overview-commit-row-1"');
    expect(overviewHtml).toContain('data-testid="pr-overview-commit-checkbox-1"');
    expect(overviewHtml).toContain(
      "1. 1111111 feat(briefing): コミット単位案内用の型と基本状態を追加",
    );
    expect(overviewHtml).toContain("2 files +65 -12");
    expect(overviewHtml).toContain('data-testid="pr-overview-commit-skip-1"');
    expect(overviewHtml).toContain('data-testid="pr-overview-start-commits-btn"');
    expect(overviewHtml).toContain("PR全体を確認して 1つ目のコミットへ");
    expect(overviewHtml).not.toContain('data-testid="pr-overview-start-files-btn"');
    assertCleanReviewUi(overviewHtml);

    // Advance to commit 1 in GuidedTourBar
    const atCommitState = confirmCurrentHunkAndAdvance(tourState);
    const commitSteps = buildTourTrailSteps(atCommitState);
    const barWithCommitSkip = renderToStaticMarkup(
      createElement(GuidedTourBar, {
        steps: commitSteps,
        activeStep: atCommitState.activeStep,
        onSelectStep: vi.fn(),
        onMarkReviewed: vi.fn(),
        onSkipCurrentCommit: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(barWithCommitSkip).toContain("Step 2 / 4 · 1111111");
    expect(barWithCommitSkip).toContain('data-step-kind="commit_overview"');
    expect(barWithCommitSkip).toContain("2. 1111111");
    expect(barWithCommitSkip).toContain('data-testid="guided-tour-skip-commit-btn"');
    expect(barWithCommitSkip).toContain("このコミットをスキップ");
    expect(barWithCommitSkip).toContain('data-testid="guided-tour-mark-reviewed-btn"');
    expect(barWithCommitSkip).toContain("このコミットを確認済みにする");
    assertCleanReviewUi(barWithCommitSkip);

    const barWithoutCommitSkip = renderToStaticMarkup(
      createElement(GuidedTourBar, {
        steps: commitSteps,
        activeStep: atCommitState.activeStep,
        onSelectStep: vi.fn(),
        onMarkReviewed: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(barWithoutCommitSkip).not.toContain('data-testid="guided-tour-skip-commit-btn"');
    expect(barWithoutCommitSkip).toContain("このコミットを確認済みにする");
  });

  it("renders CommitOverviewGuidePanel in loading, error, ungenerated prompt, and generated states", () => {
    const commitStep = SAMPLE_BY_COMMIT_OVERVIEW.commit_order[0];

    const loadingHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep,
        walkthrough: null,
        loading: true,
        onGenerate: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(loadingHtml).toContain('data-testid="commit-overview-loading"');
    expect(loadingHtml).toContain("1111111");
    assertCleanReviewUi(loadingHtml);

    const errorHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep,
        walkthrough: null,
        error: "provider_unavailable: AIプロバイダに接続できませんでした",
        onGenerate: vi.fn(),
        onRetry: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(errorHtml).toContain('data-testid="commit-overview-error"');
    expect(errorHtml).toContain("AIプロバイダに接続できませんでした");
    expect(errorHtml).toContain("再試行");
    assertCleanReviewUi(errorHtml);

    const promptHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep,
        walkthrough: null,
        reviewedCommitsCount: 1,
        onGenerate: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(promptHtml).toContain('data-testid="commit-overview-prompt"');
    expect(promptHtml).toContain("省トークン・都度生成モード");
    expect(promptHtml).toContain("1111111");
    expect(promptHtml).toContain(commitStep.message_subject);
    expect(promptHtml).toContain("要確認");
    expect(promptHtml).toContain("2 files +65 -12");
    expect(promptHtml).toContain("確認済みコミット（1件）");
    expect(promptHtml).toContain('data-testid="commit-generate-btn"');
    expect(promptHtml).toContain("このコミットの説明と追う順番を生成する");
    expect(promptHtml).toContain('data-testid="commit-skip-btn"');
    expect(promptHtml).toContain("説明なしでこのコミットをスキップ");
    assertCleanReviewUi(promptHtml);

    const generatedHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep,
        walkthrough: SAMPLE_COMMIT_WALKTHROUGH_1,
        onGenerate: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onSelectFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(generatedHtml).toContain('data-testid="commit-overview-guide-panel"');
    expect(generatedHtml).toContain("なぜこのコミットが必要か");
    expect(generatedHtml).toContain(SAMPLE_COMMIT_WALKTHROUGH_1.why_this_commit);
    expect(generatedHtml).toContain("このコミットで変えたこと");
    expect(generatedHtml).toContain(SAMPLE_COMMIT_WALKTHROUGH_1.what_changed);
    expect(generatedHtml).toContain("次工程への引き継ぎ要点");
    expect(generatedHtml).toContain(SAMPLE_COMMIT_WALKTHROUGH_1.context_takeaway);
    expect(generatedHtml).toContain(
      "このコミット内で追うファイル順序（チェックを外してスキップ可能）",
    );
    expect(generatedHtml).toContain('data-testid="commit-overview-file-order"');
    expect(generatedHtml).toContain('data-testid="commit-overview-file-row-1"');
    expect(generatedHtml).toContain('data-testid="commit-overview-file-checkbox-1"');
    expect(generatedHtml).toContain('data-testid="commit-overview-file-skip-1"');
    expect(generatedHtml).toContain('data-testid="commit-skip-after-btn"');
    expect(generatedHtml).toContain("このコミットをスキップ");
    expect(generatedHtml).toContain('data-testid="commit-start-files-btn"');
    expect(generatedHtml).toContain("このコミットの概要を確認して 1つ目のファイルへ");
    assertCleanReviewUi(generatedHtml);
  });

  it("supports by_pull_request tour state transitions, scenario highlights, granularity note, and PR-unit walkthrough UI", () => {
    expect(DEFAULT_BRIEFING_SCENARIO).toBe("pr_review");
    expect(BRIEFING_SCENARIO_LABELS).toEqual({
      pr_review: "通常レビュー",
      catch_up_range: "範囲キャッチアップ",
      release_notes: "リリース差分要約",
    });
    expect(OVERVIEW_CHANGE_CATEGORY_META.new_feature.label).toBe("新機能");
    expect(OVERVIEW_CHANGE_CATEGORY_META.bug_fix.label).toBe("不具合修正");
    expect(OVERVIEW_CHANGE_CATEGORY_META.improvement.label).toBe("改善");
    expect(OVERVIEW_CHANGE_CATEGORY_META.breaking_or_note.label).toBe("注意点・影響");
    expect(isUnitGranularity("by_pull_request")).toBe(true);
    expect(isUnitGranularity("by_commit")).toBe(true);
    expect(isUnitGranularity("by_file")).toBe(false);
    expect(canUseUnitGranularity({ kind: "working_tree" }, null, "by_pull_request")).toBe(false);
    expect(canUseUnitGranularity({ kind: "working_tree" }, null, "by_file")).toBe(true);
    expect(
      canUseUnitGranularity(
        { kind: "range", base_oid: "v0.1.0", head_oid: "v0.2.0" },
        null,
        "by_pull_request",
      ),
    ).toBe(true);

    const prRangeOverview: PrOverviewBriefing_Serialize = {
      title: "v0.1.0 .. v0.2.0 キャッチアップ要約",
      source_label: "v0.1.0 .. v0.2.0",
      scope_badge: "PR単位（2件のマージ・スカッシュPR）",
      who_and_problem: "数日間の更新を一括でキャッチアップしたい利用者に変化を要約します。",
      overall_approach: "マージ済みPRのまとまり単位で主要機能と注意点を順番に確認します。",
      granularity: "by_pull_request",
      scenario: "catch_up_range",
      granularity_note: "スカッシュマージを含む履歴から PR ごとの変更単位を構成しました。",
      highlights: [
        {
          category: "new_feature",
          title: "範囲キャッチアップモード",
          detail: "2点間範囲から主要PRとハイライトを自動整理します。",
          related_ref: "PR #42",
        },
        {
          category: "bug_fix",
          title: "密グラフのラベル重なり解消",
          detail: "長大ブランチ名の省略表示を追加しました。",
          related_ref: "PR #43",
        },
        {
          category: "breaking_or_note",
          title: "最小OS設定の更新",
          detail: "ビルド時の最小ターゲット指定を確認してください。",
          related_ref: null,
        },
      ],
      file_order: [],
      commit_order: [
        {
          step_index: 1,
          oid: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
          short_oid: "PR #42",
          message_subject: "待機フリーズ解消と段階的レビュー導線",
          priority: "must_review",
          reason: "音声認識とブリーフィング導線の主要変更が含まれます。",
          default_skip: false,
          changed_files_count: 4,
          additions: 120,
          deletions: 25,
          pr_number: 42,
          unit_target: {
            kind: "range",
            base_oid: "0000111100001111000011110000111100001111",
            head_oid: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
          },
        },
        {
          step_index: 2,
          oid: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
          short_oid: "PR #43",
          message_subject: "グラフ重なり修正 (#43)",
          priority: "related",
          reason: "レイアウト計算の修正をまとめたスカッシュPRです。",
          default_skip: false,
          changed_files_count: 2,
          additions: 34,
          deletions: 8,
          pr_number: 43,
          unit_target: {
            kind: "commit",
            oid: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
          },
        },
      ],
      provider: "agy",
      model_id: "gemini-2.5-pro",
      effort: "high",
      session_id: "sess-pr-unit-1",
    };

    const pr1Oid = prRangeOverview.commit_order[0].oid;
    const pr2Oid = prRangeOverview.commit_order[1].oid;
    expect(formatTourUnitTitle(prRangeOverview.commit_order[0])).toBe("PR #42");

    let prTour = createInitialTourState({ overview: prRangeOverview });
    expect(prTour.granularity).toBe("by_pull_request");
    expect(prTour.activeStep).toEqual({ kind: "overview" });

    prTour = confirmCurrentHunkAndAdvance(prTour);
    expect(prTour.activeStep).toEqual({ kind: "commit_overview", commitOid: pr1Oid });

    const prTrail = buildTourTrailSteps(prTour);
    expect(prTrail[1].title).toBe("PR #42");
    expect(prTrail[1].prNumber).toBe(42);
    expect(prTrail[1].unitTarget).toEqual(prRangeOverview.commit_order[0].unit_target);
    expect(prTrail[2].title).toBe("PR #43");

    const prWalkthrough: CommitWalkthroughBriefing_Serialize = {
      ...SAMPLE_COMMIT_WALKTHROUGH_1,
      commit_oid: pr1Oid,
      short_oid: "PR #42",
      message_subject: "待機フリーズ解消と段階的レビュー導線",
      file_order: [
        {
          step_index: 1,
          file_path: "src/features/briefing/briefingModel.ts",
          priority: "must_review",
          reason: "PR単位状態遷移の中心です。",
          default_skip: false,
          additions: 40,
          deletions: 5,
        },
      ],
    };

    prTour = applyCommitWalkthroughResult(prTour, pr1Oid, prWalkthrough);
    expect(buildTourStepsByPath(prTour)["src/features/briefing/briefingModel.ts"]?.stepIndex).toBe(
      1,
    );
    prTour = confirmCurrentHunkAndAdvance(prTour);
    expect(prTour.activeStep).toEqual({
      kind: "file",
      filePath: "src/features/briefing/briefingModel.ts",
      commitOid: pr1Oid,
      activeHunkIndex: 1,
    });
    prTour = confirmCurrentHunkAndAdvance(prTour);
    expect(prTour.commitsByOid[pr1Oid].reviewed).toBe(true);
    expect(prTour.activeStep).toEqual({ kind: "commit_overview", commitOid: pr2Oid });

    // Catch-up PrOverviewGuidePanel rendering (highlights, granularity_note, by_pull_request)
    const catchUpOverviewHtml = renderToStaticMarkup(
      createElement(PrOverviewGuidePanel, {
        overview: prRangeOverview,
        onToggleSkipFile: vi.fn(),
        onToggleSkipCommit: vi.fn(),
        onSelectCommit: vi.fn(),
        onConfirmOverviewAndStart: vi.fn(),
      }),
    );

    expect(catchUpOverviewHtml).toContain('data-testid="pr-overview-scenario-badge"');
    expect(catchUpOverviewHtml).toContain("範囲キャッチアップ");
    expect(catchUpOverviewHtml).toContain('data-testid="pr-overview-granularity-note"');
    expect(catchUpOverviewHtml).toContain(
      "スカッシュマージを含む履歴から PR ごとの変更単位を構成しました。",
    );
    expect(catchUpOverviewHtml).toContain("この期間で進んだこと（キャッチアップ要約）");
    expect(catchUpOverviewHtml).toContain("全体的な変化の傾向と確認ポイント");
    expect(catchUpOverviewHtml).toContain('data-testid="pr-overview-highlights"');
    expect(catchUpOverviewHtml).toContain("新機能");
    expect(catchUpOverviewHtml).toContain("不具合修正");
    expect(catchUpOverviewHtml).toContain("注意点・影響");
    expect(catchUpOverviewHtml).toContain("範囲キャッチアップモード");
    expect(catchUpOverviewHtml).toContain(
      "AIが提案する追うべき PR 順序（チェックを外してスキップ可能）",
    );
    expect(catchUpOverviewHtml).toContain("1. PR #42 待機フリーズ解消と段階的レビュー導線");
    expect(catchUpOverviewHtml).toContain("全体を確認して 1つ目の PR へ");
    assertCleanReviewUi(catchUpOverviewHtml);

    // Release notes scenario headings
    const releaseNotesHtml = renderToStaticMarkup(
      createElement(PrOverviewGuidePanel, {
        overview: {
          ...prRangeOverview,
          scenario: "release_notes",
          granularity: "by_commit",
          granularity_note:
            "この範囲には PR 単位の統合履歴が見つからなかったため、コミット単位で追う形式へ切り替えました（スカッシュ／直接コミット中心）。",
        },
        onToggleSkipFile: vi.fn(),
        onToggleSkipCommit: vi.fn(),
        onConfirmOverviewAndStart: vi.fn(),
      }),
    );
    expect(releaseNotesHtml).toContain("リリース差分要約");
    expect(releaseNotesHtml).toContain("前回リリースからの主な変更点");
    expect(releaseNotesHtml).toContain("リリース全体の方針・アップグレード時の注意点");
    expect(releaseNotesHtml).toContain(
      "AIが提案する追うべきコミット順序（チェックを外してスキップ可能）",
    );
    assertCleanReviewUi(releaseNotesHtml);

    // PR-unit CommitOverviewGuidePanel (prompt & generated) and GuidedTourBar
    const prPromptHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep: prRangeOverview.commit_order[0],
        walkthrough: null,
        reviewedCommitsCount: 1,
        onGenerate: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(prPromptHtml).toContain("PR #42");
    expect(prPromptHtml).toContain("確認済み PR（1件）");
    expect(prPromptHtml).toContain("この PR の説明と追う順番を生成する");
    expect(prPromptHtml).toContain("説明なしでこの PR をスキップ");
    assertCleanReviewUi(prPromptHtml);

    const prGeneratedHtml = renderToStaticMarkup(
      createElement(CommitOverviewGuidePanel, {
        commitStep: prRangeOverview.commit_order[0],
        walkthrough: prWalkthrough,
        onGenerate: vi.fn(),
        onSkipCommit: vi.fn(),
        onToggleSkipFile: vi.fn(),
        onConfirmCommitAndStart: vi.fn(),
      }),
    );
    expect(prGeneratedHtml).toContain("なぜこの PR が必要か");
    expect(prGeneratedHtml).toContain("この PR で変えたこと");
    expect(prGeneratedHtml).toContain(
      "この PR 内で追うファイル順序（チェックを外してスキップ可能）",
    );
    expect(prGeneratedHtml).toContain("この PR をスキップ");
    expect(prGeneratedHtml).toContain("この PR の概要を確認して 1つ目のファイルへ");
    assertCleanReviewUi(prGeneratedHtml);

    const atPr1State = confirmCurrentHunkAndAdvance(
      createInitialTourState({ overview: prRangeOverview }),
    );
    const prBarHtml = renderToStaticMarkup(
      createElement(GuidedTourBar, {
        steps: buildTourTrailSteps(atPr1State),
        activeStep: atPr1State.activeStep,
        onSelectStep: vi.fn(),
        onMarkReviewed: vi.fn(),
        onSkipCurrentCommit: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(prBarHtml).toContain("Step 2 / 3 · PR #42");
    expect(prBarHtml).toContain("2. PR #42");
    expect(prBarHtml).toContain("この PR をスキップ");
    expect(prBarHtml).toContain("この PR を確認済みにする");
    assertCleanReviewUi(prBarHtml);
  });
});

const SAMPLE_AGENT_BOT_STATUS: AgentBotStatus = {
  configured: true,
  app_id: "123456",
  app_slug: "gitbrief-agent",
  bot_actor_login: "gitbrief-agent[bot]",
  app_html_url: "https://github.com/apps/gitbrief-agent",
  install_app_url: "https://github.com/apps/gitbrief-agent/installations/new",
  key_storage: "mac_os_keychain",
  viewer_login: "dev-user",
  policy: "auto_rewrite",
  installations: [],
  cli_hooks: [],
  executable_path: "/usr/local/bin/gitbrief",
};

describe("PR Completion Modal: Bot-authored approval & Self-PR safety guard", () => {
  it("normalizes GitHub actor logins and resolves PR approval eligibility across bot, self, eligible, and unknown cases", () => {
    expect(normalizeGithubLogin("  @Dev-User  ")).toBe("dev-user");
    expect(normalizeGithubLogin("app/gitbrief-agent")).toBe("gitbrief-agent[bot]");
    expect(normalizeGithubLogin("@App/GitBrief-Agent")).toBe("gitbrief-agent[bot]");
    expect(normalizeGithubLogin("gitbrief-agent[BOT]")).toBe("gitbrief-agent[bot]");
    expect(normalizeGithubLogin("   ")).toBeNull();

    // 1. Bot-authored PR (<slug>[bot] and app/<slug>, with or without is_bot_author flag)
    const botRes = resolvePrApprovalEligibility(SAMPLE_GH_ITEMS[0], SAMPLE_AGENT_BOT_STATUS);
    expect(botRes.status).toBe("bot_authored");
    expect(botRes.authorLogin).toBe("gitbrief-agent[bot]");
    expect(botRes.viewerLogin).toBe("dev-user");
    expect(botRes.canApprove).toBe(true);
    expect(botRes.reason).toContain("@dev-user");

    const appPrefixedBotPr: GhContextItem = {
      ...SAMPLE_GH_ITEMS[0],
      author_login: "app/gitbrief-agent",
      is_bot_author: false,
    };
    const appBotRes = resolvePrApprovalEligibility(appPrefixedBotPr, {
      ...SAMPLE_AGENT_BOT_STATUS,
      viewer_login: "@Dev-User",
    });
    expect(appBotRes.status).toBe("bot_authored");
    expect(appBotRes.authorLogin).toBe("app/gitbrief-agent");
    expect(appBotRes.viewerLogin).toBe("Dev-User");
    expect(appBotRes.canApprove).toBe(true);

    const botFlagOnlyPr: GhContextItem = {
      ...SAMPLE_GH_ITEMS[0],
      author_login: null,
      is_bot_author: true,
    };
    expect(resolvePrApprovalEligibility(botFlagOnlyPr, null)).toMatchObject({
      status: "bot_authored",
      authorLogin: null,
      viewerLogin: null,
      canApprove: true,
    });

    // 2. Self-authored PR (case-insensitive & leading @ normalization + app/<slug> vs <slug>[bot])
    const selfPr: GhContextItem = {
      ...SAMPLE_GH_ITEMS[0],
      author_login: "@Dev-User",
      is_bot_author: false,
    };
    const selfRes = resolvePrApprovalEligibility(selfPr, SAMPLE_AGENT_BOT_STATUS);
    expect(selfRes.status).toBe("self_authored");
    expect(selfRes.authorLogin).toBe("Dev-User");
    expect(selfRes.viewerLogin).toBe("dev-user");
    expect(selfRes.canApprove).toBe(false);
    expect(selfRes.reason).toContain("@dev-user");

    const sameBotViewerSelfRes = resolvePrApprovalEligibility(appPrefixedBotPr, {
      ...SAMPLE_AGENT_BOT_STATUS,
      viewer_login: "gitbrief-agent[bot]",
    });
    expect(sameBotViewerSelfRes.status).toBe("self_authored");
    expect(sameBotViewerSelfRes.canApprove).toBe(false);

    // 3. Eligible PR authored by another human user
    const otherHumanPr: GhContextItem = {
      ...SAMPLE_GH_ITEMS[0],
      author_login: "teammate-alice",
      is_bot_author: false,
    };
    expect(resolvePrApprovalEligibility(otherHumanPr, SAMPLE_AGENT_BOT_STATUS)).toMatchObject({
      status: "eligible",
      authorLogin: "teammate-alice",
      viewerLogin: "dev-user",
      canApprove: true,
    });

    // 4. Unknown cases (null, issue, missing author_login or viewer_login)
    expect(resolvePrApprovalEligibility(null, SAMPLE_AGENT_BOT_STATUS)).toMatchObject({
      status: "unknown",
      authorLogin: null,
      viewerLogin: "dev-user",
      canApprove: true,
    });
    expect(resolvePrApprovalEligibility(SAMPLE_GH_ITEMS[1], SAMPLE_AGENT_BOT_STATUS)).toMatchObject(
      {
        status: "unknown",
        authorLogin: null,
        canApprove: true,
      },
    );
    expect(
      resolvePrApprovalEligibility(otherHumanPr, {
        ...SAMPLE_AGENT_BOT_STATUS,
        viewer_login: null,
      }),
    ).toMatchObject({
      status: "unknown",
      authorLogin: "teammate-alice",
      viewerLogin: null,
      canApprove: true,
    });
  });

  it("builds confirmation comment requests and sequentially executes --comment then merge_pull_request", async () => {
    const defaultNote = buildConfirmCommentAndMergeNote({ viewerLogin: "@Dev-User" });
    expect(defaultNote).toContain("@Dev-User");
    expect(defaultNote).toContain("確認済み");
    expect(buildConfirmCommentAndMergeNote()).toContain("自己 PR 確認済みコメント");
    expect(
      buildConfirmCommentAndMergeNote({ customComment: "  単体テストと画面確認が完了しました  " }),
    ).toBe("単体テストと画面確認が完了しました");

    expect(
      buildConfirmCommentReviewRequest("/repo/gitbrief", 42, {
        commentBody: "  ",
        viewerLogin: "dev-user",
      }),
    ).toEqual({
      repo_path: "/repo/gitbrief",
      pr_number: 42,
      verdict: "comment",
      body: "自己 PR 確認済みコメント（@dev-user が変更内容と動作確認を完了したためマージします）。",
    });

    // Sequential success: submitPrReview(--comment) -> mergePullRequest
    const callOrder: string[] = [];
    const submitMock = vi.fn(async (req) => {
      callOrder.push(`review:${req.verdict}:${req.body}`);
      return {
        action: "comment",
        pr_number: 42,
        summary: "PR #42 にコメントを投稿しました。",
        head_ref: "feat/self-pr",
        url: "https://github.com/gitbrief-dev/gitbrief/pull/42#issuecomment-1",
      };
    });
    const mergeMock = vi.fn(async (req) => {
      callOrder.push(`merge:${req.method}:${req.delete_branch}`);
      return {
        action: "squash",
        pr_number: 42,
        summary: "PR #42 を Squash マージしました。",
        head_ref: "feat/self-pr",
        url: "https://github.com/gitbrief-dev/gitbrief/pull/42",
      };
    });

    const combinedResult = await executeConfirmCommentAndMerge({
      repoPath: "/repo/gitbrief",
      prNumber: 42,
      commentBody: "動作確認済みのためマージします。",
      viewerLogin: "dev-user",
      mergeMethod: "squash",
      deleteBranch: true,
      submitReview: submitMock,
      mergePr: mergeMock,
    });

    expect(callOrder).toEqual([
      "review:comment:動作確認済みのためマージします。",
      "merge:squash:true",
    ]);
    expect(isPrClosedOrMergedResult(combinedResult)).toBe(true);
    expect(combinedResult.summary).toContain("確認済みコメントを投稿し");
    expect(combinedResult.summary).toContain("PR #42 を Squash マージしました");

    // Aborts merge if comment submission fails
    const failingSubmit = vi.fn(async () => {
      throw new Error("comment rejected");
    });
    const uncalledMerge = vi.fn();
    await expect(
      executeConfirmCommentAndMerge({
        repoPath: "/repo/gitbrief",
        prNumber: 42,
        mergeMethod: "merge",
        deleteBranch: false,
        submitReview: failingSubmit,
        mergePr: uncalledMerge,
      }),
    ).rejects.toThrow("comment rejected");
    expect(uncalledMerge).not.toHaveBeenCalled();

    // Clarifies partial completion if comment succeeds and merge fails
    const succeedingSubmit = vi.fn(async () => ({
      action: "comment",
      pr_number: 42,
      summary: "commented",
      head_ref: null,
      url: null,
    }));
    const failingMerge = vi.fn(async () => {
      throw { code: "git_error", message: "merge conflict" };
    });
    await expect(
      executeConfirmCommentAndMerge({
        repoPath: "/repo/gitbrief",
        prNumber: 42,
        mergeMethod: "rebase",
        deleteBranch: false,
        submitReview: succeedingSubmit,
        mergePr: failingMerge,
      }),
    ).rejects.toThrow("確認済みコメントは投稿されましたが、Merge に失敗しました");
  });

  it("renders Bot-authored reassurance banner with active LGTM and Self-PR amber guard with disabled Approve and confirm+merge controls", () => {
    const botHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: SAMPLE_GH_ITEMS[0],
        agentBotStatus: SAMPLE_AGENT_BOT_STATUS,
        onSubmitReview: vi.fn(),
        onMergePr: vi.fn(),
      }),
    );

    expect(botHtml).toContain('data-testid="pr-bot-authored-banner"');
    expect(botHtml).not.toContain('data-testid="pr-self-authored-guard"');
    expect(botHtml).toContain("作成: gitbrief-agent[bot]（Agent Bot）");
    expect(botHtml).toContain("Approve 可");
    expect(botHtml).toContain("@dev-user");
    expect(botHtml).toContain("LGTM (Approve)");
    expect(botHtml).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="pr-quick-lgtm-btn"/);
    expect(botHtml).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="pr-verdict-approve"/);
    expect(botHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*data-testid="pr-verdict-approve"/);
    assertCleanReviewUi(botHtml);

    const selfPrItem: GhContextItem = {
      ...SAMPLE_GH_ITEMS[0],
      number: 43,
      title: "自己PRガード確認",
      author_login: "Dev-User",
      is_bot_author: false,
    };
    const selfHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: selfPrItem,
        agentBotStatus: SAMPLE_AGENT_BOT_STATUS,
        onOpenAgentBotSetup: vi.fn(),
        onSubmitReview: vi.fn(),
        onMergePr: vi.fn(),
      }),
    );

    expect(selfHtml).toContain('data-testid="pr-self-authored-guard"');
    expect(selfHtml).not.toContain('data-testid="pr-bot-authored-banner"');
    expect(selfHtml).toContain("自己 PR 検知（Approve 不可）");
    expect(selfHtml).toContain("GitHub 仕様上 Approve はできません");
    expect(selfHtml).toContain("確認済みコメントを投稿して Merge");
    expect(selfHtml).toContain("次回から Agent Bot 名義で PR を作成する設定");
    expect(selfHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="pr-quick-lgtm-btn"/);
    expect(selfHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="pr-verdict-approve"/);
    expect(selfHtml).toMatch(/<button[^>]*title="[^"]*Approve できません[^"]*"/);
    expect(selfHtml).toMatch(
      /<button[^>]*aria-pressed="true"[^>]*data-testid="pr-verdict-comment"/,
    );
    expect(selfHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="pr-confirm-comment-merge-btn"/,
    );
    expect(selfHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="pr-open-agent-bot-setup-btn"/,
    );
    // Narrow 390px viewport wrapping & overflow-safe layout classes
    expect(selfHtml).toContain("px-2 py-3 sm:px-4");
    expect(selfHtml).toContain("break-words");
    assertCleanReviewUi(selfHtml);

    const eligibleHtml = renderToStaticMarkup(
      createElement(PrCompletionModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        prItem: {
          ...SAMPLE_GH_ITEMS[0],
          author_login: "colleague",
          is_bot_author: false,
        },
        agentBotStatus: SAMPLE_AGENT_BOT_STATUS,
        onSubmitReview: vi.fn(),
      }),
    );
    expect(eligibleHtml).not.toContain('data-testid="pr-self-authored-guard"');
    expect(eligibleHtml).not.toContain('data-testid="pr-bot-authored-banner"');
    expect(eligibleHtml).toContain("作成: @colleague · ログイン中 @dev-user で Approve 可");
    expect(eligibleHtml).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="pr-quick-lgtm-btn"/);
    assertCleanReviewUi(eligibleHtml);
  });
});

it("resumes only sessions belonging to the selected provider", () => {
  const codex = { provider: "codex" as const, session_id: "codex-review" };
  const claude = { provider: "claude" as const, session_id: "claude-review" };
  expect(resolveWalkthroughSession("claude", codex)).toBeNull();
  expect(resolveWalkthroughSession("claude", codex, claude)).toBe("claude-review");
  expect(resolveWalkthroughSession("codex", codex, claude)).toBe("codex-review");
});
