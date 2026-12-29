import { formatAnchorQuote } from '../lib/anchor-quote.js';
import { historyActorLabel } from '../lib/history-format.js';
import type { Activity } from './ActivityList.js';
import { activityActorName, activityDescription } from './activityText.js';
import {
  headingHeight,
  INLINE_LINE,
  lines,
  oidText,
  SMALL_LINE,
  TEXT_CHAR,
} from './rowTextMetrics.js';

/** Longest passage a thread row quotes, in characters. */
export const ACTIVITY_QUOTE_MAX = 180;

// Rendered sizes in px, measured in the browser like those in rowTextMetrics.
/** Padding, border and margin below a row's text. */
const ROW_SPACING = 33;
const AVATAR_GUTTER = 40;
const HISTORY_AVATAR_GUTTER = 36;
const SHOW_DIFF = 102;
const REVERT = 62;
const QUOTE_CHAR = 5.7;
const QUOTE_INDENT = 10;

/** Height an unrendered activity row will probably have in a feed `width` px wide. */
export function estimateActivityHeight(
  activity: Activity,
  width: number,
  canRevert: boolean,
): number {
  const entry = activity.kind === 'history' ? activity.entry : null;
  const buttons = entry ? SHOW_DIFF + (canRevert && entry.action === 'update' ? REVERT : 0) : 0;
  const column = width - (entry ? HISTORY_AVATAR_GUTTER : AVATAR_GUTTER) - buttons;

  let height = ROW_SPACING + headingHeight(activityActorName(activity), activity.timestamp, column);

  let description = activityDescription(activity);
  if (entry) {
    description += ` ${oidText(entry.oid)}`;
    // Rendered as inline text, so these run on from the description and wrap with it.
    if (entry.restored_from_oid) description += `Restored from ${oidText(entry.restored_from_oid)}`;
    if (entry.reverted_oid) description += `Reverted ${oidText(entry.reverted_oid)}`;
  }
  height += INLINE_LINE * lines(description, TEXT_CHAR, column);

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
