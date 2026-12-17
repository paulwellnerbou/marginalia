import type { DocumentFormat, InviteKind, Role } from '../lib/api.js';

export const APP_THEME = {
  accentColor: 'blue',
  grayColor: 'slate',
  radius: 'medium',
  scaling: '100%',
} as const;

export const APP_ACCENT_COLOR = APP_THEME.accentColor;

export function appFormatColor(format: DocumentFormat) {
  if (format === 'html') return 'orange';
  return format === 'asciidoc' ? 'plum' : APP_ACCENT_COLOR;
}

export function appRoleColor(role: Role) {
  switch (role) {
    case 'admin':
      return APP_ACCENT_COLOR;
    case 'editor':
      return 'green';
    case 'collaborator':
      return 'amber';
    default:
      return 'gray';
  }
}

export function appInviteKindColor(kind: InviteKind) {
  switch (kind) {
    case 'admin':
      return APP_ACCENT_COLOR;
    case 'named':
      return 'cyan';
    case 'generic':
      return 'gray';
  }
}

/**
 * Tag colours: lively hues far enough apart to tell side by side, without
 * the accent blue, so a tag does not read as the format or admin badge.
 */
const TAG_COLORS = ['tomato', 'orange', 'amber', 'lime', 'jade', 'cyan', 'violet', 'pink'] as const;

export type TagColor = (typeof TAG_COLORS)[number];

function hashIndex(key: string): number {
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return hash % TAG_COLORS.length;
}

/** A tag's own colour, in whatever case it is written; others may share it. */
export function tagColor(tag: string): TagColor {
  return TAG_COLORS[hashIndex(tag.toLocaleLowerCase())] ?? 'tomato';
}

/**
 * Colours for a whole set of tags, different from each other while the
 * palette lasts. Each starts from its own colour and takes the next free
 * one when that is taken, going through the tags alphabetically, so the
 * same set gets the same colours on every device.
 */
export function assignTagColors(tags: readonly string[]): Map<string, TagColor> {
  const keys = [...new Set(tags.map((tag) => tag.toLocaleLowerCase()))].sort();
  const taken = new Set<TagColor>();
  const out = new Map<string, TagColor>();
  for (const key of keys) {
    let index = hashIndex(key);
    if (taken.size < TAG_COLORS.length) {
      while (taken.has(TAG_COLORS[index] ?? 'tomato')) index = (index + 1) % TAG_COLORS.length;
    }
    const color = TAG_COLORS[index] ?? 'tomato';
    taken.add(color);
    out.set(key, color);
  }
  return out;
}
