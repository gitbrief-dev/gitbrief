import { useEffect } from "react";
import { type AutoFetchResult, commands } from "../../generated/bindings";

const STORAGE_KEY = "gitbrief.autoFetchMinutes";
export const DEFAULT_AUTO_FETCH_MINUTES = 1;

export function parseFetchMinutes(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isInteger(n) && n <= 60 ? n : null;
}
export function loadFetchMinutes(): number {
  try {
    return (
      parseFetchMinutes(window.localStorage.getItem(STORAGE_KEY)) ?? DEFAULT_AUTO_FETCH_MINUTES
    );
  } catch {
    return DEFAULT_AUTO_FETCH_MINUTES;
  }
}
export function saveFetchMinutes(minutes: number) {
  if (parseFetchMinutes(String(minutes)) === null)
    throw new Error("0〜60の整数を入力してください。");
  window.localStorage.setItem(STORAGE_KEY, String(minutes));
}

// Cleanup invalidates results already in flight, including A → B → A repository switches.
export function scheduleAutoFetch(
  minutes: number,
  fetch: () => Promise<AutoFetchResult | null>,
  apply: (result: AutoFetchResult) => void,
) {
  if (!minutes) return () => {};
  let active = true,
    running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const result = await fetch();
      if (active && result) apply(result);
    } catch {
      /* Offline and authentication failures retry at the next tick. */
    } finally {
      running = false;
    }
  }, minutes * 60_000);
  return () => {
    active = false;
    clearInterval(timer);
  };
}

export function useAutoFetch(
  repoPath: string | null,
  minutes: number,
  onResult: (result: AutoFetchResult, repoPath: string) => void,
) {
  useEffect(() => {
    if (!repoPath) return;
    return scheduleAutoFetch(
      minutes,
      () => commands.autoFetchRepository(repoPath),
      (result) => onResult(result, repoPath),
    );
  }, [repoPath, minutes, onResult]);
}
