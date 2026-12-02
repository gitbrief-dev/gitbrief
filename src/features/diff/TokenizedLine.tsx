import { Crosshair, MessageSquarePlus } from "lucide-react";
import { type CSSProperties, type MouseEvent, memo } from "react";
import type { SplitDiffRow, TokenSpan } from "../../generated/bindings";
import { getSplitRowCells } from "./diffModel";

const HATCH_PATTERN_STYLE: CSSProperties = {
  backgroundColor: "#11141c",
  backgroundImage:
    "repeating-linear-gradient(-45deg, rgba(139, 148, 158, 0.1) 0px, rgba(139, 148, 158, 0.1) 1px, transparent 1px, transparent 6px)",
};

interface TokenizedLineProps {
  text: string;
  tokens: readonly TokenSpan[];
  tone: "neutral" | "delete" | "insert";
  wrapLines?: boolean;
}

/**
 * Renders a single line of code with optional word-level TokenSpan highlights.
 */
export const TokenizedLine = memo(function TokenizedLine({
  text,
  tokens,
  tone,
  wrapLines = false,
}: TokenizedLineProps) {
  const wrapClass = wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre";

  if (tokens.length === 0) {
    return <span className={wrapClass}>{text}</span>;
  }

  const changedClass =
    tone === "delete"
      ? "rounded-[2px] bg-red-500/35 text-red-100"
      : tone === "insert"
        ? "rounded-[2px] bg-emerald-500/35 text-emerald-100"
        : "rounded-[2px] bg-[var(--gb-primary)]/30 text-[var(--gb-fg)]";

  let charOffset = 0;
  const keyedSpans = tokens.map((span) => {
    const key = `${charOffset}:${span.changed ? 1 : 0}:${span.text.length}`;
    charOffset += span.text.length;
    return { key, span };
  });

  return (
    <span className={wrapClass}>
      {keyedSpans.map(({ key, span }) =>
        span.changed ? (
          <mark key={key} className={`${changedClass} px-0.5`}>
            {span.text}
          </mark>
        ) : (
          <span key={key}>{span.text}</span>
        ),
      )}
    </span>
  );
});

interface SplitDiffRowViewProps {
  row: SplitDiffRow;
  isSelected: boolean;
  isHighlighted?: boolean;
  showHighlightedBadge?: boolean;
  onSelectLine: (e: MouseEvent, lineNo: number | null) => void;
  onStartInlineThread?: (lineNo: number) => void;
  wrapLines?: boolean;
}

/**
 * Renders one synchronized left/right Split Diff row with line numbers,
 * changed token highlights, diagonal hatching on empty opposing cells,
 * and a hover/focus-visible inline review trigger.
 */
export const SplitDiffRowView = memo(function SplitDiffRowView({
  row,
  isSelected,
  isHighlighted = false,
  showHighlightedBadge = false,
  onSelectLine,
  onStartInlineThread,
  wrapLines = false,
}: SplitDiffRowViewProps) {
  const cells = getSplitRowCells(row);

  const leftRowBg = cells.isLeftHatched
    ? ""
    : cells.leftTone === "delete"
      ? "bg-red-500/14"
      : "bg-transparent";

  const rightRowBg = cells.isRightHatched
    ? ""
    : cells.rightTone === "insert"
      ? "bg-emerald-500/14"
      : "bg-transparent";

  const selectionRing = isHighlighted
    ? "bg-cyan-500/10 ring-1 ring-inset ring-cyan-400/80"
    : isSelected
      ? "ring-1 ring-inset ring-[var(--gb-primary)]/70"
      : "";
  const heightClass = wrapLines ? "min-h-[22px]" : "h-[22px]";
  const codeBoxClass = wrapLines
    ? "min-w-0 flex-1 break-words pr-2"
    : "min-w-0 flex-1 overflow-x-auto overflow-y-hidden pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  const leftAnchorLine = cells.leftLineNo ?? cells.rightLineNo;
  const rightAnchorLine = cells.rightLineNo ?? cells.leftLineNo;

  return (
    <div
      className={`relative grid ${heightClass} grid-cols-2 font-mono text-[12px] leading-[22px] ${selectionRing}`}
      data-row-kind={row.kind}
      data-highlighted={isHighlighted ? "true" : undefined}
    >
      {showHighlightedBadge && (
        <span
          data-testid="highlighted-anchor-badge"
          className="pointer-events-none absolute top-0.5 right-2 z-20 inline-flex items-center gap-1 rounded-full border border-cyan-400/60 bg-cyan-950/95 px-2 py-0.5 font-sans text-[10px] font-semibold leading-none text-cyan-300 shadow-sm"
        >
          <Crosshair className="h-2.5 w-2.5" />
          <span>指差し確認中</span>
        </span>
      )}
      {/* Left Pane (Old / Deleted) */}
      <div
        style={cells.isLeftHatched ? HATCH_PATTERN_STYLE : undefined}
        className={`group/pane relative flex min-w-0 items-stretch border-r border-[var(--gb-border)]/70 hover:bg-white/[0.03] ${leftRowBg} ${
          isHighlighted
            ? "border-l-2 border-l-cyan-400"
            : isSelected
              ? "border-l-2 border-l-[var(--gb-primary)]"
              : ""
        }`}
      >
        {!cells.isLeftHatched && leftAnchorLine !== null && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onStartInlineThread?.(leftAnchorLine);
            }}
            data-testid="inline-thread-trigger"
            aria-label={`L${leftAnchorLine} でインラインレビューを開始`}
            title="この行で AI 質問・音声レビューを開始 (+)"
            className="absolute top-0.5 left-1 z-10 flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--gb-primary)] text-white opacity-0 shadow-sm transition-opacity hover:brightness-110 focus:opacity-100 focus-visible:opacity-100 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
          >
            <MessageSquarePlus className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => onSelectLine(e, leftAnchorLine)}
          className="flex min-w-0 flex-1 items-start text-left outline-none"
        >
          <span
            className={`w-11 shrink-0 select-none pr-2 text-right text-[11px] tabular-nums ${
              cells.leftTone === "delete" ? "text-red-300/75" : "text-[var(--gb-muted)]/75"
            }`}
          >
            {cells.leftLineNo ?? ""}
          </span>
          <span
            className={`w-4 shrink-0 select-none text-center text-[11px] ${
              cells.leftTone === "delete" && !cells.isLeftHatched
                ? "text-red-400"
                : "text-transparent"
            }`}
          >
            {cells.leftTone === "delete" && !cells.isLeftHatched ? "-" : " "}
          </span>
          <div
            className={`${codeBoxClass} ${
              cells.leftTone === "delete" ? "text-red-100/95" : "text-[var(--gb-fg)]/90"
            }`}
          >
            {!cells.isLeftHatched && (
              <TokenizedLine
                text={cells.leftText}
                tokens={cells.leftTokens}
                tone={cells.leftTone}
                wrapLines={wrapLines}
              />
            )}
          </div>
        </button>
      </div>

      {/* Right Pane (New / Added) */}
      <div
        style={cells.isRightHatched ? HATCH_PATTERN_STYLE : undefined}
        className={`group/pane relative flex min-w-0 items-stretch hover:bg-white/[0.03] ${rightRowBg}`}
      >
        {!cells.isRightHatched && rightAnchorLine !== null && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onStartInlineThread?.(rightAnchorLine);
            }}
            data-testid="inline-thread-trigger"
            aria-label={`L${rightAnchorLine} でインラインレビューを開始`}
            title="この行で AI 質問・音声レビューを開始 (+)"
            className="absolute top-0.5 left-1 z-10 flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--gb-primary)] text-white opacity-0 shadow-sm transition-opacity hover:brightness-110 focus:opacity-100 focus-visible:opacity-100 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
          >
            <MessageSquarePlus className="h-3 w-3" />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => onSelectLine(e, rightAnchorLine)}
          className="flex min-w-0 flex-1 items-start text-left outline-none"
        >
          <span
            className={`w-11 shrink-0 select-none pr-2 text-right text-[11px] tabular-nums ${
              cells.rightTone === "insert" ? "text-emerald-300/75" : "text-[var(--gb-muted)]/75"
            }`}
          >
            {cells.rightLineNo ?? ""}
          </span>
          <span
            className={`w-4 shrink-0 select-none text-center text-[11px] ${
              cells.rightTone === "insert" && !cells.isRightHatched
                ? "text-emerald-400"
                : "text-transparent"
            }`}
          >
            {cells.rightTone === "insert" && !cells.isRightHatched ? "+" : " "}
          </span>
          <div
            className={`${codeBoxClass} ${
              cells.rightTone === "insert" ? "text-emerald-100/95" : "text-[var(--gb-fg)]/90"
            }`}
          >
            {!cells.isRightHatched && (
              <TokenizedLine
                text={cells.rightText}
                tokens={cells.rightTokens}
                tone={cells.rightTone}
                wrapLines={wrapLines}
              />
            )}
          </div>
        </button>
      </div>
    </div>
  );
});

interface UnifiedDiffRowViewProps {
  side: "context" | "delete" | "insert";
  lineNoOld: number | null;
  lineNoNew: number | null;
  marker: " " | "-" | "+";
  text: string;
  tokens: readonly TokenSpan[];
  isSelected: boolean;
  isHighlighted?: boolean;
  showHighlightedBadge?: boolean;
  onSelectLine: (e: MouseEvent, lineNo: number | null) => void;
  onStartInlineThread?: (lineNo: number) => void;
  wrapLines?: boolean;
}

/**
 * Renders a single Unified Diff row with old/new line numbers, +/- marker,
 * and a hover/focus-visible inline review trigger.
 */
export const UnifiedDiffRowView = memo(function UnifiedDiffRowView({
  side,
  lineNoOld,
  lineNoNew,
  marker,
  text,
  tokens,
  isSelected,
  isHighlighted = false,
  showHighlightedBadge = false,
  onSelectLine,
  onStartInlineThread,
  wrapLines = false,
}: UnifiedDiffRowViewProps) {
  const rowBg =
    side === "delete"
      ? "bg-red-500/14"
      : side === "insert"
        ? "bg-emerald-500/14"
        : "bg-transparent";

  const markerColor =
    side === "delete"
      ? "text-red-400"
      : side === "insert"
        ? "text-emerald-400"
        : "text-transparent";

  const textColor =
    side === "delete"
      ? "text-red-100/95"
      : side === "insert"
        ? "text-emerald-100/95"
        : "text-[var(--gb-fg)]/90";

  const targetLine = side === "delete" ? (lineNoOld ?? lineNoNew) : (lineNoNew ?? lineNoOld);
  const heightClass = wrapLines ? "min-h-[22px]" : "h-[22px]";
  const codeBoxClass = wrapLines
    ? "min-w-0 flex-1 break-words pr-3"
    : "min-w-0 flex-1 overflow-x-auto overflow-y-hidden pr-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  return (
    <div
      data-unified-side={side}
      data-highlighted={isHighlighted ? "true" : undefined}
      className={`group/pane relative flex ${heightClass} w-full min-w-0 items-stretch font-mono text-[12px] leading-[22px] hover:bg-white/[0.03] ${rowBg} ${
        isHighlighted
          ? "border-l-2 border-l-cyan-400 bg-cyan-500/10 ring-1 ring-inset ring-cyan-400/80"
          : isSelected
            ? "border-l-2 border-l-[var(--gb-primary)] ring-1 ring-inset ring-[var(--gb-primary)]/70"
            : ""
      }`}
    >
      {showHighlightedBadge && (
        <span
          data-testid="highlighted-anchor-badge"
          className="pointer-events-none absolute top-0.5 right-2 z-20 inline-flex items-center gap-1 rounded-full border border-cyan-400/60 bg-cyan-950/95 px-2 py-0.5 font-sans text-[10px] font-semibold leading-none text-cyan-300 shadow-sm"
        >
          <Crosshair className="h-2.5 w-2.5" />
          <span>指差し確認中</span>
        </span>
      )}
      {targetLine !== null && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onStartInlineThread?.(targetLine);
          }}
          data-testid="inline-thread-trigger"
          aria-label={`L${targetLine} でインラインレビューを開始`}
          title="この行で AI 質問・音声レビューを開始 (+)"
          className="absolute top-0.5 left-1 z-10 flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--gb-primary)] text-white opacity-0 shadow-sm transition-opacity hover:brightness-110 focus:opacity-100 focus-visible:opacity-100 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
        >
          <MessageSquarePlus className="h-3 w-3" />
        </button>
      )}
      <button
        type="button"
        onClick={(e) => onSelectLine(e, targetLine)}
        className="flex min-w-0 flex-1 items-start text-left outline-none"
      >
        <span className="w-11 shrink-0 select-none pr-2 text-right text-[11px] text-[var(--gb-muted)]/75 tabular-nums">
          {lineNoOld ?? ""}
        </span>
        <span className="w-11 shrink-0 select-none border-r border-[var(--gb-border)]/60 pr-2 text-right text-[11px] text-[var(--gb-muted)]/75 tabular-nums">
          {lineNoNew ?? ""}
        </span>
        <span className={`w-5 shrink-0 select-none text-center text-[11px] ${markerColor}`}>
          {marker}
        </span>
        <div className={`${codeBoxClass} ${textColor}`}>
          <TokenizedLine
            text={text}
            tokens={tokens}
            tone={side === "delete" ? "delete" : side === "insert" ? "insert" : "neutral"}
            wrapLines={wrapLines}
          />
        </div>
      </button>
    </div>
  );
});
