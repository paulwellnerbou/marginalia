import type { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { BlockSourceRange, ReviewExportData, ReviewThread } from '@marginalia/renderer';
import {
  docMetaPlainText,
  exportDocx,
  extractDocMeta,
  extractDocumentTitle,
  rewriteAssetReferences,
  sanitizeDocumentFilename,
  spanHead,
  splitMarkdownChapters,
} from '@marginalia/renderer';
import { normalizeAccent } from '@marginalia/themes/accent';
import type { Context } from 'hono';
import { Hono } from 'hono';
import JSZip from 'jszip';
import {
  anchorUnchanged,
  prepareBlockReplacements,
  REANCHOR_COMMENT_SQL,
  reanchor,
  reanchorParams,
  TOP_LEVEL_COMMENTS_SQL,
  type TopLevelCommentRow,
} from '../anchoring.js';
import {
  accessDocument,
  authorize,
  canEdit,
  checkSession,
  createSession,
  deleteSession,
  hashPassword,
  type Identity,
  INVITE_HEADER,
  INVITE_SESSION_COOKIE,
  inviteTokenCookie,
  needsName,
  parseCookie,
  readIdentity,
  readInvite,
  readSession,
  revokeInviteSessions,
  SESSION_COOKIE,
  verifyPassword,
} from '../auth.js';
import type { BlobStore } from '../blob-store.js';
import { locateAllBlocksFor } from '../block-locate.js';
import { mapWithConcurrency } from '../concurrency.js';
import type { ServerConfig } from '../config.js';
import { COVER_MAX_BYTES, loadCoverDescriptor, loadStoredCover, sniffCoverMime } from '../cover.js';
import type {
  CommentRow,
  DocumentFormat,
  DocumentRow,
  EditProposalStatus,
  InviteKind,
  InviteRole,
  InviteRow,
  MermaidRenderer,
} from '../db.js';
import {
  isDocumentFormat,
  isInviteKind,
  isInviteRole,
  isMermaidRenderer,
  PROPOSAL_ANSWERS_JSON_SQL,
  parseAnswerIds,
} from '../db.js';
import { accentOverrideCss, exportAccent } from '../export/accent-css.js';
import { type EpubChapter, type EpubCover, exportEpub } from '../export/epub.js';
import {
  countLiveMermaidBlocks,
  demoteLiveMermaidBlocks,
  inlineImageAssets,
  type MermaidPrerasterResolver,
  prerasterizeMermaid,
} from '../export/html-envelope.js';
import { Base64StreamEncoder, jsonTextStream } from '../export/json-stream.js';
import { renderMermaidWithChromium } from '../export/mermaid-chromium.js';
import {
  type MermaidImageFormat,
  MermaidRenderEngineMissingError,
  type RenderedMermaidImage,
  renderMermaidToImage,
} from '../export/mermaid-rust.js';
import {
  ExportBusyError,
  ExportEngineMissingError,
  ExportTimeoutError,
  exportPdf,
} from '../export/pdf.js';
import { loadPrintCss, loadThemeCss } from '../export/theme-css.js';
import type {
  FileVersionReader,
  HistoryEntry as GitHistoryEntry,
  GitStore,
  HistoryPackStream,
} from '../git-store.js';
import {
  deleteDocNameHistory,
  deleteNameHistory,
  mintPersonalLink,
  personalLinkCount,
  previousNamesByInvite,
  readNameSetAt,
  revokeGroupLink,
  roleAtLeast,
} from '../group-links.js';
import { newDocumentUid, newInviteToken } from '../ids.js';
import { clientKey, FixedWindowRateLimiter } from '../rate-limit.js';
import type { Realtime } from '../realtime.js';
import { renderDocumentCached, renderDocumentCopy } from '../render-cache.js';
import { listDocUserNameMap, upsertDocUser } from '../users.js';
import { gcAssetIfOrphan, listAttached } from './assets.js';
import { toWire as toCommentWire } from './comments.js';
import {
  loadProposalRow,
  prepareAcceptUndo,
  readProposalContent,
  reanchorProposals,
  reopenAnsweredThreads,
  toWire as toEditProposalWire,
} from './edit-proposals.js';

// ---------------------------------------------------------------------
// Mermaid renderer dispatch
// ---------------------------------------------------------------------

/**
 * Resolve the effective renderer for an export request.
 *
 * Order:
 *   1. `?mermaid=mmdr|chromium` query — ad-hoc preview override.
 *   2. Per-document `mermaid_renderer` column.
 *   3. Server-wide default from `MARGINALIA_MERMAID_RENDERER_DEFAULT`.
 *   4. Hard-coded `'mmdr'`.
 *
 * Returns the choice + a short label for telemetry / log lines.
 */
function effectiveMermaidRenderer(doc: DocumentRow, c: Context): MermaidRenderer {
  const queryRaw = c.req.query('mermaid');
  if (typeof queryRaw === 'string' && isMermaidRenderer(queryRaw)) return queryRaw;
  if (doc.mermaid_renderer) return doc.mermaid_renderer;
  const envRaw = process.env.MARGINALIA_MERMAID_RENDERER_DEFAULT;
  if (envRaw && isMermaidRenderer(envRaw)) return envRaw;
  return 'mmdr';
}

/**
 * Wrap a renderer (mmdr / chromium) in the swallow-and-fall-back
 * policy shared by every export caller: parse / render errors return
 * `null` so the per-block fallback fires; engine-missing logs once
 * per export (closure captured in the calling route) and returns
 * `null` so the export still succeeds with placeholders.
 *
 * `format` is the bytes shape the caller wants: PNG for DOCX,
 * SVG for the PDF pre-rasterizer (mmdr path).
 */
function makeMermaidResolver(
  choice: MermaidRenderer,
  format: MermaidImageFormat,
  onceWarn: (msg: string) => void,
): (source: string) => Promise<RenderedMermaidImage | null> {
  const impl = choice === 'chromium' ? renderMermaidWithChromium : renderMermaidToImage;
  return async (source) => {
    try {
      return await impl(source, format);
    } catch (err) {
      if (err instanceof MermaidRenderEngineMissingError) {
        onceWarn(err.message);
        return null;
      }
      // Render / timeout errors fall back to placeholder too.
      return null;
    }
  };
}

export interface AppDeps {
  db: Database;
  store: GitStore;
  blobs: BlobStore;
  config: ServerConfig;
  realtime: Realtime;
}

interface BundleCommentRow extends CommentRow {
  proposal_status: EditProposalStatus | null;
  accepted_oid: string | null;
  branch_ref: string | null;
  base_oid: string | null;
  base_block_start: number | null;
  base_block_end: number | null;
  answers_comment_ids: string | null;
}

export function documentsRouter(deps: AppDeps): Hono {
  const r = new Hono();
  // Per-router, like the keyring limiters: tests get fresh counters per app.
  const groupLinkLimiter = new FixedWindowRateLimiter({
    limit: deps.config.groupLinkMintPerClient,
    windowMs: deps.config.groupLinkMintWindowMs,
  });

  r.post('/', async (c) => createDocument(c, deps));
  r.post('/import', async (c) => importDocument(c, deps));
  r.get('/:uid', async (c) => getDocument(c, deps));
  r.get('/:uid/export', async (c) => exportDocument(c, deps));
  r.get('/:uid/export.docx', async (c) => exportDocumentAsDocx(c, deps));
  r.get('/:uid/export.accepted-source', async (c) =>
    exportDocumentSourceWithAcceptedProposals(c, deps),
  );
  r.get('/:uid/export.accepted.docx', async (c) =>
    exportDocumentAsDocx(c, deps, { acceptedProposals: true }),
  );
  r.get('/:uid/export.chapters.zip', async (c) => exportDocumentChapters(c, deps));
  r.get('/:uid/export.accepted.chapters.zip', async (c) =>
    exportDocumentChapters(c, deps, { acceptedProposals: true }),
  );
  r.post('/:uid/export.epub', async (c) => exportDocumentAsEpub(c, deps));
  r.post('/:uid/export.accepted.epub', async (c) =>
    exportDocumentAsEpub(c, deps, { acceptedProposals: true }),
  );
  r.get('/:uid/export.pdf', async (c) => exportDocumentAsPdf(c, deps));
  r.put('/:uid', async (c) => updateDocument(c, deps));
  r.patch('/:uid/settings', async (c) => updateSettings(c, deps));
  r.post('/:uid/copy', async (c) => copyDocument(c, deps));
  r.post('/:uid/move-to-folder', async (c) => moveToFolder(c, deps));
  r.delete('/:uid', async (c) => deleteDocument(c, deps));
  r.get('/:uid/history', async (c) => getHistory(c, deps));
  r.get('/:uid/history/:oid/diff', async (c) => getHistoryDiff(c, deps));
  r.post('/:uid/history/:oid/restore', async (c) => restoreHistoryVersion(c, deps));
  r.post('/:uid/history/:oid/revert', async (c) => revertHistoryEdit(c, deps));
  r.post('/:uid/auth', async (c) => authenticate(c, deps));
  r.post('/:uid/logout', async (c) => logout(c, deps));
  r.post('/:uid/password/recover', async (c) => recoverCurrentPassword(c, deps));

  r.get('/:uid/invites', async (c) => listInvites(c, deps));
  r.post('/:uid/invites', async (c) => createInvite(c, deps));
  r.post('/:uid/invites/admin/rotate', async (c) => rotateAdminInvite(c, deps));
  r.post('/:uid/invites/:token/claim', async (c) => claimInvite(c, deps, groupLinkLimiter));
  r.patch('/:uid/invites/:token', async (c) => updateInvite(c, deps));
  r.delete('/:uid/invites/:token', async (c) => deleteInvite(c, deps));

  return r;
}

// --- POST /api/documents ---------------------------------------------

async function createDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const identity = readIdentity(c.req.raw.headers);
  if (!identity) return c.json({ error: 'identity-required' }, 400);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);

  // Accept `source` as the format-neutral field name, and keep `markdown`
  // working for old clients still using that key.
  const sourceRaw = typeof body.source === 'string' ? body.source : body.markdown;
  if (typeof sourceRaw !== 'string' || sourceRaw.length === 0) {
    return c.json({ error: 'source-required' }, 400);
  }
  const format: DocumentFormat = isDocumentFormat(body.format) ? body.format : 'markdown';

  if (body.folder !== undefined) {
    if (typeof body.folder !== 'string' || body.folder.length === 0) {
      return c.json({ error: 'invalid-folder' }, 400);
    }
    return createFolderDocument(c, deps, body, {
      folderRef: body.folder,
      source: sourceRaw,
      format,
      fallbackIdentity: identity,
    });
  }

  const uid = newDocumentUid();
  const now = Date.now();

  let passwordHash: string | null = null;
  let plaintextPassword: string | null = null;
  if (body.password_protected === true) {
    plaintextPassword = generatePassword();
    passwordHash = await hashPassword(plaintextPassword);
  }

  // Invite-only is the default: a new document's URL is not a credential,
  // and there is no window between the upload and a follow-up PATCH in which
  // it is. Opening one up is an explicit `invite_only: false` — which also
  // keeps old clients that never send the field on the safe side.
  const inviteOnly = body.invite_only !== false;

  const theme = typeof body.default_theme === 'string' ? body.default_theme : 'default';
  const docName =
    typeof body.name === 'string' && body.name.trim().length > 0
      ? body.name.trim().slice(0, 200)
      : null;

  await store.write({ uid, format }, sourceRaw, identity, 'upload');

  // editable_by_anyone is deprecated; always 0 on new rows, unread by authorize().
  db.prepare(
    `INSERT INTO documents
       (uid, repo_dir, name, password_hash, editable_by_anyone, invite_only, default_theme, format, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
  ).run(uid, uid, docName, passwordHash, inviteOnly ? 1 : 0, theme, format, now, now);
  upsertDocUser(db, uid, identity);

  // Every doc gets an admin invite for its creator. The returned URL is the
  // admin's canonical way to come back to the doc.
  const adminInvite = createInviteRow(db, {
    docUid: uid,
    displayName: identity.displayName,
    role: 'admin',
    kind: 'admin',
    note: 'Author',
    createdByName: identity.displayName,
  });
  if (plaintextPassword) {
    const recovery = encryptRecoverablePassword(plaintextPassword, uid, adminInvite.token);
    db.prepare(
      `UPDATE documents
          SET password_recovery_ciphertext = ?, password_recovery_iv = ?
        WHERE uid = ?`,
    ).run(recovery.ciphertext, recovery.iv, uid);
  }

  const response: Record<string, unknown> = {
    uid,
    name: docName,
    admin_invite: {
      token: adminInvite.token,
      url: `/d/${uid}/${adminInvite.token}`,
      display_name: adminInvite.display_name,
    },
    default_theme: theme,
    // New documents inherit the server-default renderer until the
    // owner overrides it via PATCH. Surface as null so clients can
    // tell "explicit choice" from "use server default" without an
    // extra round-trip.
    mermaid_renderer: null,
    format,
    invite_only: inviteOnly,
  };
  if (plaintextPassword) {
    response.password = plaintextPassword;
    c.header('Cache-Control', 'no-store');
  }
  return c.json(response, 201);
}

/**
 * POST /api/documents with `folder`: add a document to the folder that
 * `folderRef` belongs to. Any document in the folder names it, and a new
 * document always joins the main document's folder, so folders stay one
 * level deep.
 *
 * Nothing about access is created. The main document's password, invites
 * and sessions decide it (see `authorize`), so every link into the folder
 * opens the new document too, and the response carries no link of its own.
 * Editors may add one, since it is content, not access.
 */
async function createFolderDocument(
  c: Context,
  deps: AppDeps,
  body: Record<string, unknown>,
  opts: { folderRef: string; source: string; format: DocumentFormat; fallbackIdentity: Identity },
) {
  const { db, store } = deps;
  const target = loadDoc(db, opts.folderRef);
  const main = target ? accessDocument(db, target) : null;
  if (!main) return c.json({ error: 'folder-not-found' }, 404);

  const decision = authorizeRequest(c, deps, main);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (!canEdit(decision.role)) return c.json({ error: 'forbidden' }, 403);
  const identity = decision.identity ?? opts.fallbackIdentity;

  // The name is what the folder lists it by; its content may not have a
  // title yet, and "OUTLINE" is how a person would pick it out anyway.
  const docName = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  if (!docName) return c.json({ error: 'name-required' }, 400);

  const theme = typeof body.default_theme === 'string' ? body.default_theme : main.default_theme;
  const uid = newDocumentUid();
  const now = Date.now();

  await store.write({ uid, format: opts.format }, opts.source, identity, 'upload');

  const created = db.transaction(() => {
    // The folder may have been deleted while the write above was pending,
    // and a row pointing at a missing main document could never be opened
    // or deleted again.
    if (!db.prepare('SELECT 1 FROM documents WHERE uid = ?').get(main.uid)) return false;
    // invite_only = 1 is inert while folder_uid is set; it only keeps this
    // row on the closed side if anything ever reads it directly.
    db.prepare(
      `INSERT INTO documents
         (uid, repo_dir, name, password_hash, editable_by_anyone, invite_only, default_theme,
          default_accent, format, mermaid_renderer, folder_uid, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 0, 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uid,
      uid,
      docName,
      theme,
      main.default_accent,
      opts.format,
      main.mermaid_renderer,
      main.uid,
      now,
      now,
    );
    // The folder's people, so author names and @mentions resolve here
    // before each of them has visited.
    copyDocUsers(db, main.uid, uid);
    upsertDocUser(db, uid, identity);
    return true;
  })();
  if (!created) {
    await store.destroyDocRepo(uid).catch(() => undefined);
    return c.json({ error: 'folder-not-found' }, 404);
  }

  return c.json(
    {
      uid,
      name: docName,
      folder_uid: main.uid,
      url: `/d/${uid}`,
      default_theme: theme,
      default_accent: main.default_accent,
      mermaid_renderer: main.mermaid_renderer,
      format: opts.format,
      invite_only: main.invite_only === 1,
      password_protected: main.password_hash !== null,
    },
    201,
  );
}

// --- POST /api/documents/:uid/move-to-folder -------------------------

/**
 * Move a standalone document into the folder `body.folder` belongs to, so
 * the links people already hold for that folder open it too. Its text,
 * history and discussion stay; its own access does not: a folder document
 * has none, and leaving its invites behind inert would let them come back
 * to life if it ever left the folder again.
 *
 * Widening who can open a document is an admin's call on both sides, so
 * the header carries this document's admin link and `folder_admin_token`
 * the folder's. An admin link already reveals the password, so neither
 * side needs a password session on top.
 */
async function moveToFolder(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  const body = (await safeJson(c)) ?? {};
  const folderRef = typeof body.folder === 'string' ? body.folder : '';
  const folderToken = typeof body.folder_admin_token === 'string' ? body.folder_admin_token : '';

  // Admin first: the answer below says whether the document is in a folder.
  const ownGate = accessDocument(db, doc) ?? doc;
  if (!requireAdminInvite(c, db, ownGate.uid)) return c.json({ error: 'forbidden' }, 403);
  if (doc.folder_uid) {
    return c.json({ error: 'already-in-folder', folder_uid: doc.folder_uid }, 409);
  }

  const target = loadDoc(db, folderRef);
  const main = target ? accessDocument(db, target) : null;
  if (!main) return c.json({ error: 'folder-not-found' }, 404);
  if (main.uid === doc.uid) return c.json({ error: 'same-document' }, 400);
  if (!adminInvite(db, folderToken, main.uid)) return c.json({ error: 'forbidden' }, 403);

  const result = db.transaction(() => {
    // Everything checked above, again, where nothing can change it before
    // the writes: either document, and either admin link (rotated, say).
    const fresh = loadDoc(db, doc.uid);
    if (!fresh || fresh.folder_uid) return 'already-in-folder' as const;
    if (folderMembers(db, fresh).length > 0) return 'has-folder-documents' as const;
    const gate = loadDoc(db, main.uid);
    if (!gate || gate.folder_uid) return 'folder-not-found' as const;
    if (!requireAdminInvite(c, db, fresh.uid) || !adminInvite(db, folderToken, gate.uid)) {
      return 'forbidden' as const;
    }

    // Each ring that can open the folder keeps the document with the
    // strongest folder link it holds; a ring that only held this
    // document's links loses it, as those open nothing any more. A group
    // link is no credential (authorize ignores it), so it never counts.
    db.prepare(
      `UPDATE keyring_docs
          SET invite_token = (
            SELECT k2.invite_token FROM keyring_docs k2
              JOIN invites i ON i.token = k2.invite_token AND i.doc_uid = ?1 AND i.kind <> 'group'
             WHERE k2.keyring_token = keyring_docs.keyring_token
             ORDER BY CASE i.role WHEN 'admin' THEN 4 WHEN 'editor' THEN 3
                                  WHEN 'collaborator' THEN 2 ELSE 1 END DESC
             LIMIT 1)
        WHERE doc_uid = ?2
          AND EXISTS (
            SELECT 1 FROM keyring_docs k2
              JOIN invites i ON i.token = k2.invite_token AND i.doc_uid = ?1 AND i.kind <> 'group'
             WHERE k2.keyring_token = keyring_docs.keyring_token)`,
    ).run(main.uid, doc.uid);
    db.prepare(
      `DELETE FROM keyring_docs
        WHERE doc_uid = ?
          AND invite_token NOT IN (SELECT token FROM invites WHERE doc_uid = ?)`,
    ).run(doc.uid, main.uid);

    dropOwnAccess(db, doc.uid);
    db.prepare(
      `UPDATE documents
          SET folder_uid = ?, password_hash = NULL, password_recovery_ciphertext = NULL,
              password_recovery_iv = NULL, invite_only = 1, updated_at = ?
        WHERE uid = ?`,
    ).run(main.uid, Date.now(), doc.uid);
    // The folder's people, so @mentions resolve here before they visit.
    copyDocUsers(db, main.uid, doc.uid);
    return 'ok' as const;
  })();
  if (result !== 'ok') {
    const status = result === 'folder-not-found' ? 404 : result === 'forbidden' ? 403 : 409;
    return c.json({ error: result }, status);
  }

  return c.json({ uid: doc.uid, folder_uid: main.uid });
}

// --- POST /api/documents/:uid/copy -----------------------------------

interface CopiedInviteRow {
  display_name: string | null;
  role: InviteRole;
  kind: InviteKind;
  note: string | null;
  created_by_name: string;
  disabled_at: number | null;
}

interface CopiedDocUserRow {
  client_id: string;
  display_name: string;
  first_seen_at: number;
  last_seen_at: number;
}

interface CopiedAttachmentRow {
  ref_name: string;
  asset_id: string;
  kind: string;
  mime: string;
}

/**
 * Fork a document into a new one carrying nothing but its current state:
 * a fresh repo whose history starts at this copy, and no comments,
 * threads or edit proposals at all. The caller becomes its admin.
 *
 * Admin-only. Reading the source is enough to reproduce its text by
 * hand, but the roster below is not something a reader may hand out.
 */
async function copyDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
  const identity = decision.identity;
  if (!identity) return c.json({ error: 'identity-required' }, 400);
  // A folder document's access lives on its main document; the copy is
  // standalone and takes that access as its own.
  const gate = accessDocument(db, doc) ?? doc;

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);

  const includeAccess = body.include_access === true;
  // 'full' carries the discussion and the repository as they stand;
  // 'clean' takes only the current text. Anything unrecognised reads as
  // 'clean', which is the conservative one — it copies strictly less.
  const mode: CopyMode = body.mode === 'full' ? 'full' : 'clean';
  const docName =
    typeof body.name === 'string' && body.name.trim().length > 0
      ? body.name.trim().slice(0, 200)
      : null;

  const source = store.read(doc);
  const uid = newDocumentUid();
  const now = Date.now();

  // Read before the repository is forked: the fork has to rename each
  // proposal ref to the comment id the copy will give it, so the id map
  // has to exist first.
  const discussion = mode === 'full' ? readDiscussion(db, doc.uid) : null;

  // The password gate travels even when the roles don't — dropping it
  // would quietly turn a protected document into an unprotected one.
  // The password itself cannot travel (only its hash is stored), so the
  // copy gets a fresh one, returned once like a new upload's.
  let passwordHash: string | null = null;
  let plaintextPassword: string | null = null;
  if (gate.password_hash !== null) {
    plaintextPassword = generatePassword();
    passwordHash = await hashPassword(plaintextPassword);
  }

  // invite_only only relaxes when the roster comes along; a copy nobody
  // else has been let into starts closed however open the source was.
  const inviteOnly = includeAccess ? gate.invite_only === 1 : true;

  if (discussion) {
    // Whole-repository copy, so every commit oid the discussion refers
    // to — a proposal's `base_oid`, an accepted one's `accepted_oid` —
    // still resolves in the copy, and the text is identical so every
    // anchor still lands. Rebuilding from the source text instead (the
    // way bundle import has to) would invalidate both.
    await store.forkDocRepo(doc.uid, uid, discussion.proposalIds);
  } else {
    await store.write({ uid, format: doc.format }, source, identity, 'upload');
  }

  const adminInvite = db.transaction(() => {
    db.prepare(
      `INSERT INTO documents
         (uid, repo_dir, name, password_hash, editable_by_anyone, invite_only, default_theme,
          default_accent, format, mermaid_renderer, cover_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uid,
      uid,
      docName,
      passwordHash,
      inviteOnly ? 1 : 0,
      doc.default_theme,
      doc.default_accent,
      doc.format,
      doc.mermaid_renderer,
      doc.cover_ref,
      now,
      now,
    );
    upsertDocUser(db, uid, identity);

    // Attachments are junction rows onto content-addressed blobs, so the
    // copy points at the same bytes instead of duplicating them — and
    // `cover_ref` above resolves. `created_by` becomes the copier: the
    // source client ids belong to the roster a copy may be leaving behind.
    const attachments = db
      .prepare('SELECT ref_name, asset_id, kind, mime FROM document_assets WHERE doc_uid = ?')
      .all(doc.uid) as CopiedAttachmentRow[];
    const insertAttachment = db.prepare(
      `INSERT INTO document_assets
         (doc_uid, ref_name, asset_id, kind, mime, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of attachments) {
      insertAttachment.run(uid, a.ref_name, a.asset_id, a.kind, a.mime, now, identity.clientId);
    }

    if (discussion) {
      writeDiscussion(db, uid, discussion);
      // The registry rides with the discussion regardless of the access
      // toggle. It grants nothing — `authorize` never reads it — but the
      // comments that just came across name these people, so without it
      // a later rename would not reach their copied comments.
      copyDocUsers(db, doc.uid, uid);
    }

    if (includeAccess) {
      // Fresh tokens: an invite token is both the credential and the
      // primary key, so the source's links have to keep pointing at the
      // source. Roles, names and notes carry; the new links do not
      // reach anyone until the admin hands them out. Admin invites are
      // skipped so the copy has exactly one — the caller's, minted below.
      const invites = db
        .prepare(
          `SELECT display_name, role, kind, note, created_by_name, disabled_at
             FROM invites
            WHERE doc_uid = ? AND kind != 'admin' AND role != 'admin'
              AND source_token IS NULL
            ORDER BY created_at`,
        )
        .all(gate.uid) as CopiedInviteRow[];
      // Personal links are skipped: their copies would carry tokens nobody
      // holds. The group link that minted them is copied and mints anew.
      for (const inv of invites) {
        const copied = createInviteRow(db, {
          docUid: uid,
          displayName: inv.display_name,
          role: inv.role,
          kind: inv.kind,
          note: inv.note,
          createdByName: inv.created_by_name,
        });
        if (inv.disabled_at !== null) {
          db.prepare('UPDATE invites SET disabled_at = ? WHERE token = ?').run(
            inv.disabled_at,
            copied.token,
          );
        }
      }

      // The registry too, so author names and @mentions resolve in the
      // copy from the first visit rather than only once each person
      // returns. Idempotent, so a full copy having done it already is fine.
      copyDocUsers(db, doc.uid, uid);
    }

    return createInviteRow(db, {
      docUid: uid,
      displayName: identity.displayName,
      role: 'admin',
      kind: 'admin',
      note: 'Author',
      createdByName: identity.displayName,
    });
  })();

  if (plaintextPassword) {
    const recovery = encryptRecoverablePassword(plaintextPassword, uid, adminInvite.token);
    db.prepare(
      `UPDATE documents
          SET password_recovery_ciphertext = ?, password_recovery_iv = ?
        WHERE uid = ?`,
    ).run(recovery.ciphertext, recovery.iv, uid);
  }

  const response: Record<string, unknown> = {
    uid,
    name: docName,
    admin_invite: {
      token: adminInvite.token,
      url: `/d/${uid}/${adminInvite.token}`,
      display_name: adminInvite.display_name,
    },
    default_theme: doc.default_theme,
    default_accent: doc.default_accent,
    mermaid_renderer: doc.mermaid_renderer,
    format: doc.format,
    invite_only: inviteOnly,
    copied_from: doc.uid,
    mode,
  };
  if (plaintextPassword) {
    response.password = plaintextPassword;
    c.header('Cache-Control', 'no-store');
  }
  return c.json(response, 201);
}

type CopyMode = 'full' | 'clean';

/**
 * Everything a document's discussion consists of, plus the translation
 * table from its comment ids to the ones the copy will use.
 *
 * `comments.id` is a global primary key, so a copy cannot keep the
 * originals — and because a proposal's git ref is named after its
 * comment, the map has to be settled before the repository is forked.
 */
interface DiscussionCopy {
  ids: Map<string, string>;
  /** The subset that owns an edit proposal, so a ref may need renaming. */
  proposalIds: Map<string, string>;
  comments: Record<string, unknown>[];
  proposals: Record<string, unknown>[];
  answers: Record<string, unknown>[];
  mentions: Record<string, unknown>[];
  reactions: Record<string, unknown>[];
  bookmarks: Record<string, unknown>[];
}

function readDiscussion(db: Database, srcUid: string): DiscussionCopy {
  const comments = db
    .prepare('SELECT * FROM comments WHERE doc_uid = ? ORDER BY created_at')
    .all(srcUid) as Record<string, unknown>[];
  const ids = new Map<string, string>();
  for (const row of comments) {
    if (typeof row.id === 'string') ids.set(row.id, randomBytes(12).toString('base64url'));
  }

  const proposals = db
    .prepare(
      `SELECT p.* FROM comments_edit_proposals p
         JOIN comments c ON c.id = p.comment_id
        WHERE c.doc_uid = ?`,
    )
    .all(srcUid) as Record<string, unknown>[];
  const proposalIds = new Map<string, string>();
  for (const row of proposals) {
    const oldId = row.comment_id;
    const newId = typeof oldId === 'string' ? ids.get(oldId) : undefined;
    if (typeof oldId === 'string' && newId) proposalIds.set(oldId, newId);
  }

  const answers = db
    .prepare(
      `SELECT a.* FROM comments_edit_proposal_answers a
         JOIN comments c ON c.id = a.proposal_comment_id
        WHERE c.doc_uid = ?`,
    )
    .all(srcUid) as Record<string, unknown>[];

  const mentions = db
    .prepare('SELECT * FROM comment_mentions WHERE doc_uid = ?')
    .all(srcUid) as Record<string, unknown>[];
  const reactions = db
    .prepare('SELECT * FROM comment_reactions WHERE doc_uid = ?')
    .all(srcUid) as Record<string, unknown>[];
  const bookmarks = db
    .prepare('SELECT * FROM thread_bookmarks WHERE doc_uid = ?')
    .all(srcUid) as Record<string, unknown>[];

  return { ids, proposalIds, comments, proposals, answers, mentions, reactions, bookmarks };
}

/**
 * Re-insert a discussion against a new document, rewriting every column
 * that names a comment.
 *
 * Rows are re-inserted column-for-column off `SELECT *` rather than
 * through a hand-written column list: a copy that silently dropped a
 * column added later would be a quiet data-loss bug, and the shape here
 * then follows the schema on its own. `copies every column` in
 * server.test.ts holds this to it.
 */
function writeDiscussion(db: Database, uid: string, discussion: DiscussionCopy): void {
  const { ids } = discussion;
  const mapId = (v: unknown): unknown => (typeof v === 'string' ? (ids.get(v) ?? v) : v);

  insertRows(db, 'comments', discussion.comments, (row) => {
    // A row whose parent did not come across would dangle; there is no
    // such row today (parents are always in the same document) but the
    // copy should not be the thing that discovers otherwise.
    if (typeof row.parent_id === 'string' && !ids.has(row.parent_id)) return null;
    if (typeof row.parent_proposal_id === 'string' && !ids.has(row.parent_proposal_id)) return null;
    return {
      ...row,
      id: mapId(row.id),
      doc_uid: uid,
      parent_id: mapId(row.parent_id),
      parent_proposal_id: mapId(row.parent_proposal_id),
    };
  });

  insertRows(db, 'comments_edit_proposals', discussion.proposals, (row) => {
    const newId = typeof row.comment_id === 'string' ? ids.get(row.comment_id) : undefined;
    if (!newId) return null;
    return {
      ...row,
      comment_id: newId,
      // The ref was renamed to match when the repository was forked.
      branch_ref: typeof row.branch_ref === 'string' ? `refs/proposals/${newId}` : row.branch_ref,
    };
  });

  insertRows(db, 'comments_edit_proposal_answers', discussion.answers, (row) => ({
    ...row,
    proposal_comment_id: mapId(row.proposal_comment_id),
    answered_comment_id: mapId(row.answered_comment_id),
  }));

  insertRows(db, 'comment_mentions', discussion.mentions, (row) => ({
    ...row,
    doc_uid: uid,
    comment_id: mapId(row.comment_id),
  }));

  insertRows(db, 'comment_reactions', discussion.reactions, (row) => ({
    ...row,
    doc_uid: uid,
    comment_id: mapId(row.comment_id),
  }));

  insertRows(db, 'thread_bookmarks', discussion.bookmarks, (row) => ({
    ...row,
    doc_uid: uid,
    thread_id: mapId(row.thread_id),
  }));
}

/**
 * Insert rows read with `SELECT *`, one prepared statement per table.
 * `patch` returns the row to write, or null to drop it. Column names
 * come from the table's own rows, never from a request.
 */
function insertRows(
  db: Database,
  table: string,
  rows: Record<string, unknown>[],
  patch: (row: Record<string, unknown>) => Record<string, unknown> | null,
): void {
  let stmt: ReturnType<Database['prepare']> | null = null;
  let columns: string[] = [];
  for (const row of rows) {
    const next = patch(row);
    if (!next) continue;
    const cols = Object.keys(next);
    if (!stmt || cols.length !== columns.length || cols.some((c, i) => c !== columns[i])) {
      columns = cols;
      stmt = db.prepare(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      );
    }
    stmt.run(...columns.map((c) => next[c] as never));
  }
}

/** Registry rows only; grants nothing on its own. Safe to run twice. */
function copyDocUsers(db: Database, srcUid: string, uid: string): void {
  const users = db
    .prepare(
      'SELECT client_id, display_name, first_seen_at, last_seen_at FROM doc_users WHERE doc_uid = ?',
    )
    .all(srcUid) as CopiedDocUserRow[];
  const insertUser = db.prepare(
    `INSERT OR IGNORE INTO doc_users
       (doc_uid, client_id, display_name, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const u of users) {
    insertUser.run(uid, u.client_id, u.display_name, u.first_seen_at, u.last_seen_at);
  }
}

// --- GET /api/documents/:uid -----------------------------------------

async function getDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  // The rendered HTML below points every image at the asset proxy, and the
  // browser fetches those with no header of its own. Hand the token back as
  // a document-scoped cookie so those requests carry the same credential
  // this one did. See INVITE_TOKEN_COOKIE.
  const presented = c.req.raw.headers.get(INVITE_HEADER);
  if (presented && decision.invite) {
    c.header(
      'Set-Cookie',
      inviteTokenCookie(doc.uid, presented, deps.config.namedInviteSessionTtlMs),
    );
  }

  const source = store.read(doc);
  const rendered = await renderDocumentCopy(source, doc.format);
  const attached = listAttached(db, doc.uid);
  rendered.html = await rewriteAssetReferences(rendered.html, {
    docUid: doc.uid,
    attached: new Set(attached.map((a) => a.ref_name)),
    assetVersions: new Map(attached.map((a) => [a.ref_name, a.asset_id])),
  });

  // For admin/named invites or invite sessions: the server-resolved current
  // name (invite seed on first visit, doc_users row after). For generic/no-invite:
  // null. Client uses this to keep localStorage in sync with the server.
  // `isInviteSession` covers the claim-session path (named invite was claimed
  // as a session cookie); the invite-row check covers the header token path.
  const forcedDisplayName =
    (decision.invite && decision.invite.kind !== 'generic') || decision.isInviteSession
      ? (decision.identity?.displayName ?? null)
      : null;
  const gate = accessDocument(db, doc) ?? doc;
  return c.json({
    uid: doc.uid,
    name: doc.name,
    source,
    rendered,
    attached_assets: attached,
    cover: loadCoverDescriptor(db, doc),
    format: doc.format,
    default_theme: doc.default_theme,
    default_accent: doc.default_accent,
    mermaid_renderer: doc.mermaid_renderer,
    password_protected: gate.password_hash !== null,
    invite_only: gate.invite_only === 1,
    folder: folderListing(db, store, doc),
    role: decision.role,
    display_name: forcedDisplayName,
    // Personal link (group links): whether the name is still the generated
    // placeholder, and when the current one was chosen, so a device can
    // adopt it without later out-dating a newer name of its own.
    name_provisional: decision.nameProvisional === true,
    name_set_at: decision.nameSetAt ?? null,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  });
}

interface FolderEntryWire {
  uid: string;
  name: string | null;
  /** `name`, else the title the content gives itself, else null. */
  title: string | null;
  format: DocumentFormat;
  main: boolean;
  created_at: number;
  updated_at: number;
}

/**
 * The folder `doc` is in, main document first, or null for a document
 * that is not in one. Everyone who can open `doc` can open all of these,
 * so listing them reveals nothing the caller could not reach anyway.
 */
function folderListing(
  db: Database,
  store: GitStore,
  doc: DocumentRow,
): { main_uid: string; documents: FolderEntryWire[] } | null {
  const mainUid = doc.folder_uid ?? doc.uid;
  const rows = db
    .prepare(
      `SELECT * FROM documents
        WHERE uid = ? OR folder_uid = ?
        ORDER BY uid != ?, created_at, uid`,
    )
    .all(mainUid, mainUid, mainUid) as DocumentRow[];
  if (rows.length < 2) return null;
  return {
    main_uid: mainUid,
    documents: rows.map((row) => ({
      uid: row.uid,
      name: row.name,
      // Folder documents are created with a name, so this usually reads
      // only the main document's file.
      title: row.name ?? extractDocumentTitle(store.read(row), row.format),
      format: row.format,
      main: row.uid === mainUid,
      created_at: row.created_at,
      updated_at: row.updated_at,
    })),
  };
}

// --- PUT /api/documents/:uid -----------------------------------------

async function updateDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);
  if (needsName(decision)) return c.json({ error: 'display-name-required' }, 409);
  if (!canEdit(decision.role)) return c.json({ error: 'forbidden' }, 403);

  const body = await safeJson(c);
  // Accept `source` going forward but keep `markdown` for legacy callers.
  const nextSource = typeof body?.source === 'string' ? body.source : body?.markdown;
  if (typeof nextSource !== 'string') {
    return c.json({ error: 'source-required' }, 400);
  }
  const rawCommitMessage = typeof body?.commit_message === 'string' ? body.commit_message : '';
  const expectedSource = typeof body?.expected_source === 'string' ? body.expected_source : null;
  const commitMessage = cleanCommitMessage(rawCommitMessage);

  let previousSource = '';
  try {
    previousSource = expectedSource ?? store.read(doc);
  } catch {
    /* new doc */
  }

  const writeOptions = commitMessage ? { commitMessage } : undefined;
  const written =
    expectedSource !== null
      ? await store.writeIfCurrent(
          doc,
          expectedSource,
          nextSource,
          decision.identity,
          'update',
          writeOptions,
        )
      : await store.write(doc, nextSource, decision.identity, 'update', writeOptions);
  if (!written) return c.json({ error: 'document-changed' }, 409);
  const { oid } = written;
  await afterSourceSaved(deps, doc, previousSource, nextSource, oid, decision.identity);
  return c.json({ oid });
}

/**
 * What every direct save of a document's source owes the readers after
 * the commit: re-anchored comments and proposals, and the live update.
 */
export async function afterSourceSaved(
  deps: Pick<AppDeps, 'db' | 'realtime'>,
  doc: DocumentRow,
  previousSource: string,
  nextSource: string,
  oid: string,
  identity: Identity,
): Promise<void> {
  const { db, realtime } = deps;
  db.prepare('UPDATE documents SET updated_at = ? WHERE uid = ?').run(Date.now(), doc.uid);

  const rendered = await renderDocumentCached(nextSource, doc.format);
  const previousBlocks = await locateAllBlocksFor(previousSource, doc.format);
  // Include sub-block ids so comments and proposals on list items / table
  // cells see the same before/after transition as top-level blocks.
  const knownBlocks = await locateAllBlocksFor(nextSource, doc.format);
  const blockReplacements = prepareBlockReplacements({
    before: previousBlocks,
    after: knownBlocks,
  });
  const topLevel = db.prepare(TOP_LEVEL_COMMENTS_SQL).all(doc.uid) as TopLevelCommentRow[];
  const updateStmt = db.prepare(REANCHOR_COMMENT_SQL);
  const now = Date.now();
  for (const comment of topLevel) {
    const upd = reanchor(comment, rendered.blocks, {
      isEditProposal: comment.is_edit_proposal === 1,
      blockReplacements,
    });
    // Skip the rows that did not move — see `anchorUnchanged`.
    if (anchorUnchanged(comment, upd)) continue;
    updateStmt.run(...reanchorParams(upd, now, comment.id));
  }

  reanchorAndBroadcast(deps, doc, knownBlocks, now, identity.clientId);

  if (isContentChange(previousSource, nextSource)) {
    realtime.broadcast(
      doc.uid,
      { type: 'document.updated', oid, author: identity.displayName },
      identity.clientId,
    );
  }
}

/** A caller's commit message as stored: printable, trimmed, bounded; undefined when empty. */
export function cleanCommitMessage(raw: string): string | undefined {
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters from user input is the intent
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 1000) || undefined
  );
}

function isContentChange(before: string, after: string): boolean {
  return normalizeWhitespace(before) !== normalizeWhitespace(after);
}
function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

// --- PATCH /api/documents/:uid/settings (admin only) ----------------

async function updateSettings(c: Context, deps: AppDeps) {
  const { db, config } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);

  // Nothing reads a folder document's own gates, so accepting a change here
  // would report a setting that has no effect.
  if (doc.folder_uid && ('invite_only' in body || 'password' in body)) {
    return c.json({ error: 'access-managed-by-folder', folder_uid: doc.folder_uid }, 409);
  }

  type Bind = string | number | null;
  const updates: Array<[string, Bind]> = [];
  let plaintextPassword: string | null = null;
  let shouldRefreshSession = false;
  let refreshedSessionPersistent = true;

  // editable_by_anyone is unsettable; tolerated on incoming payloads for
  // back-compat with old clients.
  if (typeof body.default_theme === 'string') {
    updates.push(['default_theme', body.default_theme]);
  }
  // null clears it back to the theme's own accent.
  if ('default_accent' in body) {
    const accent = normalizeAccent(body.default_accent);
    if (body.default_accent !== null && accent === null) {
      return c.json({ error: 'invalid-accent' }, 400);
    }
    updates.push(['default_accent', accent]);
  }
  // Mermaid renderer override: 'mmdr' | 'chromium' | null (null clears
  // the override, so the document falls back to the server default).
  // Anything else → 400; we don't silently coerce so an old client
  // can't unset the value by sending the wrong type.
  if ('mermaid_renderer' in body) {
    const raw = body.mermaid_renderer;
    if (raw === null) {
      updates.push(['mermaid_renderer', null]);
    } else if (isMermaidRenderer(raw)) {
      updates.push(['mermaid_renderer', raw]);
    } else {
      return c.json({ error: 'invalid-mermaid-renderer' }, 400);
    }
  }
  if (typeof body.invite_only === 'boolean') {
    updates.push(['invite_only', body.invite_only ? 1 : 0]);
  }
  if (body.name === null) {
    updates.push(['name', null]);
  } else if (typeof body.name === 'string') {
    updates.push(['name', body.name.trim().slice(0, 200) || null]);
  }
  if (body.password === null) {
    updates.push(['password_hash', null]);
    updates.push(['password_recovery_ciphertext', null]);
    updates.push(['password_recovery_iv', null]);
  } else if (body.password === 'rotate') {
    if (!decision.invite || decision.invite.kind !== 'admin') {
      return c.json({ error: 'admin-token-required' }, 400);
    }
    plaintextPassword = generatePassword();
    const recovery = encryptRecoverablePassword(plaintextPassword, doc.uid, decision.invite.token);
    updates.push(['password_hash', await hashPassword(plaintextPassword)]);
    updates.push(['password_recovery_ciphertext', recovery.ciphertext]);
    updates.push(['password_recovery_iv', recovery.iv]);
    const priorToken = parseCookie(c.req.raw.headers.get('cookie'), SESSION_COOKIE);
    const priorSession = priorToken ? readSession(db, priorToken) : null;
    refreshedSessionPersistent = priorSession?.persistent !== 0;
    db.prepare('DELETE FROM sessions WHERE doc_uid = ?').run(doc.uid);
    shouldRefreshSession = true;
  }

  if (updates.length === 0) return c.json({ error: 'no-updates' }, 400);

  const set = updates.map(([k]) => `${k} = ?`).join(', ');
  const vals: Bind[] = updates.map(([, v]) => v);
  db.prepare(`UPDATE documents SET ${set}, updated_at = ? WHERE uid = ?`).run(
    ...vals,
    Date.now(),
    doc.uid,
  );

  const fresh = loadDoc(db, doc.uid);
  if (!fresh) return c.json({ error: 'not-found' }, 404);
  const gate = accessDocument(db, fresh) ?? fresh;
  const response: Record<string, unknown> = {
    name: fresh.name,
    default_theme: fresh.default_theme,
    default_accent: fresh.default_accent,
    mermaid_renderer: fresh.mermaid_renderer,
    password_protected: gate.password_hash !== null,
    invite_only: gate.invite_only === 1,
  };
  if (plaintextPassword) {
    response.password = plaintextPassword;
    c.header('Cache-Control', 'no-store');
  }
  if (shouldRefreshSession) {
    // Keep the initiating admin authenticated under the newly-rotated
    // password while invalidating every previously-issued session.
    setSessionCookie(c, db, doc.uid, config.sessionTtlMs, refreshedSessionPersistent);
  }
  return c.json(response);
}

// --- DELETE /api/documents/:uid (admin only) -------------------------

async function deleteDocument(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);

  // A main document takes the folder's access with it, which would leave
  // the rest of the folder with no way in, so it only goes together with
  // them — and only when asked, so a client that means "this document"
  // cannot empty a folder by accident.
  let members = folderMembers(db, doc);
  const withMembers = c.req.query('with_members');
  if (members.length > 0 && withMembers !== '1' && withMembers !== 'true') {
    return c.json({ error: 'folder-not-empty', documents: members.map((m) => m.uid) }, 409);
  }

  // Members first: stopping partway must not strand one without its gate.
  // Re-read after each round so a document added meanwhile goes too; the
  // last read and the main document's rows go without an await between.
  while (members.length > 0) {
    for (const member of members) await purgeDocument(deps, member);
    members = folderMembers(db, doc);
  }
  await purgeDocument(deps, doc);
  return c.body(null, 204);
}

/** The other documents in `doc`'s folder when `doc` is its main document. */
function folderMembers(db: Database, doc: DocumentRow): DocumentRow[] {
  if (doc.folder_uid) return [];
  return db.prepare('SELECT * FROM documents WHERE folder_uid = ?').all(doc.uid) as DocumentRow[];
}

/** Drop every row, blob reference and repository a document owns. */
async function purgeDocument(deps: AppDeps, doc: DocumentRow): Promise<void> {
  const { db, store, blobs } = deps;
  // Capture the asset ids about to be detached so we can GC the blobs
  // afterwards if no other doc still references them.
  const attachedAssetIds = (
    db
      .prepare('SELECT DISTINCT asset_id FROM document_assets WHERE doc_uid = ?')
      .all(doc.uid) as Array<{ asset_id: string }>
  ).map((r) => r.asset_id);

  // Drop everything the server stores about the doc. Order doesn't matter
  // (no FKs declared). Must list every per-doc table; orphans here would
  // leak author history + in-flight proposals after the doc is gone.
  db.prepare(
    `DELETE FROM comments_edit_proposals
      WHERE comment_id IN (SELECT id FROM comments WHERE doc_uid = ?)`,
  ).run(doc.uid);
  db.prepare(
    `DELETE FROM comments_edit_proposal_answers
      WHERE proposal_comment_id IN (SELECT id FROM comments WHERE doc_uid = ?)`,
  ).run(doc.uid);
  db.prepare('DELETE FROM comments WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM comment_mentions WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM comment_reactions WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM thread_bookmarks WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM doc_users WHERE doc_uid = ?').run(doc.uid);
  dropOwnAccess(db, doc.uid);
  db.prepare('DELETE FROM document_assets WHERE doc_uid = ?').run(doc.uid);
  // Every ring's copy of an invite token for this doc, across all the
  // owner's devices and anyone else they shared a token with. Reads
  // already drop rows whose document is gone, so this is about not
  // leaving dead credentials in the store, not about correctness.
  db.prepare('DELETE FROM keyring_docs WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM doc_meta_text WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM asset_upload_tickets WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM source_upload_tickets WHERE doc_uid = ?').run(doc.uid);
  db.prepare('DELETE FROM documents WHERE uid = ?').run(doc.uid);

  for (const id of attachedAssetIds) {
    await gcAssetIfOrphan(db, blobs, id);
  }

  try {
    await store.destroyDocRepo(doc.uid);
  } catch {
    /* repo already gone — fine */
  }
}

// --- GET /api/documents/:uid/export (portable bundle) ----------------

async function exportDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const source = store.read(doc);
  const rendered = await renderDocumentCached(source, doc.format);
  // Deleted threads are omitted — deletion is meant to be complete —
  // with one deliberate exception: a deleted *accepted* proposal still
  // ships as a tombstone, because the packed history below contains its
  // accept commit and `loadAcceptedProposalHistory` needs the row to
  // attribute that entry. That's a real (if narrow) re-exposure, not a
  // no-op: an accept that needed no merge carries the rationale in the
  // commit message itself (`GitStore.createProposalBranch`), but a
  // 3-way-merged one (`GitStore.mergeProposalBranch`) does not — for
  // those, this tombstone is the only place the rationale still lives
  // once the thread is deleted. Intentional, since attributing history
  // is the point of carrying it, but worth knowing before exporting.
  const comments = db
    .prepare(
      `SELECT
         c.*,
         cep.status AS proposal_status,
         cep.accepted_oid,
         cep.branch_ref,
         cep.base_oid,
         cep.base_block_start,
         cep.base_block_end,
         ${PROPOSAL_ANSWERS_JSON_SQL}
         FROM comments c
         LEFT JOIN comments_edit_proposals cep ON cep.comment_id = c.id
        WHERE c.doc_uid = ?
          AND (c.deleted_at IS NULL OR cep.status = 'accepted')
          AND (
            ((c.parent_id IS NULL AND c.parent_proposal_id IS NULL)
              AND (c.is_hidden = 0 OR c.author_client_id = ?))
            OR
            ((c.parent_id IS NOT NULL OR c.parent_proposal_id IS NOT NULL)
              AND (c.is_hidden = 0 OR c.author_client_id = ?)
              AND EXISTS (
                SELECT 1 FROM comments root
                 WHERE root.id = COALESCE(c.parent_id, c.parent_proposal_id)
                   AND root.doc_uid = c.doc_uid
                   AND (root.is_hidden = 0 OR root.author_client_id = ?)
              ))
          )
         ORDER BY created_at ASC`,
    )
    .all(
      doc.uid,
      decision.identity?.clientId ?? '',
      decision.identity?.clientId ?? '',
      decision.identity?.clientId ?? '',
    ) as BundleCommentRow[];

  // A bundle without history is still importable (older bundles have
  // none); it just lands as a single-commit document.
  //
  // Streamed in preference to buffered: the pack is by far the largest
  // thing in a bundle, and holding it — plus its base64, plus the JSON
  // around it — is what used to OOM-kill the server on book-length
  // documents. The buffered path stays as the fallback for a runtime
  // without native git.
  const historyStream = await store.openHistoryPackStream(doc).catch(() => null);
  const historyBuffer = historyStream ? null : await store.exportHistoryPack(doc).catch(() => null);

  // Commits record only client ids, so display names in a restored
  // history resolve through `doc_users`. Without the roster every actor
  // but the importer would render as "Unknown user".
  const participants = db
    .prepare('SELECT client_id, display_name FROM doc_users WHERE doc_uid = ?')
    .all(doc.uid) as Array<{ client_id: string; display_name: string }>;

  // Everything above this line is small enough to hold; `comments` and
  // `history` are written incrementally. Field order matches the object
  // literal this replaced, so two exports of the same document stay
  // diffable across the change.
  const head = {
    version: 5 as const,
    kind: 'marginalia.document-bundle',
    exported_at: Date.now(),
    document: {
      name: doc.name,
      source,
      format: doc.format,
      // editable_by_anyone is preserved in exports for one release so old
      // tooling can still read bundles. The field is meaningless on import.
      editable_by_anyone: doc.editable_by_anyone === 1,
      default_theme: doc.default_theme,
      default_accent: doc.default_accent,
      mermaid_renderer: doc.mermaid_renderer,
    },
    representation: {
      frontmatter: rendered.frontmatter,
      anchors: rendered.anchors,
      toc: rendered.toc,
      assets: rendered.assets,
      mermaid: rendered.mermaid,
      blocks: rendered.blocks,
      warnings: rendered.warnings,
    },
  };

  const filename = (doc.name ?? doc.uid).replace(/[^\w.-]+/g, '_').slice(0, 80);
  return new Response(
    jsonTextStream(
      bundleJson(
        head,
        bundleCommentsJson(comments, store, doc),
        historyStream,
        historyBuffer,
        participants,
      ),
    ),
    {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}.marginalia.json"`,
      },
    },
  );
}

/**
 * The bundle as a sequence of JSON fragments.
 *
 * Git objects for main are embedded so the import can restore the real
 * timeline (authors, timestamps, diffs) instead of a synthetic first
 * commit. Object ids are preserved, which is what keeps `accepted_oid`
 * and the restored-from trailers meaningful on the other side.
 *
 * The pack and the comments are the two fields never assembled. The
 * pack's bytes are base64'd and handed onward a chunk at a time; each
 * comment is stringified on its own, since a proposal's payload costs
 * two reads of the whole document. Everything else is stringified
 * whole — bounded by the document's text, not by its history.
 */
async function* bundleJson(
  head: object,
  comments: AsyncIterable<string>,
  streamed: HistoryPackStream | null,
  buffered: { pack: Uint8Array; headOid: string; commits: number } | null,
  participants: unknown,
): AsyncGenerator<string> {
  const headJson = JSON.stringify(head);
  // Splice into the head's own object rather than nesting, so the
  // fragments concatenate into exactly the shape the importer expects.
  yield `${headJson.slice(0, -1)},"comments":[`;
  let first = true;
  for await (const comment of comments) {
    yield first ? comment : `,${comment}`;
    first = false;
  }
  yield '],"history":';

  if (streamed) {
    yield `{"pack_base64":"`;
    const encoder = new Base64StreamEncoder();
    for await (const chunk of streamed.chunks) yield encoder.push(chunk);
    yield encoder.flush();
    yield `","head_oid":${JSON.stringify(streamed.headOid)},"commits":${streamed.commits}}`;
  } else if (buffered) {
    yield JSON.stringify({
      pack_base64: Buffer.from(buffered.pack).toString('base64'),
      head_oid: buffered.headOid,
      commits: buffered.commits,
    });
  } else {
    yield 'null';
  }

  yield `,"participants":${JSON.stringify(participants)}}`;
}

// --- Review-mode export payload --------------------------------------

/**
 * Load every OPEN thread for a document and shape it for the
 * renderer's `review` option. Includes both pure comment threads
 * and edit proposals. Replies are folded into each thread's
 * `comments` array oldest-first so the renderer's flat-replies
 * fallback stays in author order.
 *
 * Closed threads (resolved comments + accepted/rejected
 * proposals) are filtered out in-memory after the SQL load — see
 * `visibleRoots` below. There's no opt-in to include them: a
 * review-mode export is always a snapshot of what's still open
 * for the next reviewer to act on.
 *
 * Proposal payloads (`source_snapshot` / `proposed_text`) come from
 * the same `readProposalContent` helper the threads route uses, so
 * a proposal whose branch tip is unreachable (rare; orphaned ref)
 * silently degrades: we keep the thread but drop its `proposal`
 * field, demoting it to a comment-only export entry.
 */
async function loadReviewThreadsForExport(
  deps: AppDeps,
  doc: DocumentRow,
  viewerId: string | null,
): Promise<ReviewThread[]> {
  const { db, store } = deps;

  // Root threads: top-level comment rows joined with their proposal
  // metadata when present. Same shape as the listThreads endpoint.
  interface Row extends CommentRow {
    proposal_status: EditProposalStatus | null;
    accepted_oid: string | null;
    branch_ref: string | null;
    base_oid: string | null;
    base_block_start: number | null;
    base_block_end: number | null;
    is_whole_document: number | null;
  }
  const roots = db
    .prepare(
      `SELECT c.*,
              cep.status AS proposal_status,
              cep.accepted_oid,
              cep.branch_ref,
              cep.base_oid,
              cep.base_block_start,
              cep.base_block_end,
              cep.is_whole_document
         FROM comments c
         LEFT JOIN comments_edit_proposals cep ON cep.comment_id = c.id
        WHERE c.doc_uid = ?
          AND c.parent_id IS NULL
          AND c.parent_proposal_id IS NULL
          AND c.deleted_at IS NULL
          AND c.is_bookmark = 0
          AND (c.is_hidden = 0 OR c.author_client_id = ?)
        ORDER BY c.created_at ASC`,
    )
    .all(doc.uid, viewerId ?? '') as Row[];

  // Replies (one DB hit, group in memory). Drop deleted rows so they
  // don't appear as ghost replies in the exported comment thread.
  const replies = db
    .prepare(
      `SELECT *
         FROM comments
        WHERE doc_uid = ?
          AND deleted_at IS NULL
          AND (parent_id IS NOT NULL OR parent_proposal_id IS NOT NULL)
        ORDER BY created_at ASC`,
    )
    .all(doc.uid) as CommentRow[];
  const repliesByThread = new Map<string, CommentRow[]>();
  for (const r of replies) {
    const tid = r.parent_id ?? r.parent_proposal_id;
    if (!tid) continue;
    const list = repliesByThread.get(tid);
    if (list) list.push(r);
    else repliesByThread.set(tid, [r]);
  }

  // Drop closed threads up-front so we don't pay `readProposalContent`
  // (a per-row git read) for rows the export will discard. There's
  // no escape hatch — the export is always a snapshot of what's
  // still open.
  const visibleRoots = roots.filter((row) => !isThreadClosed(row));
  // Resolve proposal content in parallel — each `readProposalContent`
  // call can hit git, so a doc with N proposals would otherwise pay
  // N sequential round-trips. Bound the concurrency so we don't fan
  // out unbounded fs/git work for very large threads tables.
  const results = await mapWithConcurrency(visibleRoots, 4, async (row) => {
    const isProposal = row.proposal_status !== null;
    let proposal: ReviewThread['proposal'] = null;
    if (isProposal) {
      // `readProposalContent` returns null when the branch ref is
      // unreachable (e.g. legacy rows missing branch metadata).
      // Demote to a comment-only entry rather than dropping the
      // thread — the discussion may still be useful context.
      const content = await readProposalContent(store, doc, row);
      if (content) {
        proposal = {
          source_snapshot: content.source_snapshot,
          proposed_text: content.proposed_text,
          whole_document: row.is_whole_document === 1,
        };
      }
    }
    const opener = {
      body: row.body,
      author: row.author_display_name,
      date: row.created_at,
    };
    const threadReplies = (repliesByThread.get(row.id) ?? [])
      .filter((r) => r.is_hidden === 0 || r.author_client_id === viewerId)
      .map((r) => ({
        body: r.body,
        author: r.author_display_name,
        date: r.created_at,
      }));
    const thread: ReviewThread = {
      id: row.id,
      block_id: row.anchor_block_id,
      end_block_id: row.anchor_end_block_id,
      // The exporter uses `anchor_quote` to wrap just the
      // highlighted substring (instead of the whole paragraph).
      // Stale quotes that no longer match the live block degrade
      // to whole-paragraph wrap inside the renderer. A span quote
      // is per-block, so hand over only the part that belongs to
      // `block_id` — the joined form matches no single block.
      anchor_quote: row.anchor_quote === null ? null : spanHead(row.anchor_quote),
      comments: [opener, ...threadReplies],
      proposal,
    };
    return thread;
  });
  return results;
}

interface AcceptedProposalsSourceResult {
  source: string;
  appliedCount: number;
  skipped: Array<{
    id: string;
    reason: 'proposal-conflict' | 'proposal-orphaned' | 'proposal-merge-unavailable';
  }>;
}

async function sourceWithAcceptedProposals(
  deps: AppDeps,
  doc: DocumentRow,
  initialSource: string,
): Promise<AcceptedProposalsSourceResult> {
  const rows = deps.db
    .prepare(
      `SELECT c.id
         FROM comments c
         JOIN comments_edit_proposals cep ON cep.comment_id = c.id
        WHERE c.doc_uid = ?
          AND c.parent_id IS NULL
          AND c.parent_proposal_id IS NULL
          AND c.deleted_at IS NULL
          AND cep.status = 'open'
        ORDER BY c.created_at ASC`,
    )
    .all(doc.uid) as Array<{ id: string }>;

  let source = initialSource;
  let appliedCount = 0;
  const skipped: AcceptedProposalsSourceResult['skipped'] = [];
  for (const row of rows) {
    const merge = await deps.store.previewProposalMergeIntoSource(doc, row.id, source);
    if (!merge.ok) {
      skipped.push({
        id: row.id,
        reason:
          merge.reason === 'conflict'
            ? 'proposal-conflict'
            : merge.reason === 'unavailable'
              ? 'proposal-merge-unavailable'
              : 'proposal-orphaned',
      });
      continue;
    }
    source = merge.after;
    appliedCount++;
  }
  return { source, appliedCount, skipped };
}

function setAcceptedProposalsExportHeaders(c: Context, applied: AcceptedProposalsSourceResult) {
  c.header('X-Marginalia-Proposals-Applied', String(applied.appliedCount));
  c.header('X-Marginalia-Proposals-Skipped', String(applied.skipped.length));
}

function acceptedProposalsFilenameSuffix(applied: AcceptedProposalsSourceResult): string {
  return applied.skipped.length > 0 ? '-proposals-partial' : '-proposals-accepted';
}

/**
 * A thread is "closed" — and therefore excluded from the review
 * export — when:
 *
 *   - it's an edit proposal whose status moved off `open` (i.e.
 *     `accepted` or `rejected`), or
 *   - it's a plain comment thread whose `resolved_at` is set.
 *
 * Both states represent a finished discussion the export's reader
 * shouldn't have to wade through. There's no opt-in to bring them
 * back: a review-mode export is always a snapshot of what's still
 * open for the next reviewer to act on.
 */
function isThreadClosed(row: {
  proposal_status: EditProposalStatus | null;
  resolved_at: number | null;
}): boolean {
  if (row.proposal_status !== null) return row.proposal_status !== 'open';
  return row.resolved_at !== null;
}

/**
 * Returns true iff the caller asked for the review-mode export
 * via `?review=both|1|true`. Anything else (including unset)
 * returns false → vanilla export with no review chrome.
 *
 * Only one mode is supported by the route: BOTH open comments
 * and open proposals. There is no comments-only or proposals-only
 * mode (and no `?include_resolved` flag) — keeping the surface
 * narrow makes the UI semantics unambiguous and avoids closed
 * threads ever reaching the wire.
 */
function wantsReviewExport(c: Context): boolean {
  const raw = (c.req.query('review') ?? '').toLowerCase();
  return raw === 'both' || raw === '1' || raw === 'true';
}

// --- GET /api/documents/:uid/export.accepted-source ------------------

const SOURCE_FILE: Record<DocumentFormat, { ext: string; type: string }> = {
  markdown: { ext: 'md', type: 'text/markdown' },
  asciidoc: { ext: 'adoc', type: 'text/asciidoc' },
  // An attachment with nosniff: never rendered as a page on our origin.
  html: { ext: 'html', type: 'text/html' },
};

/**
 * Source export that folds open edit proposals into a temporary
 * snapshot without mutating the stored document. Conflicting or missing
 * proposal branches are skipped so the caller still gets a best-effort
 * partial file.
 */
async function exportDocumentSourceWithAcceptedProposals(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const applied = await sourceWithAcceptedProposals(deps, doc, store.read(doc));
  const derivedTitle = doc.name ?? extractDocumentTitle(applied.source, doc.format);
  const filename = `${sanitizeDocumentFilename(derivedTitle, doc.uid)}${acceptedProposalsFilenameSuffix(applied)}`;
  const { ext, type } = SOURCE_FILE[doc.format];
  c.header('Content-Type', `${type}; charset=utf-8`);
  c.header('Content-Disposition', `attachment; filename="${filename}.${ext}"`);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  setAcceptedProposalsExportHeaders(c, applied);
  return c.body(applied.source);
}

// --- GET /api/documents/:uid/export.docx -----------------------------

// --- GET /api/documents/:uid/export.chapters.zip ---------------------

/** Download a lossless Markdown source snapshot split into numbered chapter files. */
async function exportDocumentChapters(
  c: Context,
  deps: AppDeps,
  options: { acceptedProposals?: boolean } = {},
) {
  const doc = loadDoc(deps.db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (doc.format !== 'markdown') return c.json({ error: 'markdown-required' }, 400);

  let source = deps.store.read(doc);
  let accepted: AcceptedProposalsSourceResult | null = null;
  if (options.acceptedProposals) {
    accepted = await sourceWithAcceptedProposals(deps, doc, source);
    source = accepted.source;
  }

  const derivedTitle = doc.name ?? extractDocumentTitle(source, doc.format);
  const base = sanitizeDocumentFilename(derivedTitle, doc.uid);
  const suffix = accepted ? acceptedProposalsFilenameSuffix(accepted) : '';
  const zip = new JSZip();
  for (const chapter of splitMarkdownChapters(source)) {
    zip.file(`${base}-chapter-${String(chapter.index).padStart(3, '0')}.md`, chapter.source);
  }
  const bytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  c.header('Content-Type', 'application/zip');
  c.header('Content-Disposition', `attachment; filename="${base}${suffix}-chapters.zip"`);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  if (accepted) setAcceptedProposalsExportHeaders(c, accepted);
  return c.body(bytes as unknown as Uint8Array<ArrayBuffer>);
}

// --- POST /api/documents/:uid/export.epub ----------------------------

/**
 * Build an EPUB from the stored source or a temporary proposal-merged
 * snapshot.
 *
 * Cover precedence: a multipart `cover` in this request (a one-off for
 * callers who can't write to the document), then the document's stored
 * cover asset, then a deterministic typographic SVG generated from the
 * book title.
 */
async function exportDocumentAsEpub(
  c: Context,
  deps: AppDeps,
  options: { acceptedProposals?: boolean } = {},
) {
  const doc = loadDoc(deps.db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const coverResult = await readEpubCover(c.req.raw);
  if ('error' in coverResult) return c.json({ error: coverResult.error }, 400);
  const cover = coverResult.cover ?? (await loadStoredCover(deps.db, deps.blobs, doc));

  let source = deps.store.read(doc);
  let accepted: AcceptedProposalsSourceResult | null = null;
  if (options.acceptedProposals) {
    accepted = await sourceWithAcceptedProposals(deps, doc, source);
    source = accepted.source;
  }
  // The summary becomes the book's blurb rather than its first page.
  const meta = extractDocMeta(source, doc.format);
  source = meta.source;

  const derivedTitle = doc.name ?? extractDocumentTitle(source, doc.format);
  const title = derivedTitle?.trim() || 'Untitled';
  const sourceChapters =
    doc.format === 'markdown'
      ? splitMarkdownChapters(source)
      : [{ index: 1, title: derivedTitle, source }];

  const attached = new Map<string, { assetId: string; mime: string }>();
  for (const asset of listAttached(deps.db, doc.uid)) {
    attached.set(asset.ref_name, { assetId: asset.asset_id, mime: asset.mime });
  }
  // Mermaid has to become real image bytes here. An EPUB has no
  // script runtime, so a diagram div left for the client renderer
  // reaches the reader as its own source text. PNG rather than SVG
  // for the same reason DOCX picks it — and the raster rides into
  // the manifest on the exporter's data-URL embedder.
  const mermaidChoice = effectiveMermaidRenderer(doc, c);
  let mermaidEngineWarned = false;
  const onceWarn = (msg: string): void => {
    if (mermaidEngineWarned) return;
    mermaidEngineWarned = true;
    console.warn(`[epub-export] mermaid renderer (${mermaidChoice}):`, msg);
  };
  const renderMermaidPng = makeMermaidResolver(mermaidChoice, 'png', onceWarn);
  const prerasterizer: MermaidPrerasterResolver = async (source) => {
    const img = await renderMermaidPng(source);
    return img ? { bytes: img.bytes, mime: img.mime } : null;
  };

  const chapters: EpubChapter[] = [];
  for (const chapter of sourceChapters) {
    const rendered = await renderDocumentCached(chapter.source, doc.format, { mermaid: 'svg' });
    let html = await inlineImageAssets(rendered.html, attached, deps.blobs);
    if (rendered.mermaid.length > 0) {
      // Anything the renderer couldn't rasterize (engine missing,
      // parse error) is demoted to a code listing — honest, and
      // nothing else in the book can rescue it.
      html = demoteLiveMermaidBlocks(await prerasterizeMermaid(html, prerasterizer));
    }
    chapters.push({
      title: chapter.title?.trim() || `Chapter ${chapter.index}`,
      html,
    });
  }

  const identity = readIdentity(c.req.raw.headers);
  const themeParam = c.req.query('theme');
  const theme =
    typeof themeParam === 'string' && themeParam.length > 0
      ? themeParam
      : (doc.default_theme ?? 'default');
  const bytes = await exportEpub({
    identifier: `urn:marginalia:${doc.uid}`,
    title,
    author: identity?.displayName ?? null,
    description: meta.summary ? docMetaPlainText(meta.summary, doc.format) : null,
    chapters,
    cover,
    theme,
    modifiedAt: new Date(doc.updated_at),
  });
  const base = sanitizeDocumentFilename(derivedTitle, doc.uid);
  const suffix = accepted ? acceptedProposalsFilenameSuffix(accepted) : '';

  c.header('Content-Type', 'application/epub+zip');
  c.header('Content-Disposition', `attachment; filename="${base}${suffix}.epub"`);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  if (accepted) setAcceptedProposalsExportHeaders(c, accepted);
  return c.body(bytes as unknown as Uint8Array<ArrayBuffer>);
}

async function readEpubCover(
  request: Request,
): Promise<{ cover: EpubCover | null } | { error: string }> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) return { cover: null };

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return { error: 'invalid-cover-form' };
  }
  const value = form.get('cover');
  if (!(value instanceof File) || value.size === 0) return { cover: null };
  if (value.size > COVER_MAX_BYTES) return { error: 'cover-too-large' };

  const bytes = new Uint8Array(await value.arrayBuffer());
  const mime = sniffCoverMime(bytes);
  if (!mime) return { error: 'unsupported-cover-image' };
  return { cover: { bytes, mime } };
}

/**
 * DOCX export. Produces a themed Word document from the stored source
 * or, for the accepted-proposals route, from a temporary source with
 * all open edit proposals folded in.
 *
 * Theme resolution: `?theme=<id>` wins; otherwise we fall back to the
 * document's `default_theme`. Unknown ids fall back to 'default' inside
 * the exporter (matches the web viewer's behavior).
 *
 * Title/author: the document name and the caller's display name are
 * forwarded to DOCX core properties so Word's File > Info surfaces
 * sensible metadata. These are best-effort — if the name is missing
 * we omit the field entirely.
 */
async function exportDocumentAsDocx(
  c: Context,
  deps: AppDeps,
  options: { acceptedProposals?: boolean } = {},
) {
  const { db, store, blobs } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const identity = readIdentity(c.req.raw.headers);
  const themeParam = c.req.query('theme');
  const theme =
    typeof themeParam === 'string' && themeParam.length > 0
      ? themeParam
      : (doc.default_theme ?? 'default');

  // Build an asset-resolver scoped to this document so markdown `<img>`
  // srcs that match an attached ref land as real embedded images in the
  // DOCX. Absolute http(s) URLs are not followed — the server only
  // serves bytes it owns. data: URLs don't reach this resolver; the
  // exporter decodes those inline.
  const attached = new Map<string, { assetId: string; mime: string }>();
  for (const a of listAttached(db, doc.uid)) {
    attached.set(a.ref_name, { assetId: a.asset_id, mime: a.mime });
  }

  let source = store.read(doc);
  let acceptedProposals: AcceptedProposalsSourceResult | null = null;
  if (options.acceptedProposals) {
    acceptedProposals = await sourceWithAcceptedProposals(deps, doc, source);
    source = acceptedProposals.source;
  }
  // Summary and about are about the book, not in it.
  source = extractDocMeta(source, doc.format).source;
  // Title resolution for both the DOCX core properties and the
  // download filename: explicit `doc.name` wins; else the document's
  // own title (frontmatter `title:` or first H1 / `= Header`); else
  // the opaque uid. Matches what a human would expect the file to be
  // called when they open it.
  const derivedTitle = doc.name ?? extractDocumentTitle(source, doc.format);
  // Per-document renderer selection (mmdr / chromium); see
  // `apps/server/MERMAID_RENDERER.md` for the resolution order.
  // DOCX always wants PNG — Word's SVG support requires a PNG
  // fallback alongside, which doubles per-diagram cost for no clear
  // gain.
  const mermaidChoice = effectiveMermaidRenderer(doc, c);
  let mermaidEngineWarned = false;
  const onceWarn = (msg: string): void => {
    if (mermaidEngineWarned) return;
    mermaidEngineWarned = true;
    console.warn(`[docx-export] mermaid renderer (${mermaidChoice}):`, msg);
  };
  const renderMermaidPng = makeMermaidResolver(mermaidChoice, 'png', onceWarn);

  // Optional review-mode payload. Loads the document's open
  // threads (closed ones are dropped server-side, no opt-in)
  // when the caller asked for the review export via `?review=both`.
  // Unset → vanilla export.
  let review: ReviewExportData | undefined;
  if (!options.acceptedProposals && wantsReviewExport(c)) {
    const threads = await loadReviewThreadsForExport(
      deps,
      doc,
      decision.identity?.clientId ?? null,
    );
    if (threads.length > 0) {
      review = { threads };
    }
  }

  const buf = await exportDocx(source, {
    theme,
    format: doc.format,
    ...(derivedTitle ? { title: derivedTitle } : {}),
    ...(identity?.displayName ? { author: identity.displayName } : {}),
    ...(review ? { review } : {}),
    resolveAsset: async (src) => {
      const hit = attached.get(src);
      if (!hit) return null;
      try {
        const bytes = await blobs.get(hit.assetId);
        return { bytes, mime: hit.mime };
      } catch {
        // Blob missing on disk (rare — shouldn't happen without a GC
        // bug). Swallow so the export still succeeds with a placeholder.
        return null;
      }
    },
    // Rasterize mermaid blocks via the chosen renderer so the DOCX
    // gets a real embedded image. Failures (missing binary, parse
    // error, timeout) fall back to a labeled code block — mermaid
    // in DOCX is a nice-to-have, not a hard requirement, so we
    // don't surface engine-missing as an error here (unlike PDF).
    resolveMermaid: async (source) => {
      const img = await renderMermaidPng(source);
      if (!img) return null;
      // Forward natural display dimensions (CSS px) when the
      // resolver supplied them. The chromium path renders at
      // deviceScaleFactor=4 so the PNG carries 4× more pixels than
      // the diagram's natural size; without these dims, the
      // exporter would tell Word to display at the bigger pixel
      // count and inflate the diagram 4× visually.
      const asset: { bytes: Uint8Array; mime: string; width?: number; height?: number } = {
        bytes: img.bytes,
        mime: img.mime,
      };
      if (img.naturalWidth !== undefined) asset.width = img.naturalWidth;
      if (img.naturalHeight !== undefined) asset.height = img.naturalHeight;
      return asset;
    },
  });

  const filename = `${sanitizeDocumentFilename(derivedTitle, doc.uid)}${acceptedProposals ? acceptedProposalsFilenameSuffix(acceptedProposals) : ''}`;
  c.header(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  c.header('Content-Disposition', `attachment; filename="${filename}.docx"`);
  c.header('Cache-Control', 'private, no-store');
  if (acceptedProposals) setAcceptedProposalsExportHeaders(c, acceptedProposals);
  // `nosniff` matches the asset route: stops the browser from
  // guessing a more permissive content type based on the bytes,
  // which closes a class of user-upload XSS paths even though Word
  // ignores it. Defense in depth.
  c.header('X-Content-Type-Options', 'nosniff');
  // `buf` is already a Buffer (a Uint8Array view over the underlying
  // ArrayBuffer). Passing it through avoids the allocate-and-copy
  // cost of wrapping in a fresh `new Uint8Array(buf)` on every
  // export. The cast bridges a type-only mismatch: Node's Buffer
  // types as `Uint8Array<ArrayBufferLike>` (to allow a
  // SharedArrayBuffer backing in principle) while Hono insists on
  // `Uint8Array<ArrayBuffer>`. Runtime is identical — Bun's Buffer
  // is always ArrayBuffer-backed.
  return c.body(buf as unknown as Uint8Array<ArrayBuffer>);
}

// --- GET /api/documents/:uid/export.pdf ------------------------------

/**
 * PDF export. Renders the document's source to HTML via the shared
 * renderer, wraps it in a self-contained HTML envelope with the
 * selected theme + print stylesheet, and prints via headless
 * Chromium (Playwright). See `apps/server/src/export/pdf.ts` and
 * [apps/server/PDF_EXPORT.md](../../PDF_EXPORT.md) for the full
 * design and the env knobs.
 *
 * Mirrors the DOCX route's auth, theme-resolution, title-extraction,
 * and filename-derivation behavior so the two downloads produce
 * identical filenames for the same document.
 */
async function exportDocumentAsPdf(c: Context, deps: AppDeps) {
  const { db, store, blobs } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const identity = readIdentity(c.req.raw.headers);
  const themeParam = c.req.query('theme');
  const theme =
    typeof themeParam === 'string' && themeParam.length > 0
      ? themeParam
      : (doc.default_theme ?? 'default');
  const accent = exportAccent(c.req.query('accent'), doc.default_accent);

  // Summary and about are about the book, not in it.
  const source = extractDocMeta(store.read(doc), doc.format).source;
  // Matches DOCX: explicit `doc.name` beats the extracted title.
  const derivedTitle = doc.name ?? extractDocumentTitle(source, doc.format);

  // Render the document with the same format-agnostic entry the
  // viewer uses; mermaid stays in 'client' mode so the export page
  // can run the real mermaid runtime (see export/html-envelope.ts).
  const rendered = await renderDocumentCached(source, doc.format, { mermaid: 'client' });

  // Build the attached-asset map once and reuse for image inlining.
  // Absolute URLs never reach the inliner — they're left alone so
  // Chromium fetches them over HTTP if reachable, or falls back to
  // alt text if not. Mirrors the DOCX resolver's scope.
  const attached = new Map<string, { assetId: string; mime: string }>();
  for (const a of listAttached(db, doc.uid)) {
    attached.set(a.ref_name, { assetId: a.asset_id, mime: a.mime });
  }
  let bodyHtml = await inlineImageAssets(rendered.html, attached, blobs);

  // Renderer dispatch:
  //   - 'mmdr'     → pre-rasterize each mermaid block to SVG out
  //                  of process and splice into the body. The PDF
  //                  Chromium then has nothing mermaid-related to
  //                  do (no UMD inline, no readiness sentinel) →
  //                  faster and smaller-bytes through `setContent`.
  //   - 'chromium' → leave the divs in place and let the in-page
  //                  mermaid runtime render them, identical to the
  //                  pre-PR21 PDF flow. We pay Chromium's cost
  //                  twice (page + mermaid runtime) but get pixel-
  //                  identical output to the viewer.
  const mermaidChoice = effectiveMermaidRenderer(doc, c);
  let mermaidEngineWarned = false;
  const onceWarn = (msg: string): void => {
    if (mermaidEngineWarned) return;
    mermaidEngineWarned = true;
    console.warn(`[pdf-export] mermaid renderer (${mermaidChoice}):`, msg);
  };
  let hasMermaidLive = rendered.mermaid.length > 0;
  if (rendered.mermaid.length > 0 && mermaidChoice === 'mmdr') {
    // SVG output for PDF (vector → vector). Failed blocks stay in
    // the body and fall through to in-page rendering as if the
    // user had picked `chromium` — but that would require the UMD
    // inline. Workaround: if ANY block fell back, keep
    // `hasMermaid: true` so the PDF page still loads the runtime
    // and finishes those leftovers. In the typical case (all
    // blocks resolved by mmdr), `hasMermaid` is false and the
    // mermaid UMD never enters the export page at all.
    const renderSvg = makeMermaidResolver(mermaidChoice, 'svg', onceWarn);
    const prerasterizer: MermaidPrerasterResolver = async (source) => {
      const img = await renderSvg(source);
      return img ? { bytes: img.bytes, mime: img.mime } : null;
    };
    const beforeLen = bodyHtml.length;
    // Bound the per-export fan-out the same way the DOCX path does
    // — each `prerasterizer` call may spawn a subprocess (mmdr) or
    // open a Chromium context (chromium), and an unbounded
    // Promise.all over a 20-diagram doc would starve the host.
    // The env knob mirrors the DOCX one for consistency.
    const concurrencyEnv = process.env.MARGINALIA_PDF_MERMAID_CONCURRENCY;
    const concurrency =
      concurrencyEnv && Number.isInteger(Number(concurrencyEnv)) && Number(concurrencyEnv) > 0
        ? Number(concurrencyEnv)
        : 4;
    bodyHtml = await prerasterizeMermaid(bodyHtml, prerasterizer, { concurrency });
    // Did we render every diagram out of process? Count blocks that
    // still need the in-page mermaid runtime — `countLiveMermaidBlocks`
    // matches on the renderer's `data-mermaid-(index|mode)` attribute,
    // not on the `mermaid` class (which the prerasterized wrapper
    // also carries for styling), so a successful pre-rasterization
    // correctly reports zero survivors and lets the envelope skip
    // the UMD.
    const survived = countLiveMermaidBlocks(bodyHtml);
    hasMermaidLive = survived > 0;
    if (process.env.MARGINALIA_DEBUG_EXPORT) {
      console.log(
        `[pdf-export] mmdr pre-rasterized: ${rendered.mermaid.length - survived}/${rendered.mermaid.length} blocks (${beforeLen} → ${bodyHtml.length} bytes, hasMermaidLive=${hasMermaidLive})`,
      );
    }
  }

  // An HTML document brings its own look; no theme is layered under it.
  const [themeCss, printCss] = await Promise.all([
    doc.format === 'html'
      ? (rendered.css ?? '')
      : loadThemeCss(theme).then((css) => css + accentOverrideCss(accent)),
    loadPrintCss(),
  ]);

  let buf: Uint8Array;
  try {
    buf = await exportPdf({
      body: bodyHtml,
      themeCss,
      printCss,
      meta: {
        title: derivedTitle ?? null,
        author: identity?.displayName ?? null,
        appearance: 'light',
      },
      hasMermaid: hasMermaidLive,
      // Wire the request's abort signal into the exporter so
      // Chromium work stops promptly when the client disconnects
      // (no point burning a semaphore slot to produce bytes no
      // one will read).
      signal: c.req.raw.signal,
    });
  } catch (err) {
    if (err instanceof ExportEngineMissingError) {
      return c.json(
        {
          error: err.code,
          hint: 'Run `bunx playwright install chromium-headless-shell` on the server, then retry.',
        },
        500,
      );
    }
    if (err instanceof ExportBusyError) {
      c.header('Retry-After', '2');
      return c.json({ error: err.code }, 503);
    }
    if (err instanceof ExportTimeoutError) {
      return c.json({ error: err.code, elapsed_ms: err.elapsedMs }, 504);
    }
    throw err;
  }

  const filename = sanitizeDocumentFilename(derivedTitle, doc.uid);
  c.header('Content-Type', 'application/pdf');
  c.header('Content-Disposition', `attachment; filename="${filename}.pdf"`);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.body(buf as unknown as Uint8Array<ArrayBuffer>);
}

// --- POST /api/documents/import (consume a bundle) -------------------

async function importDocument(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const identity = readIdentity(c.req.raw.headers);
  if (!identity) return c.json({ error: 'identity-required' }, 400);

  const bundle = (await safeJson(c)) as Record<string, unknown> | null;
  if (!bundle || bundle.kind !== 'marginalia.document-bundle' || !isBundleVersion(bundle.version)) {
    return c.json({ error: 'invalid-bundle' }, 400);
  }
  const docSpec = bundle.document as Record<string, unknown> | undefined;
  if (!docSpec || typeof docSpec.source !== 'string') {
    return c.json({ error: 'invalid-bundle-document' }, 400);
  }

  const uid = newDocumentUid();
  const now = Date.now();
  const name =
    typeof docSpec.name === 'string' && docSpec.name.trim().length > 0
      ? docSpec.name.trim().slice(0, 200)
      : null;
  const theme = typeof docSpec.default_theme === 'string' ? docSpec.default_theme : 'default';
  const accent = normalizeAccent(docSpec.default_accent);
  const format: DocumentFormat = isDocumentFormat(docSpec.format) ? docSpec.format : 'markdown';
  // Mermaid renderer override: nullable, must match the typed enum
  // when present. Anything else (including legacy bundles without
  // the field) silently falls back to NULL = use server default.
  const mermaidRenderer: MermaidRenderer | null = isMermaidRenderer(docSpec.mermaid_renderer)
    ? docSpec.mermaid_renderer
    : null;
  // Bundle's editable_by_anyone is ignored; the column is deprecated.
  // Access control is not carried across deployments — the password is
  // dropped, and the import lands invite-only like any other new document
  // rather than inheriting the reach the source document happened to have.

  // Restore the original git history when the bundle carries it, so the
  // imported document keeps its real timeline — original authors,
  // timestamps, diffs, and object ids — instead of collapsing to one
  // synthetic upload commit. Anything unusable about the pack falls back
  // to that plain upload rather than failing the import.
  const historyOutcome = await restoreBundleHistory(store, { uid, format }, bundle.history);
  if (historyOutcome.status === 'restored') {
    // The working tree now holds main's tip. If the bundle's source
    // disagrees (hand-edited bundle, or a tip that never matched), land
    // the declared source as a normal edit on top rather than silently
    // serving different content than the bundle asked for.
    if (store.read({ uid, format }) !== docSpec.source) {
      await store.write({ uid, format }, docSpec.source, identity, 'update');
    }
  } else {
    await store.write({ uid, format }, docSpec.source, identity, 'upload');
  }
  db.prepare(
    `INSERT INTO documents
       (uid, repo_dir, name, password_hash, editable_by_anyone, invite_only, default_theme, default_accent, format, mermaid_renderer, created_at, updated_at)
     VALUES (?, ?, ?, NULL, 0, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(uid, uid, name, theme, accent, format, mermaidRenderer, now, now);
  // Seed the roster before the importer's own upsert so their current
  // display name still wins for their own client id.
  importBundleParticipants(db, uid, bundle.participants, now);
  upsertDocUser(db, uid, identity);

  // Fresh admin invite for the importer — not re-using the one from the
  // bundle (tokens are tied to specific deployments / user IDs).
  const adminInvite = createInviteRow(db, {
    docUid: uid,
    displayName: identity.displayName,
    role: 'admin',
    kind: 'admin',
    note: 'Imported',
    createdByName: identity.displayName,
  });

  // Best-effort comment import. We keep original authorship (client_id +
  // display_name) so comments still belong to the original user identities,
  // but regenerate comment IDs because the `id` column is a global primary
  // key — the original and the re-import can easily coexist in the same DB.
  // Parent_ids get remapped through the same translation table.
  let importedComments = 0;
  let importedEditProposals = 0;
  const commentRows = Array.isArray(bundle.comments) ? bundle.comments : [];
  const idMap = new Map<string, string>();
  for (const raw of commentRows) {
    const row = raw as Record<string, unknown>;
    if (typeof row.id === 'string') {
      idMap.set(row.id, randomBytes(12).toString('base64url'));
    }
  }
  const insertComment = db.prepare(
    `INSERT INTO comments
       (id, doc_uid, parent_id, parent_proposal_id,
        anchor_block_id, anchor_quote, anchor_prefix, anchor_suffix,
        anchor_start_offset, anchor_end_offset,
        anchor_heading_path, anchor_section_index, anchor_section_index_path,
        author_client_id, author_display_name, body, is_hidden, is_bookmark, link_status,
        resolved_at, resolved_by_name, resolved_by_accept, edited_at, edited_by_name,
        created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEditProposal = db.prepare(
    `INSERT INTO comments_edit_proposals
       (comment_id, status, accepted_oid, branch_ref, base_oid, base_block_start,
        base_block_end)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertProposalAnswer = db.prepare(
    `INSERT OR IGNORE INTO comments_edit_proposal_answers
       (proposal_comment_id, answered_comment_id)
     VALUES (?, ?)`,
  );

  // Imported proposals get their branch built here from the bundle's
  // `proposed_text` rather than via the boot-time backfill (which reads
  // a column that's no longer in the schema). Single base read per doc.
  const importBaseOid = await store.mainOid({ uid, format });
  const importBaseSource = docSpec.source;
  const importBlocks = await locateAllBlocksFor(importBaseSource, format);
  for (const raw of commentRows) {
    const row = raw as Record<string, unknown>;
    if (
      typeof row.id !== 'string' ||
      typeof row.author_client_id !== 'string' ||
      typeof row.author_display_name !== 'string' ||
      typeof row.body !== 'string'
    ) {
      continue;
    }
    const newId = idMap.get(row.id);
    if (!newId) continue;
    // Tombstones ride along only to attribute history entries; they are
    // re-inserted as deleted so they never surface as discussions.
    const deletedAt = typeof row.deleted_at === 'number' ? row.deleted_at : null;
    const parentOldId = typeof row.parent_id === 'string' ? row.parent_id : null;
    const parentProposalOldId =
      typeof row.parent_proposal_id === 'string' ? row.parent_proposal_id : null;
    if (parentOldId && parentProposalOldId) continue;
    const isRootComment = !parentOldId && !parentProposalOldId;
    // Only a root can be a bookmark.
    const isBookmark = isRootComment && row.is_bookmark === true;
    const newParentId = parentOldId ? (idMap.get(parentOldId) ?? null) : null;
    const newParentProposalId = parentProposalOldId
      ? (idMap.get(parentProposalOldId) ?? null)
      : null;
    insertComment.run(
      newId,
      uid,
      newParentId,
      newParentProposalId,
      typeof row.anchor_block_id === 'string' ? row.anchor_block_id : null,
      typeof row.anchor_quote === 'string' ? row.anchor_quote : null,
      typeof row.anchor_prefix === 'string' ? row.anchor_prefix : null,
      typeof row.anchor_suffix === 'string' ? row.anchor_suffix : null,
      typeof row.anchor_start_offset === 'number' ? row.anchor_start_offset : null,
      typeof row.anchor_end_offset === 'number' ? row.anchor_end_offset : null,
      normalizeStringArrayJson(row.anchor_heading_path),
      typeof row.anchor_section_index === 'number' ? row.anchor_section_index : null,
      normalizeNumberArrayJson(row.anchor_section_index_path),
      row.author_client_id,
      row.author_display_name,
      row.body,
      row.is_hidden === true ? 1 : 0,
      isBookmark ? 1 : 0,
      normalizeImportedLinkStatus(
        typeof row.link_status === 'string'
          ? row.link_status
          : typeof row.status === 'string'
            ? row.status
            : null,
      ),
      typeof row.resolved_at === 'number' ? row.resolved_at : null,
      typeof row.resolved_by_name === 'string' ? row.resolved_by_name : null,
      typeof row.resolved_at === 'number' && row.resolved_by_accept === true ? 1 : 0,
      typeof row.edited_at === 'number' ? row.edited_at : null,
      typeof row.edited_at === 'number' && typeof row.edited_by_name === 'string'
        ? row.edited_by_name
        : null,
      typeof row.created_at === 'number' ? row.created_at : now,
      typeof row.updated_at === 'number' ? row.updated_at : now,
      deletedAt,
    );
    if (deletedAt === null) importedComments += 1;

    const proposal =
      row.edit_proposal && typeof row.edit_proposal === 'object'
        ? (row.edit_proposal as Record<string, unknown>)
        : null;
    if (isRootComment && !isBookmark && proposal && typeof proposal.proposed_text === 'string') {
      const status = normalizeImportedProposalStatus(
        typeof proposal.status === 'string' ? proposal.status : null,
      );
      const acceptedOid = typeof proposal.accepted_oid === 'string' ? proposal.accepted_oid : null;

      // Accepted proposals: skip branch creation. The bundle's source
      // is post-accept, so splicing `proposed_text` into it would
      // produce a no-op branch (tip == base). Insert as a historical
      // row with null branch metadata; the diff endpoint returns
      // unavailable, matching the issue's "default null + block reopen
      // for pre-migration rows" stance.
      // Comment ids are regenerated on import, so the back-links have to
      // travel through the same map as parent_id — otherwise they would
      // point at ids belonging to the source document.
      // `answers_comment_id` is the pre-list spelling, still read so an
      // older bundle keeps its one link.
      const answersOldIds = Array.isArray(proposal.answers_comment_ids)
        ? proposal.answers_comment_ids.filter((id): id is string => typeof id === 'string')
        : typeof proposal.answers_comment_id === 'string'
          ? [proposal.answers_comment_id]
          : [];
      const answersNewIds = [
        ...new Set(answersOldIds.map((id) => idMap.get(id)).filter((id) => id !== undefined)),
      ];
      const insertProposalRow = (
        branchRef: string | null,
        baseOid: string | null,
        blockStart: number | null,
        blockEnd: number | null,
      ): void => {
        insertEditProposal.run(
          newId,
          status,
          acceptedOid,
          branchRef,
          baseOid,
          blockStart,
          blockEnd,
        );
        for (const answeredId of answersNewIds) insertProposalAnswer.run(newId, answeredId);
      };

      // A tombstone exists only so a preserved accept commit can name its
      // author. Keep status + accepted_oid (that oid is what links it to
      // the commit) and skip every branch operation.
      if (deletedAt !== null) {
        insertProposalRow(null, null, null, null);
        continue;
      }

      if (status === 'accepted') {
        insertProposalRow(null, null, null, null);
        importedEditProposals += 1;
        continue;
      }

      // Open and rejected proposals: rebuild a branch when the imported
      // anchor still resolves. If the bundle already carries an orphaned
      // proposal (or its anchor no longer resolves in the imported source),
      // preserve the proposal row with null branch metadata so the thread
      // stays a proposal in the UI, even though diff/accept remain unavailable.
      const anchorBlockId = typeof row.anchor_block_id === 'string' ? row.anchor_block_id : null;
      const range = anchorBlockId ? importBlocks.get(anchorBlockId) : undefined;
      if (!range) {
        console.warn(
          `[marginalia] import preserved orphaned proposal ${newId} (${uid}): anchor block not found in source`,
        );
        db.prepare(
          `UPDATE comments
              SET link_status = 'orphaned',
                  anchor_block_id = NULL,
                  anchor_end_block_id = NULL
            WHERE id = ?`,
        ).run(newId);
        insertProposalRow(null, null, null, null);
        importedEditProposals += 1;
        continue;
      }
      const nextSource =
        importBaseSource.slice(0, range.start) +
        proposal.proposed_text +
        importBaseSource.slice(range.end);
      try {
        const result = await store.createProposalBranch(
          { uid, format },
          importBaseOid,
          newId,
          nextSource,
          { clientId: row.author_client_id, displayName: row.author_display_name },
          typeof row.body === 'string' ? row.body : null,
        );
        insertProposalRow(result.refName, importBaseOid, range.start, range.end);
        importedEditProposals += 1;
      } catch (err) {
        console.warn(
          `[marginalia] import preserved undiffable proposal ${newId} (${uid}): branch creation failed:`,
          err,
        );
        insertProposalRow(null, null, null, null);
        importedEditProposals += 1;
      }
    }
  }

  return c.json(
    {
      uid,
      name,
      admin_invite: {
        token: adminInvite.token,
        url: `/d/${uid}/${adminInvite.token}`,
        display_name: adminInvite.display_name,
      },
      invite_only: true,
      imported_comments: importedComments,
      imported_edit_proposals: importedEditProposals,
      // A bundle that carried a history we couldn't use imports as a
      // one-commit document. That is a real loss and the server log is
      // the only other trace of it, which the person who ran the import
      // never sees. A stable status, not the underlying git error: the
      // cause is an operator diagnostic and belongs in the log.
      imported_history: historyOutcome.status,
    },
    201,
  );
}

function isBundleVersion(v: unknown): v is 1 | 2 | 3 | 4 | 5 {
  return v === 1 || v === 2 || v === 3 || v === 4 || v === 5;
}

// One row per distinct client id that ever touched the source doc —
// real documents land in the tens to low hundreds. High enough that
// truncation should never fire in practice; still bounded because the
// roster comes from a user-supplied file. Each row is a few dozen
// bytes, so the cap is cheap even when hit.
const MAX_IMPORTED_PARTICIPANTS = 5000;

/**
 * Restore the bundle's participant roster into `doc_users` so a
 * preserved history can name its actors.
 */
function importBundleParticipants(db: Database, uid: string, raw: unknown, now: number): void {
  if (!Array.isArray(raw)) return;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO doc_users
       (doc_uid, client_id, display_name, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  if (raw.length > MAX_IMPORTED_PARTICIPANTS) {
    console.warn(
      `[marginalia] import ${uid}: participant roster truncated to ${MAX_IMPORTED_PARTICIPANTS} of ${raw.length} — some restored history entries may show as "Unknown user"`,
    );
  }
  // One statement per row would be one implicit transaction per row, and
  // a commit apiece; a roster near the cap makes that the slowest part of
  // an import. This is the only path that inserts participants in bulk,
  // so the batching belongs here rather than around the caller.
  const insertAll = db.transaction((entries: unknown[]) => {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const { client_id: clientId, display_name: displayName } = entry as Record<string, unknown>;
      if (typeof clientId !== 'string' || typeof displayName !== 'string') continue;
      const name = displayName.trim().slice(0, 200);
      if (!clientId || !name) continue;
      insert.run(uid, clientId, name, now, now);
    }
  });
  insertAll(raw.slice(0, MAX_IMPORTED_PARTICIPANTS));
}

// A document's history pack is proportional to revision count and diff
// size — bundles carry text (markdown/AsciiDoc) source, so even
// thousands of revisions stay well under this. Bounds the decode buffer
// and the subsequent on-disk write against a maliciously oversized
// `pack_base64` field.
const MAX_HISTORY_PACK_BYTES = 64 * 1024 * 1024;
// Base64 encodes 3 bytes as 4 chars: reject on the encoded string's
// length, before `Buffer.from` would allocate the decode target.
const MAX_HISTORY_PACK_BASE64_CHARS = Math.ceil(MAX_HISTORY_PACK_BYTES / 3) * 4;

/**
 * What became of a bundle's packed history. `absent` is the ordinary
 * case for every bundle before version 5; `dropped` means the bundle
 * carried a history and we could not use it, which costs the importer
 * their timeline and so is worth telling them about.
 */
type BundleHistoryOutcome =
  | { status: 'restored'; oid: string }
  | { status: 'absent' }
  | { status: 'dropped' };

/**
 * Rebuild the imported doc's repo from a bundle's packed history.
 * Anything unusable degrades to `dropped` — the caller then seeds a
 * fresh repo — rather than failing the import.
 *
 * Every rejection says why. Silently discarding a history leaves the
 * operator unable to tell a truncated pack from a corrupt one from a
 * bundle that never carried history at all, and those want very
 * different responses.
 */
async function restoreBundleHistory(
  store: GitStore,
  doc: { uid: string; format: DocumentFormat },
  raw: unknown,
): Promise<BundleHistoryOutcome> {
  // Carrying no history is normal, not a fault, so it is the one
  // outcome that says nothing.
  if (!raw || typeof raw !== 'object') return { status: 'absent' };
  const history = raw as Record<string, unknown>;

  // One line per decline: these land in a container log next to
  // everything else the import writes, so a reason that spans
  // paragraphs is a reason nobody reads.
  const decline = (reason: string): BundleHistoryOutcome => {
    const line = reason.replace(/\s+/g, ' ').trim();
    console.warn(`[marginalia] import ${doc.uid}: ${line}, seeding a fresh repo`);
    return { status: 'dropped' };
  };

  if (typeof history.pack_base64 !== 'string' || typeof history.head_oid !== 'string') {
    return decline('history is missing its pack or head oid');
  }
  if (!/^[0-9a-f]{40}$/.test(history.head_oid)) return decline('history head oid is malformed');
  if (history.pack_base64.length > MAX_HISTORY_PACK_BASE64_CHARS) {
    return decline('history pack exceeds size limit');
  }

  let pack: Buffer;
  try {
    pack = Buffer.from(history.pack_base64, 'base64');
  } catch {
    return decline('history pack is not valid base64');
  }
  if (pack.length === 0) return decline('history pack is empty');
  if (pack.length > MAX_HISTORY_PACK_BYTES) return decline('history pack exceeds size limit');

  const restored = await store
    .importHistoryPack(doc, pack, history.head_oid)
    .catch((err: unknown) => ({
      ok: false as const,
      reason: err instanceof Error ? err.message : String(err),
    }));
  if (!restored.ok) return decline(`unusable history pack — ${restored.reason}`);
  return { status: 'restored', oid: restored.oid };
}

function reanchorAndBroadcast(
  deps: Pick<AppDeps, 'db' | 'realtime'>,
  doc: DocumentRow,
  blocks: Map<string, BlockSourceRange>,
  now: number,
  exceptClientId: string,
): void {
  const orphaned = reanchorProposals(deps.db, doc.uid, blocks, doc.format, now);
  for (const row of orphaned) {
    deps.realtime.broadcast(
      doc.uid,
      {
        type: 'edit_proposal.updated',
        edit_proposal: toEditProposalWire(row),
      },
      exceptClientId,
    );
  }
}

/**
 * Each comment as its own JSON text, in row order.
 *
 * Stringified as soon as it is built so nothing outlives it: a
 * proposal's snapshot and proposed text are slices of two full
 * document reads, and a slice can keep its whole parent string alive.
 * Held for every proposal at once, that comes to gigabytes on a
 * document with thousands of them. Streaming also gets the first bytes
 * out before the server's idle timeout, which a fully built comment
 * list can miss.
 *
 * A small batch rather than one at a time keeps the shared git
 * subprocess answering while earlier reads are decoded.
 */
async function* bundleCommentsJson(
  comments: BundleCommentRow[],
  store: GitStore,
  doc: DocumentRow,
): AsyncGenerator<string> {
  const reader = store.openFileVersionReader(doc);
  try {
    for (let i = 0; i < comments.length; i += BUNDLE_COMMENT_BATCH) {
      const batch = comments.slice(i, i + BUNDLE_COMMENT_BATCH);
      yield* await mapWithConcurrency(batch, BUNDLE_COMMENT_BATCH, async (row) =>
        JSON.stringify(await bundleComment(reader, doc, row)),
      );
    }
  } finally {
    reader.close();
  }
}

const BUNDLE_COMMENT_BATCH = 4;

async function bundleComment(store: FileVersionReader, doc: DocumentRow, row: BundleCommentRow) {
  return {
    id: row.id,
    parent_id: row.parent_id,
    parent_proposal_id: row.parent_proposal_id,
    anchor_block_id: row.anchor_block_id,
    anchor_quote: row.anchor_quote,
    anchor_prefix: row.anchor_prefix,
    anchor_suffix: row.anchor_suffix,
    anchor_start_offset: row.anchor_start_offset,
    anchor_end_offset: row.anchor_end_offset,
    anchor_heading_path: parseStringArray(row.anchor_heading_path),
    anchor_section_index: row.anchor_section_index,
    anchor_section_index_path: parseNumberArray(row.anchor_section_index_path),
    author_client_id: row.author_client_id,
    author_display_name: row.author_display_name,
    body: row.body,
    is_hidden: row.is_hidden === 1,
    is_bookmark: row.is_bookmark === 1,
    link_status: row.link_status,
    resolved_at: row.resolved_at,
    resolved_by_name: row.resolved_by_name,
    resolved_by_accept: row.resolved_by_accept === 1,
    edited_at: row.edited_at,
    edited_by_name: row.edited_by_name,
    created_at: row.created_at,
    updated_at: row.updated_at,
    // Set only for the accepted-proposal tombstones the export keeps for
    // history attribution — import re-tombstones them so they stay
    // invisible as discussions.
    deleted_at: row.deleted_at,
    edit_proposal: await bundleProposalPayload(store, doc, row),
  };
}

async function bundleProposalPayload(
  store: FileVersionReader,
  doc: DocumentRow,
  row: BundleCommentRow,
): Promise<{
  source_snapshot: string;
  proposed_text: string;
  status: EditProposalStatus;
  accepted_oid: string | null;
  answers_comment_ids: string[];
  answers_comment_id: string | null;
} | null> {
  if (row.proposal_status === null) return null;
  // `answers_comment_id` rides along for importers that predate the
  // list; they keep the first link instead of losing every one of them.
  const answered = parseAnswerIds(row.answers_comment_ids);
  const content = await readProposalContent(store, doc, row);
  if (content) {
    return {
      source_snapshot: content.source_snapshot,
      proposed_text: content.proposed_text,
      status: row.proposal_status,
      accepted_oid: row.accepted_oid,
      answers_comment_ids: answered,
      answers_comment_id: answered[0] ?? null,
    };
  }
  // Historical row without recoverable content (legacy accepted, or
  // an import that landed without a branch). Preserve status +
  // accepted_oid so a round-trip doesn't drop the proposal record;
  // empty placeholders keep the bundle schema stable. Open and
  // rejected rows without a branch can't be safely reconstructed
  // (no diff content to splice on re-import) so they're dropped.
  if (row.proposal_status !== 'accepted') return null;
  return {
    source_snapshot: '',
    proposed_text: '',
    status: row.proposal_status,
    accepted_oid: row.accepted_oid,
    answers_comment_ids: answered,
    answers_comment_id: answered[0] ?? null,
  };
}

function parseStringArray(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : null;
  } catch {
    return null;
  }
}

function normalizeImportedLinkStatus(
  raw: string | null,
): 'linked' | 'low-confidence' | 'conflict' | 'orphaned' {
  if (raw === 'low-confidence' || raw === 'conflict' || raw === 'orphaned') return raw;
  return 'linked';
}

function normalizeImportedProposalStatus(raw: string | null): EditProposalStatus {
  if (raw === 'accepted' || raw === 'rejected') return raw;
  return 'open';
}

function parseNumberArray(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((item): item is number => typeof item === 'number') : null;
  } catch {
    return null;
  }
}

function normalizeStringArrayJson(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return null;
  return JSON.stringify(v.filter((item): item is string => typeof item === 'string'));
}

function normalizeNumberArrayJson(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return null;
  return JSON.stringify(v.filter((item): item is number => typeof item === 'number'));
}

// --- GET /api/documents/:uid/history ---------------------------------

async function getHistory(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const userNames = listDocUserNameMap(db, doc.uid);
  const entries = await store.history(doc);
  // Per-entry mapping does git reads only for `accept-proposal` entries
  // (loadAcceptedProposalHistory may read base + tip blobs). Run with a
  // small concurrency cap so `/history` doesn't get linear-in-history
  // latency, but doesn't open unbounded fds either.
  const history = await mapWithConcurrency(entries, 4, (entry) =>
    toHistoryWire(db, store, doc, entry, userNames),
  );
  return c.json({ history });
}

async function getHistoryDiff(c: Context, deps: AppDeps) {
  const { db, store } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  const oid = c.req.param('oid');
  if (!oid) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);

  const diff = await store.diffAt(doc, oid);
  if (!diff) return c.json({ error: 'not-found' }, 404);
  return c.json(diff);
}

async function restoreHistoryVersion(c: Context, deps: AppDeps) {
  const { db, store, realtime } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  const targetOid = c.req.param('oid');
  if (!targetOid) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);
  if (needsName(decision)) return c.json({ error: 'display-name-required' }, 409);
  if (!canEdit(decision.role)) return c.json({ error: 'forbidden' }, 403);

  let previousSource: string;
  let restoredSource: string;
  try {
    previousSource = store.read(doc);
    restoredSource = await store.readAt(doc, targetOid);
  } catch {
    return c.json({ error: 'not-found' }, 404);
  }

  const { oid } = await store.write(doc, restoredSource, decision.identity, 'restore', {
    restoredFromOid: targetOid,
  });
  const now = Date.now();
  db.prepare('UPDATE documents SET updated_at = ? WHERE uid = ?').run(now, doc.uid);

  const rendered = await renderDocumentCached(restoredSource, doc.format);
  const previousBlocks = await locateAllBlocksFor(previousSource, doc.format);
  const knownBlocks = await locateAllBlocksFor(restoredSource, doc.format);
  const blockReplacements = prepareBlockReplacements({
    before: previousBlocks,
    after: knownBlocks,
  });
  const topLevel = db.prepare(TOP_LEVEL_COMMENTS_SQL).all(doc.uid) as TopLevelCommentRow[];
  const updateStmt = db.prepare(REANCHOR_COMMENT_SQL);
  for (const comment of topLevel) {
    const upd = reanchor(comment, rendered.blocks, {
      isEditProposal: comment.is_edit_proposal === 1,
      blockReplacements,
    });
    // Skip the rows that did not move — see `anchorUnchanged`.
    if (anchorUnchanged(comment, upd)) continue;
    updateStmt.run(...reanchorParams(upd, now, comment.id));
  }

  reanchorAndBroadcast(deps, doc, knownBlocks, now, decision.identity.clientId);

  realtime.broadcast(
    doc.uid,
    { type: 'document.updated', oid, author: decision.identity.displayName },
    decision.identity.clientId,
  );

  return c.json({ oid });
}

async function revertHistoryEdit(c: Context, deps: AppDeps) {
  const { db, store, realtime } = deps;
  const doc = loadDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  const targetOid = c.req.param('oid');
  if (!targetOid) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);
  if (needsName(decision)) return c.json({ error: 'display-name-required' }, 409);
  if (!canEdit(decision.role)) return c.json({ error: 'forbidden' }, 403);

  const history = await store.history(doc);
  const target = history.find((entry) => entry.oid === targetOid);
  if (!target) return c.json({ error: 'not-found' }, 404);
  const meta = parseHistoryMetadata(target);

  let oid: string;
  let reopenedProposalId: string | null = null;
  let reopenedAnsweredThreadIds: string[] = [];

  if (meta.action === 'update') {
    const reverted = await store.revertCommit(doc, targetOid, decision.identity);
    if (!reverted.ok) {
      if (reverted.reason === 'absent') return c.json({ error: 'not-found' }, 404);
      if (reverted.reason === 'conflict') return c.json({ error: 'revert-conflict' }, 409);
      if (reverted.reason === 'empty') return c.json({ error: 'already-reverted' }, 409);
      return c.json({ error: 'git-unavailable' }, 503);
    }
    oid = reverted.oid;
    const now = Date.now();
    db.prepare('UPDATE documents SET updated_at = ? WHERE uid = ?').run(now, doc.uid);

    const rendered = await renderDocumentCached(reverted.after, doc.format);
    const previousBlocks = await locateAllBlocksFor(reverted.before, doc.format);
    const knownBlocks = await locateAllBlocksFor(reverted.after, doc.format);
    const blockReplacements = prepareBlockReplacements({
      before: previousBlocks,
      after: knownBlocks,
    });
    const topLevel = db.prepare(TOP_LEVEL_COMMENTS_SQL).all(doc.uid) as TopLevelCommentRow[];
    const updateStmt = db.prepare(REANCHOR_COMMENT_SQL);
    for (const comment of topLevel) {
      const upd = reanchor(comment, rendered.blocks, {
        isEditProposal: comment.is_edit_proposal === 1,
        blockReplacements,
      });
      // Skip the rows that did not move — see `anchorUnchanged`.
      if (anchorUnchanged(comment, upd)) continue;
      updateStmt.run(...reanchorParams(upd, now, comment.id));
    }
    reanchorAndBroadcast(deps, doc, knownBlocks, now, decision.identity.clientId);
  } else if (meta.action === 'accept-proposal' && meta.proposalId) {
    // Proposal rollback retains its existing latest-only semantics because it
    // must reopen discussion state alongside the source change. It is not the
    // plain-edit shortcut exposed in Activities.
    const latest = history[0];
    const parent = history[1];
    if (!latest || latest.oid !== targetOid) return c.json({ error: 'not-latest' }, 409);
    if (!parent) return c.json({ error: 'no-parent' }, 409);
    const diff = await store.diffAt(doc, targetOid);
    if (!diff) return c.json({ error: 'not-found' }, 404);
    const undo = await prepareAcceptUndo(
      deps,
      doc,
      meta.proposalId,
      diff,
      parent.oid,
      decision.identity,
    );
    oid = undo.oid;
    const { reopened, orphaned } = undo.applyDb();
    if (reopened) {
      reopenedProposalId = meta.proposalId;
      reopenedAnsweredThreadIds = reopenAnsweredThreads(
        db,
        doc.uid,
        meta.proposalId,
        decision.identity.clientId,
        Date.now(),
      );
    }
    for (const row of orphaned) {
      realtime.broadcast(
        doc.uid,
        { type: 'edit_proposal.updated', edit_proposal: toEditProposalWire(row) },
        decision.identity.clientId,
      );
    }
  } else {
    return c.json({ error: 'plain-edit-required' }, 409);
  }

  if (reopenedProposalId) {
    const reopened = loadProposalRow(db, reopenedProposalId, doc.uid);
    if (reopened && reopened.proposal_status === 'open') {
      realtime.broadcast(
        doc.uid,
        {
          type: 'edit_proposal.updated',
          edit_proposal: toEditProposalWire(reopened),
        },
        decision.identity.clientId,
      );
    }
  }
  const loadComment = db.prepare('SELECT * FROM comments WHERE id = ?');
  for (const id of reopenedAnsweredThreadIds) {
    const answered = loadComment.get(id) as CommentRow | undefined;
    if (answered && answered.is_hidden === 0) {
      realtime.broadcast(
        doc.uid,
        { type: 'comment.updated', comment: toCommentWire(answered) },
        decision.identity.clientId,
      );
    }
  }

  realtime.broadcast(
    doc.uid,
    { type: 'document.updated', oid, author: decision.identity.displayName },
    decision.identity.clientId,
  );

  return c.json({
    oid,
    reopened_proposal_id: reopenedProposalId,
    reopened_answered_thread_ids: reopenedAnsweredThreadIds,
  });
}

// --- POST /api/documents/:uid/auth -----------------------------------

async function authenticate(c: Context, deps: AppDeps) {
  const { db, config } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  if (doc.password_hash === null) {
    return c.json({ error: 'not-password-protected' }, 400);
  }

  const body = await safeJson(c);
  if (!body || typeof body.password !== 'string') {
    return c.json({ error: 'password-required' }, 400);
  }
  const remember = body.remember !== false;

  const ok = await verifyPassword(body.password, doc.password_hash);
  if (!ok) return c.json({ error: 'wrong-password' }, 401);

  setSessionCookie(c, db, doc.uid, config.sessionTtlMs, remember);
  return c.body(null, 204);
}

async function logout(c: Context, deps: AppDeps) {
  const doc = loadDoc(deps.db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const token = parseCookie(c.req.raw.headers.get('cookie'), SESSION_COOKIE);
  if (token) deleteSession(deps.db, token);
  clearSessionCookie(c);
  return c.body(null, 204);
}

async function recoverCurrentPassword(c: Context, deps: AppDeps) {
  const doc = loadAccessDoc(deps.db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);
  if (doc.password_hash === null) {
    return c.json({ error: 'not-password-protected' }, 400);
  }

  const invite = requireAdminInvite(c, deps.db, doc.uid);
  if (!invite) return c.json({ error: 'forbidden' }, 403);
  if (!doc.password_recovery_ciphertext || !doc.password_recovery_iv) {
    return c.json({ error: 'password-unavailable' }, 409);
  }

  try {
    const password = decryptRecoverablePassword(doc, invite.token);
    c.header('Cache-Control', 'no-store');
    return c.json({ password });
  } catch {
    return c.json({ error: 'password-recovery-failed' }, 500);
  }
}

function setSessionCookie(
  c: Context,
  db: Database,
  docUid: string,
  ttlMs: number,
  persistent = true,
): void {
  const token = createSession(db, docUid, ttlMs, persistent);
  const maxAge = Math.floor(ttlMs / 1000);
  const persistencePart = persistent ? `; Max-Age=${maxAge}` : '';
  c.header(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${persistencePart}`,
  );
}

function clearSessionCookie(c: Context): void {
  c.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// --- Invites (admin only) --------------------------------------------

async function listInvites(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  const rows = db
    .prepare('SELECT * FROM invites WHERE doc_uid = ? ORDER BY created_at ASC')
    .all(doc.uid) as InviteRow[];
  const previous = previousNamesByInvite(db, doc.uid);
  return c.json({ invites: rows.map((row) => toInviteWire(row, previous.get(row.token))) });
}

async function createInvite(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);

  // Default 'named' for back-compat with old clients that always sent a
  // display_name. Generic is explicit opt-in.
  const rawKind = typeof body.kind === 'string' ? body.kind : 'named';
  if (!isInviteKind(rawKind)) return c.json({ error: 'invalid-kind' }, 400);
  if (rawKind === 'admin') {
    // Admin invites come only from upload + /admin/rotate. A second
    // admin row here would be undeletable (see deleteInvite).
    return c.json({ error: 'admin-invite-not-creatable' }, 400);
  }

  const role = asRole(body.role);
  if (!role) return c.json({ error: 'role-required' }, 400);
  // Never let the caller grant `admin` through this endpoint either —
  // defense in depth; asRole is a simple validator, not an authorizer.
  if (role === 'admin') return c.json({ error: 'admin-role-not-grantable' }, 400);

  const note = typeof body.note === 'string' ? body.note.slice(0, 200) : null;

  let displayName: string | null;
  if (rawKind === 'named') {
    displayName = asString(body.display_name);
    if (!displayName) return c.json({ error: 'display_name-required' }, 400);
  } else {
    // generic and group: visitors bring their own names; the invite's
    // display_name is irrelevant. Silently drop anything the caller sent.
    displayName = null;
  }

  const row = createInviteRow(db, {
    docUid: doc.uid,
    displayName,
    role,
    kind: rawKind,
    note,
    createdByName: decision.identity.displayName,
  });
  return c.json({ invite: toInviteWire(row) }, 201);
}

async function deleteInvite(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  const token = c.req.param('token');
  if (!token) return c.json({ error: 'not-found' }, 404);

  const row = db
    .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
    .get(token, doc.uid) as InviteRow | undefined;
  if (!row) return c.json({ error: 'not-found' }, 404);
  // Admin invites aren't revocable — the author keeps their ability to
  // come back to the doc. If admins ever become shareable between people,
  // removing that control must go through a dedicated "transfer admin"
  // flow rather than a plain delete.
  if (row.role === 'admin') {
    return c.json({ error: 'admin-invite-not-deletable' }, 403);
  }

  if (row.kind === 'group') {
    // "Revoke all": the group link and every personal link it handed out.
    // Turning it off (PATCH enabled=false) is the gentler action.
    db.transaction(() => revokeGroupLink(db, token))();
    return c.body(null, 204);
  }

  db.prepare('DELETE FROM invites WHERE token = ?').run(token);
  // Dropping the row only kills the URL. Anyone who already opened it holds
  // a claimed session that authorizes on its own.
  revokeInviteSessions(db, token);
  deleteNameHistory(db, token);
  return c.body(null, 204);
}

/**
 * Change an existing invite's role in place, so an admin can promote or
 * demote a collaborator without minting a new URL and chasing the recipient
 * with it.
 *
 * Both credentials minted from the invite have to move together: the token
 * (read live off the row by `authorize`) and any claimed session (which
 * snapshotted the old role).
 */
async function updateInvite(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);

  const token = c.req.param('token');
  if (!token) return c.json({ error: 'not-found' }, 404);

  const body = await safeJson(c);
  if (!body) return c.json({ error: 'invalid-body' }, 400);

  const enabled = typeof body.enabled === 'boolean' ? body.enabled : null;
  const role = body.role === undefined && enabled !== null ? null : asRole(body.role);
  if (role === null && enabled === null) return c.json({ error: 'role-required' }, 400);
  // Same two admin guards as createInvite: admin is never grantable through
  // a third-party invite, and the document's own admin row is not editable
  // here — demoting it would strand the document with no admin at all.
  if (role === 'admin') return c.json({ error: 'admin-role-not-grantable' }, 400);

  const row = db
    .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
    .get(token, doc.uid) as InviteRow | undefined;
  if (!row) return c.json({ error: 'not-found' }, 404);
  if (row.kind === 'admin') return c.json({ error: 'admin-invite-not-editable' }, 403);
  if (enabled !== null && row.kind !== 'group') {
    return c.json({ error: 'not-a-group-link' }, 400);
  }

  // Turning a group link off stops it minting; the personal links it
  // already handed out keep working. A group link's role applies to the
  // personal links it mints from now on, not to those it already did.
  let next = row;
  if (enabled !== null && enabled !== (row.disabled_at === null)) {
    const disabledAt = enabled ? null : Date.now();
    db.prepare('UPDATE invites SET disabled_at = ? WHERE token = ?').run(disabledAt, token);
    next = { ...next, disabled_at: disabledAt };
  }
  if (role !== null && row.role !== role) {
    setInviteRole(db, token, role);
    next = { ...next, role };
  }
  return c.json({ invite: toInviteWire(next) });
}

/**
 * Re-role an invite. Sessions claimed from it move with it, so an open
 * tab is re-roled without its holder doing anything. An agent key's
 * invite set apart from the key's role stops following the key.
 */
export function setInviteRole(db: Database, token: string, role: InviteRole): void {
  db.transaction(() => {
    db.prepare('UPDATE invites SET role = ? WHERE token = ?').run(role, token);
    db.prepare('UPDATE sessions SET invite_role = ? WHERE invite_token = ?').run(role, token);
    // COALESCE: a mapping whose key is gone has nothing to follow.
    db.prepare(
      `UPDATE keyring_agent_invites
          SET follows_key = COALESCE(? = (SELECT role FROM keyring_agents WHERE id = agent_id), 0)
        WHERE invite_token = ?`,
    ).run(role, token);
  })();
}

/**
 * Claim a named (or generic) invite: mint an invite session cookie so the
 * browser no longer needs the token in the URL. The invite row is kept so
 * the same user can claim again from a different browser. Admin invites and
 * password-protected docs are excluded — they use separate mechanisms.
 */
async function claimInvite(c: Context, deps: AppDeps, groupLinkLimiter: FixedWindowRateLimiter) {
  const { db, config } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const token = c.req.param('token');
  if (!token) return c.json({ error: 'not-found' }, 404);

  const invite = db
    .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
    .get(token, doc.uid) as InviteRow | undefined;

  // Before the password check below: a group link is how a visitor gets a
  // token at all, so it has to answer on password documents too.
  if (invite?.kind === 'group') return claimGroupLink(c, deps, doc, invite, groupLinkLimiter);

  // Password-protected docs: the password gate would reject an invite session
  // anyway, so claiming doesn't help. The invite-header flow still works.
  if (doc.password_hash !== null) {
    return c.json({ error: 'password-protected' }, 409);
  }

  if (!invite) return c.json({ error: 'not-found' }, 404);

  // Admin invites stay permanent and use rotate-on-leak, not claiming.
  if (invite.kind === 'admin') {
    return c.json({ error: 'admin-invite-not-claimable' }, 400);
  }

  // Mint an invite session. The invite row is NOT deleted so the user can
  // re-claim from another browser using the original URL.
  setInviteSessionCookie(c, deps, doc, invite);
  return c.json({ display_name: invite.display_name, role: invite.role }, 201);
}

function setInviteSessionCookie(c: Context, deps: AppDeps, doc: DocumentRow, invite: InviteRow) {
  const ttlMs = deps.config.namedInviteSessionTtlMs;
  const sessionToken = createSession(deps.db, doc.uid, ttlMs, true, {
    token: invite.token,
    display_name: invite.display_name,
    role: invite.role,
    kind: invite.kind,
  });
  const maxAge = Math.floor(ttlMs / 1000);
  c.header(
    'Set-Cookie',
    `${INVITE_SESSION_COOKIE}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`,
  );
}

/**
 * Opening a group link: hand back the token this browser should keep. That
 * is the one it already holds when that is at least as good — a personal
 * link from this same group link (so reopening the mail does not mint a
 * second one, and a demoted person stays demoted here), or any link of at
 * least the group link's role (so an admin opening their own group link
 * stays admin). Otherwise a fresh personal link.
 *
 * Reuse goes by the held token, never by client id: client ids are public
 * on every comment, so looking a personal link up by one would hand it to
 * anyone who sent that id.
 */
async function claimGroupLink(
  c: Context,
  deps: AppDeps,
  doc: DocumentRow,
  group: InviteRow,
  limiter: FixedWindowRateLimiter,
) {
  const { db, config } = deps;
  const headers = c.req.raw.headers;

  // The group link is no way around the password: `authorize` would refuse
  // the minted link without it, so minting one would only fill the list.
  if (doc.password_hash !== null) {
    const passwordSession = parseCookie(headers.get('cookie'), SESSION_COOKIE);
    if (!passwordSession || !checkSession(db, passwordSession, doc.uid)) {
      return c.json({ error: 'password-required' }, 401);
    }
  }

  const identity = readIdentity(headers);
  if (!identity) return c.json({ error: 'identity-required' }, 400);

  const body = (await safeJson(c)) ?? {};
  const heldToken = typeof body.held_token === 'string' ? body.held_token : null;
  // The invite session counts as held too: a browser that lost its stored
  // token still carries the cookie of the personal link it was given, and
  // minting again would list the same person twice.
  const sessionToken = parseCookie(headers.get('cookie'), INVITE_SESSION_COOKIE);
  const session = sessionToken ? readSession(db, sessionToken) : null;
  const sessionInvite = session?.doc_uid === doc.uid ? session.invite_token : null;
  for (const candidate of [heldToken, sessionInvite]) {
    if (!candidate) continue;
    const held = db
      .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
      .get(candidate, doc.uid) as InviteRow | null;
    if (
      held &&
      held.kind !== 'group' &&
      (held.source_token === group.token || roleAtLeast(held.role, group.role))
    ) {
      return c.json({ token: held.token, role: held.role, reused: true });
    }
  }

  // After reuse: someone reopening the mail still gets back in once the
  // link is off, as long as this browser kept their personal link.
  if (group.disabled_at !== null) return c.json({ error: 'group-link-off' }, 410);

  const who = clientKey(c, config.trustedProxyHops);
  const verdict = limiter.check(who);
  if (!verdict.allowed) {
    c.header('Retry-After', String(verdict.retryAfterSec));
    return c.json({ error: 'too-many-requests', retry_after: verdict.retryAfterSec }, 429);
  }

  const minted = db.transaction(() => {
    if (personalLinkCount(db, group.token) >= config.groupLinkMaxPeople) return null;
    return mintPersonalLink(db, group, {
      displayName: identity.displayName,
      setAt: readNameSetAt(headers),
    });
  })();
  if (!minted) return c.json({ error: 'group-link-full' }, 409);
  limiter.record(who);

  // Same session cookie an ordinary claim sets; on a password document the
  // password gate would refuse it anyway, so the header carries access.
  if (doc.password_hash === null) setInviteSessionCookie(c, deps, doc, minted);
  return c.json(
    {
      token: minted.token,
      role: minted.role,
      display_name: minted.display_name,
      name_provisional: minted.name_provisional === 1,
      reused: false,
    },
    201,
  );
}

/**
 * Revoke the current admin token, mint a fresh one, carry display_name +
 * role over. Response mirrors upload's `admin_invite` shape.
 */
async function rotateAdminInvite(c: Context, deps: AppDeps) {
  const { db } = deps;
  const doc = loadAccessDoc(db, c.req.param('uid'));
  if (!doc) return c.json({ error: 'not-found' }, 404);

  const decision = authorizeRequest(c, deps, doc);
  if (!decision.ok) return c.json({ error: decision.reason }, 401);
  if (decision.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
  if (!decision.identity) return c.json({ error: 'identity-required' }, 400);

  // `existing` is just a hint for carrying over display_name/note onto
  // the new row; the DELETE below wipes EVERY admin-kind row, not just
  // this one. That matters because a legacy DB migrated in from before
  // kind='admin' was introduced could have multiple admin-kind rows
  // (the pre-Step-3 POST /invites accepted role='admin' from the admin
  // UI, and migrateInvitesKind backfills kind from role). If we only
  // dropped one row here, rotate wouldn't reliably revoke a leaked
  // admin URL — which is the entire reason the button exists.
  const existing = db
    .prepare(`SELECT * FROM invites WHERE doc_uid = ? AND kind = 'admin' LIMIT 1`)
    .get(doc.uid) as InviteRow | undefined;
  const recoverablePassword =
    decision.invite &&
    doc.password_recovery_ciphertext &&
    doc.password_recovery_iv &&
    decision.invite.kind === 'admin'
      ? decryptRecoverablePassword(doc, decision.invite.token)
      : null;
  // Insert-then-delete so the doc is never admin-less between steps.
  const fresh = createInviteRow(db, {
    docUid: doc.uid,
    // Carry the admin's CURRENT identity forward so a local rename is
    // reflected in the rotated link immediately.
    displayName: decision.identity.displayName,
    role: 'admin',
    kind: 'admin',
    note: existing?.note ?? 'Author',
    createdByName: decision.identity.displayName,
  });
  if (recoverablePassword !== null) {
    const recovery = encryptRecoverablePassword(recoverablePassword, doc.uid, fresh.token);
    db.prepare(
      `UPDATE documents
          SET password_recovery_ciphertext = ?, password_recovery_iv = ?
        WHERE uid = ?`,
    ).run(recovery.ciphertext, recovery.iv, doc.uid);
  }
  db.prepare(`DELETE FROM invites WHERE doc_uid = ? AND kind = 'admin' AND token != ?`).run(
    doc.uid,
    fresh.token,
  );
  return c.json({
    admin_invite: {
      token: fresh.token,
      url: `/d/${doc.uid}/${fresh.token}`,
      display_name: fresh.display_name,
    },
  });
}

export function createInviteRow(
  db: Database,
  opts: {
    docUid: string;
    displayName: string | null;
    role: InviteRole;
    kind: InviteKind;
    note: string | null;
    createdByName: string;
  },
): InviteRow {
  const token = newInviteToken();
  const now = Date.now();
  db.prepare(
    `INSERT INTO invites
       (token, doc_uid, display_name, role, kind, note, created_at, created_by_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    opts.docUid,
    opts.displayName,
    opts.role,
    opts.kind,
    opts.note,
    now,
    opts.createdByName,
  );
  return db.prepare('SELECT * FROM invites WHERE token = ?').get(token) as InviteRow;
}

function toInviteWire(row: InviteRow, previousNames?: string[]): Record<string, unknown> {
  return {
    token: row.token,
    display_name: row.display_name,
    role: row.role,
    kind: row.kind,
    note: row.note,
    created_at: row.created_at,
    created_by_name: row.created_by_name,
    url: `/d/${row.doc_uid}/${row.token}`,
    source_token: row.source_token ?? null,
    name_provisional: row.name_provisional === 1,
    name_set_at: row.name_set_at ?? null,
    enabled: row.kind === 'group' ? row.disabled_at === null : null,
    last_used_at: row.last_used_at ?? null,
    previous_names: previousNames ?? [],
  };
}

// --- helpers ---------------------------------------------------------

type HistoryAction = 'upload' | 'update' | 'restore' | 'revert' | 'accept-proposal' | 'unknown';

interface AcceptedProposalHistoryRow {
  id: string;
  rationale: string | null;
  author_client_id: string;
  author_display_name: string;
  branch_ref: string | null;
  base_oid: string | null;
  base_block_start: number | null;
  base_block_end: number | null;
  deleted_at: number | null;
  accepted_oid: string | null;
  resolved_at: number | null;
  resolved_by_name: string | null;
}

async function toHistoryWire(
  db: Database,
  store: GitStore,
  doc: DocumentRow,
  entry: GitHistoryEntry,
  userNames: Map<string, string>,
): Promise<Record<string, unknown>> {
  const meta = parseHistoryMetadata(entry);
  const actorDisplayName = meta.clientId
    ? (userNames.get(meta.clientId) ?? fallbackHistoryAuthorName(entry.author.name, meta.clientId))
    : fallbackHistoryAuthorName(entry.author.name, null);
  let actor: { client_id: string | null; display_name: string | null } = {
    client_id: meta.clientId,
    display_name: actorDisplayName,
  };
  let timestamp = entry.timestamp;
  const accepted =
    meta.action === 'accept-proposal'
      ? await loadAcceptedProposalHistory(db, store, doc, entry.oid, userNames, meta.proposalId)
      : null;

  // An accept writes its own commit, but documents from older releases also
  // hold fast-forwarded ones: there the proposer's branch commit is the
  // accept, with their client id and the time they proposed. The row
  // records who accepted and when, but only for the commit it names.
  const decided = accepted?.row.accepted_oid === entry.oid ? accepted.row : null;
  if (decided?.resolved_at != null) timestamp = decided.resolved_at;
  const acceptedBy = decided?.resolved_by_name;
  // A commit carrying the proposer is right only if they accepted it
  // themselves; the row keeps the accepter's name but no client id.
  if (acceptedBy && meta.clientId === decided.author_client_id && acceptedBy !== actorDisplayName) {
    actor = { client_id: null, display_name: acceptedBy };
  } else if (
    !decided &&
    meta.action === 'accept-proposal' &&
    meta.proposalId &&
    (await store.isProposalCommit(doc, meta.proposalId, entry.oid))
  ) {
    // Undoing an accept clears the row, and with it the only record of who
    // made a fast-forwarded one. Naming the proposer would be a guess.
    actor = { client_id: null, display_name: null };
  }

  return {
    oid: entry.oid,
    action: meta.action,
    actor,
    timestamp,
    restored_from_oid: meta.restoredFromOid,
    reverted_oid: meta.revertedOid,
    proposal: accepted?.wire ?? null,
  };
}

function parseHistoryMetadata(entry: GitHistoryEntry): {
  action: HistoryAction;
  clientId: string | null;
  proposalId: string | null;
  restoredFromOid: string | null;
  revertedOid: string | null;
} {
  const firstLine = entry.message.split('\n', 1)[0]?.trim() ?? '';
  const action = parseHistoryAction(firstLine);
  const trailerClientId = readCommitTrailer(entry.message, 'X-Marginalia-Client-ID');
  const emailClientId = extractClientIdFromEmail(entry.author.email);
  const proposalId =
    readCommitTrailer(entry.message, 'X-Marginalia-Proposal-ID') ??
    extractHistorySubjectValue(firstLine, 'accept-proposal:');

  return {
    action,
    clientId: trailerClientId ?? emailClientId,
    proposalId,
    restoredFromOid: readCommitTrailer(entry.message, 'X-Marginalia-Restored-From'),
    revertedOid: readCommitTrailer(entry.message, 'X-Marginalia-Reverted-Oid'),
  };
}

function parseHistoryAction(firstLine: string): HistoryAction {
  if (firstLine.startsWith('upload:')) return 'upload';
  if (firstLine.startsWith('update:')) return 'update';
  if (firstLine.startsWith('restore:')) return 'restore';
  if (firstLine.startsWith('revert:')) return 'revert';
  if (firstLine.startsWith('accept-proposal:')) return 'accept-proposal';
  return 'unknown';
}

function readCommitTrailer(message: string, key: string): string | null {
  const needle = `${key}:`;
  for (const rawLine of message.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith(needle)) continue;
    const value = line.slice(needle.length).trim();
    return value.length > 0 ? value : null;
  }
  return null;
}

function extractHistorySubjectValue(firstLine: string, prefix: string): string | null {
  if (!firstLine.startsWith(prefix)) return null;
  const value = firstLine.slice(prefix.length).trim();
  return value.length > 0 ? value : null;
}

function extractClientIdFromEmail(email: string): string | null {
  const at = email.indexOf('@');
  if (at <= 0) return null;
  const local = email.slice(0, at).trim();
  return local.length > 0 ? local : null;
}

function fallbackHistoryAuthorName(authorName: string, clientId: string | null): string | null {
  const trimmed = authorName.trim();
  if (!trimmed) return null;
  if (clientId && trimmed === clientId) return null;
  return trimmed;
}

async function loadAcceptedProposalHistory(
  db: Database,
  store: GitStore,
  doc: DocumentRow,
  acceptedOid: string,
  userNames: Map<string, string>,
  proposalId: string | null,
): Promise<{ wire: Record<string, unknown>; row: AcceptedProposalHistoryRow } | null> {
  // Deliberately no `deleted_at` filter: the accept commit is part of
  // the document's history, so its attribution must survive deleting
  // the proposal thread. `deleted` only tells clients there is no live
  // thread to open.
  const select = `
    SELECT
      c.id,
      NULLIF(c.body, '') AS rationale,
      c.author_client_id,
      c.author_display_name,
      cep.branch_ref,
      cep.base_oid,
      cep.base_block_start,
      cep.base_block_end,
      c.deleted_at,
      cep.accepted_oid,
      c.resolved_at,
      c.resolved_by_name
    FROM comments c
    INNER JOIN comments_edit_proposals cep ON cep.comment_id = c.id
    WHERE c.doc_uid = ?
  `;
  const byId = proposalId
    ? (db.prepare(`${select} AND c.id = ? LIMIT 1`).get(doc.uid, proposalId) as
        | AcceptedProposalHistoryRow
        | null
        | undefined)
    : null;
  // Fall back to the accept commit's own oid when the trailer's id finds
  // nothing. Import regenerates comment ids but preserves object ids, so
  // for a document restored from a bundle this is the only link between
  // an `accept-proposal` commit and the proposal that produced it.
  const row =
    byId ??
    (db.prepare(`${select} AND cep.accepted_oid = ? LIMIT 1`).get(doc.uid, acceptedOid) as
      | AcceptedProposalHistoryRow
      | null
      | undefined);
  if (!row) return null;

  // Skip the git read when rationale is non-empty — summarize prefers
  // it and proposedText is only the fallback.
  const proposedText = row.rationale?.trim()
    ? null
    : await readProposedTextFromBranch(store, doc, row);
  return {
    wire: {
      id: row.id,
      author: {
        client_id: row.author_client_id,
        display_name: userNames.get(row.author_client_id) ?? row.author_display_name,
      },
      summary: summarizeProposalHistory(row.rationale, proposedText),
      deleted: row.deleted_at !== null,
    },
    row,
  };
}

async function readProposedTextFromBranch(
  store: GitStore,
  doc: DocumentRow,
  row: AcceptedProposalHistoryRow,
): Promise<string | null> {
  return (await readProposalContent(store, doc, row))?.proposed_text ?? null;
}

function summarizeProposalHistory(rationale: string | null, proposedText: string | null): string {
  const trimmed = rationale?.trim();
  if (trimmed) return clipHistoryText(trimmed, 160);
  if (!proposedText) return '(proposal)';
  const firstLine =
    proposedText
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? proposedText.trim();
  return clipHistoryText(firstLine || '(empty proposal)', 160);
}

function clipHistoryText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function loadDoc(db: Database, uid: string | undefined): DocumentRow | null {
  if (!uid) return null;
  const row = db.prepare('SELECT * FROM documents WHERE uid = ?').get(uid) as
    | DocumentRow
    | undefined;
  return row ?? null;
}

/**
 * The document that owns access for `uid` — see `accessDocument`. The
 * password and invite routes act on this one, so reaching them through a
 * folder document manages the folder rather than a list nothing reads.
 */
function loadAccessDoc(db: Database, uid: string | undefined): DocumentRow | null {
  const doc = loadDoc(db, uid);
  return doc ? accessDocument(db, doc) : null;
}

function authorizeRequest(c: Context, deps: AppDeps, doc: DocumentRow) {
  const cookie = c.req.raw.headers.get('cookie');
  const sessionToken = parseCookie(cookie, SESSION_COOKIE);
  const inviteSessionToken = parseCookie(cookie, INVITE_SESSION_COOKIE);
  // Deliberately not reading the invite-token cookie: it exists so `<img>`
  // can load bytes, and the assets router is the only place that honours
  // it. The document itself always costs a header or a claimed session.
  return authorize(deps.db, doc, c.req.raw.headers, sessionToken, inviteSessionToken);
}

function requireAdminInvite(c: Context, db: Database, docUid: string): InviteRow | null {
  const invite = readInvite(db, c.req.raw.headers, docUid);
  return isAdminInvite(invite) ? invite : null;
}

/** The admin link `token` of `docUid`, for one that arrives other than in the header. */
function adminInvite(db: Database, token: string, docUid: string): InviteRow | null {
  const invite = db
    .prepare('SELECT * FROM invites WHERE token = ? AND doc_uid = ?')
    .get(token, docUid) as InviteRow | null;
  return isAdminInvite(invite) ? invite : null;
}

function isAdminInvite(invite: InviteRow | null): invite is InviteRow {
  return invite?.kind === 'admin' && invite.role === 'admin';
}

/**
 * Every way into `docUid` that is its own: invites (and the upload URLs
 * minted through them), personal-link name history, password and invite
 * sessions, agent-key invites. A document that is deleted or joins a
 * folder loses all of them, and new per-document access belongs here.
 */
function dropOwnAccess(db: Database, docUid: string): void {
  db.prepare('DELETE FROM invites WHERE doc_uid = ?').run(docUid);
  deleteDocNameHistory(db, docUid);
  db.prepare('DELETE FROM sessions WHERE doc_uid = ?').run(docUid);
  db.prepare('DELETE FROM keyring_agent_invites WHERE gate_uid = ?').run(docUid);
}

async function safeJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const v = await c.req.json();
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, 80) : null;
}

function asRole(v: unknown): InviteRole | null {
  return isInviteRole(v) ? v : null;
}

function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) {
    const byte = bytes[i];
    if (byte === undefined) continue;
    out += alphabet[byte % alphabet.length];
    if (i % 4 === 3 && i < 15) out += '-';
  }
  return out;
}

function encryptRecoverablePassword(
  plain: string,
  docUid: string,
  adminToken: string,
): { ciphertext: string; iv: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', passwordRecoveryKey(docUid, adminToken), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const payload = Buffer.concat([encrypted, cipher.getAuthTag()]);
  return {
    ciphertext: payload.toString('base64'),
    iv: iv.toString('base64'),
  };
}

function decryptRecoverablePassword(doc: DocumentRow, adminToken: string): string {
  if (!doc.password_recovery_ciphertext || !doc.password_recovery_iv) {
    throw new Error('password-unavailable');
  }
  const payload = Buffer.from(doc.password_recovery_ciphertext, 'base64');
  if (payload.length < 17) throw new Error('password-recovery-payload-too-short');
  const iv = Buffer.from(doc.password_recovery_iv, 'base64');
  const ciphertext = payload.subarray(0, -16);
  const authTag = payload.subarray(-16);
  const decipher = createDecipheriv('aes-256-gcm', passwordRecoveryKey(doc.uid, adminToken), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function passwordRecoveryKey(docUid: string, adminToken: string): Buffer {
  return createHash('sha256')
    .update('marginalia-password-recovery\0')
    .update(docUid)
    .update('\0')
    .update(adminToken)
    .digest();
}
