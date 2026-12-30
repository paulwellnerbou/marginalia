import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { mixedHistory, unspacedHistory } from './fixtures/activity-feed.js';

// A real layout engine: which rows are on screen is the thing under test.
describe.if(process.env.MARGINALIA_TEST_PROFILE === 'chromium')(
  'activity feed and history in the browser',
  () => {
    let browser: Browser;
    let server: ReturnType<typeof Bun.serve>;
    let page: Page;
    const errors: Error[] = [];

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'marginalia-activity-test-'));
      let script: string;
      try {
        // Built in a separate process: Bun's test-module resolver does not
        // map .js imports onto TypeScript sources.
        const result = Bun.spawnSync([
          process.execPath,
          'build',
          `${import.meta.dir}/fixtures/activity-list.tsx`,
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
      server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/api/documents/test/history') return Response.json({ history: [] });
          if (path === '/api/documents/mixed/history')
            return Response.json({ history: mixedHistory(300) });
          if (path === '/api/documents/unspaced/history')
            return Response.json({ history: unspacedHistory(300) });
          if (path === '/fixture.js')
            return new Response(script, { headers: { 'Content-Type': 'text/javascript' } });
          if (path === '/app.css')
            return new Response(Bun.file(`${import.meta.dir}/../src/styles/app.css`));
          if (path === '/radix.css')
            return new Response(
              Bun.file(Bun.resolveSync('@radix-ui/themes/styles.css', import.meta.dir)),
            );
          return new Response(
            '<!doctype html><link rel="stylesheet" href="/radix.css"><link rel="stylesheet" href="/app.css"><div id="app"></div><script type="module" src="/fixture.js"></script>',
            { headers: { 'Content-Type': 'text/html' } },
          );
        },
      });
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage();
      page.setDefaultTimeout(3000);
      page.on('pageerror', (err) => errors.push(err));
    });

    afterEach(() => {
      expect(errors.splice(0)).toEqual([]);
    });

    afterAll(async () => {
      await browser?.close();
      server?.stop(true);
    });

    async function open(query = '') {
      await page.goto(`http://127.0.0.1:${server.port}/${query}`);
      await page.waitForSelector('.history-entry');
    }

    const rowCount = () => page.locator('.history-entry').count();

    /** Waits until rows, not spacers, fill the scroller from top to bottom. */
    async function expectFilled() {
      await page.waitForFunction(() => {
        const scroller = document.querySelector('#scroller')?.getBoundingClientRect();
        const rows = [...document.querySelectorAll('.history-entry')];
        const first = rows[0]?.getBoundingClientRect();
        const last = rows.at(-1)?.getBoundingClientRect();
        if (!scroller || !first || !last) return false;
        // The list's own padding and the last row's margin are not rows.
        return first.top <= scroller.top + 40 && last.bottom >= scroller.bottom - 40;
      });
    }

    async function scrollTo(fraction: number) {
      await page.evaluate((fraction) => {
        const el = document.querySelector('#scroller');
        if (!el) throw new Error('Missing scroller');
        el.scrollTop = (el.scrollHeight - el.clientHeight) * fraction;
      }, fraction);
      await expectFilled();
    }

    test('a long feed renders only the rows near the viewport, wherever it is scrolled', async () => {
      await open('?count=1000');
      await expectFilled();
      expect(await rowCount()).toBeLessThan(80);
      await scrollTo(0.5);
      expect(await rowCount()).toBeLessThan(80);
      await scrollTo(1);
      // Rows measured on arrival can move the end; settle on it.
      await scrollTo(1);
      const last = page.locator('.history-entry').last();
      expect(await last.innerText()).toContain('Started a thread');
      expect(await last.evaluate((el) => getComputedStyle(el).borderBottomStyle)).toBe('none');
      await last.click();
      expect(await page.evaluate(() => (window as Window & { opened?: string[] }).opened)).toEqual([
        't1',
      ]);
    });

    test('new activity arriving while scrolled down leaves rows on screen', async () => {
      await open('?count=1000');
      await scrollTo(0.5);
      await page.evaluate(() => (window as Window & { addThread?: () => void }).addThread?.());
      await expectFilled();
      expect(await rowCount()).toBeLessThan(80);
    });

    /** Largest move of an on-screen row beyond the 100px it was scrolled by. */
    async function worstJumpScrollingUp(steps: number) {
      return page.evaluate(async (steps) => {
        const scroller = document.querySelector('#scroller');
        if (!scroller) throw new Error('Missing scroller');
        const top = scroller.getBoundingClientRect().top;
        let worst = 0;
        for (let i = 0; i < steps; i++) {
          const row = [...document.querySelectorAll('.history-entry')].find(
            (el) => el.getBoundingClientRect().top > top + 100,
          );
          if (!row) throw new Error('No row on screen');
          const before = row.getBoundingClientRect().top;
          scroller.scrollTop -= 100;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          worst = Math.max(worst, Math.abs(row.getBoundingClientRect().top - before - 100));
        }
        return worst;
      }, steps);
    }

    // Not every browser anchors scrolling, so rows must arrive at the height
    // their spacer held. One text line of error is as close as a guess gets.
    test('scrolling up into unseen rows keeps the text in place', async () => {
      await open('?count=1000');
      await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
      await scrollTo(0.5);
      expect(await worstJumpScrollingUp(40)).toBeLessThanOrEqual(17);
    });

    test.each([320, 520])('mixed rows %dpx wide are as tall as estimated', async (width) => {
      await open('?mixed&count=300');
      await page.addStyleTag({
        content: `* { overflow-anchor: none !important; } #scroller { width: ${width}px !important; }`,
      });
      await scrollTo(0.5);
      expect(await worstJumpScrollingUp(60)).toBeLessThanOrEqual(17);
    });

    test('rows measured before a resize are estimated afresh after it', async () => {
      await open('?count=1000');
      await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
      for (let i = 1; i <= 8; i++) await scrollTo(i / 200);
      await page.evaluate(() => {
        const el = document.querySelector<HTMLElement>('#scroller');
        if (el) el.style.width = '260px';
        // The resize itself re-wraps the text above; only what follows counts.
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      await expectFilled();
      expect(await worstJumpScrollingUp(30)).toBeLessThanOrEqual(17);
    });

    test('a short feed renders every row', async () => {
      await open('?count=20');
      expect(await rowCount()).toBe(40);
    });

    test('a long history renders only the rows near the viewport, wherever it is scrolled', async () => {
      await open('?history');
      await expectFilled();
      expect(await rowCount()).toBeLessThan(80);
      await scrollTo(0.5);
      expect(await rowCount()).toBeLessThan(80);
      await scrollTo(1);
      // Rows measured on arrival can move the end; settle on it.
      await scrollTo(1);
      const last = page.locator('.history-entry').last();
      expect(await last.textContent()).toContain('0000299');
      await last.getByRole('button', { name: 'Restore version...' }).click();
      expect(await page.getByRole('alertdialog').textContent()).toContain('0000299');
    });

    // In a narrow panel a byline that only just fits can go either way, by a line of 24px.
    test.each([
      ['mixed', 260, 25],
      ['mixed', 320, 17],
      ['mixed', 520, 17],
      ['unspaced', 320, 17],
    ])('%s history rows %dpx wide are as tall as estimated', async (rows, width, tolerance) => {
      await open(`?history=${rows}`);
      await page.addStyleTag({
        content: `* { overflow-anchor: none !important; } #scroller { width: ${width}px !important; }`,
      });
      await scrollTo(0.5);
      expect(await worstJumpScrollingUp(60)).toBeLessThanOrEqual(tolerance);
    });

    const reload = () =>
      page.evaluate(() => (window as Window & { reload?: () => void }).reload?.());

    test('the row that was current is measured again once a newer revision replaces it', async () => {
      await open('?history');
      await page.addStyleTag({
        content: '* { overflow-anchor: none !important; } #scroller { width: 320px !important; }',
      });
      await scrollTo(0.1);
      const [first, ...rest] = mixedHistory(300);
      await page.route('**/history', (route) =>
        route.fulfill({ json: { history: [{ ...first, oid: 'f'.repeat(40) }, first, ...rest] } }),
      );
      const height = () => page.evaluate(() => document.querySelector('#scroller')?.scrollHeight);
      const before = await height();
      await reload();
      await page.waitForFunction(
        (before) => document.querySelector('#scroller')?.scrollHeight !== before,
        before,
      );
      await page.unroute('**/history');
      const steps = await page.evaluate(() =>
        Math.floor((document.querySelector('#scroller')?.scrollTop ?? 0) / 100),
      );
      expect(steps).toBeGreaterThan(20);
      expect(await worstJumpScrollingUp(steps)).toBeLessThanOrEqual(17);
    });

    test.each(['?history', '?count=1000'])(
      'Page Down keeps scrolling after the focused row is gone (%s)',
      async (query) => {
        await open(query);
        const focusable = page.locator('.history-entry button, .history-entry[role=button]');
        await focusable.first().focus();
        for (let i = 0; i < 8; i++) {
          await page.keyboard.press('PageDown');
          await page.waitForTimeout(100);
        }
        await page.waitForFunction(
          () => (document.querySelector('#scroller')?.scrollTop ?? 0) > 3000,
        );
        expect(await page.evaluate(() => document.activeElement?.id)).toBe('scroller');
      },
    );

    test('the history still follows the scroll after a failed reload', async () => {
      await open('?history');
      await page.route('**/history', (route) => route.fulfill({ status: 500, json: {} }));
      await reload();
      await page.getByText('Could not load history').waitFor();
      await page.unroute('**/history');
      await reload();
      await page.waitForSelector('.history-entry');
      await scrollTo(0.5);
      expect(await rowCount()).toBeLessThan(80);
    });
  },
);
