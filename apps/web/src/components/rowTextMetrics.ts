import { formatTimestamp } from '../lib/format-time.js';
import { shortOid } from '../lib/history-format.js';

/*
 * Rendered sizes of the text in activity and history rows, in px. Measured in
 * the browser: a row's estimated height has to be close, because every pixel
 * it is off moves the list under a reader scrolling up into rows that were
 * never rendered.
 */
/** Text in a box of the theme's default line height, whatever its own size. */
export const INLINE_LINE = 24;
export const SMALL_LINE = 16;
export const TEXT_CHAR = 5.9;
const HEADING_LINE = 20;
const HEADING_CHAR = 7;
const HEADING_GAP = 8;
/** No timestamp is wider; formatting thousands of them only to compare is slow. */
const TIMESTAMP_MAX = 120;

/** East Asian text: set about two Latin characters wide, and broken between any two. */
const WIDE =
  '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303f\\uff01-\\uff60';
const WIDE_CHARS = new RegExp(`[${WIDE}]`, 'gu');
const CHUNKS = new RegExp(`[${WIDE}][\\s-]*|[^\\s\\-${WIDE}]+[\\s-]*|[\\s-]+`, 'gu');

/** Width of `text`, in Latin characters. */
function textLength(text: string): number {
  return text.length + (text.match(WIDE_CHARS)?.length ?? 0);
}

/** Lines `text` takes when broken where the browser would break it. */
export function lines(text: string, charWidth: number, column: number): number {
  const perLine = column / charWidth;
  let count = 1;
  let used = 0;
  for (const chunk of text.match(CHUNKS) ?? []) {
    if (used > 0 && used + textLength(chunk.trimEnd()) > perLine) {
      count += 1;
      used = 0;
    }
    used += textLength(chunk);
  }
  return count;
}

/** A revision id as set in its padded monospace box, in characters of plain text. */
export function oidText(oid: string): string {
  return shortOid(oid).padEnd(9, '0');
}

/** Height of a row's heading, whose timestamp wraps below the title when there is no room. */
export function headingHeight(title: string, timestamp: number, column: number): number {
  const height = HEADING_LINE * lines(title, HEADING_CHAR, column);
  const room = column - textLength(title) * HEADING_CHAR - HEADING_GAP;
  if (room >= TIMESTAMP_MAX) return height;
  const text = formatTimestamp(timestamp);
  if (textLength(text) * TEXT_CHAR <= Math.max(room, 0)) return height;
  return height + HEADING_GAP + SMALL_LINE * lines(text, TEXT_CHAR, column);
}
