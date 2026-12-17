import type { Database } from 'bun:sqlite';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { readClientId, readIdentity } from '../auth.js';
import type { ServerConfig } from '../config.js';
import { COVER_THUMBNAIL_REF } from '../cover.js';
import type { DocumentFormat, InviteRole, KeyringRow } from '../db.js';
import { docMetaTexts } from '../doc-meta-text.js';
import type { GitStore } from '../git-store.js';
import { readNameSetAt } from '../group-links.js';
import { newKeyringToken, newPairingCode } from '../ids.js';
import { clientKey, FixedWindowRateLimiter } from '../rate-limit.js';
import { revokeRingAgents, revokeUncoveredAgentInvites } from './agent-keys.js';

/**
 * Keyrings — one person's documents across their several devices.
 *
 * The deliberate non-feature here: none of this authorizes anything.
 * `authorize()` never reads these tables, and holding a keyring token
 * lets you fetch a list of invite tokens, not a document. Access is
 * still the per-document capability URL it always was; the keyring only
 * spares you from carrying each one to each device by hand.
 *
 * That is what keeps it small — no grants, no per-document ACL, no
 * migration of existing invite links — and it is also the security
 * boundary worth stating plainly: a leaked keyring token is equivalent
 * to leaking every access link inside it at once. Hence the pairing
 * code, so the standing secret never has to be shown, typed, or
 * photographed.
 */

export const KEYRING_HEADER = 'x-marginalia-keyring';

/** Ceiling on documents in one keyring. Guards the unbounded PUT loop. */
const MAX_KEYRING_DOCS = 500;

/**
 * How stale `updated_at` is allowed to get before a pull refreshes it.
 * A pull is the only sign of life a ring gets from a device that just
 * reads, and idle rings are swept (`sweepIdleKeyrings`) — but writing on
 * every page load would be a write per pull for a timestamp nobody reads
 * to the day. A coarse heartbeat is enough to tell alive from abandoned.
 */
const KEYRING_TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Single key for the server-wide redeem counter. */
const GLOBAL_BUCKET = '*';

export interface KeyringDeps {
  db: Database;
  config: ServerConfig;
  store: GitStore;
}

interface Limiters {
  redeemPerClient: FixedWindowRateLimiter;
  redeemGlobal: FixedWindowRateLimiter;
  createPerClient: FixedWindowRateLimiter;
}

/** 429 with a `Retry-After`, so a client can back off rather than spin. */
function tooManyRequests(c: Context, retryAfterSec: number, error: string) {
  c.header('Retry-After', String(retryAfterSec));
  return c.json({ error, retry_after: retryAfterSec }, 429);
}

interface KeyringDocWire {
  doc_uid: string;
  invite_token: string;
  title: string | null;
  role: InviteRole | null;
  format: DocumentFormat;
  password_protected: boolean;
  /** The folder's main document, so a device can group the ring by folder. */
  folder_uid: string | null;
  updated_at: number;
  added_at: number;
  /** The person's own labels for the document, in this ring. */
  tags: string[];
  /** The one group the person filed it under in this ring, if any. */
  group: string | null;
  /** Plain text of the source's summary and about regions, to search by. */
  summary: string | null;
  about: string | null;
  cover: {
    ref_name: string;
    asset_id: string;
    mime: string;
    thumbnail: { ref_name: string; asset_id: string; mime: string } | null;
  } | null;
}

export function keyringsRouter(deps: KeyringDeps): Hono {
  const r = new Hono();
  // Per-router instances: one process, one set of counters, and tests
  // get a fresh app (and so fresh limits) per case.
  const limits: Limiters = {
    redeemPerClient: new FixedWindowRateLimiter({
      limit: deps.config.pairingRedeemPerClient,
      windowMs: deps.config.pairingRedeemWindowMs,
    }),
    redeemGlobal: new FixedWindowRateLimiter({
      limit: deps.config.pairingRedeemGlobal,
      windowMs: deps.config.pairingRedeemWindowMs,
    }),
    createPerClient: new FixedWindowRateLimiter({
      limit: deps.config.keyringCreatePerClient,
      windowMs: deps.config.keyringCreateWindowMs,
    }),
  };

  r.post('/keyrings', async (c) => createKeyring(c, deps, limits));
  r.get('/keyrings/self', async (c) => readKeyring(c, deps));
  r.patch('/keyrings/self', async (c) => renameKeyring(c, deps));
  r.delete('/keyrings/self', async (c) => deleteKeyring(c, deps));
  r.post('/keyrings/self/rotate', async (c) => rotateKeyring(c, deps));
  r.put('/keyrings/self/docs/:uid', async (c) => putKeyringDoc(c, deps));
  r.patch('/keyrings/self/docs/:uid', async (c) => patchKeyringDoc(c, deps));
  r.delete('/keyrings/self/docs/:uid', async (c) => deleteKeyringDoc(c, deps));
  r.post('/keyrings/self/pairings', async (c) => createPairing(c, deps));
  r.post('/pairings/redeem', async (c) => redeemPairing(c, deps, limits));

  return r;
}

/** Resolve the caller's keyring from the header, or null. */
export function readKeyringRow(db: Database, c: Context): KeyringRow | null {
  const token = c.req.header(KEYRING_HEADER);
  if (!token) return null;
  const row = db.prepare('SELECT * FROM keyrings WHERE token = ?').get(token) as
    | KeyringRow
    | undefined;
  return row ?? null;
}

function touch(db: Database, token: string): void {
  db.prepare('UPDATE keyrings SET updated_at = ? WHERE token = ?').run(Date.now(), token);
}

/** The liveness heartbeat a pull gives a ring, at most once a day. */
export function touchKeyringIfStale(db: Database, ring: KeyringRow): void {
  if (Date.now() - ring.updated_at > KEYRING_TOUCH_INTERVAL_MS) touch(db, ring.token);
}

export async function safeJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body = (await c.req.json()) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
  } catch {
    return null;
  }
}

// --- POST /api/keyrings ----------------------------------------------

/**
 * Mint a keyring for the calling device, adopting its current identity
 * so nothing is lost by turning one on: the clientId it has been
 * authoring comments under becomes the shared one, rather than every
 * device switching to a new identity and orphaning past authorship.
 *
 * `docs` seeds the ring from what this browser already holds — the
 * device that creates the keyring is usually the one with the full list.
 */
async function createKeyring(c: Context, { db, config, store }: KeyringDeps, limits: Limiters) {
  // Unauthenticated and it writes rows, so it gets a ceiling too — not
  // for secrecy (there is nothing to guess) but so one client cannot
  // fill the table.
  const who = clientKey(c, config.trustedProxyHops);
  const quota = limits.createPerClient.check(who);
  if (!quota.allowed) return tooManyRequests(c, quota.retryAfterSec, 'too-many-keyrings');

  const identity = readIdentity(c.req.raw.headers);
  if (!identity) return c.json({ error: 'identity-required' }, 400);
  const body = (await safeJson(c)) ?? {};
  // Refused before it counts: a bad label creates nothing.
  const label = parseLabel(body.label);
  if (label === undefined) return c.json({ error: 'invalid-label' }, 400);
  limits.createPerClient.record(who);
  sweepIdleKeyrings(db, config.keyringIdleTtlMs);

  const seeds = parseDocSeeds(body.docs);

  const token = newKeyringToken();
  const now = Date.now();
  const nameSetAt = readNameSetAt(c.req.raw.headers, now);
  db.prepare(
    `INSERT INTO keyrings
       (token, client_id, display_name, display_name_set_at, created_at, updated_at, label)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(token, identity.clientId, identity.displayName, nameSetAt, now, now, label);

  for (const seed of seeds.slice(0, MAX_KEYRING_DOCS)) {
    if (!inviteMatchesDoc(db, seed.doc_uid, seed.invite_token)) continue;
    db.prepare(
      `INSERT OR REPLACE INTO keyring_docs
         (keyring_token, doc_uid, invite_token, title, added_at, tags, group_name)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      token,
      seed.doc_uid,
      seed.invite_token,
      seed.title,
      now,
      storedTags(seed.tags ?? []),
      seed.group ?? null,
    );
  }

  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      token,
      client_id: identity.clientId,
      display_name: identity.displayName,
      display_name_set_at: nameSetAt,
      label,
      docs: listKeyringDocs(db, store, token),
    },
    201,
  );
}

// --- GET /api/keyrings/self ------------------------------------------

async function readKeyring(c: Context, { db, config, store }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);
  touchKeyringIfStale(db, ring);
  c.header('Cache-Control', 'no-store');
  return c.json({
    client_id: ring.client_id,
    display_name: ring.display_name,
    display_name_set_at: ring.display_name_set_at ?? null,
    label: ring.label,
    updated_at: ring.updated_at,
    // So the client can say how long an unused ring lasts without
    // hardcoding a number that a deployment is free to change.
    idle_ttl_ms: config.keyringIdleTtlMs,
    docs: listKeyringDocs(db, store, ring.token),
  });
}

// --- PATCH /api/keyrings/self ----------------------------------------

/**
 * The keyring is authoritative for the display name and its label, so a
 * rename has to land here to reach the other devices — they adopt it on
 * their next pull. Renaming *within* a document still goes through the
 * per-document path in authorize(); this only keeps the ring in step.
 * Either field may come alone.
 */
async function renameKeyring(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);
  if (!('display_name' in body) && !('label' in body)) {
    return c.json({ error: 'invalid-body' }, 400);
  }

  const now = Date.now();
  let name = ring.display_name;
  let setAt = ring.display_name_set_at ?? null;
  if ('display_name' in body) {
    name = typeof body.display_name === 'string' ? body.display_name.trim() : '';
    if (name.length < 1 || name.length > 80) return c.json({ error: 'invalid-display-name' }, 400);
    // A rename is chosen now unless the device says when; clamped like the
    // per-document header, so a fast clock cannot win every later dispute.
    const raw = body.display_name_set_at;
    setAt =
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
        ? Math.min(Math.floor(raw), now)
        : now;
  }
  let label = ring.label;
  if ('label' in body) {
    const parsed = parseLabel(body.label);
    if (parsed === undefined) return c.json({ error: 'invalid-label' }, 400);
    label = parsed;
  }

  db.prepare(
    `UPDATE keyrings SET display_name = ?, display_name_set_at = ?, label = ?, updated_at = ?
      WHERE token = ?`,
  ).run(name, setAt, label, now, ring.token);
  return c.json({ display_name: name, display_name_set_at: setAt, label });
}

// --- DELETE /api/keyrings/self ---------------------------------------

/**
 * Destroy the ring: its document rows, its outstanding pairing code, and
 * the token itself.
 *
 * Distinct from a device disconnecting, which is local-only on purpose —
 * the other devices are still using the ring. This is the action for
 * when nobody is: the server holds a copy of every invite token in the
 * ring, and without a way to say "done with this" those copies outlive
 * the last device that cared about them.
 *
 * Revokes nothing. Each device keeps the invite tokens in its own
 * localStorage and its documents open exactly as before; what ends is
 * the syncing between them.
 */
async function deleteKeyring(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);
  purgeKeyring(db, ring.token);
  return c.body(null, 204);
}

// --- POST /api/keyrings/self/rotate ----------------------------------

/**
 * Replace the token, keeping the documents and identity. The escape
 * hatch for a keyring you believe leaked — and the reason it is worth
 * having is that the alternative, rotating the admin invite of every
 * document one at a time, is exactly the chore this feature exists to
 * remove.
 *
 * Insert-then-move-then-delete, so the rows are never briefly ownerless.
 * Outstanding pairing codes and agent keys die with the old token: a
 * rotation is a response to compromise, and whoever held the token could
 * have minted either.
 */
async function rotateKeyring(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);

  const fresh = newKeyringToken();
  const now = Date.now();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO keyrings
         (token, client_id, display_name, display_name_set_at, created_at, updated_at, label)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      fresh,
      ring.client_id,
      ring.display_name,
      ring.display_name_set_at ?? null,
      ring.created_at,
      now,
      ring.label,
    );
    db.prepare('UPDATE keyring_docs SET keyring_token = ? WHERE keyring_token = ?').run(
      fresh,
      ring.token,
    );
    revokeRingAgents(db, ring.token);
    db.prepare('DELETE FROM keyring_pairings WHERE keyring_token = ?').run(ring.token);
    db.prepare('DELETE FROM keyrings WHERE token = ?').run(ring.token);
  })();

  c.header('Cache-Control', 'no-store');
  return c.json({
    token: fresh,
    client_id: ring.client_id,
    display_name: ring.display_name,
    label: ring.label,
  });
}

// --- PUT /api/keyrings/self/docs/:uid --------------------------------

async function putKeyringDoc(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);

  const docUid = c.req.param('uid');
  if (!docUid) return c.json({ error: 'not-found' }, 404);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);
  const inviteToken = typeof body.invite_token === 'string' ? body.invite_token : '';
  if (!inviteToken) return c.json({ error: 'invite-token-required' }, 400);

  // The token has to be a real invite on this document. Not an
  // authorization check — anyone holding the token could use it directly
  // — just a guard against junk rows that would 404 on another device
  // with no way to tell why.
  const kind = inviteKind(db, docUid, inviteToken);
  if (!kind) return c.json({ error: 'invite-not-found' }, 404);
  // A group link opens nothing on another device; the personal link it
  // minted is what belongs in the ring.
  if (kind === 'group') return c.json({ error: 'group-link-not-storable' }, 400);

  // Owners open their own documents through a lesser link to see what a
  // reviewer sees, and every view pushes the link it used. Taking that
  // over a live admin link would demote every device and the ring's agents.
  const held = db
    .prepare('SELECT invite_token FROM keyring_docs WHERE keyring_token = ? AND doc_uid = ?')
    .get(ring.token, docUid) as { invite_token: string } | null;
  const keep = kind !== 'admin' && !!held && inviteKind(db, docUid, held.invite_token) === 'admin';

  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) || null : null;
  // Absent leaves the ring's tags and group alone: a visit pushes the link,
  // not what this device last knew of them.
  const tags = 'tags' in body ? parseTags(body.tags) : undefined;
  if (tags === null) return c.json({ error: 'invalid-tags' }, 400);
  const group = 'group' in body ? parseGroup(body.group) : KEEP;
  if (group === undefined) return c.json({ error: 'invalid-group' }, 400);
  const stored = keep && held ? held.invite_token : inviteToken;
  const filing = { ...(tags ? { tags } : {}), ...(group === KEEP ? {} : { group }) };
  if (upsertKeyringDoc(db, ring.token, docUid, stored, title, filing) === 'full') {
    return c.json({ error: 'keyring-full' }, 409);
  }
  revokeUncoveredAgentInvites(db, ring.token, docUid);

  return c.json({ ok: true }, 200);
}

// --- PATCH /api/keyrings/self/docs/:uid ------------------------------

/**
 * Set a document's tags or group in this ring, or both. Each given replaces
 * the one held; one left out stays as it is.
 */
async function patchKeyringDoc(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);
  const docUid = c.req.param('uid');
  if (!docUid) return c.json({ error: 'not-found' }, 404);

  const body = await safeJson(c);
  if (!body || !('tags' in body || 'group' in body)) {
    return c.json({ error: 'invalid-body' }, 400);
  }
  const tags = 'tags' in body ? parseTags(body.tags) : undefined;
  if (tags === null) return c.json({ error: 'invalid-tags' }, 400);
  const group = 'group' in body ? parseGroup(body.group) : KEEP;
  if (group === undefined) return c.json({ error: 'invalid-group' }, 400);

  const held = db
    .prepare('SELECT tags, group_name FROM keyring_docs WHERE keyring_token = ? AND doc_uid = ?')
    .get(ring.token, docUid) as { tags: string | null; group_name: string | null } | null;
  if (!held) return c.json({ error: 'not-found' }, 404);
  const nextTags = tags ?? readTags(held.tags);
  const nextGroup = group === KEEP ? held.group_name : group;
  db.prepare(
    'UPDATE keyring_docs SET tags = ?, group_name = ? WHERE keyring_token = ? AND doc_uid = ?',
  ).run(storedTags(nextTags), nextGroup, ring.token, docUid);
  touch(db, ring.token);
  return c.json({ tags: nextTags, group: nextGroup });
}

// --- DELETE /api/keyrings/self/docs/:uid -----------------------------

async function deleteKeyringDoc(c: Context, { db }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);

  const docUid = c.req.param('uid');
  if (!docUid) return c.json({ error: 'not-found' }, 404);

  db.prepare('DELETE FROM keyring_docs WHERE keyring_token = ? AND doc_uid = ?').run(
    ring.token,
    docUid,
  );
  revokeUncoveredAgentInvites(db, ring.token, docUid);
  touch(db, ring.token);
  return c.body(null, 204);
}

// --- POST /api/keyrings/self/pairings --------------------------------

/**
 * Mint a short-lived code that hands this keyring to another device.
 *
 * Only one code is outstanding per keyring: minting drops the previous
 * one, so the code on the screen is always the only one that works and
 * closing the dialog without using it doesn't leave a live credential
 * behind. Expired rows from other keyrings are swept here too — there
 * is no scheduler in this server, and this is the one endpoint whose
 * traffic is proportional to the table's growth.
 */
async function createPairing(c: Context, { db, config }: KeyringDeps) {
  const ring = readKeyringRow(db, c);
  if (!ring) return c.json({ error: 'not-found' }, 404);

  const now = Date.now();
  db.prepare('DELETE FROM keyring_pairings WHERE expires_at < ? OR keyring_token = ?').run(
    now,
    ring.token,
  );

  const code = newPairingCode();
  const expiresAt = now + config.keyringPairingTtlMs;
  db.prepare(
    `INSERT INTO keyring_pairings (code, keyring_token, created_at, expires_at)
     VALUES (?, ?, ?, ?)`,
  ).run(code, ring.token, now, expiresAt);

  c.header('Cache-Control', 'no-store');
  return c.json({ code, expires_at: expiresAt }, 201);
}

// --- POST /api/pairings/redeem ---------------------------------------

/**
 * Exchange a pairing code for the keyring token. Unauthenticated by
 * design — the calling device has nothing yet; the code is the proof.
 *
 * Single-use: the row is deleted inside the same transaction that reads
 * it, so two devices racing on one code cannot both win.
 *
 * This is the only route where guessing wins something, so it carries
 * two counters. Only *failures* are recorded: a real pairing succeeds on
 * the first try and spends nothing, which is what lets the limits sit
 * low enough to matter without ever getting in a user's way.
 *
 * The global counter is the one that actually bounds a brute force —
 * per-client limits assume the client can be identified, and an attacker
 * picks their own source addresses. It is set high enough that the
 * collateral case (an attacker burning the global budget and blocking
 * real pairings for the rest of the window) needs a deliberate flood
 * rather than background noise; access links still work throughout, so
 * the degraded state is "pairing is unavailable for a few minutes", not
 * "locked out".
 */
async function redeemPairing(c: Context, { db, config, store }: KeyringDeps, limits: Limiters) {
  const who = clientKey(c, config.trustedProxyHops);
  const perClient = limits.redeemPerClient.check(who);
  if (!perClient.allowed) return tooManyRequests(c, perClient.retryAfterSec, 'too-many-attempts');
  const global = limits.redeemGlobal.check(GLOBAL_BUCKET);
  if (!global.allowed) return tooManyRequests(c, global.retryAfterSec, 'too-many-attempts');

  const fail = (status: 400 | 404, error: string) => {
    limits.redeemPerClient.record(who);
    limits.redeemGlobal.record(GLOBAL_BUCKET);
    return c.json({ error }, status);
  };

  const body = await safeJson(c);
  if (!body) return fail(400, 'invalid-body');
  const raw = typeof body.code === 'string' ? body.code : '';
  const code = normalizePairingCode(raw);
  if (!code) return fail(400, 'invalid-code');

  const claim = db.transaction(() => {
    const row = db.prepare('SELECT * FROM keyring_pairings WHERE code = ?').get(code) as
      | { code: string; keyring_token: string; expires_at: number }
      | undefined;
    if (!row) return null;
    db.prepare('DELETE FROM keyring_pairings WHERE code = ?').run(code);
    if (row.expires_at < Date.now()) return null;
    return row;
  })();
  if (!claim) return fail(404, 'invalid-code');

  const ring = db.prepare('SELECT * FROM keyrings WHERE token = ?').get(claim.keyring_token) as
    | KeyringRow
    | undefined;
  if (!ring) return fail(404, 'invalid-code');

  // The device leaves its own client id for the ring's. Thread bookmarks are
  // kept per client id, so the ones it set before pairing come along rather
  // than staying behind under an id nothing sends any more. A device that
  // already authors under another ring's id keeps it, and its bookmarks.
  const previousClientId = readClientId(c.req.raw.headers);
  if (body.keep_client_id !== true && previousClientId && previousClientId !== ring.client_id) {
    moveThreadBookmarks(db, previousClientId, ring.client_id);
  }

  c.header('Cache-Control', 'no-store');
  return c.json({
    token: ring.token,
    client_id: ring.client_id,
    display_name: ring.display_name,
    display_name_set_at: ring.display_name_set_at ?? null,
    label: ring.label,
    docs: listKeyringDocs(db, store, ring.token),
  });
}

// --- helpers ---------------------------------------------------------

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 40;

/**
 * Tags as given, trimmed, inner whitespace collapsed, and without a repeat
 * that differs only in case. Null when it is not a list of short strings.
 */
export function parseTags(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    const tag = entry.trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) return null;
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out.length > MAX_TAGS ? null : out;
}

const MAX_GROUP_LENGTH = 60;

/** Stands for a group the request did not mention, as against one it cleared. */
const KEEP: unique symbol = Symbol('keep');

/**
 * A group, trimmed with inner whitespace collapsed; null for none (null or
 * blank); undefined when it is not an acceptable name.
 */
export function parseGroup(raw: unknown): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const group = raw.trim().replace(/\s+/g, ' ');
  if (!group) return null;
  return group.length > MAX_GROUP_LENGTH ? undefined : group;
}

function storedTags(tags: readonly string[]): string | null {
  return tags.length ? JSON.stringify(tags) : null;
}

function readTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    return parseTags(JSON.parse(raw)) ?? [];
  } catch {
    return [];
  }
}

/** Longest label accepted; it is a tab name, not a description. */
const MAX_LABEL_LENGTH = 60;

/** A label, null for none (absent or blank), undefined when unacceptable. */
function parseLabel(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const label = raw.trim();
  if (!label) return null;
  return label.length > MAX_LABEL_LENGTH ? undefined : label;
}

function moveThreadBookmarks(db: Database, from: string, to: string): void {
  db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO thread_bookmarks (doc_uid, client_id, thread_id, created_at)
       SELECT doc_uid, ?, thread_id, created_at FROM thread_bookmarks WHERE client_id = ?`,
    ).run(to, from);
    db.prepare('DELETE FROM thread_bookmarks WHERE client_id = ?').run(from);
  })();
}

/** Erase one ring and everything hanging off it. */
function purgeKeyring(db: Database, token: string): void {
  db.transaction(() => {
    revokeRingAgents(db, token);
    db.prepare('DELETE FROM keyring_docs WHERE keyring_token = ?').run(token);
    db.prepare('DELETE FROM keyring_pairings WHERE keyring_token = ?').run(token);
    db.prepare('DELETE FROM keyrings WHERE token = ?').run(token);
  })();
}

/**
 * Drop rings nobody has pulled or changed in `keyringIdleTtlMs`.
 *
 * Explicit deletion only helps the people who remember to ask for it,
 * and the rings that most need clearing are exactly the ones nobody is
 * thinking about — a browser wiped, a phone replaced, a laptop that
 * never came back. Losing one costs a re-pair, never access: the invite
 * tokens that open the documents live in each device's localStorage, and
 * a 404 on the next pull makes that device forget the dead token and
 * offer to sync again.
 *
 * Runs here because there is no scheduler in this server and this is the
 * endpoint whose traffic is proportional to the table's growth — a new
 * ring pays for the expired ones it makes room for, the same bargain
 * `createPairing` strikes for codes.
 */
function sweepIdleKeyrings(db: Database, idleTtlMs: number): void {
  const cutoff = Date.now() - idleTtlMs;
  const stale = 'SELECT token FROM keyrings WHERE updated_at < ?';
  db.transaction(() => {
    const tokens = db.prepare(stale).all(cutoff) as Array<{ token: string }>;
    for (const { token } of tokens) revokeRingAgents(db, token);
    db.prepare(`DELETE FROM keyring_docs WHERE keyring_token IN (${stale})`).run(cutoff);
    db.prepare(`DELETE FROM keyring_pairings WHERE keyring_token IN (${stale})`).run(cutoff);
    db.prepare('DELETE FROM keyrings WHERE updated_at < ?').run(cutoff);
  })();
}

/**
 * Join through to `documents` so a paired device gets titles, formats
 * and covers without a request per document — and so rows for documents
 * that have since been deleted simply fall out of the list. Deletion
 * doesn't cascade into keyrings (the document routes have no idea these
 * tables exist), which makes the inner join the thing that keeps a
 * keyring honest.
 */
function listKeyringDocs(db: Database, store: GitStore, keyringToken: string): KeyringDocWire[] {
  const rows = db
    .prepare(
      `SELECT kd.doc_uid, kd.invite_token, kd.title, kd.added_at, kd.tags, kd.group_name,
              d.format, d.updated_at, d.folder_uid, gate.password_hash, d.cover_ref,
              i.role AS role,
              da.ref_name AS cover_ref_name, da.asset_id AS cover_asset_id,
              da.mime AS cover_mime,
              thumb.ref_name AS thumbnail_ref_name,
              thumb.asset_id AS thumbnail_asset_id,
              thumb.mime AS thumbnail_mime
         FROM keyring_docs kd
         JOIN documents d ON d.uid = kd.doc_uid
         -- A folder document's role and password are its main document's.
         JOIN documents gate ON gate.uid = COALESCE(d.folder_uid, d.uid)
         LEFT JOIN invites i ON i.token = kd.invite_token AND i.doc_uid = gate.uid
         LEFT JOIN document_assets da
                ON da.doc_uid = d.uid AND da.ref_name = d.cover_ref
         LEFT JOIN document_assets thumb
                ON thumb.doc_uid = d.uid AND thumb.ref_name = ?
        WHERE kd.keyring_token = ?
        ORDER BY d.updated_at DESC`,
    )
    .all(COVER_THUMBNAIL_REF, keyringToken) as Array<{
    doc_uid: string;
    invite_token: string;
    title: string | null;
    added_at: number;
    tags: string | null;
    group_name: string | null;
    format: DocumentFormat;
    updated_at: number;
    folder_uid: string | null;
    password_hash: string | null;
    cover_ref: string | null;
    role: InviteRole | null;
    cover_ref_name: string | null;
    cover_asset_id: string | null;
    cover_mime: string | null;
    thumbnail_ref_name: string | null;
    thumbnail_asset_id: string | null;
    thumbnail_mime: string | null;
  }>;

  const texts = docMetaTexts(
    db,
    store,
    rows.map((row) => ({ uid: row.doc_uid, format: row.format })),
  );
  return rows.map((row) => ({
    doc_uid: row.doc_uid,
    invite_token: row.invite_token,
    title: row.title,
    // NULL when the invite was revoked or rotated from another device.
    // Surfaced rather than hidden: the entry still opens, it just won't
    // grant what it used to, and the client says so on the card.
    role: row.role,
    format: row.format,
    password_protected: row.password_hash !== null,
    folder_uid: row.folder_uid,
    updated_at: row.updated_at,
    added_at: row.added_at,
    tags: readTags(row.tags),
    group: row.group_name,
    summary: texts.get(row.doc_uid)?.summary ?? null,
    about: texts.get(row.doc_uid)?.about ?? null,
    cover:
      row.cover_ref_name && row.cover_asset_id
        ? {
            ref_name: row.cover_ref_name,
            asset_id: row.cover_asset_id,
            mime: row.cover_mime ?? 'application/octet-stream',
            thumbnail:
              row.thumbnail_ref_name && row.thumbnail_asset_id
                ? {
                    ref_name: row.thumbnail_ref_name,
                    asset_id: row.thumbnail_asset_id,
                    mime: row.thumbnail_mime ?? 'application/octet-stream',
                  }
                : null,
          }
        : null,
  }));
}

/**
 * Record (or refresh) one document in a ring. The title only ever
 * improves: a push without one keeps the title already held.
 */
export function upsertKeyringDoc(
  db: Database,
  ringToken: string,
  docUid: string,
  inviteToken: string,
  title: string | null,
  /** Replace the ring's tags or group; one left out keeps what the ring holds. */
  filing: { tags?: readonly string[]; group?: string | null } = {},
): 'ok' | 'full' {
  const existing = db
    .prepare('SELECT 1 FROM keyring_docs WHERE keyring_token = ? AND doc_uid = ?')
    .get(ringToken, docUid);
  if (!existing) {
    const { n } = db
      .prepare('SELECT count(*) AS n FROM keyring_docs WHERE keyring_token = ?')
      .get(ringToken) as { n: number };
    if (n >= MAX_KEYRING_DOCS) return 'full';
  }
  db.prepare(
    `INSERT INTO keyring_docs
       (keyring_token, doc_uid, invite_token, title, added_at, tags, group_name)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(keyring_token, doc_uid)
       DO UPDATE SET invite_token = excluded.invite_token,
                     title = COALESCE(excluded.title, keyring_docs.title),
                     tags = CASE WHEN ? THEN excluded.tags ELSE keyring_docs.tags END,
                     group_name = CASE WHEN ? THEN excluded.group_name
                                       ELSE keyring_docs.group_name END`,
  ).run(
    ringToken,
    docUid,
    inviteToken,
    title,
    Date.now(),
    storedTags(filing.tags ?? []),
    filing.group ?? null,
    filing.tags ? 1 : 0,
    filing.group !== undefined ? 1 : 0,
  );
  touch(db, ringToken);
  return 'ok';
}

/** A folder document's invites are its main document's. */
function inviteKind(db: Database, docUid: string, inviteToken: string): string | null {
  const row = db
    .prepare(
      `SELECT i.kind FROM invites i
         JOIN documents d ON d.uid = ?
        WHERE i.token = ? AND i.doc_uid = COALESCE(d.folder_uid, d.uid)`,
    )
    .get(docUid, inviteToken) as { kind: string } | undefined;
  return row?.kind ?? null;
}

function inviteMatchesDoc(db: Database, docUid: string, inviteToken: string): boolean {
  const kind = inviteKind(db, docUid, inviteToken);
  return kind !== null && kind !== 'group';
}

interface DocSeed {
  doc_uid: string;
  invite_token: string;
  title: string | null;
  tags: string[] | null;
  group: string | null;
}

function parseDocSeeds(v: unknown): DocSeed[] {
  if (!Array.isArray(v)) return [];
  const out: DocSeed[] = [];
  for (const entry of v) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.doc_uid !== 'string' || typeof e.invite_token !== 'string') continue;
    if (!e.doc_uid || !e.invite_token) continue;
    out.push({
      doc_uid: e.doc_uid,
      invite_token: e.invite_token,
      title: typeof e.title === 'string' ? e.title.trim().slice(0, 200) || null : null,
      tags: parseTags(e.tags),
      group: parseGroup(e.group) ?? null,
    });
  }
  return out;
}

/**
 * Codes are shown grouped and read off a screen, so accept them back the
 * way people retype them: any case, with or without the separator, and
 * with stray whitespace. The lookup itself stays an exact match on the
 * canonical form.
 */
export function normalizePairingCode(raw: string): string | null {
  const compact = raw.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}
