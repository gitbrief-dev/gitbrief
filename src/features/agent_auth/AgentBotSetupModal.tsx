import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Unlink,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentBotStatus,
  AgentCliClient,
  BotAccounts,
  HookExecutionPolicy,
  ManifestSetupReadyPayload,
  RegisterManualAppRequest,
  StartManifestSetupRequest,
  TestAgentBotTokenResult,
} from "../../generated/bindings";
import { commands } from "../../generated/bindings";
import { GeneralSettings } from "../settings/GeneralSettings";
import {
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
  invokeDisconnectAgentBot,
  invokeGetAgentBotStatus,
  invokeInstallAgentCliHooks,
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
  resolveAllRepositoriesInstallUrl,
  resolveBotActorLogin,
  resolvePrimaryInstallation,
  sortCliHooks,
  validateManualAppInput,
} from "./agentAuthModel";

import { BotAccountPicker } from "./BotAccountPicker";
import { SharedBotSettings } from "./SharedBotSettings";

export interface AgentBotSetupModalProps {
  initialSection?: "general" | "setup";
  fetchMinutes?: number;
  onFetchMinutesChange?: (minutes: number) => void;
  isOpen: boolean;
  onClose: () => void;
  repoPath?: string | null;
  status?: AgentBotStatus | null;
  onStatusChange?: (nextStatus: AgentBotStatus) => void | Promise<void>;
  initialManualFormOpen?: boolean;
  initialManifestWaiting?: boolean;
  initialManifestReady?: ManifestSetupReadyPayload | null;
  initialTokenTestResult?: TestAgentBotTokenResult | null;
  onLoadStatus?: () => Promise<AgentBotStatus>;
  onRefreshStatus?: () => Promise<AgentBotStatus>;
  onStartManifestSetup?: (request: StartManifestSetupRequest) => Promise<AgentBotStatus>;
  onCancelManifestSetup?: () => Promise<void>;
  onRegisterManualApp?: (request: RegisterManualAppRequest) => Promise<AgentBotStatus>;
  onDisconnectBot?: () => Promise<AgentBotStatus>;
  onTestBotToken?: (repoPath: string) => Promise<TestAgentBotTokenResult>;
  onInstallCliHooks?: (
    clients: AgentCliClient[],
    policy: HookExecutionPolicy,
  ) => Promise<AgentBotStatus>;
  onUninstallCliHooks?: (clients: AgentCliClient[]) => Promise<AgentBotStatus>;
  onSetHookPolicy?: (policy: HookExecutionPolicy) => Promise<AgentBotStatus>;
}

const POLICY_OPTIONS: readonly HookExecutionPolicy[] = ["auto_rewrite", "block_ai_push"];

/**
 * Desktop-first modal for setting up a personal GitHub App Agent Bot (Manifest 1-click or manual PEM),
 * integrating PreToolUse hooks across the 3 major AI CLIs (`agy`, `claude`, `codex`),
 * switching hook policy, and verifying short-lived token issuance without exposing raw secrets.
 */
export function AgentBotSetupModal({
  isOpen,
  onClose,
  repoPath = null,
  status: statusProp,
  onStatusChange,
  initialSection = "setup",
  fetchMinutes = 1,
  onFetchMinutesChange,
  initialManualFormOpen = false,
  initialManifestWaiting = false,
  initialManifestReady = null,
  initialTokenTestResult = null,
  onLoadStatus,
  onRefreshStatus,
  onStartManifestSetup,
  onCancelManifestSetup,
  onRegisterManualApp,
  onDisconnectBot,
  onTestBotToken,
  onInstallCliHooks,
  onUninstallCliHooks,
  onSetHookPolicy,
}: AgentBotSetupModalProps) {
  const [section, setSection] = useState<"general" | "setup" | "shared">(initialSection);
  useEffect(() => {
    if (!isOpen) setSection(initialSection);
  }, [isOpen, initialSection]);

  const botSettingsOpen = isOpen && section !== "general";
  const [internalStatus, setInternalStatus] = useState<AgentBotStatus>(
    statusProp ?? DEFAULT_AGENT_BOT_STATUS,
  );
  const [appName, setAppName] = useState("");
  const [organizationLogin, setOrganizationLogin] = useState("");
  const [accounts, setAccounts] = useState<BotAccounts | null>(null);
  const [accountError, setAccountError] = useState("");
  const [accountReload, setAccountReload] = useState(0);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState(false);
  const liveAccounts = isTauriRuntime() && !onLoadStatus;
  const [showAppName, setShowAppName] = useState(false);
  const [manualFormOpen, setManualFormOpen] = useState(initialManualFormOpen);
  const [manualAppId, setManualAppId] = useState("");
  const [manualAppSlug, setManualAppSlug] = useState("");
  const [manualPrivateKeyPem, setManualPrivateKeyPem] = useState("");

  const [manifestWaiting, setManifestWaiting] = useState(initialManifestWaiting);
  const [manifestReady, setManifestReady] = useState<ManifestSetupReadyPayload | null>(
    initialManifestReady,
  );
  const [tokenTestResult, setTokenTestResult] = useState<TestAgentBotTokenResult | null>(
    initialTokenTestResult,
  );

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const manifestCancelledRef = useRef(false);

  useEffect(() => {
    if (!liveAccounts && statusProp !== undefined && statusProp !== null) {
      setInternalStatus(statusProp);
    }
  }, [statusProp, liveAccounts]);

  useEffect(() => {
    setManifestWaiting(initialManifestWaiting);
  }, [initialManifestWaiting]);

  useEffect(() => {
    setManifestReady(initialManifestReady);
  }, [initialManifestReady]);

  useEffect(() => {
    setTokenTestResult(initialTokenTestResult);
  }, [initialTokenTestResult]);

  const applyNextStatus = useCallback(
    async (next: AgentBotStatus) => {
      setInternalStatus(next);
      await onStatusChange?.(next);
    },
    [onStatusChange],
  );

  // Load current bot & CLI hook status on open when running in Tauri or with a custom loader.
  useEffect(() => {
    if (!isOpen) return;
    const loader = onLoadStatus ?? (isTauriRuntime() ? invokeGetAgentBotStatus : null);
    if (!loader || statusProp !== undefined || liveAccounts) return;

    let cancelled = false;
    setBusyAction("load");
    loader()
      .then((loaded) => {
        if (!cancelled) {
          void applyNextStatus(loaded);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(formatAgentAuthError(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setBusyAction((prev) => (prev === "load" ? null : prev));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, statusProp, onLoadStatus, applyNextStatus, liveAccounts]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: accountReload retries the membership request.
  useEffect(() => {
    if (!liveAccounts || !botSettingsOpen) return;
    let cancelled = false;
    setAccounts(null);
    setAccountError("");
    setError(null);
    commands
      .listBotAccounts(repoPath ?? null)
      .then((next) => {
        if (cancelled) return;
        const org = next.organizations.find(
          (o) => o.login.toLowerCase() === next.repository_owner?.toLowerCase(),
        );
        setOrganizationLogin(org?.login ?? "");
        setAccounts(next);
        setAppName("");
        setShowAppName(false);
      })
      .catch((e) => {
        if (!cancelled) setAccountError(formatAgentAuthError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, botSettingsOpen, liveAccounts, accountReload]);

  useEffect(() => {
    if (!botSettingsOpen || !liveAccounts || !accounts) return;
    let cancelled = false;
    setProfileLoading(true);
    setProfileError(false);
    setError(null);
    setTokenTestResult(null);
    setNotice(null);
    setInternalStatus(DEFAULT_AGENT_BOT_STATUS);
    async function loadProfile() {
      const cached = await commands.getAccountBotStatus(organizationLogin || null, null, false);
      if (cancelled) return;
      setInternalStatus(cached);
      if (!cached.app_id) return;
      const remote = await commands.getAccountBotStatus(organizationLogin || null, null, true);
      if (!cancelled) setInternalStatus(remote);
    }
    loadProfile()
      .catch((e) => {
        if (!cancelled) {
          setProfileError(true);
          setError(formatAgentAuthError(e));
        }
      })
      .finally(() => {
        if (!cancelled) setProfileLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botSettingsOpen, liveAccounts, accounts, organizationLogin]);

  // Subscribe to `agent-auth://manifest-ready` event emitted by backend during Manifest flow.
  useEffect(() => {
    if (!isOpen || !isTauriRuntime()) return;

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    listen<ManifestSetupReadyPayload>(MANIFEST_READY_EVENT, (event) => {
      if (!cancelled) {
        setManifestReady(event.payload);
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Non-fatal outside full Tauri event runtime.
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isOpen]);

  // Close modal on Escape key.
  useEffect(() => {
    if (!isOpen || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isOverlayDismissKey(event.key)) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const effectiveStatus = liveAccounts ? internalStatus : (statusProp ?? internalStatus);
  const ownerLogin = organizationLogin || accounts?.personal_login;
  const repoMatches =
    !accounts || accounts.repository_owner?.toLowerCase() === ownerLogin?.toLowerCase();
  const botActorLogin = resolveBotActorLogin(effectiveStatus);
  const primaryInstallation = ownerLogin
    ? effectiveStatus.installations.find(
        (i) => i.account_login.toLowerCase() === ownerLogin.toLowerCase(),
      )
    : resolvePrimaryInstallation(effectiveStatus);
  const installAllUrl = resolveAllRepositoriesInstallUrl(effectiveStatus);
  const keyStorageLabel = formatKeyStorageLabel(effectiveStatus.key_storage);
  const cliHooks = sortCliHooks(effectiveStatus.cli_hooks);
  const isBusy = busyAction !== null || (liveAccounts && (!accounts || profileLoading));
  const tauriActive = isTauriRuntime();

  async function runStatusMutation(actionId: string, runner: () => Promise<AgentBotStatus>) {
    if (isBusy) return;
    setError(null);
    setNotice(null);
    setBusyAction(actionId);
    try {
      const next = await runner();
      if (actionId === "refresh") setProfileError(false);
      await applyNextStatus(
        liveAccounts && (actionId.startsWith("hook") || actionId === "policy")
          ? await commands.getAccountBotStatus(organizationLogin || null, null, false)
          : next,
      );
    } catch (err) {
      setError(formatAgentAuthError(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRefreshStatus() {
    if (liveAccounts && !accounts) {
      setAccountReload((n) => n + 1);
      return;
    }
    const runner =
      onRefreshStatus ??
      (liveAccounts
        ? () => commands.getAccountBotStatus(organizationLogin || null, null, true)
        : tauriActive
          ? invokeRefreshAgentBotStatus
          : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    await runStatusMutation("refresh", runner);
  }

  async function handleStartManifestSetup() {
    const runner = onStartManifestSetup ?? (tauriActive ? invokeStartManifestSetup : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    if (isBusy) return;
    manifestCancelledRef.current = false;
    setError(null);
    setNotice(null);
    setManifestReady(null);
    setManifestWaiting(true);
    setBusyAction("manifest");
    try {
      const request = buildStartManifestSetupRequest({
        appName:
          appName.trim() ||
          (organizationLogin ? `${organizationLogin.slice(0, 25)}-gitbrief` : "gitbrief-agent"),
        organizationLogin,
      });
      const next = await runner(request);
      if (manifestCancelledRef.current) return;
      await applyNextStatus(next);
      setNotice("App を登録しました。GitHub で対象リポジトリを選んでください。");
      if (next.install_app_url && tauriActive)
        await commands.openAgentInstallation(next.install_app_url);
    } catch (err) {
      if (!manifestCancelledRef.current) {
        setError(formatAgentAuthError(err));
      }
    } finally {
      setManifestWaiting(false);
      setBusyAction(null);
    }
  }

  async function handleCancelManifestSetup() {
    manifestCancelledRef.current = true;
    const runner =
      onCancelManifestSetup ??
      (tauriActive
        ? async () => {
            await invokeCancelManifestSetup();
          }
        : null);
    setManifestWaiting(false);
    setManifestReady(null);
    setBusyAction((prev) => (prev === "manifest" ? null : prev));
    if (!runner) return;
    try {
      await runner();
    } catch {
      // Cancellation should always dismiss waiting UI cleanly.
    }
  }

  function selectOrganization(login: string) {
    setOrganizationLogin(login);
    setAppName("");
    setShowAppName(false);
    setManualFormOpen(false);
    setManualPrivateKeyPem("");
    setTokenTestResult(null);
  }

  async function connectSharedBot(appId: string, appSlug: string, file: File) {
    if (!organizationLogin || !tauriActive) return;
    await runStatusMutation("connect-shared", async () => {
      if (file.size > 65536) throw new Error("64 KiB 以下の PEM ファイルを選択してください。");
      const input = { appId, appSlug, privateKeyPem: await file.text() };
      const invalid = validateManualAppInput(input);
      if (invalid) throw new Error(invalid);
      return commands.connectSharedBot(organizationLogin, buildRegisterManualAppRequest(input));
    });
  }

  async function handleManualSubmit(event: React.FormEvent) {
    event.preventDefault();
    const validationError = validateManualAppInput({
      appId: manualAppId,
      appSlug: manualAppSlug,
      privateKeyPem: manualPrivateKeyPem,
    });
    if (validationError) {
      setError(validationError);
      return;
    }
    const runner =
      onRegisterManualApp ??
      (liveAccounts
        ? (request: RegisterManualAppRequest) =>
            commands.registerGithubAppManual(organizationLogin || null, request)
        : tauriActive
          ? invokeRegisterManualApp
          : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    await runStatusMutation("manual", async () => {
      const next = await runner(
        buildRegisterManualAppRequest({
          appId: manualAppId,
          appSlug: manualAppSlug,
          privateKeyPem: manualPrivateKeyPem,
        }),
      );
      setManualPrivateKeyPem("");
      setManualFormOpen(false);
      setNotice("手動登録の GitHub App 情報を保存しました。");
      return next;
    });
  }

  async function handleDisconnect() {
    const runner =
      onDisconnectBot ??
      (liveAccounts
        ? () => commands.disconnectAgentBot(organizationLogin || null)
        : tauriActive
          ? invokeDisconnectAgentBot
          : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    setTokenTestResult(null);
    await runStatusMutation("disconnect", runner);
  }

  async function handleInstallHooks(clients: AgentCliClient[]) {
    const runner = onInstallCliHooks ?? (tauriActive ? invokeInstallAgentCliHooks : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    const actionId =
      clients.length === CLI_CLIENT_ORDER.length ? "hooks-all" : `hook-in-${clients[0]}`;
    await runStatusMutation(actionId, () => runner(clients, effectiveStatus.policy));
  }

  async function handleUninstallHook(client: AgentCliClient) {
    const runner = onUninstallCliHooks ?? (tauriActive ? invokeUninstallAgentCliHooks : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    await runStatusMutation(`hook-out-${client}`, () => runner([client]));
  }

  async function handlePolicyChange(policy: HookExecutionPolicy) {
    if (policy === effectiveStatus.policy) return;
    const runner = onSetHookPolicy ?? (tauriActive ? invokeSetAgentHookPolicy : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    await runStatusMutation(`policy-${policy}`, () => runner(policy));
  }

  async function handleTestToken() {
    if (!repoPath?.trim()) {
      setError("リポジトリを開いた状態でトークン発給テストを実行してください。");
      return;
    }
    const runner = onTestBotToken ?? (tauriActive ? invokeTestAgentBotToken : null);
    if (!runner) {
      setNotice(NON_TAURI_AGENT_AUTH_GUIDANCE);
      return;
    }
    if (isBusy) return;
    setError(null);
    setNotice(null);
    setBusyAction("test-token");
    try {
      const result = await runner(repoPath);
      setTokenTestResult(result);
    } catch (err) {
      setError(formatAgentAuthError(err));
    } finally {
      setBusyAction(null);
    }
  }

  const tokenSummary = tokenTestResult ? formatTokenTestSummary(tokenTestResult) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="GitBrief の設定"
      data-testid="agent-bot-setup-modal"
      className="fixed inset-0 z-50 flex items-stretch justify-center p-1.5 sm:px-4 sm:pt-8 sm:pb-6"
    >
      <button
        type="button"
        aria-label="背景をクリックして閉じる"
        tabIndex={-1}
        onClick={onClose}
        className="fixed inset-0 bg-black/70"
      />

      <div className="relative z-10 grid max-h-full w-full max-w-7xl grid-cols-[3rem_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] sm:grid-cols-[9rem_minmax(0,1fr)] overflow-hidden rounded-xl border border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs text-[var(--gb-fg)] shadow-2xl">
        {/* Header */}
        <div className="col-span-2 flex shrink-0 items-center justify-between gap-3 border-b border-[var(--gb-border)] bg-[var(--gb-elevated)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Settings className="h-5 w-5 shrink-0 text-[var(--gb-teal)]" />
            <h2 className="font-semibold text-sm">GitBrief — 設定</h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {section !== "general" && (
              <button
                type="button"
                onClick={() => void handleRefreshStatus()}
                disabled={isBusy}
                data-testid="agent-bot-refresh-btn"
                title="連携状態と GitHub インストール状態を再取得"
                className="inline-flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1 text-[11px] text-[var(--gb-muted)] transition-colors hover:text-[var(--gb-fg)] disabled:opacity-45"
              >
                <RefreshCw
                  className={`h-3 w-3 ${busyAction === "refresh" ? "animate-spin" : ""}`}
                />
                <span>状態更新</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              aria-label="設定を閉じる"
              data-testid="agent-bot-close-btn"
              className="flex items-center gap-1 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1 text-xs text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
            >
              <X className="h-3.5 w-3.5" />
              <span className="font-mono text-[10px]">Esc</span>
            </button>
          </div>
        </div>

        <nav
          aria-label="設定の項目"
          className="w-12 shrink-0 space-y-1 border-r border-[var(--gb-border)] bg-[var(--gb-bg)] p-1.5 sm:w-36 sm:p-2"
        >
          {(
            [
              { id: "general", label: "一般", icon: SlidersHorizontal },
              { id: "setup", label: "Bot の導入", icon: Bot },
              { id: "shared", label: "共通 Bot", icon: Users },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={section === item.id ? "page" : undefined}
              aria-label={item.label}
              disabled={busyAction !== null || manifestWaiting}
              title={item.label}
              onClick={() => {
                setSection(item.id);
                setManualPrivateKeyPem("");
                setError(null);
                setNotice(null);
              }}
              className={`flex w-full items-center justify-center gap-2 rounded px-2 py-2 font-medium sm:justify-start ${section === item.id ? "bg-[var(--gb-teal)]/15 text-[var(--gb-teal)]" : "text-[var(--gb-muted)] hover:bg-[var(--gb-elevated)]"}`}
            >
              <item.icon size={16} />
              <span className="hidden sm:inline">{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto p-3 sm:p-5">
          {!tauriActive && (
            <div
              data-testid="agent-bot-non-tauri-notice"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3.5 py-2 text-[11px] text-[var(--gb-muted)]"
            >
              <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
              <span>{NON_TAURI_AGENT_AUTH_GUIDANCE}</span>
            </div>
          )}

          {section !== "general" && error && (
            <div
              data-testid="agent-bot-error"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3.5 py-2 text-red-200"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--gb-error)]" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {section !== "general" && notice && (
            <div
              data-testid="agent-bot-notice"
              className="flex items-center gap-2 rounded-lg border border-[var(--gb-teal)]/45 bg-[var(--gb-teal)]/10 px-3.5 py-2 text-teal-200"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
              <span className="min-w-0 break-words">{notice}</span>
            </div>
          )}

          {section === "general" && (
            <GeneralSettings minutes={fetchMinutes} onChange={(n) => onFetchMinutesChange?.(n)} />
          )}
          {section === "shared" && (
            <SharedBotSettings
              accounts={accounts}
              accountError={accountError}
              organization={organizationLogin}
              status={effectiveStatus}
              busy={isBusy}
              profileLoading={profileLoading}
              canTest={Boolean(repoPath && repoMatches && !profileError)}
              tokenResult={tokenTestResult}
              onSelect={selectOrganization}
              onReloadAccounts={() => setAccountReload((n) => n + 1)}
              onConnect={connectSharedBot}
              onTest={handleTestToken}
            />
          )}
          <div className={section === "setup" ? "grid grid-cols-1 gap-4 xl:grid-cols-2" : "hidden"}>
            {/* Left Column: (1) Personal GitHub App Bot + (3) Token Test */}
            <div className="space-y-4">
              {/* Section 1: Personal GitHub App Bot */}
              <section
                data-testid="agent-bot-app-section"
                className="space-y-3.5 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
                    <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
                      1. GitHub App Bot の導入先
                    </h3>
                  </div>
                  <span
                    data-testid="agent-bot-connection-badge"
                    className={`shrink-0 rounded-full border px-2.5 py-0.5 font-medium text-[10px] ${
                      effectiveStatus.configured
                        ? "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 text-[var(--gb-teal)]"
                        : "border-[var(--gb-amber)]/45 bg-[var(--gb-amber)]/10 text-[var(--gb-amber)]"
                    }`}
                  >
                    {effectiveStatus.configured ? "連携済み" : "未設定"}
                  </span>
                </div>

                {accounts && (
                  <BotAccountPicker
                    accounts={accounts}
                    organization={organizationLogin}
                    disabled={busyAction !== null || manifestWaiting}
                    onSelect={selectOrganization}
                  />
                )}
                {liveAccounts && !accounts && (
                  <p className="text-xs text-[var(--gb-muted)]">
                    {accountError || "GitHub の所属組織を取得中…"}{" "}
                    {accountError && (
                      <button type="button" onClick={() => setAccountReload((n) => n + 1)}>
                        一覧を再取得
                      </button>
                    )}
                  </p>
                )}
                {organizationLogin &&
                  accounts?.organizations.find((o) => o.login === organizationLogin)?.role !==
                    "admin" && (
                    <p className="text-xs text-[var(--gb-muted)]">
                      組織の設定で承認が必要な場合は、オーナーまたは GitHub App
                      管理者に依頼してください。
                    </p>
                  )}
                {/* Summary grid */}
                <div className="grid grid-cols-1 gap-2.5 rounded-lg border border-[var(--gb-border)]/80 bg-[var(--gb-surface)]/80 p-3 sm:grid-cols-2">
                  <div className="min-w-0">
                    <div className="text-[10px] text-[var(--gb-muted)]">Bot アクター名</div>
                    <div
                      data-testid="agent-bot-actor-login"
                      className="truncate font-mono font-semibold text-xs text-[var(--gb-teal)]"
                    >
                      {botActorLogin ?? "未設定"}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-[var(--gb-muted)]">App ID / 秘密鍵管理</div>
                    <div
                      data-testid="agent-bot-key-storage"
                      className="truncate font-mono text-[11px] text-[var(--gb-fg)]"
                    >
                      {effectiveStatus.app_id ? `#${effectiveStatus.app_id}` : "未登録"} ·{" "}
                      {keyStorageLabel}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-[var(--gb-muted)]">
                      適用範囲（インストール）
                    </div>
                    <div
                      data-testid="agent-bot-install-scope"
                      className="truncate text-[11px] text-[var(--gb-fg)]"
                    >
                      {primaryInstallation
                        ? formatInstallationScopeLabel(primaryInstallation.scope)
                        : effectiveStatus.configured
                          ? "インストール未確認"
                          : "未導入"}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] text-[var(--gb-muted)]">
                      人間レビュアー (gh CLI)
                    </div>
                    <div
                      data-testid="agent-bot-viewer-login"
                      className="truncate font-mono text-[11px] text-[var(--gb-fg)]"
                    >
                      {effectiveStatus.viewer_login
                        ? `@${effectiveStatus.viewer_login} (Approve 可)`
                        : "未確認（gh auth login 待ち）"}
                    </div>
                  </div>
                </div>

                {!effectiveStatus.app_id && (
                  <>
                    <button
                      type="button"
                      disabled={isBusy || manifestWaiting || profileError}
                      onClick={() => void handleStartManifestSetup()}
                      data-testid="agent-manifest-start-btn"
                      className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--gb-primary)] px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
                    >
                      {manifestWaiting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ExternalLink className="h-4 w-4" />
                      )}
                      {organizationLogin ? "この組織に導入" : "個人アカウントに導入"}
                    </button>
                    <button
                      type="button"
                      className="text-[11px] text-[var(--gb-muted)]"
                      onClick={() => setShowAppName(!showAppName)}
                    >
                      App 名を指定
                    </button>
                    {showAppName && (
                      <input
                        aria-label="GitHub App 名"
                        value={appName}
                        onChange={(e) => setAppName(e.target.value)}
                        placeholder={
                          organizationLogin
                            ? `${organizationLogin.slice(0, 25)}-gitbrief`
                            : "gitbrief-agent"
                        }
                        className="block w-full rounded bg-[var(--gb-surface)] p-2 text-xs"
                      />
                    )}
                  </>
                )}

                {/* Manifest waiting UI + fallback link from agent-auth://manifest-ready + Cancel */}
                {manifestWaiting && (
                  <div
                    data-testid="agent-manifest-waiting"
                    className="space-y-2 rounded-lg border border-[var(--gb-primary)]/45 bg-[var(--gb-primary)]/10 p-3 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium text-[var(--gb-fg)]">
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--gb-primary)]" />
                        <span>
                          ブラウザで GitHub App 作成の承認を待機しています
                          {manifestReady?.account_target
                            ? `（対象: ${manifestReady.account_target}）`
                            : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleCancelManifestSetup()}
                        data-testid="agent-manifest-cancel-btn"
                        className="shrink-0 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2.5 py-1 text-[11px] text-[var(--gb-fg)] hover:border-[var(--gb-error)]"
                      >
                        キャンセル
                      </button>
                    </div>
                    {isSafeExternalUrl(manifestReady?.start_url) && (
                      <a
                        href={manifestReady.start_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="agent-manifest-fallback-link"
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-300 hover:underline"
                      >
                        <ExternalLink className="h-3 w-3 shrink-0" />
                        <span>ブラウザが開かない場合はこちらから開く</span>
                      </a>
                    )}
                  </div>
                )}

                {/* Secondary actions: All repositories install link, manual form toggle, disconnect */}
                <div className="flex flex-wrap items-center gap-2">
                  {installAllUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        void commands
                          .openAgentInstallation(
                            primaryInstallation
                              ? organizationLogin
                                ? `https://github.com/organizations/${organizationLogin}/settings/installations/${primaryInstallation.installation_id}`
                                : `https://github.com/settings/installations/${primaryInstallation.installation_id}`
                              : installAllUrl,
                          )
                          .catch((err) => setError(formatAgentAuthError(err)));
                      }}
                      data-testid="agent-install-all-repos-link"
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-3 py-1.5 font-medium text-[11px] text-[var(--gb-teal)] transition-colors hover:bg-[var(--gb-teal)]/25"
                    >
                      <ExternalLink className="h-3 w-3 shrink-0" />
                      <span>
                        {primaryInstallation ? "管理画面を開く" : "GitHub で導入を続ける"}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    aria-expanded={manualFormOpen}
                    onClick={() => setManualFormOpen((prev) => !prev)}
                    data-testid="agent-manual-toggle-btn"
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-3 py-1.5 font-medium text-[11px] text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)]"
                  >
                    <KeyRound className="h-3 w-3 shrink-0 text-[var(--gb-muted)]" />
                    <span>手動 App ID / PEM 登録</span>
                  </button>

                  {effectiveStatus.configured && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDisconnect()}
                      data-testid="agent-disconnect-btn"
                      className="ml-auto inline-flex items-center gap-1.5 rounded-md border border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 px-3 py-1.5 font-medium text-[11px] text-red-200 transition-colors hover:bg-[var(--gb-error)]/20 disabled:opacity-45"
                    >
                      <Unlink className="h-3 w-3 shrink-0" />
                      <span>連携解除</span>
                    </button>
                  )}
                </div>

                {/* Manual App ID / PEM Registration Form */}
                {manualFormOpen && (
                  <form
                    onSubmit={(e) => void handleManualSubmit(e)}
                    data-testid="agent-manual-form"
                    className="space-y-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-surface)] p-3"
                  >
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="block text-[10px] text-[var(--gb-muted)]">
                          App ID（必須）
                        </span>
                        <input
                          type="text"
                          value={manualAppId}
                          onChange={(e) => setManualAppId(e.target.value)}
                          placeholder="912480"
                          aria-label="GitHub App ID"
                          data-testid="agent-manual-app-id-input"
                          className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="block text-[10px] text-[var(--gb-muted)]">
                          App Slug（任意）
                        </span>
                        <input
                          type="text"
                          value={manualAppSlug}
                          onChange={(e) => setManualAppSlug(e.target.value)}
                          placeholder="gitbrief-agent"
                          aria-label="GitHub App Slug"
                          data-testid="agent-manual-app-slug-input"
                          className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
                        />
                      </label>
                    </div>

                    <label className="block space-y-1">
                      <span className="block text-[10px] text-[var(--gb-muted)]">
                        秘密鍵 PEM（OS キーチェーン / 保護領域へ格納し、画面や AI
                        へは再表示しません）
                      </span>
                      <textarea
                        rows={4}
                        value={manualPrivateKeyPem}
                        onChange={(e) => setManualPrivateKeyPem(e.target.value)}
                        placeholder="PEM 形式の秘密鍵（.pem）を貼り付け"
                        aria-label="GitHub App 秘密鍵 PEM"
                        data-testid="agent-manual-pem-input"
                        className="w-full rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)]"
                      />
                    </label>

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setManualFormOpen(false)}
                        className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 text-[11px] text-[var(--gb-muted)] hover:text-[var(--gb-fg)]"
                      >
                        閉じる
                      </button>
                      <button
                        type="submit"
                        disabled={isBusy}
                        data-testid="agent-manual-submit-btn"
                        className="inline-flex items-center gap-1.5 rounded bg-[var(--gb-primary)] px-3 py-1 font-medium text-[11px] text-white hover:opacity-90 disabled:opacity-45"
                      >
                        {busyAction === "manual" && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>手動登録を保存</span>
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {/* Section 3: Repository Connectivity & Token Test */}
              <section
                data-testid="agent-token-test-section"
                className="space-y-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
                      3. 疎通・権限テスト（秘密鍵非露出確認）
                    </h3>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-[var(--gb-muted)]">
                      <FolderGit2 className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        対象: {repoPath?.trim() || "リポジトリ未選択"}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={
                      isBusy || !repoMatches || !repoPath?.trim() || !effectiveStatus.configured
                    }
                    onClick={() => void handleTestToken()}
                    data-testid="agent-token-test-btn"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 px-3 py-1.5 font-medium text-[11px] text-[var(--gb-teal)] transition-colors hover:bg-[var(--gb-teal)]/25 disabled:opacity-45"
                  >
                    {busyAction === "test-token" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    )}
                    <span>Bot トークン発給テスト</span>
                  </button>
                </div>

                {tokenSummary ? (
                  <div
                    data-testid="agent-token-test-result"
                    className={`space-y-1.5 rounded-lg border p-3 text-[11px] ${
                      tokenSummary.ok
                        ? "border-[var(--gb-success)]/45 bg-[var(--gb-success)]/10 text-emerald-100"
                        : "border-[var(--gb-error)]/45 bg-[var(--gb-error)]/10 text-red-200"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-semibold">
                      {tokenSummary.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--gb-success)]" />
                      ) : (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--gb-error)]" />
                      )}
                      <span>
                        {tokenSummary.ok ? tokenSummary.durabilityNotice : "トークン発給テスト失敗"}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-1 font-mono text-[10px] opacity-90 sm:grid-cols-2">
                      <div>対象リポ: {tokenSummary.repoSlug}</div>
                      <div>Bot アクター: {tokenSummary.botActorLogin}</div>
                      <div>付与権限: {tokenSummary.permissionsLabel}</div>
                      <div>有効期限目安: {tokenSummary.expiresAtLabel}</div>
                    </div>
                    <div className="text-[10px] opacity-85">
                      生トークン・秘密鍵は画面やログへ一切表示されません（
                      {tokenSummary.safeMessage || "OS 保護領域から毎回短期発行"}）。
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-[var(--gb-border)] bg-[var(--gb-surface)]/50 px-3 py-2 text-[11px] text-[var(--gb-muted)]">
                    対象リポジトリでの Installation Token 発給可否と付与権限（contents:write /
                    pull_requests:write・付与済みの workflows:write 等）を確認します。
                  </div>
                )}
              </section>
            </div>

            {/* Right Column: (2) 3 AI CLI Integration Cards + Hook Execution Policy */}
            <section
              data-testid="agent-cli-hooks-section"
              className="flex flex-col justify-between space-y-3.5 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-bg)]/70 p-4"
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Terminal className="h-4 w-4 shrink-0 text-[var(--gb-teal)]" />
                    <h3 className="font-semibold text-xs text-[var(--gb-fg)]">
                      2. 3 大 AI CLI 連携（PreToolUse フック統合）
                    </h3>
                  </div>

                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleInstallHooks([...CLI_CLIENT_ORDER])}
                    data-testid="agent-install-all-hooks-btn"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--gb-primary)] px-3 py-1.5 font-semibold text-[11px] text-white transition-opacity hover:opacity-90 disabled:opacity-45"
                  >
                    {busyAction === "hooks-all" && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>3環境まとめて導入 / 更新</span>
                  </button>
                </div>

                <p className="text-[11px] leading-relaxed text-[var(--gb-muted)]">
                  会話プロンプトに頼らず各 CLI のフック境界で git push / gh pr create
                  を捕捉し、Swarm・Teamwork・Subagents を含めて Bot トークン注入を自動強制します。
                </p>

                <div className="space-y-2.5">
                  {cliHooks.map((hook) => {
                    const meta = getCliHookDisplayMeta(hook.client);
                    return (
                      <div
                        key={hook.client}
                        data-testid={`agent-cli-card-${hook.client}`}
                        className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[var(--gb-border)] bg-[var(--gb-surface)] p-3"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="font-semibold text-xs text-[var(--gb-fg)]">
                            {meta.title}
                          </div>
                          <div className="truncate font-mono text-[10px] text-[var(--gb-muted)]">
                            {hook.config_path} · {meta.hookMatcher}
                          </div>
                          <div className="text-[10px] text-[var(--gb-muted)]">{meta.subtitle}</div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            data-testid={`agent-cli-status-${hook.client}`}
                            className={`rounded-full border px-2 py-0.5 font-medium text-[10px] ${
                              hook.hook_installed
                                ? "border-[var(--gb-teal)]/50 bg-[var(--gb-teal)]/15 text-[var(--gb-teal)]"
                                : "border-[var(--gb-border)] bg-[var(--gb-elevated)] text-[var(--gb-muted)]"
                            }`}
                          >
                            {hook.hook_installed ? "導入済み" : "未導入"}
                          </span>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleInstallHooks([hook.client])}
                            data-testid={`agent-cli-install-${hook.client}`}
                            className="rounded border border-[var(--gb-border)] bg-[var(--gb-elevated)] px-2.5 py-1 font-medium text-[11px] text-[var(--gb-fg)] transition-colors hover:border-[var(--gb-primary)] disabled:opacity-45"
                          >
                            {hook.hook_installed ? "更新" : "導入"}
                          </button>

                          <button
                            type="button"
                            disabled={isBusy || !hook.hook_installed}
                            onClick={() => void handleUninstallHook(hook.client)}
                            data-testid={`agent-cli-uninstall-${hook.client}`}
                            className="rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-1 text-[11px] text-[var(--gb-muted)] transition-colors hover:border-[var(--gb-error)]/60 hover:text-red-200 disabled:opacity-40"
                          >
                            解除
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Hook Execution Policy Switcher */}
              <div className="space-y-2 border-t border-[var(--gb-border)]/70 pt-3">
                <div className="flex items-center gap-1.5 font-semibold text-[11px] text-[var(--gb-fg)]">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--gb-muted)]" />
                  <span>フック実行ポリシー（AI が Push / PR Open しようとした時の挙動）</span>
                </div>

                <fieldset aria-label="フック実行ポリシー" className="space-y-2 border-0 p-0">
                  {POLICY_OPTIONS.map((option) => {
                    const meta = getHookPolicyDisplayMeta(option);
                    const selected = effectiveStatus.policy === option;
                    return (
                      <label
                        key={option}
                        data-testid={`agent-policy-card-${option}`}
                        className={`flex w-full cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors ${
                          isBusy ? "opacity-60" : ""
                        } ${
                          selected
                            ? "border-[var(--gb-teal)]/60 bg-[var(--gb-teal)]/10"
                            : "border-[var(--gb-border)] bg-[var(--gb-surface)] hover:border-[var(--gb-primary)]/50"
                        }`}
                      >
                        <input
                          type="radio"
                          name="agent-hook-policy"
                          value={option}
                          checked={selected}
                          disabled={isBusy}
                          onChange={() => void handlePolicyChange(option)}
                          data-testid={`agent-policy-${option}`}
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--gb-primary)]"
                        />
                        <span className="min-w-0 space-y-0.5">
                          <span className="flex flex-wrap items-center gap-1.5 font-semibold text-[11px] text-[var(--gb-fg)]">
                            <span className="rounded border border-[var(--gb-teal)]/40 bg-[var(--gb-elevated)] px-1.5 py-0.2 text-[10px] text-[var(--gb-teal)]">
                              {meta.badge}
                            </span>
                            <span>{meta.title}</span>
                          </span>
                          <span className="block text-[10px] leading-snug text-[var(--gb-muted)]">
                            {meta.description}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </fieldset>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
