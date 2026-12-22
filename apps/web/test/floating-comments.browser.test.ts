import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

interface Hooked extends Window {
  page: Record<'open' | 'draft' | 'setBlocks', (id: string) => void> & {
    moveThread: (id: string, block: string) => void;
  };
  frames: Frame[];
  recording: boolean;
}

interface Seen {
  /** Which element this is, stable across frames. */
  node: number;
  text: string;
  opacity: number;
  top: number;
  leaving: boolean;
}
type Frame = Seen[];

const WINDOW = '.ic-float-card';
const LIGHT = '.block-actions';
const DARK = '.selection-toolbar';

// A real browser because placement, selection and transitions are its work.
describe.if(process.env.MARGINALIA_TEST_PROFILE === 'chromium')(
  'floating comment windows and button bars',
  () => {
    let browser: Browser;
    let server: ReturnType<typeof Bun.serve>;
    let page: Page;
    const errors: Error[] = [];

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'marginalia-floating-comments-test-'));
      let script: string;
      try {
        const result = Bun.spawnSync([
          process.execPath,
          'build',
          `${import.meta.dir}/fixtures/floating-comments.tsx`,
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
    });

    beforeEach(async () => {
      page = await browser.newPage();
      page.setDefaultTimeout(3000);
      page.on('pageerror', (err) => errors.push(err));
      await load();
    });

    afterEach(async () => {
      await page.close();
      expect(errors.splice(0)).toEqual([]);
    });

    afterAll(async () => {
      await browser?.close();
      server?.stop(true);
    });

    async function load() {
      await page.goto(`http://127.0.0.1:${server.port}/`);
      await page.waitForSelector('[data-block="b3"]');
    }

    /** Every painted frame of the elements matching `selector` while `act` runs. */
    async function record(selector: string, act: () => Promise<unknown>): Promise<Frame[]> {
      await page.evaluate((selector) => {
        const w = window as unknown as Hooked;
        const ids = new Map<Element, number>();
        w.frames = [];
        w.recording = true;
        const snap = () => {
          if (!w.recording) return;
          w.frames.push(
            [...document.querySelectorAll<HTMLElement>(selector)]
              .filter((el) => getComputedStyle(el).visibility !== 'hidden')
              .map((el) => {
                if (!ids.has(el)) ids.set(el, ids.size);
                return {
                  node: ids.get(el) ?? -1,
                  text: el.textContent ?? '',
                  opacity: Number(getComputedStyle(el).opacity),
                  top: Math.round(el.offsetTop),
                  leaving: el.closest('[data-presence="exit"]') !== null,
                };
              }),
          );
          requestAnimationFrame(snap);
        };
        snap();
      }, selector);
      await act();
      await page.waitForTimeout(600);
      return page.evaluate(() => {
        const w = window as unknown as Hooked;
        w.recording = false;
        return w.frames;
      });
    }

    const threadCount = () => page.locator('.ic-float-toolbar .ic-toolbar-count').textContent();

    const call = (name: 'open' | 'draft' | 'setBlocks', id: string) =>
      page.evaluate(({ name, id }) => (window as unknown as Hooked).page[name](id), { name, id });

    const track = (frames: Frame[], node: number) =>
      frames.flatMap((frame) => frame.filter((seen) => seen.node === node));

    function expectFadeIn(seen: Seen[], full = 1) {
      expect(seen[0]?.opacity).toBeLessThan(full / 2);
      expect(seen.some(({ opacity }) => opacity > 0.1 && opacity < full - 0.1)).toBe(true);
      expect(seen.at(-1)?.opacity).toBeCloseTo(full, 2);
      expect(new Set(seen.map(({ top }) => top)).size).toBe(1);
    }

    /** Fades from where it was, staying in place, and is gone in the end. */
    function expectFadeOut(frames: Frame[], node: number) {
      const leaving = track(frames, node).filter((seen) => seen.leaving);
      expect(leaving.some(({ opacity }) => opacity > 0.1 && opacity < 0.8)).toBe(true);
      expect(leaving.at(-1)?.opacity).toBeLessThan(0.1);
      expect(new Set(leaving.map(({ top }) => top)).size).toBe(1);
      expect(track(frames.slice(-1), node)).toEqual([]);
    }

    async function pointAt(block: string, dx = 60) {
      const box = await page.locator(`[data-block="${block}"]`).boundingBox();
      if (!box) throw new Error(`No block ${block}`);
      return { x: box.x + dx, y: box.y + 10 };
    }

    async function selectIn(block: string) {
      const from = await pointAt(block, 20);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 80, from.y, { steps: 6 });
      await page.mouse.up();
    }

    test('a comment window fades in and out', async () => {
      expectFadeIn(track(await record(WINDOW, () => call('open', 'a')), 0));
      const closing = await record(WINDOW, () => page.keyboard.press('Escape'));
      expectFadeOut(closing, 0);
    });

    test('opening another comment swaps two windows', async () => {
      await record(WINDOW, () => call('open', 'a'));
      const frames = await record(WINDOW, () => call('open', 'b'));
      expectFadeOut(frames, 0);
      expectFadeIn(track(frames, 1));
      expect(await page.evaluate((s) => document.activeElement?.matches(s), WINDOW)).toBe(true);
    });

    for (const [how, close] of [
      ['Escape', () => page.keyboard.press('Escape')],
      [
        'its close button',
        () => page.getByRole('button', { name: 'Close comment thread' }).click(),
      ],
      ['a tap on the text', () => page.mouse.click(700, 420)],
      ['a new draft', () => call('draft', 'b3')],
      ['another comment', () => call('open', 'a')],
    ] as const) {
      test(`a resolved thread is counted until ${how} closes it`, async () => {
        expect(await threadCount()).toContain('2 threads');
        await record(WINDOW, () => call('open', 'settled'));
        expect(await page.locator(WINDOW).textContent()).toContain('Comment settled');
        expect(await threadCount()).toContain('3 threads');
        await record(WINDOW, close);
        expect(await threadCount()).toContain('2 threads');

        await record(WINDOW, () => call('open', 'settled'));
        if (how !== 'a new draft') expect(await threadCount()).toContain('3 threads');
      });
    }

    test('a resolved thread a draft keeps from opening is not counted', async () => {
      await record(WINDOW, () => call('draft', 'b0'));
      await record(WINDOW, () => call('open', 'settled'));
      expect(await threadCount()).toContain('2 threads');
    });

    test('the count follows text that changes after its threads, at the same height', async () => {
      await page.evaluate(() => (window as unknown as Hooked).page.moveThread('b', 'b2-edited'));
      await page.waitForTimeout(100);
      await call('setBlocks', 'b0 b1 b2-edited b3');
      await page.waitForTimeout(100);
      expect(await threadCount()).toContain('2 threads');
    });

    test('a second draft gets its own window and keeps the text', async () => {
      await record(WINDOW, () => call('draft', 'b0'));
      await page.keyboard.type('Half written');
      const frames = await record(WINDOW, () => call('draft', 'b2'));
      expectFadeOut(frames, 0);
      expectFadeIn(track(frames, 1));
      await page.keyboard.type(', then finished');
      expect(await page.locator(`${WINDOW} textarea`).inputValue()).toBe(
        'Half written, then finished',
      );
    });

    for (const button of ['Discard comment draft', 'Cancel']) {
      test(`"${button}" drops the text`, async () => {
        await record(WINDOW, () => call('draft', 'b0'));
        await page.keyboard.type('Never mind');
        await page.getByRole('button', { name: button, exact: true }).click();
        await page.waitForTimeout(400);
        await record(WINDOW, () => call('draft', 'b2'));
        expect(await page.locator(`${WINDOW} textarea`).inputValue()).toBe('');
      });
    }

    test('the block buttons fade from one block to the next', async () => {
      const first = await pointAt('b0');
      await record(LIGHT, () => page.mouse.move(first.x, first.y));
      const second = await pointAt('b1');
      const frames = await record(LIGHT, () => page.mouse.move(second.x, second.y));
      expectFadeOut(frames, 0);
      expectFadeIn(track(frames, 1), 0.9);
    });

    test('block buttons left early fade from where they got to', async () => {
      const first = await pointAt('b0');
      const second = await pointAt('b1');
      const frames = await record(LIGHT, async () => {
        await page.mouse.move(first.x, first.y);
        await page.waitForTimeout(40);
        await page.mouse.move(second.x, second.y);
      });
      const path = track(frames, 0);
      const peak = Math.max(...path.map(({ opacity }) => opacity));
      const left = path.findIndex((seen) => seen.leaving);
      expect(left).toBeGreaterThan(0);
      // One frame of grace: the last one before leaving is still fading in.
      expect(peak - (path[left - 1]?.opacity ?? 0)).toBeLessThan(0.2);
    });

    test('a new selection gets its own buttons, a growing one keeps them', async () => {
      const growing = await record(DARK, () => selectIn('b0'));
      expect(new Set(growing.flat().map(({ node }) => node)).size).toBe(1);
      expect(track(growing, 0)[0]?.opacity).toBeLessThan(0.5);
      const frames = await record(DARK, () => selectIn('b2'));
      expectFadeOut(frames, 0);
      expect(track(frames, 1)[0]?.opacity).toBeLessThan(0.5);
      expect(frames.at(-1)?.map(({ opacity }) => opacity)).toEqual([1]);
    });

    test('both bars open a draft', async () => {
      // Not the first block: its toolbar would sit above the page.
      await selectIn('b1');
      await page.waitForTimeout(300);
      await page.locator(DARK).getByRole('button', { name: '+ Comment' }).click();
      await page.waitForTimeout(400);
      expect(await page.locator(`${WINDOW} textarea`).count()).toBe(1);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.waitForTimeout(400);

      const { x, y } = await pointAt('b3');
      await page.mouse.move(x, y);
      await page.getByRole('button', { name: 'Comment on this block' }).click();
      await page.waitForTimeout(400);
      expect(await page.locator(`${WINDOW} textarea`).count()).toBe(1);
    });

    test('reduced motion swaps windows at once', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await load();
      await record(WINDOW, () => call('open', 'a'));
      const frames = await record(WINDOW, () => call('open', 'b'));
      expect(frames.every((frame) => frame.length <= 1)).toBe(true);
      expect(frames.flat().every(({ opacity }) => opacity === 1)).toBe(true);
    });
  },
);
