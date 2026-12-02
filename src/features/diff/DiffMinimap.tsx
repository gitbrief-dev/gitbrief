import { type PointerEvent, useRef } from "react";
import type { MinimapBar } from "./diffModel";

interface DiffMinimapProps {
  bars: readonly MinimapBar[];
  viewportBand: { topPct: number; heightPct: number };
  totalRows: number;
  onJumpRatio: (ratio: number) => void;
}

/**
 * Interactive right-edge vertical change minimap with real-time viewport frame
 * and click/drag scrubbing across the module diff stream.
 */
export function DiffMinimap({ bars, viewportBand, totalRows, onJumpRatio }: DiffMinimapProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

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
      aria-valuenow={Math.round((viewportBand.topPct / 100) * Math.max(1, totalRows))}
      onPointerDown={(e) => {
        draggingRef.current = true;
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
        const currentRatio = viewportBand.topPct / 100;
        if (e.key === "ArrowDown" || e.key === "PageDown") {
          e.preventDefault();
          onJumpRatio(Math.min(1, currentRatio + 0.05));
        } else if (e.key === "ArrowUp" || e.key === "PageUp") {
          e.preventDefault();
          onJumpRatio(Math.max(0, currentRatio - 0.05));
        }
      }}
      className="relative h-full w-5 shrink-0 cursor-pointer select-none border-l border-[var(--gb-border)] bg-[#0b0d13] outline-none focus-visible:ring-1 focus-visible:ring-[var(--gb-primary)]"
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
        style={{
          top: `${viewportBand.topPct}%`,
          height: `${viewportBand.heightPct}%`,
        }}
        className="pointer-events-none absolute inset-x-0 rounded-[2px] border border-[var(--gb-fg)]/50 bg-[var(--gb-fg)]/10 transition-[top,height] duration-75"
      />
    </div>
  );
}
