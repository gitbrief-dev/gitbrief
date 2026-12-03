use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use specta::Type;

use super::{AiProviderKind, EffortLevel};

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ReviewDocument {
    pub number: u32,
    pub title: String,
    pub body: String,
    pub url: String,
    #[serde(default)]
    pub resolved_images: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct LinkedReviewIssue {
    pub number: u32,
    pub title: String,
    pub url: String,
}

#[derive(Debug, Serialize, Type)]
pub struct PrReadingDocuments {
    pub pr: ReviewDocument,
    pub issues: Vec<LinkedReviewIssue>,
}

#[derive(Debug, Deserialize, Type)]
pub struct SummarizeReviewRequest {
    pub provider: AiProviderKind,
    pub model_id: String,
    pub effort: EffortLevel,
    pub pr: ReviewDocument,
    pub issue: Option<ReviewDocument>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ReviewSource {
    Pr,
    Issue,
}

#[derive(Debug, Serialize, Type)]
pub struct ReviewClaim {
    pub text: String,
    pub source: Option<ReviewSource>,
    /// Original one-based Markdown line; zero refers to the title.
    pub line: Option<u32>,
}

#[derive(Debug, Serialize, Type)]
pub struct PrReadingSummary {
    pub situation: ReviewClaim,
    pub goal: ReviewClaim,
    pub solution: ReviewClaim,
    pub implementation: ReviewClaim,
    pub shortened: bool,
}
