import type { HistoryEntry } from '../lib/api.js';
import { canRevertEntry, describeEntry, historyActorLabel } from '../lib/history-format.js';
import {
  headingHeight,
  INLINE_LINE,
  lines,
  oidText,
  SMALL_LINE,
  TEXT_CHAR,
} from './rowTextMetrics.js';

// Rendered sizes in px, measured in the browser like those in rowTextMetrics.
const ROW_PADDING = 16;
const BLOCK_GAP = 8;
const PROPOSAL_GAP = 4;
const BUTTON_LINE = 24;
const BUTTON_GAP = 8;
const SHOW_DIFF = 90;
const COMPARE = 142.5;
const OPEN_PROPOSAL = 101;
const REVERT = 54;
const RESTORE = 118;

/** What the reader may do with a history row, which decides the buttons it shows. */
export interface HistoryRowAccess {
  openThread: boolean;
  revert: boolean;
  restore: boolean;
}

function buttonLines(widths: number[], column: number): number {
  let count = 1;
  let used = 0;
  for (const width of widths) {
    if (used > 0 && used + BUTTON_GAP + width > column) {
      count += 1;
      used = width;
    } else {
      used += (used > 0 ? BUTTON_GAP : 0) + width;
    }
  }
  return count;
}

/** Height an unrendered history row will probably have in a list `width` px wide. */
export function estimateHistoryHeight(
  entry: HistoryEntry,
  isCurrent: boolean,
  width: number,
  access: HistoryRowAccess,
): number {
  const { actor, proposal } = entry;
  let height = ROW_PADDING + headingHeight(describeEntry(entry), entry.timestamp, width);

  let byline = `by ${historyActorLabel(actor.display_name, actor.client_id)} · ${oidText(entry.oid)}`;
  // Rendered as inline text, so these run on from the byline and wrap with it.
  if (entry.restored_from_oid) byline += `Restored from ${oidText(entry.restored_from_oid)}`;
  if (entry.reverted_oid) byline += `Reverted ${oidText(entry.reverted_oid)}`;
  height += INLINE_LINE * lines(byline, TEXT_CHAR, width);

  if (proposal) {
    const { author, summary, deleted } = proposal;
    const by = `Proposal by ${historyActorLabel(author.display_name, author.client_id)}${
      deleted ? ' · discussion deleted' : ''
    }`;
    height += BLOCK_GAP + SMALL_LINE * lines(by, TEXT_CHAR, width);
    height += PROPOSAL_GAP + SMALL_LINE * lines(`“${summary}”`, TEXT_CHAR, width);
  }

  const buttons = [SHOW_DIFF];
  if (!isCurrent) buttons.push(COMPARE);
  if (access.openThread && proposal && !proposal.deleted) buttons.push(OPEN_PROPOSAL);
  if (access.revert && canRevertEntry(entry, isCurrent)) buttons.push(REVERT);
  if (access.restore && !isCurrent) buttons.push(RESTORE);
  const rows = buttonLines(buttons, width);
  return height + BLOCK_GAP + rows * BUTTON_LINE + (rows - 1) * BUTTON_GAP;
}
