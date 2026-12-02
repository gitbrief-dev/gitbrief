import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentBotStatus_Serialize,
  type CreateBotPullRequestResult,
  commands,
  type GitSyncResult,
  type TestAgentBotTokenResult_Serialize,
} from "../../generated/bindings";
import { AgentBotSetupModal } from "./AgentBotSetupModal";
import {
  areAllCliHooksInstalled,
  buildCreateBotPrRequest,
  buildRegisterManualAppRequest,
  buildStartManifestSetupRequest,
  CLI_CLIENT_ORDER,
  DEFAULT_AGENT_BOT_STATUS,
  formatAgentAuthError,
  formatInstallationScopeLabel,
  formatKeyStorageLabel,
  formatTokenTestSummary,
  getCliHookDisplayMeta,
  getHookPolicyDisplayMeta,
  invokeCancelManifestSetup,
  invokeCreatePullRequestAsBot,
  invokeDisconnectAgentBot,
  invokeGetAgentBotStatus,
  invokeInstallAgentCliHooks,
  invokePushBranchAsBot,
  invokeRefreshAgentBotStatus,
  invokeRegisterManualApp,
  invokeSetAgentHookPolicy,
  invokeStartManifestSetup,
  invokeTestAgentBotToken,
  invokeUninstallAgentCliHooks,
  isOverlayDismissKey,
  isSafeExternalUrl,
  isTauriRuntime,
  MANIFEST_READY_EVENT,
  NON_TAURI_AGENT_AUTH_GUIDANCE,
  normalizeLoginForComparison,
  redactSensitiveSecrets,
  resolveAllRepositoriesInstallUrl,
  resolveBotActorLogin,
  resolveHeadBranchCandidates,
  resolvePrimaryInstallation,
  sanitizeAgentAuthUiText,
  sortCliHooks,
  TOKEN_DURABILITY_NOTICE,
  validateCreateBotPrInput,
  validateManualAppInput,
} from "./agentAuthModel";
import { CreateBotPrModal } from "./CreateBotPrModal";

const EMOJI_PATTERN = /\p{Extended_Pictographic}/u;
const RAW_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/;

function assertCleanAgentAuthUi(html: string): void {
  expect(html).not.toMatch(/whisper/i);
  expect(html).not.toMatch(EMOJI_PATTERN);
  expect(html).not.toMatch(RAW_TOKEN_PATTERN);
  expect(html).not.toContain("PRIVATE KEY-----");
}

const CONFIGURED_BOT_STATUS: AgentBotStatus_Serialize = {
  configured: true,
  app_id: "912480",
  app_slug: "gitbrief-agent",
  bot_actor_login: "gitbrief-agent[bot]",
  app_html_url: "https://github.com/apps/gitbrief-agent",
  install_app_url: "https://github.com/apps/gitbrief-agent/installations/new",
  key_storage: "mac_os_keychain",
  viewer_login: "dev-user",
  policy: "auto_rewrite",
  installations: [
    {
      installation_id: "556677",
      account_login: "dev-user",
      account_type: "User",
      scope: "all_repositories",
      html_url: "https://github.com/settings/installations/556677",
    },
  ],
  cli_hooks: [
    {
      client: "codex",
      label: "OpenAI Codex CLI (codex)",
      config_path: "~/.codex/hooks.json",
      config_exists: true,
      hook_installed: true,
      managed_command: "gitbrief agent-auth hook",
    },
    {
      client: "agy",
      label: "Gemini / Antigravity (agy)",
      config_path: "~/.gemini/config/hooks.json",
      config_exists: true,
      hook_installed: true,
      managed_command: "gitbrief agent-auth hook",
    },
    {
      client: "claude",
      label: "Claude Code (claude)",
      config_path: "~/.claude/settings.json",
      config_exists: true,
      hook_installed: false,
      managed_command: null,
    },
  ],
  executable_path: "/usr/local/bin/gitbrief",
};

const originalWindow = globalThis.window;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
});

describe("agentAuthModel pure helpers & IPC wrappers", () => {
  it("exposes constants, runtime checks, URL safety, and secret/Whisper sanitization", () => {
    expect(MANIFEST_READY_EVENT).toBe("agent-auth://manifest-ready");
    expect(CLI_CLIENT_ORDER).toEqual(["agy", "claude", "codex"]);
    expect(isTauriRuntime()).toBe(false);
    expect(isOverlayDismissKey("Escape")).toBe(true);
    expect(isOverlayDismissKey("Enter")).toBe(false);
    expect(isSafeExternalUrl("https://github.com/apps/gitbrief-agent")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);

    const leaked =
      "failed with ghs_1234567890abcdef and Bearer secret.token.value12345 and Whisper -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
    const redacted = redactSensitiveSecrets(leaked);
    expect(redacted).not.toContain("ghs_1234567890abcdef");
    expect(redacted).not.toContain("secret.token.value12345");
    expect(redacted).not.toContain("BEGIN RSA PRIVATE KEY");

    const sanitized = sanitizeAgentAuthUiText(leaked);
    expect(sanitized).not.toMatch(/whisper/i);
    expect(sanitized).toContain("[REDACTED_TOKEN]");
    expect(sanitized).toContain("[REDACTED_PRIVATE_KEY]");

    expect(
      formatAgentAuthError({
        code: "git_error",
        message: "token ghp_SecretTokenValue12345 rejected",
      }),
    ).toBe("git_error: token [REDACTED_TOKEN] rejected");
  });

  it("formats bot actor, storage backend, installation URLs, and 3 CLI hooks in fixed order", () => {
    expect(normalizeLoginForComparison(" @Dev-User ")).toBe("dev-user");
    expect(resolveBotActorLogin(CONFIGURED_BOT_STATUS)).toBe("gitbrief-agent[bot]");
    expect(resolveBotActorLogin({ bot_actor_login: null, app_slug: "custom-bot" })).toBe(
      "custom-bot[bot]",
    );
    expect(resolveBotActorLogin(DEFAULT_AGENT_BOT_STATUS)).toBeNull();

    expect(formatKeyStorageLabel("mac_os_keychain")).toContain("macOS Keychain");
    expect(formatKeyStorageLabel("linux_secret_service")).toContain("Secret Service");
    expect(formatKeyStorageLabel("protected_local_file")).toContain("0600");
    expect(formatKeyStorageLabel(null)).toBe("未保存");

    expect(formatInstallationScopeLabel("all_repositories")).toContain("All repositories");
    expect(formatInstallationScopeLabel("selected_repositories")).toContain(
      "Selected repositories",
    );

    expect(resolvePrimaryInstallation(CONFIGURED_BOT_STATUS)?.installation_id).toBe("556677");
    expect(resolveAllRepositoriesInstallUrl(CONFIGURED_BOT_STATUS)).toBe(
      "https://github.com/apps/gitbrief-agent/installations/new",
    );
    expect(
      resolveAllRepositoriesInstallUrl({
        ...CONFIGURED_BOT_STATUS,
        install_app_url: "javascript:alert(1)",
        installations: [],
        app_html_url: null,
        app_slug: "fallback-bot",
      }),
    ).toBe("https://github.com/apps/fallback-bot/installations/new");

    const sortedHooks = sortCliHooks(CONFIGURED_BOT_STATUS.cli_hooks);
    expect(sortedHooks.map((h) => h.client)).toEqual(["agy", "claude", "codex"]);
    expect(areAllCliHooksInstalled(sortedHooks)).toBe(false);
    expect(areAllCliHooksInstalled(sortedHooks.map((h) => ({ ...h, hook_installed: true })))).toBe(
      true,
    );

    expect(getCliHookDisplayMeta("agy").title).toContain("Gemini / Antigravity");
    expect(getCliHookDisplayMeta("claude").defaultConfigPath).toBe("~/.claude/settings.json");
    expect(getCliHookDisplayMeta("codex").defaultConfigPath).toBe("~/.codex/hooks.json");

    expect(getHookPolicyDisplayMeta("auto_rewrite").badge).toBe("推奨");
    expect(getHookPolicyDisplayMeta("block_ai_push").badge).toBe("厳格");
  });

  it("formats token test summary safely and validates manual App / Create Bot PR forms", () => {
    const tokenSummary = formatTokenTestSummary({
      ok: true,
      repo_slug: "gitbrief-dev/gitbrief",
      bot_actor_login: "gitbrief-agent[bot]",
      installation_id: "556677",
      expires_at: "2026-12-03T02:00:00Z",
      permissions: ["contents:write", "pull_requests:write"],
      message: "Token ghs_LeakyTestToken9999 issued",
    });
    expect(tokenSummary.durabilityNotice).toBe(TOKEN_DURABILITY_NOTICE);
    expect(tokenSummary.permissionsLabel).toBe("contents:write, pull_requests:write");
    expect(tokenSummary.safeMessage).toBe("Token [REDACTED_TOKEN] issued");
    expect(tokenSummary.safeMessage).not.toContain("ghs_LeakyTestToken9999");

    expect(buildStartManifestSetupRequest({ appName: " my-bot ", organizationLogin: " " })).toEqual(
      {
        app_name: "my-bot",
        organization_login: null,
      },
    );

    expect(validateManualAppInput({ appId: "", appSlug: "", privateKeyPem: "" })).toContain(
      "App ID",
    );
    expect(validateManualAppInput({ appId: "abc", appSlug: "", privateKeyPem: "" })).toContain(
      "半角数字",
    );
    expect(
      validateManualAppInput({ appId: "912480", appSlug: "", privateKeyPem: "not-a-pem" }),
    ).toContain("PEM");
    expect(
      validateManualAppInput({
        appId: "912480",
        appSlug: "gitbrief-agent",
        privateKeyPem: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
      }),
    ).toBeNull();
    expect(
      buildRegisterManualAppRequest({
        appId: " 912480 ",
        appSlug: " ",
        privateKeyPem: " -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- ",
      }),
    ).toEqual({
      app_id: "912480",
      app_slug: null,
      private_key_pem: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    });

    expect(
      resolveHeadBranchCandidates({
        headBranchCandidates: ["feat/a", "HEAD", "feat/b", "feat/a"],
        currentHeadBranch: "feat/b",
        initialHeadBranch: "feat/init",
      }),
    ).toEqual(["feat/init", "feat/b", "feat/a"]);

    expect(
      validateCreateBotPrInput({
        repoPath: null,
        headBranch: "feat/a",
        baseBranch: "main",
        title: "test",
      }),
    ).toContain("ローカルリポジトリ");
    expect(
      validateCreateBotPrInput({
        repoPath: "/repo",
        headBranch: "main",
        baseBranch: "main",
        title: "test",
      }),
    ).toContain("異なるブランチ");
    expect(
      buildCreateBotPrRequest({
        repoPath: " /repo/gitbrief ",
        headBranch: " feat/bot ",
        baseBranch: " main ",
        title: " feat: bot pr ",
        body: " body ",
        draft: true,
        pushFirst: true,
      }),
    ).toEqual({
      repo_path: "/repo/gitbrief",
      head_branch: "feat/bot",
      base_branch: "main",
      title: "feat: bot pr",
      body: "body",
      draft: true,
      push_first: true,
    });
  });

  it("wraps all agent_auth Tauri IPC commands cleanly", async () => {
    const mockTokenResult: TestAgentBotTokenResult_Serialize = {
      ok: true,
      repo_slug: "gitbrief-dev/gitbrief",
      bot_actor_login: "gitbrief-agent[bot]",
      installation_id: "556677",
      expires_at: "2026-12-03T02:00:00Z",
      permissions: ["contents:write", "pull_requests:write"],
      message: "ok",
    };
    const mockSync: GitSyncResult = {
      action: "push_bot",
      summary: "pushed as bot",
      ahead: 0,
      behind: 0,
    };
    const mockPr: CreateBotPullRequestResult = {
      pr_number: 101,
      title: "feat: bot pr",
      head_branch: "feat/bot",
      base_branch: "main",
      author_login: "gitbrief-agent[bot]",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/101",
      summary: "PR #101 created",
    };

    const getSpy = vi.spyOn(commands, "getAgentBotStatus").mockResolvedValue(CONFIGURED_BOT_STATUS);
    const refreshSpy = vi
      .spyOn(commands, "refreshAgentBotStatus")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const startSpy = vi
      .spyOn(commands, "startGithubAppManifestSetup")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const cancelSpy = vi.spyOn(commands, "cancelGithubAppManifestSetup").mockResolvedValue(null);
    const manualSpy = vi
      .spyOn(commands, "registerGithubAppManual")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const disconnectSpy = vi
      .spyOn(commands, "disconnectAgentBot")
      .mockResolvedValue(DEFAULT_AGENT_BOT_STATUS);
    const testSpy = vi.spyOn(commands, "testAgentBotToken").mockResolvedValue(mockTokenResult);
    const installSpy = vi
      .spyOn(commands, "installAgentCliHooks")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const uninstallSpy = vi
      .spyOn(commands, "uninstallAgentCliHooks")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const policySpy = vi
      .spyOn(commands, "setAgentHookPolicy")
      .mockResolvedValue(CONFIGURED_BOT_STATUS);
    const pushSpy = vi.spyOn(commands, "pushBranchAsBot").mockResolvedValue(mockSync);
    const createPrSpy = vi.spyOn(commands, "createPullRequestAsBot").mockResolvedValue(mockPr);

    await expect(invokeGetAgentBotStatus()).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(invokeRefreshAgentBotStatus()).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(
      invokeStartManifestSetup({ app_name: "gitbrief-agent", organization_login: null }),
    ).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(invokeCancelManifestSetup()).resolves.toBeNull();
    await expect(
      invokeRegisterManualApp({
        app_id: "912480",
        app_slug: "gitbrief-agent",
        private_key_pem: "PEM",
      }),
    ).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(invokeDisconnectAgentBot()).resolves.toEqual(DEFAULT_AGENT_BOT_STATUS);
    await expect(invokeTestAgentBotToken("/repo/gitbrief")).resolves.toEqual(mockTokenResult);
    await expect(invokeInstallAgentCliHooks(["agy", "claude"], "auto_rewrite")).resolves.toEqual(
      CONFIGURED_BOT_STATUS,
    );
    await expect(invokeUninstallAgentCliHooks(["codex"])).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(invokeSetAgentHookPolicy("block_ai_push")).resolves.toEqual(CONFIGURED_BOT_STATUS);
    await expect(invokePushBranchAsBot("/repo/gitbrief")).resolves.toEqual(mockSync);
    await expect(
      invokeCreatePullRequestAsBot({
        repo_path: "/repo/gitbrief",
        head_branch: "feat/bot",
        base_branch: "main",
        title: "feat: bot pr",
        body: "desc",
        draft: false,
        push_first: true,
      }),
    ).resolves.toEqual(mockPr);

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith({
      app_name: "gitbrief-agent",
      organization_login: null,
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(manualSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(testSpy).toHaveBeenCalledWith({ repo_path: "/repo/gitbrief" });
    expect(installSpy).toHaveBeenCalledWith({
      clients: ["agy", "claude"],
      policy: "auto_rewrite",
    });
    expect(uninstallSpy).toHaveBeenCalledWith({ clients: ["codex"] });
    expect(policySpy).toHaveBeenCalledWith({ policy: "block_ai_push" });
    expect(pushSpy).toHaveBeenCalledWith("/repo/gitbrief");
    expect(createPrSpy).toHaveBeenCalledTimes(1);
  });
});

describe("AgentBotSetupModal & CreateBotPrModal SSR rendering", () => {
  it("renders AgentBotSetupModal unconfigured state, all 3 CLI cards, waiting/fallback state, manual form, and sanitized token test", () => {
    expect(
      renderToStaticMarkup(
        createElement(AgentBotSetupModal, {
          isOpen: false,
          onClose: vi.fn(),
        }),
      ),
    ).toBe("");

    const unconfiguredHtml = renderToStaticMarkup(
      createElement(AgentBotSetupModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        status: DEFAULT_AGENT_BOT_STATUS,
      }),
    );
    expect(unconfiguredHtml).toContain('data-testid="agent-bot-setup-modal"');
    expect(unconfiguredHtml).toContain('data-testid="agent-bot-non-tauri-notice"');
    expect(unconfiguredHtml).toContain(NON_TAURI_AGENT_AUTH_GUIDANCE);
    expect(unconfiguredHtml).toContain("未設定");
    expect(unconfiguredHtml).toContain("1クリック GitHub App 作成 (Manifest)");
    expect(unconfiguredHtml).toContain("All repositories 導入・確認");
    expect(unconfiguredHtml).toContain("手動 App ID / PEM 登録");
    expect(unconfiguredHtml).toContain("3環境まとめて導入 / 更新");
    // All 3 AI CLIs and their config file paths
    expect(unconfiguredHtml).toContain("Gemini / Antigravity (agy・Swarm・Teamwork)");
    expect(unconfiguredHtml).toContain("~/.gemini/config/hooks.json");
    expect(unconfiguredHtml).toContain("Claude Code (claude)");
    expect(unconfiguredHtml).toContain("~/.claude/settings.json");
    expect(unconfiguredHtml).toContain("OpenAI Codex CLI (codex)");
    expect(unconfiguredHtml).toContain("~/.codex/hooks.json");
    // Hook policies
    expect(unconfiguredHtml).toContain("auto_rewrite");
    expect(unconfiguredHtml).toContain("block_ai_push");
    assertCleanAgentAuthUi(unconfiguredHtml);

    const configuredHtml = renderToStaticMarkup(
      createElement(AgentBotSetupModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        status: CONFIGURED_BOT_STATUS,
        initialManifestWaiting: true,
        initialManifestReady: {
          start_url: "https://github.com/settings/apps/new?state=abc",
          account_target: "dev-user",
        },
        initialManualFormOpen: true,
        initialTokenTestResult: {
          ok: true,
          repo_slug: "gitbrief-dev/gitbrief",
          bot_actor_login: "gitbrief-agent[bot]",
          installation_id: "556677",
          expires_at: "2026-12-03T02:00:00Z",
          permissions: ["contents:write", "pull_requests:write"],
          message: "raw token ghs_ShouldNeverAppearInUi12345 verified",
        },
      }),
    );

    expect(configuredHtml).toContain("連携済み");
    expect(configuredHtml).toContain("gitbrief-agent[bot]");
    expect(configuredHtml).toContain("#912480");
    expect(configuredHtml).toContain("OS キーチェーン保護 (macOS Keychain)");
    expect(configuredHtml).toContain("All repositories（全リポジトリ適用）");
    expect(configuredHtml).toContain("@dev-user (Approve 可)");
    expect(configuredHtml).toContain("連携解除");
    // Waiting UI + fallback link + Cancel
    expect(configuredHtml).toContain('data-testid="agent-manifest-waiting"');
    expect(configuredHtml).toContain('data-testid="agent-manifest-fallback-link"');
    expect(configuredHtml).toContain("https://github.com/settings/apps/new?state=abc");
    expect(configuredHtml).toContain('data-testid="agent-manifest-cancel-btn"');
    // Manual form
    expect(configuredHtml).toContain('data-testid="agent-manual-form"');
    expect(configuredHtml).toContain("手動登録を保存");
    // Token test result: durability notice + permissions + zero raw token leak
    expect(configuredHtml).toContain('data-testid="agent-token-test-result"');
    expect(configuredHtml).toContain(TOKEN_DURABILITY_NOTICE);
    expect(configuredHtml).toContain("contents:write, pull_requests:write");
    expect(configuredHtml).toContain("gitbrief-dev/gitbrief");
    expect(configuredHtml).not.toContain("ghs_ShouldNeverAppearInUi12345");
    assertCleanAgentAuthUi(configuredHtml);

    const strictPolicyHtml = renderToStaticMarkup(
      createElement(AgentBotSetupModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        status: { ...CONFIGURED_BOT_STATUS, policy: "block_ai_push" },
        initialTokenTestResult: {
          ok: false,
          repo_slug: "gitbrief-dev/gitbrief",
          bot_actor_login: "gitbrief-agent[bot]",
          installation_id: "556677",
          expires_at: null,
          permissions: [],
          message: "Repository not installed yet",
        },
      }),
    );
    expect(strictPolicyHtml).toContain('checked="" value="block_ai_push"');
    expect(strictPolicyHtml).toContain("トークン発給テスト失敗");
    assertCleanAgentAuthUi(strictPolicyHtml);
  });

  it("renders CreateBotPrModal with role separation banner, branches, VoiceDictateButton x2, checkboxes, and created PR result", () => {
    expect(
      renderToStaticMarkup(
        createElement(CreateBotPrModal, {
          isOpen: false,
          onClose: vi.fn(),
          repoPath: "/repo/gitbrief",
        }),
      ),
    ).toBe("");

    const createdResult: CreateBotPullRequestResult = {
      pr_number: 101,
      title: "feat(auth): Agent Bot 経由の PR 作成導線を追加",
      head_branch: "feat/agent-bot-hooks",
      base_branch: "main",
      author_login: "gitbrief-agent[bot]",
      url: "https://github.com/gitbrief-dev/gitbrief/pull/101",
      summary: "Bot 名義でブランチ Push と Pull Request を作成しました。",
    };

    const modalHtml = renderToStaticMarkup(
      createElement(CreateBotPrModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        agentBotStatus: CONFIGURED_BOT_STATUS,
        currentHeadBranch: "feat/agent-bot-hooks",
        headBranchCandidates: ["feat/agent-bot-hooks", "fix/hook-policy"],
        defaultBaseBranch: "main",
        provider: "agy",
        modelId: "gemini-2.5-pro",
        availableModelIds: ["gemini-2.5-flash"],
        onPrCreated: vi.fn(),
        onProceedToReview: vi.fn(),
        initialCreatedResult: createdResult,
      }),
    );

    expect(modalHtml).toContain('data-testid="create-bot-pr-modal"');
    expect(modalHtml).toContain("Push &amp; PR 作成者:");
    expect(modalHtml).toContain("gitbrief-agent[bot]");
    expect(modalHtml).toContain("Approve 担当:");
    expect(modalHtml).toContain("@dev-user（本人）");
    expect(modalHtml).toContain('data-testid="bot-pr-head-select"');
    expect(modalHtml).toContain('data-testid="bot-pr-head-input"');
    expect(modalHtml).toContain("feat/agent-bot-hooks");
    expect(modalHtml).toContain("fix/hook-policy");
    expect(modalHtml).toContain('data-testid="bot-pr-base-input"');
    expect(modalHtml).toContain('data-testid="bot-pr-push-first-checkbox"');
    expect(modalHtml).toContain('data-testid="bot-pr-draft-checkbox"');
    expect(modalHtml).toContain("音声でタイトル");
    expect(modalHtml).toContain("音声でPR文を整形");
    const dictateBtnMatches = modalHtml.match(/data-testid="voice-dictate-btn"/g) ?? [];
    expect(dictateBtnMatches).toHaveLength(2);
    // Created PR result + link + proceed review button
    expect(modalHtml).toContain('data-testid="bot-pr-created-result"');
    expect(modalHtml).toContain("PR #101: feat(auth): Agent Bot 経由の PR 作成導線を追加");
    expect(modalHtml).toContain("https://github.com/gitbrief-dev/gitbrief/pull/101");
    expect(modalHtml).toContain('data-testid="bot-pr-proceed-review-btn"');
    assertCleanAgentAuthUi(modalHtml);

    // Unconfigured bot warning
    const unconfiguredPrHtml = renderToStaticMarkup(
      createElement(CreateBotPrModal, {
        isOpen: true,
        onClose: vi.fn(),
        repoPath: "/repo/gitbrief",
        agentBotStatus: DEFAULT_AGENT_BOT_STATUS,
        onOpenAgentBotSetup: vi.fn(),
      }),
    );
    expect(unconfiguredPrHtml).toContain('data-testid="bot-pr-unconfigured-warning"');
    expect(unconfiguredPrHtml).toContain('data-testid="bot-pr-open-setup-btn"');
    assertCleanAgentAuthUi(unconfiguredPrHtml);
  });
});
