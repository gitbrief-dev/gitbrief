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

#[derive(Debug, Clone, Serialize, Type)]
pub struct PrCommitItem {
    pub oid: String,
    pub short_oid: String,
    pub subject: String,
    pub body: String,
    pub author: String,
    pub committed_at: String,
    pub additions: u32,
    pub deletions: u32,
    pub changed_files: u32,
}

#[derive(Debug, Serialize, Type)]
pub struct PrReadingDocuments {
    pub pr: ReviewDocument,
    pub issues: Vec<LinkedReviewIssue>,
    pub commits: Vec<PrCommitItem>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct LinkedIssuePr {
    pub number: u32,
    pub title: String,
    pub state: String,
    pub url: String,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
    pub author_login: Option<String>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct IssueReadingOverview {
    pub issue: ReviewDocument,
    pub state: String,
    pub has_discussions_enabled: bool,
    pub linked_prs: Vec<LinkedIssuePr>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct IssueCommentItem {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    pub url: String,
    pub resolved_images: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct DiscussionReplyItem {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    pub url: String,
    pub resolved_images: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct DiscussionCommentItem {
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    pub url: String,
    pub is_answer: bool,
    pub resolved_images: BTreeMap<String, String>,
    pub replies: Vec<DiscussionReplyItem>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct LinkedDiscussionItem {
    pub number: u32,
    pub title: String,
    pub body: String,
    pub url: String,
    pub author: String,
    pub created_at: String,
    pub category: Option<String>,
    pub is_answered: bool,
    pub resolved_images: BTreeMap<String, String>,
    pub comments: Vec<DiscussionCommentItem>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct IssueDiscussionsPayload {
    pub discussions_enabled: bool,
    pub comments: Vec<IssueCommentItem>,
    pub discussions: Vec<LinkedDiscussionItem>,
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
