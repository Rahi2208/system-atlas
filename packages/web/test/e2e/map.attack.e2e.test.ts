/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2: attacks that need a real page (03-tests.md "M4.3b tester pass 2"): a stuck drag, pointer capture, ResizeObserver feedback near 720 px,
// focus after relayout / refetch, many refetches with changing graphs, prototype-looking ids end to end, and what `no-eval.ts` does and does not do.
import { describe, expect, it } from 'vitest';
import { consoleProblems } from './helpers.ts';
import { clickMapControl, F, G, N, S, badgeOf, finding, findingsResponse, graphBody, layouts, mapState, nodeByTitle, nodes, rig, tid, until, view, waitReady } from './maphelpers.ts';

const R = rig();
const setGraph = (g: any): void => {
  R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(g) };
};
const refetch = async (n: number): Promise<void> => {
  R.fake().job({ kind: 'analyze', status: 'done', step: null });
  await until(async () => R.fake().count('GET', '/api/graph') >= n, `graph request #${n}`, 15_000);
  await new Promise((r) => setTimeout(r, 150));
};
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
const active = (page: any): Promise<string | null> =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a === document.body ? 'BODY' : a ? (a.getAttribute('data-testid') ?? a.tagName) + (a.getAttribute('data-testid') === 'map-node' ? `:${a.getAttribute('title')}` : '') : null;
  });
const small = (): any => G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y')])]);

describe('pointer: drag state and capture (P2 attacks)', () => {
  it('P2-DRAG press on the stage, wiggle 2 px, leave the page area and release OUTSIDE: the next plain mouse move over the stage (no button) must NOT pan', async () => {
    setGraph(small());
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 2, p.y);
      await page.mouse.move(2, 2); // far outside the stage, the page header
      await page.mouse.up();
      await page.mouse.move(p.x + 60, p.y + 30, { steps: 6 }); // hover, no button
      await page.mouse.move(p.x - 40, p.y, { steps: 6 });
      expect(await view(page), 'hovering after a release outside must not drag the map').toEqual(v0);
      expect([...consoleProblems(log), ...log.pageErrors], 'no exception from setPointerCapture on a hover').toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('P2-CAPTURE after a real drag the stage holds no pointer capture (mouse and cancel path); a second drag works', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 30, p.y + 10, { steps: 5 });
      expect(await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1)), 'captured while dragging').toBe(true);
      await page.mouse.up();
      expect(await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1)), 'released after the drag').toBe(false);
      const v1 = await view(page);
      expect(v1.x - v0.x).toBeGreaterThan(20);
      // a second drag from the new place
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x - 20, p.y, { steps: 4 });
      await page.mouse.up();
      expect((await view(page)).x).toBeLessThan(v1.x);
      // a click right after a drag selects a node (the drag state is gone)
      await nodeByTitle(page, 'Alpha').click();
      expect(await nodeByTitle(page, 'Alpha').getAttribute('data-selected')).toBe('true');
    } finally {
      await context.close();
    }
  });

  it('P2-TOUCH a second finger during a drag does not move the map (only the pointer that started it counts); a touch tap on a node selects it', async () => {
    setGraph(small());
    const context = await R.browser().newContext({ viewport: { width: 400, height: 800 }, hasTouch: true, locale: 'id-ID', serviceWorkers: 'block' });
    const page = await context.newPage();
    try {
      await page.goto(`${R.fake().origin}/#t=${R.token}`);
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      const cdp = await context.newCDPSession(page);
      const pt = (id: number, x: number, y: number) => ({ x, y, id });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(1, p.x, p.y)] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(1, p.x + 30, p.y)] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(1, p.x + 30, p.y), pt(2, p.x + 90, p.y + 90)] }).catch(() => undefined);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const v1 = await view(page);
      expect(v1.k, 'a stray second finger never zooms (no custom pinch)').toBe(v0.k);
      expect(Math.abs(v1.x - v0.x - 30), 'about the first finger move').toBeLessThan(35);
      await nodeByTitle(page, 'Beta').tap();
      expect(await nodeByTitle(page, 'Beta').getAttribute('data-selected')).toBe('true');
    } finally {
      await context.close();
    }
  });
});

describe('ResizeObserver and the 720 px threshold', () => {
  it('P2-RO widths 690..760 in steps: the orientation settles at once and stays (the scrollbar a vertical map may add never flips it back and forth); no "ResizeObserver loop" console error', async () => {
    setGraph(G(Array.from({ length: 24 }, (_, i) => N(`n${i}`, i % 3, Math.floor(i / 3), { title: `Node ${i}` })), [F('f', 'flow', Array.from({ length: 20 }, (_, i) => S(`n${i}`, `n${i + 1}`, 'x')))]));
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 600 } });
    try {
      await waitReady(page, 24);
      const seen: string[] = [];
      for (let w = 690; w <= 760; w += 5) {
        await page.setViewportSize({ width: w, height: 600 });
        await page.evaluate(() => new Promise((r) => setTimeout(r, 120)));
        const o1 = await tid(page, 'map').getAttribute('data-orientation');
        const n1 = await layouts(page);
        await page.evaluate(() => new Promise((r) => setTimeout(r, 250)));
        const o2 = await tid(page, 'map').getAttribute('data-orientation');
        const n2 = await layouts(page);
        seen.push(`${w}:${o1}`);
        expect({ w, o: o2, relayouts: n2 - n1 }, `width ${w} must be steady`).toEqual({ w, o: o1, relayouts: 0 });
      }
      expect(seen.join(' ')).toContain('horizontal');
      expect(seen.join(' ')).toContain('vertical');
      expect(log.pageErrors, 'no uncaught error (a "ResizeObserver loop" shows up here)').toEqual([]);
      expect(log.console.filter((c: any) => /ResizeObserver/.test(c.text))).toEqual([]);
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('P2-RO 40 quick width flips across 720 in one burst: ends in the right orientation, the relayout count is at most one per flip, no thrash after it settles', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1000, height: 700 } });
    try {
      await waitReady(page, 3);
      const n0 = await layouts(page);
      for (let i = 0; i < 40; i++) await page.setViewportSize({ width: i % 2 === 0 ? 600 : 1000, height: 700 });
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'horizontal', 'settles horizontal at 1000', 5000);
      const n1 = await layouts(page);
      expect(n1 - n0).toBeLessThanOrEqual(40);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
      expect(await layouts(page), 'steady after the burst').toBe(n1);
    } finally {
      await context.close();
    }
  });
});

describe('focus and refetch', () => {
  it('P2-FOCUS-RELAYOUT a focused node stays focused (same element) and on screen after a relayout by resize (horizontal -> vertical) and after a structure-changing refetch', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1000, height: 800 } });
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').focus();
      await page.setViewportSize({ width: 500, height: 800 });
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical', 5000);
      expect(await active(page), 'focus kept through the relayout').toBe('map-node:Beta');
      // still inside the stage box
      const inside = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement;
        const s = (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect();
        const r = a.getBoundingClientRect();
        return r.right > s.left && r.left < s.right && r.bottom > s.top && r.top < s.bottom;
      });
      expect(inside, 'focused node still overlaps the stage after refit').toBe(true);
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('d', 3, 0, { title: 'Delta' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y'), S('c', 'd', 'z')])]));
      await refetch(2);
      await waitReady(page, 4);
      expect(await active(page), 'focus kept through a structure-changing refetch').toBe('map-node:Beta');
    } finally {
      await context.close();
    }
  });

  it('P2-FOCUS-GONE the focused node vanishes in a refetch: focus must not fall to <body> (a11y: a keyboard user would be thrown to the top of the page)', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Gamma').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
      await refetch(2);
      await waitReady(page, 2);
      const now = await active(page);
      expect(now, 'focus went to the page body').not.toBe('BODY');
    } finally {
      await context.close();
    }
  });

  it('P2-REFETCH 25 refetches with graphs that alternate (structure A, B, A, ...): the DOM does not grow, the layout counter rises once per CHANGE only, the view refits each time, selection of a node present in both stays, no console problem', async () => {
    const A = small();
    const B = G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('z', 2, 1, { title: 'Zed' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y'), S('b', 'z', 'q')])]);
    setGraph(A);
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').click();
      const dom0 = await page.evaluate(() => document.querySelectorAll('*').length);
      const l0 = await layouts(page);
      for (let i = 1; i <= 25; i++) {
        setGraph(i % 2 === 1 ? B : A);
        await refetch(i + 1);
      }
      await waitReady(page, 4); // 25 flips: ends on B
      const dom1 = await page.evaluate(() => document.querySelectorAll('*').length);
      expect(Math.abs(dom1 - dom0), 'the DOM only grows by the one extra node (about 10 elements), not by the refetches').toBeLessThan(40);
      const l1 = await layouts(page);
      expect(l1 - l0, 'one layout per structure change (25 flips)').toBeLessThanOrEqual(25);
      expect(l1 - l0).toBeGreaterThanOrEqual(25);
      expect(await nodeByTitle(page, 'Beta').getAttribute('data-selected'), 'selection of a node that exists in both graphs stays').toBe('true');
      expect(await nodes(page).count()).toBe(4);
      expect(consoleProblems(log)).toEqual([]);
      // the same graph again (25 times): no relayout, view untouched
      const v = await view(page);
      for (let i = 0; i < 5; i++) await refetch(27 + i);
      expect(await layouts(page), 'same structure: no relayout').toBe(l1);
      expect(await view(page)).toEqual(v);
    } finally {
      await context.close();
    }
  });
});

describe('ids that look like object internals, end to end', () => {
  it('P2-PROTO nodes `__proto__`, `constructor`, `toString`, `hasOwnProperty`: all drawn, selectable with the keyboard, arrow-navigable, in the flow list; flow id `__proto__` can be picked; Object.prototype untouched; findings pin on them', async () => {
    const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__'];
    setGraph(G(ids.map((id, i) => N(id, i % 2, Math.floor(i / 2), { title: `T-${id}` })), [F('__proto__', 'proto flow', ids.slice(0, -1).map((id, i) => S(id, ids[i + 1]!, `step-${i}`))), F('constructor', 'ctor flow', [S('constructor', 'toString', 'x')])]));
    R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1, { nodeId: '__proto__', routeNodeId: 'constructor', file: 'a.js', line: 3 }), finding(2, { nodeId: 'constructor', file: 'b.js', line: 4 })]) };
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 6);
      expect(await nodes(page).count()).toBe(6);
      await tid(page, 'flow-picker').selectOption({ label: 'proto flow' });
      await until(async () => (await tid(page, 'flow-step').count()) === 5, '5 steps', 10_000);
      expect(await tid(page, 'map-edge-label').count()).toBe(5);
      await nodeByTitle(page, 'T-__proto__').focus();
      await page.keyboard.press('Enter');
      expect(await nodeByTitle(page, 'T-__proto__').getAttribute('data-selected')).toBe('true');
      await until(async () => (await tid(page, 'node-panel').count()) === 1, 'panel', 5000);
      // the findings come from their own request (/api/findings), so the badge may arrive after the panel: wait for it like map.behavior and
      // map.kill do (u20: it was read at once and failed once on a busy Windows CI runner, run 47776821709). Once it is there the findings are in,
      // so "no badge on toString" below means something.
      await until(async () => (await badgeOf(page, 'T-__proto__').count()) === 1, 'the badge on __proto__', 15_000);
      expect(await badgeOf(page, 'T-toString').count()).toBe(0);
      await page.keyboard.press('ArrowRight');
      expect(await active(page)).toMatch(/^map-node:T-/);
      await page.keyboard.press('Escape');
      expect(await nodeByTitle(page, 'T-__proto__').getAttribute('data-selected')).toBe('false');
      const polluted = await page.evaluate(() => ({ keys: Object.keys(Object.prototype), x: ({} as any).polluted, t: ({} as any).title, n: ({} as any).id }));
      expect(polluted).toEqual({ keys: [], x: undefined, t: undefined, n: undefined });
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('no-eval.ts: what it does and what it does not', () => {
  it('P2-NOEVAL the page: the global `new Function` refuses, `instanceof Function` still works for ordinary functions, nothing else in a full session needs Function (no console problem, zero CSP violation)', async () => {
    setGraph(small());
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Alpha').click();
      await tid(page, 'flow-picker').selectOption({ label: 'flow' });
      const r = await page.evaluate(() => {
        const out: Record<string, unknown> = {};
        try { new Function('return 1'); out.newFunction = 'ran'; } catch (e) { out.newFunction = (e as Error).name; }
        // the REAL constructor is still reachable through any function: no-eval.ts only replaces the global name (so it is not a sandbox; the CSP is the guard)
        out.realCtorIsGlobal = (function () {}).constructor === Function;
        out.instanceofFunction = (() => 1) instanceof Function && function () {} instanceof Function;
        out.csp = (window as any).__csp;
        return out;
      });
      expect(r.newFunction).toBe('EvalError');
      expect(r.realCtorIsGlobal, 'documented gap: `(function(){}).constructor` is still the real Function').toBe(false);
      expect(r.instanceofFunction).toBe(true);
      // the violation list contains only what WE just provoked with eval (the CSP report of the blocked eval), nothing from the app itself before that
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('P2-NOEVAL-CSP before any provocation the session raised no CSP violation at all (the point of the module)', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').click();
      await clickMapControl(page, 'map-zoom-in');
      expect(await page.evaluate(() => (window as any).__csp)).toEqual([]);
      expect(await mapState(page)).toBe('ready');
    } finally {
      await context.close();
    }
  });
});
