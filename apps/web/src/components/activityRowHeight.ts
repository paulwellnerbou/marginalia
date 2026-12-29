import { formatAnchorQuote } from '../lib/anchor-quote.js';
import { formatTimestamp } from '../lib/format-time.js';
import { historyActorLabel, shortOid } from '../lib/history-format.js';
import type { Activity } from './ActivityList.js';
import { activityActorName, activityDescription } from './activityText.js';

/** Longest passage a thread row quotes, in characters. */
export const ACTIVITY_QUOTE_MAX = 180;

/*
 * Rendered sizes of an activity row, in px. Measured in the browser: the
 * estimate has to be close, because every pixel it is off moves the feed
 * under a reader scrolling up into rows that were never rendered.
 */
/** Padding, border and margin below a row's text. */
const ROW_SPACING = 33;
const NAME_LINE = 20;
/** The description is inline text in a box of the theme's default line height. */
const DESCRIPTION_LINE = 24;
const SMALL_LINE = 16;
const HEADER_GAP = 8;
const AVATAR_GUTTER = 40;
const HISTORY_AVATAR_GUTTER = 36;
const SHOW_DIFF = 102;
const REVERT = 62;
/** No timestamp is wider; formatting thousands of them only to compare is slow. */
const TIMESTAMP_MAX = 120;
const NAME_CHAR = 7;
const TEXT_CHAR = 5.9;
const QUOTE_CHAR = 5.7;
const QUOTE_INDENT = 10;

/** Lines `text` takes when broken at spaces and hyphens, as the browser breaks it. */
function lines(text: string, charWidth: number, column: number): number {
  const perLine = column / charWidth;
  let count = 1;
  let used = 0;
  for (const chunk of text.match(/[^\s-]+[\s-]*|[\s-]+/g) ?? []) {
    if (used > 0 && used + chunk.trimEnd().length > perLine) {
      count += 1;
      used = 0;
    }
    used += chunk.length;
  }
  return count;
}

/** A revision id as set in its padded monospace box, in characters of plain text. */
function oidText(oid: string): string {
  return shortOid(oid).padEnd(9, '0');
}

/** Height an unrendered activity row will probably have in a feed `width` px wide. */
export function estimateActivityHeight(
  activity: Activity,
  width: number,
  canRevert: boolean,
): number {
  const entry = activity.kind === 'history' ? activity.entry : null;
  const buttons = entry ? SHOW_DIFF + (canRevert && entry.action === 'update' ? REVERT : 0) : 0;
  const column = width - (entry ? HISTORY_AVATAR_GUTTER : AVATAR_GUTTER) - buttons;

  const name = activityActorName(activity);
  let height = ROW_SPACING + NAME_LINE * lines(name, NAME_CHAR, column);
  const room = column - name.length * NAME_CHAR - HEADER_GAP;
  if (room < TIMESTAMP_MAX) {
    const timestamp = formatTimestamp(activity.timestamp);
    if (timestamp.length * TEXT_CHAR > Math.max(room, 0)) {
      height += HEADER_GAP + SMALL_LINE * lines(timestamp, TEXT_CHAR, column);
    }
  }

  let description = activityDescription(activity);
  if (entry) {
    description += ` ${oidText(entry.oid)}`;
    // Rendered as inline text, so these run on from the description and wrap with it.
    if (entry.restored_from_oid) description += `Restored from ${oidText(entry.restored_from_oid)}`;
    if (entry.reverted_oid) description += `Reverted ${oidText(entry.reverted_oid)}`;
  }
  height += DESCRIPTION_LINE * lines(description, TEXT_CHAR, column);

  if (activity.kind === 'thread') {
    const quote = formatAnchorQuote(activity.thread.anchor.quote, ACTIVITY_QUOTE_MAX);
    if (quote) height += 4 + SMALL_LINE * lines(`"${quote}"`, QUOTE_CHAR, column - QUOTE_INDENT);
  }
  if (entry?.proposal) {
    const { author, summary } = entry.proposal;
    const by = `Proposal by ${historyActorLabel(author.display_name, author.client_id)}`;
    height += 12 + SMALL_LINE * lines(by, TEXT_CHAR, column);
    height += SMALL_LINE * lines(`“${summary}”`, TEXT_CHAR, column);
  }
  return height;
}
