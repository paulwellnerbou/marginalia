import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  uid                  TEXT PRIMARY KEY,
  -- Per-doc git repo location, relative to <dataDir>/repos. Always equals
  -- the uid for now (one doc → one repo). Stored as a column so we have
  -- an obvious place to override later if we ever need it.
  repo_dir             TEXT NOT NULL DEFAULT '',
  name                 TEXT,              -- human-friendly doc name; NULL → derive from content
  password_hash        TEXT,
  password_recovery_ciphertext TEXT,
  password_recovery_iv TEXT,
  -- DEPRECATED. Unread by authorize(), unwritten by new requests; kept so
  -- old bundles round-trip. Drop in a later migration.
  editable_by_anyone   INTEGER NOT NULL DEFAULT 0,
  -- 1 → drop the anonymous-reader fallback in authorize(): holding the
  -- document URL grants nothing, an invite token (header or claimed
  -- session) is required even to read. Independent of password_hash;
  -- when both are set a visitor needs to clear both gates.
  -- New documents are created with 1; the column default stays 0 so it
  -- matches the migration below, which must not close existing docs.
  invite_only          INTEGER NOT NULL DEFAULT 0,
  default_theme        TEXT NOT NULL DEFAULT 'default',
  -- Accent color (#rrggbb) every reader sees unless they pick their own;
  -- NULL keeps the theme's. Shades derive from it (themes/src/accent.ts).
  default_accent       TEXT,
  -- 'markdown' | 'asciidoc' | 'html'. Legacy rows without a format are treated
  -- as markdown by the route layer (their path column already ends
  -- in ".md").
  format               TEXT NOT NULL DEFAULT 'markdown',
  -- Mermaid renderer for DOCX/PDF exports: 'mmdr' (native Rust, fast,
  -- lower fidelity) | 'chromium' (real mermaid.js, slower, pixel-
  -- identical to viewer). NULL means "use server default" (env
  -- MARGINALIA_MERMAID_RENDERER_DEFAULT, falling back to 'mmdr').
  -- Does NOT affect the viewer — that always uses mermaid.js.
  mermaid_renderer     TEXT,
  -- ref_name of the document_assets row holding the book cover, or NULL.
  -- A pointer rather than a hard-coded name so the cover keeps whatever
  -- extension its format needs (the served Content-Type is derived from
  -- it) and stays findable when a replacement changes that extension.
  -- The ref is an ordinary name, so a source image called cover.png and
  -- the cover are the same asset — uploading one replaces the other.
  cover_ref            TEXT,
  -- uid of the folder's main document, or NULL for a standalone document
  -- and for a main document itself. One level only: it always names a row
  -- whose own folder_uid is NULL. A folder document has no access of its
  -- own — authorize() decides it against the main document's password,
  -- invite_only flag, invites and sessions, so the main's links open the
  -- whole folder. This row's password_hash and invite_only are inert.
  folder_uid           TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
  token            TEXT PRIMARY KEY,
  doc_uid          TEXT NOT NULL,
  -- NULL only for kind='generic'. Enforced in the route layer, not as
  -- CHECK (bun:sqlite doesn't surface CHECK errors cleanly).
  display_name     TEXT,
  role             TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'named',  -- 'admin' | 'generic' | 'named' | 'group'
  note             TEXT,
  created_at       INTEGER NOT NULL,
  created_by_name  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invites_doc ON invites(doc_uid);

-- Every name a personal link (a named invite minted from a group link)
-- has carried, its generated placeholder included, so an admin can see a
-- sudden rename to someone else's name. set_at is when the person chose
-- it; NULL for the placeholder.
CREATE TABLE IF NOT EXISTS invite_names (
  invite_token  TEXT NOT NULL,
  doc_uid       TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  set_at        INTEGER,
  recorded_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_names_token ON invite_names(invite_token);
CREATE INDEX IF NOT EXISTS idx_invite_names_doc ON invite_names(doc_uid);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  doc_uid    TEXT NOT NULL,
  persistent INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_doc ON sessions(doc_uid);

CREATE TABLE IF NOT EXISTS comments (
  id                    TEXT PRIMARY KEY,
  doc_uid               TEXT NOT NULL,
  parent_id             TEXT,
  parent_proposal_id    TEXT,            -- reply to an edit proposal; mutually exclusive with parent_id + anchor
  anchor_block_id       TEXT,
  anchor_end_block_id   TEXT,            -- multi-block proposal: id of the last block in the span; NULL for single-block
  anchor_quote          TEXT,
  anchor_prefix         TEXT,
  anchor_suffix         TEXT,
  anchor_start_offset   INTEGER,
  anchor_end_offset     INTEGER,
  anchor_heading_path   TEXT,            -- JSON array of enclosing heading texts
  anchor_section_index  INTEGER,         -- position within the innermost section
  anchor_section_index_path TEXT,        -- JSON int array; per-level section indices
  author_client_id      TEXT NOT NULL,
  author_display_name   TEXT NOT NULL,
  body                  TEXT NOT NULL,
  -- 1 -> this comment is private to its author. If a root comment is hidden,
  -- the entire thread becomes private to the root author.
  is_hidden             INTEGER NOT NULL DEFAULT 0,
  -- 1 -> this root is a bookmark: a passage its author marked. Its body is
  -- an optional label. Private (hidden) unless its author shared it.
  is_bookmark           INTEGER NOT NULL DEFAULT 0,
  link_status           TEXT NOT NULL DEFAULT 'linked',
  resolved_at           INTEGER,
  resolved_by_name      TEXT,
  -- 1 -> resolved by accepting a proposal that answers this comment, not
  -- by a person; reopening a proposal that answers it reopens it.
  resolved_by_accept    INTEGER NOT NULL DEFAULT 0,
  -- Last time a person changed the text or visibility, and who. Unlike
  -- updated_at, which re-anchoring, renames and resolving also bump.
  edited_at             INTEGER,
  edited_by_name        TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  deleted_at            INTEGER
);

CREATE INDEX IF NOT EXISTS idx_comments_doc ON comments(doc_uid);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id);

CREATE TABLE IF NOT EXISTS comments_edit_proposals (
  comment_id             TEXT PRIMARY KEY,
  status                 TEXT NOT NULL DEFAULT 'open',
  accepted_oid           TEXT,
  -- branch_ref points at one commit on top of base_oid that holds the
  -- full proposed source. base_block_{start,end} are character offsets
  -- (UTF-16 indices into the JS string, matching unist position.offset)
  -- into base_oid's source — the range the branch replaces. Used for
  -- diff rendering regardless of whether the proposal is still open.
  -- Nullable: backfilled.
  branch_ref             TEXT,
  base_oid               TEXT,
  base_block_start       INTEGER,
  base_block_end         INTEGER
);

-- Root comment threads a proposal was written to answer. Its own table
-- rather than a column on either side: one comment can accumulate
-- several proposals (a rejected first attempt and its replacement both
-- point back at the same request), and one proposal can answer several
-- comments, because an edit that rewrites a paragraph settles every
-- request made about it.
CREATE TABLE IF NOT EXISTS comments_edit_proposal_answers (
  proposal_comment_id   TEXT NOT NULL,
  answered_comment_id   TEXT NOT NULL,
  PRIMARY KEY (proposal_comment_id, answered_comment_id)
);

CREATE INDEX IF NOT EXISTS idx_proposal_answers_answered
  ON comments_edit_proposal_answers(answered_comment_id);

CREATE TABLE IF NOT EXISTS comment_mentions (
  doc_uid               TEXT NOT NULL,
  comment_id            TEXT NOT NULL,
  target_display_name   TEXT NOT NULL,
  created_at            INTEGER NOT NULL,
  delivered_at          INTEGER,
  UNIQUE(comment_id, target_display_name)
);

CREATE INDEX IF NOT EXISTS idx_comment_mentions_pending
  ON comment_mentions(doc_uid, target_display_name, delivered_at);

-- Emoji reactions on comments and replies. One row per
-- (comment, viewer client_id, emoji): a user can react with several
-- different emojis to the same comment but never twice with the same
-- emoji. The author_display_name is the reactor's name at react time
-- (snapshot, not joined) — used only for hover tooltips, so a later
-- rename is acceptable drift.
CREATE TABLE IF NOT EXISTS comment_reactions (
  doc_uid              TEXT NOT NULL,
  comment_id           TEXT NOT NULL,
  emoji                TEXT NOT NULL,
  author_client_id     TEXT NOT NULL,
  author_display_name  TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  -- doc_uid leads the PK so the uniqueness scope matches every read +
  -- write on this table (all of them filter by doc_uid). Without it,
  -- a hypothetical comment-id collision across documents would clash
  -- on the PK even though the rows belong to unrelated docs.
  PRIMARY KEY (doc_uid, comment_id, author_client_id, emoji)
);

-- Covers loadCommentReactionsWire's hot read. The query's
-- ORDER BY (comment_id, created_at) matches this index column-for-
-- column, so SQLite can satisfy filter + sort straight from the
-- index without a temp sort step. (Sorting by created_at alone
-- across multiple comment_ids would NOT line up — the index sorts
-- created_at per-comment, not globally.) Also serves any future
-- "all reactions for one comment" lookup, so we don't keep
-- separate single-column indexes around.
CREATE INDEX IF NOT EXISTS idx_comment_reactions_doc_comment_created
  ON comment_reactions(doc_uid, comment_id, created_at);

-- A reader's bookmark on a thread — the toggle on a thread card, as
-- opposed to a passage bookmark, which is a thread of its own
-- (comments.is_bookmark). Keyed by client_id, the identity paired devices
-- share, so it follows the reader rather than the browser that set it.
-- Private: nothing but the owner's own thread reads ever return it.
-- Rows for a deleted thread stay put and are filtered out on read.
CREATE TABLE IF NOT EXISTS thread_bookmarks (
  doc_uid     TEXT NOT NULL,
  client_id   TEXT NOT NULL,
  thread_id   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (doc_uid, client_id, thread_id)
);

-- Per-document user registry. authorize() upserts on every request; a
-- display_name change for the same (doc_uid, client_id) fans out to
-- comments.author_display_name and comment_mentions.target_display_name
-- (the latter only when the old name is unambiguous in this doc).
CREATE TABLE IF NOT EXISTS doc_users (
  doc_uid        TEXT NOT NULL,
  client_id      TEXT NOT NULL,
  display_name   TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  PRIMARY KEY (doc_uid, client_id)
);

CREATE INDEX IF NOT EXISTS idx_doc_users_name
  ON doc_users(doc_uid, display_name);

-- Content-addressed blob metadata. One row per unique sha256; reused
-- across documents via document_assets. Rows are GC'd inline (see
-- gcAssetIfOrphan in routes/assets.ts) when the last document_assets
-- reference is detached — by explicit delete, replace-upload with
-- different bytes, or document deletion cascade.
CREATE TABLE IF NOT EXISTS assets (
  id          TEXT PRIMARY KEY,       -- hex sha256 of the bytes
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Per-document attachment. ref_name is the string used to reference
-- the asset in source (e.g. "diagram.png", "intro.adoc"); the renderer
-- rewrites img src to the proxy URL when a row exists here. kind
-- mirrors the source usage ('image' | 'include' | 'attachment'); the
-- upload endpoint infers it from the mime type and the caller's hint.
CREATE TABLE IF NOT EXISTS document_assets (
  doc_uid     TEXT NOT NULL,
  ref_name    TEXT NOT NULL,
  asset_id    TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'image',
  -- Content-Type served to browsers when this specific attachment is
  -- fetched. Derived server-side from the ref_name extension on upload
  -- (never from client-supplied file.type). Per-junction so two docs
  -- referencing the same bytes under different extensions each get
  -- their own Content-Type -- avoids a shared mime column in the
  -- assets table where the first uploader would otherwise control the
  -- type for every later attachment of the same sha256.
  mime        TEXT NOT NULL DEFAULT 'application/octet-stream',
  created_at  INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  PRIMARY KEY (doc_uid, ref_name)
);

CREATE INDEX IF NOT EXISTS idx_document_assets_asset ON document_assets(asset_id);

-- A keyring is one person's set of document credentials, so the same
-- person's several devices can share it. Deliberately NOT an
-- authorization mechanism: authorize() never reads these tables, and a
-- keyring token grants no access to any document on its own. It is a
-- synchronised store of the invite tokens a device already holds — the
-- same capability URLs, kept in one place instead of one browser's
-- localStorage.
--
-- client_id is carried here too, which is the part that makes paired
-- devices one *person* rather than one bookmark list: they upsert the
-- same doc_users row, so comment ownership and @mentions line up. The
-- keyring is authoritative for display_name; a device adopts it on pull
-- rather than pushing its own, or two devices would fight through
-- propagateRename.
--
-- updated_at doubles as the liveness signal: a pull refreshes it (at
-- most daily), and rings idle past keyringIdleTtlMs are swept from the
-- create path, so a ring's copies of someone's invite tokens don't
-- outlive the last device that wanted them.
CREATE TABLE IF NOT EXISTS keyrings (
  token         TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  -- What the person calls this ring ("Acme"), when they keep several.
  label         TEXT
);

-- The sweep's only predicate, and this table grows until swept — unlike
-- keyring_pairings, which createPairing bounds at one row per ring.
CREATE INDEX IF NOT EXISTS idx_keyrings_updated_at ON keyrings(updated_at);

-- One row per document a keyring knows about. invite_token is whatever
-- capability that person holds for the doc — admin, editor, reader; the
-- keyring neither inspects nor upgrades it. Deleting a document sweeps
-- its rows from every ring, but reads still join documents and drop the
-- misses rather than trusting this table alone: rings written before
-- that sweep existed can still name documents that are long gone.
CREATE TABLE IF NOT EXISTS keyring_docs (
  keyring_token TEXT NOT NULL,
  doc_uid       TEXT NOT NULL,
  invite_token  TEXT NOT NULL,
  -- The pushing device's derived title, refreshed on each visit. Held
  -- here because the server's own documents.name is often NULL and the
  -- real title comes from frontmatter or the first heading — deriving it
  -- server-side would mean reading and rendering every document in the
  -- keyring on every pull.
  title         TEXT,
  added_at      INTEGER NOT NULL,
  PRIMARY KEY (keyring_token, doc_uid)
);
CREATE INDEX IF NOT EXISTS idx_keyring_docs_invite ON keyring_docs(invite_token);

-- A document's summary and about text as plain text, for the keyring
-- listing to search. They live in the source, and reading every source on
-- every pull is what this saves: a row is reused while source_stamp (the
-- working file's mtime and size) still matches.
CREATE TABLE IF NOT EXISTS doc_meta_text (
  doc_uid       TEXT PRIMARY KEY,
  source_stamp  TEXT NOT NULL,
  summary       TEXT,
  about         TEXT
);

-- Single-use URLs for uploading one asset under a set name, for an agent
-- that holds the file on disk and cannot pass it through a tool call.
-- Minted by an editor or admin; the URL itself is the capability, so
-- only its hash is kept. A URL dies with the invite that minted it, and
-- with the agent key behind the request, so revoking either revokes it.
CREATE TABLE IF NOT EXISTS asset_upload_tickets (
  token_hash   TEXT PRIMARY KEY,
  doc_uid      TEXT NOT NULL,
  ref_name     TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  invite_token TEXT,
  agent_id     TEXT,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_upload_tickets_doc ON asset_upload_tickets(doc_uid);

-- Single-use URLs for replacing a document's source with a file, the
-- same capability shape as asset_upload_tickets. Bound to the source as
-- it was at minting (base_hash), so a whole-file upload can never
-- silently overwrite an edit made in between.
CREATE TABLE IF NOT EXISTS source_upload_tickets (
  token_hash     TEXT PRIMARY KEY,
  doc_uid        TEXT NOT NULL,
  base_hash      TEXT NOT NULL,
  commit_message TEXT,
  client_id      TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  invite_token   TEXT,
  agent_id       TEXT,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_source_upload_tickets_doc ON source_upload_tickets(doc_uid);

-- Short-lived single-use handoff for adding a device. The keyring token
-- itself is a standing credential for every document in it, so it is
-- never the thing shown on screen or encoded in a QR code — a code that
-- expires in minutes is. Redeeming deletes the row.
CREATE TABLE IF NOT EXISTS keyring_pairings (
  code          TEXT PRIMARY KEY,
  keyring_token TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_keyring_pairings_token
  ON keyring_pairings(keyring_token);

-- A revocable credential that lets an MCP agent work across a keyring
-- without holding the keyring token. Only the SHA-256 of the key is kept:
-- it is shown once at creation and never again. role is what the agent
-- gets on a document unless one was set there; display_name is what it
-- signs as.
CREATE TABLE IF NOT EXISTS keyring_agents (
  id            TEXT PRIMARY KEY,
  key_hash      TEXT NOT NULL UNIQUE,
  keyring_token TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_keyring_agents_ring ON keyring_agents(keyring_token);

-- The ordinary named invite minted for an agent on one access gate (a
-- folder's main document, or a standalone one). Revoking the agent deletes
-- these invites, which is what actually cuts its access. follows_key is
-- 0 once the invite was given a role other than the key's, which then
-- stays when the key is re-roled.
CREATE TABLE IF NOT EXISTS keyring_agent_invites (
  agent_id      TEXT NOT NULL,
  gate_uid      TEXT NOT NULL,
  invite_token  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  follows_key   INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (agent_id, gate_uid)
);

CREATE INDEX IF NOT EXISTS idx_keyring_agent_invites_gate ON keyring_agent_invites(gate_uid);
`;

/** Document source flavours persisted in `documents.format`. */
export type DocumentFormat = 'markdown' | 'asciidoc' | 'html';

export const DOCUMENT_FORMATS: readonly DocumentFormat[] = [
  'markdown',
  'asciidoc',
  'html',
] as const;

export function isDocumentFormat(v: unknown): v is DocumentFormat {
  return typeof v === 'string' && (DOCUMENT_FORMATS as readonly string[]).includes(v);
}

export interface DocumentRow {
  uid: string;
  /** Per-doc repo subpath under `<dataDir>/repos`. Equals `uid`. */
  repo_dir: string;
  name: string | null;
  password_hash: string | null;
  password_recovery_ciphertext: string | null;
  password_recovery_iv: string | null;
  editable_by_anyone: number;
  /** 1 → only invite holders may read; see the schema comment. */
  invite_only: number;
  default_theme: string;
  /** `#rrggbb`, or null for the theme's own accent. */
  default_accent: string | null;
  format: DocumentFormat;
  /**
   * Per-document override of the mermaid renderer used for DOCX/PDF
   * exports. NULL → use server default (env
   * `MARGINALIA_MERMAID_RENDERER_DEFAULT`, falling back to `'mmdr'`).
   * Does not affect the viewer.
   */
  mermaid_renderer: MermaidRenderer | null;
  /** `document_assets.ref_name` of this document's cover image, or NULL. */
  cover_ref: string | null;
  /** The folder's main document; see the schema comment. */
  folder_uid: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Renderer used to rasterize mermaid blocks for DOCX/PDF exports.
 *
 *   'mmdr'     — native Rust subprocess (fast, lower fidelity)
 *   'chromium' — real mermaid.js inside headless Chromium (slow,
 *                pixel-identical to the viewer)
 *
 * The viewer is unaffected by this choice.
 */
export type MermaidRenderer = 'mmdr' | 'chromium';

export const MERMAID_RENDERERS: readonly MermaidRenderer[] = ['mmdr', 'chromium'] as const;

export function isMermaidRenderer(v: unknown): v is MermaidRenderer {
  return typeof v === 'string' && (MERMAID_RENDERERS as readonly string[]).includes(v);
}

/**
 * Per-document role hierarchy (highest → lowest privilege):
 *
 *   admin        — full control: edit, comment, propose, invite, rename, delete.
 *   editor       — edit + comment + propose + read.
 *   collaborator — comment + propose edits + read.
 *   reader       — read only, cannot comment or propose.
 *
 * Legacy `commentor` rows are migrated to `collaborator` in openDatabase().
 */
export type InviteRole = 'admin' | 'editor' | 'collaborator' | 'reader';

export const INVITE_ROLES: readonly InviteRole[] = [
  'admin',
  'editor',
  'collaborator',
  'reader',
] as const;

export function isInviteRole(v: unknown): v is InviteRole {
  return typeof v === 'string' && (INVITE_ROLES as readonly string[]).includes(v);
}

/**
 *   admin   — always-valid, rotatable, never shared. One per document.
 *   named   — seeds display_name + role on first visit.
 *   generic — role only; visitor keeps (or picks) their own name.
 *   group   — grants nothing itself; opening it mints a personal named
 *             invite per visitor (see group-links.ts).
 */
export type InviteKind = 'admin' | 'named' | 'generic' | 'group';

export const INVITE_KINDS: readonly InviteKind[] = ['admin', 'named', 'generic', 'group'] as const;

export function isInviteKind(v: unknown): v is InviteKind {
  return typeof v === 'string' && (INVITE_KINDS as readonly string[]).includes(v);
}

export interface InviteRow {
  token: string;
  doc_uid: string;
  display_name: string | null;
  role: InviteRole;
  kind: InviteKind;
  note: string | null;
  created_at: number;
  created_by_name: string;
  /** Personal link: the group link that minted it. */
  source_token: string | null;
  name_provisional: number;
  name_set_at: number | null;
  /** Group link only: turned off at this time. */
  disabled_at: number | null;
  last_used_at: number | null;
}

export interface SessionRow {
  token: string;
  doc_uid: string;
  persistent: number;
  expires_at: number;
  /** Non-null only for invite sessions created by POST /invites/:token/claim. */
  invite_display_name: string | null;
  invite_role: string | null;
  invite_kind: string | null;
  /** Invite this session was claimed from; null for password sessions. */
  invite_token: string | null;
}

export interface KeyringRow {
  token: string;
  client_id: string;
  display_name: string;
  display_name_set_at: number | null;
  created_at: number;
  updated_at: number;
  label: string | null;
}

export interface KeyringDocRow {
  keyring_token: string;
  doc_uid: string;
  invite_token: string;
  title: string | null;
  added_at: number;
  tags: string | null;
  group_name: string | null;
}

export interface KeyringAgentRow {
  id: string;
  key_hash: string;
  keyring_token: string;
  display_name: string;
  role: InviteRole;
  created_at: number;
  last_used_at: number | null;
}

export interface KeyringPairingRow {
  code: string;
  keyring_token: string;
  created_at: number;
  expires_at: number;
}

export type CommentLinkStatus = 'linked' | 'low-confidence' | 'conflict' | 'orphaned';

export interface CommentRow {
  id: string;
  doc_uid: string;
  parent_id: string | null;
  parent_proposal_id: string | null;
  anchor_block_id: string | null;
  anchor_end_block_id: string | null;
  anchor_quote: string | null;
  anchor_prefix: string | null;
  anchor_suffix: string | null;
  anchor_start_offset: number | null;
  anchor_end_offset: number | null;
  anchor_heading_path: string | null;
  anchor_section_index: number | null;
  anchor_section_index_path: string | null;
  author_client_id: string;
  author_display_name: string;
  body: string;
  /** 1 when this root thread is visible only to its author. */
  is_hidden: number;
  /** 1 when this root is a bookmark rather than a comment — see the schema. */
  is_bookmark: number;
  link_status: CommentLinkStatus;
  resolved_at: number | null;
  resolved_by_name: string | null;
  /** 1 when an accept resolved this comment rather than a person — see the schema. */
  resolved_by_accept: number;
  /** Set only by a person's edit — see the schema. */
  edited_at: number | null;
  edited_by_name: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface CommentMentionRow {
  doc_uid: string;
  comment_id: string;
  target_display_name: string;
  created_at: number;
  delivered_at: number | null;
}

export interface CommentReactionRow {
  doc_uid: string;
  comment_id: string;
  emoji: string;
  author_client_id: string;
  author_display_name: string;
  created_at: number;
}

export interface DocUserRow {
  doc_uid: string;
  client_id: string;
  display_name: string;
  first_seen_at: number;
  last_seen_at: number;
}

export type AssetKind = 'image' | 'include' | 'attachment';

export const ASSET_KINDS: readonly AssetKind[] = ['image', 'include', 'attachment'] as const;

export function isAssetKind(v: unknown): v is AssetKind {
  return typeof v === 'string' && (ASSET_KINDS as readonly string[]).includes(v);
}

export interface AssetRow {
  id: string;
  mime: string;
  size: number;
  created_at: number;
}

export interface DocumentAssetRow {
  doc_uid: string;
  ref_name: string;
  asset_id: string;
  kind: AssetKind;
  mime: string;
  created_at: number;
  created_by: string;
}

export type EditProposalStatus = 'open' | 'accepted' | 'rejected';

export interface EditProposalRow {
  comment_id: string;
  status: EditProposalStatus;
  accepted_oid: string | null;
  branch_ref: string | null;
  base_oid: string | null;
  base_block_start: number | null;
  base_block_end: number | null;
}

export interface EditProposalThreadRow extends CommentRow {
  id: string;
  proposal_status: EditProposalStatus;
  accepted_oid: string | null;
  branch_ref: string | null;
  base_oid: string | null;
  base_block_start: number | null;
  base_block_end: number | null;
  is_whole_document: number;
  /** JSON array from `PROPOSAL_ANSWERS_JSON_SQL`; read via `parseAnswerIds`. */
  answers_comment_ids: string | null;
  decided_at: number | null;
  decided_by_name: string | null;
}

/**
 * The answered-thread ids of a proposal, as a scalar SELECT column, so
 * every proposal row shape carries its links without a second query.
 * Assumes the surrounding query aliases `comments` as `c`. Ordered by
 * the answered comment's age, matching how the reverse index orders
 * the proposals answering one comment; `rowid` breaks the tie between
 * comments written in the same millisecond, which their ids would
 * decide at random.
 */
export const PROPOSAL_ANSWERS_JSON_SQL = `
  (SELECT json_group_array(answered)
     FROM (SELECT a.answered_comment_id AS answered
             FROM comments_edit_proposal_answers a
             JOIN comments ac ON ac.id = a.answered_comment_id
            WHERE a.proposal_comment_id = c.id
            ORDER BY ac.created_at ASC, ac.rowid ASC)) AS answers_comment_ids`;

export function parseAnswerIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function openDatabase(path: string): Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  renameColumn(db, 'comments', 'status', 'link_status');
  ensureColumn(db, 'documents', 'name', 'TEXT');
  ensureColumn(db, 'comments', 'anchor_heading_path', 'TEXT');
  ensureColumn(db, 'comments', 'anchor_section_index', 'INTEGER');
  ensureColumn(db, 'comments', 'anchor_section_index_path', 'TEXT');
  ensureColumn(db, 'comments', 'parent_proposal_id', 'TEXT');
  ensureColumn(db, 'comments', 'anchor_end_block_id', 'TEXT');
  ensureColumn(db, 'comments', 'is_hidden', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'comments', 'is_bookmark', 'INTEGER NOT NULL DEFAULT 0');
  // No record exists for comments resolved before this column: they count
  // as resolved by hand, so a reopen leaves them as they are.
  ensureColumn(db, 'comments', 'resolved_by_accept', 'INTEGER NOT NULL DEFAULT 0');
  // Edits made before these columns left no record, so those comments
  // read as never edited.
  ensureColumn(db, 'comments', 'edited_at', 'INTEGER');
  ensureColumn(db, 'comments', 'edited_by_name', 'TEXT');
  ensureColumn(db, 'documents', 'format', "TEXT NOT NULL DEFAULT 'markdown'");
  ensureColumn(db, 'documents', 'password_recovery_ciphertext', 'TEXT');
  ensureColumn(db, 'documents', 'password_recovery_iv', 'TEXT');
  ensureColumn(db, 'documents', 'mermaid_renderer', 'TEXT');
  ensureColumn(db, 'documents', 'cover_ref', 'TEXT');
  ensureColumn(db, 'documents', 'default_accent', 'TEXT');
  ensureColumn(db, 'documents', 'folder_uid', 'TEXT');
  // After the column, for the same reason as idx_sessions_invite below.
  db.exec('CREATE INDEX IF NOT EXISTS idx_documents_folder ON documents(folder_uid)');
  // Existing docs keep their current reach — defaulting to 1 would lock
  // readers out of every document on upgrade.
  ensureColumn(db, 'documents', 'invite_only', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'comments_edit_proposals', 'accepted_oid', 'TEXT');
  ensureColumn(db, 'comments_edit_proposals', 'branch_ref', 'TEXT');
  ensureColumn(db, 'comments_edit_proposals', 'base_oid', 'TEXT');
  ensureColumn(db, 'comments_edit_proposals', 'base_block_start', 'INTEGER');
  ensureColumn(db, 'comments_edit_proposals', 'base_block_end', 'INTEGER');
  ensureColumn(db, 'comments_edit_proposals', 'is_whole_document', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'persistent', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'sessions', 'invite_display_name', 'TEXT');
  ensureColumn(db, 'sessions', 'invite_role', 'TEXT');
  ensureColumn(db, 'sessions', 'invite_kind', 'TEXT');
  // Back-link to the invite a session was claimed from, so revoking that
  // invite can reach the sessions it already minted. Without it a claimed
  // session outlives its own invite (the role is snapshotted at claim time
  // and never re-checked), which made DELETE /invites/:token a URL-only
  // revoke. NULL for password sessions.
  const inviteBackLinkAdded = ensureColumn(db, 'sessions', 'invite_token', 'TEXT');
  // Not in SCHEMA: on an upgraded DB the CREATE TABLE above is a no-op,
  // so the index has to come after the column is guaranteed to exist.
  db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_invite ON sessions(invite_token)');
  if (inviteBackLinkAdded) {
    // Invite sessions claimed before the back-link existed cannot be tied to
    // the invite they came from, so a revoke could never reach them. Drop
    // them here rather than leave them un-revocable for the rest of their
    // 90 days: the holder re-claims from a link that still works, and every
    // session from this point on is revocable exactly.
    db.exec(`DELETE FROM sessions WHERE invite_role IS NOT NULL AND invite_token IS NULL`);
  }
  // One transaction: the column's presence is what marks the backfill done.
  db.transaction(() => {
    if (!ensureColumn(db, 'keyring_agent_invites', 'follows_key', 'INTEGER NOT NULL DEFAULT 1')) {
      return;
    }
    // Keys could not be re-roled yet, so an invite at another role was set
    // in the access panel on purpose.
    db.exec(
      `UPDATE keyring_agent_invites SET follows_key = 0
        WHERE EXISTS (
          SELECT 1 FROM invites i JOIN keyring_agents a ON a.id = keyring_agent_invites.agent_id
           WHERE i.token = keyring_agent_invites.invite_token AND i.role <> a.role)`,
    );
  })();
  ensureColumn(db, 'keyrings', 'label', 'TEXT');
  // JSON array of the person's tags for the document in this ring; NULL for none.
  ensureColumn(db, 'keyring_docs', 'tags', 'TEXT');
  // The one group the person filed the document under in this ring; NULL for none.
  ensureColumn(db, 'keyring_docs', 'group_name', 'TEXT');
  ensureColumn(db, 'document_assets', 'mime', "TEXT NOT NULL DEFAULT 'application/octet-stream'");
  ensureColumn(db, 'documents', 'repo_dir', "TEXT NOT NULL DEFAULT ''");
  // Backfill per-doc repo subpath. Always = uid for now; the legacy
  // `path` column held `<uid>.<ext>`, derivable from uid + format and no
  // longer needed once the data migration (createApp) has split the
  // shared repo into per-doc repos.
  db.exec(`UPDATE documents SET repo_dir = uid WHERE repo_dir = ''`);
  dropColumnIfExists(db, 'documents', 'path');
  db.exec(`UPDATE comments SET link_status = 'linked' WHERE link_status = 'active'`);
  db.exec(`UPDATE comments_edit_proposals SET status = 'open' WHERE status = 'pending'`);
  db.exec(`UPDATE comments_edit_proposals SET status = 'open' WHERE status = 'orphaned'`);
  // Legacy 'commentor' rows → 'collaborator' (same server-side behavior).
  db.exec(`UPDATE invites SET role = 'collaborator' WHERE role = 'commentor'`);
  migrateInvitesKind(db);
  // After migrateInvitesKind, which rebuilds a pre-kind invites table and
  // would drop any column added before it.
  //
  // Group links: a personal link is a named invite whose source_token is
  // the group link that minted it.
  ensureColumn(db, 'invites', 'source_token', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invites_source ON invites(source_token)');
  // 1 while a personal link still carries its generated placeholder name.
  ensureColumn(db, 'invites', 'name_provisional', 'INTEGER NOT NULL DEFAULT 0');
  // When the person chose the personal link's current name; the newest wins.
  ensureColumn(db, 'invites', 'name_set_at', 'INTEGER');
  // A group link that was turned off: it mints nothing, its personal links live on.
  ensureColumn(db, 'invites', 'disabled_at', 'INTEGER');
  ensureColumn(db, 'invites', 'last_used_at', 'INTEGER');
  // When the ring's name was chosen, so a device adopting it can still win
  // over an older name on a personal link. NULL: unknown, or generated.
  ensureColumn(db, 'keyrings', 'display_name_set_at', 'INTEGER');
  migrateEditProposalsToCommentExtensions(db);
  migrateProposalDecisionColumnsToComments(db);
  migrateCommentReactionsPrimaryKey(db);
  migrateProposalAnswersToOwnTable(db);
  renameAgentFiledAdminLinks(db);
  return db;
}

/**
 * Admin links an agent filed in a ring before filing renamed them still
 * carry the agent's name, which signs the owner's next new device as the
 * agent. The name is the ring whose agent it is named after, not just
 * any ring holding the link. Idempotent: a renamed link no longer
 * matches an agent's name.
 */
function renameAgentFiledAdminLinks(db: Database): void {
  db.exec(
    `UPDATE invites
        SET display_name = (
          SELECT k.display_name FROM keyring_docs kd
            JOIN keyrings k ON k.token = kd.keyring_token
            JOIN keyring_agents a ON a.keyring_token = kd.keyring_token
           WHERE kd.invite_token = invites.token
             AND lower(a.display_name) = lower(invites.display_name)
           ORDER BY kd.added_at
           LIMIT 1)
      WHERE kind = 'admin'
        AND EXISTS (
          SELECT 1 FROM keyring_docs kd
            JOIN keyring_agents a ON a.keyring_token = kd.keyring_token
           WHERE kd.invite_token = invites.token
             AND lower(a.display_name) = lower(invites.display_name))`,
  );
}

/**
 * Move the single `comments_edit_proposals.answers_comment_id` link into
 * `comments_edit_proposal_answers`, which holds any number of them.
 * Idempotent; no-op once the column is gone.
 */
function migrateProposalAnswersToOwnTable(db: Database): void {
  if (!columnExists(db, 'comments_edit_proposals', 'answers_comment_id')) return;
  db.exec(
    `INSERT OR IGNORE INTO comments_edit_proposal_answers
       (proposal_comment_id, answered_comment_id)
     SELECT comment_id, answers_comment_id
       FROM comments_edit_proposals
      WHERE answers_comment_id IS NOT NULL`,
  );
  dropColumnIfExists(db, 'comments_edit_proposals', 'answers_comment_id');
}

/**
 * Rebuild `comment_reactions` with `doc_uid` in the PRIMARY KEY when an
 * earlier (PR #63 development) version of the table is detected. The
 * old PK was `(comment_id, author_client_id, emoji)`, which made
 * uniqueness global across documents — stricter than every read/write
 * (all of them filter by doc_uid) and a hypothetical correctness hazard
 * if comment-id generation ever loses global uniqueness. Idempotent;
 * no-op once `doc_uid` leads the PK.
 */
function migrateCommentReactionsPrimaryKey(db: Database): void {
  const cols = db.prepare(`PRAGMA table_info(comment_reactions)`).all() as Array<{
    name: string;
    pk: number;
  }>;
  const docUidPkPosition = cols.find((c) => c.name === 'doc_uid')?.pk ?? 0;
  if (docUidPkPosition === 1) return; // already migrated

  db.exec('BEGIN');
  try {
    db.exec(`ALTER TABLE comment_reactions RENAME TO comment_reactions_pre_doc_pk`);
    db.exec(`
      CREATE TABLE comment_reactions (
        doc_uid              TEXT NOT NULL,
        comment_id           TEXT NOT NULL,
        emoji                TEXT NOT NULL,
        author_client_id     TEXT NOT NULL,
        author_display_name  TEXT NOT NULL,
        created_at           INTEGER NOT NULL,
        PRIMARY KEY (doc_uid, comment_id, author_client_id, emoji)
      )
    `);
    db.exec(`
      INSERT INTO comment_reactions
        (doc_uid, comment_id, emoji, author_client_id, author_display_name, created_at)
      SELECT doc_uid, comment_id, emoji, author_client_id, author_display_name, created_at
        FROM comment_reactions_pre_doc_pk
    `);
    db.exec(`DROP TABLE comment_reactions_pre_doc_pk`);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_comment_reactions_doc_comment_created
        ON comment_reactions(doc_uid, comment_id, created_at)
    `);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Add `invites.kind`, relax `display_name` to nullable, backfill admin
 * rows. SQLite can't drop NOT NULL in place, so we rebuild the table
 * when the old schema is detected. Idempotent; no-op on fresh DBs.
 */
function migrateInvitesKind(db: Database): void {
  const cols = db.prepare(`PRAGMA table_info(invites)`).all() as Array<{
    name: string;
    notnull: number;
  }>;
  const hasKind = cols.some((c) => c.name === 'kind');
  const displayNotNull = cols.some((c) => c.name === 'display_name' && c.notnull === 1);
  if (hasKind && !displayNotNull) return; // already migrated

  db.exec('BEGIN');
  try {
    db.exec(`ALTER TABLE invites RENAME TO invites_pre_step3`);
    db.exec(`
      CREATE TABLE invites (
        token            TEXT PRIMARY KEY,
        doc_uid          TEXT NOT NULL,
        display_name     TEXT,
        role             TEXT NOT NULL,
        kind             TEXT NOT NULL DEFAULT 'named',
        note             TEXT,
        created_at       INTEGER NOT NULL,
        created_by_name  TEXT NOT NULL
      )
    `);
    db.exec(`
      INSERT INTO invites (token, doc_uid, display_name, role, kind, note, created_at, created_by_name)
      SELECT token, doc_uid, display_name, role,
             CASE WHEN role = 'admin' THEN 'admin' ELSE 'named' END,
             note, created_at, created_by_name
      FROM invites_pre_step3
    `);
    db.exec(`DROP TABLE invites_pre_step3`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_invites_doc ON invites(doc_uid)`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** True when the column was missing and has just been added. */
function ensureColumn(db: Database, table: string, column: string, ddl: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

function renameColumn(db: Database, table: string, from: string, to: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === to) || !cols.some((c) => c.name === from)) return;
  db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
}

function dropColumnIfExists(db: Database, table: string, column: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

export function columnExists(db: Database, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

/**
 * Drop the legacy `comments_edit_proposals` columns whose data has been
 * superseded by `branch_ref` / `base_oid` / `base_block_{start,end}` +
 * the proposal branch in git. Idempotent. Must run AFTER any backfill
 * that still needs to read `proposed_text`.
 */
export function dropLegacyProposalColumns(db: Database): void {
  dropColumnIfExists(db, 'comments_edit_proposals', 'anchor_kind');
  dropColumnIfExists(db, 'comments_edit_proposals', 'source_snapshot');
  dropColumnIfExists(db, 'comments_edit_proposals', 'proposed_text');
}

function migrateEditProposalsToCommentExtensions(db: Database): void {
  if (!tableExists(db, 'edit_proposals')) return;

  // The current schema doesn't carry these columns on
  // `comments_edit_proposals` — this migration writes into them
  // because the legacy data lives there. createApp drops them again
  // after backfilling via `dropLegacyProposalColumns`.
  ensureColumn(db, 'comments_edit_proposals', 'anchor_kind', 'TEXT');
  ensureColumn(db, 'comments_edit_proposals', 'source_snapshot', 'TEXT');
  ensureColumn(db, 'comments_edit_proposals', 'proposed_text', 'TEXT');

  db.exec('BEGIN');
  try {
    db.exec(`
      INSERT OR IGNORE INTO comments (
        id, doc_uid, parent_id, parent_proposal_id,
        anchor_block_id, anchor_quote, anchor_prefix, anchor_suffix,
        anchor_start_offset, anchor_end_offset,
        anchor_heading_path, anchor_section_index, anchor_section_index_path,
        author_client_id, author_display_name,
        body, link_status, resolved_at, resolved_by_name,
        created_at, updated_at, deleted_at
      )
      SELECT
        id,
        doc_uid,
        NULL,
        NULL,
        anchor_block_id,
        anchor_quote,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        NULL,
        author_client_id,
        author_display_name,
        COALESCE(rationale, ''),
        CASE WHEN status = 'orphaned' THEN 'orphaned' ELSE 'linked' END,
        CASE WHEN status IN ('accepted', 'rejected') THEN decided_at ELSE NULL END,
        CASE WHEN status IN ('accepted', 'rejected') THEN decided_by_name ELSE NULL END,
        created_at,
        updated_at,
        deleted_at
      FROM edit_proposals
    `);
    db.exec(`
      INSERT OR IGNORE INTO comments_edit_proposals (
        comment_id, anchor_kind, source_snapshot, proposed_text, status, accepted_oid
      )
      SELECT
        id,
        anchor_kind,
        anchor_quote,
        proposed_text,
        CASE
          WHEN status = 'accepted' THEN 'accepted'
          WHEN status = 'rejected' THEN 'rejected'
          ELSE 'open'
        END,
        NULL
      FROM edit_proposals
    `);
    db.exec('DROP TABLE edit_proposals');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function migrateProposalDecisionColumnsToComments(db: Database): void {
  const cols = db.prepare(`PRAGMA table_info(comments_edit_proposals)`).all() as Array<{
    name: string;
  }>;
  const hasDecidedAt = cols.some((c) => c.name === 'decided_at');
  const hasDecidedByName = cols.some((c) => c.name === 'decided_by_name');
  if (!hasDecidedAt && !hasDecidedByName) return;

  const assignments: string[] = [];
  if (hasDecidedAt) {
    assignments.push(`
      resolved_at = COALESCE(
        resolved_at,
        (SELECT cep.decided_at
           FROM comments_edit_proposals cep
          WHERE cep.comment_id = comments.id)
      )
    `);
  }
  if (hasDecidedByName) {
    assignments.push(`
      resolved_by_name = COALESCE(
        resolved_by_name,
        (SELECT cep.decided_by_name
           FROM comments_edit_proposals cep
          WHERE cep.comment_id = comments.id)
      )
    `);
  }

  db.exec('BEGIN');
  try {
    db.exec(
      `UPDATE comments
          SET ${assignments.join(', ')}
        WHERE EXISTS (
              SELECT 1
                FROM comments_edit_proposals cep
               WHERE cep.comment_id = comments.id
                 AND cep.status IN ('accepted', 'rejected')
            )`,
    );

    db.exec(`ALTER TABLE comments_edit_proposals RENAME TO comments_edit_proposals_pre_cleanup`);
    db.exec(`
      CREATE TABLE comments_edit_proposals (
        comment_id             TEXT PRIMARY KEY,
        anchor_kind            TEXT,
        source_snapshot        TEXT,
        proposed_text          TEXT NOT NULL,
        status                 TEXT NOT NULL DEFAULT 'open',
        accepted_oid           TEXT
      )
    `);
    db.exec(`
      INSERT INTO comments_edit_proposals (
        comment_id, anchor_kind, source_snapshot, proposed_text, status, accepted_oid
      )
      SELECT
        comment_id, anchor_kind, source_snapshot, proposed_text, status, accepted_oid
      FROM comments_edit_proposals_pre_cleanup
    `);
    db.exec(`DROP TABLE comments_edit_proposals_pre_cleanup`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function tableExists(db: Database, table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { name: string } | undefined;
  return row?.name === table;
}
