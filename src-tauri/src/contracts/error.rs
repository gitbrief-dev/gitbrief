use serde::{Deserialize, Serialize};
use specta::Type;
use thiserror::Error;

#[derive(Debug, Clone, Error, Serialize, Deserialize, Type)]
#[serde(tag = "code", content = "message", rename_all = "snake_case")]
pub enum AppError {
    #[error("Repository not found: {0}")]
    RepoNotFound(String),
    #[error("Git error: {0}")]
    GitError(String),
    #[error("Invalid revision: {0}")]
    InvalidRevision(String),
    #[error("AI provider unavailable: {0}")]
    ProviderUnavailable(String),
    #[error("Not implemented yet: {0}")]
    NotImplemented(String),
    #[error("I/O error: {0}")]
    IoError(String),
}
