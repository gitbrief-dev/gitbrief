import { ChevronDown, ChevronRight, FileDiff, GitCommitHorizontal, Loader2 } from "lucide-react";
import { useState } from "react";
import type { PrCommitItem } from "../../generated/bindings";
import { formatReadingTimestamp } from "./prReadingHelpers";

export interface PrCommitListPaneProps {
  commits: readonly PrCommitItem[];
  openingCommitOid?: string | null;
  onOpenCommitDiff?: (commitOid: string) => void | Promise<void>;
  initialExpandedOids?: readonly string[];
}

export function PrCommitListPane({
  commits,
  openingCommitOid = null,
  onOpenCommitDiff,
  initialExpandedOids = [],
}: PrCommitListPaneProps) {
  const [expandedOids, setExpandedOids] = useState<ReadonlySet<string>>(
    () => new Set(initialExpandedOids),
  );

  function toggleCommit(oid: string) {
    setExpandedOids((prev) => {
      const next = new Set(prev);
      if (next.has(oid)) {
        next.delete(oid);
      } else {
        next.add(oid);
      }
      return next;
    });
  }

  if (commits.length === 0) {
    return (
      <div className="gb-pane-empty" data-testid="pr-commits-empty">
        <GitCommitHorizontal className="h-4 w-4 shrink-0 text-[var(--gb-muted)]" />
        <span>この PR に含まれるコミット情報がありません。</span>
      </div>
    );
  }

  return (
    <div className="gb-accordion-list" data-testid="pr-commits-list">
      {commits.map((commit) => {
        const expanded = expandedOids.has(commit.oid);
        const busy = openingCommitOid === commit.oid;
        const bodyText = commit.body.trim();
        const timeLabel = formatReadingTimestamp(commit.committed_at);

        return (
          <section
            key={commit.oid}
            data-testid={`pr-commit-item-${commit.short_oid}`}
            className={`gb-accordion-item ${expanded ? "is-expanded" : ""}`}
          >
            <button
              type="button"
              aria-expanded={expanded}
              data-testid={`pr-commit-toggle-${commit.short_oid}`}
              onClick={() => toggleCommit(commit.oid)}
              className="gb-accordion-trigger"
            >
              <span className="gb-accordion-chevron" aria-hidden="true">
                {expanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </span>
              <span className="gb-commit-oid">{commit.short_oid}</span>
              <span className="gb-accordion-main">
                <span className="gb-accordion-title">{commit.subject}</span>
                <span className="gb-accordion-sub">
                  {commit.author && <span>{commit.author}</span>}
                  {commit.author && timeLabel && <span aria-hidden="true">·</span>}
                  {timeLabel && <span>{timeLabel}</span>}
                  {commit.changed_files > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{commit.changed_files} files</span>
                    </>
                  )}
                </span>
              </span>
              <span
                className="gb-diff-stats"
                title={`追加 ${commit.additions} 行、削除 ${commit.deletions} 行`}
              >
                <span className="gb-stat-add">+{commit.additions}</span>
                <span className="gb-stat-del">-{commit.deletions}</span>
              </span>
            </button>

            {expanded && (
              <div className="gb-accordion-body" data-testid={`pr-commit-body-${commit.short_oid}`}>
                <div className="gb-commit-message-box">
                  <p className="gb-commit-subject-full">{commit.subject}</p>
                  {bodyText ? (
                    <pre className="gb-commit-body-text">{bodyText}</pre>
                  ) : (
                    <p className="gb-commit-no-body">追加のコミットメッセージ本文はありません。</p>
                  )}
                </div>

                {onOpenCommitDiff && (
                  <div className="gb-accordion-actions">
                    <button
                      type="button"
                      disabled={openingCommitOid !== null}
                      data-testid={`pr-commit-diff-btn-${commit.short_oid}`}
                      onClick={() => void onOpenCommitDiff(commit.oid)}
                      className="gb-teal-action-btn"
                    >
                      {busy ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      ) : (
                        <FileDiff className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>
                        {busy ? "差分を読み込み中…" : "このコミットの変更点を見る (Diff) →"}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
