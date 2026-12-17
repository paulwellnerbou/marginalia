import type { Database } from 'bun:sqlite';
import { type DocumentFormat, docMetaPlainText, extractDocMeta } from '@marginalia/renderer';
import type { GitStore } from './git-store.js';

/** Enough to search by; bounds what one document adds to a keyring pull. */
const MAX_META_TEXT = 8000;

/** Markdown regions need a full parse; most documents have none, and this finds that cheaply. */
const MARKDOWN_MARKER_RE = /<!--\s*\/?\s*(?:summary|about)\s*-->/i;

export interface DocMetaText {
  summary: string | null;
  about: string | null;
}

const NONE: DocMetaText = { summary: null, about: null };

/**
 * The summary and about text of each document, as plain text, read from
 * the cache while its source is unchanged and from the source otherwise.
 */
export function docMetaTexts(
  db: Database,
  store: GitStore,
  docs: ReadonlyArray<{ uid: string; format: DocumentFormat }>,
): Map<string, DocMetaText> {
  const out = new Map<string, DocMetaText>();
  if (!docs.length) return out;
  const cached = new Map(
    (
      db
        .prepare(
          `SELECT doc_uid, source_stamp, summary, about FROM doc_meta_text
            WHERE doc_uid IN (${docs.map(() => '?').join(',')})`,
        )
        .all(...docs.map((d) => d.uid)) as Array<{
        doc_uid: string;
        source_stamp: string;
        summary: string | null;
        about: string | null;
      }>
    ).map((row) => [row.doc_uid, row]),
  );
  const upsert = db.prepare(
    `INSERT INTO doc_meta_text (doc_uid, source_stamp, summary, about) VALUES (?, ?, ?, ?)
     ON CONFLICT(doc_uid) DO UPDATE SET source_stamp = excluded.source_stamp,
       summary = excluded.summary, about = excluded.about`,
  );
  for (const doc of docs) {
    const stamp = store.sourceStamp(doc);
    if (stamp === null) {
      out.set(doc.uid, NONE);
      continue;
    }
    const hit = cached.get(doc.uid);
    if (hit && hit.source_stamp === stamp) {
      out.set(doc.uid, { summary: hit.summary, about: hit.about });
      continue;
    }
    let text = NONE;
    try {
      text = readMetaText(store.read(doc), doc.format);
    } catch {
      // Unreadable now; the stamp keeps it from being retried until it changes.
    }
    upsert.run(doc.uid, stamp, text.summary, text.about);
    out.set(doc.uid, text);
  }
  return out;
}

function readMetaText(source: string, format: DocumentFormat): DocMetaText {
  if (format === 'html') return NONE;
  if (format === 'markdown' && !MARKDOWN_MARKER_RE.test(source)) return NONE;
  const meta = extractDocMeta(source, format);
  const plain = (text: string | null) =>
    text ? docMetaPlainText(text, format).slice(0, MAX_META_TEXT) || null : null;
  return { summary: plain(meta.summary), about: plain(meta.about) };
}
