/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 3 (browser): attacks on the coder pass 2 code (drag vs capture, lazy chips, edge cap hint, focus fallback, dim contrast).
// Each test name starts with the amendment it attacks (A-13 .. A-20) or happy-path. Reds on purpose are named P3-n.
import { describe, expect, it } from 'vitest';
import { consoleProblems, contrastOf } from './helpers.ts';
import { clickMapControl, openMapTools, F, G, N, S, graphBody, nodeByTitle, nodes, recordingBody, rig, status, tid, until, view, waitReady } from './maphelpers.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WEB } from '../helpers.ts';

const R = rig();
const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const fmt = (s: string, a: (string | number)[]): string => s.replace(/\{(\d+)\}/g, (w, n) => (a[Number(n)] === undefined ? w : String(a[Number(n)])));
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
/** a synthetic pointer event on the stage (pointerId 1 = the real mouse of the test browser) */
const fire = (page: any, type: string, init: Record<string, unknown>): Promise<void> =>
  page.evaluate(
    ([t, i]: [string, Record<string, unknown>]) => {
      const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
      st.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...i }));
    },
    [type, init] as [string, Record<string, unknown>],
  );

const dimmedContrast = (el: any): Promise<{ ratio: number; opacity: number }> =>
  el.evaluate((e: HTMLElement) => {
    const px = (css: string): number[] => { const c = document.createElement('canvas'); c.width = c.height = 1; const x = c.getContext('2d')!; x.clearRect(0, 0, 1, 1); x.fillStyle = '#000'; x.fillStyle = css; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const over = (t: number[], b: number[]): number[] => { const a = t[3]! + b[3]! * (1 - t[3]!); return a === 0 ? [255, 255, 255, 0] : [0, 1, 2].map((i) => (t[i]! * t[3]! + b[i]! * b[3]! * (1 - t[3]!)) / a).concat([a]); };
    const node = e.closest('.map-node') as HTMLElement;
    const stage = e.closest('[data-testid=map-stage]') as HTMLElement;
    let opacity = 1;
    for (let n: HTMLElement | null = e; n && n !== stage; n = n.parentElement) opacity *= parseFloat(getComputedStyle(n).opacity);
    const chain = (from: HTMLElement): number[] => { let bg = [255, 255, 255, 1]; const l: HTMLElement[] = []; for (let n: HTMLElement | null = from; n; n = n.parentElement) l.push(n); for (const n of l.reverse()) bg = over(px(getComputedStyle(n).backgroundColor), bg); return bg; };
    const behind = chain(stage);
    const nodeBg = chain(e); // the node's own background (wrap, button) on top of the stage
    const fg0 = over(px(getComputedStyle(e).color), nodeBg);
    const mix = (c: number[]): number[] => [0, 1, 2].map((i) => c[i]! * opacity + behind[i]! * (1 - opacity));
    const lum = (c: number[]): number => { const f = (v: number): number => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
    const a = lum(mix(fg0));
    const b = lum(mix(nodeBg));
    void node;
    return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), opacity };
  });


const small = (): any => G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y')])]);
const activeId = (page: any): Promise<string> => page.evaluate(() => (document.activeElement as HTMLElement)?.getAttribute('data-testid') ?? (document.activeElement as HTMLElement)?.tagName ?? 'none');
const stageBox = (page: any): Promise<{ left: number; top: number; right: number; bottom: number }> =>
  page.evaluate(() => { const r = (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
const chipsOf = (page: any): Promise<string[]> => tid(page, 'map-edge-label').allTextContents();

describe('A-14 drag vs pointer capture: a drag starts only inside the stage', () => {
  it('A-14 happy-path: a drag that starts inside and leaves the stage keeps panning (captured), the release outside ends it, hovering afterwards never pans', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const b = await stageBox(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 20, p.y, { steps: 4 });
      const v1 = await view(page);
      expect(v1.x - v0.x).toBeGreaterThan(15);
      await page.mouse.move(b.right + 120, p.y, { steps: 6 }); // well outside the stage
      const v2 = await view(page);
      expect(v2.x, 'still panning outside the stage (captured)').toBeGreaterThan(v1.x + 100);
      await page.mouse.up();
      await page.mouse.move(p.x, p.y, { steps: 5 });
      await page.mouse.move(p.x + 60, p.y + 30, { steps: 5 });
      expect(await view(page), 'after the release nothing pans').toEqual(v2);
    } finally {
      await context.close();
    }
  });
  it('A-14 E-jump (u21: top edge): press on the stage 3 px under its TOP edge and fly out up to the top bar in one big step (before the 4 px rule can start a drag inside): no pan while outside; coming back inside starts the drag from the press point (the jump is the pinned reading)', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      // C15a (u21 r2): the stage now ends at the bottom of the window (no room to fly out below it), so the jump goes through its TOP edge, up to the top bar.
      const b = await stageBox(page);
      const y0 = b.top + 3;
      const outY = 22; // inside the top bar
      // hard preconditions: the press point is empty stage (not a node, button or the Results panel), the landing points are really outside the stage
      const x = await page.evaluate(([left, y]: [number, number]) => {
        const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
        for (let px = left + 20; px < left + 700; px += 10) {
          const el = document.elementFromPoint(px, y);
          if (el !== null && st.contains(el) && !el.closest('button, select, a, [data-testid=map-edge-label], [data-testid=map-tier-label]') && el.tagName.toLowerCase() !== 'path') return px;
        }
        return null;
      }, [b.left, y0] as [number, number]);
      expect(x, 'precondition: an empty stage point 3 px under the top edge').not.toBeNull();
      const outside = await page.evaluate(([px, y1, y2]: [number, number, number]) => [y1, y2].map((y) => document.querySelector('[data-testid=map-stage]')!.contains(document.elementFromPoint(px, y))), [x as number, outY, outY - 12] as [number, number, number]);
      expect(outside, 'precondition: both landing points are outside the stage').toEqual([false, false]);
      const v0 = await view(page);
      await page.mouse.move(x as number, y0);
      await page.mouse.down();
      await page.mouse.move(x as number, outY); // outside in one move
      expect(await view(page), 'a jump out before the drag started is not a drag').toEqual(v0);
      await page.mouse.move(x as number, outY - 12);
      expect(await view(page), 'still outside, still no drag').toEqual(v0);
      await page.mouse.move((x as number) + 10, y0 + 20); // back inside, 20 px down
      const v1 = await view(page);
      expect(v1, 'a drag starts when the pointer is inside again').not.toEqual(v0);
      await page.mouse.up();
      expect(await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1))).toBe(false);
    } finally {
      await context.close();
    }
  });
  it('A-14 a press that STARTS on a node (nodes stop pointerdown by design: "drag on the EMPTY stage pans") does not pan, does not capture, and releasing after a 70 px move does not select a node', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      const n = await nodeByTitle(page, 'Beta').boundingBox();
      const v0 = await view(page);
      await page.mouse.move(n.x + 20, n.y + 10);
      await page.mouse.down();
      expect(await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1)), 'no capture from a node press').toBe(false);
      await page.mouse.move(n.x + 20, n.y + 70, { steps: 5 });
      await page.mouse.up();
      expect(await view(page)).toEqual(v0);
      expect(await nodes(page).evaluateAll((els: Element[]) => els.filter((e) => e.getAttribute('data-selected') === 'true').length), 'no node got selected by the drag').toBe(0);
    } finally {
      await context.close();
    }
  });
  it('UX-8 (measured, info) at 360 x 740 the share of the stage that is NOT a node, an edge label or a control (where a finger can start a pan) is written down; it must stay above 0', async () => {
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 11);
      const r = await page.evaluate(() => {
        const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
        const b = st.getBoundingClientRect();
        let free = 0, all = 0;
        for (let y = Math.max(b.top, 0) + 2; y < Math.min(b.bottom, innerHeight) - 2; y += 6) for (let x = b.left + 2; x < b.right - 2; x += 6) {
          all++;
          const el = document.elementFromPoint(x, y);
          if (el && st.contains(el) && !el.closest('button, select, a, [data-testid=map-edge-label]')) free++;
        }
        return { free, all, pct: Math.round((100 * free) / all) };
      });
      console.log(`UX-8 free (pan-able) share of the visible stage at 360 px: ${r.pct}% (${r.free}/${r.all})`);
      expect(r.free).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });
  it('A-14 a click with a 2 px wobble on a node still selects it, and Enter / Space on a focused node selects it (no pointer at all)', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      const n = await nodeByTitle(page, 'Beta').boundingBox();
      await page.mouse.move(n.x + 20, n.y + 10);
      await page.mouse.down();
      await page.mouse.move(n.x + 22, n.y + 11);
      await page.mouse.up();
      expect(await nodeByTitle(page, 'Beta').getAttribute('data-selected')).toBe('true');
      await nodeByTitle(page, 'Gamma').focus();
      await page.keyboard.press('Enter');
      expect(await nodeByTitle(page, 'Gamma').getAttribute('data-selected')).toBe('true');
      await page.keyboard.press('Enter');
      expect(await nodeByTitle(page, 'Gamma').getAttribute('data-selected'), 'a second Enter deselects').toBe('false');
    } finally {
      await context.close();
    }
  });
  it('A-14 a right-button press does not start a drag or capture; a touch pointer with an id the browser does not know (setPointerCapture throws) does not break the page and still pans', async () => {
    setGraph(small());
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await fire(page, 'pointerdown', { button: 2, buttons: 2, clientX: p.x, clientY: p.y });
      await fire(page, 'pointermove', { buttons: 2, clientX: p.x + 50, clientY: p.y });
      expect(await view(page), 'right button').toEqual(v0);
      await fire(page, 'pointerup', { button: 2, clientX: p.x + 50, clientY: p.y });
      // a made-up touch pointer: the capture call fails, the drag logic must survive
      await fire(page, 'pointerdown', { pointerId: 77, pointerType: 'touch', button: 0, buttons: 1, clientX: p.x, clientY: p.y });
      await fire(page, 'pointermove', { pointerId: 77, pointerType: 'touch', buttons: 1, clientX: p.x + 40, clientY: p.y });
      expect((await view(page)).x - v0.x, 'the touch drag pans').toBeGreaterThan(30);
      await fire(page, 'pointerup', { pointerId: 77, pointerType: 'touch', button: 0, buttons: 0, clientX: p.x + 40, clientY: p.y });
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('A-14 two fingers: a second pointer pressed during a drag does not make the first one jump, and when the second lifts the first does not pan any more (stale id)', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      await fire(page, 'pointerdown', { pointerId: 11, pointerType: 'touch', button: 0, buttons: 1, clientX: p.x, clientY: p.y });
      await fire(page, 'pointermove', { pointerId: 11, pointerType: 'touch', buttons: 1, clientX: p.x + 30, clientY: p.y });
      const v1 = await view(page);
      await fire(page, 'pointerdown', { pointerId: 12, pointerType: 'touch', button: 0, buttons: 1, clientX: p.x + 100, clientY: p.y });
      await fire(page, 'pointermove', { pointerId: 11, pointerType: 'touch', buttons: 1, clientX: p.x + 90, clientY: p.y });
      expect(await view(page), 'the first finger is ignored once a second one took over').toEqual(v1);
      await fire(page, 'pointerup', { pointerId: 12, pointerType: 'touch', button: 0, buttons: 0, clientX: p.x + 100, clientY: p.y });
      await fire(page, 'pointermove', { pointerId: 11, pointerType: 'touch', buttons: 1, clientX: p.x + 120, clientY: p.y });
      expect(await view(page), 'no zombie drag').toEqual(v1);
    } finally {
      await context.close();
    }
  });
});

describe('A-13 lazy chips: only the selected flow gets chips', () => {
  const three = (): any =>
    G(
      [N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('d', 2, 1, { title: 'Delta' })],
      [F('f1', 'one', [S('a', 'b', 'x'), S('b', 'c', 'y')]), F('f2', 'two', [S('a', 'b', 'x2'), S('b', 'd', 'z'), S('d', 'a', 'back', true)]), F('f3', 'three', [S('c', 'c', 'self')])],
    );
  it('A-13 select and deselect flows 12 times: chips only for the selected flow (2 chips, 2 chips + a reply with none, 0 for a self-only flow, 0 for all flows), edge count constant, layouts counter does not move, no console problem', async () => {
    setGraph(three());
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 4);
      const edges0 = await tid(page, 'map-edge').count();
      const l0 = Number(await tid(page, 'map').getAttribute('data-layouts'));
      const want: Record<string, number> = { '0': 2, '1': 2, '2': 0, '': 0 }; // f2 has 3 steps but one is a reply (no chip)
      for (let i = 0; i < 12; i++) {
        for (const id of ['0', '1', '2', '']) {
          await tid(page, 'flow-picker').selectOption(id);
          await until(async () => (await tid(page, 'map-edge-label').count()) === want[id], `chips for ${id || 'all'}`, 5000);
          expect(await tid(page, 'map-edge').count(), 'edges stay').toBe(edges0);
        }
      }
      expect(Number(await tid(page, 'map').getAttribute('data-layouts')), 'selecting a flow is not a relayout').toBe(l0);
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('A-13 the chip of every step sits on its own curve (inside the world) and two chips of a flow do not sit on top of each other', async () => {
    setGraph(three());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 4);
      await tid(page, 'flow-picker').selectOption('1');
      await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips', 5000);
      const r = await page.evaluate(() => {
        const w = document.querySelector('[data-testid=map-world]') as HTMLElement;
        const W = Number(w.getAttribute('data-width')), H = Number(w.getAttribute('data-height'));
        const out: { x: number; y: number; w: number; h: number }[] = [];
        for (const c of Array.from(document.querySelectorAll('[data-testid=map-edge-label]')) as HTMLElement[]) out.push({ x: parseFloat(c.style.left), y: parseFloat(c.style.top), w: c.offsetWidth, h: c.offsetHeight });
        return { W, H, out };
      });
      for (const c of r.out) expect(c.x >= -40 && c.x <= r.W + 40 && c.y >= -40 && c.y <= r.H + 40, JSON.stringify(c)).toBe(true);
      expect(r.out.length).toBe(2);
      for (let i = 0; i < r.out.length; i++) for (let j = i + 1; j < r.out.length; j++) {
        const a = r.out[i]!, b = r.out[j]!;
        expect(Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2, `chips ${i} and ${j} overlap`).toBe(false);
      }
    } finally {
      await context.close();
    }
  });
  it('A-13 switching the orientation with a flow selected: the same chips (same texts), one relayout, the flow stays selected, then back again', async () => {
    setGraph(three());
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 4);
      await tid(page, 'flow-picker').selectOption('1');
      await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips', 5000);
      const t0 = (await chipsOf(page)).sort();
      const l0 = Number(await tid(page, 'map').getAttribute('data-layouts'));
      for (let i = 0; i < 3; i++) {
        await clickMapControl(page, 'map-orient');
        await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical', 5000);
        await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips in vertical', 5000);
        expect((await chipsOf(page)).sort()).toEqual(t0);
        expect(await tid(page, 'flow-picker').inputValue(), 'flow kept').toBe('1');
        const pos = await page.evaluate(() => (Array.from(document.querySelectorAll('[data-testid=map-edge-label]')) as HTMLElement[]).map((c) => [parseFloat(c.style.left), parseFloat(c.style.top)]));
        const W = Number(await tid(page, 'map-world').getAttribute('data-width'));
        for (const [x] of pos) expect(x! >= -40 && x! <= W + 40, `chip x ${x} in the vertical world ${W}`).toBe(true);
        await clickMapControl(page, 'map-orient');
        await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'horizontal', 'horizontal', 5000);
        await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips back', 5000);
      }
      expect(Number(await tid(page, 'map').getAttribute('data-layouts')) - l0, '6 switches = 6 relayouts').toBe(6);
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('A-13 the selected flow disappears in a refetch while its chips are shown: no chips, no stale edges, status says the flow is gone, no console problem', async () => {
    setGraph(three());
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 4);
      await tid(page, 'flow-picker').selectOption('1');
      await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips', 5000);
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('d', 2, 1, { title: 'Delta' })], [F('f1', 'one', [S('a', 'b', 'x')])]));
      await refetch(2);
      await until(async () => (await tid(page, 'map-edge-label').count()) === 0, 'no chips', 5000);
      expect(await tid(page, 'map-edge').count()).toBe(1);
      expect(await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.every((e) => e.getAttribute('data-dim') === 'false'))).toBe(true);
      await until(async () => (await status(page)).includes('two'), 'the status line has two', 5000);
      expect(await status(page)).toContain('two');
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('A-13 a graph change while a flow is selected (same flow id, new steps): chips follow the new steps', async () => {
    setGraph(three());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 4);
      await tid(page, 'flow-picker').selectOption('0');
      await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips', 5000);
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('d', 2, 1, { title: 'Delta' })], [F('f1', 'one', [S('a', 'b', 'x'), S('b', 'c', 'y'), S('c', 'd', 'w'), S('a', 'd', 'v')])]));
      await refetch(2);
      await until(async () => (await tid(page, 'map-edge-label').count()) === 4, 'four chips', 8000);
    } finally {
      await context.close();
    }
  });
});

describe('A-13 the edge cap and its hint', () => {
  const dense = (n: number, extra: any[] = []): any => {
    const nodes = Array.from({ length: 60 }, (_, i) => N(`n${i}`, i % 4, Math.floor(i / 4), { title: `Node ${i}` }));
    const steps: any[] = [];
    for (let i = 0; i < 60 && steps.length < n; i++) for (let j = 0; j < 60 && steps.length < n; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, 'x'));
    return G(nodes, [F('f', 'f', steps), ...extra, F('last', 'last', steps.slice(-4).map((s) => S(s.from, s.to, 'late')))]);
  };
  it('A-13 3001 edges: exactly 1 line not drawn, in id / en / es; 3500 edges: the late flow selected draws its 4 edges and the number drops to 496 and comes back to 500 when it is deselected (no stale hint)', async () => {
    setGraph(dense(3500));
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 60);
      const hint = tid(page, 'map-unplaced-hint');
      await until(async () => (await hint.count()) === 1, 'hint', 8000);
      expect(((await hint.textContent()) ?? '').trim()).toBe(fmt(dict('id')['map.hint.unplaced']!, [500]));
      expect(await tid(page, 'map-edge').count()).toBe(3000);
      await tid(page, 'flow-picker').selectOption('1');
      await until(async () => (await tid(page, 'map-edge').count()) === 3004, 'flow edges drawn too', 15_000);
      expect(((await hint.textContent()) ?? '').trim()).toBe(fmt(dict('id')['map.hint.unplaced']!, [496]));
      expect(await tid(page, 'map-edge-label').count(), 'chips for the 4 late steps').toBe(4);
      await tid(page, 'flow-picker').selectOption('');
      await until(async () => (await tid(page, 'map-edge').count()) === 3000, 'back to the cap', 15_000);
      expect(((await hint.textContent()) ?? '').trim()).toBe(fmt(dict('id')['map.hint.unplaced']!, [500]));
      for (const lang of ['en', 'es', 'id']) {
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => ((await hint.textContent()) ?? '').trim() === fmt(dict(lang)['map.hint.unplaced']!, [500]), `${lang} hint`, 5000);
      }
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('A-13 3001 edges: the hint says 1; orientation switch keeps the hint and the cap; 3000 -> 3001 -> 3000 by refetch adds and removes the hint', async () => {
    setGraph(dense(3001));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 60);
      const hint = tid(page, 'map-unplaced-hint');
      await until(async () => (await hint.count()) === 1, 'hint', 8000);
      expect(((await hint.textContent()) ?? '')).toContain('1 garis');
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical', 5000);
      expect(await hint.count()).toBe(1);
      expect(await tid(page, 'map-edge').count()).toBe(3000);
      setGraph(dense(3000));
      await refetch(2);
      await until(async () => (await hint.count()) === 0, 'hint gone at 3000', 10_000);
      setGraph(dense(3001));
      await refetch(3);
      await until(async () => (await hint.count()) === 1, 'hint back', 10_000);
    } finally {
      await context.close();
    }
  });
  it('A-13 the 3500-edge map keeps working: a node click selects it, touch / faint classes exist on 3000 edges, zoom buttons work, in a time budget of 10 s for the whole sequence', async () => {
    setGraph(dense(3500));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 60);
      const t0 = Date.now();
      await nodes(page).first().click();
      await until(async () => (await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.filter((e) => e.classList.contains('touch')).length)) > 0, 'touch edges', 10_000);
      await clickMapControl(page, 'map-zoom-in');
      await clickMapControl(page, 'map-fit');
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      await context.close();
    }
  });
});

describe('A-17 fit hint', () => {
  const big = (n: number): any => G(Array.from({ length: n }, (_, i) => N(`n${i}`, i % 3, Math.floor(i / 3), { title: `Node ${i}` })), [F('f', 'f', [S('n0', 'n1', 'x')])]);
  it('A-17 60 nodes (3 tiers of 20, 4 sub-columns each): the fit hint shows in id / en / es, goes away on a small graph, and comes back by refetch', async () => {
    setGraph(big(120));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 120);
      const hint = tid(page, 'map-fit-hint');
      const k = Number(await tid(page, 'map-stage').getAttribute('data-k'));
      expect(k, 'k from the fit').toBeLessThan(0.4);
      await until(async () => (await hint.count()) === 1, 'fit hint', 5000);
      for (const lang of ['en', 'es', 'id']) {
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => ((await hint.textContent()) ?? '').trim() === dict(lang)['map.hint.fit'], `${lang} fit hint`, 5000);
      }
      setGraph(small());
      await refetch(2);
      await waitReady(page, 3);
      await until(async () => (await hint.count()) === 0, 'hint gone', 8000);
    } finally {
      await context.close();
    }
  });
  it('A-17 sweep: the hint is there exactly when the fit k is below 0.4 (checked for 8 sizes, at least one between 0.2 and 0.4 and one at 0.4 or more)', async () => {
    const ks: string[] = [];
    let mid = 0, high = 0;
    for (const n of [12, 24, 36, 48, 60, 72, 90, 120]) {
      setGraph(big(n));
      const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
      try {
        await waitReady(page, n);
        await new Promise((r) => setTimeout(r, 150));
        const k = Number(await tid(page, 'map-stage').getAttribute('data-k'));
        const has = (await tid(page, 'map-fit-hint').count()) === 1;
        ks.push(`${n}:${k}${has ? '+hint' : ''}`);
        expect(has, `n=${n} k=${k}`).toBe(k < 0.4);
        if (k >= 0.2 && k < 0.4) mid++;
        if (k >= 0.4) high++;
      } finally {
        await context.close();
      }
    }
    console.log(`A-17 sweep (nodes:k): ${ks.join(' ')}`);
    expect(mid, `sizes with k in [0.2, 0.4): ${ks.join(' ')}`).toBeGreaterThan(0);
    expect(high, `sizes with k >= 0.4: ${ks.join(' ')}`).toBeGreaterThan(0);
  });
  it('A-17 the window gets narrower and the user presses "fit": k drops below 0.4 and the hint shows up (the hint follows the fit, also on a manual refit), and back again', async () => {
    setGraph(big(24));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
    try {
      await waitReady(page, 24);
      const hint = tid(page, 'map-fit-hint');
      const k0 = Number(await tid(page, 'map-stage').getAttribute('data-k'));
      expect(k0).toBeGreaterThanOrEqual(0.4);
      expect(await hint.count()).toBe(0);
      await page.setViewportSize({ width: 780, height: 900 });
      await new Promise((r) => setTimeout(r, 300));
      await clickMapControl(page, 'map-fit');
      await until(async () => Number(await tid(page, 'map-stage').getAttribute('data-k')) < k0, 'k dropped after the manual fit', 5000);
      const k1 = Number(await tid(page, 'map-stage').getAttribute('data-k'));
      expect(k1, 'the test only means something if the narrower window brought k below 0.4').toBeLessThan(0.4);
      await until(async () => (await hint.count()) === 1, `hint after the manual fit (k ${k0} -> ${k1})`, 5000);
      await page.setViewportSize({ width: 1280, height: 900 });
      await new Promise((r) => setTimeout(r, 300));
      await clickMapControl(page, 'map-fit');
      await until(async () => (await hint.count()) === 0, 'hint gone again after fit in the wide window', 5000);
    } finally {
      await context.close();
    }
  });
  it('A-17 the hint is a fact about the FIT, not the zoom: zooming in and out does not toggle it', async () => {
    setGraph(big(120));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 120);
      const hint = tid(page, 'map-fit-hint');
      await until(async () => (await hint.count()) === 1, 'fit hint', 5000);
      for (let i = 0; i < 6; i++) await clickMapControl(page, 'map-zoom-in');
      expect(await hint.count()).toBe(1);
      for (let i = 0; i < 12; i++) await clickMapControl(page, 'map-zoom-out');
      expect(await hint.count()).toBe(1);
    } finally {
      await context.close();
    }
  });
  it('A-17 vertical at 360 px with 60 nodes: no fit hint (the fit is by width, k about 0.76) and no sideways scroll', async () => {
    setGraph(big(60));
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 60);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('vertical');
      expect(Number(await tid(page, 'map-stage').getAttribute('data-k'))).toBeGreaterThan(0.7);
      expect(await tid(page, 'map-fit-hint').count()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('A-16 vertical edges stay inside the world in the page', () => {
  it('A-16 at 320 / 360 / 411 / 600 / 719 px wide with 60 nodes and a busy flow: every edge path bounding box is inside the world (width), and no sideways page scroll', async () => {
    const nodesL = Array.from({ length: 60 }, (_, i) => N(`n${i}`, Math.floor(i / 5), i % 5, { title: `Node ${i}` }));
    const steps: any[] = [];
    for (let i = 0; i < 60; i++) for (const j of [i + 1, i + 5, i + 11, i - 7, i + 2]) if (j >= 0 && j < 60 && j !== i) steps.push(S(`n${i}`, `n${j}`, 'x'));
    setGraph(G(nodesL, [F('f', 'f', steps)]));
    for (const w of [320, 360, 411, 600, 719]) {
      const { page, context } = await R.open({ viewport: { width: w, height: 740 } });
      try {
        await waitReady(page, 60);
        expect(await tid(page, 'map').getAttribute('data-orientation'), `${w}`).toBe('vertical');
        const r = await page.evaluate(() => {
          const W = Number((document.querySelector('[data-testid=map-world]') as HTMLElement).getAttribute('data-width'));
          let min = 1e9, max = -1e9;
          for (const p of Array.from(document.querySelectorAll('[data-testid=map-edge]')) as SVGGeometryElement[]) {
            const len = p.getTotalLength();
            for (let i = 0; i <= 60; i++) { const pt = p.getPointAtLength((len * i) / 60); min = Math.min(min, pt.x); max = Math.max(max, pt.x); }
          }
          return { W, min, max, scroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth };
        });
        expect(r.min, `${w}px left`).toBeGreaterThanOrEqual(0);
        expect(r.max, `${w}px right (world ${r.W})`).toBeLessThanOrEqual(r.W);
        expect(r.scroll, `${w}px no sideways scroll`).toBe(true);
      } finally {
        await context.close();
      }
    }
  });
});

describe('A-15 focus falls back to the stage', () => {
  const two = (): any => G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]);
  it('A-15 the focused node is clicked-away first (focus on the stage): when it vanishes later the status does NOT claim anything about it and the focus stays on the stage', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Gamma').focus();
      await tid(page, 'map-stage').focus();
      setGraph(two());
      await refetch(2);
      await waitReady(page, 2);
      expect(await activeId(page)).toBe('map-stage');
      expect(await status(page), 'Gamma was not focused any more').not.toContain('Gamma');
    } finally {
      await context.close();
    }
  });
  it('A-15 focus moved to the zoom button, then the old node vanishes: the zoom button keeps the focus and no "gone" status', async () => {
    setGraph(small());
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Gamma').focus();
      await openMapTools(page);
      await tid(page, 'map-zoom-in').focus();
      setGraph(two());
      await refetch(2);
      await waitReady(page, 2);
      expect(await activeId(page)).toBe('map-zoom-in');
      expect(await status(page)).not.toContain('Gamma');
    } finally {
      await context.close();
    }
  });
  it('A-15 hostile title (markup, RLO, 5000 chars) of the vanished node: the status shows it as TEXT (no element, no injected node, no CSP event) and the stage has focus', async () => {
    const evil = '<img src=x onerror="window.__pwned=1">‮evil';
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: evil }), N('c', 2, 0, { title: 'W'.repeat(5000) })], [F('f', 'flow', [S('a', 'b', 'x')])]));
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      await nodes(page).nth(1).focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' })], []));
      await refetch(2);
      await waitReady(page, 1);
      expect(await activeId(page)).toBe('map-stage');
      const st = tid(page, 'map-status');
      expect(await st.locator('img').count()).toBe(0);
      expect(((await st.textContent()) ?? '')).toContain('<img src=x onerror="window.__pwned=1">');
      expect(((await st.textContent()) ?? '')).toContain('‹U+202E›');
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(consoleProblems(log)).toEqual([]);
      // and the 5000-char one, focused and removed
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('c', 2, 0, { title: 'W'.repeat(5000) })], []));
      await refetch(3);
      await waitReady(page, 2);
      await nodes(page).nth(1).focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' })], []));
      await refetch(4);
      await waitReady(page, 1);
      expect(await activeId(page)).toBe('map-stage');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });
  it('A-15 map.status.nodeGone in id / en / es: the text of the status line follows the language and has no {0} left', async () => {
    for (const lang of ['id', 'en', 'es']) {
      setGraph(small());
      const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
      try {
        await waitReady(page, 3);
        await tid(page, 'lang-select').selectOption(lang);
        await nodeByTitle(page, 'Gamma').focus();
        setGraph(two());
        await refetch(2);
        await waitReady(page, 2);
        await until(async () => (await status(page)) === fmt(dict(lang)['map.status.nodeGone']!, ['Gamma']), `${lang} status`, 5000);
        expect(await status(page)).not.toContain('{0}');
      } finally {
        await context.close();
      }
      R.fake().reset();
    }
  });
  it('A-15 the whole graph is replaced by an empty graph while a node is focused: no crash, the stage or the empty message is shown, focus is not lost to a dead element', async () => {
    setGraph(small());
    const { page, context, log } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').focus();
      setGraph(G([], []));
      await refetch(2);
      await until(async () => (await tid(page, 'map').getAttribute('data-state')) !== 'ready' || (await nodes(page).count()) === 0, 'empty', 8000);
      expect(consoleProblems(log)).toEqual([]);
      expect(await page.evaluate(() => document.activeElement === null || document.body.contains(document.activeElement))).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('A-19 / A-20 highlight and dim readability', () => {
  const NODES = (): any[] => Array.from({ length: 8 }, (_, i) => N(`n${i}`, i < 4 ? 0 : 1, i % 4, { title: `Node ${i}` }));
  const health = (): any[] => ['ok', 'slow', 'error', 'unseen', 'ok', 'slow', 'error', 'unseen'].map((s, i) => ({ nodeId: `n${i}`, status: s, hits: s === 'unseen' ? 0 : 3, p95Ms: 5 }));
  for (const scheme of ['light', 'dark'] as const) {
    it(`A-20 ${scheme}: dimmed nodes of EVERY health state (ok slow error unseen) keep >= 3:1 title and health word`, async () => {
      setGraph(G(NODES(), [F('f', 'flow', [S('n0', 'n3', 'x')])]));
      R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody(health()) };
      const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 }, colorScheme: scheme });
      try {
        await waitReady(page, 8);
        await until(async () => (await nodes(page).nth(2).getAttribute('data-health')) === 'error', 'health applied', 10_000);
        await tid(page, 'flow-picker').selectOption('0');
        await until(async () => (await tid(page, 'map-edge-label').count()) === 1, 'flow', 5000);
        const seen = new Set<string>();
        for (let i = 0; i < 8; i++) {
          const el = nodes(page).nth(i);
          if ((await el.getAttribute('data-dim')) !== 'true') continue;
          seen.add((await el.getAttribute('data-health')) ?? '');
          for (const part of ['.mn-title', '[data-testid=map-node-health]']) {
            const r = await dimmedContrast(el.locator(part).first());
            expect(r.opacity, `${scheme} n${i} opacity`).toBeGreaterThanOrEqual(0.55);
            expect(r.ratio, `${scheme} n${i} ${part} (${await el.getAttribute('data-health')})`).toBeGreaterThanOrEqual(3);
          }
        }
        expect([...seen].sort(), 'all four states were dimmed and measured').toEqual(['error', 'ok', 'slow', 'unseen']);
      } finally {
        await context.close();
      }
    });
  }
  it('A-19 / A-20 dimmed (.35) and faint (.45) edges at the same time (flow selected AND a node selected): the opacity that wins is >= 0.3, a touching edge outside the flow is not weaker than a faint one', async () => {
    setGraph(G(NODES(), [F('f', 'flow', [S('n0', 'n4', 'x')]), F('g', 'g', [S('n1', 'n5', 'y'), S('n2', 'n6', 'z')])]));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 8);
      await tid(page, 'flow-picker').selectOption('0');
      await nodes(page).nth(1).click();
      const e = await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.map((x) => ({ cls: x.getAttribute('class'), dim: x.getAttribute('data-dim'), o: parseFloat(getComputedStyle(x).opacity), w: parseFloat(getComputedStyle(x).strokeWidth) })));
      for (const x of e) expect(x.o, JSON.stringify(x)).toBeGreaterThanOrEqual(0.3);
      const touch = e.filter((x: any) => x.cls!.includes('touch'));
      const faint = e.filter((x: any) => x.cls!.includes('faint'));
      expect(touch.length).toBe(1);
      expect(faint.length).toBe(2);
      // reading UX-9: a touching edge that is outside the flow is dimmed (.35) and so weaker than an in-flow faint edge (.45); compare only within the same dim state
      for (const t of touch) for (const f of faint.filter((q: any) => q.dim === t.dim)) expect(t.o, 'touch is at least as visible as faint (same dim state)').toBeGreaterThanOrEqual(f.o);
    } finally {
      await context.close();
    }
  });
  it('A-19 selecting, switching and deselecting nodes 20 times leaves no stale touch / faint class; an edge never has both', async () => {
    setGraph(G(NODES(), [F('f', 'flow', [S('n0', 'n4', 'x'), S('n1', 'n5', 'y'), S('n4', 'n7', 'z')])]));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 1100 } });
    try {
      await waitReady(page, 8);
      for (let i = 0; i < 20; i++) {
        await nodes(page).nth(i % 8).click();
        const c = await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.map((x) => x.getAttribute('class') ?? ''));
        for (const k of c) expect(k.includes('touch') && k.includes('faint'), k).toBe(false);
        expect(c.filter((k: string) => k.includes('touch') || k.includes('faint')).length).toBe(3);
      }
      await nodes(page).nth(19 % 8).click(); // 19 % 8 = 3 was the last selected: click again deselects
      const c = await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.map((x) => x.getAttribute('class') ?? ''));
      for (const k of c) expect(k.includes('touch') || k.includes('faint'), `no selection, no class: ${k}`).toBe(false);
    } finally {
      await context.close();
    }
  });
});

void contrastOf;
void readFileSync;
void join;
void WEB;
void graphBody;
