import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { parseFetchMinutes } from "./autoFetch";

export function GeneralSettings({
  minutes,
  onChange,
}: {
  minutes: number;
  onChange: (n: number) => void;
}) {
  const [input, setInput] = useState(String(minutes));
  const [error, setError] = useState("");
  function apply(value: string) {
    setInput(value);
    const next = parseFetchMinutes(value);
    if (next === null) {
      setError("0〜60の整数を入力してください。");
      return;
    }
    try {
      onChange(next);
      setError("");
    } catch {
      setError("設定を保存できませんでした。");
    }
  }
  return (
    <section aria-label="一般設定" className="space-y-4 p-1">
      <h3 className="text-base font-semibold">一般</h3>
      <div className="space-y-3 rounded-xl border border-[var(--gb-border)] bg-[var(--gb-bg)] p-4">
        <h4 className="flex items-center gap-2 font-semibold">
          <RefreshCw size={15} aria-hidden="true" />
          自動Fetch
        </h4>
        <label className="flex items-center gap-2">
          取得間隔
          <input
            aria-label="自動Fetchの取得間隔"
            aria-describedby="auto-fetch-help"
            aria-invalid={Boolean(error)}
            type="number"
            min={0}
            max={60}
            step={1}
            value={input}
            onChange={(e) => apply(e.target.value)}
            onBlur={() => {
              if (parseFetchMinutes(input) === null) {
                setInput(String(minutes));
                setError("");
              }
            }}
            className="w-20 rounded border border-[var(--gb-border)] bg-[var(--gb-surface)] px-2 py-1"
          />
          分
        </label>
        <p id="auto-fetch-help" className="text-[var(--gb-muted)]">
          0分で無効。1〜60分で設定できます。開いているリポジトリのリモート履歴を取得します。作業中のファイルは変更しません。
        </p>
        {error && (
          <p role="alert" className="text-[var(--gb-error)]">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
