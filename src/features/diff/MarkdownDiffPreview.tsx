import { decodeString } from "micromark-util-decode-string";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  commands,
  type DiffTarget,
  type FullFileDiff,
  type TokenSpan,
} from "../../generated/bindings";
import { canPreviewMarkdown, getSplitRowCells } from "./diffModel";
import { MermaidDiagram } from "./MermaidDiagram";
import "./markdownDiffPreview.css";

type Change = "delete" | "insert";
type Range = { start: number; end: number };

interface PreviewDocument {
  source: string;
  changes: Map<number, Range[]>;
}

type Point = { line: number; offset?: number };
type MarkdownNode = {
  type: string;
  tagName?: string;
  value?: string;
  position?: { start: Point; end: Point };
  properties?: Record<string, unknown>;
  children?: MarkdownNode[];
};

const BLOCKS = new Set([
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "li",
  "p",
  "pre",
  "table",
  "tr",
]);

/** Rebuild each complete revision, retaining change ranges in that revision's own coordinates. */
function buildPreviewDocuments(file: FullFileDiff) {
  const before: PreviewDocument = { source: "", changes: new Map() };
  const after: PreviewDocument = { source: "", changes: new Map() };

  function appendLine(
    document: PreviewDocument,
    line: number | null,
    text: string,
    tokens: TokenSpan[],
    changed: boolean,
  ) {
    if (line === null) return;
    if (line > 1) document.source += "\n";
    let offset = document.source.length;
    document.source += text;
    if (!changed) return;

    const ranges: Range[] = [];
    for (const token of tokens) {
      const end = offset + token.text.length;
      if (token.changed && end > offset) ranges.push({ start: offset, end });
      offset = end;
    }
    if (tokens.length === 0 && text.length > 0) {
      ranges.push({ start: document.source.length - text.length, end: document.source.length });
    }
    document.changes.set(line, ranges);
  }

  for (const row of file.rows) {
    const cells = getSplitRowCells(row);
    appendLine(
      before,
      cells.leftLineNo,
      cells.leftText,
      cells.leftTokens,
      cells.leftTone === "delete",
    );
    appendLine(
      after,
      cells.rightLineNo,
      cells.rightText,
      cells.rightTokens,
      cells.rightTone === "insert",
    );
  }
  return { before, after };
}

/**
 * Map source offsets to rendered text, rounding a boundary inside an entity or
 * escape out to the whole visible character. Decode each candidate only once.
 */
function projectTextOffsets(raw: string, rendered: string) {
  if (raw === rendered) return (offset: number) => offset;

  const spans: { source: Range; output: Range }[] = [];
  let removed = 0;
  const decoded = raw.replace(/\\[!-~]|&[#a-z0-9]{1,32};/gi, (encoded: string, start: number) => {
    const value = decodeString(encoded);
    if (encoded === value) return encoded;

    const outputStart = start - removed;
    spans.push({
      source: { start, end: start + encoded.length },
      output: { start: outputStart, end: outputStart + value.length },
    });
    removed += encoded.length - value.length;
    return value;
  });
  if (decoded !== rendered) return null;

  return (offset: number, bias: "start" | "end") => {
    let low = 0;
    let high = spans.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (spans[middle].source.start < offset) low = middle + 1;
      else high = middle;
    }

    const preceding = spans[low - 1];
    if (!preceding) return offset;
    if (offset < preceding.source.end) return preceding.output[bias];
    return preceding.output.end + (offset - preceding.source.end);
  };
}

/** Highlight source ranges after parsing, so markers never change Markdown syntax. */
function annotateMarkdown(document: PreviewDocument, change: Change) {
  return (tree: MarkdownNode) => {
    const representedLines = new Set<number>();

    function annotate(node: MarkdownNode): MarkdownNode[] {
      const position = node.position;
      if (node.type === "text" && position && node.value !== undefined) {
        const start = position.start.offset;
        const end = position.end.offset;
        if (start === undefined || end === undefined) return [node];

        const rendered = node.value;
        const renderedOffset = projectTextOffsets(document.source.slice(start, end), rendered);
        if (!renderedOffset) return [node];

        const parts: MarkdownNode[] = [];
        let cursor = 0;
        for (let line = position.start.line; line <= position.end.line; line++) {
          for (const range of document.changes.get(line) ?? []) {
            const sourceStart = Math.max(start, range.start);
            const sourceEnd = Math.min(end, range.end);
            if (sourceEnd <= sourceStart) continue;
            const from = Math.max(cursor, renderedOffset(sourceStart - start, "start"));
            const to = renderedOffset(sourceEnd - start, "end");
            if (to <= from || !rendered.slice(from, to).trim()) continue;
            if (from > cursor) parts.push({ type: "text", value: rendered.slice(cursor, from) });
            parts.push({
              type: "element",
              tagName: "mark",
              properties: { "data-markdown-change": change },
              children: [{ type: "text", value: rendered.slice(from, to) }],
            });
            representedLines.add(line);
            cursor = to;
          }
        }
        if (parts.length === 0) return [node];
        if (cursor < rendered.length) parts.push({ type: "text", value: rendered.slice(cursor) });
        return parts;
      }

      // Diagram syntax must reach the renderer intact. Highlight the entire fenced block.
      const code = node.tagName === "pre" ? node.children?.[0] : undefined;
      const classes = code?.properties?.className;
      if (
        code?.tagName === "code" &&
        Array.isArray(classes) &&
        classes.some((name) => String(name).toLowerCase() === "language-mermaid")
      ) {
        node.properties ??= {};
        node.properties.dataMermaid = code.children?.[0]?.value ?? "";
      } else if (node.children) node.children = node.children.flatMap(annotate);
      if (position && node.properties && node.tagName && BLOCKS.has(node.tagName)) {
        for (let line = position.start.line; line <= position.end.line; line++) {
          if (document.changes.has(line) && !representedLines.has(line)) {
            node.properties["data-markdown-change"] = change;
            representedLines.add(line);
          }
        }
      }
      return [node];
    }

    annotate(tree);
  };
}

function MarkdownRevision({
  document,
  change,
  absent,
  label,
}: {
  document: PreviewDocument;
  change: Change;
  absent: boolean;
  label: string;
}) {
  return (
    <section aria-label={label} className="gb-markdown-revision">
      {absent ? (
        <p className="text-[var(--gb-muted)]">{label}の文書はありません</p>
      ) : (
        <Markdown
          skipHtml
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[[annotateMarkdown, document, change]]}
          components={{
            pre: ({ node, children, ...props }) => {
              const source = node?.properties.dataMermaid;
              if (typeof source !== "string") return <pre {...props}>{children}</pre>;
              const tone = node?.properties["data-markdown-change"];
              return (
                <MermaidDiagram
                  key={source}
                  source={source}
                  change={typeof tone === "string" ? tone : undefined}
                />
              );
            },
            a: ({ children, href }) => (
              <span className="gb-markdown-diff-link" title={href}>
                {children}
              </span>
            ),
            img: ({ alt }) => (
              <span className="text-[var(--gb-muted)]">{alt ? `画像: ${alt}` : "画像"}</span>
            ),
          }}
        >
          {document.source}
        </Markdown>
      )}
    </section>
  );
}

export const MarkdownDiffPreview = memo(function MarkdownDiffPreview({
  file,
}: {
  file: FullFileDiff;
}) {
  const { before, after } = useMemo(() => buildPreviewDocuments(file), [file]);
  const viewportRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || (!before.changes.size && !after.changes.size)) return;

    const changes = Array.from(viewport.querySelectorAll(".gb-markdown-revision")).map(
      (pane) =>
        pane.querySelector("[data-markdown-change]")?.getBoundingClientRect().top ?? Infinity,
    );
    const firstChange = Math.min(...changes);
    if (Number.isFinite(firstChange)) {
      viewport.scrollTop += firstChange - viewport.getBoundingClientRect().top - 64;
    }
  }, [before, after]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="gb-markdown-diff-columns border-b border-[var(--gb-border)] bg-[var(--gb-surface)] text-xs font-medium">
        <div className="px-4 py-2">
          <span className="mr-2 text-red-400" aria-hidden="true">
            −
          </span>
          変更前
        </div>
        <div className="px-4 py-2">
          <span className="mr-2 text-emerald-400" aria-hidden="true">
            +
          </span>
          変更後
        </div>
      </div>
      <section
        ref={viewportRef}
        className="min-h-0 flex-1 overflow-auto focus-visible:outline focus-visible:outline-[var(--gb-primary)]"
        aria-label="Markdown プレビュー"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The read-only scroll region needs a keyboard focus target.
        tabIndex={0}
      >
        <div className="gb-markdown-diff-columns min-h-full">
          <MarkdownRevision
            document={before}
            change="delete"
            absent={file.status === "added"}
            label="変更前"
          />
          <MarkdownRevision
            document={after}
            change="insert"
            absent={file.status === "deleted"}
            label="変更後"
          />
        </div>
      </section>
    </div>
  );
});

function ExactMarkdownDiff({
  sourceFile,
  repoPath,
  target,
}: {
  sourceFile: FullFileDiff;
  repoPath: string;
  target: DiffTarget;
}) {
  const [result, setResult] = useState<{ source: FullFileDiff; file: FullFileDiff | null } | null>(
    null,
  );
  useEffect(() => {
    let current = true;
    void commands
      .getModuleDiff({
        repo_path: repoPath,
        target,
        module_filter: null,
        file_filter: sourceFile.path,
        ignore_whitespace: false,
      })
      .then((stream) => {
        if (!current) return;
        const file = stream.files.find((candidate) => candidate.path === sourceFile.path);
        setResult({ source: sourceFile, file: file && canPreviewMarkdown(file) ? file : null });
      })
      .catch(() => {
        if (current) setResult({ source: sourceFile, file: null });
      });
    return () => {
      current = false;
    };
  }, [repoPath, target, sourceFile]);

  if (result?.source !== sourceFile) {
    return (
      <p className="p-4 text-xs text-[var(--gb-muted)]" role="status">
        プレビューを読み込み中...
      </p>
    );
  }
  if (!result.file) {
    return (
      <p className="p-4 text-xs text-[var(--gb-fg)]" role="alert">
        プレビューを読み込めませんでした。再読み込みするか、Text で差分を確認してください。
      </p>
    );
  }
  return <MarkdownDiffPreview file={result.file} />;
}

export default function MarkdownDiffPreviewPane({
  file,
  exactComparison,
}: {
  file: FullFileDiff;
  exactComparison: { repoPath: string; target: DiffTarget } | null;
}) {
  // Keep the text stream, scroll position and anchors intact when rebuilding whitespace-sensitive Markdown.
  return exactComparison ? (
    <ExactMarkdownDiff
      sourceFile={file}
      repoPath={exactComparison.repoPath}
      target={exactComparison.target}
    />
  ) : (
    <MarkdownDiffPreview file={file} />
  );
}
