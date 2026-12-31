import type { AnchorSection } from './anchor-target.js';
import {
  getClientId,
  getConnectionId,
  getDisplayName,
  getDisplayNameFor,
  getDisplayNameSetAtFor,
  type Identity,
} from './identity.js';
import { loadInviteToken, pendingInviteClaim } from './invite.js';
import { markTransportFailure } from './retry.js';

export interface Anchor {
  level: number;
  text: string;
  id: string;
}

export interface TocNode extends Anchor {
  children: TocNode[];
}

export interface RenderedDocument {
  html: string;
  /** The HTML format's own stylesheet, scoped to its root. */
  css?: string | undefined;
  anchors: Anchor[];
  toc: TocNode[];
  frontmatter: Record<string, unknown>;
  warnings: Array<{ kind: string; message: string }>;
  blocks: Array<{
    id: string;
    kind: string;
    text: string;
    headingId?: string;
    headingPath: string[];
    sectionIndex: number;
    sectionIndexPath: number[];
    /** Inside the summary or about region. */
    docMeta?: 'summary' | 'about';
  }>;
}

export interface ExportedDocumentRepresentation {
  frontmatter: Record<string, unknown>;
  anchors: Anchor[];
  toc: TocNode[];
  assets: Array<{ src: string; line?: number; alt: string | null; kind: 'image' | 'link' }>;
  mermaid: Array<{ index: number; source: string }>;
  blocks: Array<{
    id: string;
    kind: string;
    text: string;
    headingPath: string[];
    sectionIndex: number;
    sectionIndexPath: number[];
  }>;
  warnings: Array<{ kind: string; message: string; line?: number }>;
}

export interface ExportedComment {
  id: string;
  parent_id: string | null;
  parent_proposal_id?: string | null;
  anchor_block_id: string | null;
  anchor_quote: string | null;
  anchor_prefix: string | null;
  anchor_suffix: string | null;
  anchor_start_offset: number | null;
  anchor_end_offset: number | null;
  anchor_heading_path: string[] | null;
  anchor_section_index: number | null;
  anchor_section_index_path: number[] | null;
  author_client_id: string;
  author_display_name: string;
  body: string;
  is_hidden?: boolean;
  is_bookmark?: boolean;
  link_status: string;
  resolved_at: number | null;
  resolved_by_name: string | null;
  created_at: number;
  updated_at: number;
  edit_proposal?: {
    anchor_kind: string | null;
    source_snapshot: string | null;
    proposed_text: string;
    status: ProposalStatus;
    accepted_oid: string | null;
  } | null;
}

export type DocumentFormat = 'markdown' | 'asciidoc' | 'html';

/**
 * Mermaid renderer used for DOCX/PDF exports.
 *
 *   'mmdr'     — native Rust subprocess (fast, lower fidelity)
 *   'chromium' — real mermaid.js inside headless Chromium (slow,
 *                pixel-identical to the viewer)
 *
 * The viewer always uses mermaid.js; this only affects exports.
 */
export type MermaidRenderer = 'mmdr' | 'chromium';

export const MERMAID_RENDERERS: readonly MermaidRenderer[] = ['mmdr', 'chromium'] as const;

export function isDocumentFormat(v: unknown): v is DocumentFormat {
  return v === 'markdown' || v === 'asciidoc' || v === 'html';
}

export interface DocumentBundle {
  version: number;
  kind: 'marginalia.document-bundle';
  exported_at: number;
  document: {
    name: string | null;
    source: string;
    /** Bundle v3+ carries format; older bundles default to markdown on import. */
    format?: DocumentFormat;
    /** @deprecated Accepted for back-compat with old bundles; ignored. */
    editable_by_anyone?: boolean;
    default_theme: string;
    default_accent?: string | null;
    /** Bundle v4+ carries the per-document mermaid renderer override. */
    mermaid_renderer?: MermaidRenderer | null;
  };
  representation?: ExportedDocumentRepresentation;
  comments: ExportedComment[];
}

export type Role = 'admin' | 'editor' | 'collaborator' | 'reader';

export type AssetKind = 'image' | 'include' | 'attachment';

export interface AttachedAsset {
  ref_name: string;
  asset_id: string;
  kind: AssetKind;
  mime: string;
  size: number;
  created_at: number;
  created_by: string;
}

/**
 * The document's book cover — an ordinary attached asset the document
 * points at, so it's fetched through the same authorized asset proxy as
 * any other image. Used for EPUB exports and as the thumbnail on the
 * document list.
 */
export interface DocumentCover {
  ref_name: string;
  /** sha256 of the bytes; doubles as a cache-busting URL version. */
  asset_id: string;
  mime: string;
  /** Upload-time derivative used by small UI previews; absent in older cached records. */
  thumbnail?: DocumentCoverImage | null;
}

export interface DocumentCoverImage {
  ref_name: string;
  asset_id: string;
  mime: string;
}

export interface Document {
  uid: string;
  /** Human-friendly document name. Null → derive from rendered content. */
  name: string | null;
  source: string;
  rendered: RenderedDocument;
  /** Every asset currently attached to this doc (empty array if none). */
  attached_assets: AttachedAsset[];
  /** Stored book cover, or null when the doc has none. */
  cover: DocumentCover | null;
  format: DocumentFormat;
  default_theme: string;
  /** `#rrggbb` every reader sees unless they pick their own; null keeps the theme's. */
  default_accent: string | null;
  /**
   * Per-document override for the mermaid renderer used by DOCX/PDF
   * exports. `null` means "use server default" (typically `'mmdr'`).
   * The viewer is unaffected by this — it always uses mermaid.js.
   */
  mermaid_renderer: MermaidRenderer | null;
  password_protected: boolean;
  /** True → the document URL alone grants nothing; an invite link is required. */
  invite_only: boolean;
  role: Role;
  /** Server-forced display name (from the invite), or null if no invite. */
  display_name: string | null;
  /**
   * Personal link from a group link, still on its generated placeholder
   * name: anything others would see asks for a name first. Optional for
   * servers that predate group links.
   */
  name_provisional?: boolean;
  /** Personal link: when its current name was chosen. */
  name_set_at?: number | null;
  /**
   * The documents this one belongs with, or null when it stands alone.
   * Optional because a server that predates folders omits it.
   */
  folder?: DocumentFolder | null;
  created_at: number;
  updated_at: number;
}

/**
 * Documents that share one set of access: the main document's links,
 * password and sessions open every one of them.
 */
export interface DocumentFolder {
  main_uid: string;
  /** Main document first, then the rest in the order they were added. */
  documents: FolderDocument[];
}

export interface FolderDocument {
  uid: string;
  name: string | null;
  /** `name`, else the title the content gives itself, else null. */
  title: string | null;
  format: DocumentFormat;
  main: boolean;
  created_at: number;
  updated_at: number;
}

export interface FolderDocumentCreated {
  uid: string;
  name: string;
  folder_uid: string;
  format: DocumentFormat;
}

export interface HistoryEntry {
  oid: string;
  action: 'upload' | 'update' | 'restore' | 'revert' | 'accept-proposal' | 'unknown';
  actor: { client_id: string | null; display_name: string | null };
  timestamp: number;
  restored_from_oid: string | null;
  reverted_oid: string | null;
  proposal: {
    id: string;
    author: { client_id: string; display_name: string };
    summary: string;
    /** The proposal thread was deleted — attribution remains, but there is no thread to open. */
    deleted: boolean;
  } | null;
}

export interface HistoryDiff {
  before: string;
  after: string;
}

/**
 * Proposal diff payload. Mirrors `HistoryDiff` but adds a `mergeable`
 * status so clients can disable accept/show a rebase hint without a
 * second round-trip.
 *
 * `mergeable` is `null` when the server doesn't compute it, which
 * happens in any of:
 *   - the proposal is accepted or rejected (mergeability is meaningless)
 *   - the proposal is not currently acceptable — `link_status` is
 *     `'orphaned'`, or a non-whole-document proposal lost its anchor
 *     block. Accept would refuse these regardless of the merge result,
 *     so the server skips the dry-run even for editors
 *   - the caller lacks edit permission and didn't opt in via
 *     `?mergeable=1` on the diff request (computing it under the
 *     per-doc lock is too expensive for read-only viewers)
 *   - the caller opted in but lacks propose permission — readers can't
 *     force the dry-run merge by spamming the query parameter
 *
 * A non-null value only ever appears for open, acceptable proposals —
 * the ones where the server attempted the mergeability check. The
 * attempt can still come back without an answer: `'unavailable'` means
 * the check itself could not run (no `git` binary), which is a
 * deployment fault rather than a property of the proposal.
 */
export interface ProposalDiff extends HistoryDiff {
  mergeable: 'clean' | 'conflict' | 'stale' | 'unavailable' | null;
  /**
   * The change in its surroundings. Narrowed to the block a proposal
   * touches rather than the whole document, so `line_offset` says which
   * document line the excerpt starts at — the diff shows real line
   * numbers and would otherwise call the first one line 1.
   */
  original: (HistoryDiff & { line_offset?: number }) | null;
}

/** A run of text the merge agreed on, or one it left for a person. */
export type ConflictSegment =
  | { kind: 'stable'; text: string }
  | {
      kind: 'conflict';
      current: string;
      base: string;
      proposed: string;
      /** A side that can be taken without deciding anything, if there is one. */
      auto: ConflictChoice | null;
    };

export type ConflictChoice = 'current' | 'proposed' | 'both';

/**
 * Where an open proposal stands against the document right now.
 *
 * The three sides are scoped the way the proposal is — one block for a
 * block proposal, the whole file for a whole-document one — so
 * `merged`, or the segments reassembled under one choice per hunk, is
 * directly what `resolveEditProposalConflict` takes as `resolved_text`.
 */
export interface ProposalConflict {
  scope: 'block' | 'document';
  status: 'clean' | 'conflict';
  /** The document as it stands. */
  current: string;
  /** The source the proposal was written against. */
  base: string;
  /** What the proposal asks for. */
  proposed: string;
  /** The merge git could make unaided; null when it could not. */
  merged: string | null;
  /** The hunks a person has to settle; null when the merge was clean. */
  segments: ConflictSegment[] | null;
  /** The merge changes nothing — the document already says this. */
  empty: boolean;
}

export interface UploadOptions {
  /** Raw source text. */
  source: string;
  /** Source flavour. Defaults server-side to 'markdown'. */
  format?: DocumentFormat;
  /** Optional document name. Omit/empty → server stores null and the UI
   *  falls back to deriving a title from the rendered content. */
  name?: string;
  password_protected?: boolean;
  /**
   * Restrict reads to invite-link holders from the moment the doc exists.
   * Omitted → the server's default, which is `true`. Pass `false` to drop
   * that restriction — which leaves the URL enough on its own only when
   * `password_protected` is off too, the two being independent gates.
   */
  invite_only?: boolean;
  default_theme?: string;
}

export interface UploadResponse {
  uid: string;
  name: string | null;
  admin_invite: { token: string; url: string; display_name: string };
  default_theme: string;
  /** New documents always start at `null` (= use server default). */
  mermaid_renderer: MermaidRenderer | null;
  format: DocumentFormat;
  /**
   * What the server applied — `true` for an upload that said nothing, since
   * that is the default. Optional because a tab loaded from an older build
   * can outlive a deploy and read a response that predates the field.
   */
  invite_only?: boolean;
  password?: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * Stand-in code for a failure that carried no `{ error }` body to name
 * itself with — the reverse proxy answering for a server that died or
 * never accepted the connection, a plain-text 500, an HTML error page.
 * Exported so `apiErrorMessage` can recognise it and describe the
 * status instead of showing the reader the word "unknown".
 */
export const UNKNOWN_ERROR_CODE = 'unknown';

function encodeHeaderValue(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return encodeURIComponent(s);
}

/**
 * Shared auth-gate for `401 password-required`. Callers are stalled on
 * a per-docUid Promise, then retried once after the UI re-authenticates.
 *
 * Protocol:
 *   - gate dispatches `marginalia:auth-required { docUid }`
 *   - UI dispatches `marginalia:auth-resolved { docUid }` to release
 *   - UI dispatches `marginalia:auth-cancelled { docUid }` to reject
 *     all gated callers with a 401 ApiError
 *
 * Concurrent 401s for the same doc share one Promise → one prompt.
 */
const authGates = new Map<string, Promise<void>>();

export const AUTH_REQUIRED_EVENT = 'marginalia:auth-required';
export const AUTH_RESOLVED_EVENT = 'marginalia:auth-resolved';
export const AUTH_CANCELLED_EVENT = 'marginalia:auth-cancelled';

const AUTH_REQUIRED = AUTH_REQUIRED_EVENT;
const AUTH_RESOLVED = AUTH_RESOLVED_EVENT;
const AUTH_CANCELLED = AUTH_CANCELLED_EVENT;

/** UI helper: fire this after a successful `authenticate(docUid, pw)` call
 *  so any queued requests waiting on `waitForAuth` wake up and retry. */
export function notifyAuthResolved(docUid: string): void {
  window.dispatchEvent(new CustomEvent(AUTH_RESOLVED_EVENT, { detail: { docUid } }));
}

/** UI helper: fire this when the user dismisses the password prompt so
 *  waiters reject with a 401 ApiError instead of hanging forever. */
export function notifyAuthCancelled(docUid: string): void {
  window.dispatchEvent(new CustomEvent(AUTH_CANCELLED_EVENT, { detail: { docUid } }));
}

/**
 * Is an auth-gate currently open for this doc? The UI reads this on
 * mount as a durability mechanism — AUTH_REQUIRED is dispatched
 * synchronously, so a listener that attaches later (e.g. a dialog
 * mounted after the offending request fired) would miss the event and
 * the gate would hang. Polling this on mount lets the dialog pick up
 * any gate that was already armed.
 */
export function isAuthPending(docUid: string): boolean {
  return authGates.has(docUid);
}

function waitForAuth(docUid: string): Promise<void> {
  return waitForPrompt(
    authGates,
    docUid,
    { required: AUTH_REQUIRED, resolved: AUTH_RESOLVED, cancelled: AUTH_CANCELLED },
    () => new ApiError(401, 'password-required'),
  );
}

/**
 * Same pause-prompt-retry as the password gate, for `409 display-name-required`:
 * a personal link still on its placeholder name may not write anything
 * others see. The name dialog sets a name and fires NAME_RESOLVED; the
 * request is then sent again once, carrying it. Concurrent requests for
 * one document share one prompt.
 */
const nameGates = new Map<string, Promise<void>>();

export const NAME_REQUIRED_EVENT = 'marginalia:name-required';
export const NAME_RESOLVED_EVENT = 'marginalia:name-resolved';
export const NAME_CANCELLED_EVENT = 'marginalia:name-cancelled';

export function notifyNameResolved(docUid: string): void {
  window.dispatchEvent(new CustomEvent(NAME_RESOLVED_EVENT, { detail: { docUid } }));
}

export function notifyNameCancelled(docUid: string): void {
  window.dispatchEvent(new CustomEvent(NAME_CANCELLED_EVENT, { detail: { docUid } }));
}

/** See `isAuthPending`: the same mount-time recovery for the name dialog. */
export function isNamePending(docUid: string): boolean {
  return nameGates.has(docUid);
}

function waitForName(docUid: string): Promise<void> {
  return waitForPrompt(
    nameGates,
    docUid,
    {
      required: NAME_REQUIRED_EVENT,
      resolved: NAME_RESOLVED_EVENT,
      cancelled: NAME_CANCELLED_EVENT,
    },
    () => new ApiError(409, 'display-name-required'),
  );
}

/**
 * One prompt per document for every request waiting on it: announce
 * `required`, then settle on `resolved` or reject on `cancelled`.
 */
function waitForPrompt(
  gates: Map<string, Promise<void>>,
  docUid: string,
  events: { required: string; resolved: string; cancelled: string },
  rejection: () => ApiError,
): Promise<void> {
  const existing = gates.get(docUid);
  if (existing) return existing;

  const gate = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener(events.resolved, onResolved as EventListener);
      window.removeEventListener(events.cancelled, onCancelled as EventListener);
      gates.delete(docUid);
    };
    const onResolved = (e: CustomEvent<{ docUid: string }>) => {
      if (e.detail?.docUid !== docUid) return;
      cleanup();
      resolve();
    };
    const onCancelled = (e: CustomEvent<{ docUid: string }>) => {
      if (e.detail?.docUid !== docUid) return;
      cleanup();
      reject(rejection());
    };
    window.addEventListener(events.resolved, onResolved as EventListener);
    window.addEventListener(events.cancelled, onCancelled as EventListener);
  });
  // Stored before the announcement: a listener that answers at once would
  // otherwise settle the gate before it is stored, leaving a settled gate
  // behind that every later refusal would pass straight through.
  gates.set(docUid, gate);
  window.dispatchEvent(new CustomEvent(events.required, { detail: { docUid } }));
  return gate;
}

/**
 * Ceiling on any request that does not ask for its own.
 *
 * Every request used to run without one unless it opted in, and only two
 * reads ever did. A response body that stalls — a half-open socket, a
 * network that changed underneath, an HTTP/3 stream that never finishes —
 * then leaves the promise pending for as long as the tab is open. One
 * observed accept sat like that for five minutes: the server had written
 * the whole response and logged 200, the tab was alive and polling, and
 * the button spun with no error and no way back. Failing is recoverable;
 * hanging is not.
 *
 * Generous, because it has to clear the slowest honest case — an accept
 * returns the rewritten document, which is hundreds of kilobytes — and a
 * ceiling that cuts those off would be a worse bug than the one it fixes.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;

/**
 * A timeout signal, or null where the runtime has no `AbortSignal.timeout`.
 *
 * Degrading to "no ceiling" is deliberate. The alternative — an
 * `AbortController` and a timer that every exit path has to clear — is a
 * second timeout implementation living in the one function every API
 * call goes through, and it would only ever run on browsers older than
 * the container queries the document layout already depends on. Losing
 * the ceiling there restores the behaviour those browsers had anyway;
 * calling a missing method would instead throw synchronously and turn
 * every read into a hard failure.
 */
function timeoutSignal(timeoutMs: number | null): AbortSignal | null {
  if (timeoutMs === null) return null;
  if (typeof AbortSignal?.timeout !== 'function') return null;
  return AbortSignal.timeout(timeoutMs);
}

async function request<T>(
  path: string,
  init: RequestInit & {
    identity?: Identity | null;
    docUid?: string;
    _retry?: boolean;
    _nameRetry?: boolean;
    /**
     * Reject with a `TimeoutError` if the whole exchange, body included,
     * outlasts this. Defaults to `DEFAULT_REQUEST_TIMEOUT_MS`; pass
     * `null` for the calls that are legitimately slow — a bundle export
     * or an upload — where a ceiling that fits a JSON read would cut
     * them off.
     *
     * A caller's own `signal` still wins where one is given. Where it
     * isn't, the signal is minted fresh on each pass through this
     * function rather than once per logical call, so the retry after a
     * password prompt starts a new budget — the prompt can sit on a
     * dialog for a minute, and a signal carried over from the first
     * attempt would abort the second the instant it began.
     */
    timeoutMs?: number | null;
  } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  // Don't set a content-type for FormData — the browser fills in
  // `multipart/form-data; boundary=...` on its own, and forcing a
  // content-type here would break the boundary. Only set JSON when
  // the caller didn't supply a body of another shape.
  if (!(init.body instanceof FormData) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const identity = init.identity ?? fallbackIdentity();
  setIdentityHeaders(headers, identity, init.docUid);

  if (init.docUid) {
    const token = loadInviteToken(init.docUid);
    if (token) headers.set('x-marginalia-invite', token);
  }

  const signal =
    init.signal ??
    timeoutSignal(init.timeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : init.timeoutMs);
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      credentials: 'include',
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    // Only here is a `TypeError` known to be a dead connection rather
    // than a bug one line further down. Say so while we can.
    throw markTransportFailure(err);
  }
  if (!res.ok) {
    let code: string = UNKNOWN_ERROR_CODE;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) code = body.error;
    } catch {
      /* ignore */
    }
    // Pause-prompt-retry once; _retry guards against retry loops.
    if (res.status === 401 && code === 'password-required' && init.docUid && !init._retry) {
      await waitForAuth(init.docUid);
      return request(path, { ...init, _retry: true });
    }
    if (res.status === 409 && code === 'display-name-required' && init.docUid && !init._nameRetry) {
      await waitForName(init.docUid);
      // The caller's identity still carries the placeholder; the retry
      // must sign with the name just given.
      const named = init.identity ? { ...init.identity, displayName: getDisplayName() } : null;
      return request(path, { ...init, ...(named ? { identity: named } : {}), _nameRetry: true });
    }
    throw new ApiError(res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * Binary sibling of `request<T>` — same auth-gate and identity/invite
 * headers, but returns the raw Response so the caller can read a Blob
 * (or parse a Content-Disposition filename) without force-parsing
 * JSON. Used by the DOCX export today; any future binary export can
 * share this.
 */
async function requestBinary(
  path: string,
  init: RequestInit & { identity?: Identity | null; docUid?: string; _retry?: boolean } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const identity = init.identity ?? fallbackIdentity();
  setIdentityHeaders(headers, identity, init.docUid);
  if (init.docUid) {
    const token = loadInviteToken(init.docUid);
    if (token) headers.set('x-marginalia-invite', token);
  }

  // Tagged like its sibling above, so the invariant holds for the whole
  // module: every rejection that came off the wire says so.
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, credentials: 'include' });
  } catch (err) {
    throw markTransportFailure(err);
  }
  if (!res.ok) {
    let code: string = UNKNOWN_ERROR_CODE;
    try {
      const body = (await res.clone().json()) as { error?: string };
      if (body.error) code = body.error;
    } catch {
      /* ignore */
    }
    if (res.status === 401 && code === 'password-required' && init.docUid && !init._retry) {
      await waitForAuth(init.docUid);
      return requestBinary(path, { ...init, _retry: true });
    }
    throw new ApiError(res.status, code);
  }
  return res;
}

function setIdentityHeaders(headers: Headers, identity: Identity | null, docUid?: string): void {
  headers.set('x-marginalia-client', identity?.clientId ?? getClientId());
  headers.set('x-marginalia-connection', getConnectionId());
  if (!identity?.displayName) return;
  // The stored name stands for whichever name the document's keyring uses,
  // which can differ from the page's while one document replaces another.
  const stored = identity.displayName === getDisplayName();
  const name = stored ? getDisplayNameFor(docUid) : identity.displayName;
  headers.set('x-marginalia-client-name', encodeHeaderValue(name));
  // Only the stored name has a known time; a name a caller passes in that
  // differs from it is not dated and so never renames a personal link.
  const setAt = stored ? getDisplayNameSetAtFor(docUid) : null;
  if (setAt !== null) headers.set('x-marginalia-name-set-at', String(setAt));
}

function fallbackIdentity(): Identity | null {
  const clientId = getClientId();
  const displayName = getDisplayName();
  if (!clientId || !displayName) return null;
  return { clientId, displayName };
}

// --- documents -------------------------------------------------------

export function uploadDocument(opts: UploadOptions, identity: Identity): Promise<UploadResponse> {
  return request<UploadResponse>('/api/documents', {
    method: 'POST',
    body: JSON.stringify(opts),
    identity,
  });
}

/**
 * Add a document alongside `besideUid` — to the main document's folder,
 * whichever document of it `besideUid` is. It opens with the same links as
 * the rest, so the response carries none; the caller's token is the one
 * this request authorizes with.
 */
export function createFolderDocument(
  besideUid: string,
  opts: { name: string; source: string; format: DocumentFormat },
  identity: Identity,
): Promise<FolderDocumentCreated> {
  return request<FolderDocumentCreated>('/api/documents', {
    method: 'POST',
    body: JSON.stringify({ ...opts, folder: besideUid }),
    identity,
    docUid: besideUid,
  });
}

/**
 * Move the standalone document `uid` into the folder `folderUid` belongs
 * to. Sent with `uid`'s own admin link; the folder's admin link goes in
 * the body. Its own links stop working, its discussion stays.
 */
export function moveToFolder(
  uid: string,
  folderUid: string,
  folderAdminToken: string,
  identity: Identity | null,
): Promise<{ uid: string; folder_uid: string }> {
  return request<{ uid: string; folder_uid: string }>(
    `/api/documents/${encodeURIComponent(uid)}/move-to-folder`,
    {
      method: 'POST',
      body: JSON.stringify({ folder: folderUid, folder_admin_token: folderAdminToken }),
      identity,
      docUid: uid,
    },
  );
}

/**
 * 'full' carries the document's whole working life — revision history,
 * threads, comments, edit proposals. 'clean' takes only the text as it
 * stands, with the history cut and the discussion left behind.
 */
export type CopyMode = 'full' | 'clean';

export interface CopyDocumentOptions {
  /** Name for the copy. Omit/empty → the copy derives its own title. */
  name?: string;
  /**
   * Carry the source's invites (as new tokens), its participant roster
   * and its `invite_only` setting. Omitted → the copy starts closed with
   * the caller as its only member.
   */
  include_access?: boolean;
  /** Omitted → the server's default, which is `clean`. */
  mode?: CopyMode;
}

export interface CopyDocumentResponse extends UploadResponse {
  /** uid of the document this one was copied from. */
  copied_from: string;
  /** What the server actually applied. */
  mode: CopyMode;
}

/**
 * Fork a document into a new one — carrying its history and discussion
 * across, or taking only its current text. Admin-only.
 */
export function copyDocument(
  uid: string,
  opts: CopyDocumentOptions,
  identity: Identity,
): Promise<CopyDocumentResponse> {
  return request<CopyDocumentResponse>(`/api/documents/${encodeURIComponent(uid)}/copy`, {
    method: 'POST',
    body: JSON.stringify(opts),
    identity,
    docUid: uid,
  });
}

export async function getDocument(uid: string): Promise<Document> {
  // A link just opened from the address bar decides which token to send.
  await pendingInviteClaim(uid);
  return request<Document>(`/api/documents/${encodeURIComponent(uid)}`, {
    method: 'GET',
    docUid: uid,
  });
}

export function exportDocumentBundle(uid: string): Promise<DocumentBundle> {
  return request<DocumentBundle>(`/api/documents/${encodeURIComponent(uid)}/export`, {
    method: 'GET',
    docUid: uid,
    // A whole-history bundle is legitimately slow and legitimately huge.
    timeoutMs: null,
  });
}

/**
 * Fetches a DOCX export of the document and returns the bytes plus a
 * server-suggested filename (from Content-Disposition). The caller is
 * responsible for triggering the browser download — kept outside this
 * function so tests and other consumers (e.g. a future "Send DOCX via
 * email" button) don't have to stub out DOM side effects.
 *
 * Theme defaults to the document's current default theme on the
 * server; passing an explicit id overrides it (matches viewer
 * behavior: the user's selected theme gets baked into the export).
 */
/**
 * Server-side review mode the renderer always emits when asked:
 * BOTH open comments and open edit proposals fold into the export
 * as native Word features. Resolved / accepted / rejected threads
 * are excluded server-side and there is no opt-in to bring them
 * back — the export is always a snapshot of what's still open.
 */
export type DocxReviewMode = 'both';

export interface DocxExportClientOptions {
  theme?: string;
  /**
   * Fold the document's open comments + edit proposals into the
   * DOCX as native Word features. Omit (or pass undefined) for a
   * vanilla export with no review chrome.
   */
  review?: DocxReviewMode;
}

export async function downloadDocumentDocx(
  uid: string,
  options: DocxExportClientOptions = {},
): Promise<{ blob: Blob; filename: string }> {
  const params = new URLSearchParams();
  if (options.theme) params.set('theme', options.theme);
  if (options.review) params.set('review', options.review);
  const qs = params.toString();
  const res = await requestBinary(
    `/api/documents/${encodeURIComponent(uid)}/export.docx${qs ? `?${qs}` : ''}`,
    { method: 'GET', docUid: uid },
  );
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') ?? '';
  const match = cd.match(/filename="([^"]+)"/);
  const filename = match?.[1] ?? `${uid}.docx`;
  return { blob, filename };
}

export async function downloadDocumentSourceWithAcceptedProposals(
  uid: string,
): Promise<{ blob: Blob; filename: string; skippedProposals: number }> {
  const res = await requestBinary(
    `/api/documents/${encodeURIComponent(uid)}/export.accepted-source`,
    { method: 'GET', docUid: uid },
  );
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') ?? '';
  const match = cd.match(/filename="([^"]+)"/);
  const filename = match?.[1] ?? `${uid}-proposals-accepted.md`;
  return { blob, filename, skippedProposals: readSkippedProposalCount(res) };
}

export async function downloadDocumentDocxWithAcceptedProposals(
  uid: string,
  theme?: string,
): Promise<{ blob: Blob; filename: string; skippedProposals: number }> {
  const params = theme ? `?theme=${encodeURIComponent(theme)}` : '';
  const res = await requestBinary(
    `/api/documents/${encodeURIComponent(uid)}/export.accepted.docx${params}`,
    { method: 'GET', docUid: uid },
  );
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') ?? '';
  const match = cd.match(/filename="([^"]+)"/);
  const filename = match?.[1] ?? `${uid}-proposals-accepted.docx`;
  return { blob, filename, skippedProposals: readSkippedProposalCount(res) };
}

export async function downloadDocumentMarkdownChapters(
  uid: string,
  acceptedProposals = false,
): Promise<{ blob: Blob; filename: string; skippedProposals: number }> {
  const route = acceptedProposals ? 'export.accepted.chapters.zip' : 'export.chapters.zip';
  const res = await requestBinary(`/api/documents/${encodeURIComponent(uid)}/${route}`, {
    method: 'GET',
    docUid: uid,
  });
  return {
    blob: await res.blob(),
    filename: filenameFromResponse(res, `${uid}-chapters.zip`),
    skippedProposals: readSkippedProposalCount(res),
  };
}

export async function downloadDocumentEpub(
  uid: string,
  options: { acceptedProposals?: boolean; cover?: File | null; theme?: string } = {},
): Promise<{ blob: Blob; filename: string; skippedProposals: number }> {
  const route = options.acceptedProposals ? 'export.accepted.epub' : 'export.epub';
  const params = new URLSearchParams();
  if (options.theme) params.set('theme', options.theme);
  const query = params.toString();
  const form = new FormData();
  if (options.cover) form.append('cover', options.cover, options.cover.name);
  const res = await requestBinary(
    `/api/documents/${encodeURIComponent(uid)}/${route}${query ? `?${query}` : ''}`,
    {
      method: 'POST',
      body: form,
      docUid: uid,
    },
  );
  return {
    blob: await res.blob(),
    filename: filenameFromResponse(res, `${uid}.epub`),
    skippedProposals: readSkippedProposalCount(res),
  };
}

function filenameFromResponse(res: Response, fallback: string): string {
  const cd = res.headers.get('Content-Disposition') ?? '';
  return cd.match(/filename="([^"]+)"/)?.[1] ?? fallback;
}

function readSkippedProposalCount(res: Response): number {
  const raw = res.headers.get('X-Marginalia-Proposals-Skipped');
  const n = raw ? Number(raw) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Fetches a PDF export of the document and returns the bytes plus a
 * server-suggested filename. Mirrors `downloadDocumentDocx` — same
 * theme/filename semantics on both ends of the wire.
 *
 * Errors surfaced by the server (`export-engine-missing`,
 * `export-busy`, `export-timeout`) come through `requestBinary` as
 * non-2xx responses and are handled by the caller's try/catch.
 */
export async function downloadDocumentPdf(
  uid: string,
  theme?: string,
  /** A hex, `null` for the theme's own, or omitted for the document's default. */
  accent?: string | null,
): Promise<{ blob: Blob; filename: string }> {
  const params = new URLSearchParams();
  if (theme) params.set('theme', theme);
  if (accent !== undefined) params.set('accent', accent ?? 'none');
  const query = params.size > 0 ? `?${params}` : '';
  const res = await requestBinary(`/api/documents/${encodeURIComponent(uid)}/export.pdf${query}`, {
    method: 'GET',
    docUid: uid,
  });
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') ?? '';
  const match = cd.match(/filename="([^"]+)"/);
  const filename = match?.[1] ?? `${uid}.pdf`;
  return { blob, filename };
}

export function updateDocument(
  uid: string,
  source: string,
  identity: Identity,
  commitMessage?: string,
  expectedSource?: string,
): Promise<{ oid: string }> {
  return request<{ oid: string }>(`/api/documents/${encodeURIComponent(uid)}`, {
    method: 'PUT',
    body: JSON.stringify({
      source,
      ...(commitMessage ? { commit_message: commitMessage } : {}),
      ...(expectedSource !== undefined ? { expected_source: expectedSource } : {}),
    }),
    identity,
    docUid: uid,
  });
}

/**
 * Destroy the document server-side: source, git history, comments,
 * proposals, invites and attachments. Admin only, and irreversible —
 * callers pair it with `forgetDocumentLocally` to drop this browser's
 * leftovers. Must run *before* those are cleared: the invite token
 * still in localStorage is what authorizes the request.
 */
/**
 * `withFolder` is required to delete a main document that others belong
 * with; they go with it, since its access is theirs.
 */
export function deleteDocument(
  uid: string,
  identity: Identity,
  opts: { withFolder?: boolean } = {},
): Promise<void> {
  const query = opts.withFolder ? '?with_members=1' : '';
  return request<void>(`/api/documents/${encodeURIComponent(uid)}${query}`, {
    method: 'DELETE',
    identity,
    docUid: uid,
  });
}

export function getHistory(uid: string): Promise<{ history: HistoryEntry[] }> {
  return request<{ history: HistoryEntry[] }>(`/api/documents/${encodeURIComponent(uid)}/history`, {
    method: 'GET',
    docUid: uid,
  });
}

export function getHistoryDiff(uid: string, oid: string): Promise<HistoryDiff> {
  return request<HistoryDiff>(
    `/api/documents/${encodeURIComponent(uid)}/history/${encodeURIComponent(oid)}/diff`,
    {
      method: 'GET',
      docUid: uid,
    },
  );
}

export function restoreHistoryVersion(
  uid: string,
  oid: string,
  identity: Identity,
): Promise<{ oid: string }> {
  return request<{ oid: string }>(
    `/api/documents/${encodeURIComponent(uid)}/history/${encodeURIComponent(oid)}/restore`,
    {
      method: 'POST',
      identity,
      docUid: uid,
    },
  );
}

interface RevertHistoryResponse {
  oid: string;
  /** The proposal whose accept the revert undid, open again. */
  reopened_proposal_id: string | null;
  /**
   * Comment threads that accept had resolved, reopened with the proposal.
   * Their `comment.updated` broadcasts skip the acting client.
   */
  reopened_answered_thread_ids?: string[] | null;
}

export function revertHistoryVersion(
  uid: string,
  oid: string,
  identity: Identity,
): Promise<RevertHistoryResponse> {
  return request<RevertHistoryResponse>(
    `/api/documents/${encodeURIComponent(uid)}/history/${encodeURIComponent(oid)}/revert`,
    {
      method: 'POST',
      identity,
      docUid: uid,
    },
  );
}

export function authenticate(
  uid: string,
  password: string,
  opts: { remember?: boolean } = {},
): Promise<void> {
  return request<void>(`/api/documents/${encodeURIComponent(uid)}/auth`, {
    method: 'POST',
    body: JSON.stringify({ password, remember: opts.remember !== false }),
    docUid: uid,
  });
}

export function logoutPasswordSession(uid: string): Promise<void> {
  return request<void>(`/api/documents/${encodeURIComponent(uid)}/logout`, {
    method: 'POST',
    docUid: uid,
  });
}

export function recoverCurrentPassword(uid: string): Promise<{ password: string }> {
  return request<{ password: string }>(
    `/api/documents/${encodeURIComponent(uid)}/password/recover`,
    {
      method: 'POST',
      docUid: uid,
    },
  );
}

/**
 * `imported_history` says what became of the bundle's packed git
 * history: `restored` kept it, `absent` means the bundle never carried
 * one (everything exported before bundle version 5), and `dropped`
 * means it carried one the server could not use, so the document lands
 * with a single commit instead of its real timeline. Optional because
 * older servers don't send it.
 */
export type ImportedHistoryStatus = 'restored' | 'absent' | 'dropped';

interface ImportBundleResponse {
  imported_comments: number;
  imported_edit_proposals?: number;
  imported_history?: ImportedHistoryStatus;
}

export function importDocumentBundle(
  bundle: DocumentBundle,
  identity: Identity,
): Promise<UploadResponse & ImportBundleResponse> {
  return request<UploadResponse & ImportBundleResponse>('/api/documents/import', {
    method: 'POST',
    body: JSON.stringify(bundle),
    identity,
  });
}

// --- assets ----------------------------------------------------------

export function listAttachedAssets(uid: string): Promise<{ assets: AttachedAsset[] }> {
  return request<{ assets: AttachedAsset[] }>(`/api/documents/${encodeURIComponent(uid)}/assets`, {
    method: 'GET',
    docUid: uid,
  });
}

export function uploadAsset(
  uid: string,
  refName: string,
  file: File | Blob,
  identity: Identity,
  kind?: AssetKind,
): Promise<{ asset: AttachedAsset }> {
  const form = new FormData();
  form.append('file', file, fileName(refName, file));
  form.append('ref_name', refName);
  if (kind) form.append('kind', kind);
  // Route through `request()` (which now handles FormData bodies) so
  // the shared 401/password-required wait+retry gate applies —
  // otherwise an upload against a password-protected doc with an
  // expired session would just fail silently instead of triggering
  // the password prompt.
  return request<{ asset: AttachedAsset }>(`/api/documents/${encodeURIComponent(uid)}/assets`, {
    method: 'POST',
    body: form,
    identity,
    docUid: uid,
    // The reader chose this file; it can be as large as the limit allows
    // and as slow as their connection makes it.
    timeoutMs: null,
  });
}

export function deleteAttachedAsset(
  uid: string,
  refName: string,
  identity: Identity,
): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(uid)}/assets/${encodeRefPath(refName)}`,
    { method: 'DELETE', identity, docUid: uid },
  );
}

// --- cover -----------------------------------------------------------

/**
 * Store `file` as the document's book cover. Needs `editor`+; readers and
 * collaborators can still pass a one-off cover to the EPUB export instead.
 */
export function uploadDocumentCover(
  uid: string,
  file: File,
  identity: Identity,
): Promise<{ cover: DocumentCover }> {
  const form = new FormData();
  form.append('file', file, file.name);
  return request<{ cover: DocumentCover }>(`/api/documents/${encodeURIComponent(uid)}/cover`, {
    method: 'PUT',
    body: form,
    identity,
    docUid: uid,
  });
}

export function deleteDocumentCover(uid: string, identity: Identity): Promise<void> {
  return request<void>(`/api/documents/${encodeURIComponent(uid)}/cover`, {
    method: 'DELETE',
    identity,
    docUid: uid,
  });
}

/** Proxy URL for the smallest available version of a document cover. */
export function coverProxyUrl(uid: string, cover: DocumentCover): string {
  const image = cover.thumbnail ?? cover;
  return assetProxyUrl(uid, image.ref_name, image.asset_id);
}

export function assetProxyUrl(uid: string, refName: string, version?: string): string {
  const base = `/api/documents/${encodeURIComponent(uid)}/assets/${encodeRefPath(refName)}`;
  return version ? `${base}?v=${encodeURIComponent(version)}` : base;
}

function encodeRefPath(refName: string): string {
  return refName.split('/').map(encodeURIComponent).join('/');
}

function fileName(refName: string, file: File | Blob): string {
  if (file instanceof File && file.name) return file.name;
  return refName.split('/').pop() ?? 'upload.bin';
}

// --- settings --------------------------------------------------------

export interface DocumentSettingsPatch {
  /** Rename the document. `null` clears it (→ derive from content). */
  name?: string | null;
  default_theme?: string;
  /** `#rrggbb`, or `null` for the theme's own accent. */
  default_accent?: string | null;
  /**
   * Per-document mermaid renderer override. Pass `null` to clear the
   * override and fall back to the server default. Anything outside
   * the typed values is rejected by the server with 400.
   */
  mermaid_renderer?: MermaidRenderer | null;
  password?: null | 'rotate';
  /** Restrict reads to invite-link holders. Independent of `password`. */
  invite_only?: boolean;
}
export interface DocumentSettingsResponse {
  name: string | null;
  default_theme: string;
  default_accent: string | null;
  mermaid_renderer: MermaidRenderer | null;
  password_protected: boolean;
  invite_only: boolean;
  password?: string;
}

export function updateDocumentSettings(
  uid: string,
  patch: DocumentSettingsPatch,
  identity: Identity,
): Promise<DocumentSettingsResponse> {
  return request<DocumentSettingsResponse>(`/api/documents/${encodeURIComponent(uid)}/settings`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    identity,
    docUid: uid,
  });
}

// --- invites --------------------------------------------------------

/**
 *   - 'admin'   — one per doc, rotatable, never shared.
 *   - 'named'   — seeds display_name + role on first visit.
 *   - 'generic' — role only; visitor keeps their own name.
 *   - 'group'   — grants nothing itself; each visitor gets a personal
 *                 named link from it (`source_token` points back).
 */
export type InviteKind = 'admin' | 'named' | 'generic' | 'group';

export interface Invite {
  token: string;
  /** Null for `kind='generic'` and `'group'` (visitors bring their own name). */
  display_name: string | null;
  role: Role;
  kind: InviteKind;
  note: string | null;
  created_at: number;
  created_by_name: string;
  url: string;
  /** Personal link: the group link that minted it. */
  source_token?: string | null;
  /** Personal link still on its generated placeholder name. */
  name_provisional?: boolean;
  name_set_at?: number | null;
  /** Group link: whether it still hands out personal links. Null otherwise. */
  enabled?: boolean | null;
  last_used_at?: number | null;
  /** Personal link: the names it carried before, newest first. */
  previous_names?: string[];
}

export function listInvites(uid: string): Promise<{ invites: Invite[] }> {
  return request<{ invites: Invite[] }>(`/api/documents/${encodeURIComponent(uid)}/invites`, {
    method: 'GET',
    docUid: uid,
  });
}

/**
 * Create an invite. `kind` defaults to 'named' on the server for
 * back-compat with pre-Step-3 clients; pass 'generic' to mint a
 * no-forced-name link.
 */
export function createInvite(
  uid: string,
  payload: {
    kind?: InviteKind;
    /** Required for kind='named'; ignored for kind='generic'. */
    display_name?: string;
    role: Role;
    note?: string | null;
  },
  identity: Identity,
): Promise<{ invite: Invite }> {
  return request<{ invite: Invite }>(`/api/documents/${encodeURIComponent(uid)}/invites`, {
    method: 'POST',
    body: JSON.stringify(payload),
    identity,
    docUid: uid,
  });
}

/**
 * Re-role an existing invite without changing its URL. Applies to the token
 * and to any session already claimed from it, so a recipient with the doc
 * open moves to the new role without re-opening their link.
 *
 * Rejected for the admin invite (403) and for `role: 'admin'` (400).
 */
export function updateInvite(
  uid: string,
  token: string,
  role: Role,
  identity: Identity,
): Promise<{ invite: Invite }> {
  return request<{ invite: Invite }>(
    `/api/documents/${encodeURIComponent(uid)}/invites/${encodeURIComponent(token)}`,
    { method: 'PATCH', body: JSON.stringify({ role }), identity, docUid: uid },
  );
}

/**
 * Turn a group link off (no new personal links; those handed out keep
 * working) or back on.
 */
export function setGroupLinkEnabled(
  uid: string,
  token: string,
  enabled: boolean,
  identity: Identity,
): Promise<{ invite: Invite }> {
  return request<{ invite: Invite }>(
    `/api/documents/${encodeURIComponent(uid)}/invites/${encodeURIComponent(token)}`,
    { method: 'PATCH', body: JSON.stringify({ enabled }), identity, docUid: uid },
  );
}

export function deleteInvite(uid: string, token: string, identity: Identity): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(uid)}/invites/${encodeURIComponent(token)}`,
    { method: 'DELETE', identity, docUid: uid },
  );
}

/**
 * Claim a named/generic invite: the server mints an invite session cookie so
 * the token no longer needs to appear in the URL. The invite itself is NOT
 * deleted, so the same user can re-claim from another browser. Admin invites
 * and password-protected docs return an error — callers should ignore those
 * and fall back to the invite-header flow.
 */
export function claimInvite(
  uid: string,
  token: string,
  heldToken: string | null = null,
): Promise<ClaimResponse> {
  return request<ClaimResponse>(
    `/api/documents/${encodeURIComponent(uid)}/invites/${encodeURIComponent(token)}/claim`,
    {
      method: 'POST',
      body: JSON.stringify(heldToken ? { held_token: heldToken } : {}),
      // For the password prompt on a password document's group link.
      docUid: uid,
    },
  );
}

/**
 * A group link answers with `token`, the link this browser should keep
 * (a fresh personal link, or the held one when `reused`). Other links
 * answer without one.
 */
export interface ClaimResponse {
  display_name?: string | null;
  role: Role;
  token?: string;
  reused?: boolean;
  name_provisional?: boolean;
}

/**
 * Rotate the admin invite: revokes the existing token and issues a fresh
 * one. Useful if the admin URL leaked. Keeps the same display_name + note.
 */
export function rotateAdminInvite(
  uid: string,
  identity: Identity,
): Promise<{ admin_invite: { token: string; url: string; display_name: string } }> {
  return request(`/api/documents/${encodeURIComponent(uid)}/invites/admin/rotate`, {
    method: 'POST',
    identity,
    docUid: uid,
  });
}

// --- keyrings --------------------------------------------------------

const KEYRING_HEADER = 'x-marginalia-keyring';

export interface KeyringWire {
  client_id: string;
  display_name: string;
  /** When the ring's name was chosen; null or absent when unknown. */
  display_name_set_at?: number | null;
  /** What the person calls this ring. Absent from older servers. */
  label?: string | null;
  updated_at?: number;
  /** How long an unused ring lasts before the server sweeps it. */
  idle_ttl_ms?: number;
  docs: KeyringDocEntry[];
}

/** One document as the keyring API reports it. */
export interface KeyringDocEntry {
  doc_uid: string;
  invite_token: string;
  title: string | null;
  /** null when the invite behind this entry was revoked or rotated away. */
  role: Role | null;
  format: DocumentFormat;
  password_protected: boolean;
  /** The main document this one belongs with. Absent from older servers. */
  folder_uid?: string | null;
  updated_at: number;
  added_at: number;
  cover: DocumentCover | null;
  /** The person's tags for it in this ring. Absent from older servers. */
  tags?: string[];
  /** The one group it is filed under in this ring. Absent from older servers. */
  group?: string | null;
  /** Plain text of the summary and about regions. Absent from older servers. */
  summary?: string | null;
  about?: string | null;
}

export interface KeyringSeed {
  doc_uid: string;
  invite_token: string;
  title?: string;
  tags?: string[];
  group?: string;
}

/** Mint a keyring, seeded with the credentials this browser already holds. */
export function createKeyring(
  seeds: KeyringSeed[],
  identity: Identity,
  label: string | null = null,
): Promise<KeyringWire & { token: string }> {
  return request('/api/keyrings', {
    method: 'POST',
    body: JSON.stringify({ docs: seeds, ...(label ? { label } : {}) }),
    identity,
  });
}

export function fetchKeyring(token: string): Promise<KeyringWire> {
  return request('/api/keyrings/self', {
    method: 'GET',
    headers: { [KEYRING_HEADER]: token },
  });
}

export function renameKeyring(
  token: string,
  changes: { display_name?: string; display_name_set_at?: number | null; label?: string | null },
): Promise<{ display_name: string; display_name_set_at?: number | null; label?: string | null }> {
  const { display_name_set_at: setAt, ...rest } = changes;
  return request('/api/keyrings/self', {
    method: 'PATCH',
    headers: { [KEYRING_HEADER]: token },
    body: JSON.stringify({
      ...rest,
      ...(setAt !== null && setAt !== undefined ? { display_name_set_at: setAt } : {}),
    }),
  });
}

/** Destroy the ring server-side, with its copies of the invite tokens. */
export function deleteKeyring(token: string): Promise<void> {
  return request<void>('/api/keyrings/self', {
    method: 'DELETE',
    headers: { [KEYRING_HEADER]: token },
  });
}

export function rotateKeyring(
  token: string,
): Promise<{ token: string; client_id: string; display_name: string; label?: string | null }> {
  return request('/api/keyrings/self/rotate', {
    method: 'POST',
    headers: { [KEYRING_HEADER]: token },
  });
}

export function putKeyringDoc(
  token: string,
  uid: string,
  payload: { invite_token: string; title?: string; tags?: string[]; group?: string | null },
): Promise<{ ok: true }> {
  return request(`/api/keyrings/self/docs/${encodeURIComponent(uid)}`, {
    method: 'PUT',
    headers: { [KEYRING_HEADER]: token },
    body: JSON.stringify(payload),
  });
}

/** Set a document's tags or group in one ring; what is left out stays. */
export function patchKeyringDoc(
  token: string,
  uid: string,
  change: { tags?: readonly string[]; group?: string | null },
): Promise<{ tags: string[]; group: string | null }> {
  return request(`/api/keyrings/self/docs/${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    headers: { [KEYRING_HEADER]: token },
    body: JSON.stringify(change),
  });
}

export function deleteKeyringDoc(token: string, uid: string): Promise<void> {
  return request<void>(`/api/keyrings/self/docs/${encodeURIComponent(uid)}`, {
    method: 'DELETE',
    headers: { [KEYRING_HEADER]: token },
  });
}

export function createKeyringPairing(token: string): Promise<{ code: string; expires_at: number }> {
  return request('/api/keyrings/self/pairings', {
    method: 'POST',
    headers: { [KEYRING_HEADER]: token },
  });
}

/** An agent key as the keyring lists it. The key itself is only ever in `createAgentKey`'s answer. */
export interface AgentKeyWire {
  id: string;
  display_name: string;
  /** Never admin: the server caps keys below it. */
  role: Exclude<Role, 'admin'>;
  created_at: number;
  last_used_at: number | null;
  documents: number;
  /** Only when listed for one document: the key's standing there, null when it cannot open it. */
  document?: AgentKeyDocumentWire | null;
}

export interface AgentKeyDocumentWire {
  role: Exclude<Role, 'admin'>;
  invited: boolean;
  /** False once the role here was set apart from the key's. */
  follows_key: boolean;
  /** The ring's admin link here was rotated elsewhere: the role can't be changed until it syncs. */
  link_stale: boolean;
  /** Shares its links with other documents, so the role covers them too. */
  folder: boolean;
}

export function listAgentKeys(
  token: string,
  opts: { doc?: string } = {},
): Promise<{ agents: AgentKeyWire[] }> {
  const query = opts.doc ? `?doc=${encodeURIComponent(opts.doc)}` : '';
  return request(`/api/keyrings/self/agents${query}`, {
    method: 'GET',
    headers: { [KEYRING_HEADER]: token },
  });
}

/** Re-role a key; its documents that follow it move along, ones set apart keep theirs. */
export function updateAgentKey(
  token: string,
  id: string,
  payload: { role: Role },
): Promise<{ agent: AgentKeyWire }> {
  return request(`/api/keyrings/self/agents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { [KEYRING_HEADER]: token },
    body: JSON.stringify(payload),
  });
}

/** The key's role on one document, minting its invite there if it has none yet. */
export function setAgentDocumentRole(
  token: string,
  id: string,
  docUid: string,
  role: Role,
): Promise<{ role: Role; invited: boolean }> {
  return request(
    `/api/keyrings/self/agents/${encodeURIComponent(id)}/documents/${encodeURIComponent(docUid)}`,
    {
      method: 'PUT',
      headers: { [KEYRING_HEADER]: token },
      body: JSON.stringify({ role }),
    },
  );
}

export function createAgentKey(
  token: string,
  payload: { display_name: string; role: Role },
): Promise<{ key: string; agent: AgentKeyWire }> {
  return request('/api/keyrings/self/agents', {
    method: 'POST',
    headers: { [KEYRING_HEADER]: token },
    body: JSON.stringify(payload),
  });
}

/** Revoke a key and every invite it was given. */
export function deleteAgentKey(token: string, id: string): Promise<void> {
  return request<void>(`/api/keyrings/self/agents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { [KEYRING_HEADER]: token },
  });
}

/** Exchange a pairing code for the keyring it names. No credential needed. */
/** `keepClientId`: this browser already authors under another ring's id and stays with it. */
export function redeemKeyringPairing(
  code: string,
  opts: { keepClientId?: boolean } = {},
): Promise<KeyringWire & { token: string }> {
  return request('/api/pairings/redeem', {
    method: 'POST',
    body: JSON.stringify({ code, ...(opts.keepClientId ? { keep_client_id: true } : {}) }),
  });
}

// --- comments --------------------------------------------------------

export interface CommentAnchor {
  block_id: string;
  /**
   * Last block of a multi-block span; null when the anchor covers a single
   * block. `quote` then holds one `SPAN_SEPARATOR`-joined fragment per
   * covered block, and `start_offset`/`end_offset` are offsets into
   * `block_id` and `end_block_id` respectively.
   */
  end_block_id?: string | null;
  quote: string;
  prefix: string;
  suffix: string;
  start_offset: number;
  end_offset: number;
  /** Enclosing heading hierarchy at comment time (normalized heading texts). */
  heading_path?: string[] | null;
  /** Position within the innermost section at comment time. */
  section_index?: number | null;
  /**
   * Section index at each enclosing heading level, root → innermost.
   * Length = heading_path.length + 1. Used as a graceful fallback when the
   * innermost heading is later renamed/removed.
   */
  section_index_path?: number[] | null;
}

export type CommentLinkStatus = 'linked' | 'low-confidence' | 'conflict' | 'orphaned';

export type ThreadState = 'open' | 'resolved';
export type ThreadResolutionKind = 'resolve' | 'accept' | 'reject';
export type ThreadLinkStatus = CommentLinkStatus;

export interface ThreadResolution {
  kind: ThreadResolutionKind;
  at: number;
  by_name: string | null;
}

export interface ThreadCapabilities {
  reply: boolean;
  resolve: boolean;
  accept: boolean;
  reject: boolean;
  /** Whether the viewer may replace this proposal's proposed text in place. */
  update: boolean;
  repair: boolean;
  /**
   * Whether the viewer may settle this proposal against current main.
   * Wider than `update`: anyone who could accept the proposal may
   * resolve what stands in the way of accepting it, not only its author.
   */
  resolve_conflict: boolean;
  reopen: boolean;
}

export interface ThreadNodeCapabilities {
  edit: boolean;
  delete: boolean;
  /** Whether this viewer may make this comment private/public. */
  hide?: boolean;
  /** Whether the viewer is allowed to add or toggle emoji reactions. */
  react: boolean;
}

export interface CommentReaction {
  emoji: string;
  count: number;
  /** True when the requesting viewer has this reaction on this comment. */
  reacted: boolean;
  /** Display names of authors who reacted, ordered oldest-first. */
  authors: string[];
}

export interface ThreadAnchor {
  block_id: string | null;
  /** Multi-block proposal: ID of the last block in the span. NULL/absent for single-block. */
  end_block_id?: string | null;
  quote: string | null;
  prefix: string;
  suffix: string;
  start_offset: number | null;
  end_offset: number | null;
  heading_path: string[] | null;
  section_index: number | null;
  section_index_path: number[] | null;
}

export interface Comment {
  id: string;
  /** Private comments are returned only to their author. */
  hidden?: boolean;
  body: string;
  author: { client_id: string; display_name: string };
  capabilities: ThreadNodeCapabilities;
  reactions: CommentReaction[];
  created_at: number;
  updated_at: number;
  /**
   * The last time a person changed this comment's text or visibility (or,
   * on a proposal's opener, its proposed text). Null when never edited;
   * unlike `updated_at`, re-anchoring and resolving leave it alone.
   */
  edited?: CommentEdit | null;
}

export interface CommentEdit {
  at: number;
  by_name: string | null;
}

export interface ThreadProposalData {
  whole_document: boolean;
  /**
   * Root comment threads this proposal was written to answer, oldest
   * first; empty if it stands on its own. Several because one edit
   * usually rewrites a paragraph that carries several comments, and
   * accepting it resolves all of them — except one another open proposal
   * also answers. The reverse direction is `Thread.answered_by_thread_ids`.
   */
  answers_thread_ids: string[];
  /**
   * The proposal's current replacement text, recovered from the branch
   * tip for open proposals. Closed proposals omit it because they cannot be
   * edited; their historical change remains available from the diff endpoint.
   * Also null when an open proposal's branch is unreadable (deleted repo,
   * legacy row), in which case in-place editing is impossible.
   */
  proposed_text: string | null;
  /** Base range for an open proposal; omitted with `proposed_text` once closed. */
  source_snapshot: string | null;
}

export interface Thread {
  id: string;
  state: ThreadState;
  resolution: ThreadResolution | null;
  link_status: ThreadLinkStatus;
  anchor: ThreadAnchor;
  capabilities: ThreadCapabilities;
  /** Ordered oldest-first. comments[0] is the opener; remaining are replies. */
  comments: [Comment, ...Comment[]];
  /**
   * Edit proposals written to answer this thread, oldest first. Always
   * empty for a proposal thread — a proposal is not itself a request.
   */
  answered_by_thread_ids: string[];
  /**
   * A passage bookmark rather than a comment: its body is an optional
   * label, and the server only ever returns it to the reader who made it.
   */
  bookmark?: boolean;
  proposal: ThreadProposalData | null;
}

export interface ListThreadsResponse {
  threads: Thread[];
  /** Whole-document totals, unaffected by any filter on the request. */
  counts?: { total: number; open: number; resolved: number };
  /**
   * Every thread the viewer has bookmarked in the document, also regardless
   * of the filter. Absent from a server that predates synced bookmarks.
   */
  bookmarked_thread_ids?: string[];
  mention_candidates: string[];
  pending_mentions: string[];
}

// --- Thread view helpers ---------------------------------------------------

export function isProposal(t: Thread): t is Thread & { proposal: ThreadProposalData } {
  return t.proposal !== null;
}

export function isComment(t: Thread): boolean {
  return t.proposal === null;
}

export function isBookmark(t: Thread): boolean {
  return t.bookmark === true;
}

export type ProposalStatus = 'open' | 'accepted' | 'rejected';

export function proposalStatus(t: Thread): ProposalStatus {
  if (t.state === 'open') return 'open';
  if (t.resolution?.kind === 'accept') return 'accepted';
  if (t.resolution?.kind === 'reject') return 'rejected';
  return 'open';
}

export function isOrphan(t: Thread): boolean {
  return t.link_status === 'orphaned';
}

export function isResolved(t: Thread): boolean {
  return t.state === 'resolved';
}

export function threadAuthor(t: Thread): { client_id: string; display_name: string } {
  return t.comments[0].author;
}

export function threadCreatedAt(t: Thread): number {
  return t.comments[0].created_at;
}

const listThreadsInflight = new Map<string, Promise<ListThreadsResponse>>();

/**
 * Ceiling on a single thread read.
 *
 * Deduping in-flight reads means a request that never settles is worse
 * than one that fails: its key is never released, so every later caller
 * is handed the same hung promise and the document keeps its empty
 * comment column for as long as the page is open. A half-open socket
 * (network changed under us, a proxy that stopped answering) does
 * exactly that. Bound it so the failure is a rejection the retry ladder
 * and the reconnect path can both act on.
 *
 * Generous on purpose — this covers the body too, and the payload grows
 * with the comment count.
 */
const LIST_THREADS_TIMEOUT_MS = 30_000;

// LRU cache of the last-fetched thread list per document uid.
// Capped at MAX_SNAPSHOT_DOCS entries; evicts the least-recently-used document
// when the cap is exceeded. Map insertion order is used as the LRU key, so
// every write deletes-then-reinserts to move the entry to the back.
const MAX_SNAPSHOT_DOCS = 10;
const threadSnapshots = new Map<string, Thread[]>();

function snapshotGet(uid: string): Thread[] | undefined {
  const threads = threadSnapshots.get(uid);
  if (threads !== undefined) {
    threadSnapshots.delete(uid);
    threadSnapshots.set(uid, threads);
  }
  return threads;
}

function snapshotSet(uid: string, threads: Thread[]): void {
  threadSnapshots.delete(uid);
  threadSnapshots.set(uid, threads);
  if (threadSnapshots.size > MAX_SNAPSHOT_DOCS) {
    const oldest = threadSnapshots.keys().next().value;
    if (oldest !== undefined) threadSnapshots.delete(oldest);
  }
}

export function listThreads(
  uid: string,
  opts: { consumeMentions?: boolean; fresh?: boolean; state?: 'open' | 'all' } = {},
): Promise<ListThreadsResponse> {
  const consumeMentions = opts.consumeMentions !== false;
  // `state=all` by default: the viewer renders resolved threads too —
  // collapsed, filterable, and reopenable — so it wants the archive as
  // well. Callers opening a document ask for `open` first to get the live
  // column on screen without waiting for the archive, which on a
  // long-reviewed document is the overwhelming majority of the payload.
  const state = opts.state ?? 'all';
  // State is part of the key: an open-only read must never be handed to a
  // caller that asked for the archive.
  const cacheKey = `${uid}:${state}:${consumeMentions ? 'consume' : 'peek'}`;
  const existing = listThreadsInflight.get(cacheKey);
  // Mutation reconciliation must start a read after that mutation, even when
  // an older read for the same document is still in flight. Reusing the older
  // promise is precisely how two simultaneous resolves used to collapse back
  // to the first resolve's snapshot.
  if (existing && !opts.fresh) return existing;

  const query = new URLSearchParams({ state });
  if (!consumeMentions) query.set('consume_mentions', 'false');
  const promise = request<ListThreadsResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads?${query}`,
    {
      method: 'GET',
      docUid: uid,
      timeoutMs: LIST_THREADS_TIMEOUT_MS,
    },
  )
    .then((res) => {
      // Only a full read is a complete index of the document. Letting a
      // filtered one land here would tell `findCommentLocation` that every
      // resolved thread had ceased to exist.
      if (state === 'all') snapshotSet(uid, res.threads);
      return res;
    })
    .finally(() => {
      // Only clear our own entry: a later call may already have claimed
      // the key, and dropping that one would let a third caller start a
      // duplicate read alongside it.
      if (listThreadsInflight.get(cacheKey) === promise) {
        listThreadsInflight.delete(cacheKey);
      }
    });

  listThreadsInflight.set(cacheKey, promise);
  return promise;
}

/**
 * Read one thread by id.
 *
 * The realtime path uses this to reconcile a single thread instead of
 * re-reading the whole document: a remote comment used to cost a full
 * `state=all` refetch — every thread, including an archive that had not
 * changed — for one card's worth of new text.
 *
 * The server resolves a reply id to its root thread, so callers may pass
 * either. Returns null when the thread is gone or no longer visible to
 * this viewer, which the caller should treat as a removal.
 */
export async function fetchThread(uid: string, threadId: string): Promise<Thread | null> {
  const query = new URLSearchParams({
    state: 'all',
    thread_id: threadId,
    // A targeted reconcile is not the reader looking at their mentions;
    // consuming them here would drop the notification the next full read
    // is supposed to deliver.
    consume_mentions: 'false',
  });
  const res = await request<ListThreadsResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads?${query}`,
    { method: 'GET', docUid: uid, timeoutMs: LIST_THREADS_TIMEOUT_MS },
  );
  // At most one row can match: the filter is "this id, or the root of the
  // reply with this id", and no reply shares an id with a root.
  const thread = res.threads[0] ?? null;
  if (thread) rememberThread(uid, thread);
  else forgetComment(uid, threadId);
  return thread;
}

interface ThreadMutationResponse {
  thread: Thread;
  created_reply_id?: string | null;
  /** Present when the action rewrote the document (accept / reopen-accept). */
  document?: AcceptedDocument | null;
  /**
   * Plain comment threads the accepted proposal answered, which the server
   * resolved along with it. Their `comment.updated` broadcasts deliberately
   * skip the acting client, so this response is the only place that client
   * hears about them.
   */
  resolved_answered_thread_ids?: string[] | null;
  /**
   * Comment threads the reopened proposal answers that an accept had
   * resolved, which the server reopened along with it. Only this response
   * tells the acting client, as with `resolved_answered_thread_ids`.
   */
  reopened_answered_thread_ids?: string[] | null;
}

/** The post-accept document, so callers need not re-fetch it. */
export interface AcceptedDocument {
  oid: string;
  source: string;
  rendered: RenderedDocument;
}

interface CommentLocation {
  thread: Thread;
}

function rememberThread(uid: string, thread: Thread): void {
  const current = snapshotGet(uid) ?? [];
  const index = current.findIndex((entry) => entry.id === thread.id);
  const next =
    index >= 0
      ? current.map((entry, idx) => (idx === index ? thread : entry))
      : [...current, thread];
  next.sort((a, b) => a.comments[0].created_at - b.comments[0].created_at);
  snapshotSet(uid, next);
}

function forgetComment(uid: string, commentId: string): void {
  const current = snapshotGet(uid);
  if (!current) return;

  const next = current
    .filter((thread) => thread.id !== commentId)
    .map((thread) => {
      if (!thread.comments.some((c) => c.id === commentId)) return thread;
      const [head, ...tail] = thread.comments;
      return {
        ...thread,
        comments: [head, ...tail.filter((c) => c.id !== commentId)] as [Comment, ...Comment[]],
      };
    });
  snapshotSet(uid, next);
}

function findCommentLocationInThreads(
  threads: Thread[],
  commentId: string,
): CommentLocation | null {
  for (const thread of threads) {
    if (thread.comments.some((c) => c.id === commentId)) return { thread };
  }
  return null;
}

async function findCommentLocation(uid: string, commentId: string): Promise<CommentLocation> {
  const cached = snapshotGet(uid);
  const inCache = cached ? findCommentLocationInThreads(cached, commentId) : null;
  if (inCache) return inCache;

  const fresh = await listThreads(uid, { consumeMentions: false });
  const location = findCommentLocationInThreads(fresh.threads, commentId);
  if (location) return location;
  throw new ApiError(404, 'not-found');
}

export function createComment(
  uid: string,
  payload: {
    anchor?: CommentAnchor;
    parent_id?: string;
    body: string;
  },
  identity: Identity,
): Promise<Thread> {
  if (payload.parent_id) {
    return request<ThreadMutationResponse>(
      `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(payload.parent_id)}/respond`,
      {
        method: 'POST',
        body: JSON.stringify({ body: payload.body }),
        identity,
        docUid: uid,
      },
    ).then((res) => {
      rememberThread(uid, res.thread);
      return res.thread;
    });
  }

  return request<ThreadMutationResponse>(`/api/documents/${encodeURIComponent(uid)}/threads`, {
    method: 'POST',
    body: JSON.stringify({
      anchor: payload.anchor,
      body: payload.body,
    }),
    identity,
    docUid: uid,
  }).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

/**
 * Bookmark a thread for the viewer, or take the bookmark off. Resolves to
 * every thread the viewer has bookmarked in the document, which includes
 * whatever their other devices changed since this one last read.
 */
export function setThreadBookmarked(
  uid: string,
  threadId: string,
  bookmarked: boolean,
  identity: Identity,
): Promise<string[]> {
  return request<{ bookmarked_thread_ids: string[] }>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(threadId)}/bookmark`,
    { method: bookmarked ? 'PUT' : 'DELETE', identity, docUid: uid },
  ).then((res) => res.bookmarked_thread_ids);
}

/** Marks a place in the document: an anchored thread with no text, private to its author until they share it. */
export function createBookmark(
  uid: string,
  anchor: CommentAnchor,
  identity: Identity,
): Promise<Thread> {
  return request<ThreadMutationResponse>(`/api/documents/${encodeURIComponent(uid)}/threads`, {
    method: 'POST',
    body: JSON.stringify({ anchor, bookmark: true }),
    identity,
    docUid: uid,
  }).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

export async function updateComment(
  uid: string,
  cid: string,
  body: string,
  identity: Identity,
): Promise<Thread> {
  const location = await findCommentLocation(uid, cid);
  const tid = location.thread.id;
  const isOpener = location.thread.comments[0].id === cid;
  const path = isOpener
    ? `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(tid)}`
    : `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(tid)}/comments/${encodeURIComponent(cid)}`;
  const res = await request<ThreadMutationResponse>(path, {
    method: 'PATCH',
    body: JSON.stringify({ body }),
    identity,
    docUid: uid,
  });
  rememberThread(uid, res.thread);
  return res.thread;
}

export async function setCommentHidden(
  uid: string,
  commentId: string,
  hidden: boolean,
  identity: Identity,
): Promise<Thread> {
  const location = await findCommentLocation(uid, commentId);
  const threadId = location.thread.id;
  const isOpener = location.thread.comments[0].id === commentId;
  const path = isOpener
    ? `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(threadId)}`
    : `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`;
  const res = await request<ThreadMutationResponse>(path, {
    method: 'PATCH',
    body: JSON.stringify({ hidden }),
    identity,
    docUid: uid,
  });
  rememberThread(uid, res.thread);
  return res.thread;
}

/**
 * Returns the updated `Thread` so callers can splice it into local
 * state without a follow-up `listThreads()`. Pre-update local cache is
 * still patched via `rememberThread` for any other consumer that reads
 * straight from the snapshot.
 */
export async function toggleCommentReaction(
  uid: string,
  cid: string,
  emoji: string,
  identity: Identity,
): Promise<Thread> {
  const location = await findCommentLocation(uid, cid);
  const tid = location.thread.id;
  const path = `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(tid)}/comments/${encodeURIComponent(cid)}/reactions`;
  const res = await request<ThreadMutationResponse>(path, {
    method: 'POST',
    body: JSON.stringify({ emoji }),
    identity,
    docUid: uid,
  });
  rememberThread(uid, res.thread);
  return res.thread;
}

export async function deleteComment(uid: string, cid: string, identity: Identity): Promise<void> {
  const location = await findCommentLocation(uid, cid);
  const tid = location.thread.id;
  const isOpener = location.thread.comments[0].id === cid;
  const path = isOpener
    ? `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(tid)}`
    : `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(tid)}/comments/${encodeURIComponent(cid)}`;
  await request<void>(path, {
    method: 'DELETE',
    identity,
    docUid: uid,
  });
  forgetComment(uid, cid);
}

// --- edit proposals --------------------------------------------------

export function createEditProposal(
  uid: string,
  payload: {
    anchor_block_id: string;
    anchor_end_block_id?: string | null;
    anchor_quote: string;
    /** Without it the server takes the first copy of a repeated block. */
    anchor_section?: AnchorSection | null;
    proposed_text: string;
    rationale?: string | null;
    /**
     * Comment threads this proposal answers; accepting it resolves each one
     * no other open proposal also answers.
     */
    answers_thread_ids?: string[];
  },
  identity: Identity,
): Promise<Thread> {
  return request<ThreadMutationResponse>(`/api/documents/${encodeURIComponent(uid)}/threads`, {
    method: 'POST',
    body: JSON.stringify({
      anchor: {
        block_id: payload.anchor_block_id,
        end_block_id: payload.anchor_end_block_id ?? null,
        quote: payload.anchor_quote,
        ...payload.anchor_section,
      },
      body: payload.rationale,
      proposal: {
        proposed_text: payload.proposed_text,
        ...(payload.answers_thread_ids?.length
          ? { answers_thread_ids: payload.answers_thread_ids }
          : {}),
      },
    }),
    identity,
    docUid: uid,
  }).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

/**
 * Create a whole-document proposal — replaces the entire source on accept.
 * Anchored at the first block of the current document so the thread renders
 * at the very top of the inline-comment column. The "Proposed document
 * change" badge is driven by `whole_document = true` on the proposal row.
 */
export function createDocumentProposal(
  uid: string,
  payload: {
    proposed_text: string;
    rationale?: string | null;
    anchor_block_id: string;
    anchor_quote: string;
  },
  identity: Identity,
): Promise<void> {
  return request<ThreadMutationResponse>(`/api/documents/${encodeURIComponent(uid)}/threads`, {
    method: 'POST',
    body: JSON.stringify({
      anchor: {
        block_id: payload.anchor_block_id,
        end_block_id: null,
        quote: payload.anchor_quote,
      },
      body: payload.rationale,
      proposal: { proposed_text: payload.proposed_text, whole_document: true },
    }),
    identity,
    docUid: uid,
  }).then((res) => {
    rememberThread(uid, res.thread);
  });
}

/**
 * Replace an open proposal's proposed text in place. Authors and document
 * admins may do this; gate on `thread.capabilities.update`. The branch is
 * rebuilt against current main, so this also clears a stale/conflicted
 * proposal. An optional `comment` is posted as a reply in the same request,
 * leaving a revision note in the discussion.
 */
export function updateEditProposal(
  uid: string,
  pid: string,
  payload: { proposed_text: string; comment?: string },
  identity: Identity,
): Promise<Thread> {
  const comment = payload.comment?.trim();
  return request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        proposal: { proposed_text: payload.proposed_text },
        ...(comment ? { comment } : {}),
      }),
      identity,
      docUid: uid,
    },
  ).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

export function deleteEditProposal(uid: string, pid: string, identity: Identity): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}`,
    { method: 'DELETE', identity, docUid: uid },
  ).then(() => {
    forgetComment(uid, pid);
  });
}

export function deleteThread(uid: string, threadId: string, identity: Identity): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(threadId)}`,
    { method: 'DELETE', identity, docUid: uid },
  ).then(() => {
    forgetComment(uid, threadId);
  });
}

export function acceptEditProposal(
  uid: string,
  pid: string,
  identity: Identity,
  body?: string,
): Promise<{
  thread: Thread;
  document: AcceptedDocument | null;
  resolvedAnsweredThreadIds: string[];
}> {
  const replyBody = body?.trim();
  return request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/respond`,
    {
      method: 'POST',
      body: JSON.stringify({
        action: 'accept',
        ...(replyBody ? { body: replyBody } : {}),
      }),
      identity,
      docUid: uid,
    },
  ).then((res) => {
    rememberThread(uid, res.thread);
    return {
      thread: res.thread,
      document: res.document ?? null,
      resolvedAnsweredThreadIds: res.resolved_answered_thread_ids ?? [],
    };
  });
}

export function rejectEditProposal(
  uid: string,
  pid: string,
  identity: Identity,
  body?: string,
): Promise<Thread> {
  const replyBody = body?.trim();
  return request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/respond`,
    {
      method: 'POST',
      body: JSON.stringify({
        action: 'reject',
        ...(replyBody ? { body: replyBody } : {}),
      }),
      identity,
      docUid: uid,
    },
  ).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

/**
 * Pass `{ mergeable: true }` to opt the diff response into a `mergeable`
 * status (`'clean' | 'conflict' | 'stale'`). The server only honours the
 * opt-in for callers with propose permission; read-only viewers still
 * get `null`. Editors get a non-null status without the opt-in for
 * open, acceptable proposals; accepted/rejected and orphaned/unanchored
 * proposals always return `null` regardless of caller role.
 */
export function getEditProposalDiff(
  uid: string,
  pid: string,
  opts: { mergeable?: boolean } = {},
): Promise<ProposalDiff> {
  const path = `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/diff`;
  const url = opts.mergeable ? `${path}?mergeable=1` : path;
  return request<ProposalDiff>(url, { method: 'GET', docUid: uid });
}

/**
 * The three-way state of an open proposal against the document as it
 * stands now. A read — nothing is written until `resolveEditProposal`.
 */
export function getEditProposalConflict(uid: string, pid: string): Promise<ProposalConflict> {
  return request<ProposalConflict>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/conflict`,
    { method: 'GET', docUid: uid },
  );
}

/**
 * Settle a proposal against current main. Omit `resolved_text` to take
 * the merge the server can make unaided — it answers 409
 * `proposal-conflict` when there isn't one. Either way the branch is
 * rebuilt on current main, so a later accept needs no merge.
 */
export function resolveEditProposalConflict(
  uid: string,
  pid: string,
  payload: { resolved_text?: string; comment?: string },
  identity: Identity,
): Promise<Thread> {
  const comment = payload.comment?.trim();
  return request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...(payload.resolved_text !== undefined ? { resolved_text: payload.resolved_text } : {}),
        ...(comment ? { comment } : {}),
      }),
      identity,
      docUid: uid,
    },
  ).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

export function repairEditProposalAnchor(
  uid: string,
  pid: string,
  identity: Identity,
): Promise<Thread> {
  return request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(pid)}/repair`,
    {
      method: 'POST',
      identity,
      docUid: uid,
    },
  ).then((res) => {
    rememberThread(uid, res.thread);
    return res.thread;
  });
}

/**
 * Resolve or reopen a thread. Reopening a rejected proposal can reopen
 * comments it answers (see `reopened_answered_thread_ids`).
 */
export async function resolveThread(
  uid: string,
  threadId: string,
  resolved: boolean,
  identity: Identity,
  body?: string,
): Promise<{ thread: Thread; reopenedAnsweredThreadIds: string[] }> {
  const replyBody = body?.trim();
  const res = await request<ThreadMutationResponse>(
    `/api/documents/${encodeURIComponent(uid)}/threads/${encodeURIComponent(threadId)}/respond`,
    {
      method: 'POST',
      body: JSON.stringify({
        action: resolved ? 'resolve' : 'reopen',
        ...(replyBody ? { body: replyBody } : {}),
      }),
      identity,
      docUid: uid,
    },
  );
  rememberThread(uid, res.thread);
  return {
    thread: res.thread,
    reopenedAnsweredThreadIds: res.reopened_answered_thread_ids ?? [],
  };
}
