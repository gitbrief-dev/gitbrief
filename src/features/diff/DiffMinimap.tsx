import { forwardRef, memo, type PointerEvent, useImperativeHandle, useRef } from "react";
import type { MinimapBar, ViewportBand } from "./diffModel";

const MIN_VIEWPORT_FRAME_PX = 6;
const DEFAULT_VIEWPORT_BAND: ViewportBand = { topPct: 0, heightPct: 100 };

export interface DiffMinimapHandle {
  /** Updates the active viewport frame directly in DOM without triggering React re-renders. */
  setViewportBand: (band: ViewportBand) => void;
}

interface DiffMinimapProps {
  bars: readonly MinimapBar[];
  viewportBand?: ViewportBand;
  totalRows: number;
  onJumpRatio: (ratio: number) => void;
}

/**
 * Interactive right-edge vertical change minimap with real-time viewport frame
 * and click/drag scrubbing across the module diff stream.
 */
export const DiffMinimap = memo(
  forwardRef<DiffMinimapHandle, DiffMinimapProps>(function DiffMinimap(
    { bars, viewportBand = DEFAULT_VIEWPORT_BAND, totalRows, onJumpRatio },
    ref,
  ) {
    const trackRef = useRef<HTMLDivElement>(null);
    const frameRef = useRef<HTMLDivElement>(null);
    const draggingRef = useRef(false);
    const hasImperativeBandRef = useRef(false);
    const currentBandRef = useRef<ViewportBand>(viewportBand);
    const totalRowsRef = useRef(totalRows);
    totalRowsRef.current = totalRows;

    const effectiveBand = hasImperativeBandRef.current ? currentBandRef.current : viewportBand;
    if (!hasImperativeBandRef.current) {
      currentBandRef.current = viewportBand;
    }

    useImperativeHandle(
      ref,
      () => ({
        setViewportBand(nextBand: ViewportBand) {
          hasImperativeBandRef.current = true;
          currentBandRef.current = nextBand;
          const frameEl = frameRef.current;
          const trackEl = trackRef.current;
          const trackHeight = trackEl?.clientHeight ?? 0;
          const minHeightPct =
            trackHeight > 0 ? Math.min(100, (MIN_VIEWPORT_FRAME_PX / trackHeight) * 100) : 0;
          const effectiveHeightPct = Math.max(nextBand.heightPct, minHeightPct);
          const clampedTopPct = Math.max(
            0,
            Math.min(Math.max(0, 100 - effectiveHeightPct), nextBand.topPct),
          );
          if (frameEl) {
            frameEl.style.top = `${clampedTopPct}%`;
            frameEl.style.height = `${nextBand.heightPct}%`;
          }
          if (trackEl) {
            const safeRows = Math.max(1, totalRowsRef.current);
            trackEl.setAttribute(
              "aria-valuenow",
              String(Math.round((nextBand.topPct / 100) * safeRows)),
            );
          }
        },
      }),
      [],
    );

    const emitRatioFromEvent = (e: PointerEvent<HTMLDivElement>) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      onJumpRatio(ratio);
    };

    return (
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="変更ミニマップ"
        aria-valuemin={0}
        aria-valuemax={Math.max(1, totalRows)}
        aria-valuenow={Math.round((effectiveBand.topPct / 100) * Math.max(1, totalRows))}
        onPointerDown={(e) => {
          e.preventDefault();
          draggingRef.current = true;
          if (typeof window !== "undefined") {
            const sel = window.getSelection?.();
            if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
              sel.removeAllRanges();
            }
          }
          e.currentTarget.setPointerCapture(e.pointerId);
          emitRatioFromEvent(e);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          emitRatioFromEvent(e);
        }}
        onPointerUp={(e) => {
          draggingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
        onKeyDown={(e) => {
          const band = currentBandRef.current;
          const currentCenterRatio = Math.max(
            0,
            Math.min(1, (band.topPct + band.heightPct / 2) / 100),
          );
          if (e.key === "ArrowDown" || e.key === "PageDown") {
            e.preventDefault();
            onJumpRatio(Math.min(1, currentCenterRatio + 0.05));
          } else if (e.key === "ArrowUp" || e.key === "PageUp") {
            e.preventDefault();
            onJumpRatio(Math.max(0, currentCenterRatio - 0.05));
          }
        }}
        className="relative h-full w-5 shrink-0 cursor-pointer select-none overflow-hidden border-l border-[var(--gb-border)] bg-[#0b0d13] outline-none focus-visible:ring-1 focus-visible:ring-[var(--gb-primary)]"
        title="クリックまたはドラッグで該当箇所へジャンプ"
      >
        {/* Change & file boundary markers */}
        {bars.map((bar) => {
          if (bar.kind === "file_boundary") {
            return (
              <div
                key={bar.id}
                style={{ top: `${bar.topPct}%` }}
                className="pointer-events-none absolute inset-x-0 h-px bg-[var(--gb-muted)]/45"
              />
            );
          }

          if (bar.kind === "modify") {
            return (
              <div
                key={bar.id}
                style={{ top: `${bar.topPct}%`, height: `${bar.heightPct}%` }}
                className="pointer-events-none absolute inset-x-0.5 flex gap-px"
              >
                <span className="h-full flex-1 rounded-[1px] bg-red-500/85" />
                <span className="h-full flex-1 rounded-[1px] bg-emerald-500/85" />
              </div>
            );
          }

          const barClass =
            bar.kind === "add"
              ? "left-2.5 right-0.5 bg-emerald-500/85"
              : "left-0.5 right-2.5 bg-red-500/85";

          return (
            <div
              key={bar.id}
              style={{ top: `${bar.topPct}%`, height: `${bar.heightPct}%` }}
              className={`pointer-events-none absolute rounded-[1px] ${barClass}`}
            />
          );
        })}

        {/* Active viewport frame */}
        <div
          ref={frameRef}
          data-testid="minimap-viewport-frame"
          style={{
            top: `${effectiveBand.topPct}%`,
            height: `${effectiveBand.heightPct}%`,
            minHeight: `${MIN_VIEWPORT_FRAME_PX}px`,
          }}
          className="pointer-events-none absolute inset-x-0 rounded-[2px] border border-[var(--gb-fg)]/50 bg-[var(--gb-fg)]/10"
        />
      </div>
    );
  }),
);
