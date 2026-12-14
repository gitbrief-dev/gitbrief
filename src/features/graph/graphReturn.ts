import { type RefObject, useLayoutEffect, useState } from "react";
import type { GraphRangeSelection, TreeOrientation } from "./types";

interface Position {
  orientation: TreeOrientation;
  left: number;
  top: number;
  anchor?: { x: number; y: number };
}

/** Only the active repository's reading position survives a trip to Diff. */
export interface GraphReturnState {
  repoPath: string;
  selectedCommitOid: string | null;
  rangeSelection: GraphRangeSelection | null;
  searchQuery: string;
  limit: number;
  compareMode: boolean;
  /** The child writes the final coordinates here just before its DOM is detached. */
  viewport: RefObject<Position | null>;
}

/** Capture offsets before the scroll element is detached. Follow the selected
 * node if fetching the history again moved it within the layout. */
export function useGraphViewport(
  ref: RefObject<HTMLDivElement | null>,
  orientation: TreeOrientation,
  viewport: GraphReturnState["viewport"] | undefined,
  selected: { x: number; y: number } | undefined,
  stickyWidth = 0,
  stickyHeight = 0,
) {
  const [initial] = useState(() => {
    const saved = viewport?.current;
    if (saved?.orientation !== orientation) return null;
    const dx = saved.anchor && selected ? selected.x - saved.anchor.x : 0;
    const dy = saved.anchor && selected ? selected.y - saved.anchor.y : 0;
    return {
      left: Math.max(0, saved.left + dx),
      top: Math.max(0, saved.top + dy),
      x: selected?.x,
      y: selected?.y,
    };
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !initial) return;
    // A smaller window can put the restored selection outside the visible graph.
    function visible(offset: number, point: number | undefined, extent: number) {
      if (point === undefined || (point - offset >= 16 && point - offset <= extent - 16))
        return offset;
      return Math.max(0, point - extent / 2);
    }
    el.scrollLeft = visible(initial.left, initial.x, el.clientWidth - stickyWidth);
    el.scrollTop = visible(initial.top, initial.y, el.clientHeight - stickyHeight);
  }, [ref, initial, stickyWidth, stickyHeight]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !viewport) return;
    return () => {
      viewport.current = {
        orientation,
        left: el.scrollLeft,
        top: el.scrollTop,
        anchor: selected && { x: selected.x, y: selected.y },
      };
    };
  }, [ref, orientation, viewport, selected]);
  return initial;
}
