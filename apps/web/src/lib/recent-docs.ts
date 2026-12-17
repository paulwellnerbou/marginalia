/**
 * Tracks every document the current user has opened, in localStorage.
 *
 * Used by the landing page (to render "Recent documents"), and by the
 * ViewPage on mount to record the last-seen time — this lets us surface
 * "new since X" indicators later.
 */

import type { DocumentCover, DocumentCoverImage, DocumentFormat, KeyringDocEntry } from './api.js';

const KEY = 'marginalia.recentDocs';
const REMOVED_KEY = 'marginalia.recentDocs.removed';
// Uncapped on purpose: each entry is the way back to a document's access
// link, and a dropped one leaves the link stored with nothing listing it.
// The card's ✕ is how the list gets shorter.

export interface RecentDoc {
  uid: string;
  title: string;
  role: 'admin' | 'editor' | 'collaborator' | 'reader';
  password_protected: boolean;
  /** Source flavour of the doc. Legacy entries (pre-AsciiDoc support)
   *  default to 'markdown' on read. */
  format: DocumentFormat;
  /** When we last opened it. */
  visited_at: number;
  /** When the doc was last updated on the server (as reported by GET). */
  updated_at: number;
  /** Invite token used to open this doc (undefined for public-only access). */
  invite_token?: string;
  /**
   * Book cover as of the last visit, so the card can render a thumbnail
   * without the landing page having to call the server for every entry.
   * A cover added from another browser only shows up here after the next
   * visit; a stale one 404s and the card falls back to no thumbnail.
   */
  cover?: DocumentCover;
  /**
   * The main document this one belongs with, when it is not that main
   * document itself. The landing page lists it on the main document's card.
   */
  folder_uid?: string;
  /**
   * Local ids of the keyrings holding this document, as of their last
   * pull or of a change made here. Absent means none.
   */
  rings?: string[];
  /** The person's own tags, synced through the rings holding it. */
  tags?: string[];
  /** The one group it is filed under, synced like the tags. */
  group?: string;
  /** Plain text of the summary and about regions, as a ring last reported them. */
  summary?: string;
  about?: string;
}

/** Build the URL we should navigate to when re-opening a recent doc. */
export function openUrlFor(doc: RecentDoc): string {
  return doc.invite_token ? `/d/${doc.uid}/${doc.invite_token}` : `/d/${doc.uid}`;
}

export interface RecentGroup {
  doc: RecentDoc;
  /** Documents that belong with `doc`, by title. */
  companions: RecentDoc[];
}

/**
 * One card per main document, with the documents that belong with it
 * listed on it rather than as cards of their own. A card sits where its
 * most recently opened document would have, so working on an outline
 * keeps its story near the top. A document whose main document is not in
 * the list keeps a card of its own — nothing opened here disappears.
 */
export function groupRecentDocs(docs: readonly RecentDoc[]): RecentGroup[] {
  const listed = new Set(docs.map((d) => d.uid));
  // Insertion order is each group's first appearance, which places its card.
  const groups = new Map<string, { doc?: RecentDoc; companions: RecentDoc[] }>();
  for (const d of docs) {
    const lead =
      d.folder_uid && d.folder_uid !== d.uid && listed.has(d.folder_uid) ? d.folder_uid : d.uid;
    const group = groups.get(lead) ?? { companions: [] };
    if (lead === d.uid) group.doc = d;
    else group.companions.push(d);
    groups.set(lead, group);
  }
  return [...groups.values()].flatMap(({ doc, companions }) =>
    doc ? [{ doc, companions: companions.sort((a, b) => a.title.localeCompare(b.title)) }] : [],
  );
}

export function loadRecentDocs(): RecentDoc[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(coerceRecentDoc);
  } catch {
    return [];
  }
}

export function recordVisit(doc: RecentDoc): void {
  const removed = loadRemovalTombstones();
  if (removed.delete(doc.uid)) saveRemovalTombstones(removed);
  const all = loadRecentDocs();
  const prev = all.find((d) => d.uid === doc.uid);
  // The visit says nothing about rings, tags or the ring-reported texts.
  const rings = doc.rings ?? prev?.rings;
  const tags = doc.tags ?? prev?.tags;
  const group = doc.group ?? prev?.group;
  const summary = doc.summary ?? prev?.summary;
  const about = doc.about ?? prev?.about;
  const list = all.filter((d) => d.uid !== doc.uid);
  list.unshift({
    ...doc,
    ...(rings?.length ? { rings } : {}),
    ...(tags?.length ? { tags } : {}),
    ...(group ? { group } : {}),
    ...(summary ? { summary } : {}),
    ...(about ? { about } : {}),
  });
  save(list);
}

/** Put a document in a group in the local list, or in none. */
export function setRecentDocGroup(uid: string, group: string | null): void {
  save(
    loadRecentDocs().map((d) => {
      if (d.uid !== uid) return d;
      const { group: _, ...rest } = d;
      return group ? { ...rest, group } : rest;
    }),
  );
}

/** Every group in use, in the spelling first seen, alphabetically. */
export function allGroups(docs: readonly RecentDoc[]): string[] {
  return uniqueNames(docs.flatMap((doc) => (doc.group ? [doc.group] : [])));
}

/** Names once each, ignoring case, in the spelling first seen, alphabetically. */
export function uniqueNames(names: Iterable<string>): string[] {
  const seen = new Map<string, string>();
  for (const name of names) {
    if (!seen.has(name.toLocaleLowerCase())) seen.set(name.toLocaleLowerCase(), name);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** Replace a document's tags in the local list. */
export function setRecentDocTags(uid: string, tags: readonly string[]): void {
  save(loadRecentDocs().map((d) => (d.uid === uid ? withTags(d, tags) : d)));
}

function withTags(doc: RecentDoc, tags: readonly string[] | undefined): RecentDoc {
  const { tags: _, ...rest } = doc;
  return tags?.length ? { ...rest, tags: [...tags] } : rest;
}

/** Both lists' tags, the first's spelling winning when two differ only in case. */
export function unionTags(a: readonly string[], b: readonly string[]): string[] {
  const seen = new Set<string>();
  return [...a, ...b].filter((tag) => {
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Every tag in use, in the case first seen, alphabetically. */
export function allTags(docs: readonly RecentDoc[]): string[] {
  const seen = new Map<string, string>();
  for (const doc of docs) {
    for (const tag of doc.tags ?? []) {
      const key = tag.toLocaleLowerCase();
      if (!seen.has(key)) seen.set(key, tag);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function save(list: RecentDoc[]): RecentDoc[] {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* quota exceeded — best-effort */
  }
  return list;
}

/**
 * Record that these documents are now in (`add`) or out of a ring,
 * after a change made from this browser, ahead of the next pull.
 */
export function setRingMembership(uids: readonly string[], ringId: string, add: boolean): void {
  const wanted = new Set(uids);
  const list = loadRecentDocs().map((d) => {
    if (!wanted.has(d.uid)) return d;
    const rest = (d.rings ?? []).filter((id) => id !== ringId);
    return withRings(d, add ? [...rest, ringId] : rest);
  });
  save(list);
}

/** Forget a ring on every entry; its documents stay, in no ring. */
export function dropRingMembership(ringId: string): void {
  save(
    loadRecentDocs().map((d) =>
      withRings(
        d,
        (d.rings ?? []).filter((id) => id !== ringId),
      ),
    ),
  );
}

function withRings(doc: RecentDoc, rings: string[]): RecentDoc {
  const { rings: _, ...rest } = doc;
  return rings.length ? { ...rest, rings } : rest;
}

/**
 * Swap in a rotated invite token. The card re-opens with the token it
 * holds, and opening stores that token — an entry left holding the revoked
 * one would overwrite the working token on the next click.
 */
export function updateRecentDocToken(uid: string, token: string): void {
  const list = loadRecentDocs();
  const entry = list.find((d) => d.uid === uid);
  if (!entry || entry.invite_token === token) return;
  entry.invite_token = token;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* quota exceeded — best-effort */
  }
}

/**
 * Patch the cover on an already-recorded entry. Called right after a
 * cover upload/removal so the landing page reflects it without waiting
 * for the document to be re-opened. No-op for a doc that isn't in the
 * list.
 */
export function updateRecentDocCover(uid: string, cover: DocumentCover | null): void {
  const list = loadRecentDocs();
  const entry = list.find((d) => d.uid === uid);
  if (!entry) return;
  if (cover) entry.cover = cover;
  else delete entry.cover;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* quota exceeded — best-effort */
  }
}

export function removeFromRecent(uid: string): void {
  // Keep a tombstone until a successful keyring pull confirms that the
  // server no longer contains this document. A pull already in flight may
  // otherwise merge its older snapshot after this local removal.
  const removed = loadRemovalTombstones();
  removed.add(uid);
  saveRemovalTombstones(removed);
  const list = loadRecentDocs().filter((d) => d.uid !== uid);
  localStorage.setItem(KEY, JSON.stringify(list));
}

/**
 * Fold a keyring's documents into this browser's list.
 *
 * Which side wins is decided per field by which one is actually better
 * informed. The server holds the synced credential and the document's
 * own state, so `invite_token`, `role`, `cover` and `updated_at` come
 * from there — that is how a token rotated on the laptop reaches the
 * phone. `visited_at` is a fact about *this* browser and is never
 * overwritten, so syncing doesn't reshuffle the list into the order some
 * other device happens to use.
 *
 * Documents in the ring but never opened here sort by when they were
 * added, which lands them below anything actually read on this device.
 */
export function mergeKeyringDocs(
  incoming: KeyringDocEntry[],
  ringId?: string,
  opts: {
    acknowledgeRemovals?: boolean;
    /** A document's tags across every ring that answered, from a pull of them all. */
    tagsOf?: (uid: string) => string[] | undefined;
    /** Likewise its group; null for none, undefined when no ring said. */
    groupOf?: (uid: string) => string | null | undefined;
  } = {},
): RecentDoc[] {
  const byUid = new Map(loadRecentDocs().map((d) => [d.uid, d]));
  const incomingUids = new Set(incoming.map((entry) => entry.doc_uid));
  if (opts.acknowledgeRemovals !== false) acknowledgeRemovals(incomingUids);
  const removed = loadRemovalTombstones();
  for (const uid of removed) byUid.delete(uid);

  for (const entry of incoming) {
    if (removed.has(entry.doc_uid)) continue;
    const local = byUid.get(entry.doc_uid);
    // No local fallback: the server reports cover state authoritatively,
    // so null means the document *has* no cover — not that the ring
    // failed to mention one. Falling back would keep a cover removed on
    // another device on this card, pointing at a detached asset.
    const cover = entry.cover;
    // An older server says nothing of these, and then this browser's stand.
    // Every change is written to all rings holding a document, so they only
    // differ when a write failed or an older client filed it; their union
    // keeps a tag rather than letting whichever ring came last drop it.
    const inOtherRings = !!local?.rings?.some((id) => id !== ringId);
    const tags =
      opts.tagsOf?.(entry.doc_uid) ??
      (entry.tags === undefined
        ? local?.tags
        : inOtherRings
          ? unionTags(entry.tags, local?.tags ?? [])
          : entry.tags);
    // One group, so no union: a ring that names one beats one that names none.
    const fromPull = opts.groupOf?.(entry.doc_uid);
    const group =
      fromPull !== undefined
        ? fromPull
        : entry.group === undefined
          ? (local?.group ?? null)
          : (entry.group ?? (inOtherRings ? (local?.group ?? null) : null));
    const summary = entry.summary !== undefined ? entry.summary : (local?.summary ?? null);
    const about = entry.about !== undefined ? entry.about : (local?.about ?? null);
    const merged: RecentDoc = {
      uid: entry.doc_uid,
      title: entry.title ?? local?.title ?? entry.doc_uid.slice(0, 8),
      // A null role means the invite was revoked or rotated elsewhere.
      // Keep showing what this browser last knew rather than silently
      // demoting the card to reader — opening it is what settles it.
      role: entry.role ?? local?.role ?? 'reader',
      password_protected: entry.password_protected,
      format: entry.format,
      visited_at: local?.visited_at ?? entry.added_at,
      updated_at: Math.max(entry.updated_at, local?.updated_at ?? 0),
      invite_token: entry.invite_token,
      ...(cover ? { cover } : {}),
      ...(tags?.length ? { tags } : {}),
      ...(group ? { group } : {}),
      ...(summary ? { summary } : {}),
      ...(about ? { about } : {}),
      // The server's answer when it gives one (null: stands alone); an
      // older server says nothing, and then this browser's is all there is.
      ...(entry.folder_uid !== undefined
        ? entry.folder_uid
          ? { folder_uid: entry.folder_uid }
          : {}
        : local?.folder_uid
          ? { folder_uid: local.folder_uid }
          : {}),
    };
    const rings = (local?.rings ?? []).filter((id) => id !== ringId);
    byUid.set(entry.doc_uid, withRings(merged, ringId ? [...rings, ringId] : rings));
  }

  // The snapshot is the whole ring: a document it lacks has left it.
  if (ringId) {
    for (const [uid, doc] of byUid) {
      if (incomingUids.has(uid) || !doc.rings?.includes(ringId)) continue;
      byUid.set(
        uid,
        withRings(
          doc,
          doc.rings.filter((id) => id !== ringId),
        ),
      );
    }
  }

  return save([...byUid.values()].sort((a, b) => b.visited_at - a.visited_at));
}

/**
 * Absence from a successful server snapshot acknowledges a deletion.
 * Entries still present may come from a pull that began before the
 * delete; they stay filtered until a later pull confirms the server
 * caught up. With several rings, `present` has to cover all of them: a
 * ring that never held the document says nothing about one that did.
 */
export function acknowledgeRemovals(present: ReadonlySet<string>): void {
  const removed = loadRemovalTombstones();
  let changed = false;
  for (const uid of removed) {
    if (present.has(uid)) continue;
    removed.delete(uid);
    changed = true;
  }
  if (changed) saveRemovalTombstones(removed);
}

function loadRemovalTombstones(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(REMOVED_KEY) ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((uid): uid is string => typeof uid === 'string'));
  } catch {
    return new Set();
  }
}

function saveRemovalTombstones(removed: Set<string>): void {
  try {
    if (removed.size === 0) localStorage.removeItem(REMOVED_KEY);
    else localStorage.setItem(REMOVED_KEY, JSON.stringify([...removed]));
  } catch {
    /* quota exceeded — best-effort */
  }
}

const VALID_ROLES = new Set<RecentDoc['role']>(['admin', 'editor', 'collaborator', 'reader']);
const VALID_FORMATS = new Set<DocumentFormat>(['markdown', 'asciidoc', 'html']);

/**
 * Validate a stored entry. Returns a one-element array on success,
 * empty on garbage. Invalid or legacy shapes are dropped (except for
 * missing `format`, which defaults to markdown so pre-AsciiDoc
 * entries keep working).
 */
function coerceRecentDoc(v: unknown): RecentDoc[] {
  if (!v || typeof v !== 'object') return [];
  const r = v as Record<string, unknown>;
  if (
    typeof r.uid !== 'string' ||
    typeof r.title !== 'string' ||
    typeof r.visited_at !== 'number' ||
    typeof r.updated_at !== 'number' ||
    typeof r.password_protected !== 'boolean' ||
    typeof r.role !== 'string' ||
    !VALID_ROLES.has(r.role as RecentDoc['role'])
  ) {
    return [];
  }
  const format: DocumentFormat = VALID_FORMATS.has(r.format as DocumentFormat)
    ? (r.format as DocumentFormat)
    : 'markdown';
  const cover = coerceCover(r.cover);
  const out: RecentDoc = {
    uid: r.uid,
    title: r.title,
    role: r.role as RecentDoc['role'],
    password_protected: r.password_protected,
    format,
    visited_at: r.visited_at,
    updated_at: r.updated_at,
    ...(typeof r.invite_token === 'string' ? { invite_token: r.invite_token } : {}),
    ...(cover ? { cover } : {}),
    ...(typeof r.folder_uid === 'string' ? { folder_uid: r.folder_uid } : {}),
  };
  const rings = Array.isArray(r.rings)
    ? r.rings.filter((id): id is string => typeof id === 'string')
    : [];
  const tags = Array.isArray(r.tags)
    ? r.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
    : [];
  return [
    {
      ...out,
      ...(rings.length ? { rings } : {}),
      ...(tags.length ? { tags } : {}),
      ...(typeof r.group === 'string' && r.group ? { group: r.group } : {}),
      ...(typeof r.summary === 'string' && r.summary ? { summary: r.summary } : {}),
      ...(typeof r.about === 'string' && r.about ? { about: r.about } : {}),
    },
  ];
}

function coerceCover(v: unknown): DocumentCover | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  if (typeof c.ref_name !== 'string' || typeof c.asset_id !== 'string') return null;
  return {
    ref_name: c.ref_name,
    asset_id: c.asset_id,
    mime: typeof c.mime === 'string' ? c.mime : 'application/octet-stream',
    thumbnail: coerceCoverImage(c.thumbnail),
  };
}

function coerceCoverImage(v: unknown): DocumentCoverImage | null {
  if (!v || typeof v !== 'object') return null;
  const image = v as Record<string, unknown>;
  if (typeof image.ref_name !== 'string' || typeof image.asset_id !== 'string') return null;
  return {
    ref_name: image.ref_name,
    asset_id: image.asset_id,
    mime: typeof image.mime === 'string' ? image.mime : 'application/octet-stream',
  };
}
