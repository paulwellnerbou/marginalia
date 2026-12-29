import { formatAnchorQuote } from '../lib/anchor-quote.js';
import { describeEntry, historyActorLabel, shortOid } from '../lib/history-format.js';
import type { Activity } from './ActivityList.js';

/** Longest passage a thread row quotes, in characters. */
export const ACTIVITY_QUOTE_MAX = 180;

/*
 * Rendered sizes of an activity row, in px. Measured in the browser: the
 * estimate has to be close, because every pixel it is off moves the feed
 * under a reader scrolling up into rows that were never rendered.
 */
const BASE = 77;
const LINE = 16;
/** A second line in a row's header or description, with the gap above it. */
const WRAPPED_LINE = 24;
const AVATAR_GUTTER = 40;
const HISTORY_AVATAR_GUTTER = 36;
const SHOW_DIFF = 102;
const REVERT = 62;
const TIMESTAMP = 95;
const NAME_CHAR = 7;
const TEXT_CHAR = 6.4;
const QUOTE_CHAR = 5.8;
const QUOTE_INDENT = 10;

function lines(chars: number, charWidth: number, column: number): number {
  return Math.max(1, Math.ceil((chars * charWidth) / Math.max(column, 40)));
}

/** Height an unrendered activity row will probably have in a feed `width` px wide. */
export function estimateActivityHeight(
  activity: Activity,
  width: number,
  canRevert: boolean,
): number {
  if (activity.kind === 'thread') {
    const quote = formatAnchorQuote(activity.thread.anchor.quote, ACTIVITY_QUOTE_MAX);
    if (!quote) return BASE;
    const column = width - AVATAR_GUTTER - QUOTE_INDENT;
    return BASE + 4 + LINE * lines(quote.length + 2, QUOTE_CHAR, column);
  }
  if (activity.kind !== 'history') return BASE;

  const { entry } = activity;
  const revertable = canRevert && entry.action === 'update';
  const column = width - HISTORY_AVATAR_GUTTER - SHOW_DIFF - (revertable ? REVERT : 0);
  const name = historyActorLabel(entry.actor.display_name, entry.actor.client_id);
  const description = `${describeEntry(entry)} ${shortOid(entry.oid)}`;

  let height = BASE;
  if (name.length * NAME_CHAR + 8 + TIMESTAMP > column) height += WRAPPED_LINE;
  if (description.length * TEXT_CHAR > column) height += WRAPPED_LINE;
  if (entry.proposal) {
    const author = historyActorLabel(
      entry.proposal.author.display_name,
      entry.proposal.author.client_id,
    );
    height += 12 + LINE * lines(`Proposal by ${author}`.length, TEXT_CHAR, column);
    height += LINE * lines(entry.proposal.summary.length + 2, TEXT_CHAR, column);
  }
  return height;
}
