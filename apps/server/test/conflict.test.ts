import { describe, expect, test } from 'bun:test';
import {
  autoResolution,
  type ConflictSegment,
  mergeThreeWay,
  parseConflictSegments,
  resolveSegments,
} from '../src/conflict.js';

const BASE = `# Title

Para A baseline.

Para B baseline.

Para C baseline.
`;

type ConflictHunk = Extract<ConflictSegment, { kind: 'conflict' }>;

function conflicts(segments: ConflictSegment[]): ConflictHunk[] {
  return segments.filter((s): s is ConflictHunk => s.kind === 'conflict');
}

function onlyConflict(segments: ConflictSegment[]): ConflictHunk {
  const hunks = conflicts(segments);
  expect(hunks).toHaveLength(1);
  const hunk = hunks[0];
  if (!hunk) throw new Error('expected exactly one conflict hunk');
  return hunk;
}

describe('mergeThreeWay', () => {
  test('merges edits to different paragraphs without a conflict', async () => {
    const current = BASE.replace('Para A baseline.', 'Para A edited by the document.');
    const proposed = BASE.replace('Para C baseline.', 'Para C edited by the proposal.');

    const merged = await mergeThreeWay({ current, base: BASE, proposed });

    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.text).toContain('Para A edited by the document.');
    expect(merged.text).toContain('Para C edited by the proposal.');
    expect(merged.text).toContain('Para B baseline.');
  });

  test('takes the proposal when the document never moved off base', async () => {
    const proposed = BASE.replace('Para B baseline.', 'Para B rewritten.');

    const merged = await mergeThreeWay({ current: BASE, base: BASE, proposed });

    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.text).toBe(proposed);
  });

  test('reports overlapping edits as a conflict with both sides', async () => {
    const current = BASE.replace('Para B baseline.', 'Para B as the document has it.');
    const proposed = BASE.replace('Para B baseline.', 'Para B as the proposal wants it.');

    const merged = await mergeThreeWay({ current, base: BASE, proposed });

    expect(merged.ok).toBe(false);
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');
    const hunk = onlyConflict(merged.segments);
    expect(hunk.current).toBe('Para B as the document has it.\n');
    expect(hunk.base).toBe('Para B baseline.\n');
    expect(hunk.proposed).toBe('Para B as the proposal wants it.\n');
    expect(hunk.auto).toBeNull();
  });

  test('segments reassemble into each side of the conflict', async () => {
    const current = BASE.replace('Para B baseline.', 'Document version.');
    const proposed = BASE.replace('Para B baseline.', 'Proposal version.');

    const merged = await mergeThreeWay({ current, base: BASE, proposed });
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');

    expect(resolveSegments(merged.segments, ['current'])).toBe(current);
    expect(resolveSegments(merged.segments, ['proposed'])).toBe(proposed);
    expect(resolveSegments(merged.segments, ['both'])).toContain('Document version.\nProposal');
  });

  test('a resolution can replace a hunk with text of its own', async () => {
    const current = BASE.replace('Para B baseline.', 'Document version.');
    const proposed = BASE.replace('Para B baseline.', 'Proposal version.');

    const merged = await mergeThreeWay({ current, base: BASE, proposed });
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');

    expect(resolveSegments(merged.segments, ['Hand-written resolution.\n'])).toBe(
      BASE.replace('Para B baseline.', 'Hand-written resolution.'),
    );
  });

  test('a setext heading underline is not read as a separator', async () => {
    // Seven `=` is git's default separator and a valid Markdown h1 rule.
    const doc = `Chapter One\n=======\n\nBody paragraph.\n`;
    const current = doc.replace('Body paragraph.', 'Body as the document has it.');
    const proposed = doc.replace('Body paragraph.', 'Body as the proposal wants it.');

    const merged = await mergeThreeWay({ current, base: doc, proposed });
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');

    expect(onlyConflict(merged.segments).current).toBe('Body as the document has it.\n');
    expect(resolveSegments(merged.segments, ['current'])).toBe(current);
  });

  test('preserves a missing trailing newline', async () => {
    const base = 'one\ntwo';
    const merged = await mergeThreeWay({ current: base, base, proposed: 'one\nTWO' });

    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.text).toBe('one\nTWO');
  });

  test('a document with its own marker-like lines still merges', async () => {
    const base = `one\n\n${'<'.repeat(24)} banner\n\ntwo\n`;
    const merged = await mergeThreeWay({
      current: base.replace('one', 'ONE'),
      base,
      proposed: base.replace('two', 'TWO'),
    });
    expect(merged).toEqual({ ok: true, text: base.replace('one', 'ONE').replace('two', 'TWO') });
  });

  for (const char of ['<', '|', '=', '>']) {
    test(`a conflict keeps document lines made of ${char}`, async () => {
      const line = char.repeat(21);
      const side = (text: string) =>
        `top\n${line} label\n${line}\n\n${text}\n${line}${char}\n${text} ${line}\nend\n`;
      // Also as part of the change, where the line is inside the hunk.
      const changed = (text: string) => side(`${text}\n${line}\n${text}`);
      const [current, base, proposed] = [changed('mine'), side('base'), changed('theirs')];

      const merged = await mergeThreeWay({ current, base, proposed });
      if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');
      const all = (choice: 'current' | 'proposed') =>
        resolveSegments(
          merged.segments,
          conflicts(merged.segments).map(() => choice),
        );
      expect(all('current')).toBe(current);
      expect(all('proposed')).toBe(proposed);
    });
  }

  test('a long run of a marker character does not grow the markers', async () => {
    const side = (text: string) => `${'='.repeat(500_000)}\n${text}\n${'='.repeat(21)}\nend\n`;
    const [current, base, proposed] = [side('mine'), side('base'), side('theirs')];

    const merged = await mergeThreeWay({ current, base, proposed });
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');
    // Four markers around three one-word sides.
    expect(merged.marked.length - current.length).toBeLessThan(200);
    expect(resolveSegments(merged.segments, ['proposed'])).toBe(proposed);
  });

  test('merges text with a NUL character, which git takes for binary', async () => {
    // The rest are the escape character and texts that look escaped already.
    const base = 'one\n\na\0b\ue000c\ue0001d\ue0000\0\n\ntwo\n';
    const current = base.replace('one', 'ONE');
    expect(await mergeThreeWay({ current, base, proposed: base.replace('two', 'TWO') })).toEqual({
      ok: true,
      text: current.replace('two', 'TWO'),
    });

    const proposed = base.replace('one', 'uno');
    const conflict = await mergeThreeWay({ current, base, proposed });
    if (conflict.ok || conflict.reason !== 'conflict') throw new Error('expected a conflict');
    expect(resolveSegments(conflict.segments, ['proposed'])).toBe(proposed);
  });

  test('merges text that uses every character there is', async () => {
    let every = '';
    for (let unit = 0; unit < 0xd800; unit++) every += String.fromCharCode(unit);
    for (let unit = 0xe000; unit < 0x10000; unit++) every += String.fromCharCode(unit);
    for (let i = 0; i < 1024; i++) every += String.fromCharCode(0xd800 + i, 0xdc00 + i);
    const base = `one\n\n${every}\n\ntwo\n`;
    const current = base.replace('one', 'ONE');

    const merged = await mergeThreeWay({ current, base, proposed: base.replace('two', 'TWO') });
    expect(merged).toEqual({ ok: true, text: current.replace('two', 'TWO') });
  });

  test('reports unavailable when the temp directory cannot be used', async () => {
    const realTmp = process.env.TMPDIR;
    process.env.TMPDIR = '/nonexistent/marginalia-tmp';
    try {
      expect(await mergeThreeWay({ current: 'a\n', base: 'b\n', proposed: 'c\n' })).toEqual({
        ok: false,
        reason: 'unavailable',
      });
    } finally {
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
    }
  });

  test('a trailing newline only the document has survives', async () => {
    const merged = await mergeThreeWay({
      current: 'one\ntwo\nthree\n',
      base: 'one\ntwo\nthree',
      proposed: 'ONE\ntwo\nthree',
    });
    expect(merged).toEqual({ ok: true, text: 'ONE\ntwo\nthree\n' });
  });

  test('a proposal can add or remove the trailing newline', async () => {
    const [bare, terminated] = ['one\ntwo', 'one\ntwo\n'];
    expect(await mergeThreeWay({ current: bare, base: bare, proposed: terminated })).toEqual({
      ok: true,
      text: terminated,
    });
    expect(await mergeThreeWay({ current: terminated, base: terminated, proposed: bare })).toEqual({
      ok: true,
      text: bare,
    });
  });

  test('a conflict on an unterminated last line invents no newline', async () => {
    // Block ranges are sliced without their terminator, so every hunk a
    // single-paragraph proposal produces looks like this.
    const base = 'The middle paragraph.';
    const current = `${base} Alice adds an example.`;
    const proposed = `${base} Bob adds a caveat.`;

    const merged = await mergeThreeWay({ current, base, proposed });
    if (merged.ok || merged.reason !== 'conflict') throw new Error('expected a conflict');

    const hunk = onlyConflict(merged.segments);
    expect(hunk.current).toBe(current);
    expect(hunk.base).toBe(base);
    expect(hunk.proposed).toBe(proposed);
    expect(resolveSegments(merged.segments, ['current'])).toBe(current);
    expect(resolveSegments(merged.segments, ['proposed'])).toBe(proposed);
    expect(resolveSegments(merged.segments, ['both'])).toBe(`${current}\n${proposed}`);
  });
});

describe('autoResolution', () => {
  test('picks the side that moved when the other is still at base', () => {
    expect(autoResolution({ current: 'a\n', base: 'a\n', proposed: 'b\n' })).toBe('proposed');
    expect(autoResolution({ current: 'b\n', base: 'a\n', proposed: 'a\n' })).toBe('current');
  });

  test('settles sides that differ only in trailing whitespace', () => {
    expect(autoResolution({ current: 'same  \n', base: 'old\n', proposed: 'same\n' })).toBe(
      'current',
    );
  });

  test('leaves genuinely different edits to a human', () => {
    expect(autoResolution({ current: 'mine\n', base: 'old\n', proposed: 'yours\n' })).toBeNull();
  });

  test('does not treat indentation as noise', () => {
    // Leading whitespace changes list nesting and code blocks.
    expect(autoResolution({ current: '  item\n', base: 'x\n', proposed: 'item\n' })).toBeNull();
  });
});

describe('parseConflictSegments', () => {
  test('keeps text after an unterminated hunk', () => {
    const marked = `${'<'.repeat(21)} current\nhalf a hunk\ntail\n`;
    const segments = parseConflictSegments(marked);

    expect(conflicts(segments)).toHaveLength(0);
    expect(resolveSegments(segments, [])).toBe(marked);
  });

  test('reads consecutive hunks independently', () => {
    const m = (c: string) => c.repeat(21);
    const marked = [
      'head\n',
      `${m('<')} current\nA-doc\n${m('|')} base\nA-base\n${m('=')}\nA-prop\n${m('>')} proposed\n`,
      'middle\n',
      `${m('<')} current\nB-doc\n${m('|')} base\nB-base\n${m('=')}\nB-prop\n${m('>')} proposed\n`,
      'tail\n',
    ].join('');

    const segments = parseConflictSegments(marked);

    expect(conflicts(segments)).toHaveLength(2);
    expect(resolveSegments(segments, ['current', 'proposed'])).toBe(
      'head\nA-doc\nmiddle\nB-prop\ntail\n',
    );
  });
});
