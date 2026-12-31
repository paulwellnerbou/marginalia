import type { Database } from 'bun:sqlite';
import type { DocumentRow, InviteRow, SessionRow } from './db.js';
import {
  isPersonalLink,
  readNameSetAt,
  resolvePersonalName,
  touchLastUsed,
} from './group-links.js';
import { newSessionToken } from './ids.js';
import { propagateRename, upsertDocUser } from './users.js';

export const CLIENT_HEADER = 'x-marginalia-client';
export const CLIENT_NAME_HEADER = 'x-marginalia-client-name';
/** One open page. A client id is shared by a person's tabs and paired devices. */
export const CONNECTION_HEADER = 'x-marginalia-connection';
export const INVITE_HEADER = 'x-marginalia-invite';
export const SESSION_COOKIE = 'marginalia_session';
export const INVITE_SESSION_COOKIE = 'marginalia_invite_session';
/**
 * Mirror of the invite token the browser already holds, for the requests
 * it makes without JavaScript. An `<img>` cannot set the invite header, so
 * on an invite-only document every image — body illustrations, the assets
 * panel, cover thumbnails — would 401 for anyone whose access is the
 * header rather than a claimed session. Chiefly the document's own admin,
 * whose token is never claimable.
 *
 * Path-scoped to one document, so holding a hundred documents does not put
 * a hundred cookies on every request: the browser sends only the one whose
 * document is being fetched. That scoping is also why the name can be
 * constant — a cookie's identity is (name, domain, path).
 *
 * Only the assets router honours it. Reading the document itself still
 * costs an invite header or a claimed session, which keeps this strictly a
 * credential for loading bytes an authorized page already referenced.
 */
export const INVITE_TOKEN_COOKIE = 'marginalia_invite_token';

export interface Identity {
  clientId: string;
  displayName: string;
  /** The page the request came from, so realtime can skip it alone. */
  connectionId?: string;
}

export type Role = 'admin' | 'editor' | 'collaborator' | 'reader';

export function canEdit(role: Role): boolean {
  return role === 'admin' || role === 'editor';
}

export function canComment(role: Role): boolean {
  return role !== 'reader';
}

/**
 * Can this role create or modify edit proposals? Same truth-value as
 * `canComment` today, but kept as its own predicate so the proposal
 * routes read as "this needs propose rights" instead of borrowing the
 * comment gate. If the role hierarchy ever splits comment from propose
 * (the spec briefly considered it), only this function changes.
 */
export function canPropose(role: Role): boolean {
  return role === 'admin' || role === 'editor' || role === 'collaborator';
}

/**
 * Raw identity headers from the request. clientId is the random per-browser
 * marker (used for "delete your own comment" checks), displayName is the
 * name the browser currently shows. The server may override displayName
 * with the invite's name when one is present — that's the whole point of
 * invites.
 */
export function readIdentity(headers: Headers): Identity | null {
  const clientId = readClientId(headers);
  const rawName = headers.get(CLIENT_NAME_HEADER);
  if (!clientId || !rawName) return null;
  const displayName = decodeHeaderValue(rawName);
  if (displayName.length < 1 || displayName.length > 80) return null;
  return { clientId, displayName };
}

export function readConnectionId(headers: Headers): string | undefined {
  const connectionId = headers.get(CONNECTION_HEADER);
  return connectionId && connectionId.length <= 200 ? connectionId : undefined;
}

export function readClientId(headers: Headers): string | null {
  const clientId = headers.get(CLIENT_HEADER);
  if (!clientId) return null;
  if (clientId.length < 8 || clientId.length > 200) return null;
  return clientId;
}

function decodeHeaderValue(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * The document whose password, invite_only flag, invites and sessions
 * decide access to `doc`: its folder's main document, or `doc` itself.
 * Null when the main document is gone, which must lock the folder
 * document rather than leave it with no gate at all.
 */
export function accessDocument(db: Database, doc: DocumentRow): DocumentRow | null {
  if (!doc.folder_uid) return doc;
  const main = db.prepare('SELECT * FROM documents WHERE uid = ?').get(doc.folder_uid) as
    | DocumentRow
    | undefined;
  return main ?? null;
}

/** Fetch the invite referenced by the `x-marginalia-invite` header, if any. */
export function readInvite(db: Database, headers: Headers, docUid: string): InviteRow | null {
  const token = headers.get(INVITE_HEADER);
  if (!token) return null;
  const row = db
    .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
    .get(token, docUid) as InviteRow | undefined;
  return row ?? null;
}

export async function hashPassword(plain: string): Promise<string> {
  return Bun.password.hash(plain, { algorithm: 'argon2id' });
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return Bun.password.verify(plain, hash);
}

export function createSession(
  db: Database,
  docUid: string,
  ttlMs: number,
  persistent = true,
  invite?: { token: string; display_name: string | null; role: string; kind: string } | null,
): string {
  const token = newSessionToken();
  const expiresAt = Date.now() + ttlMs;
  db.prepare(
    `INSERT INTO sessions
       (token, doc_uid, persistent, expires_at,
        invite_display_name, invite_role, invite_kind, invite_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    docUid,
    persistent ? 1 : 0,
    expiresAt,
    invite?.display_name ?? null,
    invite?.role ?? null,
    invite?.kind ?? null,
    invite?.token ?? null,
  );
  return token;
}

/**
 * Every session claimed from `inviteToken`. Revoking an invite has to reach
 * these: `authorize` reads the role off the session row and never re-checks
 * that the invite still exists, so a claimed session is an independent
 * credential once minted.
 */
export function revokeInviteSessions(db: Database, inviteToken: string): void {
  db.prepare('DELETE FROM sessions WHERE invite_token = ?').run(inviteToken);
}

export function readSession(db: Database, token: string): SessionRow | null {
  const row = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token) as
    | SessionRow
    | undefined;
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return row;
}

export function checkSession(db: Database, token: string, docUid: string): boolean {
  const row = readSession(db, token);
  return row?.doc_uid === docUid;
}

export function deleteSession(db: Database, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

/** Every route of one document, and nothing else. See INVITE_TOKEN_COOKIE. */
function inviteCookiePath(docUid: string): string {
  return `/api/documents/${encodeURIComponent(docUid)}`;
}

/**
 * `Set-Cookie` value handing this document's invite token back to the
 * browser. SameSite=Lax means another site embedding the image URL does
 * not get the cookie with it, so the document stays as unreachable from
 * elsewhere as the invite-only flag promises.
 */
export function inviteTokenCookie(docUid: string, token: string, ttlMs: number): string {
  const maxAge = Math.floor(ttlMs / 1000);
  return [
    `${INVITE_TOKEN_COOKIE}=${token}`,
    `Path=${inviteCookiePath(docUid)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ].join('; ');
}

/**
 * The request's headers, with an invite-token cookie promoted to the
 * invite header when the request carried no header of its own. Requests
 * the browser makes without JavaScript present the token this way and no
 * other; an explicit header always wins.
 *
 * Reads only. `<img>` issues GET and nothing else, so accepting the cookie
 * on a write would widen it past the job it exists for — uploading or
 * deleting still costs a header, which no third-party page can set.
 *
 * The cookie is not trusted beyond being a token: `readInvite` still looks
 * it up against this document, so one that belongs elsewhere — or to a
 * revoked invite — resolves to nothing and the caller is a stranger again.
 */
export function headersWithInviteCookie(req: Request): Headers {
  if (req.method !== 'GET' && req.method !== 'HEAD') return req.headers;
  if (req.headers.get(INVITE_HEADER)) return req.headers;
  const token = parseCookie(req.headers.get('cookie'), INVITE_TOKEN_COOKIE);
  if (!token) return req.headers;
  const headers = new Headers(req.headers);
  headers.set(INVITE_HEADER, token);
  return headers;
}

/**
 * Can this request access this document, and in what role?
 *
 * Precedence:
 *   1. Password gate  — if doc has a hash, a password session is mandatory.
 *                       Invite sessions do NOT satisfy the password gate.
 *   2. Invite header  — admin-kind invite always takes precedence over an
 *                       invite session so a user can "upgrade" to admin
 *                       by presenting an admin token.
 *   3. Invite session — a session cookie minted by POST /invites/:token/claim;
 *                       uses the stored role + display_name from the session row.
 *   4. Non-admin invite header — named/generic invite token in the header.
 *   5. No invite      — reader, identity comes from headers if present,
 *                       unless the doc is invite_only, which removes that
 *                       fallback entirely. Both gates are independent: a
 *                       password-protected invite_only doc needs both.
 *
 * Every gate above is read off the access document (`accessDocument`): for
 * a document in a folder that is the folder's main document, so one link,
 * one password and one session open the whole folder. The identity is still
 * recorded against `doc` itself.
 *
 * Returns one resolved identity so callers don't re-derive authorship.
 */
export function authorize(
  db: Database,
  doc: DocumentRow,
  headers: Headers,
  sessionToken: string | null,
  inviteSessionToken?: string | null,
): AuthDecision {
  const decision = decideAccess(db, doc, headers, sessionToken, inviteSessionToken);
  const connectionId = readConnectionId(headers);
  if (!decision.ok || !decision.identity || !connectionId) return decision;
  return { ...decision, identity: { ...decision.identity, connectionId } };
}

function decideAccess(
  db: Database,
  doc: DocumentRow,
  headers: Headers,
  sessionToken: string | null,
  inviteSessionToken?: string | null,
): AuthDecision {
  const gate = accessDocument(db, doc);
  if (!gate) return { ok: false, reason: 'forbidden' };

  const passwordSession = sessionToken ? readSession(db, sessionToken) : null;
  const validPasswordSession = passwordSession?.doc_uid === gate.uid ? passwordSession : null;

  const invSession = inviteSessionToken ? readSession(db, inviteSessionToken) : null;
  const validInviteSession = invSession?.doc_uid === gate.uid ? invSession : null;
  const isInviteSession = !!validInviteSession?.invite_role;

  // Password gate is unconditional — invites (including admin) and invite
  // sessions never bypass it. Only a password-type session satisfies it.
  if (gate.password_hash !== null) {
    if (!validPasswordSession) {
      return { ok: false, reason: 'password-required' };
    }
  }

  // A group link only mints personal links (claim route); presented as a
  // credential it is no invite at all, so turning it off really ends it.
  const presented = readInvite(db, headers, gate.uid);
  const invite = presented?.kind === 'group' ? null : presented;
  const clientId = readClientId(headers);
  const base = readIdentity(headers);

  // Admin invites always take priority over an invite session so the user
  // can "upgrade" to a higher-privilege role even after a session was minted.
  if (invite?.kind === 'admin') {
    let resolvedName: string;
    if (clientId) {
      const prior = db
        .prepare('SELECT display_name FROM doc_users WHERE doc_uid = ? AND client_id = ?')
        .get(doc.uid, clientId) as { display_name: string } | null | undefined;
      if (prior && prior.display_name) {
        resolvedName = base?.displayName ?? prior.display_name;
      } else {
        resolvedName = invite.display_name ?? base?.displayName ?? '';
      }
    } else {
      resolvedName = invite.display_name ?? base?.displayName ?? '';
    }
    const identity = clientId && resolvedName ? { clientId, displayName: resolvedName } : null;
    return recordAndReturn(db, doc.uid, { ok: true, role: invite.role, identity, invite });
  }

  // Invite session: minted by POST /invites/:token/claim. Takes precedence
  // over non-admin invite headers so the browser no longer needs the token URL.
  // Only reachable for non-password-protected docs (password gate above
  // rejects requests without a password session for password-protected docs).
  if (isInviteSession) {
    const role = validInviteSession!.invite_role as Role;
    // A personal link's name lives on the invite row, which the session's
    // claim-time snapshot does not follow.
    const sessionInvite = validInviteSession!.invite_token
      ? loadInvite(db, validInviteSession!.invite_token)
      : null;
    if (isPersonalLink(sessionInvite)) {
      return recordAndReturn(db, doc.uid, {
        ...personalDecision(db, sessionInvite, headers, clientId, base, role),
        invite: null,
        isInviteSession: true,
      });
    }
    // Same name-resolution logic as named/admin invites: seeded name on
    // first visit, header (user rename) wins on subsequent requests.
    let resolvedName = validInviteSession!.invite_display_name ?? base?.displayName ?? '';
    if (clientId) {
      const prior = db
        .prepare('SELECT display_name FROM doc_users WHERE doc_uid = ? AND client_id = ?')
        .get(doc.uid, clientId) as { display_name: string } | null | undefined;
      if (prior?.display_name) {
        resolvedName = base?.displayName ?? prior.display_name;
      }
    }
    const identity = clientId && resolvedName ? { clientId, displayName: resolvedName } : null;
    return recordAndReturn(db, doc.uid, {
      ok: true,
      role,
      identity,
      invite: null,
      isInviteSession: true,
    });
  }

  if (invite) {
    if (invite.kind === 'generic') {
      // Visitor's own name is the identity. Missing → identity is null,
      // write endpoints reject; reads don't need a name.
      const identity = clientId && base ? { clientId, displayName: base.displayName } : null;
      return recordAndReturn(db, doc.uid, { ok: true, role: invite.role, identity, invite });
    }

    if (isPersonalLink(invite)) {
      return recordAndReturn(db, doc.uid, {
        ...personalDecision(db, invite, headers, clientId, base, invite.role),
        invite,
      });
    }

    // named: invite name seeds on first visit (no doc_users row),
    // header wins thereafter so UserMenu renames propagate via the upsert
    // diff. Prevents a browser with a stale local name from accidentally
    // inheriting the invite's identity.
    let resolvedName: string;
    if (clientId) {
      const prior = db
        .prepare('SELECT display_name FROM doc_users WHERE doc_uid = ? AND client_id = ?')
        .get(doc.uid, clientId) as { display_name: string } | null | undefined;
      if (prior && prior.display_name) {
        resolvedName = base?.displayName ?? prior.display_name;
      } else {
        resolvedName = invite.display_name ?? base?.displayName ?? '';
      }
    } else {
      resolvedName = invite.display_name ?? base?.displayName ?? '';
    }
    const identity = clientId && resolvedName ? { clientId, displayName: resolvedName } : null;
    return recordAndReturn(db, doc.uid, { ok: true, role: invite.role, identity, invite });
  }

  // Invite-only: the URL alone is not a credential, so there is no
  // anonymous role to fall back to. Every path that could have granted
  // one — admin/named/generic invite header, claimed invite session —
  // has already returned above.
  if (gate.invite_only === 1) {
    return { ok: false, reason: 'invite-required' };
  }

  // No invite → read-only. To get comment / propose / edit rights, an
  // admin must mint an invite for this visitor.
  return recordAndReturn(db, doc.uid, { ok: true, role: 'reader', identity: base, invite: null });
}

function loadInvite(db: Database, token: string): InviteRow | null {
  return (
    (db.prepare('SELECT * FROM invites WHERE token = ?').get(token) as InviteRow | null) ?? null
  );
}

/** See `resolvePersonalName`: the link's own name, unless the request brings a newer one. */
function personalDecision(
  db: Database,
  invite: InviteRow,
  headers: Headers,
  clientId: string | null,
  base: Identity | null,
  role: Role,
): {
  ok: true;
  role: Role;
  identity: Identity | null;
  nameProvisional: boolean;
  nameSetAt: number | null;
} {
  touchLastUsed(db, invite);
  const { displayName, provisional, setAt } = resolvePersonalName(
    db,
    invite,
    base?.displayName ?? null,
    readNameSetAt(headers),
  );
  const identity = clientId && displayName ? { clientId, displayName } : null;
  return { ok: true, role, identity, nameProvisional: provisional, nameSetAt: setAt };
}

/**
 * A personal link still on its placeholder name may read, bookmark and
 * keep private notes, but nothing others would see signed with a name
 * that isn't one.
 */
export function needsName(decision: AuthDecision): boolean {
  return decision.ok && decision.nameProvisional === true;
}

/**
 * Side-effect: upsert doc_users on every authenticated request that has
 * a non-null identity; on a name diff, fan out the rename to prior
 * comments + mentions. Anonymous callers (identity null) are skipped.
 */
function recordAndReturn(db: Database, docUid: string, decision: AuthDecision): AuthDecision {
  if (!decision.ok || !decision.identity) return decision;

  const { clientId, displayName } = decision.identity;
  syncAdminInviteDisplayName(db, decision.invite, displayName);
  const { oldName } = upsertDocUser(db, docUid, decision.identity);

  if (oldName !== null && oldName !== displayName) {
    propagateRename(db, docUid, clientId, oldName, displayName);
  }
  return decision;
}

function syncAdminInviteDisplayName(
  db: Database,
  invite: InviteRow | null,
  displayName: string,
): void {
  if (!invite || invite.kind !== 'admin') return;
  if (invite.display_name === displayName) return;
  db.prepare(
    `UPDATE invites
        SET display_name = ?
      WHERE token = ? AND kind = 'admin'`,
  ).run(displayName, invite.token);
}

export type AuthDecision =
  | {
      ok: true;
      role: Role;
      identity: Identity | null;
      invite: InviteRow | null;
      /**
       * True when access was granted via a session cookie minted by the
       * claim-invite route (POST /invites/:token/claim). Absent/false for
       * all other auth paths (password session, invite header, anonymous).
       */
      isInviteSession?: boolean;
      /** Personal link still on its generated placeholder name. */
      nameProvisional?: boolean;
      /** Personal link: when its current name was chosen. */
      nameSetAt?: number | null;
    }
  | { ok: false; reason: 'password-required' | 'invite-required' | 'forbidden' };
