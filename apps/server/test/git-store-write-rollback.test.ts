import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs, { chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as git from 'isomorphic-git';
import { type DocLocator, GitStore } from '../src/git-store.js';

/**
 * A save that fails to commit must leave the working file as it was:
 * `read()` serves that file, so anything else shows readers text git never
 * recorded, and refuses the next `writeIfCurrent` as a concurrent change.
 * Failure is injected through file permissions, which root ignores, hence
 * the skip.
 */
describe.skipIf(process.getuid?.() === 0)('GitStore write rollback', () => {
  let dir: string;
  let store: GitStore;
  const doc: DocLocator = { uid: 'doc-1', format: 'markdown' };
  const author = { displayName: 'Alice', clientId: 'alice' };
  const INITIAL = '# Title\n\nCommitted text.\n';

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mdn-rollback-'));
    store = new GitStore(dir);
    await store.init();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Fails the commit at its last step, moving `main`, after the file is
   * written and staged. A read-only object store would not: the objects an
   * accept writes can already exist, and then nothing new is written.
   */
  async function withReadOnlyMain(run: () => Promise<unknown>): Promise<void> {
    const ref = join(store.repoDir(doc.uid), '.git', 'refs', 'heads', 'main');
    chmodSync(ref, 0o400);
    try {
      await run();
    } finally {
      chmodSync(ref, 0o600);
    }
  }

  async function workingTreeClean(): Promise<boolean> {
    const matrix = await git.statusMatrix({ fs, dir: store.repoDir(doc.uid) });
    return matrix.every(([, head, workdir, stage]) => head === workdir && workdir === stage);
  }

  test('a failed save leaves the source, the index and the next save as they were', async () => {
    await store.write(doc, INITIAL, author, 'upload');
    await withReadOnlyMain(async () => {
      await expect(store.write(doc, '# Title\n\nLost.\n', author, 'update')).rejects.toThrow();
    });
    expect(store.read(doc)).toBe(INITIAL);
    expect(await workingTreeClean()).toBe(true);

    const retried = await store.writeIfCurrent(
      doc,
      INITIAL,
      '# Title\n\nSaved.\n',
      author,
      'update',
    );
    expect(retried).not.toBeNull();
    expect(store.read(doc)).toBe('# Title\n\nSaved.\n');
  });

  test('a failed first save leaves no file behind', async () => {
    // A new document's repo exists, with only its init commit, before the
    // first save commits anything.
    await (store as unknown as { ensureDocRepo(uid: string): Promise<void> }).ensureDocRepo(
      doc.uid,
    );
    await withReadOnlyMain(async () => {
      await expect(store.write(doc, INITIAL, author, 'upload')).rejects.toThrow();
    });
    expect(existsSync(join(store.repoDir(doc.uid), 'document.md'))).toBe(false);
    await store.write(doc, INITIAL, author, 'upload');
    expect(store.read(doc)).toBe(INITIAL);
  });

  test('a failed three-way accept leaves the source as it was', async () => {
    const base = '# Title\n\nPara A.\n\nPara B.\n';
    const { oid: baseOid } = await store.write(doc, base, author, 'upload');
    const proposed = base.replace('Para B.', 'Para B from x.');
    await store.createProposalBranch(doc, baseOid, 'x', proposed, author);
    await store.write(doc, base.replace('Para A.', 'Para A, edited.'), author, 'update');
    const before = store.read(doc);

    await withReadOnlyMain(async () => {
      await expect(store.mergeProposalBranch(doc, 'x', author)).rejects.toThrow();
    });
    expect(store.read(doc)).toBe(before);
    expect(await workingTreeClean()).toBe(true);

    expect((await store.mergeProposalBranch(doc, 'x', author)).ok).toBe(true);
    expect(store.read(doc)).toContain('Para B from x.');
  });

  /** Keeps a checkout from replacing the document file, in place or by rename. */
  async function withFrozenWorkingTree(run: () => Promise<unknown>): Promise<void> {
    const repo = store.repoDir(doc.uid);
    const file = join(repo, 'document.md');
    chmodSync(file, 0o400);
    chmodSync(repo, 0o500);
    try {
      await run();
    } finally {
      chmodSync(repo, 0o700);
      chmodSync(file, 0o600);
    }
  }

  const mainOid = () => git.resolveRef({ fs, dir: store.repoDir(doc.uid), ref: 'main' });

  for (const kind of ['unmerged', 'three-way'] as const) {
    test(`an accept (${kind}) whose checkout fails moves main back`, async () => {
      const base = '# Title\n\nPara A.\n\nPara B.\n';
      await store.write(doc, base, author, 'upload');
      const branchedAt = await mainOid();
      await store.createProposalBranch(
        doc,
        branchedAt,
        'x',
        base.replace('Para B.', 'Para B from x.'),
        author,
      );
      if (kind === 'three-way') {
        await store.write(doc, base.replace('Para A.', 'Para A, edited.'), author, 'update');
      }
      const before = store.read(doc);
      const mainBefore = await mainOid();

      await withFrozenWorkingTree(async () => {
        await expect(store.mergeProposalBranch(doc, 'x', author)).rejects.toThrow();
      });
      expect(await mainOid()).toBe(mainBefore);
      expect(store.read(doc)).toBe(before);
      expect(await workingTreeClean()).toBe(true);

      expect((await store.mergeProposalBranch(doc, 'x', author)).ok).toBe(true);
      expect(store.read(doc)).toContain('Para B from x.');
      if (kind === 'three-way') expect(store.read(doc)).toContain('Para A, edited.');
    });
  }
});
