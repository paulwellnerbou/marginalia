import { memo, type ReactNode, useEffect, useState } from 'react';
import {
  nextPresence,
  type PresencePhase,
  type PresenceRow,
  settlePresence,
  staticRows,
} from './rowPresence.js';

/** Matches the `ic-list-row-*` and `ic-column-card-*` animations in app.css. */
export const ROW_PRESENCE_MS = 280;

const MAX_ANIMATED_ROWS = 4;

/** How long to wait for a paint that a hidden tab may never do. */
const FIRST_PAINT_TIMEOUT_MS = 1000;

export interface RowPresenceOptions {
  /**
   * Change this, in the same render as the list, to swap the list without
   * animating — see `animate` in rowPresence.ts.
   */
  resetToken: unknown;
  instantKey?: string | null;
  /** See `maxAnimated` in rowPresence.ts. */
  maxAnimated?: number;
}

/**
 * Keep rows that left `items` rendered until their exit animation has run,
 * and mark arrivals while theirs runs.
 *
 * Derived during render rather than in an effect: a leaving row has to stay
 * in the very commit that drops it from `items`, or React unmounts its card
 * and the ghost would be a fresh mount with none of the card's state.
 */
export function useRowPresence<T extends { id: string }>(
  items: readonly T[],
  { resetToken, instantKey = null, maxAnimated = MAX_ANIMATED_ROWS }: RowPresenceOptions,
): readonly PresenceRow<T>[] {
  const [state, setState] = useState(() => ({
    items,
    resetToken,
    rows: staticRows(items) as readonly PresenceRow<T>[],
  }));

  let rows = state.rows;
  if (state.items !== items || state.resetToken !== resetToken) {
    rows = nextPresence({
      prev: state.rows,
      items,
      now: performance.now(),
      // Stamped at the first paint, below.
      duration: Number.POSITIVE_INFINITY,
      animate: state.resetToken === resetToken && !prefersReducedMotion(),
      maxAnimated,
      instantKey,
    });
    setState({ items, resetToken, rows });
  }

  // A timer, not `animationend`: a hidden tab or a frozen compositor never
  // finishes the animation, and a ghost must not outstay it.
  useEffect(() => {
    if (!rows.some((row) => row.phase !== null)) return;
    let timer = 0;
    // Deadlines count from the first frame, as the animations do: a slow
    // render would otherwise use them up before anything is on screen. Written
    // in place because a state update would render every card again for it.
    const start = () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      const now = performance.now();
      let next = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        if (row.phase === null) continue;
        if (row.until === Number.POSITIVE_INFINITY) row.until = now + ROW_PRESENCE_MS;
        next = Math.min(next, row.until);
      }
      timer = window.setTimeout(
        () =>
          setState((s) => {
            const settled = settlePresence(s.rows, performance.now());
            return settled === s.rows ? s : { ...s, rows: settled };
          }),
        Math.max(0, next - now) + 16,
      );
    };
    const frame = window.requestAnimationFrame(start);
    timer = window.setTimeout(start, FIRST_PAINT_TIMEOUT_MS);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [rows]);

  return rows;
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * The wrapper a presence row animates. The clip sits around `children`, so
 * whatever is measured inside keeps its full height throughout.
 */
export function PresenceRowFrame({
  phase,
  children,
}: {
  phase: PresencePhase;
  children: ReactNode;
}) {
  return (
    <div className="ic-list-presence" data-presence={phase ?? undefined} inert={phase === 'exit'}>
      <div className="ic-list-presence-clip">
        <FreezeWhileLeaving leaving={phase === 'exit'}>{children}</FreezeWhileLeaving>
      </div>
    </div>
  );
}

/**
 * The wrapper for something that floats over the page rather than in a list:
 * it adds no box of its own, and the stylesheet animates its child.
 */
export function PresenceOverlay({
  phase,
  children,
}: {
  phase: PresencePhase;
  children: ReactNode;
}) {
  const leaving = phase === 'exit';
  return (
    <div className="presence-overlay" data-presence={phase ?? undefined} inert={leaving}>
      <FreezeWhileLeaving leaving={leaving}>{children}</FreezeWhileLeaving>
    </div>
  );
}

/**
 * Holds a leaving row's last rendering. The thread behind it may already be
 * deleted or filtered away, and re-rendering it from what is left — an
 * expanded card whose collapse entry went with the thread, a resolved badge
 * — would change its height mid-animation.
 */
export const FreezeWhileLeaving = memo(
  function FreezeWhileLeaving({ children }: { children: ReactNode; leaving: boolean }) {
    return children;
  },
  (_prev, next) => next.leaving,
);
