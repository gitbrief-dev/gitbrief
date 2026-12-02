import { describe, expect, it } from "vitest";
import { isTauriRuntime } from "./App";
import type { AiProviderKind, EffortLevel, ModuleDiffStream } from "./generated/bindings";

describe("GitBrief Phase 0 contracts & runtime checks", () => {
  it("detects non-Tauri test runtime safely", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("exposes generated IPC contract types cleanly", () => {
    const defaultProvider: AiProviderKind = "agy";
    const defaultEffort: EffortLevel = "high";
    const emptyStream: ModuleDiffStream = {
      target: { kind: "working_tree" },
      files: [],
      total_rows: 0,
      total_additions: 0,
      total_deletions: 0,
      minimap: [],
    };
    expect(defaultProvider).toBe("agy");
    expect(defaultEffort).toBe("high");
    expect(emptyStream.files).toHaveLength(0);
  });
});
