use serde::{Deserialize, Serialize};
use specta::Type;

use crate::contracts::repo::FileChangeStatus;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DiffTarget {
    Commit { oid: String },
    Range { base_oid: String, head_oid: String },
    WorkingTree,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DiffRequest {
    pub repo_path: String,
    pub target: DiffTarget,
    pub module_filter: Option<String>,
    pub file_filter: Option<String>,
    pub ignore_whitespace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct TokenSpan {
    pub text: String,
    pub changed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum DiffRowKind {
    Context,
    Modify,
    Insert,
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SplitDiffRow {
    pub row_index: u32,
    pub kind: DiffRowKind,
    pub left_line_no: Option<u32>,
    pub right_line_no: Option<u32>,
    pub left_text: String,
    pub right_text: String,
    pub left_tokens: Vec<TokenSpan>,
    pub right_tokens: Vec<TokenSpan>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum MinimapMarkerKind {
    Add,
    Del,
    Modify,
    FileBoundary,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct MinimapMarker {
    pub row_offset: u32,
    pub row_span: u32,
    pub kind: MinimapMarkerKind,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct FullFileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub module_path: String,
    pub file_name: String,
    pub status: FileChangeStatus,
    pub is_binary: bool,
    pub old_line_count: u32,
    pub new_line_count: u32,
    pub additions: u32,
    pub deletions: u32,
    /// Full-module mode guarantees 0 hidden lines.
    pub hidden_lines: u32,
    pub rows: Vec<SplitDiffRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ModuleDiffStream {
    pub target: DiffTarget,
    pub files: Vec<FullFileDiff>,
    pub total_rows: u32,
    pub total_additions: u32,
    pub total_deletions: u32,
    pub minimap: Vec<MinimapMarker>,
}
