import { Crosshair, MessageSquarePlus } from "lucide-react";
import { type CSSProperties, type MouseEvent, memo } from "react";
import type { SplitDiffRow, TokenSpan } from "../../generated/bindings";
import { type DiffSelectionMode, type DiffSelectionSide, getSplitRowCells } from "./diffModel";

const HATCH_BACKGROUND_IMAGE =
  "repeating-linear-gradient(-45deg, rgba(139, 148, 158, 0.1) 0px, rgba(139, 148, 158, 0.1) 1px, transparent 1px, transparent 6px)";

const HATCH_PATTERN_STYLE: CSSProperties = {
  backgroundColor: "#11141c",
  backgroundImage: HATCH_BACKGROUND_IMAGE,
};

const HATCH_FOCUS_STYLE: CSSProperties = {
  backgroundImage: HATCH_BACKGROUND_IMAGE,
};

function resolveEffectiveSelectionMode(
  selectionMode: DiffSelectionMode | undefined,
  isSelected: boolean,
): DiffSelectionMode {
  if (selectionMode !== undefined) return selectionMode;
  return isSelected ? "focus" : "none";
}

interface SelectionVisualClasses {
  gutterClass: string;
  surfaceBgClass: string;
  borderClass: string;
}

function getSelectionVisualClasses(params: {
  mode: DiffSelectionMode;
  isStart: boolean;
  isEnd: boolean;
  isHighlighted: boolean;
  tone: "neutral" | "delete" | "insert";
  isHatched: boolean;
  applyBorder: boolean;
}): SelectionVisualClasses {
  const { mode, isStart, isEnd, isHighlighted, tone, isHatched, applyBorder } = params;

  const gutterClass =
    mode === "range"
      ? "bg-amber-400/35 text-amber-50 font-semibold"
      : mode === "focus"
        ? "bg-yellow-300/20 text-yellow-100"
        : tone === "delete"
          ? "text-red-300/75"
          : tone === "insert"
            ? "text-emerald-300/75"
            : "text-[var(--gb-muted)]/75";

  // Keep insert (green) and delete (red) backgrounds vivid even when focused or range-selected.
  let surfaceBgClass = "bg-transparent";
  if (tone === "delete") {
    surfaceBgClass = "bg-red-500/18";
  } else if (tone === "insert") {
    surfaceBgClass = "bg-emerald-500/18";
  } else if (isHatched) {
    surfaceBgClass = mode === "focus" ? "bg-yellow-300/[0.08]" : "";
  } else if (mode === "range") {
    surfaceBgClass = "bg-amber-400/18";
  } else if (mode === "focus") {
    surfaceBgClass = "bg-yellow-300/[0.08]";
  } else if (isHighlighted) {
    surfaceBgClass = "bg-cyan-500/[0.06]";
  }

  let borderClass = "";
  if (applyBorder) {
    if (isHighlighted) {
      borderClass = "border-l-2 border-l-cyan-400 ring-1 ring-inset ring-cyan-400/80";
    } else if (mode === "range") {
      borderClass = [
        "border-l-[3px] border-l-amber-400 ring-1 ring-inset ring-amber-400/55",
        isStart ? "border-t border-t-amber-400/85" : "",
        isEnd ? "border-b border-b-amber-400/85" : "",
      ]
        .filter(Boolean)
        .join(" ");
    } else if (mode === "focus") {
      borderClass = "border-l-[3px] border-l-yellow-300/90 ring-1 ring-inset ring-yellow-300/60";
    }
  }

  return { gutterClass, surfaceBgClass, borderClass };
}

interface RangeActionBadgeProps {
  label: string;
  onClick: () => void;
}

function RangeSelectionActionButton({ label, onClick }: RangeActionBadgeProps) {
  return (
    <button
      type="button"
      data-testid="range-selection-action-btn"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="absolute top-0.5 right-2 z-20 inline-flex h-[18px] items-center gap-1 rounded border border-amber-400/75 bg-amber-950/95 px-2 font-sans text-[10px] font-semibold leading-none text-amber-100 shadow-sm transition-colors hover:border-amber-300 hover:bg-amber-900"
      title={`${label}（選択範囲でインラインウィンドウを開く）`}
    >
      <MessageSquarePlus className="h-2.5 w-2.5 text-amber-300" />
      <span>{label}</span>
    </button>
  );
}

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

interface SplitDiffPaneProps {
  side: DiffSelectionSide;
  lineNo: number | null;
  anchorLine: number | null;
  text: string;
  tokens: readonly TokenSpan[];
  tone: "neutral" | "delete" | "insert";
  isHatched: boolean;
  paneMode: DiffSelectionMode;
  isSelectionStart: boolean;
  isSelectionEnd: boolean;
  isHighlighted: boolean;
  applyPaneBorder: boolean;
  wrapLines: boolean;
  codeBoxClass: string;
  rangeActionLabel?: string;
  onRangeActionClick?: () => void;
  onSelectLine: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onStartInlineThread?: (lineNo: number, side?: DiffSelectionSide) => void;
  onLineGutterMouseDown?: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onPlusDragStart?: (e: MouseEvent, lineNo: number, side?: DiffSelectionSide) => void;
  onRowMouseEnter?: (lineNo: number | null, side?: DiffSelectionSide) => void;
}

function SplitDiffPane({
  side,
  lineNo,
  anchorLine,
  text,
  tokens,
  tone,
  isHatched,
  paneMode,
  isSelectionStart,
  isSelectionEnd,
  isHighlighted,
  applyPaneBorder,
  wrapLines,
  codeBoxClass,
  rangeActionLabel,
  onRangeActionClick,
  onSelectLine,
  onStartInlineThread,
  onLineGutterMouseDown,
  onPlusDragStart,
  onRowMouseEnter,
}: SplitDiffPaneProps) {
  const visual = getSelectionVisualClasses({
    mode: paneMode,
    isStart: isSelectionStart,
    isEnd: isSelectionEnd,
    isHighlighted: false,
    tone,
    isHatched,
    applyBorder: applyPaneBorder && !isHighlighted,
  });

  const hatchStyle = isHatched
    ? paneMode === "focus"
      ? HATCH_FOCUS_STYLE
      : HATCH_PATTERN_STYLE
    : undefined;

  const markerChar =
    tone === "delete" && !isHatched ? "-" : tone === "insert" && !isHatched ? "+" : " ";
  const markerColor =
    tone === "delete" && !isHatched
      ? "text-red-400"
      : tone === "insert" && !isHatched
        ? "text-emerald-400"
        : "text-transparent";
  const textColor =
    tone === "delete"
      ? "text-red-100/95"
      : tone === "insert"
        ? "text-emerald-100/95"
        : "text-[var(--gb-fg)]/90";

  const showRangeAction =
    paneMode === "range" &&
    isSelectionEnd &&
    Boolean(rangeActionLabel) &&
    Boolean(onRangeActionClick);

  return (
    <div
      data-pane-side={side}
      style={hatchStyle}
      className={`group/pane relative flex min-w-0 items-stretch hover:bg-white/[0.03] ${
        side === "left" ? "border-r border-[var(--gb-border)]/70" : ""
      } ${visual.surfaceBgClass} ${visual.borderClass}`}
    >
      {showRangeAction && rangeActionLabel && onRangeActionClick && (
        <RangeSelectionActionButton label={rangeActionLabel} onClick={onRangeActionClick} />
      )}
      {!isHatched && anchorLine !== null && (
        <button
          type="button"
          onMouseEnter={() => onRowMouseEnter?.(anchorLine, side)}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            onPlusDragStart?.(e, anchorLine, side);
          }}
          onClick={(e) => {
            e.stopPropagation();
            onStartInlineThread?.(anchorLine, side);
          }}
          data-testid="inline-thread-trigger"
          aria-label={`L${anchorLine} でインラインレビューを開始`}
          title="クリックでコメント / ドラッグで複数行を選択 (+)"
          className="absolute top-0.5 left-1 z-10 flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--gb-primary)] text-white opacity-0 shadow-sm transition-opacity hover:brightness-110 focus:opacity-100 focus-visible:opacity-100 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
        >
          <MessageSquarePlus className="h-3 w-3" />
        </button>
      )}
      <button
        type="button"
        onMouseEnter={() => onRowMouseEnter?.(anchorLine, side)}
        onMouseDown={(e) => {
          if (e.button !== 0 || anchorLine === null) return;
          if (e.shiftKey) {
            e.preventDefault();
            return;
          }
          const target = e.target as HTMLElement | null;
          if (!target?.closest("[data-line-gutter]")) return;
          e.preventDefault();
          onLineGutterMouseDown?.(e, anchorLine, side);
        }}
        onClick={(e) => onSelectLine(e, anchorLine, side)}
        className="flex min-w-0 flex-1 items-start text-left outline-none"
      >
        <span
          data-line-gutter="true"
          className={`w-11 shrink-0 cursor-ns-resize select-none pr-2 text-right text-[11px] tabular-nums transition-colors ${visual.gutterClass}`}
        >
          {lineNo ?? ""}
        </span>
        <span className={`w-4 shrink-0 select-none text-center text-[11px] ${markerColor}`}>
          {markerChar}
        </span>
        <div className={`${codeBoxClass} ${textColor}`}>
          {!isHatched && (
            <TokenizedLine text={text} tokens={tokens} tone={tone} wrapLines={wrapLines} />
          )}
        </div>
      </button>
    </div>
  );
}

interface SplitDiffRowViewProps {
  row: SplitDiffRow;
  isSelected: boolean;
  selectionMode?: DiffSelectionMode;
  selectionSide?: DiffSelectionSide;
  isSelectionStart?: boolean;
  isSelectionEnd?: boolean;
  isHighlighted?: boolean;
  showHighlightedBadge?: boolean;
  rangeActionLabel?: string;
  onRangeActionClick?: () => void;
  onSelectLine: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onStartInlineThread?: (lineNo: number, side?: DiffSelectionSide) => void;
  onLineGutterMouseDown?: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onPlusDragStart?: (e: MouseEvent, lineNo: number, side?: DiffSelectionSide) => void;
  onRowMouseEnter?: (lineNo: number | null, side?: DiffSelectionSide) => void;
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
  selectionMode,
  selectionSide,
  isSelectionStart = false,
  isSelectionEnd = false,
  isHighlighted = false,
  showHighlightedBadge = false,
  rangeActionLabel,
  onRangeActionClick,
  onSelectLine,
  onStartInlineThread,
  onLineGutterMouseDown,
  onPlusDragStart,
  onRowMouseEnter,
  wrapLines = false,
}: SplitDiffRowViewProps) {
  const cells = getSplitRowCells(row);
  const effectiveMode = resolveEffectiveSelectionMode(selectionMode, isSelected);
  const effectiveStart = effectiveMode === "range" ? isSelectionStart : effectiveMode === "focus";
  const effectiveEnd = effectiveMode === "range" ? isSelectionEnd : effectiveMode === "focus";

  const leftPaneMode: DiffSelectionMode = selectionSide === "right" ? "none" : effectiveMode;
  const rightPaneMode: DiffSelectionMode = selectionSide === "left" ? "none" : effectiveMode;

  const useRowBorder = selectionSide === undefined;
  const rowHighlightClasses = isHighlighted
    ? "bg-cyan-500/[0.06] ring-1 ring-inset ring-cyan-400/80 border-l-2 border-l-cyan-400"
    : useRowBorder
      ? getSelectionVisualClasses({
          mode: effectiveMode,
          isStart: effectiveStart,
          isEnd: effectiveEnd,
          isHighlighted: false,
          tone: "neutral",
          isHatched: false,
          applyBorder: true,
        }).borderClass
      : "";

  const heightClass = wrapLines ? "min-h-[22px]" : "h-[22px]";
  const codeBoxClass = wrapLines
    ? "min-w-0 flex-1 break-words pr-2"
    : "min-w-0 flex-1 overflow-x-auto overflow-y-hidden pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  const leftAnchorLine = cells.isLeftHatched ? null : cells.leftLineNo;
  const rightAnchorLine = cells.isRightHatched ? null : cells.rightLineNo;
  const showRangeActionOnLeft = selectionSide === "left";

  return (
    <div
      className={`relative grid ${heightClass} grid-cols-2 font-mono text-[12px] leading-[22px] ${rowHighlightClasses}`}
      data-row-kind={row.kind}
      data-selection-mode={effectiveMode}
      data-selection-side={selectionSide}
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

      <SplitDiffPane
        side="left"
        lineNo={cells.leftLineNo}
        anchorLine={leftAnchorLine}
        text={cells.leftText}
        tokens={cells.leftTokens}
        tone={cells.leftTone}
        isHatched={cells.isLeftHatched}
        paneMode={leftPaneMode}
        isSelectionStart={effectiveStart}
        isSelectionEnd={effectiveEnd}
        isHighlighted={isHighlighted}
        applyPaneBorder={!useRowBorder && selectionSide === "left"}
        wrapLines={wrapLines}
        codeBoxClass={codeBoxClass}
        rangeActionLabel={showRangeActionOnLeft ? rangeActionLabel : undefined}
        onRangeActionClick={showRangeActionOnLeft ? onRangeActionClick : undefined}
        onSelectLine={onSelectLine}
        onStartInlineThread={onStartInlineThread}
        onLineGutterMouseDown={onLineGutterMouseDown}
        onPlusDragStart={onPlusDragStart}
        onRowMouseEnter={onRowMouseEnter}
      />

      <SplitDiffPane
        side="right"
        lineNo={cells.rightLineNo}
        anchorLine={rightAnchorLine}
        text={cells.rightText}
        tokens={cells.rightTokens}
        tone={cells.rightTone}
        isHatched={cells.isRightHatched}
        paneMode={rightPaneMode}
        isSelectionStart={effectiveStart}
        isSelectionEnd={effectiveEnd}
        isHighlighted={isHighlighted}
        applyPaneBorder={!useRowBorder && selectionSide === "right"}
        wrapLines={wrapLines}
        codeBoxClass={codeBoxClass}
        rangeActionLabel={!showRangeActionOnLeft ? rangeActionLabel : undefined}
        onRangeActionClick={!showRangeActionOnLeft ? onRangeActionClick : undefined}
        onSelectLine={onSelectLine}
        onStartInlineThread={onStartInlineThread}
        onLineGutterMouseDown={onLineGutterMouseDown}
        onPlusDragStart={onPlusDragStart}
        onRowMouseEnter={onRowMouseEnter}
      />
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
  selectionMode?: DiffSelectionMode;
  selectionSide?: DiffSelectionSide;
  isSelectionStart?: boolean;
  isSelectionEnd?: boolean;
  isHighlighted?: boolean;
  showHighlightedBadge?: boolean;
  rangeActionLabel?: string;
  onRangeActionClick?: () => void;
  onSelectLine: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onStartInlineThread?: (lineNo: number, side?: DiffSelectionSide) => void;
  onLineGutterMouseDown?: (e: MouseEvent, lineNo: number | null, side?: DiffSelectionSide) => void;
  onPlusDragStart?: (e: MouseEvent, lineNo: number, side?: DiffSelectionSide) => void;
  onRowMouseEnter?: (lineNo: number | null, side?: DiffSelectionSide) => void;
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
  selectionMode,
  selectionSide,
  isSelectionStart = false,
  isSelectionEnd = false,
  isHighlighted = false,
  showHighlightedBadge = false,
  rangeActionLabel,
  onRangeActionClick,
  onSelectLine,
  onStartInlineThread,
  onLineGutterMouseDown,
  onPlusDragStart,
  onRowMouseEnter,
  wrapLines = false,
}: UnifiedDiffRowViewProps) {
  const effectiveMode = resolveEffectiveSelectionMode(selectionMode, isSelected);
  const effectiveStart = effectiveMode === "range" ? isSelectionStart : effectiveMode === "focus";
  const effectiveEnd = effectiveMode === "range" ? isSelectionEnd : effectiveMode === "focus";

  const rowTone: "neutral" | "delete" | "insert" =
    side === "delete" ? "delete" : side === "insert" ? "insert" : "neutral";
  const defaultRowSide: DiffSelectionSide = side === "delete" ? "left" : "right";
  const resolvedSide: DiffSelectionSide =
    side === "context" ? (selectionSide ?? "right") : defaultRowSide;
  const targetLine = resolvedSide === "left" ? (lineNoOld ?? lineNoNew) : (lineNoNew ?? lineNoOld);

  const visual = getSelectionVisualClasses({
    mode: effectiveMode,
    isStart: effectiveStart,
    isEnd: effectiveEnd,
    isHighlighted,
    tone: rowTone,
    isHatched: false,
    applyBorder: true,
  });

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

  const heightClass = wrapLines ? "min-h-[22px]" : "h-[22px]";
  const codeBoxClass = wrapLines
    ? "min-w-0 flex-1 break-words pr-3"
    : "min-w-0 flex-1 overflow-x-auto overflow-y-hidden pr-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  const showRangeAction =
    effectiveMode === "range" &&
    effectiveEnd &&
    Boolean(rangeActionLabel) &&
    Boolean(onRangeActionClick);

  return (
    <div
      data-unified-side={side}
      data-selection-mode={effectiveMode}
      data-selection-side={resolvedSide}
      data-highlighted={isHighlighted ? "true" : undefined}
      className={`group/pane relative flex ${heightClass} w-full min-w-0 items-stretch font-mono text-[12px] leading-[22px] hover:bg-white/[0.03] ${visual.surfaceBgClass} ${visual.borderClass}`}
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
      {showRangeAction && rangeActionLabel && onRangeActionClick && (
        <RangeSelectionActionButton label={rangeActionLabel} onClick={onRangeActionClick} />
      )}
      {targetLine !== null && (
        <button
          type="button"
          onMouseEnter={() => onRowMouseEnter?.(targetLine, resolvedSide)}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            onPlusDragStart?.(e, targetLine, resolvedSide);
          }}
          onClick={(e) => {
            e.stopPropagation();
            onStartInlineThread?.(targetLine, resolvedSide);
          }}
          data-testid="inline-thread-trigger"
          aria-label={`L${targetLine} でインラインレビューを開始`}
          title="クリックでコメント / ドラッグで複数行を選択 (+)"
          className="absolute top-0.5 left-1 z-10 flex h-[18px] w-[18px] items-center justify-center rounded bg-[var(--gb-primary)] text-white opacity-0 shadow-sm transition-opacity hover:brightness-110 focus:opacity-100 focus-visible:opacity-100 group-hover/pane:opacity-100 group-focus-within/pane:opacity-100"
        >
          <MessageSquarePlus className="h-3 w-3" />
        </button>
      )}
      <button
        type="button"
        onMouseEnter={() => onRowMouseEnter?.(targetLine, resolvedSide)}
        onMouseDown={(e) => {
          if (e.button !== 0 || targetLine === null) return;
          if (e.shiftKey) {
            e.preventDefault();
            return;
          }
          const target = e.target as HTMLElement | null;
          if (!target?.closest("[data-line-gutter]")) return;
          e.preventDefault();
          onLineGutterMouseDown?.(e, targetLine, resolvedSide);
        }}
        onClick={(e) => onSelectLine(e, targetLine, resolvedSide)}
        className="flex min-w-0 flex-1 items-start text-left outline-none"
      >
        <span
          data-line-gutter="true"
          className={`w-11 shrink-0 cursor-ns-resize select-none pr-2 text-right text-[11px] tabular-nums transition-colors ${visual.gutterClass}`}
        >
          {lineNoOld ?? ""}
        </span>
        <span
          data-line-gutter="true"
          className={`w-11 shrink-0 cursor-ns-resize select-none border-r border-[var(--gb-border)]/60 pr-2 text-right text-[11px] tabular-nums transition-colors ${visual.gutterClass}`}
        >
          {lineNoNew ?? ""}
        </span>
        <span className={`w-5 shrink-0 select-none text-center text-[11px] ${markerColor}`}>
          {marker}
        </span>
        <div className={`${codeBoxClass} ${textColor}`}>
          <TokenizedLine text={text} tokens={tokens} tone={rowTone} wrapLines={wrapLines} />
        </div>
      </button>
    </div>
  );
});
