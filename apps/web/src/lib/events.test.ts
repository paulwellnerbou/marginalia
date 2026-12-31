/// <reference types="bun" />

import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { type EventSubscription, subscribeToDocumentEvents } from './events.js';

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closeCalls = 0;

  constructor(readonly url: string) {
    super();
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  /** Like a dead network: the close event does not follow. */
  close() {
    this.closeCalls++;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }
  receive(event: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}

const GLOBALS = ['window', 'document', 'localStorage', 'WebSocket'] as const;
const scope = globalThis as unknown as Record<string, unknown>;
const originals = new Map<string, PropertyDescriptor | undefined>();

let page: EventTarget & { visibilityState: string };
let win: EventTarget;
let sub: EventSubscription;
let events: unknown[];
let reconnects: number;
let foregrounds: number;

const latest = () => FakeSocket.all.at(-1) as FakeSocket;
const PING = JSON.stringify({ type: 'ping' });

function show(state: 'visible' | 'hidden') {
  page.visibilityState = state;
  page.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  jest.useFakeTimers();
  for (const name of GLOBALS) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  FakeSocket.all = [];
  const store = new Map<string, string>();
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  win = Object.assign(new EventTarget(), {
    location: { protocol: 'https:', host: 'example.test' },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  const values = {
    window: win,
    document: page,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
    WebSocket: FakeSocket,
  };
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, {
      value: values[name],
      configurable: true,
      writable: true,
    });
  }
  events = [];
  reconnects = 0;
  foregrounds = 0;
  sub = subscribeToDocumentEvents('doc', (e) => events.push(e), {
    onReconnect: () => reconnects++,
    onForeground: () => foregrounds++,
  });
});

afterEach(() => {
  sub.close();
  for (const name of GLOBALS) {
    const original = originals.get(name);
    if (original) Object.defineProperty(globalThis, name, original);
    else delete scope[name];
  }
  jest.useRealTimers();
});

test('the socket names the page as well as the client', () => {
  const params = new URL(latest().url).searchParams;
  expect(params.get('connection_id')).toBeTruthy();
  expect(params.get('connection_id')).not.toBe(params.get('client_id'));
});

test('returning to the foreground re-reads and keeps a socket that answers', () => {
  latest().open();
  show('hidden');
  expect(foregrounds).toBe(0);
  expect(latest().sent).toEqual([]);

  show('visible');
  expect(foregrounds).toBe(1);
  expect(latest().sent).toEqual([PING]);
  latest().receive({ type: 'pong' });
  jest.advanceTimersByTime(60_000);

  expect(FakeSocket.all).toHaveLength(1);
  expect(reconnects).toBe(0);
  expect(events).toEqual([]);
});

test('a socket that died without a close event is replaced and caught up', () => {
  const dead = latest();
  dead.open();
  show('visible');
  jest.advanceTimersByTime(6000);

  expect(dead.closeCalls).toBe(1);
  expect(FakeSocket.all).toHaveLength(2);
  latest().open();
  expect(reconnects).toBe(1);

  // The close handshake of the dead socket can time out much later.
  dead.dispatchEvent(new Event('close'));
  dead.receive({ type: 'comment.deleted', comment_id: 'c' });
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.all).toHaveLength(2);
  expect(events).toEqual([]);
});

test('coming back online or into focus does not wait out the backoff', () => {
  for (const signal of ['online', 'focus']) {
    const before = FakeSocket.all.length;
    latest().dispatchEvent(new Event('close'));
    win.dispatchEvent(new Event(signal));
    expect(FakeSocket.all).toHaveLength(before + 1);
    jest.advanceTimersByTime(250);
    expect(FakeSocket.all).toHaveLength(before + 1);
  }
  latest().open();
  expect(reconnects).toBe(1);
  expect(foregrounds).toBe(0);
});

test('a closed subscription stops listening', () => {
  latest().open();
  sub.close();
  show('visible');
  win.dispatchEvent(new Event('focus'));
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.all).toHaveLength(1);
  expect(latest().sent).toEqual([]);
  expect(foregrounds).toBe(0);
});
