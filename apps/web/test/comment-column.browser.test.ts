import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

interface Hooked extends Window {
  column: Record<
    'remove' | 'insert' | 'draft' | 'cancel' | 'post' | 'narrow' | 'reflow',
    (id?: string) => void
  >;
}
type Change = keyof Hooked['column'];

/** One painted frame: each card's on-screen top, opacity and presence phase. */
type Frame = Record<string, { top: number; opacity: number; phase: string | null }>;

// A real browser because the cards are placed from measured heights and
// moved by the compositor; neither exists in static markup.
describe.if(process.env.MARGINALIA_TEST_PROFILE === 'chromium')(
  'margin column cards coming and going',
  () => {
    let browser: Browser;
    let server: ReturnType<typeof Bun.serve>;
    let page: Page;
    const errors: Error[] = [];

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'marginalia-comment-column-test-'));
      let script: string;
      try {
        const result = Bun.spawnSync([
          process.execPath,
          'build',
          `${import.meta.dir}/fixtures/comment-column.tsx`,
          '--target',
          'browser',
          '--define',
          'process.env.NODE_ENV="development"',
          '--outfile',
          join(dir, 'fixture.js'),
        ]);
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        script = await Bun.file(join(dir, 'fixture.js')).text();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const css = await Bun.file(`${import.meta.dir}/../src/styles/app.css`).text();
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/fixture.js')
            return new Response(script, { headers: { 'Content-Type': 'text/javascript' } });
          if (path === '/app.css')
            return new Response(css, { headers: { 'Content-Type': 'text/css' } });
          return new Response(
            '<!doctype html><link rel="stylesheet" href="/app.css"><div id="app"></div><script type="module" src="/fixture.js"></script>',
            { headers: { 'Content-Type': 'text/html' } },
          );
        },
      });
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage();
      page.setDefaultTimeout(3000);
      page.on('pageerror', (err) => errors.push(err));
    });

    afterEach(async () => {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      expect(errors.splice(0)).toEqual([]);
    });

    afterAll(async () => {
      await browser?.close();
      server?.stop(true);
    });

    async function open(query = '') {
      await page.goto(`http://127.0.0.1:${server.port}/${query}`);
      await page.waitForSelector('[data-comment-thread-id="c"]');
      await page.waitForTimeout(100);
    }

    /** Apply a change and record every frame from just before it until it settles. */
    function record(change: Change, id = ''): Promise<Frame[]> {
      return page.evaluate(
        async ({ change, id }) => {
          const frames: Frame[] = [];
          const snap = () => {
            const frame: Frame = {};
            for (const slot of document.querySelectorAll<HTMLElement>('.ic-anchor-slot')) {
              const card = slot.firstElementChild as HTMLElement;
              const name =
                card.querySelector<HTMLElement>('[data-comment-thread-id]')?.dataset
                  .commentThreadId ?? 'draft';
              // Off the slot, so the card's own scaling stays out of it.
              const shift = new DOMMatrixReadOnly(getComputedStyle(slot).transform).m42;
              frame[name] = {
                top: slot.offsetTop + card.offsetTop + shift,
                opacity: Number(getComputedStyle(card).opacity),
                phase: slot.dataset.presence ?? null,
              };
            }
            frames.push(frame);
          };
          snap();
          (window as unknown as Hooked).column[change](id);
          const end = performance.now() + 500;
          while (performance.now() < end) {
            await new Promise((done) => requestAnimationFrame(done));
            snap();
          }
          return frames;
        },
        { change, id },
      );
    }

    function tops(frames: Frame[], id: string): number[] {
      return frames.flatMap((frame) => (frame[id] ? [frame[id].top] : []));
    }

    /** Starts where it was, ends elsewhere, and never turns back on the way. */
    function expectGlide(path: number[], direction: 'up' | 'down') {
      const [before = 0, first = 0] = path;
      const last = path.at(-1) ?? 0;
      const distance = Math.abs(last - before);
      expect(distance).toBeGreaterThan(40);
      expect(Math.sign(last - before)).toBe(direction === 'up' ? -1 : 1);
      expect(Math.abs(first - before)).toBeLessThan(distance / 2);
      expect(path.some((top) => Math.abs(top - before) > 2 && Math.abs(top - last) > 2)).toBe(true);
      for (let i = 1; i < path.length; i++) {
        const step = (path[i] ?? 0) - (path[i - 1] ?? 0);
        expect(direction === 'up' ? -step : step).toBeGreaterThan(-0.5);
      }
    }

    for (const query of ['', '?nostack']) {
      const mode = query ? 'anchored' : 'stacked';

      test(`${mode}: a removed card fades where it was and the rest close the gap`, async () => {
        await open(query);
        const frames = await record('remove', 'a');
        const leaving = frames.filter((frame) => frame.a?.phase === 'exit');
        expect(leaving.length).toBeGreaterThan(2);
        for (const top of tops(leaving, 'a')) expect(top).toBeCloseTo(frames[0]?.a?.top ?? 0, 0);
        expect(leaving.at(-1)?.a?.opacity).toBeLessThan(0.1);
        expect(frames.at(-1)?.a).toBeUndefined();
        expectGlide(tops(frames, 'b'), 'up');
        expectGlide(tops(frames, 'c'), 'up');
      });
    }

    test('cards without a place in the text close the gap too', async () => {
      await open('?nostack&unanchored');
      const frames = await record('remove', 'a');
      expectGlide(tops(frames, 'b'), 'up');
      expectGlide(tops(frames, 'c'), 'up');
    });

    test('a new card fades in while the stack makes room', async () => {
      await open();
      const frames = await record('insert', 'new');
      const arriving = frames.flatMap((frame) => (frame.new ? [frame.new] : []));
      expect(arriving[0]?.phase).toBe('enter');
      expect(arriving[0]?.opacity).toBeLessThan(0.5);
      expect(arriving.at(-1)).toMatchObject({ phase: null, opacity: 1 });
      expectGlide(tops(frames, 'a'), 'down');
    });

    test('a second change picks a moving card up where it is', async () => {
      await open();
      await page.evaluate(async () => {
        (window as unknown as Hooked).column.remove('a');
        await new Promise((done) => setTimeout(done, 100));
      });
      const path = tops(await record('remove', 'b'), 'c');
      expectGlide(path, 'up');
    });

    test('a posted draft is replaced by its card in place', async () => {
      await open();
      await record('draft');
      const frames = await record('post', 'posted');
      const both = frames.find((frame) => frame.draft && frame.posted);
      expect(both?.draft?.phase).toBe('exit');
      expect(both?.posted?.phase).toBe('enter');
      expect(both?.posted?.top).toBeCloseTo(both?.draft?.top ?? 0, 0);
      expect(frames.at(-1)?.draft).toBeUndefined();
    });

    test('narrowing to another part of the document swaps at once', async () => {
      await open();
      const frames = await record('narrow', 'c');
      expect(frames.slice(1).every((frame) => !frame.a && !frame.b)).toBe(true);
      expect(new Set(tops(frames.slice(1), 'c')).size).toBe(1);
    });

    for (const order of [
      ['remove', 'reflow'],
      ['reflow', 'remove'],
    ] as const) {
      test(`cards stay with their text when it moves too (${order.join(', ')})`, async () => {
        await open('?nostack');
        const path = await page.evaluate(async (order) => {
          const { column } = window as unknown as Hooked;
          const slot = document
            .querySelector('[data-comment-thread-id="a"]')
            ?.closest('.ic-anchor-slot');
          const top = () => Math.round(slot?.getBoundingClientRect().top ?? 0);
          const tops = [top()];
          for (const step of order) column[step]('c');
          for (let i = 0; i < 25; i++) {
            await new Promise((done) => requestAnimationFrame(done));
            tops.push(top());
          }
          return tops;
        }, order);
        const [before = 0] = path;
        expect(path.at(-1)).toBe(before + 200);
        expect(path.filter((top) => top !== before && top !== before + 200)).toEqual([]);
      });
    }

    test('narrowing stops cards that were still sliding', async () => {
      await open();
      await page.evaluate(async () => {
        (window as unknown as Hooked).column.remove('a');
        await new Promise((done) => setTimeout(done, 100));
      });
      const frames = await record('narrow', 'c');
      expect(new Set(tops(frames.slice(1), 'c')).size).toBe(1);
    });

    test('a draft opened while the last one fades takes the focus', async () => {
      await open();
      await page.evaluate(() => (window as unknown as Hooked).column.draft());
      await page.locator('.ic-card-pending textarea').fill('Never mind');
      await page.evaluate(async () => {
        const { column } = window as unknown as Hooked;
        column.cancel();
        await new Promise((done) => setTimeout(done, 50));
        column.draft();
      });
      await page.waitForTimeout(400);
      const box = page.locator('.ic-card-pending textarea');
      expect(await box.count()).toBe(1);
      expect(await box.inputValue()).toBe('');
      expect(await box.evaluate((el) => document.activeElement === el)).toBe(true);
    });

    test('a second draft replaces the first and keeps its text', async () => {
      await open();
      await record('draft');
      await page.keyboard.type('Half written');
      await page.evaluate(() => (window as unknown as Hooked).column.draft());
      expect(await page.locator('.ic-card-pending').count()).toBe(2);
      await page.waitForTimeout(500);
      expect(await page.locator('.ic-card-pending').count()).toBe(1);
      await page.keyboard.type(', then finished');
      expect(await page.locator('.ic-card-pending textarea').inputValue()).toBe(
        'Half written, then finished',
      );
    });

    test('a busy page delays the fade instead of skipping it', async () => {
      await open();
      const seen = await page.evaluate(async () => {
        (window as unknown as Hooked).column.insert('new');
        const until = performance.now() + 350;
        while (performance.now() < until);
        const seen: number[] = [];
        for (let i = 0; i < 40; i++) {
          await new Promise((done) => requestAnimationFrame(done));
          const card = document
            .querySelector('[data-comment-thread-id="new"]')
            ?.closest('.ic-sticky-card');
          if (card) seen.push(Number(getComputedStyle(card).opacity));
        }
        return seen;
      });
      expect(seen.filter((opacity) => opacity > 0.05 && opacity < 0.95).length).toBeGreaterThan(2);
      expect(seen.at(-1)).toBe(1);
    });

    test('reduced motion removes a card at once', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await open();
      const frames = await record('remove', 'a');
      expect(frames.slice(1).every((frame) => !frame.a)).toBe(true);
      expect(new Set(tops(frames.slice(1), 'b')).size).toBe(1);
    });
  },
);
