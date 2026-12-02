use std::fmt::Write as _;

use serde::Deserialize;

use crate::contracts::{
    AppError, BriefingHighlight, BriefingRequest, CodeAnchor, DiffRowKind, DiffTarget,
    FullFileDiff, GhItemKind, ModuleDiffStream, ReviewBriefing, SendFixRequest, SendFixResult,
    SplitDiffRow, VoiceReviewReply, VoiceReviewRequest,
};
use crate::features::briefing::gh::GhItemDetail;

const BRIEFING_DIFF_CHAR_BUDGET: usize = 24_000;
const REVIEW_DIFF_CHAR_BUDGET: usize = 16_000;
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

    if let Some(pr) = pr_detail {
        append_gh_detail(&mut prompt, pr);
    } else if let Some(num) = request.pr_number {
        let _ = writeln!(prompt, "\n## PR #{num}（GitHub 詳細未取得）");
    }

    if let Some(issue) = issue_detail {
        append_gh_detail(&mut prompt, issue);
    } else if let Some(num) = request.issue_number {
        let _ = writeln!(prompt, "\n## Issue #{num}（GitHub 詳細未取得）");
    }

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
            format!("  L{line}: {}", row.right_text)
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

fn extract_json_candidate(text: &str) -> Option<String> {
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
