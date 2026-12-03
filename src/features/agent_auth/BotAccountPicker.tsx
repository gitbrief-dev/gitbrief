import { Building2, Check, ChevronDown, User } from "lucide-react";
import { useRef, useState } from "react";
import type { BotAccounts } from "../../generated/bindings";

export function BotAccountPicker({
  accounts,
  organization,
  disabled,
  onSelect,
}: {
  accounts: BotAccounts;
  organization: string;
  disabled: boolean;
  onSelect: (login: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const query = filter.trim().toLowerCase();
  const matches = accounts.organizations.filter((org) => org.login.toLowerCase().includes(query));
  const personalVisible =
    accounts.personal_login.toLowerCase().includes(query) || "個人アカウント".includes(query);
  function choose(login: string) {
    onSelect(login);
    setFilter("");
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <div className="space-y-1.5">
      <span className="text-xs text-[var(--gb-muted)]">導入先</span>
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-md border border-[var(--gb-border)] bg-[var(--gb-surface)] p-2 text-left text-sm"
      >
        {organization ? <Building2 size={15} /> : <User size={15} />}
        <span className="flex-1">
          {organization || `個人アカウント（${accounts.personal_login}）`}
        </span>
        <ChevronDown size={14} />
      </button>
      {open && !disabled && (
        <div className="space-y-1 rounded-md border border-[var(--gb-border)] p-2">
          <input
            aria-label="導入先を検索"
            placeholder="アカウント名で検索"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="w-full rounded bg-[var(--gb-surface)] px-2 py-1 text-xs"
          />
          <div className="max-h-48 overflow-y-auto">
            {personalVisible && (
              <button
                type="button"
                className="flex w-full items-center gap-2 p-1.5 text-xs hover:bg-[var(--gb-elevated)]"
                onClick={() => choose("")}
              >
                <User size={14} />
                個人アカウント · {accounts.personal_login}
                {!organization && <Check size={13} />}
              </button>
            )}
            <p className="px-1.5 py-1 text-[10px] text-[var(--gb-muted)]">所属 Organization</p>
            {matches.map((org) => (
              <button
                type="button"
                key={org.login}
                onClick={() => choose(org.login)}
                className="flex w-full items-center gap-2 p-1.5 text-xs hover:bg-[var(--gb-elevated)]"
              >
                <Building2 size={14} />
                {org.login}
                {organization === org.login && <Check size={13} />}
              </button>
            ))}
            {!matches.length && (
              <p className="p-1.5 text-xs text-[var(--gb-muted)]">
                {query ? "一致する組織がありません" : "所属組織はありません"}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
