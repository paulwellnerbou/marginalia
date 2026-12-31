import type { WSContext } from 'hono/ws';

/**
 * Per-document pub/sub for realtime updates. Holds a Set of connected
 * WebSocket contexts keyed by document UID. In-process only — fine for a
 * single-node deployment; swap for Redis pub/sub later if we go multi-node.
 */
export class Realtime {
  private channels = new Map<string, Set<Subscriber>>();

  subscribe(docUid: string, sub: Subscriber): () => void {
    let set = this.channels.get(docUid);
    if (!set) {
      set = new Set();
      this.channels.set(docUid, set);
    }
    set.add(sub);
    return () => this.unsubscribe(docUid, sub);
  }

  unsubscribe(docUid: string, sub: Subscriber): void {
    const set = this.channels.get(docUid);
    if (!set) return;
    set.delete(sub);
    if (set.size === 0) this.channels.delete(docUid);
  }

  /**
   * Fan out an event to every subscriber of `docUid`, except the page that
   * caused it. The sender's other tabs and paired devices share its client
   * id but not its connection id, and they need the event like anyone else.
   */
  broadcast(docUid: string, event: RealtimeEvent, sender?: Sender): void {
    const set = this.channels.get(docUid);
    if (!set) return;
    const payload = JSON.stringify(event);
    for (const sub of set) {
      if (sender && isSamePage(sub, sender)) continue;
      try {
        sub.ws.send(payload);
      } catch {
        /* socket may have just closed; cleanup happens on onClose */
      }
    }
  }

  /**
   * Fan out an event to subscribers whose resolved display name matches.
   * Skips the whole client, not just the page: this notifies a person, and
   * nobody needs telling on one device what they wrote on another.
   */
  broadcastToDisplayNames(
    docUid: string,
    displayNames: string[],
    event: RealtimeEvent,
    exceptClientId?: string,
  ): void {
    const set = this.channels.get(docUid);
    if (!set || displayNames.length === 0) return;
    const targets = new Set(
      displayNames.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0),
    );
    if (targets.size === 0) return;

    const payload = JSON.stringify(event);
    for (const sub of set) {
      if (exceptClientId && sub.clientId === exceptClientId) continue;
      const key = sub.displayName?.trim().toLowerCase() ?? '';
      if (!targets.has(key)) continue;
      try {
        sub.ws.send(payload);
      } catch {
        /* socket may have just closed; cleanup happens on onClose */
      }
    }
  }

  /** Diagnostics only. */
  subscriberCount(docUid: string): number {
    return this.channels.get(docUid)?.size ?? 0;
  }
}

export interface Sender {
  clientId: string;
  /** Absent for callers that name no page: older web clients, the CLI, MCP. */
  connectionId?: string | undefined;
}

/** Without a connection id on either side, the client id is all there is to go by. */
function isSamePage(sub: Subscriber, sender: Sender): boolean {
  return sub.clientId === sender.clientId && sub.connectionId === sender.connectionId;
}

export interface Subscriber extends Sender {
  ws: WSContext;
  displayName: string | null;
}

export type RealtimeEvent =
  | { type: 'comment.created'; comment: Record<string, unknown> }
  | { type: 'comment.updated'; comment: Record<string, unknown> }
  | { type: 'mention.created'; comment: Record<string, unknown> }
  | { type: 'comment.deleted'; comment_id: string }
  | { type: 'edit_proposal.created'; edit_proposal: Record<string, unknown> }
  | { type: 'edit_proposal.updated'; edit_proposal: Record<string, unknown> }
  | { type: 'edit_proposal.deleted'; edit_proposal_id: string }
  | { type: 'document.updated'; oid: string; author: string };
