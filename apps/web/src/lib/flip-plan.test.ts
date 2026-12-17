/// <reference types="bun" />

import { expect, test } from 'bun:test';
import { type FlipBox, planFlip } from './flip-plan.js';

const VIEWPORT = 800;

function box(over: Partial<FlipBox> = {}): FlipBox {
  return { elementId: 1, parent: null, left: 0, top: 0, width: 100, height: 50, ...over };
}

test('an item that moved slides back from where it was', () => {
  const plan = planFlip(
    new Map([['a', box({ top: 200 })]]),
    new Map([['a', box({ top: 100 })]]),
    VIEWPORT,
  );
  expect(plan.moves).toEqual([{ key: 'a', dx: 0, dy: 100, remounted: false }]);
  expect(plan.enters).toEqual([]);
  expect(plan.exits).toEqual([]);
});

test('an item that stayed put is left alone', () => {
  const plan = planFlip(new Map([['a', box()]]), new Map([['a', box({ top: 0.3 })]]), VIEWPORT);
  expect(plan.moves).toEqual([]);
});

test('arrivals and departures are animated, but not what is inside them', () => {
  const before = new Map([
    ['gone', box({ elementId: 1, top: 10 })],
    ['gone|tag', box({ elementId: 2, parent: 'gone', top: 20 })],
  ]);
  const after = new Map([
    ['new', box({ elementId: 3, top: 10 })],
    ['new|tag', box({ elementId: 4, parent: 'new', top: 20 })],
  ]);
  const plan = planFlip(before, after, VIEWPORT);
  expect(plan.enters).toEqual(['new']);
  expect(plan.exits).toEqual(['gone']);
});

test('a tag added to a card that stays arrives on its own', () => {
  const before = new Map([['card', box({ elementId: 1 })]]);
  const after = new Map([
    ['card', box({ elementId: 1 })],
    ['card|tag', box({ elementId: 2, parent: 'card', top: 30 })],
  ]);
  expect(planFlip(before, after, VIEWPORT).enters).toEqual(['card|tag']);
});

test('inside a moving parent only the move within it counts', () => {
  const before = new Map([
    ['card', box({ elementId: 1, top: 300 })],
    ['card|tag', box({ elementId: 2, parent: 'card', top: 330 })],
  ]);
  const after = new Map([
    ['card', box({ elementId: 1, top: 100 })],
    ['card|tag', box({ elementId: 2, parent: 'card', top: 130 })],
  ]);
  expect(planFlip(before, after, VIEWPORT).moves).toEqual([
    { key: 'card', dx: 0, dy: 200, remounted: false },
  ]);
});

test('an item drawn anew, a tile become a row, slides over while the old one fades', () => {
  const plan = planFlip(
    new Map([['doc', box({ elementId: 1, left: 300, top: 100, width: 250, height: 120 })]]),
    new Map([['doc', box({ elementId: 2, left: 0, top: 160, width: 800, height: 40 })]]),
    VIEWPORT,
  );
  expect(plan.moves).toEqual([{ key: 'doc', dx: 300, dy: -60, remounted: true }]);
  expect(plan.exits).toEqual(['doc']);
});

test('a remounted parent’s ghost stands for its children', () => {
  const plan = planFlip(
    new Map([
      ['doc', box({ elementId: 1 })],
      ['doc|tag', box({ elementId: 2, parent: 'doc', top: 30 })],
    ]),
    new Map([
      ['doc', box({ elementId: 3 })],
      ['doc|tag', box({ elementId: 4, parent: 'doc', top: 30 })],
    ]),
    VIEWPORT,
  );
  expect(plan.exits).toEqual(['doc']);
});

test('nothing is animated where nobody can see it', () => {
  const plan = planFlip(
    new Map([
      ['far', box({ top: 2000 })],
      ['gone', box({ top: -500 })],
    ]),
    new Map([
      ['far', box({ top: 1500 })],
      ['new', box({ elementId: 9, top: 3000 })],
    ]),
    VIEWPORT,
  );
  expect(plan).toEqual({ moves: [], enters: [], exits: [] });
});

test('an item coming into view from far off still slides in', () => {
  const plan = planFlip(
    new Map([['a', box({ top: 1200 })]]),
    new Map([['a', box({ top: 200 })]]),
    VIEWPORT,
  );
  expect(plan.moves).toEqual([{ key: 'a', dx: 0, dy: 1000, remounted: false }]);
});
