import { Building2, ChevronDown, ExternalLink, FileKey2, ShieldCheck, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AgentBotStatus,
  type BotAccounts,
  commands,
  type InstalledBotCandidate,
  type TestAgentBotTokenResult,
} from "../../generated/bindings";
import {
  formatAgentAuthError,
  formatKeyStorageLabel,
  formatTokenTestSummary,
} from "./agentAuthModel";

const control =
  "rounded-md border border-[var(--gb-border)] bg-[var(--gb-bg)] px-2.5 py-2 text-xs text-[var(--gb-fg)] outline-none focus:border-[var(--gb-primary)] disabled:opacity-50";
const selectControl = `${control} w-full appearance-none pr-8 [color-scheme:dark]`;
const optionClass = "bg-[var(--gb-surface)] text-[var(--gb-fg)]";
const action =
  "inline-flex items-center justify-center gap-2 rounded-md border border-[var(--gb-border)] px-3 py-2 text-xs hover:bg-[var(--gb-elevated)] disabled:opacity-50";

interface Props {
  accounts: BotAccounts | null;
  accountError: string;
  organization: string;
  status: AgentBotStatus;
  busy: boolean;
  profileLoading: boolean;
  canTest: boolean;
  tokenResult: TestAgentBotTokenResult | null;
  onSelect: (organization: string) => void;
  onReloadAccounts: () => void;
  onConnect: (appId: string, slug: string, file: File) => Promise<void>;
  onTest: () => Promise<void>;
}

export function SharedBotSettings(props: Props) {
  return (
    <section
      aria-label="共通 Bot"
      className="space-y-5 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-bg)] p-4 sm:p-5"
    >
      <header className="space-y-1">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <Users size={18} className="text-[var(--gb-teal)]" />
          共通 Bot
        </h3>
        <p className="text-xs leading-relaxed text-[var(--gb-muted)]">
          Mac と Linux で同じ組織の Bot
          を使えます。組織の管理者がこの端末用に発行した秘密鍵を登録してください。
        </p>
      </header>
      <label className="grid gap-2 text-xs sm:grid-cols-[7rem_1fr] sm:items-center">
        <span className="inline-flex items-center gap-1.5">
          <Building2 size={14} />
          Organization
        </span>
        <div className="relative">
          <select
            aria-label="共通 Bot の Organization"
            className={selectControl}
            value={props.organization}
            disabled={props.busy || !props.accounts}
            onChange={(event) => props.onSelect(event.target.value)}
          >
            <option value="" className={optionClass}>
              所属組織を選択
            </option>
            {props.accounts?.organizations.map((org) => (
              <option key={org.login} value={org.login} className={optionClass}>
                {org.login}
              </option>
            ))}
          </select>
          <ChevronDown
            className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
            aria-hidden="true"
          />
        </div>
      </label>
      {!props.accounts && (
        <div className="text-xs text-[var(--gb-muted)]">
          {props.accountError || "所属組織を取得中…"}{" "}
          {props.accountError && (
            <button type="button" className={action} onClick={props.onReloadAccounts}>
              一覧を再取得
            </button>
          )}
        </div>
      )}
      {props.accounts?.organizations.length === 0 && (
        <p>所属組織がありません。GitHub CLI のログインアカウントを確認してください。</p>
      )}
      {props.organization &&
        props.accounts &&
        (props.profileLoading ? (
          <p role="status">この端末の登録を確認中…</p>
        ) : (
          <OrganizationConnection key={props.organization} {...props} />
        ))}
    </section>
  );
}

function OrganizationConnection({
  organization,
  status,
  busy,
  canTest,
  tokenResult,
  onConnect,
  onTest,
}: Props) {
  const [candidates, setCandidates] = useState<InstalledBotCandidate[]>([]);
  const [catalogError, setCatalogError] = useState("");
  const [loading, setLoading] = useState(true);
  const [manual, setManual] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [manualId, setManualId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const linked = Boolean(status.app_id && status.configured);
  useEffect(() => {
    if (linked) return;
    let active = true;
    commands
      .listOrganizationBotCandidates(organization)
      .then((items) => {
        if (!active) return;
        setCandidates(items);
        if (!items.length) setManual(true);
        if (items.length === 1) setSelectedId(items[0].app_id);
      })
      .catch((reason) => {
        if (active) {
          setCatalogError(formatAgentAuthError(reason));
          setManual(true);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [organization, linked]);
  const appId = manual ? manualId.trim() : selectedId;
  const candidate = manual ? undefined : candidates.find((item) => item.app_id === appId);
  const settingsPath = candidate
    ? `https://github.com/organizations/${encodeURIComponent(organization)}/settings/apps/${encodeURIComponent(candidate.app_slug)}`
    : `https://github.com/organizations/${encodeURIComponent(organization)}/settings/apps`;
  const summary = tokenResult && formatTokenTestSummary(tokenResult);
  function clearKey() {
    setFile(null);
    if (fileInput.current) fileInput.current.value = "";
    setError("");
  }
  async function connect() {
    if (!file || !appId || busy || reading) return;
    setReading(true);
    setError("");
    try {
      await onConnect(appId, candidate?.app_slug ?? "", file);
    } catch (reason) {
      setError(formatAgentAuthError(reason));
    } finally {
      setReading(false);
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
    }
  }
  if (linked)
    return (
      <div className="space-y-4">
        <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2.5 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] p-3">
          <dt className="text-[var(--gb-muted)]">組織の Bot</dt>
          <dd className="break-all font-mono text-[var(--gb-teal)]">
            {status.bot_actor_login ?? status.app_slug}
          </dd>
          <dt className="text-[var(--gb-muted)]">App ID</dt>
          <dd className="font-mono">{status.app_id}</dd>
          <dt className="text-[var(--gb-muted)]">この端末</dt>
          <dd>登録済み · {formatKeyStorageLabel(status.key_storage)}</dd>
        </dl>
        <button
          type="button"
          className={action}
          disabled={!canTest || busy}
          onClick={() => void onTest()}
        >
          <ShieldCheck size={15} />
          疎通を確認
        </button>
        {!canTest && (
          <p className="text-[var(--gb-muted)]">
            {organization} の対象リポジトリを開くと疎通を確認できます。
          </p>
        )}
        {summary && (
          <p role="status" className="text-[var(--gb-teal)]">
            {summary.repoSlug} · {summary.botActorLogin} · {summary.ok ? "疎通成功" : "疎通失敗"}
          </p>
        )}
      </div>
    );
  return (
    <div className="space-y-3">
      {loading && <p role="status">インストール済みの GitHub App を取得中…</p>}
      {catalogError && (
        <p role="alert" className="text-[var(--gb-amber)]">
          {catalogError}
        </p>
      )}
      {!catalogError && !loading && !candidates.length && (
        <p>この組織にインストール済みの App がありません。「Bot の導入」でセットアップできます。</p>
      )}
      {candidates.length > 0 && (
        <label className="grid gap-2 sm:grid-cols-[7rem_1fr] sm:items-center">
          <span>既存の Bot</span>
          <div className="relative">
            <select
              className={selectControl}
              disabled={busy || reading}
              aria-label="組織にインストール済みの GitHub App"
              value={manual ? "manual" : selectedId}
              onChange={(e) => {
                clearKey();
                setManual(e.target.value === "manual");
                setSelectedId(e.target.value);
              }}
            >
              <option value="" className={optionClass}>
                この組織が所有する App を選択
              </option>
              {candidates.map((item) => (
                <option value={item.app_id} key={item.app_id} className={optionClass}>
                  {item.app_slug}
                </option>
              ))}
              <option value="manual" className={optionClass}>
                App ID を指定…
              </option>
            </select>
            <ChevronDown
              className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
              aria-hidden="true"
            />
          </div>
        </label>
      )}
      {manual && (
        <label className="grid gap-2 sm:grid-cols-[7rem_1fr] sm:items-center">
          <span>App ID</span>
          <input
            aria-label="共通 Bot の App ID"
            value={manualId}
            inputMode="numeric"
            className={control}
            disabled={busy || reading}
            onChange={(e) => {
              clearKey();
              setManualId(e.target.value);
            }}
            placeholder="GitHub App の数値 ID"
          />
        </label>
      )}
      {candidate && (
        <p className="text-[var(--gb-muted)]">
          App ID <span className="font-mono">{candidate.app_id}</span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--gb-border)] pt-4">
        <button
          type="button"
          className={action}
          onClick={() =>
            void commands
              .openAgentInstallation(settingsPath)
              .catch((e) => setError(formatAgentAuthError(e)))
          }
        >
          <ExternalLink size={14} />
          GitHub で鍵を管理
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".pem"
          hidden
          aria-label="この端末用の PEM ファイル"
          onChange={(e) => {
            setError("");
            setFile(e.target.files?.[0] ?? null);
          }}
        />
        <button
          type="button"
          className={action}
          disabled={busy || reading || !appId}
          onClick={() => fileInput.current?.click()}
        >
          <FileKey2 size={14} />
          本端末用の PEM ファイルを選択
        </button>
        <button
          type="button"
          className="rounded-md bg-[var(--gb-primary)] px-3 py-2 font-medium text-white disabled:opacity-50"
          disabled={busy || reading || !file || !/^\d+$/.test(appId)}
          onClick={() => void connect()}
        >
          {reading || busy ? "確認中…" : "この端末で使う"}
        </button>
      </div>
      {file && <p>選択中のファイル: {file.name}</p>}
      {error && (
        <p role="alert" className="text-[var(--gb-error)]">
          {error}
        </p>
      )}
    </div>
  );
}
