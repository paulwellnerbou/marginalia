/**
 * WebSocket client for per-document realtime events.
 *
 * Connects to `/api/documents/:uid/events`, re-establishes on drop with
 * exponential backoff, and pushes decoded events into a callback. Identity
 * travels in the URL because browser WebSocket can't set custom headers.
 */
import { getClientId, getConnectionId, getDisplayNameFor } from './identity.js';
import { loadInviteToken } from './invite.js';
import { reportError } from './log.js';

export type RealtimeEvent =
  | { type: 'comment.created'; comment: Record<string, unknown> }
  | { type: 'comment.updated'; comment: Record<string, unknown> }
  | { type: 'mention.created'; comment: Record<string, unknown> }
  | { type: 'comment.deleted'; comment_id: string }
  | { type: 'edit_proposal.created'; edit_proposal: Record<string, unknown> }
  | { type: 'edit_proposal.updated'; edit_proposal: Record<string, unknown> }
  | { type: 'edit_proposal.deleted'; edit_proposal_id: string }
  | { type: 'document.updated'; oid: string; author: string }
  | { type: 'subscribed'; uid: string }
  | { type: 'pong' }
  | { type: 'error'; code: string };

export interface EventSubscription {
  close(): void;
}

export interface SubscribeOptions {
  /**
   * Fired when a connection opens after an earlier attempt failed or an
   * established one dropped — never on a clean first connect.
   *
   * Two things are true at that moment and at no other: events emitted
   * while the socket was down are gone for good, and the server is
   * reachable again. It is therefore the one reliable cue to re-read
   * whatever those events would have kept current.
   */
  onReconnect?: () => void;
  /**
   * Fired when the page becomes visible again. A suspended app may have had
   * its socket cut without a close event, so this is the moment to re-read
   * what matters without waiting for the connection check to finish.
   */
  onForeground?: () => void;
}

/** How long a socket gets to answer a ping, or to open, before it is replaced. */
const PROBE_TIMEOUT_MS = 5000;

export function subscribeToDocumentEvents(
  uid: string,
  onEvent: (event: RealtimeEvent) => void,
  options: SubscribeOptions = {},
): EventSubscription {
  let ws: WebSocket | null = null;
  let closed = false;
  let retries = 0;
  let reconnectTimer: number | null = null;
  let probeTimer: number | null = null;

  function connect() {
    reconnectTimer = null;
    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams();
    params.set('client_id', getClientId());
    params.set('connection_id', getConnectionId());
    const name = getDisplayNameFor(uid);
    if (name) params.set('client_name', name);
    const inviteToken = loadInviteToken(uid);
    if (inviteToken) params.set('invite', inviteToken);
    const url = `${proto}://${window.location.host}/api/documents/${encodeURIComponent(uid)}/events?${params.toString()}`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      reportError('events.connect', err, { uid });
      scheduleReconnect();
      return;
    }

    ws = socket;
    // A replaced socket can still deliver a late close or message, hence the
    // identity checks.
    socket.addEventListener('open', () => {
      if (socket !== ws) return;
      clearProbe();
      const recovered = retries > 0;
      retries = 0;
      console.log('[marginalia:events] connected', uid);
      if (recovered) options.onReconnect?.();
    });

    socket.addEventListener('message', (e) => {
      if (socket !== ws) return;
      clearProbe();
      try {
        const parsed = JSON.parse(String(e.data)) as RealtimeEvent;
        if (parsed.type !== 'pong') onEvent(parsed);
      } catch (err) {
        reportError('events.parse', err, { data: e.data });
      }
    });

    socket.addEventListener('error', (e) => {
      if (socket !== ws) return;
      reportError('events.ws-error', e);
    });

    socket.addEventListener('close', () => {
      if (socket !== ws) return;
      ws = null;
      clearProbe();
      scheduleReconnect();
    });
  }

  function scheduleReconnect() {
    if (closed) return;
    retries = Math.min(retries + 1, 6);
    // 250ms, 500ms, 1s, 2s, 4s, 8s, then capped
    const delay = 250 * 2 ** (retries - 1);
    console.log(`[marginalia:events] reconnecting in ${delay}ms (attempt ${retries})`);
    reconnectTimer = window.setTimeout(connect, delay);
  }

  function clearProbe() {
    if (probeTimer !== null) window.clearTimeout(probeTimer);
    probeTimer = null;
  }

  /**
   * Make sure the connection works, replacing it if it does not. A socket
   * whose network went away stays `OPEN` until something is sent over it,
   * and nothing here ever sends otherwise.
   */
  function checkConnection() {
    if (!ws) {
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      connect();
      return;
    }
    clearProbe();
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    probeTimer = window.setTimeout(() => {
      probeTimer = null;
      const dead = ws;
      ws = null;
      dead?.close();
      scheduleReconnect();
    }, PROBE_TIMEOUT_MS);
  }

  function onVisibilityChange() {
    if (document.visibilityState !== 'visible') return;
    checkConnection();
    options.onForeground?.();
  }

  connect();
  document.addEventListener('visibilitychange', onVisibilityChange);
  // A window left visible through a sleep or a network switch never changes
  // visibility.
  window.addEventListener('focus', checkConnection);
  window.addEventListener('online', checkConnection);

  return {
    close() {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', checkConnection);
      window.removeEventListener('online', checkConnection);
      clearProbe();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
      ws = null;
    },
  };
}
