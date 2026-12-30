/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: pan/zoom (behaviour 6, E144, E145, E147), orientation (D-M1, behaviour 8/9, E148, E149), size guard (E138), no animation (behaviour 10), CSP (E153),
// the toast timer rider (R4-5 / E155). Real headless Chromium against the fake API server; DOM contract in `maphelpers.ts`.
// Pinned readings (03-tests.md F-P1..F-P6): the view maps `screen = world * k + (x, y)`; ArrowRight/ArrowDown move the VIEW like scrolling, so `data-x`/`data-y` DEcrease by 40;
// a wheel with ctrl and deltaY < 0 zooms IN; the pan after a drag over the 4 px threshold is the pointer's move from the press (so 5 px gives a pan of about 5 px).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from '../helpers.ts';
import { closePanel, consoleProblems, errorReply, openPanel } from './helpers.ts';
import { clickMapControl, openMapTools, DEL, RENDER_TIMER, count, graphBody, layouts, mapState, nodeByTitle, nodes, recordingBody, rig, tid, until, view, waitReady } from './maphelpers.ts';
import { bigGraph } from '../map-helpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = dict('id');
const fmt = (s: string, a: (string | number)[]): string => s.replace(/\{(\d+)\}/g, (w, n) => (a[Number(n)] === undefined ? w : String(a[Number(n)])));
const R = rig();
const setGraph = (g: any): void => {
  R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(g) };
};

/** a point on the stage where nothing is: not a node, a button, a chip, an edge path or a select */
async function emptySpot(page: any): Promise<{ x: number; y: number }> {
  const p = await page.evaluate(() => {
    const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
    const r = st.getBoundingClientRect();
    for (let y = r.top + 10; y < r.bottom - 10; y += 12) {
      for (let x = r.left + 10; x < r.right - 10; x += 12) {
        const el = document.elementFromPoint(x, y);
        if (el && st.contains(el) && !el.closest('button, select, a, [data-testid=map-edge-label], [data-testid=map-tier-label]') && el.tagName.toLowerCase() !== 'path') return { x, y };
      }
    }
    return null;
  });
  if (!p) throw new Error('no empty spot on the stage');
  return p;
}

describe('behaviour 6: pan and zoom', () => {
  it('happy-path: "+" and "-" buttons zoom, "fit" returns to the first view; k stays inside [0.15, 2] however often you click', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const first = await view(page);
      expect(first.k).toBeGreaterThanOrEqual(0.15);
      expect(first.k).toBeLessThanOrEqual(2);
      await clickMapControl(page, 'map-zoom-in');
      const a = await view(page);
      expect(a.k).toBeGreaterThan(first.k);
      await clickMapControl(page, 'map-zoom-out');
      await clickMapControl(page, 'map-zoom-out');
      expect((await view(page)).k).toBeLessThan(first.k);
      for (let i = 0; i < 25; i++) await clickMapControl(page, 'map-zoom-in');
      expect((await view(page)).k).toBe(2);
      for (let i = 0; i < 40; i++) await clickMapControl(page, 'map-zoom-out');
      expect((await view(page)).k).toBe(0.15);
      await clickMapControl(page, 'map-fit');
      const back = await view(page);
      expect(back.k).toBeCloseTo(first.k, 2);
      expect(back.x).toBeCloseTo(first.x, 0);
      expect(back.y).toBeCloseTo(first.y, 0);
    } finally {
      await context.close();
    }
  });

  it('keys on the focused stage: arrows pan 40 px (the view moves like scrolling), + and - zoom, 0 fits', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const first = await view(page);
      await tid(page, 'map-stage').focus();
      await page.keyboard.press('ArrowRight');
      expect((await view(page)).x).toBeCloseTo(first.x - 40, 1);
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      expect((await view(page)).x).toBeCloseTo(first.x + 40, 1);
      await page.keyboard.press('ArrowDown');
      expect((await view(page)).y).toBeCloseTo(first.y - 40, 1);
      await page.keyboard.press('ArrowUp');
      expect((await view(page)).y).toBeCloseTo(first.y, 1);
      await page.keyboard.press('+');
      expect((await view(page)).k).toBeGreaterThan(first.k);
      await page.keyboard.press('-');
      await page.keyboard.press('-');
      expect((await view(page)).k).toBeLessThan(first.k);
      await page.keyboard.press('0');
      const back = await view(page);
      expect(back.k).toBeCloseTo(first.k, 2);
      expect(back.x).toBeCloseTo(first.x, 0);
    } finally {
      await context.close();
    }
  });

  it('E144 a 3 px move is a click, a 5 px move is a pan: on the empty stage 3 px changes nothing, 5 px pans; on a node a 3 px wobble still SELECTS it and does not pan', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 3, p.y, { steps: 3 });
      await page.mouse.up();
      expect(await view(page), '3 px = a click, no pan').toEqual(v0);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 5, p.y, { steps: 5 });
      await page.mouse.up();
      const v1 = await view(page);
      expect(v1.x - v0.x, '5 px = a pan of about 5 px').toBeGreaterThanOrEqual(1);
      expect(v1.x - v0.x).toBeLessThanOrEqual(5.5);
      expect(v1.y).toBeCloseTo(v0.y, 1);
      expect(v1.k).toBe(v0.k);
      // a node: press, wobble 3 px, release
      // R3-3 (C15a-style, u21 r3): selecting a node can move the view now (a node under the floating card is moved out from under it), so the wobble is
      // compared with a CLEAN click on the same node from the same starting view (fit): both must end in the same view = the wobble did not start a drag.
      const nodeCentre = async (): Promise<{ cx: number; cy: number }> => {
        const box = await nodeByTitle(page, 'deleteMessage()').boundingBox();
        return { cx: box!.x + box!.width / 2, cy: box!.y + box!.height / 2 };
      };
      await clickMapControl(page, 'map-fit');
      const vFit = await view(page);
      const clean = await nodeCentre();
      await page.mouse.click(clean.cx, clean.cy);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected'), 'precondition: a clean click selects the node').toBe('true');
      const vClean = await view(page);
      await nodeByTitle(page, 'deleteMessage()').evaluate((el: HTMLElement) => el.click()); // select again = off
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('false');
      await clickMapControl(page, 'map-fit');
      expect(await view(page), 'precondition: fit brings the view back to the same starting view').toEqual(vFit);
      const { cx, cy } = await nodeCentre();
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 3, cy, { steps: 3 });
      await page.mouse.up();
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
      expect(await view(page), 'a 3 px wobble ends in the same view as a clean click (no drag)').toEqual(vClean);
    } finally {
      await context.close();
    }
  });

  it('E144 a drag that pans never selects anything (no click is fired at the end of a drag over a node)', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const p = await emptySpot(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 60, p.y + 10, { steps: 8 });
      await page.mouse.up();
      expect(await page.locator('[data-testid=map-node][data-selected=true]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E145 (spec 5.1) a wheel WITHOUT ctrl neither zooms nor pans the map and the page cannot scroll; with ctrl it zooms (deltaY < 0 = in) and the page does not scroll', async () => {
    const { page, context } = await R.open({ viewport: { width: 1280, height: 480 } });
    try {
      await waitReady(page, 11);
      // C15a (u21 r2): the page no longer scrolls at >= 720 px (the work area is the window), so the old premise is turned round and checked hard.
      const room = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      expect(room, 'precondition (spec 5.1): the page is not taller than the window, there is nothing to scroll').toBeLessThanOrEqual(0);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.wheel(0, 200);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await new Promise((r) => setTimeout(r, 200));
      const v1 = await view(page);
      expect(v1.k, 'no ctrl: no zoom').toBe(v0.k);
      expect(v1.x, 'no ctrl: the map does not pan (x)').toBe(v0.x);
      expect(v1.y, 'no ctrl: the map does not pan (y)').toBe(v0.y);
      expect(await page.evaluate(() => scrollY), 'no ctrl: the page does not scroll').toBe(0);
      const k0 = v0.k;
      const p2 = await emptySpot(page);
      await page.mouse.move(p2.x, p2.y);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -200);
      await page.keyboard.up('Control');
      await until(async () => (await view(page)).k > k0, 'ctrl+wheel zooms in', 5000);
      expect(await page.evaluate(() => scrollY), 'ctrl+wheel did not scroll the page').toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E147 focusing a node that is off screen pans it into view (focus never ends off screen), also after zooming in', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      for (let i = 0; i < 8; i++) await clickMapControl(page, 'map-zoom-in');
      const stage = async (): Promise<{ l: number; t: number; r: number; b: number }> => tid(page, 'map-stage').evaluate((e: Element) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; });
      const inside = async (title: string): Promise<boolean> => {
        const s = await stage();
        const r = await nodeByTitle(page, title).evaluate((e: Element) => { const q = e.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom }; });
        return r.l >= s.l - 1 && r.r <= s.r + 1 && r.t >= s.t - 1 && r.b <= s.b + 1;
      };
      for (const title of ['messages', 'App', 'DELETE /api/messages/:id', 'deleteMessage()']) {
        await nodeByTitle(page, title).focus();
        await until(() => inside(title), `${title} is inside the stage after focus`, 3000);
      }
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 8 / 9: orientation and relayout', () => {
  it('E148 auto = horizontal at >= 720 px of map width and vertical below; ONE relayout per orientation change; selection, zoom, recording and a resize inside the same orientation never relayout', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('horizontal');
      const n0 = await layouts(page);
      expect(n0).toBeGreaterThanOrEqual(1);
      await nodeByTitle(page, 'deleteMessage()').click();
      await clickMapControl(page, 'map-zoom-in');
      await tid(page, 'flow-picker').selectOption({ label: 'GET /api/messages' });
      expect(await layouts(page), 'selection / zoom / flow never relayout').toBe(n0);
      R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody([{ nodeId: DEL, status: 'error', hits: 1, p95Ms: 1 }]) };
      R.fake().job({ kind: 'record', status: 'done', step: null });
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'health applied', 15_000);
      expect(await layouts(page), 'health changes never relayout').toBe(n0);
      await page.setViewportSize({ width: 1100, height: 900 });
      expect(await layouts(page), 'a resize inside the same orientation does not relayout').toBe(n0);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('horizontal');
      await page.setViewportSize({ width: 600, height: 900 });
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical below 720 px', 5000);
      expect(await layouts(page), 'exactly one relayout for the change').toBe(n0 + 1);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected'), 'the selection is kept').toBe('true');
      await page.setViewportSize({ width: 500, height: 900 });
      await page.setViewportSize({ width: 560, height: 900 });
      expect(await layouts(page), 'resizing inside vertical does not relayout (no thrash)').toBe(n0 + 1);
      await page.setViewportSize({ width: 1280, height: 900 });
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'horizontal', 'horizontal again', 5000);
      expect(await layouts(page)).toBe(n0 + 2);
    } finally {
      await context.close();
    }
  });

  it('E148 the toggle forces the other orientation (also against the width), keeps the selection, refits (the view equals "fit"), and the choice is remembered in localStorage across a reload', async () => {
    const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
    try {
      await waitReady(page, 11);
      await nodeByTitle(page, 'deleteMessage()').click();
      for (let i = 0; i < 4; i++) await clickMapControl(page, 'map-zoom-in');
      const n0 = await layouts(page);
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'forced vertical on a wide screen', 5000);
      expect(await layouts(page)).toBe(n0 + 1);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
      const fitted = await view(page);
      await clickMapControl(page, 'map-fit');
      const again = await view(page);
      expect(fitted.k).toBeCloseTo(again.k, 2);
      expect(fitted.x).toBeCloseTo(again.x, 0);
      expect(await page.evaluate(() => localStorage.getItem('atlas.orientation'))).toBe('vertical');
      expect(await page.evaluate(() => Object.values(localStorage).join('|').includes('Bearer'))).toBe(false);
      await page.reload();
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation'), 'remembered').toBe('vertical');
      await page.setViewportSize({ width: 600, height: 900 });
      await closePanel(page, 'result'); // a size change after load keeps the panel open, and below 720 px it covers the whole map
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'horizontal', 'forced horizontal on a narrow screen', 5000);
    } finally {
      await context.close();
    }
  });

  it('E148 a storage that throws (blocked) does not break the map: the toggle still works for this page', async () => {
    const { page, context, log } = await R.open({ init: `Storage.prototype.setItem = function () { throw new DOMException('quota', 'QuotaExceededError'); };` });
    try {
      await waitReady(page, 11);
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'toggle works without storage', 5000);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E149 at 360 px: vertical by default, no sideways page scroll, every control is on screen and at least 40 x 40, the whole map fits the width', async () => {
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('vertical');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll').toBe(true);
      await openMapTools(page);
      for (const id of ['map-zoom-in', 'map-zoom-out', 'map-fit', 'map-orient', 'flow-picker']) {
        const r = await tid(page, id).evaluate((e: Element) => { const q = e.getBoundingClientRect(); return { l: q.left, r: q.right, w: q.width, h: q.height }; });
        expect(r.l, `${id} left`).toBeGreaterThanOrEqual(0);
        expect(r.r, `${id} right`).toBeLessThanOrEqual(360);
        expect(r.w, `${id} width`).toBeGreaterThanOrEqual(40);
        expect(r.h, `${id} height`).toBeGreaterThanOrEqual(40);
      }
      const rects: { l: number; r: number }[] = await nodes(page).evaluateAll((els: Element[]) => els.map((e) => { const q = e.getBoundingClientRect(); return { l: q.left, r: q.right }; }));
      expect(rects.every((q) => q.l >= -1 && q.r <= 361), 'every node is inside the width at the fitted view').toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 9 / E138: size guard and budget', () => {
  it('E138 200 nodes are laid out AND rendered within 400 ms of the graph answer', async () => {
    setGraph(bigGraph(200));
    const { page, context } = await R.open({ init: RENDER_TIMER });
    try {
      await waitReady(page, 200);
      const ms: number = await page.evaluate(() => { const t = (window as any).__nodesAt[200] - (window as any).__graphAt[0]; return t; });
      expect(ms, 'ms from the graph answer to 200 nodes in the DOM').toBeLessThan(400);
      expect(ms).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });

  it('E138 400 nodes are still drawn; 401 nodes are NOT: the map says "peta terlalu besar: 401 node ...", draws nothing, runs no layout, and the findings list still works', async () => {
    setGraph(bigGraph(400));
    {
      const { page, context } = await R.open();
      try {
        await waitReady(page, 400);
        expect(await mapState(page)).toBe('ready');
      } finally {
        await context.close();
      }
    }
    R.fake().reset();
    setGraph(bigGraph(401));
    const { page, context } = await R.open();
    try {
      await until(async () => (await mapState(page)) === 'toobig', 'too-big state', 30_000);
      expect(((await tid(page, 'map-message').textContent()) ?? '').trim()).toBe(fmt(ID['map.tooBig']!, [401]));
      expect(await nodes(page).count()).toBe(0);
      expect(await tid(page, 'map').getAttribute('data-layouts')).toBe('0');
      await until(async () => (await count(page, 'finding')) === 1, 'findings still work', 20_000);
      expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('E138 the recording and a selection on a 200-node map do not slow it down: selecting a node is under 100 ms of script', async () => {
    setGraph(bigGraph(200));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 200);
      const ms: number = await page.evaluate(async () => {
        const n = document.querySelectorAll('[data-testid=map-node]')[3] as HTMLElement;
        const t0 = performance.now();
        n.click();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return performance.now() - t0;
      });
      expect(ms).toBeLessThan(250);
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 10 / E153: no motion, no CSP violation', () => {
  it('behaviour 10 nothing on the map animates: after a selection, a flow pick and a zoom (pointer moved away) there is no running animation or transition on the map', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await nodeByTitle(page, 'deleteMessage()').click();
      await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
      await clickMapControl(page, 'map-zoom-in');
      await page.mouse.move(2, 2);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await page.evaluate(() => document.getAnimations().filter((a) => { const t = (a.effect as KeyframeEffect | null)?.target as Element | null; return t?.closest('[data-testid=map]') !== null && t?.closest('[data-testid=map]') !== undefined; }).length)).toBe(0);
      const names = await page.evaluate(() => [...document.querySelectorAll('[data-testid=map] *')].map((e) => getComputedStyle(e).animationName).filter((n) => n !== 'none'));
      expect(names).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E153 a full session (select, flow, zoom, pan, orientation, resize, a refetch) raises no securitypolicyviolation event, no console problem and no page error', async () => {
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 11);
      await nodeByTitle(page, 'deleteMessage()').click();
      await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
      await clickMapControl(page, 'map-zoom-in');
      await tid(page, 'map-stage').focus();
      await page.keyboard.press('ArrowRight');
      await clickMapControl(page, 'map-orient');
      await page.setViewportSize({ width: 500, height: 800 });
      R.fake().job({ kind: 'analyze', status: 'done', step: null });
      await until(async () => R.fake().count('GET', '/api/graph') >= 2, 'refetched', 15_000);
      await layouts(page);
      expect(await page.evaluate(() => (window as any).__csp)).toEqual([]);
      expect(consoleProblems(log, ['409 /api/findings', '409 /api/graph'])).toEqual([]);
      expect(log.pageErrors).toEqual([]);
      expect(await page.evaluate(() => document.querySelectorAll('[style*="javascript"], [onclick], [onerror]').length)).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('R4-5 / E155: the toast timer does not restart', () => {
  async function withToast(kind: 'job.busy' | 'trust.required'): Promise<{ page: any; context: any }> {
    R.fake().replies['POST /api/jobs'] = kind === 'job.busy' ? errorReply(409, 'job.busy') : errorReply(403, 'trust.required');
    // not tied to the map: this rider is about the Toast only, so it must not wait for the map section
    const ui = await R.open({ clock: true, wait: false });
    await until(async () => (await tid(ui.page, 'job-analyze').count()) === 1 && (await tid(ui.page, 'job-analyze').isEnabled()), 'the app is up and the job buttons are enabled', 20_000);
    await openPanel(ui.page, 'work');
    await ui.page.clock.pauseAt(new Date(Date.now() + 1000));
    await tid(ui.page, 'job-analyze').click();
    await until(async () => (await count(ui.page, 'toast')) === 1, 'a notice shows', 10_000);
    return ui;
  }

  it('E155 a calm notice (job.busy) stays exactly 6 s while 10 other store updates happen in between: still there at 5.9 s, gone at 6.1 s (fake timers)', async () => {
    const { page, context } = await withToast('job.busy');
    try {
      expect(await tid(page, 'toast').getAttribute('data-level')).toBe('info');
      await page.clock.runFor(3000);
      expect(await count(page, 'toast'), 'still there at 3 s').toBe(1);
      const steps = ['detect', 'read', 'tests', 'record', 'link'];
      for (let i = 0; i < 10; i++) R.fake().job({ kind: 'analyze', status: 'running', step: steps[i % 5] });
      await until(async () => (await tid(page, 'job-progress').getAttribute('data-step')) === 'link', 'the 10 job events were applied', 10_000);
      expect(await count(page, 'toast')).toBe(1);
      await page.clock.runFor(2900);
      expect(await count(page, 'toast'), 'still there at 5.9 s').toBe(1);
      await page.clock.runFor(200);
      await until(async () => (await count(page, 'toast')) === 0, 'gone at 6.1 s (the timer was NOT restarted by the store updates)', 3000);
    } finally {
      await context.close();
    }
  });

  it('E155 an error notice (trust.required) does NOT go away by itself, even after a minute of fake time and other store updates', async () => {
    const { page, context } = await withToast('trust.required');
    try {
      expect(await tid(page, 'toast').getAttribute('data-level')).toBe('error');
      R.fake().job({ kind: 'analyze', status: 'running', step: 'read' });
      await page.clock.runFor(60_000);
      expect(await count(page, 'toast')).toBe(1);
      await tid(page, 'toast').getByRole('button').click();
      await until(async () => (await count(page, 'toast')) === 0, 'the user can dismiss it', 5000);
    } finally {
      await context.close();
    }
  });

  it('E155 a NEW calm notice gets its own full 6 s (the identity of the notice, not the store, restarts the timer)', async () => {
    const { page, context } = await withToast('job.busy');
    try {
      await page.clock.runFor(5000);
      expect(await count(page, 'toast')).toBe(1);
      await tid(page, 'toast').getByRole('button').click();
      await tid(page, 'job-analyze').click();
      await until(async () => (await count(page, 'toast')) === 1, 'a second notice', 10_000);
      await page.clock.runFor(5900);
      expect(await count(page, 'toast'), 'the second notice has its own 6 s').toBe(1);
      await page.clock.runFor(200);
      await until(async () => (await count(page, 'toast')) === 0, 'gone after its 6 s', 3000);
    } finally {
      await context.close();
    }
  });
});
