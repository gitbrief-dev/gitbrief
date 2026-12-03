import { memo, useState } from "react";
import Markdown, { defaultUrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { followReviewLink } from "./reviewLinks";

type ResolvedImageMap = Readonly<Record<string, string | undefined>>;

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

export function resolveReviewImageSrc(
  rawSrc: string,
  documentUrl: string,
  resolvedImages?: ResolvedImageMap,
): string {
  const trimmed = rawSrc.trim();
  if (!trimmed) return "";
  const directMapped = resolvedImages?.[trimmed];
  if (directMapped) {
    const safeMapped = reviewWebUrl(directMapped, documentUrl, true);
    if (safeMapped) return safeMapped;
  }
  const normalized = reviewWebUrl(trimmed, documentUrl, true);
  if (normalized) {
    const normalizedMapped = resolvedImages?.[normalized];
    if (normalizedMapped) {
      const safeMapped = reviewWebUrl(normalizedMapped, documentUrl, true);
      if (safeMapped) return safeMapped;
    }
  }
  return normalized;
}

function ReviewImage({
  src,
  fallbackHref,
  alt,
  onLinkError,
  ...props
}: Omit<React.ImgHTMLAttributes<HTMLImageElement>, "onError" | "src"> & {
  src: string;
  fallbackHref: string;
  onLinkError: (message: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <a
        href={fallbackHref}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => followReviewLink(e, onLinkError)}
      >
        {alt ? `${alt}（GitHub で画像を確認 ↗）` : "画像を読み込めませんでした（GitHub で確認 ↗）"}
      </a>
    );
  }
  return (
    <img
      {...props}
      src={src}
      alt={alt || "添付画像"}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export const ReviewMarkdown = memo(function ReviewMarkdown({
  body,
  url,
  resolvedImages,
  onError,
}: {
  body: string;
  url: string;
  resolvedImages?: ResolvedImageMap;
  onError: (message: string) => void;
}) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeRaw, rehypeSanitize, markSourceLines]}
      urlTransform={(value, key) =>
        key === "src"
          ? resolveReviewImageSrc(value, url, resolvedImages)
          : reviewWebUrl(value, url, false)
      }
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
        img: ({ node: _, src, alt, onError: _imgOnError, ...props }) => {
          if (typeof src !== "string" || !src) return null;
          const resolved = resolveReviewImageSrc(src, url, resolvedImages);
          if (!resolved) return null;
          const fallbackHref = reviewWebUrl(src, url, false) || url;
          return (
            <ReviewImage
              {...props}
              src={resolved}
              fallbackHref={fallbackHref}
              alt={alt}
              onLinkError={onError}
            />
          );
        },
      }}
    >
      {body}
    </Markdown>
  );
});
