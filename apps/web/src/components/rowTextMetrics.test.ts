import { expect, test } from 'bun:test';
import { headingHeight, lines } from './rowTextMetrics.js';

test('breaks at spaces and hyphens only', () => {
  expect(lines('one two three', 10, 80)).toBe(2);
  expect(lines('well-known', 10, 60)).toBe(2);
  expect(lines('unbreakable', 10, 60)).toBe(1);
});

test('breaks East Asian text anywhere, at two characters each', () => {
  expect(lines('她从后面走来', 10, 120)).toBe(1);
  expect(lines('她从后面走来', 10, 110)).toBe(2);
  expect(lines('Clara彼女', 10, 80)).toBe(2);
});

test('an empty text still takes a line', () => {
  expect(lines('', 10, 100)).toBe(1);
});

test('a timestamp wraps below an East Asian title at half the characters', () => {
  const at = Date.UTC(2025, 2, 4);
  const oneLine = headingHeight('Maeve', at, 256);
  expect(headingHeight('M'.repeat(14), at, 256)).toBe(oneLine);
  expect(headingHeight('山'.repeat(14), at, 256)).toBeGreaterThan(oneLine);
});
