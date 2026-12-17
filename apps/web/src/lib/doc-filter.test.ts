/// <reference types="bun" />

import { expect, test } from 'bun:test';
import {
  type DocFilter,
  docMatches,
  filterGroups,
  normalizeTags,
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
  expect(docMatches(d, { words: searchWords('uber frankfurt'), tags: [] }, [])).toBe(true);
  expect(docMatches(d, { words: searchWords('uber berlin'), tags: [] }, [])).toBe(false);
});

test('search reaches tags, project names, summary and about', () => {
  const d = doc({ tags: ['Crime'], about: 'Written in Lisbon.' });
  const match = (q: string) => docMatches(d, { words: searchWords(q), tags: [] }, ['Acme']);
  expect(match('crime')).toBe(true);
  expect(match('acme')).toBe(true);
  expect(match('lisbon')).toBe(true);
  expect(match('nowhere')).toBe(false);
});

test('a tag filter needs every chosen tag', () => {
  const d = doc({ tags: ['Draft', 'Fiction'] });
  expect(docMatches(d, { words: [], tags: ['draft'] }, [])).toBe(true);
  expect(docMatches(d, { words: [], tags: ['draft', 'fiction'] }, [])).toBe(true);
  expect(docMatches(d, { words: [], tags: ['draft', 'poetry'] }, [])).toBe(false);
});

test('a card stays whole when only a document listed on it matches', () => {
  const book = doc({ uid: 'book', title: 'The Book' });
  const chapter = doc({ uid: 'ch', title: 'Outline', folder_uid: 'book' });
  const other = doc({ uid: 'other', title: 'Other' });
  const groups = [
    { doc: book, companions: [chapter] },
    { doc: other, companions: [] },
  ];
  const found = filterGroups(groups, { words: searchWords('outline'), tags: [] }, () => []);
  expect(found).toEqual([{ doc: book, companions: [chapter] }]);
  expect(filterGroups(groups, none, () => [])).toHaveLength(2);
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
