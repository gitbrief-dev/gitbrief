use crate::contracts::{
    DiffRowKind, DiffTarget, FullFileDiff, MinimapMarker, MinimapMarkerKind, ModuleDiffStream,
};

/// Sort files by `(module_path, path)`, assign global continuous `row_index` values,
/// and build `MinimapMarker` entries and aggregate totals for `ModuleDiffStream`.
#[tracing::instrument(
    skip_all,
    fields(
        file_count = files.len(),
        total_rows = tracing::field::Empty,
        marker_count = tracing::field::Empty,
    )
)]
pub(crate) fn build_module_stream(
    target: DiffTarget,
    mut files: Vec<FullFileDiff>,
) -> ModuleDiffStream {
    files.sort_by(|a, b| {
        a.module_path
            .cmp(&b.module_path)
            .then_with(|| a.path.cmp(&b.path))
    });

    let mut minimap = Vec::new();
    let mut total_rows = 0u32;
    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;

    for file in &mut files {
        file.hidden_lines = 0;

        minimap.push(MinimapMarker {
            row_offset: total_rows,
            row_span: 1,
            kind: MinimapMarkerKind::FileBoundary,
            file_path: file.path.clone(),
        });

        let mut active_marker: Option<MinimapMarker> = None;

        for row in &mut file.rows {
            row.row_index = total_rows;

            let row_marker_kind = match row.kind {
                DiffRowKind::Context => None,
                DiffRowKind::Insert => Some(MinimapMarkerKind::Add),
                DiffRowKind::Delete => Some(MinimapMarkerKind::Del),
                DiffRowKind::Modify => Some(MinimapMarkerKind::Modify),
            };

            match (active_marker.as_mut(), row_marker_kind) {
                (Some(marker), Some(kind)) if marker.kind == kind => {
                    marker.row_span += 1;
                }
                (_, Some(kind)) => {
                    if let Some(finished) = active_marker.take() {
                        minimap.push(finished);
                    }
                    active_marker = Some(MinimapMarker {
                        row_offset: total_rows,
                        row_span: 1,
                        kind,
                        file_path: file.path.clone(),
                    });
                }
                (_, None) => {
                    if let Some(finished) = active_marker.take() {
                        minimap.push(finished);
                    }
                }
            }

            total_rows += 1;
        }

        if let Some(finished) = active_marker.take() {
            minimap.push(finished);
        }

        total_additions += file.additions;
        total_deletions += file.deletions;
    }

    let span = tracing::Span::current();
    span.record("total_rows", total_rows);
    span.record("marker_count", minimap.len());

    ModuleDiffStream {
        target,
        files,
        total_rows,
        total_additions,
        total_deletions,
        minimap,
    }
}
