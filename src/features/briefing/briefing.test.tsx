import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CodeAnchor,
  commands,
  type GhContextItem,
  type ProviderStatus,
  type ReviewBriefing_Serialize,
  type SendFixResult_Serialize,
  type VoiceReviewReply_Serialize,
} from "../../generated/bindings";
import { AiProviderPill } from "./AiProviderPill";
import { BriefingOverlay } from "./BriefingOverlay";
import {
  buildFixInstruction,
  buildPreviewBriefing,
  formatCodeAnchorChip,
  formatCodeAnchorLines,
  formatGhBranchSummary,
  formatGhItemOptionLabel,
  getAlternativeProviders,
  getAuthStatusMeta,
  invokeAskReviewQuestion,
  invokeGenerateBriefing,
  invokeSendFixToAgent,
  isOverlayDismissKey,
  isSafeExternalUrl,
  NO_REPO_BRIEFING_NOTICE,
  resolveModelId,
  resolveModelLabel,
  resolveProviderSelection,
  resolveProviderStatus,
  sortProviders,
} from "./briefingModel";
import { InlineReviewCard, type InlineReviewMessage } from "./InlineReviewCard";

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
    title: "Full Module Diff & Voice Review",
    head_ref: "feat/full-module-diff",
    base_ref: "main",
    url: "https://github.com/gitbrief-dev/gitbrief/pull/42",
    state: "OPEN",
  },
  {
    number: 18,
    kind: "issue",
    title: "Graph horizontal lane switching",
    head_ref: null,
    base_ref: null,
    url: "https://github.com/gitbrief-dev/gitbrief/issues/18",
    state: "OPEN",
  },
];

const SAMPLE_ANCHOR: CodeAnchor = {
  file_path: "src/diff-engine/fullFileRenderer.ts",
  start_line: 48,
  end_line: 52,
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

  it("formats CodeAnchor chips and builds fix instructions cleanly", () => {
    expect(formatCodeAnchorLines(SAMPLE_ANCHOR)).toBe("L48–L52");
    expect(formatCodeAnchorChip(SAMPLE_ANCHOR)).toBe("fullFileRenderer.ts L48–L52");
    expect(formatCodeAnchorLines({ file_path: "src/App.tsx", start_line: 10, end_line: 10 })).toBe(
      "L10",
    );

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

  it("invokes briefing & fix Tauri commands with expected payloads", async () => {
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
    // Priority order check: Gemini (agy) appears before Claude, which appears before Codex
    expect(openHtml.indexOf("Gemini (agy)")).toBeLessThan(openHtml.indexOf("Claude"));
    expect(openHtml.indexOf("Claude")).toBeLessThan(openHtml.indexOf("Codex"));
    // Auth badges
    expect(openHtml).toContain("Ready");
    expect(openHtml).toContain("LoginRequired");
    expect(openHtml).toContain("CliNotFound");
    // Dynamic model options
    expect(openHtml).toContain("gemini-2.5-pro");
    expect(openHtml).toContain("gemini-2.5-flash");
    // 5-stage effort options
    expect(openHtml).toContain(">Low<");
    expect(openHtml).toContain(">Med<");
    expect(openHtml).toContain(">High<");
    expect(openHtml).toContain(">XHigh<");
    expect(openHtml).toContain(">Max<");
  });
});

describe("BriefingOverlay rendering", () => {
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
    expect(openHtml).toContain("PR #42: Full Module Diff &amp; Voice Review");
    expect(openHtml).toContain("Issue #18: Graph horizontal lane switching");
    expect(openHtml).toContain("1. Goal");
    expect(openHtml).toContain("2. Key Changes");
    expect(openHtml).toContain("3. What to Verify");
    expect(openHtml).toContain("fullFileRenderer.ts L48–L52");
    expect(openHtml).toContain("Esc");
    expect(openHtml).toContain("src/diff-engine/fullFileRenderer.ts L48 へジャンプ");
  });

  it("shows real-repo guidance instead of dummy preview data when repoPath is null or outside Tauri", () => {
    const noRepoHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: null,
        target: { kind: "working_tree" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
        effort: "high",
      }),
    );

    expect(noRepoHtml).toContain('data-testid="briefing-no-repo-notice"');
    expect(noRepoHtml).toContain(NO_REPO_BRIEFING_NOTICE);
    expect(noRepoHtml).not.toContain("src/diff-engine/fullFileRenderer.ts");
    expect(noRepoHtml).not.toContain("Preview Demo");
    expect(noRepoHtml).not.toContain("computeWordDiff");
    expect(noRepoHtml).toContain('data-testid="briefing-generate-btn"');
    expect(noRepoHtml).toContain("disabled");

    const nonTauriWithRepoHtml = renderToStaticMarkup(
      createElement(BriefingOverlay, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        target: { kind: "working_tree" },
        provider: "agy",
        modelId: "gemini-2.5-pro",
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
      "PR #42: Full Module Diff & Voice Review (feat/full-module-diff → main)",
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

describe("InlineReviewCard rendering", () => {
  it("renders header, provider pill, voice thread, Send Fix / Switch / Explain More / Collapse, and collapsed bar", () => {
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
        onChangeProvider: vi.fn(),
        onFixApplied: vi.fn(),
      }),
    );

    expect(expandedHtml).toContain('data-testid="inline-review-card"');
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
      }),
    );

    expect(collapsedHtml).toContain('data-testid="inline-review-card-collapsed"');
    expect(collapsedHtml).toContain("Expand");
    expect(collapsedHtml).not.toContain("Send Fix to Gemini");
  });
});
