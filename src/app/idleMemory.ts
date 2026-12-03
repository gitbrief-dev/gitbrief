import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../features/graph/api";
import { commands } from "../generated/bindings";

type ReleaseIdleMemoryFn = (reason: string | null) => Promise<null>;

export const DEFAULT_IDLE_RELEASE_DEBOUNCE_MS = 500;

let pendingRaf: number | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingReason: string | null = null;

function resolveReleaseIdleMemoryInvoker(): ReleaseIdleMemoryFn {
  const generated = (commands as Partial<{ releaseIdleMemory: ReleaseIdleMemoryFn }>)
    .releaseIdleMemory;
  if (typeof generated === "function") {
    return generated;
  }
  return (reason: string | null) => invoke<null>("release_idle_memory", { reason });
}

/**
 * Triggers the backend idle-memory release command once.
 * Best-effort: silently no-ops outside Tauri and swallows IPC errors so memory
 * housekeeping never disrupts user flows.
 */
export async function triggerIdleMemoryReleaseNow(reason: string | null): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const release = resolveReleaseIdleMemoryInvoker();
    await release(reason);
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

  const canWaitForPaint =
    typeof requestAnimationFrame === "function" &&
    (typeof document === "undefined" || !document.hidden);
  if (canWaitForPaint) {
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
