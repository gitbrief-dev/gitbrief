import { useCallback, useEffect, useRef, useState } from "react";
import { isTauriRuntime } from "../features/graph/api";
import { commands } from "../generated/bindings";

export const DEFAULT_IDLE_RELEASE_DEBOUNCE_MS = 500;
const HIDDEN_POST_PAINT_FALLBACK_MS = 16;

let pendingRaf: number | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReason: string | null = null;

function canUseAnimationFrame(): boolean {
  return (
    typeof requestAnimationFrame === "function" &&
    (typeof document === "undefined" || !document.hidden)
  );
}

/**
 * Runs `task` once after the next paint frame when visible, or after a short timer
 * fallback when the document is hidden (where browsers pause `requestAnimationFrame`).
 * Returns a cancellation function.
 */
export function schedulePostPaintTask(task: () => void): () => void {
  let active = true;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    rafId = null;
    timerId = null;
    if (!active) return;
    active = false;
    task();
  };

  if (canUseAnimationFrame()) {
    rafId = requestAnimationFrame(run);
  } else {
    timerId = setTimeout(run, HIDDEN_POST_PAINT_FALLBACK_MS);
  }

  return () => {
    active = false;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    timerId = null;
  };
}

/**
 * Schedules a single no-op re-render on the next frame after leaving a heavy view so
 * React's double-buffered `alternate` Fiber overwrites stale `memoizedState` / child
 * references immediately instead of retaining them until the next user interaction.
 */
export function useAlternateFiberFlush(): () => void {
  const [, setFlushNonce] = useState(0);
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cancelRef.current?.();
      cancelRef.current = null;
    };
  }, []);

  return useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = schedulePostPaintTask(() => {
      cancelRef.current = null;
      setFlushNonce((n) => (n + 1) & 0x7fffffff);
    });
  }, []);
}

/**
 * Triggers the backend idle-memory release command once.
 * Best-effort: silently no-ops outside Tauri and swallows IPC errors so memory
 * housekeeping never disrupts user flows.
 */
export async function triggerIdleMemoryReleaseNow(reason: string | null): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await commands.releaseIdleMemory(reason);
  } catch {
    // Best-effort memory reclamation; ignore transient IPC/shutdown failures.
  }
}

/**
 * Schedules a debounced backend idle-memory release after the next browser paint
 * (`requestAnimationFrame` + `delayMs`) so React unmounts and DOM detachment finish
 * before WebKit caches and allocator pages are trimmed.
 */
export function scheduleIdleMemoryRelease(
  reason: string,
  delayMs = DEFAULT_IDLE_RELEASE_DEBOUNCE_MS,
): void {
  if (!isTauriRuntime()) return;
  cancelPendingIdleMemoryRelease();
  pendingReason = reason;

  const armTimer = () => {
    pendingRaf = null;
    pendingTimer = setTimeout(
      () => {
        const targetReason = pendingReason;
        pendingTimer = null;
        pendingReason = null;
        void triggerIdleMemoryReleaseNow(targetReason);
      },
      Math.max(0, delayMs),
    );
  };

  if (canUseAnimationFrame()) {
    pendingRaf = requestAnimationFrame(armTimer);
  } else {
    armTimer();
  }
}

/** Cancels any pending paint-deferred or debounced idle-memory release. */
export function cancelPendingIdleMemoryRelease(): void {
  if (pendingRaf !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(pendingRaf);
  }
  pendingRaf = null;
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingReason = null;
}
