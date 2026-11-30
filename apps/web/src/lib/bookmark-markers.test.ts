/// <reference types="bun" />

import { expect, test } from 'bun:test';
import { type Comment, isBookmark, type Thread } from './api.js';
import {
  type BookmarkMarkerSpec,
  bookmarkMarkerSpecs,
  bookmarkMarkerTitle,
} from './bookmark-markers.js';

function comment(id: string, body: string): Comment {
  return {
    id,
    body,
    author: { client_id: 'client-paul', display_name: 'Paul' },
    capabilities: { edit: true, delete: true, react: true },
    reactions: [],
    created_at: 0,
    updated_at: 0,
  };
}

function thread(id: string, body: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    state: 'open',
    resolution: null,
    link_status: 'linked',
    anchor: {
      block_id: `block-${id}`,
      end_block_id: null,
      quote: 'A paragraph.',
      prefix: '',
      suffix: '',
      start_offset: 0,
      end_offset: 12,
      heading_path: ['Chapter one'],
      section_index: 2,
      section_index_path: [0, 2],
    },
    capabilities: {
      reply: true,
      resolve: true,
      accept: false,
      reject: false,
      update: false,
      repair: false,
      resolve_conflict: false,
      reopen: false,
    },
    comments: [comment(id, body)],
    answered_by_thread_ids: [],
    proposal: null,
    ...overrides,
  };
}

const bookmark = { bookmark: true } as const;

test('a thread is a bookmark only when the server flags it, whatever its body', () => {
  expect(isBookmark(thread('b', '', bookmark))).toBe(true);
  expect(isBookmark(thread('c', 'A remark'))).toBe(false);
  // The iOS app reads a thread with no text and no flag as a highlight.
  expect(isBookmark(thread('e', ''))).toBe(false);
});

test('only anchored bookmarks get a marker, carrying the section that picks their block', () => {
  const specs = bookmarkMarkerSpecs([
    thread('c', 'A remark'),
    thread('e', ''),
    thread('b', '', bookmark),
    thread('lost', '', { ...bookmark, link_status: 'orphaned' }),
  ]);
  expect(specs).toEqual([
    {
      threadId: 'b',
      blockId: 'block-b',
      quote: 'A paragraph.',
      section: {
        heading_path: ['Chapter one'],
        section_index: 2,
        section_index_path: [0, 2],
      },
      own: true,
      shared: true,
      label: '',
      author: 'Paul',
      removable: true,
    },
  ]);
});

test('a bookmark someone else shared is marked as theirs', () => {
  const shared = thread('s', 'Key passage', bookmark);
  shared.comments[0].author = { client_id: 'client-ada', display_name: 'Ada' };
  shared.comments[0].capabilities = { edit: false, delete: false, react: false };
  const specs = bookmarkMarkerSpecs([shared, thread('b', '', bookmark)]);
  expect(specs.map((s) => [s.threadId, s.own])).toEqual([
    ['s', false],
    ['b', true],
  ]);
});

function spec(overrides: Partial<BookmarkMarkerSpec>): BookmarkMarkerSpec {
  return {
    threadId: 't',
    blockId: 'block-t',
    quote: null,
    section: { heading_path: [], section_index: 0, section_index_path: [0] },
    own: true,
    shared: false,
    label: '',
    author: 'Paul',
    removable: true,
    ...overrides,
  };
}

test("a ribbon's hover text names labels, and whose a shared bookmark is", () => {
  expect(bookmarkMarkerTitle([spec({})])).toBe('');
  expect(bookmarkMarkerTitle([spec({ label: 'Start here' })])).toBe('Start here');
  expect(bookmarkMarkerTitle([spec({ shared: true })])).toBe('Your bookmark, shared with everyone');
  const ada = spec({ own: false, shared: true, author: 'Ada', removable: false });
  expect(bookmarkMarkerTitle([ada])).toBe(
    'Shared by Ada\nOnly Ada or a document admin can remove it.',
  );
  expect(
    bookmarkMarkerTitle([
      { ...ada, label: 'Key passage', removable: true },
      spec({ label: 'Mine' }),
    ]),
  ).toBe('Mine\nKey passage — shared by Ada\nYou can remove it for everyone in the Bookmarks tab.');
});
