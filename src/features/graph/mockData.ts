import type {
  ChangedModuleSummary_Serialize,
  CommitDetail,
  CommitNode,
  CommitNode_Serialize,
  GraphSnapshot_Serialize,
  RangeDetail_Serialize,
  RefItem_Serialize,
  RepoSummary_Serialize,
} from "../../generated/bindings";
import type { PrIssueItem } from "./types";

const SAMPLE_REPO: RepoSummary_Serialize = {
  path: "/Users/m-horikawa/repos/kkm-horikawa/gitbrief",
  name: "gitbrief",
  head_branch: "feat/full-module-diff",
  is_dirty: true,
};

const REF_FEAT_DIFF: RefItem_Serialize = {
  name: "refs/heads/feat/full-module-diff",
  short_name: "feat/full-module-diff",
  kind: "local_branch",
  target_oid: "d4f8a12e8c1b9a34567890abcdef1234567890ab",
  is_head: true,
  lane_hint: 1,
  committed_at: "2026-12-02T14:48:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_MAIN: RefItem_Serialize = {
  name: "refs/heads/main",
  short_name: "main",
  kind: "local_branch",
  target_oid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
  is_head: false,
  lane_hint: 0,
  committed_at: "2026-12-01T12:15:00Z",
  is_default_branch: true,
  upstream_gone: false,
};

const REF_FEAT_HORIZ: RefItem_Serialize = {
  name: "refs/heads/feat/horizontal-graph",
  short_name: "feat/horizontal-graph",
  kind: "local_branch",
  target_oid: "89c34f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e",
  is_head: false,
  lane_hint: 2,
  committed_at: "2026-11-30T11:30:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_FIX_SCROLL: RefItem_Serialize = {
  name: "refs/heads/fix/scroll",
  short_name: "fix/scroll",
  kind: "local_branch",
  target_oid: "a3d45f1234567890abcdef1234567890abcdef12",
  is_head: false,
  lane_hint: 3,
  committed_at: "2026-11-27T17:40:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_ORIGIN_MAIN: RefItem_Serialize = {
  name: "refs/remotes/origin/main",
  short_name: "origin/main",
  kind: "remote_branch",
  target_oid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
  is_head: false,
  lane_hint: 0,
  committed_at: "2026-12-01T12:15:00Z",
  is_default_branch: true,
  upstream_gone: false,
};

const REF_ORIGIN_FEAT: RefItem_Serialize = {
  name: "refs/remotes/origin/feat/full-module-diff",
  short_name: "origin/feat/full-module-diff",
  kind: "remote_branch",
  target_oid: "d4f8a12e8c1b9a34567890abcdef1234567890ab",
  is_head: false,
  lane_hint: 1,
  committed_at: "2026-12-02T14:48:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_TAG_020: RefItem_Serialize = {
  name: "refs/tags/v0.2.0",
  short_name: "v0.2.0",
  kind: "tag",
  target_oid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
  is_head: false,
  lane_hint: 0,
  committed_at: "2026-12-01T12:15:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_TAG_010: RefItem_Serialize = {
  name: "refs/tags/v0.1.0",
  short_name: "v0.1.0",
  kind: "tag",
  target_oid: "f6b90d2345678901bcdef1234567890abcdef123",
  is_head: false,
  lane_hint: 0,
  committed_at: "2026-11-28T16:00:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_STASH_0: RefItem_Serialize = {
  name: "refs/stash@{0}",
  short_name: "stash@{0}: wip minimap hover",
  kind: "stash",
  target_oid: "e5c78a901234567890abcdef1234567890abcdef",
  is_head: false,
  lane_hint: 1,
  committed_at: "2026-11-28T09:15:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_WORKTREE_MAIN: RefItem_Serialize = {
  name: "worktree/main",
  short_name: "gitbrief (main)",
  kind: "worktree",
  target_oid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
  is_head: false,
  lane_hint: 0,
  committed_at: "2026-12-01T12:15:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const REF_WORKTREE_DIFF: RefItem_Serialize = {
  name: "worktree/swarm-diff",
  short_name: "swarm-diff-ui",
  kind: "worktree",
  target_oid: "78a12e34567890abcdef1234567890abcdef1234",
  is_head: false,
  lane_hint: 1,
  committed_at: "2026-11-29T18:20:00Z",
  is_default_branch: false,
  upstream_gone: false,
};

const SAMPLE_COMMITS: CommitNode_Serialize[] = [
  {
    oid: "d4f8a12e8c1b9a34567890abcdef1234567890ab",
    short_oid: "d4f8a12",
    message_subject: "feat(diff): full module stream & minimap",
    message_body:
      "Stream full-file AST chunks with synchronized scrollbar minimap index and zero hidden lines.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-12-02T14:48:00Z",
    parent_oids: ["78a12e34567890abcdef1234567890abcdef1234"],
    refs: [REF_FEAT_DIFF, REF_ORIGIN_FEAT],
    lane: 1,
    additions: 67,
    deletions: 21,
    changed_files_count: 4,
  },
  {
    oid: "9ab56c7d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
    short_oid: "9ab56c7",
    message_subject: "Merge pull request #41 from kkm-horikawa/core",
    message_body: "Integrate scroll sync fix and release v0.2.0 baseline.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-12-01T12:15:00Z",
    parent_oids: [
      "f6b90d2345678901bcdef1234567890abcdef123",
      "a3d45f1234567890abcdef1234567890abcdef12",
    ],
    refs: [REF_MAIN, REF_ORIGIN_MAIN, REF_TAG_020],
    lane: 0,
    additions: 142,
    deletions: 38,
    changed_files_count: 6,
  },
  {
    oid: "89c34f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e",
    short_oid: "89c34f5",
    message_subject: "feat(graph): horizontal & vertical layout toggle",
    message_body: "Add chronological lane layout for horizontal network view.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-30T11:30:00Z",
    parent_oids: ["b1e22c4567890abcdef1234567890abcdef12345"],
    refs: [REF_FEAT_HORIZ],
    lane: 2,
    additions: 33,
    deletions: 26,
    changed_files_count: 2,
  },
  {
    oid: "78a12e34567890abcdef1234567890abcdef1234",
    short_oid: "78a12e3",
    message_subject: "perf(diff): virtualized AST chunk streaming",
    message_body: "Keep virtual row alignment stable across large module streams.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-29T18:20:00Z",
    parent_oids: ["e5c78a901234567890abcdef1234567890abcdef"],
    refs: [],
    lane: 1,
    additions: 20,
    deletions: 38,
    changed_files_count: 3,
  },
  {
    oid: "f6b90d2345678901bcdef1234567890abcdef123",
    short_oid: "f6b90d2",
    message_subject: "chore(release): bump version to v0.1.0",
    message_body: "",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-28T16:00:00Z",
    parent_oids: ["c4d91a0123456789abcdef1234567890abcdef12"],
    refs: [REF_TAG_010],
    lane: 0,
    additions: 31,
    deletions: 6,
    changed_files_count: 2,
  },
  {
    oid: "e5c78a901234567890abcdef1234567890abcdef",
    short_oid: "e5c78a9",
    message_subject: "feat(ai): add Gemini Pro & High reasoning selector",
    message_body: "Wire agy / claude / codex selector pill in shared top bar.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-28T09:15:00Z",
    parent_oids: ["f6b90d2345678901bcdef1234567890abcdef123"],
    refs: [],
    lane: 1,
    additions: 45,
    deletions: 12,
    changed_files_count: 3,
  },
  {
    oid: "a3d45f1234567890abcdef1234567890abcdef12",
    short_oid: "a3d45f1",
    message_subject: "fix(graph): smooth Bezier lane merge curves",
    message_body: "Adjust control points so long-lived branch merges never clip.",
    author_name: "a-tanaka",
    author_email: "a-tanaka@example.com",
    committed_at: "2026-11-27T17:40:00Z",
    parent_oids: ["92e7b11234567890abcdef1234567890abcdef12"],
    refs: [REF_FIX_SCROLL],
    lane: 3,
    additions: 18,
    deletions: 9,
    changed_files_count: 2,
  },
  {
    oid: "b1e22c4567890abcdef1234567890abcdef12345",
    short_oid: "b1e22c4",
    message_subject: "refactor(sidebar): collapsible refs & worktrees",
    message_body: "",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-27T11:05:00Z",
    parent_oids: ["c4d91a0123456789abcdef1234567890abcdef12"],
    refs: [],
    lane: 2,
    additions: 24,
    deletions: 14,
    changed_files_count: 2,
  },
  {
    oid: "c4d91a0123456789abcdef1234567890abcdef12",
    short_oid: "c4d91a0",
    message_subject: "feat(diff): inline word-level highlight tokens",
    message_body: "",
    author_name: "a-tanaka",
    author_email: "a-tanaka@example.com",
    committed_at: "2026-11-26T16:10:00Z",
    parent_oids: ["92e7b11234567890abcdef1234567890abcdef12"],
    refs: [],
    lane: 0,
    additions: 52,
    deletions: 10,
    changed_files_count: 3,
  },
  {
    oid: "92e7b11234567890abcdef1234567890abcdef12",
    short_oid: "92e7b11",
    message_subject: "fix(scroll): sync scrollbar minimap viewport",
    message_body: "",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-26T10:30:00Z",
    parent_oids: ["71a04c890123456789abcdef1234567890abcdef"],
    refs: [],
    lane: 0,
    additions: 19,
    deletions: 6,
    changed_files_count: 1,
  },
  {
    oid: "71a04c890123456789abcdef1234567890abcdef",
    short_oid: "71a04c8",
    message_subject: "chore(tauri): configure IPC git2 repo bridge",
    message_body: "Establish tauri-specta contracts for repo_graph and diff_engine.",
    author_name: "m-horikawa",
    author_email: "m-horikawa@example.com",
    committed_at: "2026-11-25T15:00:00Z",
    parent_oids: [],
    refs: [],
    lane: 0,
    additions: 84,
    deletions: 11,
    changed_files_count: 4,
  },
];

export const PREVIEW_GRAPH_SNAPSHOT: GraphSnapshot_Serialize = {
  repo: SAMPLE_REPO,
  refs: [
    REF_FEAT_DIFF,
    REF_MAIN,
    REF_FEAT_HORIZ,
    REF_FIX_SCROLL,
    REF_ORIGIN_MAIN,
    REF_ORIGIN_FEAT,
    REF_TAG_020,
    REF_TAG_010,
    REF_STASH_0,
    REF_WORKTREE_MAIN,
    REF_WORKTREE_DIFF,
  ],
  commits: SAMPLE_COMMITS,
  has_more: false,
};

export const PREVIEW_PR_ISSUES: PrIssueItem[] = [
  { number: 42, title: "Full Module Diff", branch: "feat/full-module-diff" },
  { number: 18, title: "Graph Switch", branch: "feat/horizontal-graph" },
];

const HEAD_MODULES: ChangedModuleSummary_Serialize[] = [
  {
    module_path: "src/diff-engine/",
    additions: 55,
    deletions: 13,
    files: [
      {
        path: "src/diff-engine/fullFileRenderer.ts",
        old_path: null,
        file_name: "fullFileRenderer.ts",
        module_path: "src/diff-engine/",
        status: "modified",
        additions: 24,
        deletions: 6,
        is_binary: false,
      },
      {
        path: "src/diff-engine/minimapIndex.ts",
        old_path: null,
        file_name: "minimapIndex.ts",
        module_path: "src/diff-engine/",
        status: "added",
        additions: 20,
        deletions: 0,
        is_binary: false,
      },
      {
        path: "src/diff-engine/wordDiff.ts",
        old_path: null,
        file_name: "wordDiff.ts",
        module_path: "src/diff-engine/",
        status: "modified",
        additions: 11,
        deletions: 7,
        is_binary: false,
      },
    ],
  },
  {
    module_path: "src/graph/",
    additions: 12,
    deletions: 8,
    files: [
      {
        path: "src/graph/layoutSwitcher.ts",
        old_path: null,
        file_name: "layoutSwitcher.ts",
        module_path: "src/graph/",
        status: "modified",
        additions: 12,
        deletions: 8,
        is_binary: false,
      },
    ],
  },
];

export function buildPreviewCommitDetail(commit: CommitNode): CommitDetail {
  if (commit.oid === SAMPLE_COMMITS[0].oid) {
    return {
      commit,
      modules: HEAD_MODULES,
    };
  }
  return {
    commit,
    modules: [
      {
        module_path: "src/features/graph/",
        additions: commit.additions,
        deletions: commit.deletions,
        files: [
          {
            path: `src/features/graph/${commit.short_oid}.ts`,
            old_path: null,
            file_name: `${commit.short_oid}.ts`,
            module_path: "src/features/graph/",
            status: "modified",
            additions: commit.additions,
            deletions: commit.deletions,
            is_binary: false,
          },
        ],
      },
    ],
  };
}

export function buildPreviewRangeDetail(baseOid: string, headOid: string): RangeDetail_Serialize {
  return {
    base_oid: baseOid,
    head_oid: headOid,
    modules: [
      ...HEAD_MODULES,
      {
        module_path: "src/features/voice/",
        additions: 28,
        deletions: 4,
        files: [
          {
            path: "src/features/voice/VoiceDock.tsx",
            old_path: null,
            file_name: "VoiceDock.tsx",
            module_path: "src/features/voice/",
            status: "modified",
            additions: 28,
            deletions: 4,
            is_binary: false,
          },
        ],
      },
    ],
    additions: 95,
    deletions: 25,
    changed_files_count: 5,
  };
}
