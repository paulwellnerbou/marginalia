import { describe, expect, test } from 'bun:test';
import { type CardPlacement, cardVisualTop, isPinned } from './cardPlacement.js';

function placement(overrides: Partial<CardPlacement> = {}): CardPlacement {
  return {
    top: 100,
    slotHeight: 500,
    cardHeight: 80,
    stickyTop: 60,
    lifted: false,
    anchor: 100,
    phase: null,
    ...overrides,
  };
}

describe('cardVisualTop', () => {
  test('a card that does not stick is painted at its slot', () => {
    expect(cardVisualTop(placement({ stickyTop: null }), 300)).toBe(100);
  });

  test('a sticky card rests at its slot until the scroll reaches it', () => {
    expect(cardVisualTop(placement(), 0)).toBe(100);
  });

  test('a sticky card follows the scroll while its slot has room', () => {
    expect(cardVisualTop(placement(), 200)).toBe(260);
  });

  test('a sticky card stops at the end of its slot', () => {
    expect(cardVisualTop(placement(), 5000)).toBe(520);
  });
});

describe('isPinned', () => {
  test('only while the card is held at its viewport offset', () => {
    expect(isPinned(placement(), 0)).toBe(false);
    expect(isPinned(placement(), 200)).toBe(true);
    expect(isPinned(placement(), 5000)).toBe(false);
    expect(isPinned(placement({ stickyTop: null }), 200)).toBe(false);
  });
});
