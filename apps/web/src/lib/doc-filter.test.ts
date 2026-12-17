/// <reference types="bun" />

import { expect, test } from 'bun:test';
import {
  type DocFilter,
  docMatches,
  filterGroups,
  normalizeTags,
  searchText,
  searchWords,
  sectionByProject,
} from './doc-filter.js';
import type { RecentDoc } from './recent-docs.js';

function doc(over: Partial<RecentDoc> = {}): RecentDoc {
  return {
    uid: 'doc-1',
    title: 'Untitled',
    role: 'admin',
    password_protected: false,
    format: 'markdown',
    visited_at: 1,
    updated_at: 1,
    ...over,
  };
}

const none: DocFilter = { words: [], tags: [] };

test('tags are tidied the way the server stores them', () => {
  expect(normalizeTags(['  Client   A ', 'draft', 'Draft', '', 'x'.repeat(41)])).toEqual([
    'Client A',
    'draft',
  ]);
  expect(normalizeTags(Array.from({ length: 25 }, (_, i) => `t${i}`))).toHaveLength(20);
});

test('every word has to be found, ignoring case and accents', () => {
  const d = doc({ title: 'Über den Fluss', summary: 'A quiet story in Frankfurt.' });
  const text = searchText(d, []);
  expect(docMatches(d, { words: searchWords('uber frankfurt'), tags: [] }, text)).toBe(true);
  expect(docMatches(d, { words: searchWords('uber berlin'), tags: [] }, text)).toBe(false);
});

test('search reaches tags, project names, summary and about', () => {
  const d = doc({ tags: ['Crime'], about: 'Written in Lisbon.' });
  const text = searchText(d, ['Acme']);
  const match = (q: string) => docMatches(d, { words: searchWords(q), tags: [] }, text);
  expect(match('crime')).toBe(true);
  expect(match('acme')).toBe(true);
  expect(match('lisbon')).toBe(true);
  expect(match('nowhere')).toBe(false);
});

test('a tag filter needs every chosen tag', () => {
  const d = doc({ tags: ['Draft', 'Fiction'] });
  expect(docMatches(d, { words: [], tags: ['draft'] }, '')).toBe(true);
  expect(docMatches(d, { words: [], tags: ['draft', 'fiction'] }, '')).toBe(true);
  expect(docMatches(d, { words: [], tags: ['draft', 'poetry'] }, '')).toBe(false);
});

test('an id is found by a pasted piece of it, not by a few letters', () => {
  const d = doc({ uid: 'IKTSnIA682RtiH0uyil1CA', title: 'Notes' });
  const match = (q: string) =>
    docMatches(d, { words: searchWords(q), tags: [] }, searchText(d, []));
  expect(match('iktsnia682')).toBe(true);
  expect(match('ikt')).toBe(false);
});

test('a card stays whole when only a document listed on it matches', () => {
  const book = doc({ uid: 'book', title: 'The Book' });
  const chapter = doc({ uid: 'ch', title: 'Outline', folder_uid: 'book' });
  const other = doc({ uid: 'other', title: 'Other' });
  const groups = [
    { doc: book, companions: [chapter] },
    { doc: other, companions: [] },
  ];
  const textOf = (d: RecentDoc) => searchText(d, []);
  const found = filterGroups(groups, { words: searchWords('outline'), tags: [] }, textOf);
  expect(found).toEqual([{ doc: book, companions: [chapter] }]);
  expect(filterGroups(groups, none, textOf)).toHaveLength(2);
});

test('sections follow the projects, then the documents in none, leaving out empty ones', () => {
  const a = doc({ uid: 'a', rings: ['ring-1'] });
  const both = doc({ uid: 'both', rings: ['ring-1', 'ring-2'] });
  const loose = doc({ uid: 'loose' });
  const gone = doc({ uid: 'gone', rings: ['ring-forgotten'] });
  const groups = [a, both, loose, gone].map((d) => ({ doc: d, companions: [] }));
  const sections = sectionByProject(groups, [{ id: 'ring-1' }, { id: 'ring-2' }, { id: 'ring-3' }]);
  expect(sections.map((s) => [s.project?.id ?? null, s.groups.map((g) => g.doc.uid)])).toEqual([
    ['ring-1', ['a', 'both']],
    ['ring-2', ['both']],
    [null, ['loose', 'gone']],
  ]);
});

test('a tag keeps its colour in any case, and tags do not all share one', async () => {
  const { tagColor } = await import('../styles/theme.js');
  expect(tagColor('Draft')).toBe(tagColor('draft'));
  const colors = new Set(['draft', 'finance', 'historical', 'fiction', 'client a'].map(tagColor));
  expect(colors.size).toBeGreaterThan(2);
  for (const color of colors) expect(['blue', 'gray']).not.toContain(color);
});

test('tags shown together get colours of their own while the palette lasts', async () => {
  const { assignTagColors } = await import('../styles/theme.js');
  const tags = [
    'Draft',
    'Finance',
    'Historical',
    'Fiction',
    'Client A',
    'todo',
    'review',
    'urgent',
  ];
  const colors = assignTagColors(tags);
  expect(new Set(colors.values()).size).toBe(8);
  // The same set, in any order or case, gets the same colours.
  const again = assignTagColors(tags.map((t) => t.toUpperCase()).reverse());
  for (const [key, color] of colors) expect(again.get(key)).toBe(color);
  // Past the palette, colours repeat rather than run out.
  expect(assignTagColors([...tags, 'ninth']).get('ninth')).toBeDefined();
});

test('cards are sectioned by group, alphabetically, the ungrouped last', async () => {
  const { sectionByGroup } = await import('./doc-filter.js');
  const card = (uid: string, group?: string) => ({
    doc: doc({ uid, ...(group ? { group } : {}) }),
    companions: [],
  });
  expect(sectionByGroup([card('a'), card('b')])).toBeNull();
  const sections = sectionByGroup([
    card('a'),
    card('b', 'novels'),
    card('c', 'Essays'),
    card('d', 'Novels'),
  ]);
  expect(sections?.map((s) => [s.group, s.key, s.groups.map((g) => g.doc.uid)])).toEqual([
    ['Essays', 'essays', ['c']],
    ['novels', 'novels', ['b', 'd']],
    [null, '', ['a']],
  ]);
});

test('a typed group takes the spelling of one that exists', async () => {
  const { matchGroup } = await import('./doc-filter.js');
  expect(matchGroup('  novels ', ['Essays', 'Novels'])).toBe('Novels');
  expect(matchGroup('New  one', ['Novels'])).toBe('New one');
  expect(matchGroup('   ', ['Novels'])).toBeNull();
});

test('search finds a document by its group', () => {
  const d = doc({ title: 'Notes', group: 'Second draft' });
  expect(docMatches(d, { words: searchWords('second'), tags: [] }, searchText(d, []))).toBe(true);
});

test('cards sort newest first by when they were opened or changed, or by title', async () => {
  const { sortCards } = await import('./doc-filter.js');
  const card = (
    uid: string,
    title: string,
    visited: number,
    updated: number,
    companion?: number,
  ) => ({
    doc: doc({ uid, title, visited_at: visited, updated_at: updated }),
    companions:
      companion === undefined
        ? []
        : [doc({ uid: `${uid}-c`, title: 'c', visited_at: companion, updated_at: 0 })],
  });
  const cards = [
    card('a', 'Part 10', 100, 900),
    card('b', 'part 2', 300, 100),
    card('c', 'Appendix', 200, 500, 400),
  ];
  const order = (sort: 'opened' | 'changed' | 'name') =>
    sortCards(cards, sort).map((c) => c.doc.uid);
  // A card is as recently opened as the latest document on it.
  expect(order('opened')).toEqual(['c', 'b', 'a']);
  expect(order('changed')).toEqual(['a', 'c', 'b']);
  expect(order('name')).toEqual(['c', 'b', 'a']);
});
