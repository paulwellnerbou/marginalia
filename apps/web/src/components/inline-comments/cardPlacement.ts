import type { PresencePhase } from './rowPresence.js';

/** Where the margin column put one card, in scroll-content coordinates. */
export interface CardPlacement {
  top: number;
  /** Height of the slot, which is also how far a sticky card may travel. */
  slotHeight: number;
  cardHeight: number;
  /** Viewport offset the card sticks at, or null when it just scrolls. */
  stickyTop: number | null;
  /** Pulled out of the stack to stay on screen — see the composer's clamp. */
  lifted: boolean;
  /** Top of the text the card belongs to, or null when the document has none. */
  anchor: number | null;
  phase: PresencePhase;
}

/** The top a card is actually painted at, with its sticky offset applied. */
export function cardVisualTop(placement: CardPlacement, scrollTop: number): number {
  const { top, slotHeight, cardHeight, stickyTop } = placement;
  if (stickyTop === null) return top;
  return Math.min(Math.max(top, scrollTop + stickyTop), top + slotHeight - cardHeight);
}

/** Held at its viewport offset, so the text can move without moving the card. */
export function isPinned(placement: CardPlacement, scrollTop: number): boolean {
  return (
    placement.stickyTop !== null &&
    cardVisualTop(placement, scrollTop) === scrollTop + placement.stickyTop
  );
}
