import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';

type Change = 'remove' | 'insert' | 'insertThenRerender' | 'reverse' | 'relayout' | 'tagAndMove';

/** One painted frame: each item's on-screen top and opacity, ghosts apart. */
type Frame = {
  items: Record<string, { top: number; left: number; opacity: number }>;
  ghosts: Array<{ name: string; opacity: number }>;
};

// A real browser, because the slides run on the compositor and the
// positions they start from are measured from layout.
describe.if(process.env.MARGINALIA_TEST_PROFILE === 'chromium')('FlipGroup', () => {
  let browser: Browser;
  let server: ReturnType<typeof Bun.serve>;
  let page: Page;
  const errors: Error[] = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'marginalia-flip-group-test-'));
    let script: string;
    try {
      const result = Bun.spawnSync([
        process.execPath,
        'build',
        `${import.meta.dir}/fixtures/flip-group.tsx`,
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
          '<!doctype html><link rel="stylesheet" href="/app.css"><body style="margin:0"><div id="app"></div><script type="module" src="/fixture.js"></script>',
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

  async function open() {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector('[data-name="d"]');
  }

  /** Apply a change and record every frame from just before it until it settles. */
  function record(change: Change, id = ''): Promise<Frame[]> {
    return page.evaluate(
      async ({ change, id }) => {
        const frames: Frame[] = [];
        const snap = () => {
          const frame: Frame = { items: {}, ghosts: [] };
          for (const el of document.querySelectorAll<HTMLElement>('[data-flip-key]')) {
            const rect = el.getBoundingClientRect();
            frame.items[el.dataset.name ?? ''] = {
              top: rect.top,
              left: rect.left,
              opacity: Number(getComputedStyle(el).opacity),
            };
          }
          for (const el of document.querySelectorAll<HTMLElement>('.flip-ghosts > *')) {
            frame.ghosts.push({
              name: el.dataset.name ?? '',
              opacity: Number(getComputedStyle(el).opacity),
            });
          }
          frames.push(frame);
        };
        snap();
        (window as unknown as { flip: Record<Change, (id: string) => void> }).flip[change](id);
        const end = performance.now() + 600;
        while (performance.now() < end) {
          await new Promise((done) => requestAnimationFrame(done));
          snap();
        }
        return frames;
      },
      { change, id },
    );
  }

  function path(frames: Frame[], name: string, axis: 'top' | 'left' | 'opacity' = 'top') {
    return frames.flatMap((frame) => (frame.items[name] ? [frame.items[name][axis]] : []));
  }

  /** Starts where it was, ends elsewhere, passing through the middle without turning back. */
  function expectGlide(values: number[]) {
    const [before = 0, first = 0] = values;
    const last = values.at(-1) ?? 0;
    const distance = Math.abs(last - before);
    expect(distance).toBeGreaterThan(20);
    expect(Math.abs(first - before)).toBeLessThan(distance / 2);
    expect(values.some((v) => Math.abs(v - before) > 2 && Math.abs(v - last) > 2)).toBe(true);
    const sign = Math.sign(last - before);
    for (let i = 1; i < values.length; i++) {
      expect(sign * ((values[i] ?? 0) - (values[i - 1] ?? 0))).toBeGreaterThan(-0.5);
    }
  }

  test('a neighbour slides into the gap a leaving item leaves, which fades where it was', async () => {
    await open();
    const frames = await record('remove', 'b');
    expectGlide(path(frames, 'c'));
    expectGlide(path(frames, 'd'));
    const ghost = frames.flatMap((f) => f.ghosts.filter((g) => g.name === 'b'));
    expect(ghost.length).toBeGreaterThan(2);
    expect(ghost[0]?.opacity).toBeGreaterThan(0.6);
    expect(ghost.at(-1)?.opacity).toBeLessThan(0.4);
    // Gone once faded.
    expect(frames.at(-1)?.ghosts).toEqual([]);
  });

  test('an arrival fades in while the rest make room', async () => {
    await open();
    const frames = await record('insert', 'z');
    const opacity = path(frames, 'z', 'opacity');
    expect(opacity[0]).toBeLessThan(0.4);
    expect(opacity.at(-1)).toBe(1);
    expectGlide(path(frames, 'a'));
  });

  test('a render while something fades in lets the fade carry on', async () => {
    await open();
    const frames = await record('insertThenRerender', 'z');
    const opacity = path(frames, 'z', 'opacity');
    expect(opacity[0]).toBeLessThan(0.4);
    // Never turns back, and does not jump straight to full when the render comes.
    for (let i = 1; i < opacity.length; i++) {
      expect((opacity[i] ?? 0) - (opacity[i - 1] ?? 0)).toBeGreaterThan(-0.01);
      expect((opacity[i] ?? 0) - (opacity[i - 1] ?? 0)).toBeLessThan(0.5);
    }
    expect(opacity.at(-1)).toBe(1);
  });

  test('a reordered list slides every item to its new place', async () => {
    await open();
    const frames = await record('reverse');
    for (const name of ['a', 'b', 'c', 'd']) expectGlide(path(frames, name));
  });

  test('an item drawn as another element slides over while the old one fades', async () => {
    await open();
    await record('remove', 'a');
    const frames = await record('relayout');
    // Same place, new element: it fades in rather than popping.
    const opacity = path(frames, 'b', 'opacity');
    expect(opacity[1]).toBeLessThan(0.5);
    expect(opacity.at(-1)).toBe(1);
    expect(frames.some((f) => f.ghosts.some((g) => g.name === 'b'))).toBe(true);
  });

  test('something inside a moving item rides along instead of sliding twice', async () => {
    await open();
    const frames = await record('tagAndMove');
    expectGlide(path(frames, 'a'));
    // The tag arrives with a fade and keeps its place inside its item.
    const offsets = frames.flatMap((f) =>
      f.items.tag && f.items.a ? [f.items.tag.top - f.items.a.top] : [],
    );
    expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThan(1);
    expect(path(frames, 'tag', 'opacity')[0]).toBeLessThan(0.5);
  });

  test('with reduced motion everything moves at once', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open();
    const frames = await record('remove', 'b');
    const tops = path(frames, 'c');
    expect(tops[1]).toBe(tops.at(-1));
    expect(frames.every((f) => f.ghosts.length === 0)).toBe(true);
  });
});
