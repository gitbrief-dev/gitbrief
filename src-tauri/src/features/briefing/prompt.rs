use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use serde::Deserialize;

use crate::contracts::{
    AppError, BriefingGenerationMode, BriefingGranularity, BriefingHighlight, BriefingRequest,
    BriefingScenario, CallPathStep, CodeAnchor, CommitWalkthroughBriefing,
    CommitWalkthroughRequest, DiffRowKind, DiffTarget, FileChangeStatus, FileStepPriority,
    FileWalkthroughBriefing, FileWalkthroughRequest, FullFileDiff, GhItemKind,
    HunkWalkthroughGuide, ModuleDiffStream, OverviewChangeCategory, OverviewHighlightItem,
    PrOverviewBriefing, PrOverviewRequest, RecommendedCommitStep, RecommendedFileStep,
    RefineVoiceDraftRequest, ReviewBriefing, SendFixRequest, SendFixResult, SplitDiffRow,
    VoiceDraftKind, VoiceReviewReply, VoiceReviewRequest,
};
use crate::features::briefing::gh::GhItemDetail;

const BRIEFING_DIFF_CHAR_BUDGET: usize = 24_000;
const REVIEW_DIFF_CHAR_BUDGET: usize = 16_000;
const WALKTHROUGH_DIFF_CHAR_BUDGET: usize = 20_000;
const MAX_WALKTHROUGH_HUNKS: usize = 12;
const HUNK_CONTEXT_RADIUS: usize = 3;
const ANCHOR_CONTEXT_LINES: u32 = 20;
const MAX_COMMENT_CHARS: usize = 800;
const MAX_GH_BODY_CHARS: usize = 4_000;

#[derive(Debug, Deserialize)]
struct RawBriefingOutput {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    source_label: Option<String>,
    #[serde(default)]
    goal: Option<String>,
    #[serde(default)]
    key_changes: Vec<RawBriefingHighlight>,
    #[serde(default)]
    what_to_verify: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct RawBriefingHighlight {
    summary: String,
    #[serde(default)]
    anchor: Option<CodeAnchor>,
}

#[derive(Debug, Deserialize)]
struct RawVoiceReviewOutput {
    #[serde(default)]
    answer: Option<String>,
    #[serde(default)]
    suggested_fix_summary: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawVoiceDraftRefinementOutput {
    #[serde(default)]
    refined_text: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawPrOverviewOutput {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    source_label: Option<String>,
    #[serde(default)]
    scope_badge: Option<String>,
    #[serde(default)]
    who_and_problem: Option<String>,
    #[serde(default)]
    overall_approach: Option<String>,
    #[serde(default)]
    highlights: Vec<RawOverviewHighlightItem>,
    #[serde(default)]
    file_order: Vec<RawRecommendedFileStep>,
    #[serde(default)]
    commit_order: Vec<RawRecommendedCommitStep>,
}

#[derive(Debug, Deserialize)]
struct RawOverviewHighlightItem {
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    related_ref: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawRecommendedFileStep {
    #[serde(default)]
    file_path: String,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    default_skip: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct RawRecommendedCommitStep {
    #[serde(default, alias = "commit_oid")]
    oid: String,
    #[serde(default)]
    short_oid: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    default_skip: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct RawCommitWalkthroughOutput {
    #[serde(default)]
    why_this_commit: Option<String>,
    #[serde(default)]
    what_changed: Option<String>,
    #[serde(default)]
    file_order: Vec<RawRecommendedFileStep>,
    #[serde(default)]
    context_takeaway: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct TargetCommitInfo {
    pub oid: String,
    pub short_oid: String,
    pub message_subject: String,
    pub message_body: String,
    pub changed_files_count: u32,
    pub additions: u32,
    pub deletions: u32,
    pub changed_paths: Vec<String>,
    pub all_files_boilerplate: bool,
    pub pr_number: Option<u32>,
    pub unit_target: Option<DiffTarget>,
}

#[derive(Debug, Deserialize)]
struct RawFileWalkthroughOutput {
    #[serde(default)]
    file_role: Option<String>,
    #[serde(default)]
    call_path: Vec<RawCallPathStep>,
    #[serde(default)]
    hunks: Vec<RawHunkWalkthroughGuide>,
    #[serde(default)]
    context_takeaway: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawCallPathStep {
    #[serde(default)]
    label: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    is_current: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct RawHunkAnchor {
    #[serde(default)]
    start_line: Option<u32>,
    #[serde(default)]
    end_line: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct RawHunkWalkthroughGuide {
    #[serde(default)]
    index: Option<u32>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    anchor: Option<RawHunkAnchor>,
    #[serde(default)]
    start_line: Option<u32>,
    #[serde(default)]
    end_line: Option<u32>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    before_behavior: Option<String>,
    #[serde(default)]
    business_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExtractedHunk {
    pub index: u32,
    pub start_line: u32,
    pub end_line: u32,
    pub excerpt: String,
}

pub(crate) fn default_source_label(
    target: &DiffTarget,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
) -> String {
    if let Some(pr) = pr_detail {
        return format!("PR #{}", pr.number);
    }
    if let Some(issue) = issue_detail {
        return format!("Issue #{}", issue.number);
    }
    match target {
        DiffTarget::Commit { oid } => {
            let short = oid.chars().take(7).collect::<String>();
            format!("Commit {short}")
        }
        DiffTarget::Range { base_oid, head_oid } => {
            let base_short = base_oid.chars().take(7).collect::<String>();
            let head_short = head_oid.chars().take(7).collect::<String>();
            format!("Range {base_short}..{head_short}")
        }
        DiffTarget::WorkingTree => "Working Tree".to_string(),
    }
}

pub(crate) fn briefing_json_schema() -> String {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "source_label", "goal", "key_changes", "what_to_verify"],
        "properties": {
            "title": { "type": "string" },
            "source_label": { "type": "string" },
            "goal": { "type": "string" },
            "key_changes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["summary", "anchor"],
                    "properties": {
                        "summary": { "type": "string" },
                        "anchor": {
                            "type": ["object", "null"],
                            "additionalProperties": false,
                            "required": ["file_path", "start_line", "end_line"],
                            "properties": {
                                "file_path": { "type": "string" },
                                "start_line": { "type": "integer", "minimum": 1 },
                                "end_line": { "type": "integer", "minimum": 1 }
                            }
                        }
                    }
                }
            },
            "what_to_verify": {
                "type": "array",
                "items": { "type": "string" }
            }
        }
    })
    .to_string()
}

pub(crate) fn voice_review_json_schema() -> String {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["answer", "suggested_fix_summary"],
        "properties": {
            "answer": { "type": "string" },
            "suggested_fix_summary": { "type": ["string", "null"] }
        }
    })
    .to_string()
}

pub(crate) fn voice_draft_refinement_json_schema() -> String {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["refined_text"],
        "properties": {
            "refined_text": { "type": "string" }
        }
    })
    .to_string()
}

fn order_step_array_schema(key_field: &str) -> serde_json::Value {
    serde_json::json!({
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": [key_field, "priority", "reason", "default_skip"],
            "properties": {
                key_field: { "type": "string" },
                "priority": {
                    "type": "string",
                    "enum": ["must_review", "related", "skip_recommended"]
                },
                "reason": { "type": "string" },
                "default_skip": { "type": "boolean" }
            }
        }
    })
}

#[cfg(test)]
pub(crate) fn pr_overview_json_schema() -> String {
    pr_overview_json_schema_for(BriefingGranularity::ByFile, BriefingScenario::PrReview)
}

#[cfg(test)]
pub(crate) fn pr_overview_json_schema_for_granularity(granularity: BriefingGranularity) -> String {
    pr_overview_json_schema_for(granularity, BriefingScenario::PrReview)
}

fn highlights_array_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["category", "title", "detail", "related_ref"],
            "properties": {
                "category": {
                    "type": "string",
                    "enum": ["new_feature", "bug_fix", "improvement", "breaking_or_note"]
                },
                "title": { "type": "string" },
                "detail": { "type": "string" },
                "related_ref": { "type": ["string", "null"] }
            }
        }
    })
}

pub(crate) fn pr_overview_json_schema_for(
    granularity: BriefingGranularity,
    scenario: BriefingScenario,
) -> String {
    let (order_field, order_key) = match granularity {
        BriefingGranularity::ByFile => ("file_order", "file_path"),
        BriefingGranularity::ByCommit | BriefingGranularity::ByPullRequest => {
            ("commit_order", "oid")
        }
    };

    let mut required = vec![
        "title",
        "source_label",
        "scope_badge",
        "who_and_problem",
        "overall_approach",
    ];
    let mut properties = serde_json::Map::new();
    properties.insert("title".into(), serde_json::json!({ "type": "string" }));
    properties.insert(
        "source_label".into(),
        serde_json::json!({ "type": "string" }),
    );
    properties.insert(
        "scope_badge".into(),
        serde_json::json!({ "type": "string" }),
    );
    properties.insert(
        "who_and_problem".into(),
        serde_json::json!({ "type": "string" }),
    );
    properties.insert(
        "overall_approach".into(),
        serde_json::json!({ "type": "string" }),
    );

    if matches!(
        scenario,
        BriefingScenario::CatchUpRange | BriefingScenario::ReleaseNotes
    ) {
        required.push("highlights");
        properties.insert("highlights".into(), highlights_array_schema());
    }

    required.push(order_field);
    properties.insert(order_field.into(), order_step_array_schema(order_key));

    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties
    })
    .to_string()
}

pub(crate) fn commit_walkthrough_json_schema() -> String {
    serde_json::json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["why_this_commit", "what_changed", "file_order", "context_takeaway"],
        "properties": {
            "why_this_commit": { "type": "string" },
            "what_changed": { "type": "string" },
            "file_order": order_step_array_schema("file_path"),
            "context_takeaway": { "type": "string" }
        }
    })
    .to_string()
}

pub(crate) fn file_walkthrough_json_schema(include_hunks: bool) -> String {
    let call_path_schema = serde_json::json!({
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["label", "kind", "is_current"],
            "properties": {
                "label": { "type": "string" },
                "kind": { "type": "string" },
                "is_current": { "type": "boolean" }
            }
        }
    });

    if include_hunks {
        serde_json::json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["file_role", "call_path", "hunks", "context_takeaway"],
            "properties": {
                "file_role": { "type": "string" },
                "call_path": call_path_schema,
                "hunks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": [
                            "index",
                            "title",
                            "anchor",
                            "role",
                            "before_behavior",
                            "business_reason"
                        ],
                        "properties": {
                            "index": { "type": "integer", "minimum": 1 },
                            "title": { "type": "string" },
                            "anchor": {
                                "type": "object",
                                "additionalProperties": false,
                                "required": ["file_path", "start_line", "end_line"],
                                "properties": {
                                    "file_path": { "type": "string" },
                                    "start_line": { "type": "integer", "minimum": 1 },
                                    "end_line": { "type": "integer", "minimum": 1 }
                                }
                            },
                            "role": { "type": "string" },
                            "before_behavior": { "type": "string" },
                            "business_reason": { "type": "string" }
                        }
                    }
                },
                "context_takeaway": { "type": "string" }
            }
        })
        .to_string()
    } else {
        serde_json::json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["file_role", "call_path", "context_takeaway"],
            "properties": {
                "file_role": { "type": "string" },
                "call_path": call_path_schema,
                "context_takeaway": { "type": "string" }
            }
        })
        .to_string()
    }
}

pub(crate) fn is_boilerplate_skip_file(path: &str) -> bool {
    let normalized = path
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }

    let file_name = normalized.rsplit('/').next().unwrap_or(&normalized);
    if matches!(
        file_name,
        "cargo.lock"
            | "pnpm-lock.yaml"
            | "package-lock.json"
            | "yarn.lock"
            | "bun.lockb"
            | "bun.lock"
            | "poetry.lock"
            | "uv.lock"
            | "gemfile.lock"
            | "composer.lock"
            | "go.sum"
            | "flake.lock"
    ) || file_name.ends_with(".lock")
    {
        return true;
    }

    if normalized == "src/generated/bindings.ts"
        || normalized.ends_with("/generated/bindings.ts")
        || file_name.ends_with(".snap")
        || file_name.ends_with(".snap.new")
        || file_name.ends_with(".generated.ts")
        || file_name.ends_with(".generated.tsx")
        || file_name.ends_with(".generated.js")
        || file_name.ends_with(".generated.rs")
        || file_name.ends_with(".pb.go")
        || file_name.ends_with(".g.dart")
        || file_name.ends_with(".min.js")
        || file_name.ends_with(".min.css")
        || file_name.ends_with(".map")
        || file_name.contains(".snap.")
        || file_name.contains(".fixture.")
        || file_name.contains("_fixture.")
    {
        return true;
    }

    normalized.split('/').any(|seg| {
        matches!(
            seg,
            "__snapshots__" | "snapshots" | "fixtures" | "test_fixtures" | "testdata"
        )
    })
}

#[cfg(test)]
pub(crate) fn build_pr_overview_prompts(
    request: &PrOverviewRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    source_label: &str,
) -> (String, String) {
    build_pr_overview_prompts_for_commits(
        request,
        pr_detail,
        issue_detail,
        diff_stream,
        &[],
        request.granularity,
        source_label,
    )
}

#[tracing::instrument(
    skip_all,
    fields(
        diff_files = diff_stream.files.len(),
        commits_count = commits.len(),
        granularity = ?effective_granularity,
        scenario = ?request.scenario,
        has_pr_detail = pr_detail.is_some(),
        has_issue_detail = issue_detail.is_some(),
        mode = ?request.mode,
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_pr_overview_prompts_for_commits(
    request: &PrOverviewRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    commits: &[TargetCommitInfo],
    effective_granularity: BriefingGranularity,
    source_label: &str,
) -> (String, String) {
    let order_guidance = match effective_granularity {
        BriefingGranularity::ByFile => {
            "- `file_order`: レビュアーが追うべきファイル順序の配列。`file_path` は提示された正確なファイルパスをそのまま使い、\
`priority` は `must_review`（必読）/ `related`（関連）/ `skip_recommended`（定型・スキップ推奨）から選んでください。\
ロックファイル（`Cargo.lock`, `pnpm-lock.yaml` 等）、自動生成ファイル、テスト用スナップショット／フィクスチャは \
`skip_recommended` かつ `default_skip: true` に設定し、中核の変更ファイルを先に並べてください。"
        }
        BriefingGranularity::ByCommit => {
            "- `commit_order`: レビュアーが追うべきコミット順序の配列。`oid` には提示されたコミットの OID をそのまま使い、\
`priority` は `must_review`（必読）/ `related`（関連）/ `skip_recommended`（定型・スキップ推奨）から選んでください。\
土台となる設計変更や中核機能のコミットを先に並べ、定型フォーマット修正・依存ロック更新・自動生成物のみのコミットは \
`skip_recommended` かつ `default_skip: true` に設定してください。`file_order` は出力しないでください。"
        }
        BriefingGranularity::ByPullRequest => {
            "- `commit_order`: 追うべき PR または変更単位の順序の配列。`oid` には提示された代表 OID（または `PR #<番号>`）をそのまま使い、\
`priority` は `must_review`（必読）/ `related`（関連）/ `skip_recommended`（定型・スキップ推奨）から選んでください。\
全体構造の土台や体験の中核を変える PR を先に並べ、依存更新・定型整形のみの単位は \
`skip_recommended` かつ `default_skip: true` に設定してください。`file_order` は出力しないでください。"
        }
    };

    let scenario_guidance = match request.scenario {
        BriefingScenario::PrReview => "\
最終責任者であるレビュアー本人がコードを読む前に、変更全体の意味・背景・確認すべき順序を数分で把握できるよう、\
**業務・利用者の言葉**だけで案内を作成してください。\n\
必須規約:\n\
- スレッド名・非同期ランタイム名・通信境界・ライブラリ名・音声認識エンジン名などの内部実装用語を羅列しないでください。\n\
- 「誰が」「どんな場面で何に困っていて」「この変更によって体験や業務がどう変わるか」を日常的な日本語で説明してください。\n\
- `who_and_problem`: 誰のどんな困りごとを解決するか（2〜3文）。\n\
- `scope_badge`: 担当スコープを表す短い業務ラベル（例: 「画面操作・レビュー案内」「音声認識・変更一覧表示」）。\n\
- `overall_approach`: 全体としてどういうアプローチで解決するか（2〜4文）。"
            .to_string(),
        BriefingScenario::CatchUpRange => "\
数日ぶりに変更履歴を追う利用者が「この間に何がどれだけ進み、どの新機能・不具合修正・注意点が入ったか」を短時間で把握できるよう、\
**業務・利用者の言葉**だけでキャッチアップ要約を作成してください。\n\
必須規約:\n\
- スレッド名・非同期ランタイム名・通信境界・ライブラリ名・音声認識エンジン名などの内部実装用語を羅列しないでください。\n\
- `who_and_problem`: この期間で誰のどんな課題に対して何がどれだけ進んだか（2〜3文）。\n\
- `scope_badge`: 変更範囲を表す短い業務ラベル（例: 「レビュー体験改善・記録整備」）。\n\
- `overall_approach`: 期間全体の変化の傾向と、追う際に押さえるべきポイント（2〜4文）。\n\
- `highlights`: 新機能 (`new_feature`)・不具合修正 (`bug_fix`)・改善 (`improvement`)・注意点や互換性への影響 (`breaking_or_note`) を分類した要点配列。\
各項目には短い見出し `title`、利用者の言葉での説明 `detail`、関連する PR 番号（例 `PR #42`）や短縮識別子 `related_ref` を添えてください。"
            .to_string(),
        BriefingScenario::ReleaseNotes => "\
前回リリースからの変更点サマリーとして、新機能・改善・不具合修正・注意点や互換性への影響を、\
**業務・利用者の言葉**だけで分かりやすく整理してください。\n\
必須規約:\n\
- スレッド名・非同期ランタイム名・通信境界・ライブラリ名・音声認識エンジン名などの内部実装用語を羅列しないでください。\n\
- `who_and_problem`: 前回リリース以降に解決した利用者の課題と主な進展（2〜3文）。\n\
- `scope_badge`: リリース範囲を表す短い業務ラベル（例: 「リリース変更点・運用影響」）。\n\
- `overall_approach`: リリース全体の方針と、利用・移行時の注意点や互換性への影響（2〜4文）。\n\
- `highlights`: 新機能 (`new_feature`)・改善 (`improvement`)・不具合修正 (`bug_fix`)・注意点や破壊的変更 (`breaking_or_note`) を分類したリリース要点配列。\
各項目には `title`、`detail`、関連する PR 番号や識別子 `related_ref` を添えてください。"
            .to_string(),
    };

    let system_prompt = format!(
        "\
あなたは変更を担当した AI エンジニアです。\n\
{scenario_guidance}\n\
{order_guidance}\n\
出力は指定された JSON スキーマに厳密に従ってください。"
    );

    let mode_label = match request.mode {
        BriefingGenerationMode::OnDemand => "都度生成（まず全体と順序のみ生成）",
        BriefingGenerationMode::EagerAll => "一括生成（対象範囲を順次生成）",
    };
    let scenario_title = match request.scenario {
        BriefingScenario::PrReview => "# PR全体概要と確認順序の作成依頼",
        BriefingScenario::CatchUpRange => "# 期間キャッチアップ要約と確認順序の作成依頼",
        BriefingScenario::ReleaseNotes => "# リリース変更点サマリーと確認順序の作成依頼",
    };
    let scenario_label = match request.scenario {
        BriefingScenario::PrReview => "通常レビュー",
        BriefingScenario::CatchUpRange => "範囲キャッチアップ",
        BriefingScenario::ReleaseNotes => "リリース差分要約",
    };

    let mut prompt = String::new();
    let _ = writeln!(prompt, "{scenario_title}");
    let _ = writeln!(prompt, "- 説明スタイル: {scenario_label}");
    let _ = writeln!(prompt, "- 対象ラベル: {source_label}");
    if let Some(range_label) = request
        .range_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = writeln!(prompt, "- 対象範囲ラベル: {range_label}");
    }
    let _ = writeln!(prompt, "- Diff 対象: {}", describe_target(&request.target));
    let _ = writeln!(
        prompt,
        "- 確認粒度: {}",
        match effective_granularity {
            BriefingGranularity::ByFile => "ファイル単位で追う",
            BriefingGranularity::ByCommit => "コミット単位で順番を決めて細かく追う",
            BriefingGranularity::ByPullRequest => "PR単位で順番を決めて追う",
        }
    );
    let _ = writeln!(
        prompt,
        "- 案内範囲: PR全体={}, ファイル案内={}, 変更箇所案内={}",
        request.scope.include_pr_overview,
        request.scope.include_file_guide,
        request.scope.include_hunk_walkthrough
    );
    let _ = writeln!(prompt, "- 生成方式: {mode_label}");

    append_pr_and_issue_context(
        &mut prompt,
        request.pr_number,
        request.issue_number,
        pr_detail,
        issue_detail,
    );

    match effective_granularity {
        BriefingGranularity::ByFile => {
            let diff_summary = summarize_module_diff(diff_stream, BRIEFING_DIFF_CHAR_BUDGET);
            let _ = writeln!(prompt, "\n## 変更ファイルと差分概要\n{diff_summary}");
        }
        BriefingGranularity::ByCommit | BriefingGranularity::ByPullRequest => {
            append_commit_list_summary(&mut prompt, commits, effective_granularity);
            let overview = summarize_file_overview(diff_stream);
            if !overview.is_empty() {
                let _ = writeln!(
                    prompt,
                    "\n## 全体の変更ファイル一覧（計 {} ファイル / +{} / -{}）\n{overview}",
                    diff_stream.files.len(),
                    diff_stream.total_additions,
                    diff_stream.total_deletions
                );
            }
        }
    }

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

#[cfg(test)]
pub(crate) fn parse_pr_overview_response(
    raw_text: &str,
    request: &PrOverviewRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    default_label: &str,
    session_id: Option<String>,
) -> Result<PrOverviewBriefing, AppError> {
    parse_pr_overview_response_for_commits(
        raw_text,
        request,
        pr_detail,
        issue_detail,
        diff_stream,
        &[],
        default_label,
        session_id,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn parse_pr_overview_response_for_commits(
    raw_text: &str,
    request: &PrOverviewRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    commits: &[TargetCommitInfo],
    default_label: &str,
    session_id: Option<String>,
) -> Result<PrOverviewBriefing, AppError> {
    parse_pr_overview_response_with_options(
        raw_text,
        request,
        pr_detail,
        issue_detail,
        diff_stream,
        commits,
        request.granularity,
        None,
        default_label,
        session_id,
    )
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw_text.len(),
        granularity = ?effective_granularity,
        scenario = ?request.scenario,
        parsed_json = tracing::field::Empty,
        file_order_count = tracing::field::Empty,
        commit_order_count = tracing::field::Empty,
        highlights_count = tracing::field::Empty
    )
)]
pub(crate) fn parse_pr_overview_response_with_options(
    raw_text: &str,
    request: &PrOverviewRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    commits: &[TargetCommitInfo],
    effective_granularity: BriefingGranularity,
    granularity_note: Option<String>,
    default_label: &str,
    session_id: Option<String>,
) -> Result<PrOverviewBriefing, AppError> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::ProviderUnavailable(
            "AI provider returned an empty PR overview response".into(),
        ));
    }

    let fallback_title = pr_detail
        .or(issue_detail)
        .map(|d| d.title.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| match request.scenario {
            BriefingScenario::PrReview => format!("{default_label} レビュー案内"),
            BriefingScenario::CatchUpRange => format!("{default_label} キャッチアップ要約"),
            BriefingScenario::ReleaseNotes => format!("{default_label} リリース変更点"),
        });

    let fallback_who = pr_detail
        .or(issue_detail)
        .map(|detail| {
            let body_first = detail
                .body
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .unwrap_or("");
            if body_first.is_empty() {
                format!(
                    "「{}」に関する利用者の課題に対応します。",
                    detail.title.trim()
                )
            } else {
                truncate_chars(body_first, 240)
            }
        })
        .unwrap_or_else(|| match request.scenario {
            BriefingScenario::PrReview => {
                format!("{default_label} の変更で解消する課題・背景を確認します。")
            }
            BriefingScenario::CatchUpRange => {
                format!("{default_label} の期間に進んだ変更と背景を確認します。")
            }
            BriefingScenario::ReleaseNotes => {
                format!("{default_label} で追加・改善・修正された変更点を確認します。")
            }
        });

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawPrOverviewOutput>(&json).ok())
    {
        let title = non_empty_trimmed(parsed.title).unwrap_or_else(|| fallback_title.clone());
        let source_label =
            non_empty_trimmed(parsed.source_label).unwrap_or_else(|| default_label.to_string());
        let scope_badge =
            non_empty_trimmed(parsed.scope_badge).unwrap_or_else(|| infer_scope_badge(diff_stream));
        let who_and_problem =
            non_empty_trimmed(parsed.who_and_problem).unwrap_or_else(|| fallback_who.clone());
        let overall_approach = non_empty_trimmed(parsed.overall_approach)
            .unwrap_or_else(|| format!("{default_label} の目的を達成するための変更構成です。"));
        let highlights = normalize_overview_highlights(parsed.highlights, request.scenario);

        let (file_order, commit_order) = match effective_granularity {
            BriefingGranularity::ByFile => (
                reconcile_file_order(parsed.file_order, diff_stream, true),
                Vec::new(),
            ),
            BriefingGranularity::ByCommit | BriefingGranularity::ByPullRequest => (
                Vec::new(),
                reconcile_commit_order(parsed.commit_order, commits, true),
            ),
        };

        let span = tracing::Span::current();
        span.record("parsed_json", true);
        span.record("file_order_count", file_order.len());
        span.record("commit_order_count", commit_order.len());
        span.record("highlights_count", highlights.len());

        return Ok(PrOverviewBriefing {
            title,
            source_label,
            scope_badge,
            who_and_problem,
            overall_approach,
            granularity: effective_granularity,
            scenario: request.scenario,
            granularity_note,
            highlights,
            file_order,
            commit_order,
            provider: request.provider,
            model_id: request.model_id.clone(),
            effort: request.effort,
            session_id,
        });
    }

    let (file_order, commit_order) = match effective_granularity {
        BriefingGranularity::ByFile => (
            reconcile_file_order(Vec::new(), diff_stream, false),
            Vec::new(),
        ),
        BriefingGranularity::ByCommit | BriefingGranularity::ByPullRequest => (
            Vec::new(),
            reconcile_commit_order(Vec::new(), commits, false),
        ),
    };
    let span = tracing::Span::current();
    span.record("parsed_json", false);
    span.record("file_order_count", file_order.len());
    span.record("commit_order_count", commit_order.len());
    span.record("highlights_count", 0usize);

    Ok(PrOverviewBriefing {
        title: fallback_title,
        source_label: default_label.to_string(),
        scope_badge: infer_scope_badge(diff_stream),
        who_and_problem: fallback_who,
        overall_approach: trimmed.to_string(),
        granularity: effective_granularity,
        scenario: request.scenario,
        granularity_note,
        highlights: Vec::new(),
        file_order,
        commit_order,
        provider: request.provider,
        model_id: request.model_id.clone(),
        effort: request.effort,
        session_id,
    })
}

#[cfg(test)]
pub(crate) fn build_commit_walkthrough_prompts(
    request: &CommitWalkthroughRequest,
    commit_oid: &str,
    short_oid: &str,
    message_subject: &str,
    message_body: &str,
    diff_stream: &ModuleDiffStream,
    fallback_gh_detail: Option<&GhItemDetail>,
) -> (String, String) {
    build_commit_walkthrough_prompts_with_unit(
        request,
        commit_oid,
        short_oid,
        message_subject,
        message_body,
        diff_stream,
        &[],
        fallback_gh_detail,
    )
}

#[allow(clippy::too_many_arguments)]
#[tracing::instrument(
    skip_all,
    fields(
        short_oid = %short_oid,
        diff_files = diff_stream.files.len(),
        unit_commits_count = unit_commits.len(),
        reviewed_commits_count = request.reviewed_commits.len(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_commit_walkthrough_prompts_with_unit(
    request: &CommitWalkthroughRequest,
    commit_oid: &str,
    short_oid: &str,
    message_subject: &str,
    message_body: &str,
    diff_stream: &ModuleDiffStream,
    unit_commits: &[TargetCommitInfo],
    fallback_gh_detail: Option<&GhItemDetail>,
) -> (String, String) {
    let is_pr_unit = request.pr_number.is_some()
        || request
            .unit_target
            .as_ref()
            .is_some_and(|t| matches!(t, DiffTarget::Range { .. }))
        || request
            .unit_label
            .as_deref()
            .is_some_and(|l| l.trim().starts_with("PR #"));
    let unit_noun = if is_pr_unit {
        "対象 PR / 変更単位"
    } else {
        "対象コミット"
    };

    let system_prompt = format!(
        "\
あなたは変更を担当した AI エンジニアです。\
レビュー責任者である利用者に向けて、{unit_noun}が全体の目的の中でなぜ必要だったのか、\
何を変えたのか、そしてこの中のどのファイルから追うべきかを、**業務・利用者の言葉**だけで分かりやすく説明してください。\n\
必須規約:\n\
- スレッド名・非同期ランタイム名・通信境界・ライブラリ名・音声認識エンジン名などの内部実装用語を羅列しないでください。\n\
- `why_this_commit`: なぜこの変更が必要か、全体の目的やこれまで確認した流れからどう位置づくか（1〜3 文）。\n\
- `what_changed`: この単位で変えた内容と利用者体験・業務への影響（2〜4 文）。\n\
- `file_order`: この中で確認すべきファイル順序の配列。`file_path` は提示された正確なファイルパスをそのまま使い、\
`priority` は `must_review`（必読）/ `related`（関連）/ `skip_recommended`（定型・スキップ推奨）から選んでください。\
ロックファイル・自動生成物・テスト用スナップショット／フィクスチャは `skip_recommended` かつ `default_skip: true` に設定してください。\n\
- `context_takeaway`: 次の単位やファイル確認へ引き継ぐ簡潔な要点（1〜2 文）。\n\
出力は指定された JSON スキーマに厳密に従ってください。"
    );

    let subject_display = if message_subject.trim().is_empty() {
        "(件名なし)"
    } else {
        message_subject.trim()
    };

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# {unit_noun}ガイド作成依頼");
    let _ = writeln!(prompt, "- 対象ラベル: {short_oid} ({commit_oid})");
    if let Some(pr_num) = request.pr_number {
        let _ = writeln!(prompt, "- 関連 PR: #{pr_num}");
    }
    let _ = writeln!(prompt, "- 代表件名: {subject_display}");
    let trimmed_body = message_body.trim();
    if !trimmed_body.is_empty() {
        let _ = writeln!(
            prompt,
            "- 説明本文:\n{}",
            truncate_chars(trimmed_body, 1_000)
        );
    }
    if let Some(unit_target) = &request.unit_target {
        let _ = writeln!(prompt, "- 単位差分範囲: {}", describe_target(unit_target));
    }
    let _ = writeln!(prompt, "- 全体対象: {}", describe_target(&request.target));
    let _ = writeln!(
        prompt,
        "- 案内オプション: ファイル案内={}, 変更箇所案内={}",
        request.include_file_guide, request.include_hunk_walkthrough
    );

    let goal_ctx = request.pr_goal_context.trim();
    if !goal_ctx.is_empty() {
        let _ = writeln!(
            prompt,
            "\n## 全体の目的・背景\n{}",
            truncate_chars(goal_ctx, 2_000)
        );
    } else if let Some(detail) = fallback_gh_detail {
        append_gh_detail(&mut prompt, detail);
    }

    if !unit_commits.is_empty() {
        let _ = writeln!(
            prompt,
            "\n## この PR / 範囲に含まれる主なコミット（{} 件）",
            unit_commits.len()
        );
        for item in unit_commits.iter().take(20) {
            let subj = if item.message_subject.trim().is_empty() {
                "(件名なし)"
            } else {
                item.message_subject.trim()
            };
            let _ = writeln!(
                prompt,
                "- {} | {} (+{} / -{})",
                item.short_oid, subj, item.additions, item.deletions
            );
        }
    }

    if !request.reviewed_commits.is_empty() {
        let _ = writeln!(prompt, "\n## これまでに確認した流れからの引き継ぎ");
        for item in request.reviewed_commits.iter().take(20) {
            let trimmed = item.trim();
            if !trimmed.is_empty() {
                let _ = writeln!(prompt, "- {}", truncate_chars(trimmed, MAX_COMMENT_CHARS));
            }
        }
    }

    let diff_summary = summarize_module_diff(diff_stream, BRIEFING_DIFF_CHAR_BUDGET);
    let _ = writeln!(prompt, "\n## この単位の変更ファイルと差分\n{diff_summary}");

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw_text.len(),
        short_oid = %short_oid,
        parsed_json = tracing::field::Empty,
        file_order_count = tracing::field::Empty
    )
)]
pub(crate) fn parse_commit_walkthrough_response(
    raw_text: &str,
    request: &CommitWalkthroughRequest,
    commit_oid: &str,
    short_oid: &str,
    message_subject: &str,
    diff_stream: &ModuleDiffStream,
    session_id: Option<String>,
) -> Result<CommitWalkthroughBriefing, AppError> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::ProviderUnavailable(
            "AI provider returned an empty commit walkthrough response".into(),
        ));
    }

    let subject_label = if message_subject.trim().is_empty() {
        short_oid
    } else {
        message_subject.trim()
    };
    let fallback_why = if !request.pr_goal_context.trim().is_empty() {
        format!(
            "「{}」の目的を進めるため、コミット `{short_oid}`（{subject_label}）の背景と役割を確認します。",
            truncate_chars(request.pr_goal_context.trim(), 100)
        )
    } else {
        format!("コミット `{short_oid}`（{subject_label}）の目的と変更背景を確認します。")
    };
    let fallback_what = format!(
        "{} ファイルの変更（+{} / -{}）を行いました。",
        diff_stream.files.len(),
        diff_stream.total_additions,
        diff_stream.total_deletions
    );

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawCommitWalkthroughOutput>(&json).ok())
    {
        let why_this_commit =
            non_empty_trimmed(parsed.why_this_commit).unwrap_or_else(|| fallback_why.clone());
        let what_changed =
            non_empty_trimmed(parsed.what_changed).unwrap_or_else(|| fallback_what.clone());
        let file_order = reconcile_file_order(parsed.file_order, diff_stream, true);
        let context_takeaway = non_empty_trimmed(parsed.context_takeaway)
            .unwrap_or_else(|| truncate_chars(&what_changed, 180));

        let span = tracing::Span::current();
        span.record("parsed_json", true);
        span.record("file_order_count", file_order.len());

        return Ok(CommitWalkthroughBriefing {
            commit_oid: commit_oid.to_string(),
            short_oid: short_oid.to_string(),
            message_subject: message_subject.to_string(),
            why_this_commit,
            what_changed,
            file_order,
            context_takeaway,
            provider: request.provider,
            model_id: request.model_id.clone(),
            effort: request.effort,
            session_id,
        });
    }

    let file_order = reconcile_file_order(Vec::new(), diff_stream, false);
    let context_takeaway = truncate_chars(
        trimmed
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or(trimmed),
        180,
    );

    let span = tracing::Span::current();
    span.record("parsed_json", false);
    span.record("file_order_count", file_order.len());

    Ok(CommitWalkthroughBriefing {
        commit_oid: commit_oid.to_string(),
        short_oid: short_oid.to_string(),
        message_subject: message_subject.to_string(),
        why_this_commit: fallback_why,
        what_changed: trimmed.to_string(),
        file_order,
        context_takeaway,
        provider: request.provider,
        model_id: request.model_id.clone(),
        effort: request.effort,
        session_id,
    })
}

pub(crate) fn extract_file_hunks(file: &FullFileDiff) -> Vec<ExtractedHunk> {
    if file.is_binary || file.rows.is_empty() {
        return Vec::new();
    }

    let changed_indices: Vec<usize> = file
        .rows
        .iter()
        .enumerate()
        .filter_map(|(idx, row)| (row.kind != DiffRowKind::Context).then_some(idx))
        .collect();
    if changed_indices.is_empty() {
        return Vec::new();
    }

    let merge_gap = HUNK_CONTEXT_RADIUS * 2 + 1;
    let mut groups: Vec<(usize, usize, usize)> = Vec::new();
    for idx in changed_indices {
        if let Some((_, last_changed, count)) = groups.last_mut() {
            if idx <= *last_changed + merge_gap {
                *last_changed = idx;
                *count += 1;
                continue;
            }
        }
        groups.push((idx, idx, 1));
    }

    let selected_group_indices: Vec<usize> = if groups.len() > MAX_WALKTHROUGH_HUNKS {
        let mut ranked: Vec<(usize, usize)> = groups
            .iter()
            .enumerate()
            .map(|(i, (_, _, changed_count))| (i, *changed_count))
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(MAX_WALKTHROUGH_HUNKS);
        ranked.sort_by_key(|(i, _)| *i);
        ranked.into_iter().map(|(i, _)| i).collect()
    } else {
        (0..groups.len()).collect()
    };

    let mut hunks = Vec::with_capacity(selected_group_indices.len());
    for (pos, group_idx) in selected_group_indices.into_iter().enumerate() {
        let (first_changed, last_changed, _) = groups[group_idx];
        let (start_line, end_line) =
            resolve_hunk_line_range(&file.rows[first_changed..=last_changed]);
        let ctx_start = first_changed.saturating_sub(HUNK_CONTEXT_RADIUS);
        let ctx_end = (last_changed + HUNK_CONTEXT_RADIUS).min(file.rows.len().saturating_sub(1));

        let mut excerpt = String::from("```diff\n");
        for row in &file.rows[ctx_start..=ctx_end] {
            let formatted = format_split_row(row);
            if excerpt.len() + formatted.len() + 16 > 2_400 {
                excerpt.push_str("... (truncated)\n");
                break;
            }
            excerpt.push_str(&formatted);
            excerpt.push('\n');
        }
        excerpt.push_str("```");

        hunks.push(ExtractedHunk {
            index: (pos + 1) as u32,
            start_line,
            end_line,
            excerpt,
        });
    }

    hunks
}

#[tracing::instrument(
    skip_all,
    fields(
        hunk_count = hunks.len(),
        include_hunk_walkthrough = request.include_hunk_walkthrough,
        reviewed_contexts_count = request.reviewed_contexts.len(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_file_walkthrough_prompts(
    request: &FileWalkthroughRequest,
    file_diff: &FullFileDiff,
    hunks: &[ExtractedHunk],
    fallback_gh_detail: Option<&GhItemDetail>,
) -> (String, String) {
    let hunk_rule = if request.include_hunk_walkthrough && !hunks.is_empty() {
        "- `hunks`: 提示された各変更箇所（Hunk #1, #2...）すべてに対し、\
`index`、`title`（短い見出し）、`anchor`（提示された行範囲内の `file_path`, `start_line`, `end_line`）、\
`role`（この処理の責務）、`before_behavior`（変更前はどう動いていたか）、\
`business_reason`（なぜ業務上この変更が必要だったか）を出力してください。\n"
    } else {
        "- 今回はファイル全体の役割と経路のみを生成対象とし、変更箇所ごとの一覧は不要です。\n"
    };

    let system_prompt = format!(
        "\
あなたは変更を担当した AI エンジニアです。\
レビュー責任者である利用者に向けて、対象ファイルが全体の体験や業務の中でどんな役割を担うかを、\
**業務・利用者の言葉**だけで分かりやすく説明してください。\n\
必須規約:\n\
- スレッド名・非同期ランタイム名・通信境界・ライブラリ名・音声認識エンジン名などの内部実装用語を羅列しないでください。\n\
- `file_role`: このファイルが担う業務上の責務を 1〜3 文で説明してください。\n\
- `call_path`: 利用者の操作入口からこのファイルへ至る処理・利用の流れをステップ配列（`label`, `kind`, `is_current`）で示し、\
現在確認中のこのファイルに該当するステップには `is_current: true` を設定してください。\n\
{hunk_rule}\
- `context_takeaway`: 次のファイルへ引き継ぐための簡潔な結論（1〜2 文）。\n\
出力は指定された JSON スキーマに厳密に従ってください。"
    );

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# ファイル単位ガイド作成依頼");
    let _ = writeln!(prompt, "- 対象ファイル: `{}`", file_diff.path);
    let _ = writeln!(prompt, "- Diff 対象: {}", describe_target(&request.target));
    let _ = writeln!(
        prompt,
        "- 変更箇所ガイド: {}",
        if request.include_hunk_walkthrough {
            "生成する"
        } else {
            "不要（ファイル全体概要のみ）"
        }
    );

    let goal_ctx = request.pr_goal_context.trim();
    if !goal_ctx.is_empty() {
        let _ = writeln!(
            prompt,
            "\n## PR全体の目的・背景\n{}",
            truncate_chars(goal_ctx, 2_000)
        );
    } else if let Some(detail) = fallback_gh_detail {
        append_gh_detail(&mut prompt, detail);
    }

    if !request.reviewed_contexts.is_empty() {
        let _ = writeln!(prompt, "\n## これまでに確認したファイルからの引き継ぎ");
        for ctx in request.reviewed_contexts.iter().take(12) {
            let path = ctx.file_path.trim();
            let summary = ctx.summary.trim();
            if !path.is_empty() && !summary.is_empty() {
                let _ = writeln!(
                    prompt,
                    "- `{path}`: {}",
                    truncate_chars(summary, MAX_COMMENT_CHARS)
                );
            }
        }
    }

    let _ = writeln!(
        prompt,
        "\n## 対象ファイル差分 `{}` (+{} / -{})",
        file_diff.path, file_diff.additions, file_diff.deletions
    );

    if file_diff.is_binary {
        let _ = writeln!(
            prompt,
            "(バイナリファイル変更のためテキスト差分はありません)"
        );
    } else if request.include_hunk_walkthrough && !hunks.is_empty() {
        let mut budget_used = 0usize;
        for hunk in hunks {
            let header = format!(
                "\n### Hunk #{} (`{}` L{}-L{})\n",
                hunk.index, file_diff.path, hunk.start_line, hunk.end_line
            );
            let _ = prompt.write_str(&header);
            if budget_used + hunk.excerpt.len() <= WALKTHROUGH_DIFF_CHAR_BUDGET {
                let _ = writeln!(prompt, "{}", hunk.excerpt);
                budget_used += hunk.excerpt.len();
            } else {
                let _ = writeln!(
                    prompt,
                    "(サイズ上限のため差分抜粋を省略: L{}-L{})",
                    hunk.start_line, hunk.end_line
                );
            }
        }
    } else {
        let excerpt = format_file_diff_excerpt(file_diff, WALKTHROUGH_DIFF_CHAR_BUDGET);
        if !excerpt.is_empty() {
            let _ = writeln!(prompt, "{excerpt}");
        }
    }

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw_text.len(),
        parsed_json = tracing::field::Empty,
        hunks_count = tracing::field::Empty
    )
)]
pub(crate) fn parse_file_walkthrough_response(
    raw_text: &str,
    request: &FileWalkthroughRequest,
    file_diff: &FullFileDiff,
    extracted_hunks: &[ExtractedHunk],
    session_id: Option<String>,
) -> Result<FileWalkthroughBriefing, AppError> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::ProviderUnavailable(
            "AI provider returned an empty file walkthrough response".into(),
        ));
    }

    let canonical_path = file_diff.path.clone();
    let default_role = format!(
        "`{canonical_path}` の変更（+{} / -{}）が担う業務上の責務を説明します。",
        file_diff.additions, file_diff.deletions
    );

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawFileWalkthroughOutput>(&json).ok())
    {
        let file_role = non_empty_trimmed(parsed.file_role).unwrap_or_else(|| default_role.clone());
        let call_path = normalize_call_path(parsed.call_path, file_diff);
        let hunks = if request.include_hunk_walkthrough {
            reconcile_hunk_guides(parsed.hunks, &canonical_path, extracted_hunks)
        } else {
            Vec::new()
        };
        let context_takeaway = non_empty_trimmed(parsed.context_takeaway)
            .unwrap_or_else(|| truncate_chars(&file_role, 180));

        let span = tracing::Span::current();
        span.record("parsed_json", true);
        span.record("hunks_count", hunks.len());

        return Ok(FileWalkthroughBriefing {
            file_path: canonical_path,
            file_role,
            call_path,
            hunks,
            context_takeaway,
            session_id,
            provider: request.provider,
            model_id: request.model_id.clone(),
            effort: request.effort,
        });
    }

    let hunks = if request.include_hunk_walkthrough {
        reconcile_hunk_guides(Vec::new(), &canonical_path, extracted_hunks)
    } else {
        Vec::new()
    };
    let call_path = normalize_call_path(Vec::new(), file_diff);
    let context_takeaway = truncate_chars(
        trimmed
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or(trimmed),
        180,
    );

    let span = tracing::Span::current();
    span.record("parsed_json", false);
    span.record("hunks_count", hunks.len());

    Ok(FileWalkthroughBriefing {
        file_path: canonical_path,
        file_role: trimmed.to_string(),
        call_path,
        hunks,
        context_takeaway,
        session_id,
        provider: request.provider,
        model_id: request.model_id.clone(),
        effort: request.effort,
    })
}

fn non_empty_trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn infer_scope_badge(diff_stream: &ModuleDiffStream) -> String {
    let has_ui = diff_stream.files.iter().any(|f| {
        let lower = f.path.to_ascii_lowercase();
        lower.starts_with("src/") && (lower.ends_with(".tsx") || lower.ends_with(".ts"))
    });
    let has_be = diff_stream.files.iter().any(|f| {
        let lower = f.path.to_ascii_lowercase();
        lower.starts_with("src-tauri/") || lower.ends_with(".rs")
    });
    match (has_ui, has_be) {
        (true, true) => "画面操作・裏側処理".to_string(),
        (true, false) => "画面表示・操作フロー".to_string(),
        (false, true) => "裏側処理・データ連携".to_string(),
        (false, false) => "変更レビュー全体".to_string(),
    }
}

fn parse_step_priority(raw: Option<&str>) -> FileStepPriority {
    let normalized = raw
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .replace('-', "_");
    match normalized.as_str() {
        "must_review" | "must" | "high" | "required" => FileStepPriority::MustReview,
        "skip_recommended" | "skip" | "low" | "boilerplate" => FileStepPriority::SkipRecommended,
        _ => FileStepPriority::Related,
    }
}

fn resolve_step_priority_and_skip(
    raw_priority: Option<&str>,
    raw_default_skip: Option<bool>,
    force_boilerplate_skip: bool,
) -> (FileStepPriority, bool) {
    if force_boilerplate_skip {
        return (FileStepPriority::SkipRecommended, true);
    }
    let priority = parse_step_priority(raw_priority);
    let default_skip = match priority {
        FileStepPriority::MustReview => false,
        FileStepPriority::SkipRecommended => true,
        FileStepPriority::Related => raw_default_skip.unwrap_or(false),
    };
    (priority, default_skip)
}

fn assemble_step_buckets<T>(
    primary_steps: Vec<T>,
    missing_must: Vec<T>,
    missing_related: Vec<T>,
    skip_steps: Vec<T>,
    set_index: impl Fn(&mut T, u32),
) -> Vec<T> {
    let total = primary_steps.len() + missing_must.len() + missing_related.len() + skip_steps.len();
    let mut ordered = Vec::with_capacity(total);
    ordered.extend(primary_steps);
    ordered.extend(missing_must);
    ordered.extend(missing_related);
    ordered.extend(skip_steps);

    for (idx, step) in ordered.iter_mut().enumerate() {
        set_index(step, (idx + 1) as u32);
    }
    ordered
}

fn default_file_step_reason(
    file: &FullFileDiff,
    priority: FileStepPriority,
    is_boilerplate: bool,
) -> String {
    if is_boilerplate {
        return "定型ファイル（依存固定・自動生成・テスト用データ）のため既定ではスキップ対象です。"
            .to_string();
    }
    if file.is_binary {
        return "バイナリファイルの変更です（必要に応じて確認）。".to_string();
    }
    match priority {
        FileStepPriority::MustReview => format!(
            "今回の目的を実現する主要な変更箇所を含みます（+{} / -{}）。",
            file.additions, file.deletions
        ),
        FileStepPriority::Related => {
            let action = match file.status {
                FileChangeStatus::Added => "新規追加",
                FileChangeStatus::Modified => "更新",
                FileChangeStatus::Deleted => "削除",
                FileChangeStatus::Renamed => "移動・改名",
            };
            format!(
                "関連箇所の{action}です（+{} / -{}）。",
                file.additions, file.deletions
            )
        }
        FileStepPriority::SkipRecommended => {
            "定型または補助的な変更のため通常はスキップ可能です。".to_string()
        }
    }
}

fn build_missing_file_step(
    file: &FullFileDiff,
    priority: FileStepPriority,
    is_boilerplate: bool,
    default_skip: bool,
) -> RecommendedFileStep {
    RecommendedFileStep {
        step_index: 0,
        file_path: file.path.clone(),
        priority,
        reason: default_file_step_reason(file, priority, is_boilerplate),
        default_skip,
        additions: file.additions,
        deletions: file.deletions,
    }
}

fn reconcile_file_order(
    raw_steps: Vec<RawRecommendedFileStep>,
    diff_stream: &ModuleDiffStream,
    parsed_json: bool,
) -> Vec<RecommendedFileStep> {
    let mut by_path: HashMap<String, &FullFileDiff> = HashMap::new();
    for file in &diff_stream.files {
        by_path.insert(file.path.clone(), file);
    }

    let mut seen: HashSet<String> = HashSet::new();
    let mut primary_steps: Vec<RecommendedFileStep> = Vec::new();
    let mut skip_steps: Vec<RecommendedFileStep> = Vec::new();

    for raw in raw_steps {
        let normalized_path = raw
            .file_path
            .trim()
            .replace('\\', "/")
            .trim_start_matches("./")
            .to_string();
        let Some(file) = by_path.get(&normalized_path).copied() else {
            continue;
        };
        if !seen.insert(file.path.clone()) {
            continue;
        }

        let boilerplate = is_boilerplate_skip_file(&file.path);
        let (priority, default_skip) =
            resolve_step_priority_and_skip(raw.priority.as_deref(), raw.default_skip, boilerplate);

        let reason = non_empty_trimmed(raw.reason)
            .unwrap_or_else(|| default_file_step_reason(file, priority, boilerplate));

        let step = RecommendedFileStep {
            step_index: 0,
            file_path: file.path.clone(),
            priority,
            reason,
            default_skip,
            additions: file.additions,
            deletions: file.deletions,
        };
        if priority == FileStepPriority::SkipRecommended {
            skip_steps.push(step);
        } else {
            primary_steps.push(step);
        }
    }

    let mut missing_must: Vec<RecommendedFileStep> = Vec::new();
    let mut missing_related: Vec<RecommendedFileStep> = Vec::new();
    let has_primary = !primary_steps.is_empty();

    for file in &diff_stream.files {
        if seen.contains(&file.path) {
            continue;
        }
        let boilerplate = is_boilerplate_skip_file(&file.path);
        if boilerplate || file.is_binary {
            skip_steps.push(build_missing_file_step(
                file,
                FileStepPriority::SkipRecommended,
                boilerplate,
                true,
            ));
        } else if !parsed_json || !has_primary {
            missing_must.push(build_missing_file_step(
                file,
                FileStepPriority::MustReview,
                false,
                false,
            ));
        } else {
            missing_related.push(build_missing_file_step(
                file,
                FileStepPriority::Related,
                false,
                false,
            ));
        }
    }

    assemble_step_buckets(
        primary_steps,
        missing_must,
        missing_related,
        skip_steps,
        |step, idx| step.step_index = idx,
    )
}

fn parse_overview_change_category(raw: Option<&str>) -> OverviewChangeCategory {
    let normalized = raw
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
        .replace('-', "_");
    match normalized.as_str() {
        "new_feature" | "feature" | "feat" | "added" => OverviewChangeCategory::NewFeature,
        "bug_fix" | "bugfix" | "fix" | "bug" => OverviewChangeCategory::BugFix,
        "breaking_or_note" | "breaking" | "note" | "caution" | "warning" => {
            OverviewChangeCategory::BreakingOrNote
        }
        _ => OverviewChangeCategory::Improvement,
    }
}

fn normalize_overview_highlights(
    raw_items: Vec<RawOverviewHighlightItem>,
    scenario: BriefingScenario,
) -> Vec<OverviewHighlightItem> {
    if scenario == BriefingScenario::PrReview {
        return Vec::new();
    }
    raw_items
        .into_iter()
        .filter_map(|raw| {
            let title = non_empty_trimmed(raw.title)?;
            let detail = non_empty_trimmed(raw.detail)?;
            let category = parse_overview_change_category(raw.category.as_deref());
            let related_ref = non_empty_trimmed(raw.related_ref);
            Some(OverviewHighlightItem {
                category,
                title,
                detail,
                related_ref,
            })
        })
        .collect()
}

fn resolve_target_commit<'a>(
    raw_oid: &str,
    raw_short_oid: Option<&str>,
    commits: &'a [TargetCommitInfo],
) -> Option<&'a TargetCommitInfo> {
    let primary = raw_oid.trim();
    let candidate = if !primary.is_empty() {
        primary
    } else {
        raw_short_oid.unwrap_or("").trim()
    };
    let lower = candidate.to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }

    if let Some(exact) = commits
        .iter()
        .find(|c| c.oid.eq_ignore_ascii_case(&lower) || c.short_oid.eq_ignore_ascii_case(&lower))
    {
        return Some(exact);
    }

    if let Some(pr_digits) = lower
        .strip_prefix("pr #")
        .or_else(|| lower.strip_prefix('#'))
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&n| n > 0)
    {
        let mut pr_matches = commits.iter().filter(|c| c.pr_number == Some(pr_digits));
        if let Some(first) = pr_matches.next() {
            if pr_matches.next().is_none() {
                return Some(first);
            }
        }
    }

    if lower.len() < 4 || !lower.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }

    let mut matches = commits
        .iter()
        .filter(|c| c.oid.to_ascii_lowercase().starts_with(&lower));
    let first = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    Some(first)
}

fn default_commit_step_reason(commit: &TargetCommitInfo, priority: FileStepPriority) -> String {
    if commit.all_files_boilerplate {
        return "依存固定や自動生成など定型ファイルのみの更新のため、既定ではスキップ対象です。"
            .to_string();
    }
    match priority {
        FileStepPriority::MustReview => format!(
            "全体の理解に重要な変更を含むコミットです（{} ファイル / +{} / -{}）。",
            commit.changed_files_count, commit.additions, commit.deletions
        ),
        FileStepPriority::Related => format!(
            "関連する作業を含むコミットです（{} ファイル / +{} / -{}）。",
            commit.changed_files_count, commit.additions, commit.deletions
        ),
        FileStepPriority::SkipRecommended => {
            "定型作業または補助的な変更のみのため通常はスキップ可能です。".to_string()
        }
    }
}

fn build_commit_step(
    commit: &TargetCommitInfo,
    priority: FileStepPriority,
    reason: String,
    default_skip: bool,
) -> RecommendedCommitStep {
    RecommendedCommitStep {
        step_index: 0,
        oid: commit.oid.clone(),
        short_oid: commit.short_oid.clone(),
        message_subject: commit.message_subject.clone(),
        priority,
        reason,
        default_skip,
        changed_files_count: commit.changed_files_count,
        additions: commit.additions,
        deletions: commit.deletions,
        pr_number: commit.pr_number,
        unit_target: commit.unit_target.clone(),
    }
}

fn reconcile_commit_order(
    raw_steps: Vec<RawRecommendedCommitStep>,
    commits: &[TargetCommitInfo],
    parsed_json: bool,
) -> Vec<RecommendedCommitStep> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut primary_steps: Vec<RecommendedCommitStep> = Vec::new();
    let mut skip_steps: Vec<RecommendedCommitStep> = Vec::new();

    for raw in raw_steps {
        let Some(commit) = resolve_target_commit(&raw.oid, raw.short_oid.as_deref(), commits)
        else {
            continue;
        };
        if !seen.insert(commit.oid.clone()) {
            continue;
        }

        let (priority, default_skip) = resolve_step_priority_and_skip(
            raw.priority.as_deref(),
            raw.default_skip,
            commit.all_files_boilerplate,
        );
        let reason = non_empty_trimmed(raw.reason)
            .unwrap_or_else(|| default_commit_step_reason(commit, priority));
        let step = build_commit_step(commit, priority, reason, default_skip);
        if priority == FileStepPriority::SkipRecommended {
            skip_steps.push(step);
        } else {
            primary_steps.push(step);
        }
    }

    let mut missing_must: Vec<RecommendedCommitStep> = Vec::new();
    let mut missing_related: Vec<RecommendedCommitStep> = Vec::new();
    let has_primary = !primary_steps.is_empty();

    for commit in commits {
        if seen.contains(&commit.oid) {
            continue;
        }
        if commit.all_files_boilerplate {
            skip_steps.push(build_commit_step(
                commit,
                FileStepPriority::SkipRecommended,
                default_commit_step_reason(commit, FileStepPriority::SkipRecommended),
                true,
            ));
        } else if !parsed_json || !has_primary {
            missing_must.push(build_commit_step(
                commit,
                FileStepPriority::MustReview,
                default_commit_step_reason(commit, FileStepPriority::MustReview),
                false,
            ));
        } else {
            missing_related.push(build_commit_step(
                commit,
                FileStepPriority::Related,
                default_commit_step_reason(commit, FileStepPriority::Related),
                false,
            ));
        }
    }

    assemble_step_buckets(
        primary_steps,
        missing_must,
        missing_related,
        skip_steps,
        |step, idx| step.step_index = idx,
    )
}

fn resolve_hunk_line_range(rows: &[SplitDiffRow]) -> (u32, u32) {
    let mut min_right: Option<u32> = None;
    let mut max_right: Option<u32> = None;
    let mut min_left: Option<u32> = None;
    let mut max_left: Option<u32> = None;

    for row in rows {
        if row.kind == DiffRowKind::Context {
            continue;
        }
        if let Some(right_no) = row.right_line_no {
            min_right = Some(min_right.map_or(right_no, |m| m.min(right_no)));
            max_right = Some(max_right.map_or(right_no, |m| m.max(right_no)));
        }
        if let Some(left_no) = row.left_line_no {
            min_left = Some(min_left.map_or(left_no, |m| m.min(left_no)));
            max_left = Some(max_left.map_or(left_no, |m| m.max(left_no)));
        }
    }

    if let (Some(start), Some(end)) = (min_right, max_right) {
        let clamped_start = start.max(1);
        return (clamped_start, end.max(clamped_start));
    }
    if let (Some(start), Some(end)) = (min_left, max_left) {
        let clamped_start = start.max(1);
        return (clamped_start, end.max(clamped_start));
    }
    (1, 1)
}

fn normalize_call_path(
    raw_steps: Vec<RawCallPathStep>,
    file_diff: &FullFileDiff,
) -> Vec<CallPathStep> {
    let mut steps: Vec<CallPathStep> = raw_steps
        .into_iter()
        .filter_map(|raw| {
            let label = raw.label.trim().to_string();
            if label.is_empty() {
                return None;
            }
            let kind = non_empty_trimmed(raw.kind).unwrap_or_else(|| "step".to_string());
            Some(CallPathStep {
                label,
                kind,
                is_current: raw.is_current.unwrap_or(false),
            })
        })
        .collect();

    if steps.is_empty() {
        return vec![
            CallPathStep {
                label: "利用者の操作入口".to_string(),
                kind: "entry".to_string(),
                is_current: false,
            },
            CallPathStep {
                label: format!("現在のファイル ({})", file_diff.file_name),
                kind: "current_file".to_string(),
                is_current: true,
            },
        ];
    }

    if !steps.iter().any(|s| s.is_current) {
        if let Some(matched) = steps
            .iter_mut()
            .find(|s| s.label.contains(&file_diff.file_name) || s.label.contains(&file_diff.path))
        {
            matched.is_current = true;
        } else if let Some(last) = steps.last_mut() {
            last.is_current = true;
        }
    }

    steps
}

fn reconcile_hunk_guides(
    raw_hunks: Vec<RawHunkWalkthroughGuide>,
    file_path: &str,
    extracted_hunks: &[ExtractedHunk],
) -> Vec<HunkWalkthroughGuide> {
    if extracted_hunks.is_empty() {
        return Vec::new();
    }

    let mut by_index: HashMap<u32, RawHunkWalkthroughGuide> = HashMap::new();
    let mut positional: Vec<Option<RawHunkWalkthroughGuide>> = Vec::with_capacity(raw_hunks.len());

    for raw in raw_hunks {
        if let Some(idx) = raw.index {
            if let std::collections::hash_map::Entry::Vacant(entry) = by_index.entry(idx) {
                entry.insert(raw);
                continue;
            }
        }
        positional.push(Some(raw));
    }

    let mut pos_iter = positional.into_iter().flatten();
    extracted_hunks
        .iter()
        .map(|hunk| {
            let matched = by_index.remove(&hunk.index).or_else(|| pos_iter.next());
            let (title, anchor, role, before_behavior, business_reason) = match matched {
                Some(raw) => {
                    let raw_start = raw
                        .anchor
                        .as_ref()
                        .and_then(|a| a.start_line)
                        .or(raw.start_line);
                    let raw_end = raw
                        .anchor
                        .as_ref()
                        .and_then(|a| a.end_line)
                        .or(raw.end_line);
                    let anchor = align_anchor_to_hunk(file_path, hunk, raw_start, raw_end);
                    let title = non_empty_trimmed(raw.title).unwrap_or_else(|| {
                        format!(
                            "変更箇所 {} (L{}–L{})",
                            hunk.index, hunk.start_line, hunk.end_line
                        )
                    });
                    let role = non_empty_trimmed(raw.role)
                        .unwrap_or_else(|| "この変更箇所の処理責務を更新しました。".to_string());
                    let before_behavior = non_empty_trimmed(raw.before_behavior)
                        .unwrap_or_else(|| "変更前の挙動を見直しました。".to_string());
                    let business_reason = non_empty_trimmed(raw.business_reason)
                        .unwrap_or_else(|| "PRの目的を達成するための必要な改善です。".to_string());
                    (title, anchor, role, before_behavior, business_reason)
                }
                None => (
                    format!(
                        "変更箇所 {} (L{}–L{})",
                        hunk.index, hunk.start_line, hunk.end_line
                    ),
                    CodeAnchor {
                        file_path: file_path.to_string(),
                        start_line: hunk.start_line,
                        end_line: hunk.end_line,
                    },
                    "この変更箇所の処理責務を更新しました。".to_string(),
                    "変更前の挙動を見直しました。".to_string(),
                    "PRの目的を達成するための必要な改善です。".to_string(),
                ),
            };

            HunkWalkthroughGuide {
                index: hunk.index,
                title,
                anchor,
                role,
                before_behavior,
                business_reason,
            }
        })
        .collect()
}

fn align_anchor_to_hunk(
    file_path: &str,
    hunk: &ExtractedHunk,
    ai_start: Option<u32>,
    ai_end: Option<u32>,
) -> CodeAnchor {
    if let Some(raw_s) = ai_start {
        let s = raw_s.max(1);
        let e = ai_end.unwrap_or(s).max(s);
        let overlaps = s <= hunk.end_line && e >= hunk.start_line;
        if overlaps {
            let clamped_start = s.max(hunk.start_line);
            let clamped_end = e.min(hunk.end_line).max(clamped_start);
            return CodeAnchor {
                file_path: file_path.to_string(),
                start_line: clamped_start,
                end_line: clamped_end,
            };
        }
    }

    CodeAnchor {
        file_path: file_path.to_string(),
        start_line: hunk.start_line,
        end_line: hunk.end_line,
    }
}

#[tracing::instrument(
    skip_all,
    fields(
        diff_files = diff_stream.files.len(),
        has_pr_detail = pr_detail.is_some(),
        has_issue_detail = issue_detail.is_some(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_briefing_prompts(
    request: &BriefingRequest,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
    diff_stream: &ModuleDiffStream,
    source_label: &str,
) -> (String, String) {
    let system_prompt = "\
あなたは変更を実装した担当 AI エンジニアです。\
最終責任者であるレビュアー本人が短時間で変更の意図・構造・リスクを把握し判断できるよう、\
ダメ出しではなく「レビュー提出ブリーフィング」として誠実かつ明快に説明してください。\
出力は指定された JSON スキーマに厳密に従い、日本語で簡潔に記述してください（識別子・ファイルパス・型名は原文のまま保持）。"
        .to_string();

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# レビュー提出ブリーフィング作成依頼");
    let _ = writeln!(prompt, "- 対象ラベル: {source_label}");
    let _ = writeln!(prompt, "- Diff 対象: {}", describe_target(&request.target));

    append_pr_and_issue_context(
        &mut prompt,
        request.pr_number,
        request.issue_number,
        pr_detail,
        issue_detail,
    );

    let diff_summary = summarize_module_diff(diff_stream, BRIEFING_DIFF_CHAR_BUDGET);
    let _ = writeln!(prompt, "\n## 変更差分サマリ\n{diff_summary}");

    let _ = writeln!(
        prompt,
        "\n## 出力要件\n\
         - `title`: レビュー全体を端的に表す短いタイトル\n\
         - `source_label`: \"{source_label}\" をベースにした参照ラベル\n\
         - `goal`: 何の課題・目的のためにこの変更を行ったか（2〜4文）\n\
         - `key_changes`: 主な変更点の配列。可能な限り `anchor` (`file_path`, `start_line`, `end_line`) に上記差分の正確なファイルパスと行番号を紐づけること\n\
         - `what_to_verify`: レビュアーが確認すべき観点・境界条件・テスト項目の箇条書き配列"
    );

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

#[tracing::instrument(
    skip_all,
    fields(
        diff_files = diff_stream.files.len(),
        has_anchor = request.anchor.is_some(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_review_question_prompts(
    request: &VoiceReviewRequest,
    diff_stream: &ModuleDiffStream,
    anchor_stream: Option<&ModuleDiffStream>,
) -> (String, String) {
    let system_prompt = "\
あなたは変更を実装した担当 AI エンジニアです。\
レビュアーからの音声またはテキストによる質問・指摘に対し、コード根拠を示しながら簡潔かつ的確に回答してください。\
コード修正が望ましい場合は `suggested_fix_summary` に具体的な修正方針を1〜3文で提案し、質問のみであれば `null` にしてください。\
出力は指定された JSON スキーマに従ってください。"
        .to_string();

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# レビュー質問・指摘");
    let _ = writeln!(prompt, "- Diff 対象: {}", describe_target(&request.target));

    if let Some(anchor) = &request.anchor {
        let _ = writeln!(
            prompt,
            "- 選択中アンカー: `{}` (L{}-L{})",
            anchor.file_path, anchor.start_line, anchor.end_line
        );
        if let Some(excerpt) = anchor_stream
            .or(Some(diff_stream))
            .and_then(|s| extract_anchor_context(s, anchor, ANCHOR_CONTEXT_LINES))
        {
            let _ = writeln!(prompt, "\n## アンカー周辺コード・差分\n{excerpt}");
        }
    }

    let diff_summary = summarize_module_diff(diff_stream, REVIEW_DIFF_CHAR_BUDGET);
    let _ = writeln!(prompt, "\n## 対象モジュール差分概要\n{diff_summary}");
    let _ = writeln!(
        prompt,
        "\n## レビュアーからの質問・指摘\n{}",
        request.prompt.trim()
    );

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

#[tracing::instrument(
    skip_all,
    fields(
        diff_files = diff_stream.files.len(),
        has_anchor = request.anchor.is_some(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_send_fix_prompts(
    request: &SendFixRequest,
    diff_stream: &ModuleDiffStream,
    anchor_stream: Option<&ModuleDiffStream>,
) -> (String, String) {
    let system_prompt = "\
あなたは対象リポジトリの作業ツリーを直接編集できる実装担当 AI エージェントです。\
レビュアーからの修正指示に従い、関連コード・テストを確認のうえ必要最小限かつクリーンな修正を適用してください。\
最後に、変更したファイルと修正内容の要約を日本語で簡潔に返してください。"
        .to_string();

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# レビュー指摘に基づく修正依頼");
    let _ = writeln!(
        prompt,
        "- 基準 Diff 対象: {}",
        describe_target(&request.target)
    );

    if let Some(anchor) = &request.anchor {
        let _ = writeln!(
            prompt,
            "- 対象アンカー: `{}` (L{}-L{})",
            anchor.file_path, anchor.start_line, anchor.end_line
        );
        if let Some(excerpt) = anchor_stream
            .or(Some(diff_stream))
            .and_then(|s| extract_anchor_context(s, anchor, ANCHOR_CONTEXT_LINES))
        {
            let _ = writeln!(prompt, "\n## 対象箇所の前後コンテキスト\n{excerpt}");
        }
    }

    let overview = summarize_file_overview(diff_stream);
    if !overview.is_empty() {
        let _ = writeln!(prompt, "\n## 関連変更ファイル一覧\n{overview}");
    }

    let _ = writeln!(prompt, "\n## 修正指示\n{}", request.instruction.trim());

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

pub(crate) fn summarize_module_diff(stream: &ModuleDiffStream, max_chars: usize) -> String {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "変更ファイル数: {} / 追加: +{} / 削除: -{}",
        stream.files.len(),
        stream.total_additions,
        stream.total_deletions
    );

    let overview = summarize_file_overview(stream);
    if !overview.is_empty() {
        let _ = writeln!(out, "\n### ファイル一覧\n{overview}");
    }

    let mut omitted_files = 0usize;
    for file in &stream.files {
        if out.len() >= max_chars {
            omitted_files += 1;
            continue;
        }
        let section = format_file_diff_excerpt(file, max_chars.saturating_sub(out.len()));
        if section.is_empty() {
            omitted_files += 1;
            continue;
        }
        out.push('\n');
        out.push_str(&section);
    }

    if omitted_files > 0 {
        let _ = writeln!(
            out,
            "\n...（サイズ上限のため残り {omitted_files} ファイルの詳細抜粋を省略）"
        );
    }

    out
}

pub(crate) fn extract_anchor_context(
    stream: &ModuleDiffStream,
    anchor: &CodeAnchor,
    context_lines: u32,
) -> Option<String> {
    let file = stream.files.iter().find(|f| f.path == anchor.file_path)?;
    if file.is_binary {
        return Some(format!("[binary file: {}]", file.path));
    }

    let min_line = anchor.start_line.saturating_sub(context_lines).max(1);
    let max_line = anchor.end_line.saturating_add(context_lines);

    let mut lines = Vec::new();
    for row in &file.rows {
        let line_no = row.right_line_no.or(row.left_line_no);
        let in_range = line_no
            .map(|n| n >= min_line && n <= max_line)
            .unwrap_or(false);
        if in_range {
            lines.push(format_split_row(row));
        }
    }

    if lines.is_empty() {
        return None;
    }

    Some(format!(
        "```diff\n--- {}\n{}\n```",
        file.path,
        lines.join("\n")
    ))
}

#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw_text.len(),
        parsed_json = tracing::field::Empty,
        key_changes_count = tracing::field::Empty
    )
)]
pub(crate) fn parse_review_briefing_response(
    raw_text: &str,
    request: &BriefingRequest,
    default_label: &str,
    session_id: Option<String>,
) -> Result<ReviewBriefing, AppError> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::ProviderUnavailable(
            "AI provider returned an empty briefing response".into(),
        ));
    }

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawBriefingOutput>(&json).ok())
    {
        let title = parsed
            .title
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{default_label} レビューブリーフィング"));
        let source_label = parsed
            .source_label
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_label.to_string());
        let goal = parsed
            .goal
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| trimmed.to_string());
        let key_changes: Vec<BriefingHighlight> = parsed
            .key_changes
            .into_iter()
            .filter_map(|item| {
                let summary = item.summary.trim().to_string();
                if summary.is_empty() {
                    return None;
                }
                let anchor = item.anchor.and_then(sanitize_anchor);
                Some(BriefingHighlight { summary, anchor })
            })
            .collect();
        let what_to_verify = parsed
            .what_to_verify
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let span = tracing::Span::current();
        span.record("parsed_json", true);
        span.record("key_changes_count", key_changes.len());

        return Ok(ReviewBriefing {
            title,
            source_label,
            goal,
            key_changes,
            what_to_verify,
            provider: request.provider,
            model_id: request.model_id.clone(),
            effort: request.effort,
            session_id,
        });
    }

    let span = tracing::Span::current();
    span.record("parsed_json", false);
    span.record("key_changes_count", 0usize);

    Ok(ReviewBriefing {
        title: format!("{default_label} レビューブリーフィング"),
        source_label: default_label.to_string(),
        goal: trimmed.to_string(),
        key_changes: Vec::new(),
        what_to_verify: Vec::new(),
        provider: request.provider,
        model_id: request.model_id.clone(),
        effort: request.effort,
        session_id,
    })
}

#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw_text.len(),
        parsed_json = tracing::field::Empty,
        has_suggested_fix = tracing::field::Empty
    )
)]
pub(crate) fn parse_voice_review_reply(
    raw_text: &str,
    session_id: Option<String>,
) -> Result<VoiceReviewReply, AppError> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(AppError::ProviderUnavailable(
            "AI provider returned an empty review reply".into(),
        ));
    }

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawVoiceReviewOutput>(&json).ok())
    {
        let answer = parsed
            .answer
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| trimmed.to_string());
        let suggested_fix_summary = parsed
            .suggested_fix_summary
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let span = tracing::Span::current();
        span.record("parsed_json", true);
        span.record("has_suggested_fix", suggested_fix_summary.is_some());

        return Ok(VoiceReviewReply {
            answer,
            suggested_fix_summary,
            session_id,
        });
    }

    let span = tracing::Span::current();
    span.record("parsed_json", false);
    span.record("has_suggested_fix", false);

    Ok(VoiceReviewReply {
        answer: trimmed.to_string(),
        suggested_fix_summary: None,
        session_id,
    })
}

pub(crate) fn build_send_fix_result(raw_text: &str, session_id: Option<String>) -> SendFixResult {
    let summary = {
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            "修正指示をエージェントへ適用しました。".to_string()
        } else {
            trimmed.to_string()
        }
    };

    SendFixResult {
        summary,
        session_id,
        applied: true,
    }
}

/// Build system and user prompts tailored to `VoiceDraftKind` without logging transcript or path content.
#[tracing::instrument(
    skip_all,
    fields(
        kind = ?request.kind,
        has_file_path = request.file_path.as_deref().is_some_and(|p| !p.trim().is_empty()),
        has_anchor = request.anchor.is_some(),
        raw_chars = request.raw_text.trim().chars().count(),
        prompt_chars = tracing::field::Empty
    )
)]
pub(crate) fn build_refine_voice_draft_prompts(
    request: &RefineVoiceDraftRequest,
) -> (String, String) {
    let (kind_label, kind_guidance) = match request.kind {
        VoiceDraftKind::CodeComment => (
            "GitHub コードインラインレビューコメント",
            "音声認識の誤変換やフィラー（「えーと」「あのー」など）を自然な技術表現へ直し、\
             GitHub のコードインラインレビューコメントとしてそのまま投稿できる簡潔で丁寧な日本語の本文に整えてください。\
             元の発話に無い事実・仕様・コード例は絶対に捏造しないでください。",
        ),
        VoiceDraftKind::PrReply => (
            "PR レビュー総評・返信コメント",
            "口語の言い淀みやフィラーを取り除き、Pull Request の総評コメントや返信として\
             相手が要点をすぐ読み取れる自然な日本語に整えてください。\
             元の発話に含まれない判断・確認結果・事実は捏造しないでください。",
        ),
        VoiceDraftKind::AiQuestion => (
            "AI アシスタントへの質問・修正指示",
            "音声の言い淀みやフィラーを取り除き、AI アシスタントへ渡す質問または修正指示として\
             対象と確認したい要点・依頼内容が明確に伝わる簡潔な文章に整えてください。\
             元の発話に無い前提や要求を付け足さないでください。",
        ),
        VoiceDraftKind::CommitMessage => (
            "日本語コミットメッセージ",
            "フィラーや話し言葉を取り除き、日本語の Git コミットメッセージに整えてください。\
             1行目に変更の要点を簡潔な体言止め／要約文で書き、補足が必要な場合のみ1行空けて本文を続けてください。\
             元の発話に含まれない変更内容やファイル名は捏造しないでください。",
        ),
        VoiceDraftKind::PrDescription => (
            "Pull Request のタイトル・説明文",
            "音声の言い淀みやフィラーを取り除き、Pull Request のタイトルまたは説明文（Markdown）として\
             変更の目的・できるようになったこと・確認観点が一目で伝わる自然な日本語へ整えてください。\
             短い要約発話の場合は簡潔な1行のタイトルにし、複数の説明事項を含む場合は読みやすい Markdown の箇条書きや見出しで整理してください。\
             元の発話に含まれない実装事実やファイル名は捏造しないでください。",
        ),
    };

    let system_prompt = format!(
        "あなたは音声認識テキストを自然な文章へ整える編集アシスタントです。\n\
         用途: {kind_label}\n\
         方針: {kind_guidance}\n\
         出力は必ず指定の JSON スキーマ {{\"refined_text\": \"...\"}} に従い、\
         `refined_text` の中に余計な前置き（「はい、〜」「以下が整形結果です」など）や説明を入れないでください。"
    );

    let mut prompt = String::new();
    let _ = writeln!(prompt, "# 音声テキスト整形依頼");
    let _ = writeln!(prompt, "- 用途: {kind_label}");

    if let Some(anchor) = &request.anchor {
        let line_label = if anchor.start_line < anchor.end_line {
            format!("L{}-L{}", anchor.start_line, anchor.end_line)
        } else {
            format!("L{}", anchor.start_line)
        };
        let _ = writeln!(prompt, "- 対象箇所: `{}` ({line_label})", anchor.file_path);
    }
    if let Some(file_path) = request
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        let same_as_anchor = request
            .anchor
            .as_ref()
            .is_some_and(|a| a.file_path.trim() == file_path);
        if !same_as_anchor {
            let _ = writeln!(prompt, "- 対象ファイル: `{file_path}`");
        }
    }

    let _ = writeln!(
        prompt,
        "\n## 音声認識の生テキスト\n{}",
        request.raw_text.trim()
    );
    let _ = writeln!(
        prompt,
        "\n## 出力形式\nJSON オブジェクト {{\"refined_text\": \"整形後の本文\"}} のみを返してください。"
    );

    tracing::Span::current().record("prompt_chars", prompt.len());
    (system_prompt, prompt)
}

/// Extract `refined_text` from JSON or safely strip wrapper fences/AI preambles, falling back to raw text.
#[tracing::instrument(
    skip_all,
    fields(
        raw_chars = raw.len(),
        parsed_json = tracing::field::Empty,
        used_fallback = tracing::field::Empty
    )
)]
pub(crate) fn parse_voice_draft_refinement_response(raw: &str, fallback_raw_text: &str) -> String {
    let fallback = fallback_raw_text.trim().to_string();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        tracing::Span::current().record("parsed_json", false);
        tracing::Span::current().record("used_fallback", true);
        return fallback;
    }

    if let Some(parsed) = extract_json_candidate(trimmed)
        .and_then(|json| serde_json::from_str::<RawVoiceDraftRefinementOutput>(&json).ok())
    {
        if let Some(refined) = parsed.refined_text.as_deref() {
            let cleaned = cleanup_refined_draft_text(refined);
            if !cleaned.is_empty() {
                tracing::Span::current().record("parsed_json", true);
                tracing::Span::current().record("used_fallback", false);
                return cleaned;
            }
        }
    }

    tracing::Span::current().record("parsed_json", false);
    let cleaned = cleanup_refined_draft_text(trimmed);
    let looks_like_broken_json = cleaned.starts_with('{') && cleaned.contains("\"refined_text\"");
    if cleaned.is_empty() || looks_like_broken_json {
        tracing::Span::current().record("used_fallback", true);
        fallback
    } else {
        tracing::Span::current().record("used_fallback", false);
        cleaned
    }
}

fn cleanup_refined_draft_text(text: &str) -> String {
    let mut current = strip_outer_prose_fence(text.trim());
    current = strip_leading_ai_preambles(current);
    current = strip_outer_prose_fence(current);
    current = strip_leading_ai_preambles(current);
    current.trim().to_string()
}

fn strip_outer_prose_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(after_open) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let Some(nl_idx) = after_open.find('\n') else {
        return trimmed;
    };
    let lang_tag = after_open[..nl_idx].trim();
    let is_prose_fence = lang_tag.is_empty()
        || matches!(
            lang_tag.to_ascii_lowercase().as_str(),
            "text" | "txt" | "markdown" | "md" | "plaintext"
        );
    if !is_prose_fence {
        return trimmed;
    }
    let body_and_close = &after_open[nl_idx + 1..];
    if let Some(inner) = body_and_close.strip_suffix("```") {
        if !inner.contains("```") {
            return inner.trim();
        }
    }
    trimmed
}

fn strip_leading_ai_preambles(text: &str) -> &str {
    let mut current = text.trim();
    loop {
        if let Some((first_line, rest)) = current.split_once('\n') {
            let first = first_line.trim();
            if first.is_empty() {
                current = rest.trim_start();
                continue;
            }
            if is_preamble_line(first, !rest.trim().is_empty()) {
                current = rest.trim_start();
                continue;
            }
        } else if is_preamble_line(current, false) {
            return "";
        }
        break;
    }
    current
}

fn is_preamble_line(line: &str, has_following_content: bool) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    if matches!(trimmed, "はい" | "はい。" | "はい、" | "はい:" | "はい：") {
        return true;
    }
    let after_hai = ["はい、", "はい。", "はい:", "はい："]
        .iter()
        .find_map(|p| trimmed.strip_prefix(p))
        .map(str::trim_start)
        .unwrap_or(trimmed);
    let lower = after_hai.to_ascii_lowercase();
    let strong_meta_prefixes = [
        "承知しました",
        "承知いたしました",
        "かしこまりました",
        "以下が整形",
        "以下に整形",
        "以下は整形",
        "以下の通り",
        "整形結果",
        "整形後のテキスト",
        "整形したテキスト",
        "sure,",
        "here is the refined",
        "here's the refined",
    ];
    if strong_meta_prefixes
        .iter()
        .any(|p| after_hai.starts_with(p) || lower.starts_with(p))
    {
        return true;
    }
    if has_following_content {
        let soft_prefixes = ["はい、", "はい。", "はい:", "はい："];
        if soft_prefixes.iter().any(|p| trimmed.starts_with(p)) {
            return true;
        }
    }
    false
}

fn summarize_file_overview(stream: &ModuleDiffStream) -> String {
    let mut out = String::new();
    for file in &stream.files {
        let status = match file.status {
            crate::contracts::FileChangeStatus::Added => "A",
            crate::contracts::FileChangeStatus::Modified => "M",
            crate::contracts::FileChangeStatus::Deleted => "D",
            crate::contracts::FileChangeStatus::Renamed => "R",
        };
        if file.is_binary {
            let _ = writeln!(out, "- [{status}] {} (binary)", file.path);
        } else {
            let _ = writeln!(
                out,
                "- [{status}] {} (+{} / -{}, {} lines)",
                file.path, file.additions, file.deletions, file.new_line_count
            );
        }
    }
    out
}

fn format_file_diff_excerpt(file: &FullFileDiff, remaining_budget: usize) -> String {
    if remaining_budget < 120 {
        return String::new();
    }

    let mut section = String::new();
    let _ = writeln!(
        section,
        "### `{}` (+{} / -{})",
        file.path, file.additions, file.deletions
    );
    if file.is_binary {
        let _ = writeln!(section, "(binary file)");
        return section;
    }

    let changed_indices: Vec<usize> = file
        .rows
        .iter()
        .enumerate()
        .filter_map(|(idx, row)| (row.kind != DiffRowKind::Context).then_some(idx))
        .collect();

    if changed_indices.is_empty() {
        let _ = writeln!(section, "(no textual line changes)");
        return section;
    }

    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for idx in changed_indices {
        let start = idx.saturating_sub(HUNK_CONTEXT_RADIUS);
        let end = (idx + HUNK_CONTEXT_RADIUS).min(file.rows.len().saturating_sub(1));
        if let Some((_, prev_end)) = ranges.last_mut() {
            if start <= *prev_end + 1 {
                *prev_end = (*prev_end).max(end);
                continue;
            }
        }
        ranges.push((start, end));
    }

    section.push_str("```diff\n");
    let mut truncated = false;
    for (range_idx, (start, end)) in ranges.iter().enumerate() {
        if range_idx > 0 {
            section.push_str("...\n");
        }
        for row in &file.rows[*start..=*end] {
            let line = format_split_row(row);
            if section.len() + line.len() + 32 > remaining_budget {
                truncated = true;
                break;
            }
            section.push_str(&line);
            section.push('\n');
        }
        if truncated {
            break;
        }
    }
    if truncated {
        section.push_str("... (truncated to fit prompt budget)\n");
    }
    section.push_str("```\n");
    section
}

fn format_split_row(row: &SplitDiffRow) -> String {
    match row.kind {
        DiffRowKind::Context => {
            let line = row.right_line_no.or(row.left_line_no).unwrap_or(0);
            let text = if row.right_text.is_empty() {
                row.left_text.as_str()
            } else {
                row.right_text.as_str()
            };
            format!("  L{line}: {text}")
        }
        DiffRowKind::Insert => {
            let line = row.right_line_no.unwrap_or(0);
            format!("+ L{line}: {}", row.right_text)
        }
        DiffRowKind::Delete => {
            let line = row.left_line_no.unwrap_or(0);
            format!("- L{line} (old): {}", row.left_text)
        }
        DiffRowKind::Modify => {
            let left_no = row.left_line_no.unwrap_or(0);
            let right_no = row.right_line_no.unwrap_or(0);
            format!(
                "- L{left_no} (old): {}\n+ L{right_no} (new): {}",
                row.left_text, row.right_text
            )
        }
    }
}

fn append_pr_and_issue_context(
    prompt: &mut String,
    pr_number: Option<u32>,
    issue_number: Option<u32>,
    pr_detail: Option<&GhItemDetail>,
    issue_detail: Option<&GhItemDetail>,
) {
    if let Some(pr) = pr_detail {
        append_gh_detail(prompt, pr);
    } else if let Some(num) = pr_number {
        let _ = writeln!(prompt, "\n## PR #{num}（GitHub 詳細未取得）");
    }

    if let Some(issue) = issue_detail {
        append_gh_detail(prompt, issue);
    } else if let Some(num) = issue_number {
        let _ = writeln!(prompt, "\n## Issue #{num}（GitHub 詳細未取得）");
    }
}

fn append_commit_list_summary(
    prompt: &mut String,
    commits: &[TargetCommitInfo],
    granularity: BriefingGranularity,
) {
    let section_title = match granularity {
        BriefingGranularity::ByPullRequest => "対象 PR・変更単位一覧",
        BriefingGranularity::ByCommit | BriefingGranularity::ByFile => "対象コミット一覧",
    };
    let _ = writeln!(prompt, "\n## {section_title}（全 {} 件）", commits.len());
    if commits.is_empty() {
        let _ = writeln!(prompt, "(対象範囲内の項目はありません)");
        return;
    }

    for (idx, commit) in commits.iter().enumerate() {
        let subject = if commit.message_subject.trim().is_empty() {
            "(件名なし)"
        } else {
            commit.message_subject.trim()
        };
        let _ = writeln!(
            prompt,
            "- #{}: {} (`{}`) | {} | {} files (+{} / -{})",
            idx + 1,
            commit.short_oid,
            commit.oid,
            subject,
            commit.changed_files_count,
            commit.additions,
            commit.deletions
        );
        if !commit.message_body.trim().is_empty() {
            let _ = writeln!(
                prompt,
                "  本文: {}",
                truncate_chars(commit.message_body.trim(), 240)
            );
        }
        if !commit.changed_paths.is_empty() {
            let preview: Vec<&str> = commit
                .changed_paths
                .iter()
                .take(8)
                .map(String::as_str)
                .collect();
            let extra = commit.changed_paths.len().saturating_sub(preview.len());
            if extra > 0 {
                let _ = writeln!(
                    prompt,
                    "  変更ファイル: {} (ほか {} 件)",
                    preview.join(", "),
                    extra
                );
            } else {
                let _ = writeln!(prompt, "  変更ファイル: {}", preview.join(", "));
            }
        }
    }
}

fn append_gh_detail(prompt: &mut String, detail: &GhItemDetail) {
    let kind_label = match detail.kind {
        GhItemKind::PullRequest => "PR",
        GhItemKind::Issue => "Issue",
    };
    let _ = writeln!(
        prompt,
        "\n## {kind_label} #{}: {}",
        detail.number, detail.title
    );
    if !detail.body.is_empty() {
        let body = truncate_chars(&detail.body, MAX_GH_BODY_CHARS);
        let _ = writeln!(prompt, "{body}");
    }
    if !detail.comments.is_empty() {
        let _ = writeln!(prompt, "\n### コメント抜粋");
        for comment in detail.comments.iter().take(8) {
            let body = truncate_chars(&comment.body, MAX_COMMENT_CHARS);
            let _ = writeln!(prompt, "- @{}: {}", comment.author, body);
        }
    }
}

fn describe_target(target: &DiffTarget) -> String {
    match target {
        DiffTarget::Commit { oid } => format!("Commit `{oid}`"),
        DiffTarget::Range { base_oid, head_oid } => format!("Range `{base_oid}..{head_oid}`"),
        DiffTarget::WorkingTree => "Working Tree (uncommitted changes)".to_string(),
    }
}

fn sanitize_anchor(anchor: CodeAnchor) -> Option<CodeAnchor> {
    let file_path = anchor.file_path.trim().to_string();
    if file_path.is_empty() {
        return None;
    }
    let start_line = anchor.start_line.max(1);
    let end_line = anchor.end_line.max(start_line);
    Some(CodeAnchor {
        file_path,
        start_line,
        end_line,
    })
}

pub(super) fn extract_json_candidate(text: &str) -> Option<String> {
    if text.starts_with('{') && text.ends_with('}') {
        return Some(text.to_string());
    }

    if let Some(fence_start) = text.find("```") {
        let after_fence = &text[fence_start + 3..];
        let body_start = after_fence.find('\n').map(|i| i + 1).unwrap_or(0);
        let rest = &after_fence[body_start..];
        if let Some(fence_end) = rest.find("```") {
            let inner = rest[..fence_end].trim();
            if inner.starts_with('{') && inner.ends_with('}') {
                return Some(inner.to_string());
            }
        }
    }

    let first_brace = text.find('{')?;
    let last_brace = text.rfind('}')?;
    if last_brace > first_brace {
        Some(text[first_brace..=last_brace].to_string())
    } else {
        None
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}
