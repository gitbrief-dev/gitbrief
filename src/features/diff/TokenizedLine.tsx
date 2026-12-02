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
}

/**
 * Renders a single line of code with optional word-level TokenSpan highlights.
 */
export const TokenizedLine = memo(function TokenizedLine({
  text,
  tokens,
  tone,
}: TokenizedLineProps) {
  if (tokens.length === 0) {
    return <span className="whitespace-pre">{text}</span>;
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
    <span className="whitespace-pre">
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
  onSelectLine: (e: MouseEvent, lineNo: number | null) => void;
}

/**
 * Renders one synchronized left/right Split Diff row with line numbers,
 * changed token highlights, and diagonal hatching on empty opposing cells.
 */
export const SplitDiffRowView = memo(function SplitDiffRowView({
  row,
  isSelected,
  onSelectLine,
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

  const selectionRing = isSelected ? "ring-1 ring-inset ring-[var(--gb-primary)]/70" : "";

  return (
    <div
      className={`grid h-[22px] grid-cols-2 font-mono text-[12px] leading-[22px] ${selectionRing}`}
      data-row-kind={row.kind}
    >
      {/* Left Pane (Old / Deleted) */}
      <button
        type="button"
        onClick={(e) => onSelectLine(e, cells.leftLineNo ?? cells.rightLineNo)}
        style={cells.isLeftHatched ? HATCH_PATTERN_STYLE : undefined}
        className={`flex min-w-0 items-center border-r border-[var(--gb-border)]/70 text-left hover:bg-white/[0.03] ${leftRowBg} ${
          isSelected ? "border-l-2 border-l-[var(--gb-primary)]" : ""
        }`}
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
          className={`min-w-0 flex-1 overflow-hidden text-ellipsis pr-2 ${
            cells.leftTone === "delete" ? "text-red-100/95" : "text-[var(--gb-fg)]/90"
          }`}
        >
          {!cells.isLeftHatched && (
            <TokenizedLine text={cells.leftText} tokens={cells.leftTokens} tone={cells.leftTone} />
          )}
        </div>
      </button>

      {/* Right Pane (New / Added) */}
      <button
        type="button"
        onClick={(e) => onSelectLine(e, cells.rightLineNo ?? cells.leftLineNo)}
        style={cells.isRightHatched ? HATCH_PATTERN_STYLE : undefined}
        className={`flex min-w-0 items-center text-left hover:bg-white/[0.03] ${rightRowBg}`}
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
          className={`min-w-0 flex-1 overflow-hidden text-ellipsis pr-2 ${
            cells.rightTone === "insert" ? "text-emerald-100/95" : "text-[var(--gb-fg)]/90"
          }`}
        >
          {!cells.isRightHatched && (
            <TokenizedLine
              text={cells.rightText}
              tokens={cells.rightTokens}
              tone={cells.rightTone}
            />
          )}
        </div>
      </button>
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
  onSelectLine: (e: MouseEvent, lineNo: number | null) => void;
}

/**
 * Renders a single Unified Diff row with old/new line numbers and +/- marker.
 */
export const UnifiedDiffRowView = memo(function UnifiedDiffRowView({
  side,
  lineNoOld,
  lineNoNew,
  marker,
  text,
  tokens,
  isSelected,
  onSelectLine,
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

  return (
    <button
      type="button"
      onClick={(e) => onSelectLine(e, targetLine)}
      data-unified-side={side}
      className={`flex h-[22px] w-full min-w-0 items-center text-left font-mono text-[12px] leading-[22px] hover:bg-white/[0.03] ${rowBg} ${
        isSelected
          ? "border-l-2 border-l-[var(--gb-primary)] ring-1 ring-inset ring-[var(--gb-primary)]/70"
          : ""
      }`}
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
      <div className={`min-w-0 flex-1 overflow-hidden text-ellipsis pr-3 ${textColor}`}>
        <TokenizedLine
          text={text}
          tokens={tokens}
          tone={side === "delete" ? "delete" : side === "insert" ? "insert" : "neutral"}
        />
      </div>
    </button>
  );
});
