import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import nodeFs, {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import * as git from 'isomorphic-git';
import { mergeThreeWay } from './conflict.js';
import type { DocumentFormat } from './db.js';

const execFileAsync = promisify(execFile);

/**
 * Attempts at writing one object into a repo `gc` is reaping in parallel.
 *
 * isomorphic-git writes a loose object by writing `objects/XX/<rest>`,
 * and if that fails creating `objects/XX/` and writing once more. `gc`
 * packs the loose objects away and then removes the fanout directories
 * it emptied, so it can delete `objects/XX/` in the gap between that
 * mkdir and that second write. isomorphic-git has no third attempt, so
 * the write fails with ENOENT and takes the save down with it.
 *
 * One more attempt would not settle it: a `gc` run walks those
 * directories twice, once when `repack -d` prunes the objects it just
 * packed and again in `prune`. Four leaves three chances to recreate the
 * directory — one more than `gc` can take it away — and gets there
 * without leaning on isomorphic-git's own retry to make up a shortfall.
 * Retrying costs nothing and risks nothing: an object's path is its
 * content, so writing it again writes the same bytes to the same place.
 */
const GC_RACE_WRITE_ATTEMPTS = 4;

type WriteFileArgs = Parameters<typeof nodeFs.promises.writeFile>;

async function writeCreatingReapedDirs(...args: WriteFileArgs): Promise<void> {
  const file = args[0];
  for (let attempt = 1; ; attempt++) {
    try {
      return await nodeFs.promises.writeFile(...args);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      if (!missing || typeof file !== 'string' || attempt === GC_RACE_WRITE_ATTEMPTS) throw err;
      await nodeFs.promises.mkdir(dirname(file), { recursive: true });
    }
  }
}

/**
 * A directory listing without `.git` in it.
 *
 * isomorphic-git's checkout walks the working tree and nothing in that
 * walk leaves `.git` out, so it lists everything in there too, and since
 * 1.44 it stats each entry before descending. `gc` removes the fanout
 * directories it emptied, so one can vanish between the listing and the
 * stat, and the checkout — an accept — fails with ENOENT. isomorphic-git
 * reaches what is inside `.git` by path, never by listing the directory
 * that holds it, so hiding it from listings costs it nothing.
 */
async function readdirWithoutGitDir(path: nodeFs.PathLike): Promise<string[]> {
  // isomorphic-git asks for plain names only.
  return (await nodeFs.promises.readdir(path)).filter((name) => name !== '.git');
}

/**
 * The filesystem isomorphic-git works through in this module — the real
 * one, with the write and the listing above swapped in.
 *
 * Deliberately named `fs`, and deliberately the only `fs` in scope that
 * isomorphic-git could be handed: packing runs concurrently with writes
 * on purpose (see `noteWriteForMaintenance`), so a call that reached
 * past this to `node:fs` would be the one that fails under `gc`.
 *
 * Delegates by reference rather than copying `nodeFs.promises`: which
 * methods isomorphic-git binds is its business, and a copy would freeze
 * today's answer.
 */
const fs = {
  promises: new Proxy(nodeFs.promises, {
    get: (target, prop, receiver) => {
      if (prop === 'writeFile') return writeCreatingReapedDirs;
      if (prop === 'readdir') return readdirWithoutGitDir;
      return Reflect.get(target, prop, receiver);
    },
  }),
};

/**
 * Loose objects a doc repo may accumulate before it is packed.
 *
 * `git gc --auto` is not used to make this decision. Its threshold
 * defaults to 6700 and, worse, it estimates the count by sampling a
 * single fanout directory — both tuned for repos full of small objects.
 * These repos are the opposite: a whole document snapshot per edit, so
 * objects run to hundreds of kilobytes and there are comparatively few
 * of them. One measured repo held 158 MB across 4768 loose objects —
 * under git's threshold, so its heuristic would never have fired — and
 * packed to 3.0 MB in three seconds. Counting exactly is cheap and means
 * the policy is ours rather than a guess made for a different workload.
 */
const DEFAULT_GC_LOOSE_OBJECTS = 512;

/**
 * Commits between packing checks.
 *
 * The check is a process spawn and usually decides to do nothing, so
 * asking only every so often keeps it off the ordinary write. It costs
 * nothing in responsiveness: the threshold above is what decides when
 * packing happens, so a late check just packs slightly more at once.
 */
const DEFAULT_WRITES_PER_MAINTENANCE_CHECK = 50;

/**
 * `git gc`, minus packing refs.
 *
 * `pack-refs --prune` moves a ref into `packed-refs` and then deletes the
 * loose file, while isomorphic-git resolves a ref by loading
 * `packed-refs` first and only then reading the loose file. A gc landing
 * between the two hands it the ref's old packed value — or nothing at
 * all, on the repo's first pack — and a write built on that `main`
 * drops whatever came after. Refs were never the bulk of these repos;
 * the objects are, and those still pack.
 */
const GC_ARGS = ['-c', 'gc.packRefs=false', 'gc', '--quiet'];

/** Tuning for the automatic repo packing described above. */
export interface GitStoreMaintenanceOptions {
  /** Loose objects tolerated before a repo is packed. */
  looseObjectLimit?: number;
  /** Commits between checks of that limit. */
  everyWrites?: number;
}

/**
 * Per-document git storage. Each document lives in its own repo at
 * `<reposBaseDir>/<uid>/`, with the source pinned to a fixed in-repo
 * filename (`document.md`, `document.adoc` or `document.html`).
 *
 * Operations take a `DocLocator` ({ uid, format }) so callers can pass
 * a `DocumentRow` directly. All writes for a given uid serialize through
 * a per-doc async mutex. Reads stay outside the lock because writes are
 * atomic at the filesystem level: we stage to a sibling `.tmp` file and
 * `rename()` it over the target, so a concurrent reader sees either the
 * old inode or the fully-written new one — never a 0-byte or partially
 * filled file. Same precedent as `FsBlobStore.put()`.
 *
 * The class is a thin facade over isomorphic-git. New per-doc repos are
 * lazily initialized on first write; subsequent writes reuse the same
 * directory without re-initing.
 */
export class GitStore {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly initialized = new Set<string>();
  /** Commits since this uid was last checked for packing. */
  private readonly writesSinceMaintenance = new Map<string, number>();
  /** Tail of the chained background packing; see `whenMaintenanceSettled`. */
  private pendingMaintenance: Promise<void> = Promise.resolve();
  private warnedGcUnavailable = false;

  private readonly looseObjectLimit: number;
  private readonly writesPerMaintenanceCheck: number;

  constructor(
    private readonly reposBaseDir: string,
    maintenance: GitStoreMaintenanceOptions = {},
  ) {
    this.looseObjectLimit = maintenance.looseObjectLimit ?? DEFAULT_GC_LOOSE_OBJECTS;
    this.writesPerMaintenanceCheck =
      maintenance.everyWrites ?? DEFAULT_WRITES_PER_MAINTENANCE_CHECK;
  }

  /**
   * Ensure the base directory exists. Per-doc repos are created lazily
   * on first write; nothing else happens here.
   */
  async init(): Promise<void> {
    mkdirSync(this.reposBaseDir, { recursive: true });
  }

  /** Absolute path of a doc's repo dir. Public for migration helpers. */
  repoDir(uid: string): string {
    return join(this.reposBaseDir, uid);
  }

  /** Fixed in-repo filename for the given format. */
  private filename(format: DocumentFormat): string {
    if (format === 'asciidoc') return 'document.adoc';
    return format === 'html' ? 'document.html' : 'document.md';
  }

  private filepath(doc: DocLocator): string {
    return join(this.repoDir(doc.uid), this.filename(doc.format));
  }

  /**
   * Serialize work for a single doc. Concurrent writes / accepts on the
   * same uid wait their turn; different uids run in parallel.
   */
  private async withLock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(uid) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // Track a swallowed version so a thrown error doesn't poison
    // subsequent calls in the chain.
    const tracker = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(uid, tracker);
    try {
      return await next;
    } finally {
      if (this.chains.get(uid) === tracker) {
        this.chains.delete(uid);
      }
    }
  }

  private async ensureDocRepo(uid: string): Promise<void> {
    if (this.initialized.has(uid)) return;
    const dir = this.repoDir(uid);
    mkdirSync(dir, { recursive: true });
    const gitDir = join(dir, '.git');
    if (!existsSync(gitDir)) {
      await git.init({ fs, dir, defaultBranch: 'main' });
      // Seed with an empty marker commit so log() works before the
      // first real write.
      writeFileSync(join(dir, '.marginalia-root'), 'marginalia repo\n');
      await git.add({ fs, dir, filepath: '.marginalia-root' });
      await git.commit({
        fs,
        dir,
        message: 'init',
        author: { name: 'marginalia', email: 'system@marginalia.local' },
      });
    }
    this.initialized.add(uid);
  }

  private async restoreMainAfterFailedRevert(dir: string, originalError?: unknown): Promise<void> {
    try {
      await execFileAsync('git', ['reset', '--hard', 'main'], { cwd: dir });
    } catch (cleanupError) {
      const errors = originalError === undefined ? [cleanupError] : [originalError, cleanupError];
      throw new AggregateError(
        errors,
        'Git revert failed and the document repository could not be restored to main',
      );
    }
  }

  read(doc: DocLocator): string {
    return readFileSync(this.filepath(doc), 'utf8');
  }

  /** Changes whenever the source does, without reading it; null with no source yet. */
  sourceStamp(doc: DocLocator): string | null {
    try {
      const st = statSync(this.filepath(doc));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  async write(
    doc: DocLocator,
    content: string,
    author: { displayName: string; clientId: string },
    action: 'upload' | 'update' | 'restore' | 'accept-proposal',
    meta: { proposalId?: string; restoredFromOid?: string; commitMessage?: string } = {},
  ): Promise<{ oid: string }> {
    return this.withLock(doc.uid, async () => {
      return this.writeUnlocked(doc, content, author, action, meta);
    });
  }

  /**
   * Write only when the document still has the source the caller read.
   * The compare and commit share the document mutex, closing the small
   * read-then-PUT race for scoped editors that merge their change into the
   * latest source before saving.
   */
  async writeIfCurrent(
    doc: DocLocator,
    expectedContent: string,
    content: string,
    author: { displayName: string; clientId: string },
    action: 'update' | 'restore',
    meta: { restoredFromOid?: string; commitMessage?: string } = {},
  ): Promise<{ oid: string } | null> {
    return this.withLock(doc.uid, async () => {
      let current = '';
      try {
        current = this.read(doc);
      } catch {
        return null;
      }
      if (current !== expectedContent) return null;
      return this.writeUnlocked(doc, content, author, action, meta);
    });
  }

  private async writeUnlocked(
    doc: DocLocator,
    content: string,
    author: { displayName: string; clientId: string },
    action: 'upload' | 'update' | 'restore' | 'accept-proposal',
    meta: { proposalId?: string; restoredFromOid?: string; commitMessage?: string },
  ): Promise<{ oid: string }> {
    await this.ensureDocRepo(doc.uid);
    const dir = this.repoDir(doc.uid);
    const filename = this.filename(doc.format);
    const subject =
      action === 'accept-proposal'
        ? `${action}: ${meta.proposalId ?? doc.uid}`
        : `${action}: ${doc.uid}`;
    const trailers = [
      `X-Marginalia-Client-ID: ${author.clientId}`,
      meta.proposalId ? `X-Marginalia-Proposal-ID: ${meta.proposalId}` : null,
      meta.restoredFromOid ? `X-Marginalia-Restored-From: ${meta.restoredFromOid}` : null,
    ].filter((line): line is string => Boolean(line));
    const sanitizedCommitMessage = meta.commitMessage
      ? meta.commitMessage
          .split('\n')
          .filter((line) => !line.trim().startsWith('X-Marginalia-'))
          .join('\n')
          .trim() || undefined
      : undefined;
    const bodyParts = sanitizedCommitMessage
      ? [sanitizedCommitMessage, trailers.join('\n')]
      : [trailers.join('\n')];
    const oid = await commitFile(dir, filename, content, () =>
      git.commit({
        fs,
        dir,
        message: `${subject}\n\n${bodyParts.join('\n\n')}\n`,
        author: {
          name: author.clientId,
          email: `${author.clientId}@marginalia.local`,
        },
      }),
    );
    this.noteWriteForMaintenance(doc.uid);
    return { oid };
  }

  /**
   * Count a write towards housekeeping, and every so often pack the
   * repo if it has accumulated enough loose objects. Called from every
   * path that writes objects — saves, proposal branches, accepts,
   * reverts — because a document that is only ever reviewed never sees
   * a plain save, and its repo has to pack itself all the same.
   *
   * isomorphic-git only ever writes loose objects and loose refs, and
   * nothing else here packs them, so without this a doc repo grows
   * without bound: one measured repo reached 158 MB of loose objects and
   * 932 refs for a document whose packed form is 3 MB.
   *
   * Deliberately not awaited. Packing is housekeeping — it must not slow
   * a save down, must not hold the per-doc lock, and must never turn a
   * successful commit into a failed request.
   *
   * Which means `gc` runs while isomorphic-git is still writing to the
   * same repo, and most of what it does is safe there: git takes its own
   * lock, keeps recent unreachable objects, and a loose object it packs
   * away is still found — reads fall through to the packfile. Two things
   * are not safe. Packing refs races isomorphic-git's ref lookup, so it
   * is switched off (`GC_ARGS`). And the empty `objects/XX/` directories
   * gc reaps behind itself can strand a write that was about to use
   * one, or a checkout that had just listed one. That is what the `fs`
   * at the top of this file exists to absorb; without it, packing a busy
   * document fails the save or the accept that provoked it.
   */
  private noteWriteForMaintenance(uid: string): void {
    // Check on the first write this process makes to a document, then
    // every `writesPerMaintenanceCheck` after. The first check is what
    // heals a repo that grew large before any of this existed: it is
    // already over the limit and would otherwise have to wait for fifty
    // more edits to find out. On a fresh repo it costs one `count-objects`
    // and does nothing.
    const seenBefore = this.writesSinceMaintenance.has(uid);
    const writes = (this.writesSinceMaintenance.get(uid) ?? 0) + 1;
    if (seenBefore && writes < this.writesPerMaintenanceCheck) {
      this.writesSinceMaintenance.set(uid, writes);
      return;
    }
    this.writesSinceMaintenance.set(uid, 0);
    // Chained rather than fired in parallel: several busy documents
    // should not pack at once, and it gives `whenMaintenanceSettled` a
    // single thing to wait on.
    this.pendingMaintenance = this.pendingMaintenance.then(() => this.autoGc(uid));
  }

  /**
   * Settles once background packing started by recent writes has
   * finished.
   *
   * Nothing on the request path waits for this — that is the whole point
   * of the scheduling above. It exists so a caller that needs the repo
   * quiet can have it: a test asserting the packing actually happened,
   * or a shutdown that would rather not leave a gc half-done.
   */
  async whenMaintenanceSettled(): Promise<void> {
    await this.pendingMaintenance;
  }

  /**
   * Pack one repo, but only once it has crossed the loose-object limit.
   *
   * Never `--prune=now`. Accepting a proposal deliberately keeps its
   * branch, because for a three-way accept that ref is the only thing
   * holding the authored tip reachable; git's default two-week prune
   * grace is the safety net for the window in which a ref is being
   * rewritten. Packing is the win here — pruning is not worth the risk.
   */
  private async autoGc(uid: string): Promise<void> {
    const dir = this.repoDir(uid);
    // The repo can go away while this sits queued — the document was
    // deleted, or a test tore its fixture down. There is nothing to pack
    // and, importantly, nothing wrong: a vanished directory makes git
    // fail in a way that reads exactly like a missing binary.
    if (!existsSync(dir)) return;
    try {
      if ((await this.looseObjectCount(dir)) < this.looseObjectLimit) return;
      await execFileAsync('git', GC_ARGS, { cwd: dir });
      // A pack leaves no loose objects behind, so the next check is a
      // cheap no-op until another `looseObjectLimit` have accumulated.
    } catch (err) {
      // Same race, lost a moment later.
      if (!existsSync(dir)) return;
      if (this.warnedGcUnavailable) return;
      this.warnedGcUnavailable = true;
      // Message only — a spawn failure's stack points at node internals
      // and buries the one line that says what to fix. Same shape as the
      // `git merge-file` warning in conflict.ts.
      console.error(
        '[marginalia] `git gc` is unavailable, so document repos will keep growing as loose objects. Install git in the runtime image. Cause:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * Exact number of loose objects in a repo.
   *
   * `count-objects -v` reports the real count rather than the sampled
   * estimate `gc --auto` works from, which matters here: these repos
   * hold few, very large objects, and a sample of one fanout directory
   * is mostly noise at that scale.
   */
  private async looseObjectCount(dir: string): Promise<number> {
    const { stdout } = await execFileAsync('git', ['count-objects', '-v'], { cwd: dir });
    const match = /^count: (\d+)$/m.exec(stdout);
    return match ? Number(match[1]) : 0;
  }

  /**
   * Pack one document's repo now, waiting for it to finish.
   *
   * The scheduled path above is throttled and fire-and-forget, which is
   * right for a live server and useless to a caller that needs the repo
   * packed before it looks at it — a one-off migration over existing
   * repos, or a test. Same `gc` invocation, same refusal to prune.
   */
  async packNow(uid: string): Promise<void> {
    this.writesSinceMaintenance.set(uid, 0);
    await execFileAsync('git', GC_ARGS, { cwd: this.repoDir(uid) });
  }

  /**
   * Delete a doc's repo entirely. Called when the document itself is
   * deleted — the repo *is* the document's history, so dropping the
   * directory drops the history with it. No commit is made; no readers
   * remain.
   */
  async destroyDocRepo(uid: string): Promise<void> {
    return this.withLock(uid, async () => {
      const dir = this.repoDir(uid);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
      this.initialized.delete(uid);
      // Same reason as `initialized`: nothing else prunes this, so a
      // server that churns through documents would keep a counter per
      // uid it had ever written to, for as long as it ran.
      this.writesSinceMaintenance.delete(uid);
    });
  }

  /**
   * Copy a document's whole repository into another document's slot —
   * every commit, every branch, every proposal ref.
   *
   * Proposal refs are named after the comment that owns them, and a
   * copy re-mints comment ids (the column is a global primary key), so
   * each live one is rewritten to its new name. The
   * `refs/proposals-original/*` backups are deliberately left under
   * their old names: nothing ever reads them back, they exist only to
   * keep superseded commits from being collected, and that job does not
   * depend on what they are called.
   *
   * Runs under the source's lock so it cannot copy a half-written tree.
   * The destination needs no lock — its uid is not in the database yet,
   * so nothing else can reach it.
   */
  async forkDocRepo(
    srcUid: string,
    destUid: string,
    proposalIds: ReadonlyMap<string, string>,
  ): Promise<void> {
    return this.withLock(srcUid, async () => {
      const src = this.repoDir(srcUid);
      if (!existsSync(src)) throw new Error(`no repository for ${srcUid}`);
      const dir = this.repoDir(destUid);
      rmSync(dir, { recursive: true, force: true });
      cpSync(src, dir, { recursive: true });

      for (const [oldId, newId] of proposalIds) {
        let oid: string;
        try {
          oid = await git.resolveRef({ fs, dir, ref: proposalRef(oldId) });
        } catch {
          // Accepted and rejected proposals keep no branch. Their rows
          // still copy; there is just no ref to carry across.
          continue;
        }
        await git.writeRef({ fs, dir, ref: proposalRef(newId), value: oid, force: true });
        await git.deleteRef({ fs, dir, ref: proposalRef(oldId) });
      }
      this.initialized.add(destUid);
    });
  }

  /**
   * Commits that changed the doc file, newest first. Accepts are listed
   * even when the text was already in, so each can be seen and undone.
   *
   * Follows first parents only, which is the line of versions the
   * document itself went through. The second parent of a three-way accept
   * is the proposal's own commit. It is written when the proposal is made
   * and already reads `accept-proposal:`, so `git.log`, which visits every
   * parent, lists it as an accept by the proposer.
   *
   * `depth` bounds the walk for callers that only want the newest few
   * entries. It counts entries, not commits visited, so commits that are
   * not listed don't consume it. Worth bounding: unbounded, this
   * inflates every commit and tree on main, which on a doc with hundreds
   * of revisions costs more than the rest of the request put together.
   */
  async history(doc: DocLocator, opts?: { depth?: number }): Promise<HistoryEntry[]> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return [];
    const filename = this.filename(doc.format);
    // Shared by the whole walk, or every read loads the pack index anew.
    const cache = {};
    type Version = { oid: string; commit: git.CommitObject; fileOid: string | undefined };
    const load = async (oid: string): Promise<Version> => {
      const { commit } = await git.readCommit({ fs, dir, oid, cache });
      const { tree } = await git.readTree({ fs, dir, oid: commit.tree, cache });
      return { oid, commit, fileOid: tree.find((e) => e.path === filename)?.oid };
    };

    const entries: HistoryEntry[] = [];
    let current = await load(await this.mainOid(doc));
    for (;;) {
      const { oid, commit, fileOid } = current;
      const parentOid = commit.parent[0];
      const parent = parentOid ? await load(parentOid) : null;
      const listed = fileOid !== parent?.fileOid || commit.message.startsWith(ACCEPT_SUBJECT);
      if (fileOid && listed) {
        entries.push({
          oid,
          message: commit.message,
          author: { name: commit.author.name, email: commit.author.email },
          timestamp: commit.author.timestamp * 1000,
        });
      }
      if (!parent || entries.length === opts?.depth) return entries;
      current = parent;
    }
  }

  /**
   * The newest commit on main that accepted `proposalId`, if there is one
   * within `depth` commits of the head.
   *
   * Every way an accept lands — as is, through iso-git's three-way merge
   * or the native merge-file fallback — puts a commit on main whose
   * message carries the proposal's `X-Marginalia-Proposal-ID` trailer,
   * so the trailer is the one signal common to all three. Bounded
   * because a proposal that never landed would otherwise cost a walk of
   * the whole history every time someone retries it.
   */
  async findAcceptCommit(
    doc: DocLocator,
    proposalId: string,
    depth = 500,
  ): Promise<{ oid: string; parentOid: string | null } | null> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return null;
    const trailer = `X-Marginalia-Proposal-ID: ${proposalId}`;
    let entries: Awaited<ReturnType<typeof git.log>>;
    try {
      entries = await git.log({ fs, dir, ref: 'main', depth });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const lines = entry.commit.message.split('\n');
      if (!lines[0]?.startsWith('accept-proposal: ')) continue;
      if (!lines.some((line) => line.trim() === trailer)) continue;
      return { oid: entry.oid, parentOid: entry.commit.parent[0] ?? null };
    }
    return null;
  }

  async diffAt(doc: DocLocator, oid: string): Promise<{ before: string; after: string } | null> {
    const after = await this.tryReadAt(doc, oid);
    if (after === null) return null;

    let parentOid: string | undefined;
    try {
      const { commit } = await git.readCommit({ fs, dir: this.repoDir(doc.uid), oid });
      parentOid = commit.parent[0];
    } catch {
      return null;
    }

    const before = parentOid ? ((await this.tryReadAt(doc, parentOid)) ?? '') : '';
    return { before, after };
  }

  /**
   * Revert one document commit on top of the current main branch.
   *
   * This deliberately delegates patch inversion to native Git instead of
   * replacing the document with the target commit's parent snapshot. That
   * means an older plain edit can be undone without discarding unrelated
   * changes committed after it. A conflicting inverse patch leaves main and
   * the working tree untouched.
   */
  async revertCommit(
    doc: DocLocator,
    targetOid: string,
    identity: { displayName: string; clientId: string },
  ): Promise<RevertCommitResult> {
    return this.withLock(doc.uid, async () => {
      await this.ensureDocRepo(doc.uid);
      const dir = this.repoDir(doc.uid);
      const mainOid = await git.resolveRef({ fs, dir, ref: 'main' });
      const isReachable =
        mainOid === targetOid ||
        (await git.isDescendent({ fs, dir, oid: mainOid, ancestor: targetOid }));
      if (!isReachable) return { ok: false, reason: 'absent' };

      const before = this.read(doc);
      try {
        await execFileAsync('git', ['revert', '--no-commit', targetOid], { cwd: dir });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, reason: 'unavailable' };
        }
        // A failed revert can leave conflict stages and a partly written
        // working tree. This repo contains only Marginalia-managed document
        // state, and the per-document lock prevents a concurrent save, so
        // restoring main here is both safe and necessary before returning.
        await this.restoreMainAfterFailedRevert(dir, err);
        return { ok: false, reason: 'conflict' };
      }

      const after = this.read(doc);
      if (after === before) {
        await this.restoreMainAfterFailedRevert(dir);
        return { ok: false, reason: 'empty' };
      }

      const message =
        `revert: ${targetOid}\n\n` +
        `X-Marginalia-Client-ID: ${identity.clientId}\n` +
        `X-Marginalia-Reverted-Oid: ${targetOid}\n`;
      const commitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: identity.clientId,
        GIT_AUTHOR_EMAIL: `${identity.clientId}@marginalia.local`,
        GIT_COMMITTER_NAME: identity.clientId,
        GIT_COMMITTER_EMAIL: `${identity.clientId}@marginalia.local`,
      };
      try {
        await execFileAsync('git', ['commit', '-m', message], { cwd: dir, env: commitEnv });
      } catch (err) {
        await this.restoreMainAfterFailedRevert(dir, err);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, reason: 'unavailable' };
        }
        throw err;
      }

      const oid = await git.resolveRef({ fs, dir, ref: 'main' });
      this.noteWriteForMaintenance(doc.uid);
      return { ok: true, oid, before, after };
    });
  }

  /** Main's current tip oid for this doc. Throws if the repo isn't initialized. */
  async mainOid(doc: DocLocator): Promise<string> {
    return git.resolveRef({ fs, dir: this.repoDir(doc.uid), ref: 'main' });
  }

  /**
   * Serialize main's full commit history as a git packfile, for embedding
   * in an export bundle. Returns null when the doc has no repo yet.
   *
   * Only objects reachable from main are packed — proposal branches are
   * deliberately excluded, because `refs/proposals/<id>` is keyed by a
   * comment id that import regenerates, and open proposals are rebuilt
   * from their bundled `proposed_text` anyway.
   *
   * `packObjects` packs exactly the oids it is handed (no reachability
   * walk of its own), so the caller-side walk below has to enumerate
   * every commit, tree, and blob itself.
   *
   * `commits` counts everything on main, including the seed commit that
   * `history()` filters out — it describes the pack, not the timeline.
   */
  async exportHistoryPack(
    doc: DocLocator,
  ): Promise<{ pack: Uint8Array; headOid: string; commits: number } | null> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return null;
    let headOid: string;
    try {
      headOid = await git.resolveRef({ fs, dir, ref: 'main' });
    } catch {
      return null;
    }

    const commits = await git.log({ fs, dir, ref: 'main' });
    const oids = new Set<string>();
    for (const entry of commits) {
      oids.add(entry.oid);
      await this.collectTreeObjects(dir, entry.commit.tree, oids);
    }

    const { packfile } = await git.packObjects({ fs, dir, oids: [...oids], write: false });
    if (!packfile) return null;
    return { pack: packfile, headOid, commits: commits.length };
  }

  /**
   * Same pack as `exportHistoryPack`, delivered as a stream from native
   * `git pack-objects` instead of a buffer.
   *
   * Worth the second implementation because the buffered one is not
   * merely slower: `isomorphic-git` inflates every object, deflates it
   * again, and holds all of them plus the concatenated result in memory.
   * Measured on a 309-commit document that costs ~136 MB to produce a
   * 12.7 MB pack, which is most of the way to the deploy's 512 MB
   * container limit before the bundle around it is even serialized.
   * Native git streams the pack out as it builds it, and deltifies it,
   * so the export's memory stops scaling with document history.
   *
   * Returns null when there's no repo, no main ref, or no usable native
   * git — callers fall back to `exportHistoryPack`. Deliberately no
   * warning on that path: unlike a failed merge it costs the caller
   * nothing but memory, and `mergeThreeWay` in `conflict.js` already
   * says the one useful thing about a runtime with no git in it.
   */
  async openHistoryPackStream(doc: DocLocator): Promise<HistoryPackStream | null> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return null;
    let headOid: string;
    try {
      headOid = await git.resolveRef({ fs, dir, ref: 'main' });
    } catch {
      return null;
    }

    let commits: number;
    try {
      const { stdout } = await execFileAsync('git', ['rev-list', '--count', 'main'], { cwd: dir });
      commits = Number.parseInt(stdout.trim(), 10);
      if (!Number.isInteger(commits)) return null;
    } catch {
      return null;
    }

    // `--revs` takes the rev to pack from stdin; `--stdout` writes the
    // pack to ours. Reachability is git's own walk, which is what makes
    // this cheap — no oid enumeration on our side. One delta-search
    // thread: each thread keeps its own window of objects, and on a
    // 5,000-commit document ten of them peaked at 430 MB against 170 MB
    // for one, which also packed smaller, for 0.6 s more.
    const child = spawn('git', ['-c', 'pack.threads=1', 'pack-objects', '--stdout', '--revs'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Committed to a streamed response from here on, so a failure that
    // surfaces later can only tear the stream down. Wait for the pack
    // header before returning: a missing binary or a rejected rev shows
    // up in that window, while the caller can still choose the buffered
    // path instead of emitting a truncated bundle.
    try {
      const chunks = await stdoutAfterFirstChunk(child, 'main\n');
      return { headOid, commits, chunks };
    } catch {
      child.kill();
      return null;
    }
  }

  /**
   * Reads of one document's file at many revisions, served by a single
   * native `git cat-file --batch`. For callers that read hundreds in a
   * row (the bundle export reads two per proposal): isomorphic-git loads
   * the pack and resolves the delta chain afresh on every read, which on
   * a 5,000-commit document churns through a gigabyte.
   *
   * Any read the subprocess can't answer, including every read on a
   * runtime without git, falls back to this store's own. Call `close()`
   * when done.
   */
  openFileVersionReader(doc: DocLocator): FileVersionReader & { close(): void } {
    const path = this.filename(doc.format);
    const batch = existsSync(join(this.repoDir(doc.uid), '.git'))
      ? new CatFileBatch(this.repoDir(doc.uid))
      : null;
    const native = async (d: DocLocator, rev: string): Promise<string | null> => {
      if (!batch || d.uid !== doc.uid || rev.includes('\n')) return null;
      const blob = await batch.read(`${rev}:${path}`).catch(() => null);
      return blob && new TextDecoder().decode(blob);
    };
    return {
      readAt: async (d, oid) => (await native(d, oid)) ?? this.readAt(d, oid),
      readProposalTip: async (d, proposalId) =>
        (await native(d, proposalRef(proposalId))) ?? this.readProposalTip(d, proposalId),
      close: () => batch?.close(),
    };
  }

  /** Add a tree and everything under it to `oids`, skipping already-seen subtrees. */
  private async collectTreeObjects(dir: string, treeOid: string, oids: Set<string>): Promise<void> {
    if (oids.has(treeOid)) return;
    oids.add(treeOid);
    const { tree } = await git.readTree({ fs, dir, oid: treeOid });
    for (const entry of tree) {
      if (entry.type === 'tree') await this.collectTreeObjects(dir, entry.oid, oids);
      else oids.add(entry.oid);
    }
  }

  /**
   * Rebuild a doc repo from a packfile produced by `exportHistoryPack`,
   * with main pointed at `headOid`. Object ids are preserved exactly, so
   * oids recorded in SQLite (`accepted_oid`) and in commit trailers
   * (`X-Marginalia-Restored-From`) stay valid across the transplant.
   *
   * Declines — leaving no repo behind — if the pack is unusable, so the
   * caller can fall back to seeding a fresh single-commit repo. A
   * corrupt or truncated bundle must not cost the user the import.
   *
   * The decline carries the underlying error rather than collapsing to
   * a bare null: a pack truncated in transit, one whose bytes are
   * corrupt, and one simply missing the head commit all fail here, and
   * only that message tells an operator which of the three happened.
   */
  async importHistoryPack(
    doc: DocLocator,
    pack: Uint8Array,
    headOid: string,
  ): Promise<ImportHistoryPackResult> {
    return this.withLock(doc.uid, async () => {
      const dir = this.repoDir(doc.uid);
      try {
        mkdirSync(dir, { recursive: true });
        await git.init({ fs, dir, defaultBranch: 'main' });

        // indexPack reads the pack from inside the repo and writes the
        // sibling .idx that makes its objects readable.
        const packRelPath = join(
          '.git',
          'objects',
          'pack',
          `marginalia-import-${randomBytes(8).toString('hex')}.pack`,
        );
        mkdirSync(join(dir, '.git', 'objects', 'pack'), { recursive: true });
        writeFileSync(join(dir, packRelPath), pack);
        await git.indexPack({ fs, dir, filepath: packRelPath });

        // Prove the head is actually present before adopting it: a pack
        // that indexes cleanly can still be missing the commit we need.
        await git.readCommit({ fs, dir, oid: headOid });
        await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: headOid, force: true });
        await git.checkout({ fs, dir, ref: 'main', force: true });
        this.initialized.add(doc.uid);
        return { ok: true, oid: headOid };
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        this.initialized.delete(doc.uid);
        return { ok: false, reason: packFailureReason(err) };
      }
    });
  }

  async readAt(doc: DocLocator, oid: string): Promise<string> {
    const { blob } = await git.readBlob({
      fs,
      dir: this.repoDir(doc.uid),
      oid,
      filepath: this.filename(doc.format),
    });
    return new TextDecoder().decode(blob);
  }

  private async tryReadAt(doc: DocLocator, oid: string): Promise<string | null> {
    try {
      return await this.readAt(doc, oid);
    } catch {
      return null;
    }
  }

  /**
   * Build a one-commit branch on `refs/proposals/<proposalId>` parented at
   * `baseOid`, with the doc file replaced by `nextSource`. Uses plumbing
   * so main's working tree isn't touched.
   *
   * Re-pointing an existing ref (a proposal-content update) keeps the
   * previous tip under `refs/proposals-original/<id>/<old-tip>` — same
   * convention as repair's branch rewrite — so no authored version is
   * ever dropped.
   */
  async createProposalBranch(
    doc: DocLocator,
    baseOid: string,
    proposalId: string,
    nextSource: string,
    identity: { displayName: string; clientId: string },
    rationale?: string | null,
  ): Promise<{ commitOid: string; refName: string }> {
    return this.withLock(doc.uid, async () => {
      await this.ensureDocRepo(doc.uid);
      const dir = this.repoDir(doc.uid);
      const filename = this.filename(doc.format);

      const { commit: baseCommit } = await git.readCommit({ fs, dir, oid: baseOid });
      const { tree } = await git.readTree({ fs, dir, oid: baseCommit.tree });
      const blobOid = await git.writeBlob({
        fs,
        dir,
        blob: new TextEncoder().encode(nextSource),
      });
      // If the base tree doesn't carry the doc file yet (e.g. the only
      // commit so far is the seed `.marginalia-root`), insert a new
      // entry. `tree.map` on its own would silently keep the old tree.
      const hasEntry = tree.some((e) => e.path === filename);
      const newTree = hasEntry
        ? tree.map((e) => (e.path === filename ? { ...e, oid: blobOid } : e))
        : [...tree, { path: filename, mode: '100644', type: 'blob' as const, oid: blobOid }];
      const newTreeOid = await git.writeTree({ fs, dir, tree: newTree });

      const ts = Math.floor(Date.now() / 1000);
      const author = {
        name: identity.clientId,
        email: `${identity.clientId}@marginalia.local`,
        timestamp: ts,
        timezoneOffset: 0,
      };
      // An accept that needs no merge commits under this same message
      // (`acceptMessage`), so the subject already is the accept's.
      // The rationale (proposal opener body) is embedded in the commit
      // body so accepted proposals leave a self-describing entry in the
      // git log — and so editing the rationale after accept/reject would
      // diverge from the historical record.
      const trimmedRationale = rationale?.trim() ?? '';
      const message =
        `accept-proposal: ${proposalId}\n\n` +
        (trimmedRationale.length > 0 ? `${trimmedRationale}\n\n` : '') +
        `X-Marginalia-Client-ID: ${identity.clientId}\n` +
        `X-Marginalia-Proposal-ID: ${proposalId}\n`;
      const commitOid = await git.writeCommit({
        fs,
        dir,
        commit: {
          tree: newTreeOid,
          parent: [baseOid],
          author,
          committer: author,
          message,
        },
      });

      const refName = proposalRef(proposalId);
      let previousTip: string | null = null;
      try {
        previousTip = await git.resolveRef({ fs, dir, ref: refName });
      } catch {
        // No existing ref — a plain create.
      }
      if (previousTip && previousTip !== commitOid) {
        await git.writeRef({
          fs,
          dir,
          ref: `refs/proposals-original/${proposalId}/${previousTip}`,
          value: previousTip,
          force: true,
        });
      }
      await git.writeRef({ fs, dir, ref: refName, value: commitOid, force: true });
      this.noteWriteForMaintenance(doc.uid);
      return { commitOid, refName };
    });
  }

  /**
   * Put the proposal on main in a commit by the accepter: as is when main
   * has not moved since it was written, 3-way merged otherwise.
   */
  async mergeProposalBranch(
    doc: DocLocator,
    proposalId: string,
    identity: { displayName: string; clientId: string },
  ): Promise<MergeProposalResult> {
    return this.withLock(doc.uid, async () => {
      await this.ensureDocRepo(doc.uid);
      const dir = this.repoDir(doc.uid);
      const refName = proposalRef(proposalId);
      const ts = Math.floor(Date.now() / 1000);
      const author = {
        name: identity.clientId,
        email: `${identity.clientId}@marginalia.local`,
        timestamp: ts,
        timezoneOffset: 0,
      };
      const message =
        `accept-proposal: ${proposalId}\n\n` +
        `X-Marginalia-Client-ID: ${identity.clientId}\n` +
        `X-Marginalia-Proposal-ID: ${proposalId}\n`;
      const mainBefore = await git.resolveRef({ fs, dir, ref: 'main' });
      const sourceBefore = this.read(doc);
      // The process may have died between moving main and the checkout.
      const landed = async (): Promise<MergeProposalResult> => {
        await checkoutMovedMain(dir, this.filename(doc.format), mainBefore, sourceBefore);
        return { ok: true, oid: mainBefore };
      };
      let conflict: ProposalMergeConflict = {
        filepaths: [this.filename(doc.format)],
        bothModified: [this.filename(doc.format)],
        deleteByUs: [],
        deleteByTheirs: [],
      };
      try {
        const tipOid = await git.resolveRef({ fs, dir, ref: refName });
        if (await isAcceptAtTip(dir, proposalId, mainBefore, tipOid)) return await landed();
        const { commit: tip } = await git.readCommit({ fs, dir, oid: tipOid });
        let oid: string | null;
        if (tip.parent[0] === mainBefore) {
          // A fast-forward would do, but it makes the proposer's commit the
          // accept, and then only the database knows who accepted and when.
          // One parent keeps it out of the web of merges iso-git has to find
          // a single merge base in.
          oid = await git.commit({
            fs,
            dir,
            ref: 'refs/heads/main',
            message: acceptMessage(proposalId, identity.clientId, tip.message),
            author,
            tree: tip.tree,
            parent: [mainBefore],
          });
        } else {
          const result = await git.merge({
            fs,
            dir,
            ours: 'main',
            theirs: refName,
            author,
            message,
          });
          // Undoing an accept takes its text out but leaves the proposal's
          // commit an ancestor of main, so only the text can tell whether
          // the change is in.
          oid = result.alreadyMerged
            ? null
            : (result.oid ?? (await git.resolveRef({ fs, dir, ref: 'main' })));
        }
        if (oid !== null) {
          // Both advance the ref without updating the working tree; checkout
          // so `read()` reflects the accepted file.
          await checkoutMovedMain(dir, this.filename(doc.format), mainBefore, sourceBefore);
          this.noteWriteForMaintenance(doc.uid);
          return { ok: true, oid };
        }
      } catch (err) {
        const e = err as Error & { code?: string; data?: Partial<ProposalMergeConflict> };
        if (e.code === 'NotFoundError') return { ok: false, reason: 'absent' };
        // MergeNotSupportedError: several best merge bases (a true
        // criss-cross) — iso-git can't 3-way merge these, native git can.
        if (e.code !== 'MergeConflictError' && e.code !== 'MergeNotSupportedError') throw err;
        conflict = {
          filepaths: e.data?.filepaths ?? [],
          bothModified: e.data?.bothModified ?? [],
          deleteByUs: e.data?.deleteByUs ?? [],
          deleteByTheirs: e.data?.deleteByTheirs ?? [],
        };
      }

      const nativeMerge = await this.previewProposalMergeWithGitUnlocked(doc, proposalId);
      if (!nativeMerge.ok) {
        return nativeMerge.reason === 'unavailable'
          ? { ok: false, reason: 'unavailable' }
          : { ok: false, reason: 'conflict', conflict };
      }
      if (nativeMerge.after === nativeMerge.before) {
        const { commit: main } = await git.readCommit({ fs, dir, oid: mainBefore });
        if (isAcceptOf(main.message, proposalId)) return landed();
        // Committed below all the same. Undoing an accept goes back to its
        // parent, so recording main's tip as the accept would have the undo
        // take out whatever edit that is.
      }
      const oid = await commitFile(dir, this.filename(doc.format), nativeMerge.after, () =>
        git.commit({ fs, dir, message, author }),
      );
      await git.checkout({ fs, dir, ref: 'main', force: true });
      this.noteWriteForMaintenance(doc.uid);
      return { ok: true, oid };
    });
  }

  /**
   * Whether `oid` is a commit the proposal itself was written as, in its
   * current or an earlier version, rather than one an accept wrote.
   */
  async isProposalCommit(doc: DocLocator, proposalId: string, oid: string): Promise<boolean> {
    const dir = this.repoDir(doc.uid);
    for (const ref of [proposalRef(proposalId), `refs/proposals-original/${proposalId}/${oid}`]) {
      try {
        if ((await git.resolveRef({ fs, dir, ref })) === oid) return true;
      } catch {
        // No such ref.
      }
    }
    return false;
  }

  /** Delete the proposal's ref. No-op if it's already gone. */
  async deleteProposalBranch(doc: DocLocator, proposalId: string): Promise<void> {
    return this.withLock(doc.uid, async () => {
      const dir = this.repoDir(doc.uid);
      if (!existsSync(join(dir, '.git'))) return;
      try {
        await git.deleteRef({ fs, dir, ref: proposalRef(proposalId) });
      } catch {
        // Ref absent or already deleted.
      }
    });
  }

  /** Read the file content at the proposal branch's tip. */
  async readProposalTip(doc: DocLocator, proposalId: string): Promise<string | null> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return null;
    try {
      const tipOid = await git.resolveRef({ fs, dir, ref: proposalRef(proposalId) });
      const { blob } = await git.readBlob({
        fs,
        dir,
        oid: tipOid,
        filepath: this.filename(doc.format),
      });
      return new TextDecoder().decode(blob);
    } catch {
      return null;
    }
  }

  /** Dry-run merge precheck used to gate accept and detect conflicts. */
  async proposalMergeStatus(
    doc: DocLocator,
    proposalId: string,
  ): Promise<'clean' | 'conflict' | 'merged' | 'absent' | 'unavailable'> {
    // Even with `dryRun: true`, iso-git's merge touches index/working-tree
    // state — serialize through the per-doc lock alongside writes/merges.
    return this.withLock(doc.uid, async () => {
      const dir = this.repoDir(doc.uid);
      if (!existsSync(join(dir, '.git'))) return 'absent';
      const refName = proposalRef(proposalId);
      let tipOid: string;
      try {
        tipOid = await git.resolveRef({ fs, dir, ref: refName });
      } catch {
        return 'absent';
      }
      const mainOid = await git.resolveRef({ fs, dir, ref: 'main' });
      if (await isAcceptAtTip(dir, proposalId, mainOid, tipOid)) return 'merged';
      try {
        const result = await git.merge({
          fs,
          dir,
          ours: 'main',
          theirs: refName,
          dryRun: true,
          author: { name: 'check', email: 'check@local', timestamp: 0, timezoneOffset: 0 },
        });
        // Says nothing about the text once an accept was undone — see
        // `mergeProposalBranch`.
        if (!result.alreadyMerged) return 'clean';
      } catch (err) {
        const e = err as { code?: string };
        // MergeNotSupportedError: iso-git lacks the recursive strategy, so
        // it bails on a true criss-cross with several best merge bases.
        // Native git resolves those, so it gets the same fallback as
        // conflicts.
        if (e.code !== 'MergeConflictError' && e.code !== 'MergeNotSupportedError') throw err;
      }
      const nativeMerge = await this.previewProposalMergeWithGitUnlocked(doc, proposalId);
      return nativeMerge.ok ? 'clean' : nativeMerge.reason;
    });
  }

  /**
   * Run repair's merge preview and optional branch rewrite under the same
   * per-document lock as document writes. The callback runs before the
   * lock is released, so callers can commit DB anchor updates against the
   * exact main oid used for the preview.
   */
  async withProposalRepair<T>(
    doc: DocLocator,
    proposalId: string,
    identity: { displayName: string; clientId: string },
    apply: (result: ProposalRepairBranchResult) => Promise<T>,
  ): Promise<T> {
    return this.withLock(doc.uid, async () => {
      const preview = await this.previewProposalMergeWithGitUnlocked(doc, proposalId);
      let rewrite: RewriteProposalBranchResult | null = null;
      if (preview.ok && preview.before !== preview.after) {
        rewrite = await this.rewriteProposalBranchToMergedSourceUnlocked(
          doc,
          proposalId,
          preview.after,
          identity,
          preview.mainOid,
        );
      }
      return apply({ preview, rewrite });
    });
  }

  /**
   * Replace a proposal ref with a new one-commit proposal parented at
   * current main. Used after native Git has cleanly auto-resolved the
   * proposal against current source during repair, so later accept can
   * use the normal branch mechanism. The previous tip is retained under
   * `refs/proposals-original/<id>/<old-tip>`.
   */
  async rewriteProposalBranchToMergedSource(
    doc: DocLocator,
    proposalId: string,
    mergedSource: string,
    identity: { displayName: string; clientId: string },
    expectedMainOid?: string,
  ): Promise<RewriteProposalBranchResult> {
    return this.withLock(doc.uid, async () =>
      this.rewriteProposalBranchToMergedSourceUnlocked(
        doc,
        proposalId,
        mergedSource,
        identity,
        expectedMainOid,
      ),
    );
  }

  private async rewriteProposalBranchToMergedSourceUnlocked(
    doc: DocLocator,
    proposalId: string,
    mergedSource: string,
    identity: { displayName: string; clientId: string },
    expectedMainOid?: string,
  ): Promise<RewriteProposalBranchResult> {
    await this.ensureDocRepo(doc.uid);
    const dir = this.repoDir(doc.uid);
    const filename = this.filename(doc.format);
    const refName = proposalRef(proposalId);

    let mainOid: string;
    let tipOid: string;
    try {
      mainOid = await git.resolveRef({ fs, dir, ref: 'main' });
      tipOid = await git.resolveRef({ fs, dir, ref: refName });
    } catch {
      return { ok: false, reason: 'absent' };
    }
    if (expectedMainOid && mainOid !== expectedMainOid) {
      return { ok: false, reason: 'stale' };
    }

    const { commit: tipCommit } = await git.readCommit({ fs, dir, oid: tipOid });
    const { commit: mainCommit } = await git.readCommit({ fs, dir, oid: mainOid });
    const { tree } = await git.readTree({ fs, dir, oid: mainCommit.tree });
    const blobOid = await git.writeBlob({
      fs,
      dir,
      blob: new TextEncoder().encode(mergedSource),
    });
    const hasEntry = tree.some((e) => e.path === filename);
    const newTree = hasEntry
      ? tree.map((e) => (e.path === filename ? { ...e, oid: blobOid } : e))
      : [...tree, { path: filename, mode: '100644', type: 'blob' as const, oid: blobOid }];
    const newTreeOid = await git.writeTree({ fs, dir, tree: newTree });

    const ts = Math.floor(Date.now() / 1000);
    const committer = {
      name: identity.clientId,
      email: `${identity.clientId}@marginalia.local`,
      timestamp: ts,
      timezoneOffset: 0,
    };
    const commitOid = await git.writeCommit({
      fs,
      dir,
      commit: {
        tree: newTreeOid,
        parent: [mainOid],
        author: tipCommit.author,
        committer,
        message: tipCommit.message,
      },
    });

    const backupRef = `refs/proposals-original/${proposalId}/${tipOid}`;
    await git.writeRef({ fs, dir, ref: backupRef, value: tipOid, force: true });
    await git.writeRef({ fs, dir, ref: refName, value: commitOid, force: true });
    this.noteWriteForMaintenance(doc.uid);
    return { ok: true, commitOid, baseOid: mainOid, backupRef };
  }

  /**
   * Native Git's merge-file sometimes handles textual merges more
   * capably than iso-git's recursive merge. This is a pure preview:
   * it reads main/base/proposal blobs and never mutates refs or the
   * working tree.
   */
  async previewProposalMergeWithGit(
    doc: DocLocator,
    proposalId: string,
  ): Promise<PreviewProposalMergeResult> {
    return this.withLock(doc.uid, async () =>
      this.previewProposalMergeWithGitUnlocked(doc, proposalId),
    );
  }

  /**
   * Materialize the result of applying one proposal branch onto an
   * arbitrary source string without mutating refs or the working tree.
   * Export flows use this to build a temporary "all proposals accepted"
   * snapshot by folding open proposal branches into an in-memory source.
   */
  async previewProposalMergeIntoSource(
    doc: DocLocator,
    proposalId: string,
    source: string,
  ): Promise<PreviewProposalMergeIntoSourceResult> {
    return this.withLock(doc.uid, async () => {
      const dir = this.repoDir(doc.uid);
      if (!existsSync(join(dir, '.git'))) return { ok: false, reason: 'absent' };
      const refName = proposalRef(proposalId);
      let tipOid: string;
      try {
        tipOid = await git.resolveRef({ fs, dir, ref: refName });
      } catch {
        return { ok: false, reason: 'absent' };
      }

      let baseOid: string | undefined;
      try {
        const { commit } = await git.readCommit({ fs, dir, oid: tipOid });
        baseOid = commit.parent[0];
      } catch {
        return { ok: false, reason: 'absent' };
      }
      if (!baseOid) return { ok: false, reason: 'absent' };

      const base = await this.readAt(doc, baseOid);
      const proposed = await this.readAt(doc, tipOid);
      const merged = await mergeThreeWay({ current: source, base, proposed });
      return merged.ok ? { ok: true, after: merged.text } : { ok: false, reason: merged.reason };
    });
  }

  private async previewProposalMergeWithGitUnlocked(
    doc: DocLocator,
    proposalId: string,
  ): Promise<PreviewProposalMergeResult> {
    const dir = this.repoDir(doc.uid);
    if (!existsSync(join(dir, '.git'))) return { ok: false, reason: 'absent' };
    const refName = proposalRef(proposalId);
    let mainOid: string;
    let tipOid: string;
    try {
      mainOid = await git.resolveRef({ fs, dir, ref: 'main' });
      tipOid = await git.resolveRef({ fs, dir, ref: refName });
    } catch {
      return { ok: false, reason: 'absent' };
    }

    let baseOid: string | undefined;
    try {
      if (await isAcceptAtTip(dir, proposalId, mainOid, tipOid)) {
        return { ok: false, reason: 'merged' };
      }
      const { commit } = await git.readCommit({ fs, dir, oid: tipOid });
      baseOid = commit.parent[0];
    } catch {
      return { ok: false, reason: 'absent' };
    }
    if (!baseOid) return { ok: false, reason: 'absent' };

    const before = await this.readAt(doc, mainOid);
    const base = await this.readAt(doc, baseOid);
    const proposed = await this.readAt(doc, tipOid);
    const merged = await mergeThreeWay({ current: before, base, proposed });
    return merged.ok
      ? { ok: true, before, after: merged.text, mainOid }
      : { ok: false, reason: merged.reason };
  }
}

function proposalRef(proposalId: string): string {
  return `refs/proposals/${proposalId}`;
}

const ACCEPT_SUBJECT = 'accept-proposal: ';

function isAcceptOf(message: string, proposalId: string): boolean {
  return message.startsWith(`${ACCEPT_SUBJECT}${proposalId}\n`);
}

/**
 * Whether main's tip is the accept of the proposal as it stands. An accept
 * is committed before the database records it, so one cut short in between
 * leaves a proposal open whose change is already in. The first check covers
 * accepts stored as the proposal's own commit.
 */
async function isAcceptAtTip(
  dir: string,
  proposalId: string,
  mainOid: string,
  tipOid: string,
): Promise<boolean> {
  if (mainOid === tipOid) return true;
  const { commit: main } = await git.readCommit({ fs, dir, oid: mainOid });
  if (!isAcceptOf(main.message, proposalId)) return false;
  if (main.parent[1] === tipOid) return true;
  const { commit: tip } = await git.readCommit({ fs, dir, oid: tipOid });
  return main.tree === tip.tree && main.parent[0] === tip.parent[0];
}

/**
 * The proposal commit's message with the accepter in place of the proposer.
 * The rationale in it is free text, and the first trailer found counts, so
 * lines posing as trailers are dropped.
 */
function acceptMessage(proposalId: string, clientId: string, proposalMessage: string): string {
  const rationale = proposalMessage
    .split('\n')
    .slice(1)
    .filter((line) => !line.trim().startsWith('X-Marginalia-'))
    .join('\n')
    .trim();
  return (
    `accept-proposal: ${proposalId}\n\n` +
    (rationale ? `${rationale}\n\n` : '') +
    `X-Marginalia-Client-ID: ${clientId}\n` +
    `X-Marginalia-Proposal-ID: ${proposalId}\n`
  );
}

interface ProposalMergeConflict {
  filepaths: string[];
  bothModified: string[];
  deleteByUs: string[];
  deleteByTheirs: string[];
}

export type MergeProposalResult =
  | { ok: true; oid: string }
  | { ok: false; reason: 'conflict'; conflict: ProposalMergeConflict }
  | { ok: false; reason: 'absent' | 'unavailable' };

export type PreviewProposalMergeResult =
  | { ok: true; before: string; after: string; mainOid: string }
  | { ok: false; reason: 'conflict' | 'absent' | 'merged' | 'unavailable' };

export type PreviewProposalMergeIntoSourceResult =
  | { ok: true; after: string }
  | { ok: false; reason: 'conflict' | 'absent' | 'unavailable' };

export type RewriteProposalBranchResult =
  | { ok: true; commitOid: string; baseOid: string; backupRef: string }
  | { ok: false; reason: 'absent' | 'stale' };

export type RevertCommitResult =
  | { ok: true; oid: string; before: string; after: string }
  | { ok: false; reason: 'absent' | 'conflict' | 'empty' | 'unavailable' };

/**
 * `reason` is an operator diagnostic, not user-facing prose — it carries
 * whatever git said, so it belongs in a log rather than in a response.
 */
export type ImportHistoryPackResult = { ok: true; oid: string } | { ok: false; reason: string };

export interface ProposalRepairBranchResult {
  preview: PreviewProposalMergeResult;
  rewrite: RewriteProposalBranchResult | null;
}

/** File reads at a revision; `GitStore` itself is one. */
export interface FileVersionReader {
  readAt(doc: DocLocator, oid: string): Promise<string>;
  readProposalTip(doc: DocLocator, proposalId: string): Promise<string | null>;
}

/**
 * One `git cat-file --batch` subprocess, answering one request at a time.
 * Never throws at construction: a missing binary or a dead child shows
 * up as a rejected `read`.
 */
class CatFileBatch {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly chunks: AsyncIterator<Uint8Array>;
  private buffered: Uint8Array = new Uint8Array(0);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.child = spawn('git', ['cat-file', '--batch'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', () => {});
    this.child.stdin.on('error', () => {});
    this.child.stderr.resume();
    // Attached now and never swapped: see `stdoutAfterFirstChunk` on
    // what Bun drops while stdout has no reader.
    this.chunks = this.child.stdout[Symbol.asyncIterator]();
  }

  /** The object's bytes, or null when `rev` names no blob. */
  read(rev: string): Promise<Uint8Array | null> {
    const result = this.queue.then(() => this.request(rev));
    this.queue = result.catch(() => {});
    return result;
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }

  private async request(rev: string): Promise<Uint8Array | null> {
    this.child.stdin.write(`${rev}\n`);
    // `<oid> <type> <size>`, or `<rev> missing` with no body.
    const header = /^[0-9a-f]+ (\w+) (\d+)$/.exec(await this.line());
    if (!header) return null;
    // The body is followed by a newline of its own.
    const body = await this.bytes(Number(header[2]) + 1);
    return header[1] === 'blob' ? body.subarray(0, -1) : null;
  }

  private async line(): Promise<string> {
    for (;;) {
      const end = this.buffered.indexOf(0x0a);
      if (end >= 0) {
        const line = new TextDecoder().decode(this.buffered.subarray(0, end));
        this.buffered = this.buffered.subarray(end + 1);
        return line;
      }
      await this.pull();
    }
  }

  private async bytes(n: number): Promise<Uint8Array> {
    while (this.buffered.length < n) await this.pull();
    const out = this.buffered.slice(0, n);
    this.buffered = this.buffered.subarray(n);
    return out;
  }

  private async pull(): Promise<void> {
    const next = await this.chunks.next();
    if (next.done) throw new Error('git cat-file --batch ended');
    const chunk = next.value as Uint8Array;
    if (this.buffered.length === 0) {
      this.buffered = chunk;
      return;
    }
    const joined = new Uint8Array(this.buffered.length + chunk.length);
    joined.set(this.buffered);
    joined.set(chunk, this.buffered.length);
    this.buffered = joined;
  }
}

/** A packfile being produced by a subprocess, plus what describes it. */
export interface HistoryPackStream {
  headOid: string;
  commits: number;
  /**
   * Pack bytes in arrival order. Throws if git fails partway, rather
   * than ending early — a short pack is indistinguishable from a
   * complete one to anything downstream, and silently exporting a
   * truncated history is worse than failing the download.
   */
  chunks: AsyncIterable<Uint8Array>;
}

/**
 * Turn a spawned process into an async iterable of its stdout, but only
 * after the first bytes have arrived.
 *
 * That wait is the point. Spawn failures (no git on the runtime) and
 * argument failures (an unresolvable rev) both surface before any
 * output, and the caller can still fall back to a buffered path while
 * nothing has been written to the response. Once bytes are flowing the
 * status line is long gone, so every later failure can do nothing but
 * tear the stream down.
 *
 * stdout must stay attached to one reader for the whole read, and in
 * paused mode: a `data` listener would put it in flowing mode and drop
 * everything arriving between here and the consumer's first `next()`,
 * and so would leaving it with no reader at all.
 */
async function stdoutAfterFirstChunk(
  child: ChildProcessWithoutNullStreams,
  stdinPayload: string,
): Promise<AsyncIterable<Uint8Array>> {
  const { stdout } = child;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    // Diagnostics only, and this process outlives the read — bound it.
    if (stderr.length < 4096) stderr += text;
  });
  // A child that exits before draining stdin makes this write EPIPE,
  // which is a diagnosis we already get from the exit code.
  child.stdin.on('error', () => {});
  child.stdin.end(stdinPayload);

  const failure = (detail: string) =>
    new Error(`${child.spawnargs.join(' ')} ${detail}: ${stderr.trim()}`.replace(/\s+/g, ' '));

  // One iterator over stdout, attached before the first pull and reused
  // for the rest of the read. Taking the first chunk through a separate
  // `readable`/`read()` handler and handing the stream to `for await`
  // afterwards leaves it unattended in between, and whatever the child
  // writes in that window is dropped: for `git pack-objects` that is the
  // trailing checksum, written after the body, so the export silently
  // ships a truncated pack that only fails much later, on import.
  const chunks = stdout[Symbol.asyncIterator]();

  const firstPull = chunks.next();
  // Spawn failures (no git on the runtime) and argument failures (an
  // unresolvable rev) both surface before any output. Exit 0 is not one
  // of them even when it beats the first read: the pipe closes at EOF,
  // not when we get around to draining what git already buffered there.
  const failed = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('close', (code: number | null) => {
      if (code !== 0) reject(failure(`exited ${code}`));
    });
  });
  // Whichever loses the race stays pending and may settle later; mark
  // both handled so the loser can't surface as an unhandled rejection.
  // A non-zero exit that lands after the first chunk is still caught, by
  // the exit check once the stream drains.
  firstPull.catch(() => {});
  failed.catch(() => {});

  const first = await Promise.race([firstPull, failed]);
  if (first.done) throw failure('produced no output');

  return (async function* () {
    try {
      yield first.value as Uint8Array;
      for (;;) {
        const next = await chunks.next();
        if (next.done) break;
        yield next.value as Uint8Array;
      }
      const code = await exitCode(child);
      if (code !== 0) throw failure(`exited ${code}`);
    } finally {
      // Reached on the consumer's early `return()` too — a client that
      // hangs up mid-download must not leave git packing into a pipe
      // nobody is reading.
      if (child.exitCode === null) child.kill();
    }
  })();
}

/**
 * The one useful line out of a failed pack read.
 *
 * isomorphic-git wraps its actual diagnosis in a multi-paragraph "please
 * file a bug report" template and keeps the readable sentence in
 * `data.message`, so logging `err.message` buries the only part an
 * operator wants — which pack was bad and how — under boilerplate.
 */
function packFailureReason(err: unknown): string {
  const data = (err as { data?: { message?: unknown } } | null)?.data;
  const detail =
    typeof data?.message === 'string'
      ? data.message
      : err instanceof Error
        ? err.message
        : String(err);
  return detail.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function exitCode(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once('close', (code) => resolve(code)));
}

/**
 * Stage to a sibling temp file in the same directory, then `rename()`
 * over the target. `rename()` is atomic on the same filesystem, so a
 * concurrent `readFileSync` always sees either the previous inode or
 * the fully-written new one — never the truncate-then-fill window that
 * a plain `writeFileSync` exposes. Same precedent as `FsBlobStore.put`.
 */
function atomicWrite(target: string, content: string): void {
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort — leave the temp file for a later sweeper */
    }
    throw err;
  }
}

/**
 * Write, stage and commit one file, or leave the working tree and index as
 * they were. `read()` serves the working file, so a commit that failed
 * after the write would otherwise show readers text git never recorded,
 * and every later `writeIfCurrent` would compare against it.
 */
async function commitFile(
  dir: string,
  filepath: string,
  content: string,
  commit: () => Promise<string>,
): Promise<string> {
  const target = join(dir, filepath);
  let previous: string | null = null;
  try {
    previous = readFileSync(target, 'utf8');
  } catch (err) {
    // Anything but a missing file would make the rollback delete a real one.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  atomicWrite(target, content);
  try {
    await git.add({ fs, dir, filepath });
    return await commit();
  } catch (err) {
    try {
      if (previous === null) unlinkSync(target);
      else atomicWrite(target, previous);
      await git.resetIndex({ fs, dir, filepath });
    } catch {
      /* the commit's failure is the one worth reporting */
    }
    throw err;
  }
}

/**
 * Check out a `main` that a merge just moved, or move it back and restore
 * the file and index. A file left behind `main` is worse than a failed
 * accept: the next save starts from it and commits over the merge,
 * silently undoing the accepted change.
 */
async function checkoutMovedMain(
  dir: string,
  filepath: string,
  mainBefore: string,
  sourceBefore: string,
): Promise<void> {
  try {
    await git.checkout({ fs, dir, ref: 'main', force: true });
  } catch (err) {
    try {
      await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: mainBefore, force: true });
    } catch {
      /* the checkout's failure is the one worth reporting */
    }
    try {
      atomicWrite(join(dir, filepath), sourceBefore);
      await git.resetIndex({ fs, dir, filepath });
    } catch {
      /* most likely the same cause, which also kept the checkout from touching it */
    }
    throw err;
  }
}

/** What the store needs to identify a doc. `DocumentRow` is a superset. */
export interface DocLocator {
  uid: string;
  format: DocumentFormat;
}

export interface HistoryEntry {
  oid: string;
  message: string;
  author: { name: string; email: string };
  timestamp: number;
}
