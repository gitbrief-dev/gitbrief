use std::time::Duration;

use similar::{Algorithm, DiffOp, TextDiff, WhitespaceMode};

use crate::contracts::{DiffRowKind, SplitDiffRow, TokenSpan};

const MAX_WORD_DIFF_LINE_BYTES: usize = 4096;
const MIN_WORD_DIFF_SIMILARITY: f32 = 0.25;

#[derive(Debug)]
pub(crate) struct LineDiffResult {
    pub old_line_count: u32,
    pub new_line_count: u32,
    pub additions: u32,
    pub deletions: u32,
    pub rows: Vec<SplitDiffRow>,
}

/// Compute a zero-hidden-line Split diff for a single text file.
#[tracing::instrument(
    skip_all,
    fields(
        ignore_whitespace = ignore_whitespace,
        old_lines = tracing::field::Empty,
        new_lines = tracing::field::Empty,
        row_count = tracing::field::Empty,
        modify_rows = tracing::field::Empty,
        token_spans = tracing::field::Empty,
    )
)]
pub(crate) fn diff_file_lines(
    old_text: &str,
    new_text: &str,
    ignore_whitespace: bool,
) -> LineDiffResult {
    let whitespace_mode = if ignore_whitespace {
        WhitespaceMode::IgnoreAll
    } else {
        WhitespaceMode::Exact
    };

    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .whitespace_mode(whitespace_mode)
        .timeout(Duration::from_secs(2))
        .diff_lines(old_text, new_text);

    let old_line_count = diff.old_len() as u32;
    let new_line_count = diff.new_len() as u32;
    let mut rows = Vec::with_capacity(diff.old_len().max(diff.new_len()));
    let mut additions = 0u32;
    let mut deletions = 0u32;
    let mut modify_rows_total = 0usize;
    let mut token_spans_total = 0usize;

    for op in diff.ops() {
        match *op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                for offset in 0..len {
                    let left_raw = diff.old_slice(old_index + offset).unwrap_or("");
                    let right_raw = diff.new_slice(new_index + offset).unwrap_or("");
                    let left_stripped = strip_line_ending(left_raw);
                    let right_stripped = strip_line_ending(right_raw);
                    // Avoid duplicating identical context lines across IPC; preserve `right_text`
                    // only when `ignore_whitespace` yields differing text on the right side.
                    let right_text = if left_stripped == right_stripped {
                        String::new()
                    } else {
                        right_stripped.to_string()
                    };
                    rows.push(SplitDiffRow {
                        row_index: 0,
                        kind: DiffRowKind::Context,
                        left_line_no: Some((old_index + offset + 1) as u32),
                        right_line_no: Some((new_index + offset + 1) as u32),
                        left_text: left_stripped.to_string(),
                        right_text,
                        left_tokens: Vec::new(),
                        right_tokens: Vec::new(),
                    });
                }
            }
            DiffOp::Delete {
                old_index, old_len, ..
            } => {
                for offset in 0..old_len {
                    let left_raw = diff.old_slice(old_index + offset).unwrap_or("");
                    rows.push(make_delete_row(
                        (old_index + offset + 1) as u32,
                        strip_line_ending(left_raw),
                    ));
                }
                deletions += old_len as u32;
            }
            DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for offset in 0..new_len {
                    let right_raw = diff.new_slice(new_index + offset).unwrap_or("");
                    rows.push(make_insert_row(
                        (new_index + offset + 1) as u32,
                        strip_line_ending(right_raw),
                    ));
                }
                additions += new_len as u32;
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let paired = old_len.min(new_len);
                let modify_start = rows.len();

                for offset in 0..paired {
                    let left_raw = diff.old_slice(old_index + offset).unwrap_or("");
                    let right_raw = diff.new_slice(new_index + offset).unwrap_or("");
                    rows.push(SplitDiffRow {
                        row_index: 0,
                        kind: DiffRowKind::Modify,
                        left_line_no: Some((old_index + offset + 1) as u32),
                        right_line_no: Some((new_index + offset + 1) as u32),
                        left_text: strip_line_ending(left_raw).to_string(),
                        right_text: strip_line_ending(right_raw).to_string(),
                        left_tokens: Vec::new(),
                        right_tokens: Vec::new(),
                    });
                }

                if paired > 0 {
                    token_spans_total += apply_word_diff_to_modify_rows(
                        &mut rows[modify_start..modify_start + paired],
                    );
                    modify_rows_total += paired;
                }

                for offset in paired..old_len {
                    let left_raw = diff.old_slice(old_index + offset).unwrap_or("");
                    rows.push(make_delete_row(
                        (old_index + offset + 1) as u32,
                        strip_line_ending(left_raw),
                    ));
                }

                for offset in paired..new_len {
                    let right_raw = diff.new_slice(new_index + offset).unwrap_or("");
                    rows.push(make_insert_row(
                        (new_index + offset + 1) as u32,
                        strip_line_ending(right_raw),
                    ));
                }

                deletions += old_len as u32;
                additions += new_len as u32;
            }
        }
    }

    let span = tracing::Span::current();
    span.record("old_lines", old_line_count);
    span.record("new_lines", new_line_count);
    span.record("row_count", rows.len());
    span.record("modify_rows", modify_rows_total);
    span.record("token_spans", token_spans_total);

    LineDiffResult {
        old_line_count,
        new_line_count,
        additions,
        deletions,
        rows,
    }
}

/// Populate intra-line word-level `TokenSpan`s for paired `DiffRowKind::Modify` rows.
/// Aggregated under `diff_file_lines`'s span to avoid per-hunk micro-span OTel overhead.
fn apply_word_diff_to_modify_rows(rows: &mut [SplitDiffRow]) -> usize {
    let mut total_spans = 0usize;
    for row in rows.iter_mut() {
        let (left_tokens, right_tokens) = compute_word_tokens(&row.left_text, &row.right_text);
        total_spans += left_tokens.len() + right_tokens.len();
        row.left_tokens = left_tokens;
        row.right_tokens = right_tokens;
    }
    total_spans
}

pub(crate) fn compute_word_tokens(left: &str, right: &str) -> (Vec<TokenSpan>, Vec<TokenSpan>) {
    if left == right {
        let span = if left.is_empty() {
            Vec::new()
        } else {
            vec![TokenSpan {
                text: left.to_string(),
                changed: false,
            }]
        };
        return (span.clone(), span);
    }

    if left.is_empty() {
        return (
            Vec::new(),
            vec![TokenSpan {
                text: right.to_string(),
                changed: true,
            }],
        );
    }

    if right.is_empty() {
        return (
            vec![TokenSpan {
                text: left.to_string(),
                changed: true,
            }],
            Vec::new(),
        );
    }

    if left.len() > MAX_WORD_DIFF_LINE_BYTES || right.len() > MAX_WORD_DIFF_LINE_BYTES {
        return whole_line_changed_tokens(left, right);
    }

    let left_words = tokenize_code_words(left);
    let right_words = tokenize_code_words(right);
    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .timeout(Duration::from_millis(50))
        .diff_slices(&left_words, &right_words);

    if diff.ratio() < MIN_WORD_DIFF_SIMILARITY {
        return whole_line_changed_tokens(left, right);
    }

    let mut left_spans = Vec::new();
    let mut right_spans = Vec::new();

    for op in diff.ops() {
        match *op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                for token in &left_words[old_index..old_index + len] {
                    push_merged_span(&mut left_spans, token, false);
                }
                for token in &right_words[new_index..new_index + len] {
                    push_merged_span(&mut right_spans, token, false);
                }
            }
            DiffOp::Delete {
                old_index, old_len, ..
            } => {
                for token in &left_words[old_index..old_index + old_len] {
                    push_merged_span(&mut left_spans, token, true);
                }
            }
            DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for token in &right_words[new_index..new_index + new_len] {
                    push_merged_span(&mut right_spans, token, true);
                }
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                for token in &left_words[old_index..old_index + old_len] {
                    push_merged_span(&mut left_spans, token, true);
                }
                for token in &right_words[new_index..new_index + new_len] {
                    push_merged_span(&mut right_spans, token, true);
                }
            }
        }
    }

    (left_spans, right_spans)
}

fn whole_line_changed_tokens(left: &str, right: &str) -> (Vec<TokenSpan>, Vec<TokenSpan>) {
    (
        vec![TokenSpan {
            text: left.to_string(),
            changed: true,
        }],
        vec![TokenSpan {
            text: right.to_string(),
            changed: true,
        }],
    )
}

fn push_merged_span(spans: &mut Vec<TokenSpan>, text: &str, changed: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = spans.last_mut() {
        if last.changed == changed {
            last.text.push_str(text);
            return;
        }
    }
    spans.push(TokenSpan {
        text: text.to_string(),
        changed,
    });
}

/// Split a single line into identifiers (`alphanumeric | '_'`), whitespace runs,
/// and individual punctuation characters for accurate code-level inline diffs.
fn tokenize_code_words(text: &str) -> Vec<&str> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum TokenClass {
        Word,
        Space,
        Punct,
    }

    fn classify(c: char) -> TokenClass {
        if c.is_alphanumeric() || c == '_' {
            TokenClass::Word
        } else if c.is_whitespace() {
            TokenClass::Space
        } else {
            TokenClass::Punct
        }
    }

    let mut tokens = Vec::with_capacity(text.len() / 3 + 1);
    let mut iter = text.char_indices();
    let Some((mut start, first_char)) = iter.next() else {
        return tokens;
    };
    let mut current_class = classify(first_char);

    for (idx, ch) in iter {
        let next_class = classify(ch);
        if next_class != current_class || current_class == TokenClass::Punct {
            tokens.push(&text[start..idx]);
            start = idx;
            current_class = next_class;
        }
    }
    tokens.push(&text[start..]);

    tokens
}

fn make_delete_row(left_line_no: u32, left_text: &str) -> SplitDiffRow {
    SplitDiffRow {
        row_index: 0,
        kind: DiffRowKind::Delete,
        left_line_no: Some(left_line_no),
        right_line_no: None,
        left_text: left_text.to_string(),
        right_text: String::new(),
        left_tokens: Vec::new(),
        right_tokens: Vec::new(),
    }
}

fn make_insert_row(right_line_no: u32, right_text: &str) -> SplitDiffRow {
    SplitDiffRow {
        row_index: 0,
        kind: DiffRowKind::Insert,
        left_line_no: None,
        right_line_no: Some(right_line_no),
        left_text: String::new(),
        right_text: right_text.to_string(),
        left_tokens: Vec::new(),
        right_tokens: Vec::new(),
    }
}

fn strip_line_ending(line: &str) -> &str {
    line.strip_suffix('\n')
        .map(|s| s.strip_suffix('\r').unwrap_or(s))
        .unwrap_or(line)
}
