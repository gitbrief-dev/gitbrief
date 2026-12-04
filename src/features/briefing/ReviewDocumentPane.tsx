import { CircleDot, ExternalLink, GitPullRequest } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ReviewDocument, ReviewSource } from "../../generated/bindings";
import { ReviewMarkdown } from "./ReviewMarkdown";
import { followReviewLink } from "./reviewLinks";

export type ReviewDocumentFocus = { source: ReviewSource; line: number };

export function reviewSourceLabel(source: ReviewSource): string {
  return source === "issue" ? "Issue" : "PR";
}

export function getShortcutHeadingPattern(source: ReviewSource): RegExp {
  return source === "issue"
    ? /クローズ条件|完了条件|受け入れ条件|受入(?:条件|基準)|acceptance criteria|definition of done/i
    : /実機確認|確認結果|動作確認|検証結果|テスト(?:結果|計画)|test plan|verification/i;
}

export interface ReviewDocumentPaneProps {
  doc: ReviewDocument | null;
  source: ReviewSource;
  focus?: ReviewDocumentFocus | null;
  active: boolean;
  selector?: ReactNode;
  extraShortcuts?: ReactNode;
  hideExternalDiffLink?: boolean;
  emptyPlaceholder?: string;
  onError: (message: string) => void;
}

export function ReviewDocumentPane({
  doc,
  source,
  focus = null,
  active,
  selector,
  extraShortcuts,
  hideExternalDiffLink = false,
  emptyPlaceholder,
  onError,
}: ReviewDocumentPaneProps) {
  const [shortcutLabel, setShortcutLabel] = useState<string | null>(null);
  const shortcutRef = useRef<HTMLHeadingElement | null>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const pattern = getShortcutHeadingPattern(source);
    const headings = scrollRef.current?.querySelectorAll<HTMLHeadingElement>("h2,h3") ?? [];
    const matched = doc
      ? ([...headings].find((heading) => pattern.test(heading.textContent ?? "")) ?? null)
      : null;
    shortcutRef.current = matched;
    setShortcutLabel(matched?.textContent?.trim() ?? null);
    return () => {
      shortcutRef.current = null;
    };
  }, [doc, source]);

  useEffect(() => {
    if (focus?.source !== source || !scrollRef.current || !doc) return;
    const container = scrollRef.current;
    let target: HTMLElement | null = titleRef.current;
    if (focus.line > 0) {
      const candidates = [...container.querySelectorAll<HTMLElement>("[data-line]")].filter(
        (el) => Number(el.dataset.line) <= focus.line && Number(el.dataset.endLine) >= focus.line,
      );
      target = candidates.at(-1) ?? null;
    }
    if (!target) return;
    for (
      let parent = target.parentElement;
      parent && parent !== container;
      parent = parent.parentElement
    ) {
      if (parent instanceof HTMLDetailsElement) {
        parent.open = true;
      }
    }
    target.classList.add("gb-source-highlight");
    if (target !== titleRef.current) {
      container.scrollTop +=
        target.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
    }
    const timeout = window.setTimeout(() => target?.classList.remove("gb-source-highlight"), 3500);
    return () => {
      window.clearTimeout(timeout);
      target?.classList.remove("gb-source-highlight");
    };
  }, [focus, source, doc]);

  const label = reviewSourceLabel(source);

  return (
    <article
      aria-label={source === "pr" ? "PR 原文" : "Issue 原文"}
      data-testid={`review-document-pane-${source}`}
      className={`gb-review-pane ${source} ${active ? "is-active" : ""}`}
    >
      <header>
        <div className="gb-review-meta">
          {source === "pr" ? (
            <GitPullRequest aria-hidden="true" />
          ) : (
            <CircleDot aria-hidden="true" />
          )}
          <span>
            {label} {doc && `#${doc.number}`}
          </span>
          {doc && (
            <a
              title="GitHub で開く"
              aria-label={`${label}をGitHubで開く`}
              href={doc.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => followReviewLink(e, onError)}
            >
              <ExternalLink aria-hidden="true" />
            </a>
          )}
        </div>
        {selector}
        {doc && <h3 ref={titleRef}>{doc.title}</h3>}
        {doc && (
          <div className="gb-review-shortcuts">
            {shortcutLabel && (
              <button
                type="button"
                data-testid={`review-shortcut-${source}`}
                onClick={() => {
                  const pane = scrollRef.current;
                  const targetHeading = shortcutRef.current;
                  if (pane && targetHeading) {
                    pane.scrollTop +=
                      targetHeading.getBoundingClientRect().top -
                      pane.getBoundingClientRect().top -
                      10;
                  }
                }}
              >
                {shortcutLabel}へ ↓
              </button>
            )}
            {extraShortcuts}
            {source === "pr" && !hideExternalDiffLink && (
              <a
                href={`${doc.url}/files`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => followReviewLink(e, onError)}
              >
                GitHub で差分を見る ↗
              </a>
            )}
          </div>
        )}
      </header>
      <section ref={scrollRef} className="gb-review-markdown" aria-label={`${label}本文`}>
        {doc ? (
          doc.body.trim() ? (
            <ReviewMarkdown
              body={doc.body}
              url={doc.url}
              resolvedImages={doc.resolved_images}
              onError={onError}
            />
          ) : (
            <p className="text-[var(--gb-muted)]">本文に記載がありません。</p>
          )
        ) : emptyPlaceholder ? (
          <p className="text-[var(--gb-muted)]">{emptyPlaceholder}</p>
        ) : null}
      </section>
    </article>
  );
}
