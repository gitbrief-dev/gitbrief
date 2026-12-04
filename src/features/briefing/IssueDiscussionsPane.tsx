import { CheckCircle2, ExternalLink, Loader2, MessageSquare, MessagesSquare } from "lucide-react";
import type { IssueDiscussionsPayload_Serialize } from "../../generated/bindings";
import { formatReadingTimestamp } from "./prReadingHelpers";
import { ReviewMarkdown } from "./ReviewMarkdown";
import { followReviewLink } from "./reviewLinks";

export interface IssueDiscussionsPaneProps {
  payload: IssueDiscussionsPayload_Serialize | null;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onLinkError: (message: string) => void;
}

export function IssueDiscussionsPane({
  payload,
  loading,
  error,
  onRetry,
  onLinkError,
}: IssueDiscussionsPaneProps) {
  if (loading && !payload) {
    return (
      <div role="status" className="gb-pane-loading" data-testid="issue-discussions-loading">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--gb-teal)]" />
        <span>ディスカッション・コメントを取得中…</span>
      </div>
    );
  }

  if (error && !payload) {
    return (
      <div role="alert" className="gb-pane-error" data-testid="issue-discussions-error">
        <span>{error}</span>
        <button type="button" onClick={onRetry}>
          再取得
        </button>
      </div>
    );
  }

  if (!payload) {
    return null;
  }

  const hasComments = payload.comments.length > 0;
  const hasDiscussions = payload.discussions_enabled && payload.discussions.length > 0;

  if (!hasComments && !hasDiscussions) {
    return (
      <div className="gb-pane-empty" data-testid="issue-discussions-empty">
        <MessageSquare className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
        <span>
          {payload.discussions_enabled
            ? "この Issue へのコメントや関連ディスカッションはまだありません。"
            : "この Issue へのコメントはまだありません。"}
        </span>
      </div>
    );
  }

  return (
    <div className="gb-discussions-stack" data-testid="issue-discussions-content">
      {hasComments && (
        <section className="gb-discussion-group" aria-label="Issue コメント">
          <h4 className="gb-discussion-group-title">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--gb-teal)]" />
            <span>Issue コメント ({payload.comments.length})</span>
          </h4>
          <div className="gb-discussion-items">
            {payload.comments.map((comment) => (
              <article
                key={comment.id}
                data-testid={`issue-comment-${comment.id}`}
                className="gb-discussion-card"
              >
                <div className="gb-discussion-card-header">
                  <span className="gb-discussion-author">@{comment.author}</span>
                  <span className="gb-discussion-time">
                    {formatReadingTimestamp(comment.created_at)}
                  </span>
                  {comment.url && (
                    <a
                      href={comment.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="GitHub でコメントを開く"
                      aria-label="GitHub でコメントを開く"
                      onClick={(e) => followReviewLink(e, onLinkError)}
                      className="gb-discussion-ext-link"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
                <div className="gb-review-markdown gb-discussion-markdown">
                  {comment.body.trim() ? (
                    <ReviewMarkdown
                      body={comment.body}
                      url={comment.url}
                      resolvedImages={comment.resolved_images}
                      onError={onLinkError}
                    />
                  ) : (
                    <p className="text-[var(--gb-muted)]">本文に記載がありません。</p>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {hasDiscussions && (
        <section className="gb-discussion-group" aria-label="関連 GitHub Discussions">
          <h4 className="gb-discussion-group-title">
            <MessagesSquare className="h-3.5 w-3.5 shrink-0 text-[var(--gb-purple)]" />
            <span>関連 Discussions ({payload.discussions.length})</span>
          </h4>
          <div className="gb-discussion-items">
            {payload.discussions.map((discussion) => (
              <article
                key={discussion.number}
                data-testid={`issue-discussion-${discussion.number}`}
                className="gb-discussion-card is-discussion"
              >
                <div className="gb-discussion-card-header">
                  <span className="gb-discussion-number">Discussion #{discussion.number}</span>
                  {discussion.category && (
                    <span className="gb-discussion-category">{discussion.category}</span>
                  )}
                  {discussion.is_answered && (
                    <span className="gb-discussion-answered">
                      <CheckCircle2 className="h-3 w-3 shrink-0" />
                      <span>回答済み</span>
                    </span>
                  )}
                  <span className="gb-discussion-author">@{discussion.author}</span>
                  <span className="gb-discussion-time">
                    {formatReadingTimestamp(discussion.created_at)}
                  </span>
                  {discussion.url && (
                    <a
                      href={discussion.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="GitHub で Discussion を開く"
                      aria-label={`Discussion #${discussion.number} を GitHub で開く`}
                      onClick={(e) => followReviewLink(e, onLinkError)}
                      className="gb-discussion-ext-link"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
                <h5 className="gb-discussion-title">{discussion.title}</h5>
                <div className="gb-review-markdown gb-discussion-markdown">
                  {discussion.body.trim() ? (
                    <ReviewMarkdown
                      body={discussion.body}
                      url={discussion.url}
                      resolvedImages={discussion.resolved_images}
                      onError={onLinkError}
                    />
                  ) : (
                    <p className="text-[var(--gb-muted)]">本文に記載がありません。</p>
                  )}
                </div>

                {discussion.comments.length > 0 && (
                  <div className="gb-discussion-comments">
                    {discussion.comments.map((comment) => (
                      <div key={comment.id} className="gb-discussion-comment">
                        <div className="gb-discussion-card-header">
                          <span className="gb-discussion-author">@{comment.author}</span>
                          {comment.is_answer && (
                            <span className="gb-discussion-answered">
                              <CheckCircle2 className="h-3 w-3 shrink-0" />
                              <span>回答</span>
                            </span>
                          )}
                          <span className="gb-discussion-time">
                            {formatReadingTimestamp(comment.created_at)}
                          </span>
                        </div>
                        <div className="gb-review-markdown gb-discussion-markdown">
                          <ReviewMarkdown
                            body={comment.body}
                            url={comment.url}
                            resolvedImages={comment.resolved_images}
                            onError={onLinkError}
                          />
                        </div>
                        {comment.replies.length > 0 && (
                          <div className="gb-discussion-replies">
                            {comment.replies.map((reply) => (
                              <div key={reply.id} className="gb-discussion-reply">
                                <div className="gb-discussion-card-header">
                                  <span className="gb-discussion-author">@{reply.author}</span>
                                  <span className="gb-discussion-time">
                                    {formatReadingTimestamp(reply.created_at)}
                                  </span>
                                </div>
                                <div className="gb-review-markdown gb-discussion-markdown">
                                  <ReviewMarkdown
                                    body={reply.body}
                                    url={reply.url}
                                    resolvedImages={reply.resolved_images}
                                    onError={onLinkError}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
