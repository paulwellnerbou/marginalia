import { describe, expect, test } from 'bun:test';
import { hiddenEdges, scrollLeftToReveal } from './tab-strip.js';

describe('hiddenEdges', () => {
  test('a strip that fits hides nothing', () => {
    expect(hiddenEdges({ scrollLeft: 0, clientWidth: 261, scrollWidth: 261 })).toEqual({
      start: false,
      end: false,
    });
  });

  test('follows the scroll position', () => {
    const strip = { clientWidth: 142, scrollWidth: 261 };
    expect(hiddenEdges({ ...strip, scrollLeft: 0 })).toEqual({ start: false, end: true });
    expect(hiddenEdges({ ...strip, scrollLeft: 60 })).toEqual({ start: true, end: true });
    expect(hiddenEdges({ ...strip, scrollLeft: 118.5 })).toEqual({ start: true, end: false });
  });
});

describe('scrollLeftToReveal', () => {
  const strip = { scrollLeft: 50, clientWidth: 200 };

  test('leaves a visible tab alone', () => {
    expect(scrollLeftToReveal(strip, { left: 60, width: 60 })).toBe(50);
  });

  test('brings a tab in from either side, clear of the fade', () => {
    expect(scrollLeftToReveal(strip, { left: 180, width: 60 })).toBe(114);
    expect(scrollLeftToReveal(strip, { left: -30, width: 60 })).toBe(-4);
  });

  test('shows the start of a tab wider than the strip', () => {
    expect(scrollLeftToReveal(strip, { left: 100, width: 190 })).toBe(126);
  });
});
