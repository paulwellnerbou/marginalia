import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import {
  authorize,
  CONNECTION_HEADER,
  INVITE_SESSION_COOKIE,
  parseCookie,
  readConnectionId,
  SESSION_COOKIE,
} from '../auth.js';
import type { DocumentRow } from '../db.js';
import type { Realtime } from '../realtime.js';

const PING = JSON.stringify({ type: 'ping' });

export interface EventsDeps {
  db: Database;
  realtime: Realtime;
  upgradeWebSocket: UpgradeWebSocket;
}

/**
 * WebSocket route: `/api/documents/:uid/events`.
 *
 * Client auth — the browser WebSocket API can't send custom headers, so
 * identity arrives via query params (`?client_id=...&client_name=...`).
 * The session cookie (for password-protected docs) is sent automatically
 * because WS is same-origin.
 */
export function eventsRouter(deps: EventsDeps): Hono {
  const r = new Hono();

  r.get(
    '/:uid/events',
    deps.upgradeWebSocket((c) => {
      const uid = c.req.param('uid');
      const clientId = c.req.query('client_id') ?? '';
      const clientName = c.req.query('client_name') ?? null;
      const inviteToken = c.req.query('invite') ?? null;
      const connectionId = c.req.query('connection_id');
      const cookie = c.req.raw.headers.get('cookie');
      const sessionToken = parseCookie(cookie, SESSION_COOKIE);
      const inviteSessionToken = parseCookie(cookie, INVITE_SESSION_COOKIE);
      const doc = uid ? loadDoc(deps.db, uid) : null;
      // The browser WebSocket API can't send custom headers, so we accept
      // the invite token via query param and synthesize a Headers object
      // for the shared authorize() helper.
      const headers = new Headers();
      if (clientId) headers.set('x-marginalia-client', clientId);
      if (clientName) headers.set('x-marginalia-client-name', clientName);
      if (inviteToken) headers.set('x-marginalia-invite', inviteToken);
      if (connectionId) headers.set(CONNECTION_HEADER, connectionId);
      let unsubscribe: (() => void) | null = null;

      return {
        onOpen(_evt, ws) {
          if (!doc || !uid) {
            ws.send(JSON.stringify({ type: 'error', code: 'not-found' }));
            ws.close();
            return;
          }
          const decision = authorize(deps.db, doc, headers, sessionToken, inviteSessionToken);
          if (!decision.ok) {
            ws.send(JSON.stringify({ type: 'error', code: decision.reason }));
            ws.close();
            return;
          }
          unsubscribe = deps.realtime.subscribe(uid, {
            ws,
            clientId,
            // Not from the decision: a visitor without a name has no identity.
            connectionId: readConnectionId(headers),
            displayName: decision.identity?.displayName ?? null,
          });
          ws.send(JSON.stringify({ type: 'subscribed', uid }));
        },
        // Browsers cannot send WebSocket ping frames, so a page that wants to
        // know whether its socket still works has to ask in a message.
        onMessage(evt, ws) {
          if (evt.data === PING) ws.send(JSON.stringify({ type: 'pong' }));
        },
        onClose() {
          unsubscribe?.();
        },
      };
    }),
  );

  return r;
}

function loadDoc(db: Database, uid: string): DocumentRow | null {
  const row = db.prepare('SELECT * FROM documents WHERE uid = ?').get(uid) as
    | DocumentRow
    | undefined;
  return row ?? null;
}
