import {
  ChevronDown,
  CircleDot,
  CornerDownLeft,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AiProviderKind,
  commands,
  type EffortLevel,
  type PrReadingDocuments,
  type PrReadingSummary_Serialize,
  type ReviewDocument,
  type ReviewSource,
} from "../../generated/bindings";
import { formatBriefingError, isTauriRuntime } from "./briefingModel";
import { ReviewMarkdown } from "./ReviewMarkdown";
import { followReviewLink } from "./reviewLinks";
import "./prReading.css";

const labels = {
  situation: "誰が・どんなとき",
  goal: "実現したいこと",
  solution: "選んだ解決策",
  implementation: "どう実現したか",
} as const;
type Settings = { provider: AiProviderKind; modelId: string; effort: EffortLevel };
type Props = Settings & { repoPath: string; prNumber: number };
type Focus = { source: ReviewSource; line: number };
const sourceName = (source: ReviewSource) => (source === "issue" ? "Issue" : "PR");

function Summary({
  pr,
  issue,
  linkedNumber,
  ready,
  onFocus,
  provider,
  modelId,
  effort,
}: {
  pr: ReviewDocument;
  issue: ReviewDocument | null;
  linkedNumber: number | undefined;
  ready: boolean;
  onFocus: (target: Focus) => void;
} & Settings) {
  const [summary, setSummary] = useState<PrReadingSummary_Serialize | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  async function summarize() {
    if (busy || !ready) return;
    if (summary) {
      setExpanded(!expanded);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const data = await commands.summarizeReviewDocuments({
        pr,
        issue,
        provider,
        model_id: modelId,
        effort,
      });
      setSummary(data);
      setExpanded(true);
    } catch (e) {
      setError(formatBriefingError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="原文の要約" className="gb-review-summary">
      <div className="gb-review-summary-label">
        <span>
          {linkedNumber ? `Issue #${linkedNumber} と PR #${pr.number}` : `PR #${pr.number}`}
        </span>
        <button
          type="button"
          aria-expanded={expanded}
          disabled={!ready || busy}
          onClick={() => void summarize()}
        >
          {busy ? <Loader2 className="animate-spin" /> : <Sparkles />}
          {busy
            ? "要約を生成中…"
            : summary
              ? expanded
                ? "要約を閉じる"
                : "要約を表示"
              : linkedNumber
                ? "IssueとPRを要約"
                : "PRを要約"}
        </button>
      </div>
      {error && (
        <p role="alert" className="gb-review-error">
          {error}
        </p>
      )}
      {summary && expanded && (
        <div className="gb-review-summary-scroll">
          <dl>
            {(Object.keys(labels) as (keyof typeof labels)[]).map((key) => {
              const claim = summary[key];
              const target =
                claim.source && claim.line != null
                  ? { source: claim.source, line: claim.line }
                  : null;
              return (
                <div key={key}>
                  <dt>
                    {labels[key]}
                    {target && (
                      <button
                        type="button"
                        aria-label={`${labels[key]}の根拠を${sourceName(target.source)}で読む`}
                        onClick={() => onFocus(target)}
                      >
                        {sourceName(target.source)} #
                        {claim.source === "pr" ? pr.number : issue?.number}
                        <CornerDownLeft />
                      </button>
                    )}
                  </dt>
                  <dd>{claim.text}</dd>
                </div>
              );
            })}
          </dl>
          {summary.shortened && <p>長い本文は先頭と末尾から要約しています。</p>}
        </div>
      )}
    </section>
  );
}

function DocumentPane({
  doc,
  source,
  focus,
  active,
  selector,
  onError,
}: {
  doc: ReviewDocument | null;
  source: ReviewSource;
  focus: Focus | null;
  active: boolean;
  selector?: React.ReactNode;
  onError: (s: string) => void;
}) {
  const [shortcutLabel, setShortcutLabel] = useState<string | null>(null);
  const shortcutRef = useRef<HTMLHeadingElement | null>(null);
  const scroll = useRef<HTMLElement>(null),
    title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const pattern =
      source === "issue"
        ? /完了条件|受け入れ条件|受入(?:条件|基準)|acceptance criteria|definition of done/i
        : /実機確認|確認結果|動作確認|検証結果|テスト(?:結果|計画)|test plan|verification/i;
    const headings = scroll.current?.querySelectorAll<HTMLHeadingElement>("h2,h3") ?? [];
    const matched = doc
      ? ([...headings].find((h) => pattern.test(h.textContent ?? "")) ?? null)
      : null;
    shortcutRef.current = matched;
    setShortcutLabel(matched?.textContent ?? null);
    return () => {
      shortcutRef.current = null;
    };
  }, [doc, source]);

  useEffect(() => {
    if (focus?.source !== source || !scroll.current || !doc) return;
    const container = scroll.current;
    let target: HTMLElement | null = title.current;
    if (focus.line > 0) {
      const candidates = [...container.querySelectorAll<HTMLElement>("[data-line]")].filter(
        (el) => Number(el.dataset.line) <= focus.line && Number(el.dataset.endLine) >= focus.line,
      );
      target = candidates.at(-1) ?? null;
    }
    if (!target) return;
    for (let p = target.parentElement; p && p !== container; p = p.parentElement)
      if (p instanceof HTMLDetailsElement) p.open = true;
    target.classList.add("gb-source-highlight");
    if (target !== title.current)
      container.scrollTop +=
        target.getBoundingClientRect().top - container.getBoundingClientRect().top - 12;
    const timeout = window.setTimeout(() => target?.classList.remove("gb-source-highlight"), 3500);
    return () => {
      window.clearTimeout(timeout);
      target?.classList.remove("gb-source-highlight");
    };
  }, [focus, source, doc]);
  return (
    <article
      aria-label={source === "pr" ? "PR 原文" : "Issue 原文"}
      className={`gb-review-pane ${source} ${active ? "is-active" : ""}`}
    >
      <header>
        <div className="gb-review-meta">
          {source === "pr" ? <GitPullRequest /> : <CircleDot />}
          {sourceName(source)} {doc && `#${doc.number}`}
          {doc && (
            <a
              title="GitHub で開く"
              aria-label={`${sourceName(source)}をGitHubで開く`}
              href={doc.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => followReviewLink(e, onError)}
            >
              <ExternalLink />
            </a>
          )}
        </div>
        {selector}
        {doc && <h3 ref={title}>{doc.title}</h3>}
        {doc && (
          <div className="gb-review-shortcuts">
            {shortcutLabel && (
              <button
                type="button"
                onClick={() => {
                  const pane = scroll.current;
                  const targetHeading = shortcutRef.current;
                  if (pane && targetHeading)
                    pane.scrollTop +=
                      targetHeading.getBoundingClientRect().top -
                      pane.getBoundingClientRect().top -
                      10;
                }}
              >
                {shortcutLabel}へ ↓
              </button>
            )}
            {source === "pr" && (
              <a
                href={`${doc.url}/files`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => followReviewLink(e, onError)}
              >
                差分を見る ↗
              </a>
            )}
          </div>
        )}
      </header>
      <section ref={scroll} className="gb-review-markdown" aria-label={`${sourceName(source)}本文`}>
        {doc ? (
          doc.body.trim() ? (
            <ReviewMarkdown
              body={doc.body}
              url={doc.url}
              resolvedImages={doc.resolved_images}
              onError={onError}
            />
          ) : (
            <p>本文に記載がありません。</p>
          )
        ) : null}
      </section>
    </article>
  );
}

export function PrReadingWorkspace({ repoPath, prNumber, ...settings }: Props) {
  const [docs, setDocs] = useState<PrReadingDocuments | null>(null);
  const [selected, setSelected] = useState("");
  const [issue, setIssue] = useState<ReviewDocument | null>(null);
  const [prError, setPrError] = useState(""),
    [issueError, setIssueError] = useState(""),
    [linkError, setLinkError] = useState("");
  const [retry, setRetry] = useState(0),
    [issueRetry, setIssueRetry] = useState(0);
  const [active, setActive] = useState<ReviewSource>("issue"),
    [focus, setFocus] = useState<Focus | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry explicitly reloads the documents.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let current = true;
    setDocs(null);
    setSelected("");
    setIssue(null);
    setPrError("");
    commands
      .loadPrReadingDocuments(repoPath, prNumber)
      .then((next) => {
        if (!current) return;
        setDocs(next);
        setSelected(next.issues[0]?.url ?? "");
        setActive(next.issues.length ? "issue" : "pr");
      })
      .catch((e) => {
        if (current) setPrError(formatBriefingError(e));
      });
    return () => {
      current = false;
    };
  }, [repoPath, prNumber, retry]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: issueRetry explicitly retries the selected issue.
  useEffect(() => {
    let current = true;
    setIssue(null);
    setIssueError("");
    setFocus(null);
    if (selected)
      commands
        .loadLinkedReviewIssue(repoPath, selected)
        .then((next) => {
          if (current) setIssue(next);
        })
        .catch((e) => {
          if (current) setIssueError(formatBriefingError(e));
        });
    return () => {
      current = false;
    };
  }, [repoPath, selected, issueRetry]);

  if (!docs)
    return (
      <div role="status" className="gb-review-loading">
        {prError ||
          (isTauriRuntime()
            ? "GitHub から原文を取得中…"
            : "GitBrief で開くと、関連 Issue と PR の原文を表示します。")}
        {prError && (
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            再取得
          </button>
        )}
      </div>
    );
  const hasIssue = docs.issues.length > 0;
  const currentIssue = issue;
  const issueControls = (
    <>
      {docs.issues.length > 1 && (
        <div className="relative inline-block max-w-full">
          <select
            aria-label="関連 Issue を選択"
            value={selected}
            onChange={(e) => {
              setSelected(e.target.value);
              setIssue(null);
              setIssueError("");
            }}
            className="w-full appearance-none rounded border border-[var(--gb-border)] bg-[var(--gb-bg)] py-1 pr-7 pl-2 text-xs text-[var(--gb-fg)] outline-none [color-scheme:dark] focus:border-[var(--gb-primary)]"
          >
            {docs.issues.map((i) => (
              <option
                key={i.url}
                value={i.url}
                className="bg-[var(--gb-surface)] text-[var(--gb-fg)]"
              >
                {new URL(i.url).pathname.split("/").slice(1, 3).join("/")} #{i.number} {i.title}
              </option>
            ))}
          </select>
          <ChevronDown
            className="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--gb-muted)]"
            aria-hidden="true"
          />
        </div>
      )}
      {!currentIssue && (
        <p role="status">
          {issueError || "Issue 本文を取得中…"}
          {issueError && (
            <button type="button" onClick={() => setIssueRetry((n) => n + 1)}>
              再取得
            </button>
          )}
        </p>
      )}
    </>
  );
  return (
    <div className="gb-review-workspace">
      <Summary
        key={`${selected}:${settings.provider}:${settings.modelId}:${settings.effort}`}
        pr={docs.pr}
        issue={currentIssue}
        linkedNumber={docs.issues.find((i) => i.url === selected)?.number}
        ready={!hasIssue || Boolean(currentIssue)}
        {...settings}
        onFocus={(target) => {
          setActive(target.source);
          setFocus(target);
        }}
      />
      {linkError && (
        <p role="alert" className="gb-review-error">
          {linkError}
        </p>
      )}
      {hasIssue && (
        <nav className="gb-reading-tabs" aria-label="表示する原文">
          {(["issue", "pr"] as const).map((src) => (
            <button
              type="button"
              key={src}
              aria-pressed={active === src}
              onClick={() => setActive(src)}
            >
              {sourceName(src)} #
              {src === "pr" ? prNumber : docs.issues.find((i) => i.url === selected)?.number}
            </button>
          ))}
        </nav>
      )}
      <div className="gb-review-panes">
        {hasIssue && (
          <DocumentPane
            key={selected}
            doc={currentIssue}
            source="issue"
            focus={focus}
            active={active === "issue"}
            selector={issueControls}
            onError={setLinkError}
          />
        )}
        <DocumentPane
          doc={docs.pr}
          source="pr"
          focus={focus}
          active={!hasIssue || active === "pr"}
          onError={setLinkError}
        />
      </div>
    </div>
  );
}
