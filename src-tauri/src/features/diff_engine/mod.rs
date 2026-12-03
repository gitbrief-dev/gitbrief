mod git_source;
mod line_diff;
mod stream_builder;

#[cfg(test)]
mod tests;

use crate::contracts::{AppError, DiffRequest, FullFileDiff, ModuleDiffStream};

use self::git_source::{for_each_changed_file, target_kind_label, FilePayload, LoadedFileDiff};
use self::line_diff::diff_file_lines;
use self::stream_builder::build_module_stream;

/// Phase 1 (Worker B): compute full-module, zero-hidden-line Split/Unified diffs with minimap markers.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        target_kind = target_kind_label(&request.target),
        has_module_filter = request.module_filter.is_some(),
        has_file_filter = request.file_filter.is_some(),
        ignore_whitespace = request.ignore_whitespace,
        file_count = tracing::field::Empty,
        total_rows = tracing::field::Empty,
        total_additions = tracing::field::Empty,
        total_deletions = tracing::field::Empty,
    )
)]
pub async fn get_module_diff(request: DiffRequest) -> Result<ModuleDiffStream, AppError> {
    let stream = crate::run_blocking(move || {
        let res = get_module_diff_sync(request);
        crate::memory::maybe_trim_after_heavy_command();
        res
    })
    .await?;
    let span = tracing::Span::current();
    span.record("file_count", stream.files.len());
    span.record("total_rows", stream.total_rows);
    span.record("total_additions", stream.total_additions);
    span.record("total_deletions", stream.total_deletions);
    Ok(stream)
}

#[tracing::instrument(
    skip_all,
    fields(
        target_kind = target_kind_label(&request.target),
        has_module_filter = request.module_filter.is_some(),
        has_file_filter = request.file_filter.is_some(),
        ignore_whitespace = request.ignore_whitespace,
        file_count = tracing::field::Empty,
        total_rows = tracing::field::Empty,
        total_additions = tracing::field::Empty,
        total_deletions = tracing::field::Empty,
    )
)]
pub fn get_module_diff_sync(request: DiffRequest) -> Result<ModuleDiffStream, AppError> {
    let ignore_whitespace = request.ignore_whitespace;
    let mut full_files = Vec::new();
    for_each_changed_file(&request, |loaded| {
        full_files.push(compute_full_file_diff(loaded, ignore_whitespace));
    })?;

    let stream = build_module_stream(request.target, full_files);

    let span = tracing::Span::current();
    span.record("file_count", stream.files.len());
    span.record("total_rows", stream.total_rows);
    span.record("total_additions", stream.total_additions);
    span.record("total_deletions", stream.total_deletions);

    Ok(stream)
}

fn compute_full_file_diff(loaded: LoadedFileDiff, ignore_whitespace: bool) -> FullFileDiff {
    match loaded.content {
        FilePayload::Binary => FullFileDiff {
            path: loaded.path,
            old_path: loaded.old_path,
            module_path: loaded.module_path,
            file_name: loaded.file_name,
            status: loaded.status,
            is_binary: true,
            old_line_count: 0,
            new_line_count: 0,
            additions: 0,
            deletions: 0,
            hidden_lines: 0,
            rows: Vec::new(),
        },
        FilePayload::Text { old_text, new_text } => {
            let diff = diff_file_lines(&old_text, &new_text, ignore_whitespace);
            FullFileDiff {
                path: loaded.path,
                old_path: loaded.old_path,
                module_path: loaded.module_path,
                file_name: loaded.file_name,
                status: loaded.status,
                is_binary: false,
                old_line_count: diff.old_line_count,
                new_line_count: diff.new_line_count,
                additions: diff.additions,
                deletions: diff.deletions,
                hidden_lines: 0,
                rows: diff.rows,
            }
        }
    }
}
