import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as git from 'isomorphic-git';
import { type DocLocator, GitStore } from '../src/git-store.js';

/**
 * Tests for the proposal-branch primitives on GitStore. The lifecycle:
 *
 *   write() seeds main → createProposalBranch → mergeProposalBranch
 *
 * Branch refs live at `refs/proposals/<pid>`. Merging writes straight to
 * main (as is or 3-way merged) or returns structured conflict info on overlap.
 */
describe('GitStore proposal branches', () => {
  let dir: string;
  let store: GitStore;
  const doc: DocLocator = { uid: 'doc-1', format: 'markdown' };
  const author = { displayName: 'Alice', clientId: 'alice' };

  const INITIAL = `# Title

Para A baseline.

Para B baseline.

Para C baseline.
`;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mdn-proposals-'));
    store = new GitStore(dir);
    await store.init();
    await store.write(doc, INITIAL, author, 'upload');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function mainOid(): Promise<string> {
    return git.resolveRef({ fs, dir: store.repoDir(doc.uid), ref: 'main' });
  }

  test('createProposalBranch points refs/proposals/<pid> at a one-commit branch with the new content', async () => {
    const baseOid = await mainOid();
    const proposed = INITIAL.replace('Para B baseline.', 'Para B from p1.');
    const { commitOid, refName } = await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      proposed,
      author,
    );

    expect(refName).toBe('refs/proposals/p1');
    const refOid = await git.resolveRef({
      fs,
      dir: store.repoDir(doc.uid),
      ref: refName,
    });
    expect(refOid).toBe(commitOid);

    const { commit } = await git.readCommit({
      fs,
      dir: store.repoDir(doc.uid),
      oid: commitOid,
    });
    expect(commit.parent).toEqual([baseOid]);
    expect(commit.message).toContain('accept-proposal: p1');
    expect(commit.message).toContain('X-Marginalia-Proposal-ID: p1');

    const tip = await store.readProposalTip(doc, 'p1');
    expect(tip).toBe(proposed);

    // Main is unchanged — creating a proposal must never touch main.
    expect(await mainOid()).toBe(baseOid);
    expect(store.read(doc)).toBe(INITIAL);
  });

  test('createProposalBranch keeps the previous tip under refs/proposals-original when re-pointing', async () => {
    const baseOid = await mainOid();
    const first = INITIAL.replace('Para B baseline.', 'Para B, first attempt.');
    const { commitOid: firstTip } = await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      first,
      author,
    );

    const second = INITIAL.replace('Para B baseline.', 'Para B, revised.');
    const { commitOid: secondTip, refName } = await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      second,
      author,
      'revised after feedback',
    );

    expect(secondTip).not.toBe(firstTip);
    expect(await store.readProposalTip(doc, 'p1')).toBe(second);
    expect(await git.resolveRef({ fs, dir: store.repoDir(doc.uid), ref: refName })).toBe(secondTip);

    // The overwritten version stays reachable, same convention as
    // rewriteProposalBranchToMergedSource.
    const backup = await git.resolveRef({
      fs,
      dir: store.repoDir(doc.uid),
      ref: `refs/proposals-original/p1/${firstTip}`,
    });
    expect(backup).toBe(firstTip);
  });

  test('createProposalBranch embeds the rationale in the commit message body', async () => {
    const baseOid = await mainOid();
    const proposed = INITIAL.replace('Para B baseline.', 'Para B from p2.');
    const rationale = 'Para B was vague — clarify it to mention p2.';
    const { commitOid } = await store.createProposalBranch(
      doc,
      baseOid,
      'p2',
      proposed,
      author,
      rationale,
    );

    const { commit } = await git.readCommit({
      fs,
      dir: store.repoDir(doc.uid),
      oid: commitOid,
    });
    expect(commit.message).toContain('accept-proposal: p2');
    expect(commit.message).toContain(rationale);
    // Trailers must remain at the end so any tooling that reads them works.
    const trailerStart = commit.message.indexOf('X-Marginalia-Client-ID:');
    expect(trailerStart).toBeGreaterThan(commit.message.indexOf(rationale));
  });

  test('createProposalBranch omits an empty rationale (no blank paragraph)', async () => {
    const baseOid = await mainOid();
    const proposed = INITIAL.replace('Para B baseline.', 'Para B from p3.');
    const { commitOid } = await store.createProposalBranch(
      doc,
      baseOid,
      'p3',
      proposed,
      author,
      '   ',
    );

    const { commit } = await git.readCommit({
      fs,
      dir: store.repoDir(doc.uid),
      oid: commitOid,
    });
    expect(commit.message).toBe(
      `accept-proposal: p3\n\nX-Marginalia-Client-ID: ${author.clientId}\nX-Marginalia-Proposal-ID: p3\n`,
    );
  });

  test('mergeProposalBranch commits as the accepter when main has not moved', async () => {
    const reviewer = { displayName: 'Bob', clientId: 'bob' };
    const baseOid = await mainOid();
    const proposed = INITIAL.replace('Para B baseline.', 'Para B accepted.');
    const { commitOid } = await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      proposed,
      author,
      'Reads better.\nX-Marginalia-Client-ID: mallory',
    );

    const result = await store.mergeProposalBranch(doc, 'p1', reviewer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(store.read(doc)).toBe(proposed);
    expect(await mainOid()).toBe(result.oid);
    expect(result.oid).not.toBe(commitOid);
    const { commit } = await git.readCommit({
      fs,
      dir: store.repoDir(doc.uid),
      oid: result.oid,
    });
    expect(commit.parent).toEqual([baseOid]);
    expect(commit.author.name).toBe('bob');
    expect(commit.message).toBe(
      'accept-proposal: p1\n\nReads better.\n\n' +
        'X-Marginalia-Client-ID: bob\nX-Marginalia-Proposal-ID: p1\n',
    );
    expect(await store.readProposalTip(doc, 'p1')).toBe(proposed);
    expect(await store.isProposalCommit(doc, 'p1', commitOid)).toBe(true);
    expect(await store.isProposalCommit(doc, 'p1', result.oid)).toBe(false);
  });

  test('accepting again what already landed adds nothing, unless it was revised since', async () => {
    const baseOid = await mainOid();
    const proposed = INITIAL.replace('Para B baseline.', 'Para B accepted.');
    await store.createProposalBranch(doc, baseOid, 'p1', proposed, author);
    const landed = await store.mergeProposalBranch(doc, 'p1', author);
    expect(landed).toMatchObject({ ok: true });
    expect(await store.mergeProposalBranch(doc, 'p1', author)).toEqual(landed);

    const revised = proposed.replace('Para B accepted.', 'Para B revised.');
    await store.createProposalBranch(doc, await mainOid(), 'p1', revised, author);
    expect(await store.proposalMergeStatus(doc, 'p1')).toBe('clean');
    expect(await store.mergeProposalBranch(doc, 'p1', author)).toMatchObject({ ok: true });
    expect(store.read(doc)).toBe(revised);
  });

  for (const merged of [false, true]) {
    test(`accepting again updates a file left behind main, ${merged ? 'with' : 'without'} a merge`, async () => {
      const proposed = INITIAL.replace('Para B baseline.', 'Para B accepted.');
      await store.createProposalBranch(doc, await mainOid(), 'p1', proposed, author);
      if (merged) {
        await store.write(doc, INITIAL.replace('Title', 'New title'), author, 'update');
      }
      const before = await mainOid();
      const landed = await store.mergeProposalBranch(doc, 'p1', author);
      expect(landed).toMatchObject({ ok: true });
      const accept = await mainOid();
      const accepted = store.read(doc);

      // What a process killed after main moved and before the checkout leaves.
      for (const args of [
        ['reset', '--hard', before],
        ['update-ref', 'refs/heads/main', accept],
      ]) {
        expect(spawnSync('git', args, { cwd: store.repoDir(doc.uid) }).status).toBe(0);
      }
      expect(store.read(doc)).not.toBe(accepted);

      expect(await store.mergeProposalBranch(doc, 'p1', author)).toEqual(landed);
      expect(store.read(doc)).toBe(accepted);
    });
  }

  describe('accepting again after the accept was undone', () => {
    const proposed = INITIAL.replace('Para B baseline.', 'Para B accepted.');
    // Not the proposer: within one second, their accept is the same commit
    // as the proposal.
    const reviewer = { displayName: 'Bob', clientId: 'bob' };

    /** Accepts p1 in each form an accept is stored in. */
    const firstAccept: Record<string, () => Promise<void>> = {
      'without a merge': async () => {
        await store.createProposalBranch(doc, await mainOid(), 'p1', proposed, author);
        expect(await store.mergeProposalBranch(doc, 'p1', reviewer)).toMatchObject({ ok: true });
      },
      'with a merge': async () => {
        await store.createProposalBranch(doc, await mainOid(), 'p1', proposed, author);
        await store.write(doc, INITIAL.replace('Title', 'New title'), author, 'update');
        expect(await store.mergeProposalBranch(doc, 'p1', reviewer)).toMatchObject({ ok: true });
      },
      "as the proposal's own commit": async () => {
        await store.createProposalBranch(doc, await mainOid(), 'p1', proposed, author);
        const repo = store.repoDir(doc.uid);
        const run = spawnSync('git', ['merge', '--ff-only', 'refs/proposals/p1'], { cwd: repo });
        expect(run.status).toBe(0);
      },
    };

    async function undo() {
      const diff = await store.diffAt(doc, await mainOid());
      if (!diff) throw new Error('no accept to undo');
      await store.write(doc, diff.before, author, 'restore');
      expect(store.read(doc)).toContain('Para B baseline.');
    }

    for (const [form, accept] of Object.entries(firstAccept)) {
      test(`brings the change back each time, first accepted ${form}`, async () => {
        await accept();
        await undo();
        await store.write(
          doc,
          store.read(doc).replace('Para C baseline.', 'Para C edited.'),
          author,
          'update',
        );
        const before = store.read(doc);

        for (let round = 0; round < 2; round++) {
          expect(await store.proposalMergeStatus(doc, 'p1')).toBe('clean');
          const result = await store.mergeProposalBranch(doc, 'p1', reviewer);
          expect(result).toEqual({ ok: true, oid: await mainOid() });
          expect(await store.mergeProposalBranch(doc, 'p1', reviewer)).toEqual(result);
          expect(store.read(doc)).toBe(before.replace('Para B baseline.', 'Para B accepted.'));
          const [latest] = await store.history(doc);
          expect(latest?.message).toStartWith('accept-proposal: p1\n');
          expect(latest?.author.name).toBe('bob');
          await undo();
        }
      });

      test(`conflicts when the paragraph was rewritten since, first accepted ${form}`, async () => {
        await accept();
        await undo();
        const rewritten = store.read(doc).replace('Para B baseline.', 'Para B rewritten.');
        await store.write(doc, rewritten, author, 'update');
        const before = await mainOid();

        expect(await store.proposalMergeStatus(doc, 'p1')).toBe('conflict');
        expect(await store.mergeProposalBranch(doc, 'p1', reviewer)).toMatchObject({
          ok: false,
          reason: 'conflict',
        });
        expect(await mainOid()).toBe(before);
        expect(store.read(doc)).toBe(rewritten);
      });

      test(`gets its own history entry while the change is still in, first accepted ${form}`, async () => {
        await accept();
        const edited = store.read(doc).replace('Para C baseline.', 'Para C edited.');
        await store.write(doc, edited, author, 'update');
        const before = await store.history(doc);

        const result = await store.mergeProposalBranch(doc, 'p1', reviewer);
        expect(result).toEqual({ ok: true, oid: await mainOid() });
        expect(store.read(doc)).toBe(edited);
        const [latest, ...rest] = await store.history(doc);
        expect(latest).toMatchObject({ oid: await mainOid(), author: { name: 'bob' } });
        expect(latest?.message).toStartWith('accept-proposal: p1\n');
        expect(rest).toEqual(before);
      });
    }
  });

  test('mergeProposalBranch 3-way merges two non-overlapping proposals', async () => {
    const baseOid = await mainOid();
    const aProposed = INITIAL.replace('Para A baseline.', 'Para A from p1.');
    const cProposed = INITIAL.replace('Para C baseline.', 'Para C from p2.');
    await store.createProposalBranch(doc, baseOid, 'p1', aProposed, author);
    await store.createProposalBranch(doc, baseOid, 'p2', cProposed, author);

    const r1 = await store.mergeProposalBranch(doc, 'p1', author);
    expect(r1.ok).toBe(true);

    // p2's parent is the original baseOid, but
    // main has advanced, so this takes a 3-way merge.
    const r2 = await store.mergeProposalBranch(doc, 'p2', author);
    expect(r2.ok).toBe(true);
    const after = store.read(doc);
    expect(after).toContain('Para A from p1.');
    expect(after).toContain('Para C from p2.');
    expect(after).toContain('Para B baseline.');
  });

  test('history follows main and leaves out the proposal commits merged into it', async () => {
    const reviewer = { displayName: 'Bob', clientId: 'bob' };
    const uploadOid = await mainOid();
    const acceptedOids: string[] = [];
    for (const [id, letter] of [
      ['p1', 'A'],
      ['p2', 'B'],
      ['p3', 'C'],
    ] as const) {
      const proposed = INITIAL.replace(`Para ${letter} baseline.`, `Para ${letter} from ${id}.`);
      await store.createProposalBranch(doc, uploadOid, id, proposed, author);
    }
    for (const id of ['p1', 'p2', 'p3']) {
      const merged = await store.mergeProposalBranch(doc, id, reviewer);
      expect(merged).toMatchObject({ ok: true });
      if (merged.ok) acceptedOids.unshift(merged.oid);
    }

    const history = await store.history(doc);
    expect(history.map((e) => e.oid)).toEqual([...acceptedOids, uploadOid]);
    expect((await store.history(doc, { depth: 2 })).map((e) => e.oid)).toEqual(
      acceptedOids.slice(0, 2),
    );
  });

  test('history skips a save that left the document as it was', async () => {
    const uploadOid = await mainOid();
    await store.write(doc, INITIAL, author, 'update');
    expect(await mainOid()).not.toBe(uploadOid);
    const { oid } = await store.write(doc, `${INITIAL}\nMore.\n`, author, 'update');

    expect((await store.history(doc)).map((e) => e.oid)).toEqual([oid, uploadOid]);
  });

  test('mergeProposalBranch reports a conflict on overlapping edits', async () => {
    const baseOid = await mainOid();
    const aProposed = INITIAL.replace('Para B baseline.', 'Para B from p1.');
    const bProposed = INITIAL.replace('Para B baseline.', 'Para B from p2.');
    await store.createProposalBranch(doc, baseOid, 'p1', aProposed, author);
    await store.createProposalBranch(doc, baseOid, 'p2', bProposed, author);

    const r1 = await store.mergeProposalBranch(doc, 'p1', author);
    expect(r1.ok).toBe(true);

    const r2 = await store.mergeProposalBranch(doc, 'p2', author);
    expect(r2).toEqual({ ok: false, reason: 'conflict' });
    // Main must NOT have moved on a conflicted merge attempt.
    expect(store.read(doc)).toBe(aProposed);
  });

  test('mergeProposalBranch reports `absent` when the ref is gone', async () => {
    // Concurrent reject deletes the branch; a late accept should land on
    // a structured `{ ok: false, reason: 'absent' }` instead of throwing
    // out to the HTTP layer as a 500.
    const result = await store.mergeProposalBranch(doc, 'never-existed', author);
    expect(result).toEqual({ ok: false, reason: 'absent' });
  });

  test('deleteProposalBranch removes the ref; idempotent on a missing ref', async () => {
    const baseOid = await mainOid();
    await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      INITIAL.replace('Para B baseline.', 'edited'),
      author,
    );
    expect(await store.readProposalTip(doc, 'p1')).not.toBeNull();

    await store.deleteProposalBranch(doc, 'p1');
    expect(await store.readProposalTip(doc, 'p1')).toBeNull();

    // Idempotent: calling again on an absent ref is fine.
    await store.deleteProposalBranch(doc, 'p1');
    await store.deleteProposalBranch(doc, 'never-existed');
  });

  test('proposalMergeStatus reports clean/conflict/merged/absent', async () => {
    const baseOid = await mainOid();
    const cleanProposed = INITIAL.replace('Para A baseline.', 'Para A from p1.');
    const conflictA = INITIAL.replace('Para B baseline.', 'Para B from p2.');
    const conflictB = INITIAL.replace('Para B baseline.', 'Para B from p3.');

    await store.createProposalBranch(doc, baseOid, 'p1', cleanProposed, author);
    await store.createProposalBranch(doc, baseOid, 'p2', conflictA, author);
    await store.createProposalBranch(doc, baseOid, 'p3', conflictB, author);

    expect(await store.proposalMergeStatus(doc, 'p1')).toBe('clean');
    expect(await store.proposalMergeStatus(doc, 'absent-pid')).toBe('absent');

    // Accept p2 — that advances main and turns p3 into a conflict.
    const accepted = await store.mergeProposalBranch(doc, 'p2', author);
    expect(accepted.ok).toBe(true);

    // main's tip is p2's accept.
    expect(await store.proposalMergeStatus(doc, 'p2')).toBe('merged');
    expect(await store.proposalMergeStatus(doc, 'p3')).toBe('conflict');

    // Main has moved since p1 was written, so its accept is a merge commit.
    expect(await store.mergeProposalBranch(doc, 'p1', author)).toMatchObject({ ok: true });
    expect(await store.proposalMergeStatus(doc, 'p1')).toBe('merged');
    expect(await store.previewProposalMergeWithGit(doc, 'p1')).toEqual({
      ok: false,
      reason: 'merged',
    });

    const revised = store.read(doc).replace('Para A from p1.', 'Para A revised.');
    await store.createProposalBranch(doc, await mainOid(), 'p1', revised, author);
    expect(await store.proposalMergeStatus(doc, 'p1')).toBe('clean');
  });

  /**
   * A runtime image without `git` can't merge, which says nothing about
   * the proposal: reported as a conflict, it would look unresolvable.
   * Hiding the PATH reproduces exactly that deployment.
   */
  test('a missing `git` reports unavailable rather than conflict', async () => {
    const proposed = INITIAL.replace('Para C baseline.', 'Para C from x.');
    await store.createProposalBranch(doc, await mainOid(), 'x', proposed, author);

    const realPath = process.env.PATH;
    process.env.PATH = join(dir, 'no-binaries-here');
    try {
      // Nothing to merge while the document is still what it was written against.
      expect(await store.proposalMergeStatus(doc, 'x')).toBe('clean');

      await store.write(doc, INITIAL.replace('Title', 'New title'), author, 'update');
      const unavailable = { ok: false, reason: 'unavailable' } as const;
      expect(await store.proposalMergeStatus(doc, 'x')).toBe('unavailable');
      expect(await store.mergeProposalBranch(doc, 'x', author)).toEqual(unavailable);
      expect(await store.previewProposalMergeWithGit(doc, 'x')).toEqual(unavailable);
    } finally {
      // Assigning `undefined` back would leave the key defined (and under
      // Node would set the literal string "undefined"), so an unset PATH
      // has to be restored by deleting it.
      if (realPath === undefined) delete process.env.PATH;
      else process.env.PATH = realPath;
    }

    // With the binary back, the same proposal merges cleanly — nothing
    // about it was ever wrong.
    expect(await store.proposalMergeStatus(doc, 'x')).toBe('clean');
    expect((await store.mergeProposalBranch(doc, 'x', author)).ok).toBe(true);
    expect(store.read(doc)).toBe(proposed.replace('Title', 'New title'));
  });

  test('a merge moves main before it touches the file', async () => {
    // Killed in between, the accept is on main and accepting again finishes
    // it. The other way round its text would be in the file and nowhere else.
    const proposed = INITIAL.replace('Para C baseline.', 'Para C from x.');
    await store.createProposalBranch(doc, await mainOid(), 'x', proposed, author);
    await store.write(doc, INITIAL.replace('Title', 'New title'), author, 'update');
    const before = store.read(doc);

    const commit = git.commit;
    let fileAtCommit = '';
    const spy = spyOn(git, 'commit').mockImplementation((args) => {
      fileAtCommit = store.read(doc);
      return commit(args);
    });
    try {
      expect(await store.mergeProposalBranch(doc, 'x', author)).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
    expect(fileAtCommit).toBe(before);
    expect(store.read(doc)).toBe(proposed.replace('Title', 'New title'));
  });

  test('a merge reads no history from before the proposal', async () => {
    const repo = store.repoDir(doc.uid);
    const rootOid = await mainOid();
    await store.write(doc, INITIAL.replace('Para A baseline.', 'Para A edited.'), author, 'update');
    const proposed = store.read(doc).replace('Para C baseline.', 'Para C from x.');
    const { commitOid } = await store.createProposalBranch(
      doc,
      await mainOid(),
      'x',
      proposed,
      author,
    );
    const edited = store.read(doc).replace('Title', 'New title');
    await store.write(doc, `${edited}\nMore.\n`, author, 'update');
    const { oid: movedTo } = await store.write(doc, edited, author, 'update');

    // Walking back to it would fail from here on.
    rmSync(join(repo, '.git', 'objects', rootOid.slice(0, 2), rootOid.slice(2)));

    expect(await store.proposalMergeStatus(doc, 'x')).toBe('clean');
    expect(await store.mergeProposalBranch(doc, 'x', author)).toMatchObject({ ok: true });
    expect(store.read(doc)).toBe(proposed.replace('Title', 'New title'));
    const { commit } = await git.readCommit({ fs, dir: repo, oid: await mainOid() });
    expect(commit.parent).toEqual([movedTo, commitOid]);
  });

  test('accepting keeps a change that was undone after the proposal was written', async () => {
    const change = async (from: string, to: string) => {
      await store.write(doc, store.read(doc).replace(from, to), author, 'update');
    };
    const propose = async (id: string, from: string, to: string) => {
      const proposed = store.read(doc).replace(from, to);
      await store.createProposalBranch(doc, await mainOid(), id, proposed, author);
    };
    // Accepted late, the early proposal is a short way back from main to
    // a version older than the one `late` was written against. Merged from
    // that, `late` would appear to be what changed Para B.
    await propose('early', 'Para A baseline.', 'Para A from early.');
    await change('Para B baseline.', 'Para B changed.');
    await propose('late', 'Para C baseline.', 'Para C from late.');
    await change('Title', 'First title');
    await change('First title', 'New title');
    expect(await store.mergeProposalBranch(doc, 'early', author)).toMatchObject({ ok: true });
    await change('Para B changed.', 'Para B baseline.');

    expect(await store.mergeProposalBranch(doc, 'late', author)).toMatchObject({ ok: true });
    expect(store.read(doc)).toBe(
      INITIAL.replace('Title', 'New title')
        .replace('Para A baseline.', 'Para A from early.')
        .replace('Para C baseline.', 'Para C from late.'),
    );
  });

  test('previewProposalMergeWithGit materializes a native three-way merge without moving main', async () => {
    const baseOid = await mainOid();
    const aProposed = INITIAL.replace('Para A baseline.', 'Para A from main.');
    const cProposed = INITIAL.replace('Para C baseline.', 'Para C from proposal.');
    await store.createProposalBranch(doc, baseOid, 'p1', aProposed, author);
    await store.createProposalBranch(doc, baseOid, 'p2', cProposed, author);
    const originalP2Tip = await git.resolveRef({
      fs,
      dir: store.repoDir(doc.uid),
      ref: 'refs/proposals/p2',
    });

    const accepted = await store.mergeProposalBranch(doc, 'p1', author);
    expect(accepted.ok).toBe(true);
    const beforePreviewOid = await mainOid();

    const preview = await store.previewProposalMergeWithGit(doc, 'p2');
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.before).toContain('Para A from main.');
    expect(preview.after).toContain('Para A from main.');
    expect(preview.after).toContain('Para C from proposal.');
    expect(await mainOid()).toBe(beforePreviewOid);
    expect(store.read(doc)).toBe(preview.before);

    const rewrite = await store.rewriteProposalBranchToMergedSource(
      doc,
      'p2',
      preview.after,
      author,
      preview.mainOid,
    );
    expect(rewrite.ok).toBe(true);
    if (!rewrite.ok) return;
    expect(rewrite.baseOid).toBe(beforePreviewOid);
    expect(await git.resolveRef({ fs, dir: store.repoDir(doc.uid), ref: rewrite.backupRef })).toBe(
      originalP2Tip,
    );

    const newP2Tip = await git.resolveRef({
      fs,
      dir: store.repoDir(doc.uid),
      ref: 'refs/proposals/p2',
    });
    expect(newP2Tip).not.toBe(originalP2Tip);
    const { commit } = await git.readCommit({ fs, dir: store.repoDir(doc.uid), oid: newP2Tip });
    expect(commit.parent[0]).toBe(beforePreviewOid);
    expect(await store.readProposalTip(doc, 'p2')).toBe(preview.after);
    expect(await store.proposalMergeStatus(doc, 'p2')).toBe('clean');

    const acceptedRewrite = await store.mergeProposalBranch(doc, 'p2', author);
    expect(acceptedRewrite.ok).toBe(true);
    const { commit: accept } = await git.readCommit({
      fs,
      dir: store.repoDir(doc.uid),
      oid: await mainOid(),
    });
    expect(accept.parent).toEqual([beforePreviewOid]);
    expect(accept.tree).toBe(commit.tree);
    expect(store.read(doc)).toBe(preview.after);
  });

  test('readProposalTip returns null when the ref is gone', async () => {
    expect(await store.readProposalTip(doc, 'never')).toBeNull();
  });

  test('proposalMergeStatus and accept survive criss-cross accept histories', async () => {
    // Sequentially accepted sibling proposals build a merge-commit web
    // with several common ancestors, all but one of them redundant; a
    // merge that fails to reduce them refuses a proposal that merges
    // cleanly. Topology copied from a real repo:
    // five proposals branched at A, accepted one by one (as is, then 3-way
    // merges), with X branched from the intermediate merge commit M2.
    const paras = [1, 2, 3, 4, 5, 6].map((n) => `Para ${n} baseline.`);
    const base = `# Title\n\n${paras.join('\n\n')}\n`;
    await store.write(doc, base, author, 'update');
    const baseOid = await mainOid();
    const edit = (n: number) => base.replace(`Para ${n} baseline.`, `Para ${n} edited.`);

    for (const n of [1, 2, 3, 4, 5]) {
      await store.createProposalBranch(doc, baseOid, `p${n}`, edit(n), author);
    }
    expect((await store.mergeProposalBranch(doc, 'p1', author)).ok).toBe(true);
    expect((await store.mergeProposalBranch(doc, 'p2', author)).ok).toBe(true);

    const m2Oid = await mainOid();
    const xProposed = store.read(doc).replace('Para 6 baseline.', 'Para 6 from x.');
    await store.createProposalBranch(doc, m2Oid, 'x', xProposed, author);

    expect((await store.mergeProposalBranch(doc, 'p3', author)).ok).toBe(true);
    expect((await store.mergeProposalBranch(doc, 'p4', author)).ok).toBe(true);
    expect((await store.mergeProposalBranch(doc, 'p5', author)).ok).toBe(true);

    expect(await store.proposalMergeStatus(doc, 'x')).toBe('clean');

    const accepted = await store.mergeProposalBranch(doc, 'x', author);
    expect(accepted.ok).toBe(true);
    const after = store.read(doc);
    for (const n of [1, 2, 3, 4, 5]) expect(after).toContain(`Para ${n} edited.`);
    expect(after).toContain('Para 6 from x.');
  });

  test('mergeProposalBranch updates the working tree on a 3-way merge', async () => {
    const baseOid = await mainOid();
    await store.createProposalBranch(
      doc,
      baseOid,
      'p1',
      INITIAL.replace('Para A baseline.', 'A!'),
      author,
    );
    await store.createProposalBranch(
      doc,
      baseOid,
      'p2',
      INITIAL.replace('Para C baseline.', 'C!'),
      author,
    );
    await store.mergeProposalBranch(doc, 'p1', author);
    await store.mergeProposalBranch(doc, 'p2', author);

    // read() reads the working tree directly — must reflect both edits.
    const after = store.read(doc);
    expect(after).toContain('A!');
    expect(after).toContain('C!');
  });
});
