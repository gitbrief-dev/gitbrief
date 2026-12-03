import {
  type AgentBotInstallation,
  type AgentBotStatus,
  type AgentBotStatus_Serialize,
  type AgentCliClient,
  type BotInstallationScope,
  type CliHookStatus,
  type CliHookStatus_Serialize,
  type CreateBotPullRequestRequest,
  type CreateBotPullRequestRequest_Serialize,
  type CreateBotPullRequestResult,
  commands,
  type GitSyncResult,
  type HookExecutionPolicy,
  type KeyStorageBackend,
  type RegisterManualAppRequest,
  type RegisterManualAppRequest_Serialize,
  type StartManifestSetupRequest,
  type StartManifestSetupRequest_Serialize,
  type TestAgentBotTokenResult,
} from "../../generated/bindings";

export const MANIFEST_READY_EVENT = "agent-auth://manifest-ready";

export const CLI_CLIENT_ORDER: readonly AgentCliClient[] = ["agy", "claude", "codex"];

export const NON_TAURI_AGENT_AUTH_GUIDANCE =
  "Agent Bot の GitHub 連携・キーチェーン保存・CLI フック設定は Tauri デスクトップ起動時（just dev）に動作します。";

export const TOKEN_DURABILITY_NOTICE =
  "短期トークン確認済み（有効期限到来時・数日間の長期タスク中も自動で再発行されます）";

export interface CliHookDisplayMeta {
  client: AgentCliClient;
  title: string;
  subtitle: string;
  defaultConfigPath: string;
  hookMatcher: string;
}

const CLI_HOOK_META_MAP: Record<AgentCliClient, CliHookDisplayMeta> = {
  agy: {
    client: "agy",
    title: "Gemini / Antigravity (agy・Swarm・Teamwork)",
    subtitle: "Swarm・Teamwork・Subagents 含む run_command 境界",
    defaultConfigPath: "~/.gemini/config/hooks.json",
    hookMatcher: "PreToolUse (run_command)",
  },
  claude: {
    client: "claude",
    title: "Claude Code (claude)",
    subtitle: "Subagents を含む Bash 実行境界",
    defaultConfigPath: "~/.claude/settings.json",
    hookMatcher: "PreToolUse (Bash)",
  },
  codex: {
    client: "codex",
    title: "OpenAI Codex CLI (codex)",
    subtitle: "Codex Bash 実行境界",
    defaultConfigPath: "~/.codex/hooks.json",
    hookMatcher: "PreToolUse (^Bash$)",
  },
};

export interface HookPolicyDisplayMeta {
  policy: HookExecutionPolicy;
  badge: string;
  title: string;
  description: string;
}

const HOOK_POLICY_META_MAP: Record<HookExecutionPolicy, HookPolicyDisplayMeta> = {
  auto_rewrite: {
    policy: "auto_rewrite",
    badge: "推奨",
    title: "透過的短期トークン自動注入 (auto_rewrite)",
    description:
      "AI の git push / gh pr create 実行時にフック境界で短期 Installation Token のみを自動注入し、秘密鍵 (.pem) を AI へ渡さず Bot 名義で実行します。",
  },
  block_ai_push: {
    policy: "block_ai_push",
    badge: "厳格",
    title: "厳格ブロック＋GUI送信 (block_ai_push)",
    description:
      "AI CLI からの直接 git push / gh pr create をブロックし、GitBrief GUI（Bot Push / Bot PR 作成）からの送信のみを許可します。",
  },
};

function buildDefaultCliHook(client: AgentCliClient): CliHookStatus_Serialize {
  const meta = CLI_HOOK_META_MAP[client];
  return {
    client,
    label: meta.title,
    config_path: meta.defaultConfigPath,
    config_exists: false,
    hook_installed: false,
    managed_command: null,
  };
}

export const DEFAULT_AGENT_BOT_STATUS: AgentBotStatus_Serialize = {
  configured: false,
  app_id: null,
  app_slug: null,
  bot_actor_login: null,
  app_html_url: null,
  install_app_url: null,
  key_storage: null,
  viewer_login: null,
  policy: "auto_rewrite",
  installations: [],
  cli_hooks: CLI_CLIENT_ORDER.map(buildDefaultCliHook),
  executable_path: "gitbrief",
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isSafeExternalUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"));
}

export function isOverlayDismissKey(key: string): boolean {
  return key === "Escape";
}

/**
 * Strips any accidental token, PEM private key, or Bearer credential patterns before displaying text in UI.
 */
export function redactSensitiveSecrets(text: string): string {
  return text
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, "[REDACTED_TOKEN]")
    .replace(
      /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [REDACTED]");
}

export function sanitizeAgentAuthUiText(text: string | null | undefined): string {
  if (!text) return "";
  const cleaned = redactSensitiveSecrets(text)
    .replace(/\s*whisper\s*/gi, "音声認識")
    .trim();
  return cleaned;
}

export function formatAgentAuthError(err: unknown): string {
  let raw: string;
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    const appErr = err as { code: string; message: string };
    raw = `${appErr.code}: ${appErr.message}`;
  } else if (err instanceof Error) {
    raw = err.message;
  } else {
    raw = String(err);
  }
  return sanitizeAgentAuthUiText(raw) || "Agent Bot 操作中にエラーが発生しました。";
}

export function normalizeLoginForComparison(login: string | null | undefined): string | null {
  if (!login) return null;
  const trimmed = login.trim().replace(/^@+/, "").toLowerCase();
  return trimmed || null;
}

export function resolveBotActorLogin(
  status: Pick<AgentBotStatus, "bot_actor_login" | "app_slug"> | null | undefined,
): string | null {
  if (!status) return null;
  const explicit = status.bot_actor_login?.trim();
  if (explicit) return explicit;
  const slug = status.app_slug?.trim();
  if (slug) return `${slug}[bot]`;
  return null;
}

export function formatKeyStorageLabel(backend: KeyStorageBackend | null | undefined): string {
  switch (backend) {
    case "mac_os_keychain":
      return "OS キーチェーン保護 (macOS Keychain)";
    case "linux_secret_service":
      return "OS シークレット保護 (Secret Service)";
    case "protected_local_file":
      return "保護されたローカル鍵ファイル (0600)";
    default:
      return "未保存";
  }
}

export function formatInstallationScopeLabel(scope: BotInstallationScope): string {
  switch (scope) {
    case "all_repositories":
      return "All repositories（全リポジトリ適用）";
    case "selected_repositories":
      return "Selected repositories（一部リポジトリ）";
    case "unknown":
      return "All repositories / 確認中";
  }
}

export function resolvePrimaryInstallation(
  status: AgentBotStatus | null | undefined,
): AgentBotInstallation | null {
  if (!status || status.installations.length === 0) return null;
  return (
    status.installations.find((item) => item.scope === "all_repositories") ??
    status.installations[0] ??
    null
  );
}

export function resolveAllRepositoriesInstallUrl(
  status: AgentBotStatus | null | undefined,
): string | null {
  if (!status) return null;
  if (isSafeExternalUrl(status.install_app_url)) {
    return status.install_app_url;
  }
  const primary = resolvePrimaryInstallation(status);
  if (isSafeExternalUrl(primary?.html_url)) {
    return primary.html_url;
  }
  if (isSafeExternalUrl(status.app_html_url)) {
    return status.app_html_url;
  }
  const slug = status.app_slug?.trim();
  if (slug) {
    return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
  }
  return null;
}

export function getCliHookDisplayMeta(client: AgentCliClient): CliHookDisplayMeta {
  return CLI_HOOK_META_MAP[client];
}

export function getHookPolicyDisplayMeta(policy: HookExecutionPolicy): HookPolicyDisplayMeta {
  return HOOK_POLICY_META_MAP[policy];
}

export function sortCliHooks(hooks: readonly CliHookStatus[] | null | undefined): CliHookStatus[] {
  const byClient = new Map<AgentCliClient, CliHookStatus>();
  for (const item of hooks ?? []) {
    byClient.set(item.client, item);
  }
  return CLI_CLIENT_ORDER.map((client) => {
    const existing = byClient.get(client);
    if (!existing) {
      return buildDefaultCliHook(client);
    }
    const meta = CLI_HOOK_META_MAP[client];
    return {
      ...existing,
      config_path: existing.config_path?.trim() || meta.defaultConfigPath,
      label: existing.label?.trim() || meta.title,
    };
  });
}

export function areAllCliHooksInstalled(
  hooks: readonly CliHookStatus[] | null | undefined,
): boolean {
  const sorted = sortCliHooks(hooks);
  return sorted.length === CLI_CLIENT_ORDER.length && sorted.every((item) => item.hook_installed);
}

export interface TokenTestDisplaySummary {
  ok: boolean;
  repoSlug: string;
  botActorLogin: string;
  installationId: string;
  expiresAtLabel: string;
  permissionsLabel: string;
  safeMessage: string;
  durabilityNotice: string;
}

export function formatTokenTestSummary(result: TestAgentBotTokenResult): TokenTestDisplaySummary {
  const permissionsLabel =
    result.permissions.length > 0
      ? result.permissions.join(", ")
      : "contents:write, pull_requests:write";
  const expiresAtLabel = result.expires_at?.trim() || "約 1 時間（期限到来時は自動再発行）";
  return {
    ok: result.ok,
    repoSlug: sanitizeAgentAuthUiText(result.repo_slug) || "対象リポジトリ",
    botActorLogin: sanitizeAgentAuthUiText(result.bot_actor_login) || "agent-bot[bot]",
    installationId: sanitizeAgentAuthUiText(result.installation_id) || "-",
    expiresAtLabel: sanitizeAgentAuthUiText(expiresAtLabel),
    permissionsLabel: sanitizeAgentAuthUiText(permissionsLabel),
    safeMessage: sanitizeAgentAuthUiText(result.message),
    durabilityNotice: TOKEN_DURABILITY_NOTICE,
  };
}

export function buildStartManifestSetupRequest(params: {
  appName: string;
  organizationLogin: string;
}): StartManifestSetupRequest_Serialize {
  return {
    app_name: params.appName.trim() || null,
    organization_login: params.organizationLogin.trim() || null,
  };
}

export function validateManualAppInput(params: {
  appId: string;
  appSlug?: string;
  privateKeyPem: string;
}): string | null {
  const appId = params.appId.trim();
  if (!appId) {
    return "GitHub App ID を入力してください。";
  }
  if (!/^\d+$/.test(appId)) {
    return "GitHub App ID は半角数字で入力してください。";
  }
  const pem = params.privateKeyPem.trim();
  if (!pem) {
    return "秘密鍵 (PEM) を貼り付けてください。";
  }
  if (!pem.includes("BEGIN") || !pem.includes("PRIVATE KEY")) {
    return "有効な PEM 形式の秘密鍵（BEGIN ... PRIVATE KEY）を入力してください。";
  }
  return null;
}

export function buildRegisterManualAppRequest(params: {
  appId: string;
  appSlug: string;
  privateKeyPem: string;
}): RegisterManualAppRequest_Serialize {
  return {
    app_id: params.appId.trim(),
    app_slug: params.appSlug.trim() || null,
    private_key_pem: params.privateKeyPem.trim(),
  };
}

export function resolveHeadBranchCandidates(params: {
  headBranchCandidates?: readonly string[];
  currentHeadBranch?: string | null;
  initialHeadBranch?: string | null;
}): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushUnique = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed === "HEAD" || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  pushUnique(params.initialHeadBranch);
  pushUnique(params.currentHeadBranch);
  for (const candidate of params.headBranchCandidates ?? []) {
    pushUnique(candidate);
  }
  return ordered;
}

export function validateCreateBotPrInput(params: {
  repoPath: string | null | undefined;
  headBranch: string;
  baseBranch: string;
  title: string;
}): string | null {
  if (!params.repoPath?.trim()) {
    return "ローカルリポジトリを開いてから Bot PR を作成してください。";
  }
  if (!params.headBranch.trim()) {
    return "作業ブランチ (Head) を指定してください。";
  }
  if (!params.baseBranch.trim()) {
    return "マージ先ブランチ (Base) を指定してください。";
  }
  if (params.headBranch.trim() === params.baseBranch.trim()) {
    return "Head ブランチと Base ブランチには異なるブランチを指定してください。";
  }
  if (!params.title.trim()) {
    return "PR タイトルを入力してください。";
  }
  return null;
}

export function buildCreateBotPrRequest(params: {
  repoPath: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  pushFirst: boolean;
}): CreateBotPullRequestRequest_Serialize {
  return {
    repo_path: params.repoPath.trim(),
    head_branch: params.headBranch.trim() || null,
    base_branch: params.baseBranch.trim() || "main",
    title: params.title.trim(),
    body: params.body.trim(),
    draft: params.draft,
    push_first: params.pushFirst,
  };
}

export async function invokeGetAgentBotStatus(): Promise<AgentBotStatus> {
  return commands.getAgentBotStatus();
}

export async function invokeRefreshAgentBotStatus(): Promise<AgentBotStatus> {
  return commands.refreshAgentBotStatus();
}

export async function invokeStartManifestSetup(
  request: StartManifestSetupRequest,
): Promise<AgentBotStatus> {
  return commands.startGithubAppManifestSetup(request);
}

export async function invokeCancelManifestSetup(): Promise<null> {
  return commands.cancelGithubAppManifestSetup();
}

export async function invokeRegisterManualApp(
  request: RegisterManualAppRequest,
): Promise<AgentBotStatus> {
  return commands.registerGithubAppManual(null, request);
}

export async function invokeDisconnectAgentBot(): Promise<AgentBotStatus> {
  return commands.disconnectAgentBot(null);
}

export async function invokeTestAgentBotToken(repoPath: string): Promise<TestAgentBotTokenResult> {
  return commands.testAgentBotToken({ repo_path: repoPath });
}

export async function invokeInstallAgentCliHooks(
  clients: AgentCliClient[],
  policy: HookExecutionPolicy,
): Promise<AgentBotStatus> {
  return commands.installAgentCliHooks({ clients, policy });
}

export async function invokeUninstallAgentCliHooks(
  clients: AgentCliClient[],
): Promise<AgentBotStatus> {
  return commands.uninstallAgentCliHooks({ clients });
}

export async function invokeSetAgentHookPolicy(
  policy: HookExecutionPolicy,
): Promise<AgentBotStatus> {
  return commands.setAgentHookPolicy({ policy });
}

export async function invokePushBranchAsBot(repoPath: string): Promise<GitSyncResult> {
  return commands.pushBranchAsBot(repoPath);
}

export async function invokeCreatePullRequestAsBot(
  request: CreateBotPullRequestRequest,
): Promise<CreateBotPullRequestResult> {
  return commands.createPullRequestAsBot(request);
}
