import { memo } from "react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { followReviewLink } from "./reviewLinks";

type MarkdownNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start: { line: number }; end: { line: number } };
  children?: MarkdownNode[];
};
function markSourceLines() {
  return (tree: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (node.type === "element" && node.position && node.properties) {
        node.properties["data-line"] = node.position.start.line;
        node.properties["data-end-line"] = node.position.end.line;
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

export function reviewWebUrl(value: string, documentUrl: string, forImage = false) {
  const safe = defaultUrlTransform(value);
  if (!safe || !documentUrl) return "";
  try {
    const origin = new URL(documentUrl);
    const [owner, repo] = origin.pathname.split("/").filter(Boolean);
    const base = value.startsWith("#")
      ? documentUrl
      : `${origin.origin}/${owner}/${repo}/${forImage ? "raw" : "blob"}/HEAD/`;
    const url = new URL(safe, base);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : "";
  } catch {
    return "";
  }
}

export const ReviewMarkdown = memo(function ReviewMarkdown({
  body,
  url,
  onError,
}: {
  body: string;
  url: string;
  onError: (message: string) => void;
}) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeRaw, rehypeSanitize, markSourceLines]}
      urlTransform={(value, key) => reviewWebUrl(value, url, key === "src")}
      components={{
        a: ({ node: _, href, children, ...props }) =>
          href ? (
            <a
              {...props}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => followReviewLink(e, onError)}
            >
              {children}
            </a>
          ) : (
            <span>{children}</span>
          ),
        img: ({ node: _, src, alt, ...props }) =>
          typeof src === "string" && src ? (
            <img
              {...props}
              src={src}
              alt={alt || "添付画像"}
              loading="lazy"
              referrerPolicy="no-referrer"
            />
          ) : null,
      }}
    >
      {body}
    </Markdown>
  );
});
