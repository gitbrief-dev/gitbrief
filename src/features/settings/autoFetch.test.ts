import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadFetchMinutes,
  parseFetchMinutes,
  saveFetchMinutes,
  scheduleAutoFetch,
} from "./autoFetch";

const data = { ahead: 0, behind: 1, refs_fingerprint: "abc" };
describe("auto-fetch", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("defaults to one minute and persists only integers in range", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => values.get(k) ?? null,
        setItem: (k: string, v: string) => values.set(k, v),
      },
    });
    expect(loadFetchMinutes()).toBe(1);
    for (const n of [0, 1, 5, 60]) {
      saveFetchMinutes(n);
      expect(loadFetchMinutes()).toBe(n);
    }
    for (const value of ["", "-1", "61", "0.5", "NaN", " "])
      expect(parseFetchMinutes(value)).toBeNull();
    expect(() => saveFetchMinutes(61)).toThrow();
    expect(loadFetchMinutes()).toBe(60);
  });
  it("fetches after one interval, retries failures and stops when disabled", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue(data);
    const apply = vi.fn();
    const stop = scheduleAutoFetch(1, fetch, apply);
    await vi.advanceTimersByTimeAsync(59999);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(apply).toHaveBeenCalledWith(data);
    stop();
    const disabled = scheduleAutoFetch(0, fetch, apply);
    await vi.advanceTimersByTimeAsync(120000);
    expect(fetch).toHaveBeenCalledTimes(2);
    disabled();
  });
  it("skips overlapping ticks and discards a previous repository's pending result", async () => {
    let resolve!: (v: typeof data) => void;
    const fetch = vi.fn(
      () =>
        new Promise<typeof data>((r) => {
          resolve = r;
        }),
    );
    const apply = vi.fn();
    const stop = scheduleAutoFetch(1, fetch, apply);
    await vi.advanceTimersByTimeAsync(180000);
    expect(fetch).toHaveBeenCalledTimes(1);
    stop();
    resolve(data);
    await Promise.resolve();
    expect(apply).not.toHaveBeenCalled();
    const second = vi.fn().mockResolvedValue(data);
    const stopNew = scheduleAutoFetch(5, second, apply);
    await vi.advanceTimersByTimeAsync(299999);
    expect(second).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(apply).toHaveBeenCalledTimes(1);
    stopNew();
  });
});
