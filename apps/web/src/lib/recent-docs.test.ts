/// <reference types="bun" />

import { beforeEach, expect, test } from 'bun:test';
import type { KeyringDocEntry } from './api.js';
import {
  allTags,
  groupRecentDocs,
  loadRecentDocs,
  mergeKeyringDocs,
  type RecentDoc,
  recordVisit,
  removeFromRecent,
  setRecentDocTags,
  updateRecentDocToken,
} from './recent-docs.js';

const KEY = 'marginalia.recentDocs';

// bun's test environment has no DOM. The module only ever touches
// localStorage, so a Map-backed stand-in is the whole dependency.
function installLocalStorage(): void {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
}

function entry(over: Partial<KeyringDocEntry> = {}): KeyringDocEntry {
  return {
    doc_uid: 'doc-1',
    invite_token: 'token-server',
    title: 'Server title',
    role: 'admin',
    format: 'markdown',
    password_protected: false,
    updated_at: 1_000,
    added_at: 500,
    cover: null,
    ...over,
  };
}

function local(over: Partial<RecentDoc> = {}): RecentDoc {
  return {
    uid: 'doc-1',
    title: 'Local title',
    role: 'reader',
    password_protected: false,
    format: 'markdown',
    visited_at: 9_000,
    updated_at: 800,
    invite_token: 'token-local',
    ...over,
  };
}

beforeEach(() => {
  installLocalStorage();
  localStorage.clear();
});

test('adds documents this browser has never seen', () => {
  const merged = mergeKeyringDocs([entry()]);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.uid).toBe('doc-1');
  expect(merged[0]?.invite_token).toBe('token-server');
  // Never opened here, so it sorts by when the ring gained it.
  expect(merged[0]?.visited_at).toBe(500);
});

test('the synced token wins, so a rotation on one device reaches the others', () => {
  recordVisit(local());
  const merged = mergeKeyringDocs([entry({ invite_token: 'token-rotated' })]);
  expect(merged[0]?.invite_token).toBe('token-rotated');
});

test('this browser keeps its own visit time, so syncing does not reorder the list', () => {
  recordVisit(local({ uid: 'a', visited_at: 5_000 }));
  recordVisit(local({ uid: 'b', visited_at: 9_000 }));

  const merged = mergeKeyringDocs([
    entry({ doc_uid: 'a', added_at: 100 }),
    entry({ doc_uid: 'b', added_at: 100 }),
  ]);

  expect(merged.map((d) => d.uid)).toEqual(['b', 'a']);
  expect(merged.find((d) => d.uid === 'b')?.visited_at).toBe(9_000);
});

test('a revoked invite keeps the role this browser last saw', () => {
  recordVisit(local({ role: 'editor' }));
  const merged = mergeKeyringDocs([entry({ role: null })]);
  expect(merged[0]?.role).toBe('editor');
});

test('an unknown document with no role falls back to reader', () => {
  const merged = mergeKeyringDocs([entry({ role: null })]);
  expect(merged[0]?.role).toBe('reader');
});

test('a title the server does not have falls back to the local one', () => {
  recordVisit(local({ title: 'My notes' }));
  const merged = mergeKeyringDocs([entry({ title: null })]);
  expect(merged[0]?.title).toBe('My notes');
});

test('covers come from the server, so one added elsewhere shows up before the next visit', () => {
  recordVisit(local());
  const merged = mergeKeyringDocs([
    entry({ cover: { ref_name: 'cover.png', asset_id: 'sha', mime: 'image/png' } }),
  ]);
  expect(merged[0]?.cover?.ref_name).toBe('cover.png');
});

test('cover thumbnails survive keyring merge and local persistence', () => {
  const thumbnail = {
    ref_name: '__marginalia-cover-thumbnail.webp',
    asset_id: 'thumb-sha',
    mime: 'image/webp',
  };
  const merged = mergeKeyringDocs([
    entry({
      cover: { ref_name: 'cover.png', asset_id: 'cover-sha', mime: 'image/png', thumbnail },
    }),
  ]);

  expect(merged[0]?.cover?.thumbnail).toEqual(thumbnail);
  expect(loadRecentDocs()[0]?.cover?.thumbnail).toEqual(thumbnail);
});

test('a cover removed elsewhere disappears here too', () => {
  // The other half of "the server wins on cover": null means the
  // document has none, not that the ring forgot to say. Keeping the
  // local value would leave the card pointing at a detached asset.
  recordVisit(local({ cover: { ref_name: 'cover.png', asset_id: 'sha', mime: 'image/png' } }));
  const merged = mergeKeyringDocs([entry({ cover: null })]);
  expect(merged[0]?.cover).toBeUndefined();
});

test('documents held only locally survive a sync', () => {
  recordVisit(local({ uid: 'only-here', visited_at: 20_000 }));
  const merged = mergeKeyringDocs([entry({ doc_uid: 'from-ring' })]);
  expect(merged.map((d) => d.uid).sort()).toEqual(['from-ring', 'only-here']);
});

test('a stale keyring snapshot cannot revive a document removed while it was in flight', () => {
  recordVisit(local());
  removeFromRecent('doc-1');

  expect(mergeKeyringDocs([entry()])).toEqual([]);
  expect(loadRecentDocs()).toEqual([]);

  // A later authoritative snapshot that omits the uid acknowledges the
  // deletion and clears the tombstone. Reopening the document may then add it.
  expect(mergeKeyringDocs([])).toEqual([]);
  recordVisit(local());
  expect(loadRecentDocs().map((doc) => doc.uid)).toEqual(['doc-1']);
});

test('the merged list is what gets persisted', () => {
  mergeKeyringDocs([entry()]);
  expect(loadRecentDocs().map((d) => d.uid)).toEqual(['doc-1']);
  expect(JSON.parse(localStorage.getItem(KEY) ?? '[]')).toHaveLength(1);
});

test('updated_at takes whichever side is fresher', () => {
  recordVisit(local({ updated_at: 5_000 }));
  expect(mergeKeyringDocs([entry({ updated_at: 1_000 })])[0]?.updated_at).toBe(5_000);
  expect(mergeKeyringDocs([entry({ updated_at: 9_000 })])[0]?.updated_at).toBe(9_000);
});

test('a folder document goes on its main document card, which sits where the latest of them would', () => {
  const docs = [
    local({ uid: 'outline', title: 'OUTLINE', folder_uid: 'story', visited_at: 9 }),
    local({ uid: 'other', title: 'Other', visited_at: 8 }),
    local({ uid: 'story', title: 'The Story', visited_at: 7 }),
    local({ uid: 'background', title: 'BACKGROUND', folder_uid: 'story', visited_at: 6 }),
  ];
  expect(groupRecentDocs(docs).map((g) => [g.doc.uid, g.companions.map((c) => c.uid)])).toEqual([
    ['story', ['background', 'outline']],
    ['other', []],
  ]);
});

test('a folder document whose main document is not listed keeps its own card', () => {
  const docs = [local({ uid: 'outline', title: 'OUTLINE', folder_uid: 'story' })];
  expect(groupRecentDocs(docs).map((g) => g.doc.uid)).toEqual(['outline']);
});

test('the keyring says which folder a document is in, and an older server leaves it be', () => {
  recordVisit(local({ uid: 'a', folder_uid: 'story' }));
  recordVisit(local({ uid: 'b', folder_uid: 'story' }));
  const merged = mergeKeyringDocs([
    entry({ doc_uid: 'a', folder_uid: null }),
    entry({ doc_uid: 'b' }),
    entry({ doc_uid: 'c', folder_uid: 'story' }),
  ]);
  const folderOf = (uid: string) => merged.find((d) => d.uid === uid)?.folder_uid;
  expect(folderOf('a')).toBeUndefined();
  expect(folderOf('b')).toBe('story');
  expect(folderOf('c')).toBe('story');
  expect(loadRecentDocs().find((d) => d.uid === 'c')?.folder_uid).toBe('story');
});

test('a rotated token replaces the one a card would re-open with', () => {
  recordVisit(local({ invite_token: 'old' }));
  updateRecentDocToken('doc-1', 'new');
  updateRecentDocToken('never-opened', 'new');
  expect(loadRecentDocs().map((d) => [d.uid, d.invite_token])).toEqual([['doc-1', 'new']]);
});

test('no document falls off the list, however many there are', () => {
  mergeKeyringDocs(
    Array.from({ length: 60 }, (_, i) => entry({ doc_uid: `ring-${i}`, added_at: i })),
    'ring-a',
  );
  for (let i = 0; i < 60; i++) {
    recordVisit(local({ uid: `loose-${i}`, visited_at: 10_000 + i }));
  }
  expect(loadRecentDocs()).toHaveLength(120);
});

test('leaving a ring keeps its documents on the list', async () => {
  const { dropRingMembership } = await import('./recent-docs.js');
  mergeKeyringDocs(
    Array.from({ length: 80 }, (_, i) => entry({ doc_uid: `ring-${i}`, added_at: i })),
    'ring-a',
  );
  dropRingMembership('ring-a');
  const docs = loadRecentDocs();
  expect(docs).toHaveLength(80);
  expect(docs.every((d) => !d.rings)).toBe(true);
});

test('a visit keeps the rings a document is in', () => {
  mergeKeyringDocs([entry({ doc_uid: 'doc-1' })], 'ring-a');
  recordVisit(local({ uid: 'doc-1' }));
  expect(loadRecentDocs()[0]?.rings).toEqual(['ring-a']);
});

test('a pull brings tags, summary and about; an older server leaves them alone', () => {
  mergeKeyringDocs([entry({ tags: ['draft'], summary: 'A blurb.', about: 'Notes.' })], 'ring-a');
  expect(loadRecentDocs()[0]).toMatchObject({
    tags: ['draft'],
    summary: 'A blurb.',
    about: 'Notes.',
  });

  mergeKeyringDocs([entry()], 'ring-a');
  expect(loadRecentDocs()[0]).toMatchObject({ tags: ['draft'], summary: 'A blurb.' });

  mergeKeyringDocs([entry({ tags: [], summary: null, about: null })], 'ring-a');
  const doc = loadRecentDocs()[0];
  expect(doc?.tags).toBeUndefined();
  expect(doc?.summary).toBeUndefined();
  expect(doc?.about).toBeUndefined();
});

test('a visit keeps the tags and texts a pull brought', () => {
  mergeKeyringDocs([entry({ tags: ['fiction'], summary: 'A blurb.' })], 'ring-a');
  recordVisit(local({ title: 'Visited' }));
  expect(loadRecentDocs()[0]).toMatchObject({
    title: 'Visited',
    tags: ['fiction'],
    summary: 'A blurb.',
    rings: ['ring-a'],
  });
});

test('tags are set locally and every tag in use is listed once', () => {
  recordVisit(local({ uid: 'a' }));
  recordVisit(local({ uid: 'b' }));
  setRecentDocTags('a', ['Zeta', 'alpha']);
  setRecentDocTags('b', ['ALPHA', 'beta']);
  // The newest visit comes first, so its spelling is the one kept.
  expect(allTags(loadRecentDocs())).toEqual(['ALPHA', 'beta', 'Zeta']);
  setRecentDocTags('a', []);
  expect(loadRecentDocs().find((d) => d.uid === 'a')?.tags).toBeUndefined();
});
