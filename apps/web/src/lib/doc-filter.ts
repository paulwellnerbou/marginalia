/**
 * Searching, tagging and sectioning the home page's documents. Pure, so
 * the rules are pinned by tests rather than by clicking through the page.
 */

import type { RecentDoc, RecentGroup } from './recent-docs.js';

/** The server's limits (`parseTags` in routes/keyrings.ts). */
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;

/**
 * Tags as the server stores them: trimmed, inner whitespace collapsed,
 * empty and overlong ones dropped, no repeat differing only in case.
 */
export function normalizeTags(raw: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const tag = entry.trim().replace(/\s+/g, ' ');
    if (!tag || tag.length > MAX_TAG_LENGTH) continue;
    const key = tagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.slice(0, MAX_TAGS);
}

/** The server's limit (`parseGroup` in routes/keyrings.ts). */
export const MAX_GROUP_LENGTH = 60;

/** A group as the server stores it, or null for none. */
export function normalizeGroup(raw: string): string | null {
  const group = raw.trim().replace(/\s+/g, ' ').slice(0, MAX_GROUP_LENGTH);
  return group || null;
}

/** The group named as `typed`, spelled as it already is when it exists. */
export function matchGroup(typed: string, known: readonly string[]): string | null {
  const group = normalizeGroup(typed);
  if (!group) return null;
  const key = group.toLocaleLowerCase();
  return known.find((g) => g.toLocaleLowerCase() === key) ?? group;
}

export interface DocGroupSection {
  /** Null for the cards in no group. */
  group: string | null;
  /** Stable across spellings, for remembering whether it is folded. */
  key: string;
  groups: RecentGroup[];
}

/**
 * The cards by the group of their main document, groups alphabetically
 * and the cards in none last. Null when no card has a group, so a list
 * nobody has grouped stays one plain list.
 */
export function sectionByGroup(groups: readonly RecentGroup[]): DocGroupSection[] | null {
  if (!groups.some(({ doc }) => doc.group)) return null;
  const byKey = new Map<string, DocGroupSection>();
  for (const card of groups) {
    const name = card.doc.group ?? null;
    const key = name ? name.toLocaleLowerCase() : '';
    const section = byKey.get(key) ?? { group: name, key, groups: [] };
    section.groups.push(card);
    byKey.set(key, section);
  }
  return [...byKey.values()].sort((a, b) =>
    a.group === null
      ? 1
      : b.group === null
        ? -1
        : a.group.localeCompare(b.group, undefined, { sensitivity: 'base' }),
  );
}

export function tagKey(tag: string): string {
  return tag.toLocaleLowerCase();
}

export function hasTag(doc: RecentDoc, tag: string): boolean {
  const key = tagKey(tag);
  return !!doc.tags?.some((t) => tagKey(t) === key);
}

/** Case and accents don't matter: "uber" finds "Über". */
function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

/** The words of a search; a document has to contain every one. */
export function searchWords(query: string): string[] {
  return fold(query).split(/\s+/).filter(Boolean);
}

export interface DocFilter {
  words: readonly string[];
  /** Tag keys the document must all carry. */
  tags: readonly string[];
}

export function isFiltering(filter: DocFilter): boolean {
  return filter.words.length > 0 || filter.tags.length > 0;
}

/**
 * What a search looks through, folded once rather than on every
 * keystroke: summaries and about texts run to pages.
 */
export function searchText(doc: RecentDoc, projectLabels: readonly string[]): string {
  return fold(
    [
      doc.title,
      doc.group ?? '',
      ...(doc.tags ?? []),
      ...projectLabels,
      doc.summary ?? '',
      doc.about ?? '',
    ].join('\n'),
  );
}

/**
 * A word this long is someone pasting an id; a shorter one would turn up
 * documents whose random id happens to contain it.
 */
const MIN_UID_WORD = 6;

/** Whether a document passes, given its `searchText`. */
export function docMatches(doc: RecentDoc, filter: DocFilter, text: string): boolean {
  if (filter.tags.some((key) => !doc.tags?.some((t) => tagKey(t) === key))) return false;
  if (!filter.words.length) return true;
  const uid = doc.uid.toLocaleLowerCase();
  return filter.words.every(
    (word) => text.includes(word) || (word.length >= MIN_UID_WORD && uid.includes(word)),
  );
}

/**
 * The cards whose main document or any document listed on them passes.
 * A card stays whole: finding a chapter shows the book it belongs to.
 */
export function filterGroups(
  groups: readonly RecentGroup[],
  filter: DocFilter,
  textOf: (doc: RecentDoc) => string,
): RecentGroup[] {
  if (!isFiltering(filter)) return [...groups];
  return groups.filter(({ doc, companions }) =>
    [doc, ...companions].some((d) => docMatches(d, filter, textOf(d))),
  );
}

export interface ProjectSection<P> {
  /** Null for the documents in no project. */
  project: P | null;
  groups: RecentGroup[];
}

/**
 * One section per project, in the order given, then the documents in
 * none. A card in two projects is in both sections. Empty sections are
 * left out.
 */
export function sectionByProject<P extends { id: string }>(
  groups: readonly RecentGroup[],
  projects: readonly P[],
): ProjectSection<P>[] {
  const sections: ProjectSection<P>[] = projects.map((project) => ({
    project,
    groups: groups.filter(({ doc }) => doc.rings?.includes(project.id)),
  }));
  const known = new Set(projects.map((p) => p.id));
  sections.push({
    project: null,
    groups: groups.filter(({ doc }) => !doc.rings?.some((id) => known.has(id))),
  });
  return sections.filter((section) => section.groups.length > 0);
}

export type DocSort = 'opened' | 'changed' | 'name';

/**
 * When a card was last opened or changed: the latest of its documents, as
 * a folder is in use when any document in it is.
 */
export function cardDate(card: RecentGroup, sort: DocSort): number {
  const field = sort === 'changed' ? 'updated_at' : 'visited_at';
  return Math.max(card.doc[field], ...card.companions.map((d) => d[field]));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Cards newest first by date, or by title with numbers in number order ("Part 2" before "Part 10"). */
export function sortCards(cards: readonly RecentGroup[], sort: DocSort): RecentGroup[] {
  return [...cards].sort((a, b) =>
    sort === 'name'
      ? collator.compare(a.doc.title, b.doc.title) || a.doc.uid.localeCompare(b.doc.uid)
      : cardDate(b, sort) - cardDate(a, sort),
  );
}

const SORT_KEY = 'marginalia.home.sort';

export function loadDocSort(): DocSort {
  try {
    const stored = localStorage.getItem(SORT_KEY);
    return stored === 'changed' || stored === 'name' ? stored : 'opened';
  } catch {
    return 'opened';
  }
}

export function saveDocSort(sort: DocSort): void {
  try {
    localStorage.setItem(SORT_KEY, sort);
  } catch {
    // Remembered for this page only.
  }
}

export type DocLayout = 'tiles' | 'list';

const LAYOUT_KEY = 'marginalia.home.layout';
const FOLDED_KEY = 'marginalia.home.foldedGroups';

/** Groups folded on this device, by `foldKey`. */
export function loadFoldedGroups(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]') as unknown;
    return new Set(
      Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

export function saveFoldedGroups(folded: ReadonlySet<string>): void {
  try {
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded]));
  } catch {
    // Remembered for this page only.
  }
}

/** A group within the list shown: a project's, or the whole list's. */
export function foldKey(list: string, groupKey: string): string {
  return `${list}/${groupKey}`;
}

export function loadDocLayout(): DocLayout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'tiles';
  } catch {
    return 'tiles';
  }
}

export function saveDocLayout(layout: DocLayout): void {
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    // Remembered for this page only.
  }
}
