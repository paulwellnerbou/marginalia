import { type RefObject, useLayoutEffect, useRef } from 'react';
import { type CardPlacement, cardVisualTop, isPinned } from './cardPlacement.js';
import { ROW_PRESENCE_MS } from './useRowPresence.js';

type Placements = ReadonlyMap<string, CardPlacement>;

interface Options {
  /** Where this render puts every card, culled and leaving ones included. */
  placements: Placements;
  /** Updated here to `placements` on every commit. */
  committed: RefObject<Placements>;
  /** On a change of this, cards still sliding are put in place at once. */
  resetToken: unknown;
  /** A card that tracks the viewport and so must never lag behind it. */
  excludeId: string;
  cardEls: RefObject<Map<string, HTMLElement>>;
  scrollContainerRef: RefObject<HTMLElement | null>;
}

/**
 * Slide the margin column's cards to their new places when another card
 * arrives or leaves, instead of letting them jump. Every other move is
 * instant, as the text beside the cards moves instantly too.
 *
 * Runs on transforms over the finished layout, so the column's measuring
 * and its sticky stacking never see an in-between position. A CSS transition
 * on `top` would not do: the sticky phases swap a slot's `top` while scrolling
 * in ways that leave the card visually still.
 */
export function useCardGlide({
  placements,
  committed,
  resetToken,
  excludeId,
  cardEls,
  scrollContainerRef,
}: Options): void {
  const baseline = useRef<Placements | null>(null);
  const running = useRef(new WeakMap<Element, Animation>());
  const lastResetToken = useRef(resetToken);

  useLayoutEffect(() => {
    const previous = committed.current;
    committed.current = placements;
    if (lastResetToken.current !== resetToken) {
      lastResetToken.current = resetToken;
      baseline.current = null;
      for (const card of cardEls.current.values()) {
        if (card.parentElement) running.current.get(card.parentElement)?.cancel();
      }
      return;
    }
    if (baseline.current || !hasNewPhase(previous, placements)) return;
    baseline.current = previous;

    // A new card takes several commits to measure, with neighbours in bogus
    // places until it is done. They all flush synchronously, so a microtask
    // sees only the settled layout, still ahead of the paint.
    queueMicrotask(() => {
      const from = baseline.current;
      const scroll = scrollContainerRef.current;
      baseline.current = null;
      if (!from || !scroll) return;

      const scrollTop = scroll.scrollTop;
      const textMoved = [...committed.current].some(([id, to]) => {
        const before = from.get(id)?.anchor ?? null;
        return before !== null && to.anchor !== null && Math.abs(before - to.anchor) > 1;
      });
      const moves: { slot: Element; offset: number }[] = [];
      for (const [id, to] of committed.current) {
        const was = from.get(id);
        const slot = cardEls.current.get(id)?.parentElement;
        if (!was || !slot || id === excludeId) continue;
        if (textMoved && !(isPinned(was, scrollTop) && isPinned(to, scrollTop))) continue;
        const delta = cardVisualTop(was, scrollTop) - cardVisualTop(to, scrollTop);
        if (Math.abs(delta) < 0.5) continue;
        moves.push({ slot, offset: delta + currentOffset(slot, running.current.get(slot)) });
      }
      for (const { slot, offset } of moves) {
        running.current.get(slot)?.cancel();
        running.current.delete(slot);
        // Further than a screenful is the document moving, not a gap closing.
        if (Math.abs(offset) > scroll.clientHeight) continue;
        running.current.set(
          slot,
          slot.animate([{ transform: `translateY(${offset}px)` }, { transform: 'none' }], {
            duration: ROW_PRESENCE_MS,
            easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
          }),
        );
      }
    });
  });
}

/** Did a card start arriving or leaving between these two commits? */
function hasNewPhase(previous: Placements, next: Placements): boolean {
  for (const [id, { phase }] of next) {
    if (phase !== null && previous.get(id)?.phase !== phase) return true;
  }
  return false;
}

/** How far a card still is from its place, so a second change picks up there. */
function currentOffset(slot: Element, animation: Animation | undefined): number {
  if (animation?.playState !== 'running') return 0;
  const { transform } = getComputedStyle(slot);
  return transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
}
