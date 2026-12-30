import type { Comment, HistoryEntry, Thread } from '../../src/lib/api.js';
import { thread } from './thread.js';

/** Display names go up to 80 characters, so rows wrap where they show one. */
const NAMES = [
  'Paul',
  'Reviewer',
  'Maria Fernanda Gutierrez',
  'Dr. Annemarie Hollenstein-Bruckner, second reader',
  '山田花子と北部編集部の皆さん',
  'The Northern Editorial Working Group for Long Manuscripts and Translated Fiction',
];
const name = (i: number) => NAMES[i % NAMES.length] ?? 'Reviewer';

/** Threads with replies, edits and resolutions, several rows each, newest last. */
export function mixedThreads(count: number): Thread[] {
  return Array.from({ length: count }, (_, i) => {
    const t = thread(`m${i}`, 'b1');
    const at = i * 1000;
    const by = (n: number) => ({ client_id: `c${n}`, display_name: name(n) });
    const opener: Comment = { ...t.comments[0], author: by(i), created_at: at, updated_at: at };
    const reply: Comment = {
      ...opener,
      id: `m${i}-r`,
      author: by(i + 2),
      created_at: at + 100,
      edited: { at: at + 200, by_name: name(i + 3) },
    };
    return {
      ...t,
      state: 'resolved',
      anchor: { ...t.anchor, quote: 'A passage the thread is about. '.repeat(1 + (i % 6)) },
      resolution: { kind: 'resolve', at: at + 300, by_name: name(i + 4) },
      comments: [opener, reply],
    };
  });
}

export function mixedHistory(count: number): HistoryEntry[] {
  const actions = ['accept-proposal', 'update', 'accept-proposal', 'restore'] as const;
  return Array.from({ length: count }, (_, i) => ({
    // Distinct in the seven characters a row shows.
    oid: `${i}`.padStart(7, '0').padEnd(40, '0'),
    action: actions[i % actions.length] ?? 'update',
    actor: { client_id: `c${i}`, display_name: name(i) },
    timestamp: i * 1000 + 400,
    restored_from_oid: i % 4 === 3 ? 'a'.repeat(40) : null,
    reverted_oid: null,
    proposal:
      i % 2 === 0
        ? {
            id: `p${i}`,
            author: { client_id: `c${i + 1}`, display_name: name(i + 1) },
            summary: 'Tighten this sentence and keep the image. '.repeat(1 + (i % 4)).trim(),
            deleted: false,
          }
        : null,
  }));
}

/** Proposals summarized in a script that puts no spaces between words. */
export function unspacedHistory(count: number): HistoryEntry[] {
  const summary = '她从后面走来却没有绕过她只是站在半个肩膀之后让大家都看见她们之间的距离'.repeat(
    3,
  );
  return mixedHistory(count).map((entry) =>
    entry.proposal ? { ...entry, proposal: { ...entry.proposal, summary } } : entry,
  );
}
