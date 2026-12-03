import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../features/graph/api";
import { commands } from "../generated/bindings";

type ReleaseIdleMemoryFn = (reason: string | null) => Promise<null>;

const DEFAULT_IDLE_RELEASE_DEBOUNCE_MS = 300;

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
 * Schedules a debounced backend idle-memory release, coalescing rapid screen/modal
 * transitions into a single IPC call.
 */
export function scheduleIdleMemoryRelease(
  reason: string,
  delayMs = DEFAULT_IDLE_RELEASE_DEBOUNCE_MS,
): void {
  if (!isTauriRuntime()) return;
  pendingReason = reason;
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
  }
  pendingTimer = setTimeout(
    () => {
      const targetReason = pendingReason;
      pendingTimer = null;
      pendingReason = null;
      void triggerIdleMemoryReleaseNow(targetReason);
    },
    Math.max(0, delayMs),
  );
}

/** Cancels any pending debounced idle-memory release timer. */
export function cancelPendingIdleMemoryRelease(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingReason = null;
}
