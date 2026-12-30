/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b round 3 (browser, RED on purpose): A-M4.3b-13..20 as PROPERTY tests (03-tests.md "M4.3b round 3 tests").
// Pinned readings (F-n in 03-tests.md): hints have data-testid `map-fit-hint` and `map-unplaced-hint`; edges that touch the selected node get class `touch`,
// the other edges (while a node is selected) class `faint`; the orientation button shows the CURRENT layout.
import { describe, expect, it } from 'vitest';
import { closePanel, consoleProblems, contrastOf } from './helpers.ts';
import { clickMapControl, openMapTools, DEL, F, G, N, S, finding, findingsResponse, graphBody, nodeByTitle, nodes, rig, status, tid, until, view, waitReady } from './maphelpers.ts';
import { bigGraph } from '../map-helpers.ts';
import { buildModel } from '../../src/map/model.ts';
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
const small = (): any => G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y')])]);

describe('P2-2 a drag ends on pointerup / pointercancel / lostpointercapture / buttons === 0 (A-M4.3b-14)', () => {
  const start = async (page: any, dx = 30): Promise<{ p: { x: number; y: number }; v0: any; v1: any }> => {
    const p = await emptySpot(page);
    const v0 = await view(page);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + dx, p.y, { steps: 3 });
    return { p, v0, v1: await view(page) };
  };
  for (const [name, type] of [['pointercancel', 'pointercancel'], ['lostpointercapture', 'lostpointercapture'], ['pointerup', 'pointerup']] as const) {
    it(`P2-2 ${name} ends a running drag: moves that arrive afterwards (even with the button still reported as down) do not pan`, async () => {
      setGraph(small());
      const { page, context } = await R.open();
      try {
        await waitReady(page, 3);
        const { p, v0, v1 } = await start(page);
        expect(v1.x - v0.x, 'the drag really panned first').toBeGreaterThan(20);
        await fire(page, type, { buttons: 1, clientX: p.x + 30, clientY: p.y });
        await page.mouse.move(p.x + 80, p.y + 20, { steps: 4 });
        expect(await view(page), `after ${name} the map stays where it was`).toEqual(v1);
        await page.mouse.up();
      } finally {
        await context.close();
      }
    });
  }
  it('P2-2 a move that arrives with buttons === 0 ends the drag at once (a release the stage never saw): it does not pan, and a later move claiming a button still does not', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 2, p.y); // under the threshold: no capture yet in the old code
      await fire(page, 'pointermove', { buttons: 0, clientX: p.x + 60, clientY: p.y + 20 });
      expect(await view(page), 'a buttons=0 move must not pan').toEqual(v0);
      await fire(page, 'pointermove', { buttons: 1, clientX: p.x + 90, clientY: p.y + 20 });
      expect(await view(page), 'the drag is over, a later move does not restart it').toEqual(v0);
      await page.mouse.up();
    } finally {
      await context.close();
    }
  });
  it('P2-2 the stage captures the pointer at pointerdown (before any move) and lets it go at pointerup', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const has = (): Promise<boolean> => page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1));
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      expect(await has(), 'captured right after pointerdown').toBe(true);
      await page.mouse.up();
      expect(await has(), 'released after pointerup').toBe(false);
    } finally {
      await context.close();
    }
  });
  it('P2-2 a click on a node still selects it (capture at pointerdown must not steal the click), and a 3 px wobble on empty ground does not pan', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').click();
      expect(await nodeByTitle(page, 'Beta').getAttribute('data-selected')).toBe('true');
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 3, p.y);
      await page.mouse.up();
      expect(await view(page)).toEqual(v0);
    } finally {
      await context.close();
    }
  });
});

describe('P2-3 focus falls back to the stage and the status line says the node is gone (A-M4.3b-15)', () => {
  const GONE = dict('id')['map.status.nodeGone']!;
  const activeId = (page: any): Promise<string> => page.evaluate(() => (document.activeElement as HTMLElement)?.getAttribute('data-testid') ?? (document.activeElement as HTMLElement)?.tagName ?? 'none');
  it('P2-3 the focused node vanishes in a refetch: document.activeElement is the map stage (not <body>) and the status line says the node is gone (reading F-4: the key map.status.nodeGone, selected or not)', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Gamma').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
      await refetch(2);
      await waitReady(page, 2);
      expect(await activeId(page), 'focus').toBe('map-stage');
      await until(async () => (await status(page)).includes('Gamma'), 'status names the node', 5000);
      await until(async () => (await status(page)) === fmt(GONE, ['Gamma']), 'the status line settles', 5000);
      expect(await status(page)).toBe(fmt(GONE, ['Gamma']));
    } finally {
      await context.close();
    }
  });
  it('P2-3 the same when the vanished node was also SELECTED (the selection is cleared too), and a second vanish in a row works again', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Gamma').click();
      await nodeByTitle(page, 'Gamma').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
      await refetch(2);
      await waitReady(page, 2);
      expect(await activeId(page)).toBe('map-stage');
      await until(async () => (await status(page)) === fmt(GONE, ['Gamma']), 'the status line settles', 5000);
      expect(await status(page)).toBe(fmt(GONE, ['Gamma']));
      await nodeByTitle(page, 'Beta').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' })], []));
      await refetch(3);
      await waitReady(page, 1);
      expect(await activeId(page), 'second time').toBe('map-stage');
      await until(async () => (await status(page)) === fmt(GONE, ['Beta']), 'the status line settles', 5000);
      expect(await status(page)).toBe(fmt(GONE, ['Beta']));
    } finally {
      await context.close();
    }
  });
  it('P2-3 control (green): focus on something outside the map stays there when a node vanishes, and a focused node that survives keeps focus', async () => {
    setGraph(small());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await tid(page, 'flow-picker').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
      await refetch(2);
      await waitReady(page, 2);
      expect(await activeId(page)).toBe('flow-picker');
      await nodeByTitle(page, 'Alpha').focus();
      setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('q', 2, 0, { title: 'Quux' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
      await refetch(3);
      await waitReady(page, 3);
      expect(await activeId(page)).toBe('map-node');
    } finally {
      await context.close();
    }
  });
});

describe('UX-1 narrow screens (A-M4.3b-16)', () => {
  it('UX-1 at 360 x 740 (team-chat, vertical): at most 2 nodes per row, fit k >= 0.75, the whole WIDTH is inside the stage, the node title is >= 9 px on screen, nothing scrolls sideways', async () => {
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('vertical');
      const m = await page.evaluate(() => {
        const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
        const sr = st.getBoundingClientRect();
        const w = (document.querySelector('[data-testid=map-world]') as HTMLElement).getBoundingClientRect();
        const ns = [...document.querySelectorAll('[data-testid=map-node]')] as HTMLElement[];
        const rows = new Map<number, number>();
        for (const n of ns) { const t = Math.round(n.getBoundingClientRect().top / 4); rows.set(t, (rows.get(t) ?? 0) + 1); }
        const k = Number(st.getAttribute('data-k'));
        return { k, maxRow: Math.max(...rows.values()), left: w.left - sr.left, right: sr.right - w.right, titlePx: parseFloat(getComputedStyle(ns[0]!.querySelector('.mn-title')!).fontSize) * k, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
      });
      expect(m.maxRow, 'nodes in one row').toBeLessThanOrEqual(2);
      expect(m.k, 'fit k').toBeGreaterThanOrEqual(0.75);
      expect(m.left).toBeGreaterThanOrEqual(-1);
      expect(m.right).toBeGreaterThanOrEqual(-1);
      expect(m.titlePx, 'title text on screen').toBeGreaterThanOrEqual(9);
      expect(m.sideways).toBe(false);
    } finally {
      await context.close();
    }
  });
  it('UX-1 fit in vertical keeps the top of the map in view and does NOT shrink the map to show its full height; "fit" after panning comes back to the same view', async () => {
    setGraph(bigGraph(40));
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 40);
      const v = await view(page);
      expect(v.k, 'a tall 40-node map is still fitted by width').toBeGreaterThanOrEqual(0.75);
      const top = await page.evaluate(() => (document.querySelector('[data-testid=map-world]') as HTMLElement).getBoundingClientRect().top - (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect().top);
      expect(top).toBeGreaterThanOrEqual(-1);
      expect(top).toBeLessThanOrEqual(40);
      await tid(page, 'map-stage').focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
      await clickMapControl(page, 'map-fit');
      const again = await view(page);
      expect(again.k).toBeCloseTo(v.k, 2);
      expect(again.y).toBeCloseTo(v.y, 0);
    } finally {
      await context.close();
    }
  });
  // C15a (u21 r2): the old clamp() heights are gone (spec 5.1: the work area is 100dvh minus the top bar). Same viewports as the originals.
  // The map section (bar + stage) is exactly the work area; the stage is what is left under the map bar and ends at the window's bottom edge.
  const areaOf = async (w: number, vh: number): Promise<{ innerHeight: number; topBarBottom: number; workTop: number; mapTop: number; mapBottom: number; stageTop: number; stageBottom: number; stageH: number; scrollH: number }> => {
    const { page, context } = await R.open({ viewport: { width: w, height: vh } });
    try {
      await waitReady(page, 11);
      return await page.evaluate(() => {
        const r = (sel: string): DOMRect => (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
        return { innerHeight, topBarBottom: r('.top').bottom, workTop: r('main.work').top, mapTop: r('[data-testid=map]').top, mapBottom: r('[data-testid=map]').bottom, stageTop: r('[data-testid=map-stage]').top, stageBottom: r('[data-testid=map-stage]').bottom, stageH: r('[data-testid=map-stage]').height, scrollH: document.documentElement.scrollHeight };
      });
    } finally {
      await context.close();
    }
  };
  const fillsWorkArea = (a: Awaited<ReturnType<typeof areaOf>>, label: string): void => {
    expect(a.stageH, `${label}: precondition, the stage has a real size`).toBeGreaterThan(100);
    expect(a.topBarBottom, `${label}: precondition, the top bar is on top`).toBeGreaterThan(30);
    // the work area is what is left under the top bar and the connection bar (`.net`, 35 px, always there); the map is exactly that area
    expect(a.workTop - a.topBarBottom, `${label}: only the connection bar lies between the top bar and the work area`).toBeLessThanOrEqual(60);
    expect(Math.abs(a.mapTop - a.workTop), `${label}: the map starts where the work area starts`).toBeLessThanOrEqual(2);
    expect(Math.abs(a.mapBottom - a.innerHeight), `${label}: the map ends at the bottom of the window (height = innerHeight - top bar)`).toBeLessThanOrEqual(2);
    expect(Math.abs(a.stageBottom - a.innerHeight), `${label}: the stage ends at the bottom of the window`).toBeLessThanOrEqual(2);
    expect(a.stageTop, `${label}: the stage starts under the top bar`).toBeGreaterThanOrEqual(a.topBarBottom - 1);
    expect(a.stageTop, `${label}: the whole stage is visible (top >= 0)`).toBeGreaterThanOrEqual(0);
    expect(a.stageBottom, `${label}: the whole stage is visible (bottom <= innerHeight)`).toBeLessThanOrEqual(a.innerHeight + 1);
  };
  it('UX-1 (spec 5.1) below 720 px the stage is what is left of the work area (100dvh minus the top bar and the map bar) and all of it is visible: 360x740, 360x500, 360x1200, 700x800', async () => {
    for (const [w, vh] of [[360, 740], [360, 500], [360, 1200], [700, 800]] as const) fillsWorkArea(await areaOf(w, vh), `${w}x${vh}`);
  });
  it('UX-1 (spec 5.1) at >= 720 px the map fills the work area (100dvh minus the top bar) and the page itself does not scroll: 1280x900, 1280x600, 1280x1400', async () => {
    for (const [w, vh] of [[1280, 900], [1280, 600], [1280, 1400]] as const) {
      const a = await areaOf(w, vh);
      fillsWorkArea(a, `${w}x${vh}`);
      expect(a.scrollH, `${w}x${vh}: no page scroll (scrollHeight <= innerHeight)`).toBeLessThanOrEqual(a.innerHeight);
    }
  });
});

describe('UX-2 wide screens (A-M4.3b-17) and E144/E150 stay meaningful', () => {
  it('UX-2 at 1280 x 900 the 6 clients of team-chat sit in 2 sub-columns, fit k beats today\'s 0.67, and EVERY node starts inside the first 900 px of the page (E144/E150 need the map in view)', async () => {
    const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
    try {
      await waitReady(page, 11);
      // C15a (u21 r2): this test is about the map on a plain 1280 x 900 screen, so the Results panel (open by default, A-2) is closed and the map refitted.
      // With the panel open, O-1 fits the map in the part the panel leaves free (covered in layout.e2e.test.ts).
      await closePanel(page, 'result');
      await clickMapControl(page, 'map-fit');
      expect(await page.evaluate(() => (document.querySelector('[data-testid=panel-result]') as HTMLElement).hidden), 'precondition: the Results panel is closed').toBe(true);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('horizontal');
      const m = await page.evaluate(() => {
        const ns = [...document.querySelectorAll('[data-testid=map-node]')] as HTMLElement[];
        const t0 = ns.filter((n) => n.getAttribute('data-tier') === '0').map((n) => Math.round(n.getBoundingClientRect().left));
        const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
        return { xs: [...new Set(t0)].length, tier0: t0.length, tops: ns.map((n) => n.getBoundingClientRect().top + scrollY), mapTop: st.getBoundingClientRect().top + scrollY, k: Number(st.getAttribute('data-k')) };
      });
      expect(m.tops.length, 'precondition: the 11 nodes of the fixture are drawn').toBe(11);
      expect(m.tier0).toBe(6);
      expect(m.xs, 'tier 0 sub-columns').toBe(2);
      expect(m.k).toBeGreaterThan(0.7);
      expect(m.mapTop, 'the map starts well inside the first 900 px').toBeLessThan(500);
      for (const t of m.tops) expect(t, 'node top inside the first 900 px').toBeLessThan(900);
    } finally {
      await context.close();
    }
  });
});

describe('UX-3 big maps: scale floor 0.15 and the hint (A-M4.3b-17, reading F-6: data-testid map-fit-hint)', () => {
  const HINT: Record<string, string> = { id: 'peta lebih besar dari layar, pakai zoom dan geser' };
  it('UX-3 a 300-node map at 1280 px: fit lands below 0.4 (and not below 0.15), the hint is on the page in Indonesian, and English and Spanish say it in their own words', async () => {
    setGraph(bigGraph(300));
    const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
    try {
      await waitReady(page, 300);
      const k = (await view(page)).k;
      expect(k, 'fit below the old floor').toBeLessThan(0.4);
      expect(k).toBeGreaterThanOrEqual(0.15);
      const hint = tid(page, 'map-fit-hint');
      expect(await hint.count()).toBe(1);
      expect(((await hint.textContent()) ?? '').trim().toLowerCase()).toContain(HINT['id']);
      const seen = new Set<string>([((await hint.textContent()) ?? '').trim()]);
      for (const lang of ['en', 'es']) {
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => !seen.has((((await hint.textContent()) ?? '') as string).trim()), `${lang} hint text`, 5000);
        const text = (((await hint.textContent()) ?? '') as string).trim();
        expect(text.length).toBeGreaterThan(10);
        seen.add(text);
      }
      expect(seen.size, 'three different texts').toBe(3);
      await clickMapControl(page, 'map-zoom-in');
      expect(await hint.count(), 'the hint is about the fit, it stays while you zoom').toBe(1);
    } finally {
      await context.close();
    }
  });
  it('UX-3 the zoom-out button goes down to 0.15 and no further; zoom-in back up to 2', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      for (let i = 0; i < 60; i++) await clickMapControl(page, 'map-zoom-out');
      expect((await view(page)).k).toBe(0.15);
      for (let i = 0; i < 80; i++) await clickMapControl(page, 'map-zoom-in');
      expect((await view(page)).k).toBe(2);
    } finally {
      await context.close();
    }
  });
  it('UX-3 no hint when the map fits at 0.4 or more: team-chat at 1280 and at 360 px', async () => {
    for (const [w, h] of [[1280, 900], [360, 740]] as const) {
      const { page, context } = await R.open({ viewport: { width: w, height: h } });
      try {
        await waitReady(page, 11);
        expect(await tid(page, 'map-fit-hint').count(), `${w} px`).toBe(0);
      } finally {
        await context.close();
      }
    }
  });
});

describe('P2-1 in the page: the "n garis tidak digambar" hint (A-M4.3b-13, reading F-6: data-testid map-unplaced-hint)', () => {
  const dense = (n: number): any => {
    const nodes = Array.from({ length: 60 }, (_, i) => N(`n${i}`, i % 4, Math.floor(i / 4), { title: `Node ${i}` }));
    const steps: any[] = [];
    for (let i = 0; i < 60 && steps.length < n; i++) for (let j = 0; j < 60 && steps.length < n; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, 'x'));
    return G(nodes, [F('f', 'f', steps)]);
  };
  it('P2-1 3500 distinct edges: the map is drawn with at most 3000 edges and the hint says "500 garis tidak digambar"; in en and es the count 500 is in the text', async () => {
    setGraph(dense(3500));
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 60);
      expect(await tid(page, 'map-edge').count()).toBeLessThanOrEqual(3000);
      const hint = tid(page, 'map-unplaced-hint');
      await until(async () => (await hint.count()) === 1, 'the hint', 5000);
      expect(((await hint.textContent()) ?? '').trim()).toContain('500 garis tidak digambar');
      const idText = ((await hint.textContent()) ?? '').trim();
      for (const lang of ['en', 'es']) {
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => ((await hint.textContent()) ?? '').trim() !== idText, `${lang} text`, 5000);
        expect(((await hint.textContent()) ?? '')).toContain('500');
      }
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('P2-1 3000 edges or fewer: no hint, every edge is drawn', async () => {
    setGraph(dense(3000));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 60);
      expect(await tid(page, 'map-edge').count()).toBe(3000);
      expect(await tid(page, 'map-unplaced-hint').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('UX-5 the orientation button reads as the current state (A-M4.3b-18, reading F-1b: it names the layout IN USE)', () => {
  const WORDS: Record<string, { label: string; horizontal: string; vertical: string }> = {
    id: { label: 'Susunan', horizontal: 'mendatar', vertical: 'menurun' },
    en: { label: 'Layout', horizontal: 'horizontal', vertical: 'vertical' },
    es: { label: 'Disposición', horizontal: 'horizontal', vertical: 'vertical' },
  };
  it('UX-5 in id, en and es the visible text and the aria-label are "<label>: <layout in use>", before and after a click', async () => {
    const { page, context } = await R.open({ viewport: { width: 1280, height: 900 } });
    try {
      await waitReady(page, 11);
      for (const lang of ['id', 'en', 'es']) {
        await tid(page, 'lang-select').selectOption(lang);
        const w = WORDS[lang]!;
        const want = `${w.label}: ${w.horizontal}`;
        await until(async () => (((await tid(page, 'map-orient').textContent()) ?? '') as string).trim() === want, `${lang}: ${want}`, 5000);
        expect(await tid(page, 'map-orient').getAttribute('aria-label')).toContain(want);
      }
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical', 5000);
      for (const lang of ['id', 'en', 'es']) {
        await tid(page, 'lang-select').selectOption(lang);
        const want = `${WORDS[lang]!.label}: ${WORDS[lang]!.vertical}`;
        await until(async () => (((await tid(page, 'map-orient').textContent()) ?? '') as string).trim() === want, `${lang} after click: ${want}`, 5000);
        expect(await tid(page, 'map-orient').getAttribute('aria-label')).toContain(want);
      }
    } finally {
      await context.close();
    }
  });
  it('UX-5 the button keeps a 40 x 40 target and is not wider than the screen at 360 px in the longest language (es)', async () => {
    const { page, context } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 11);
      await tid(page, 'lang-select').selectOption('es');
      await until(async () => (((await tid(page, 'map-orient').textContent()) ?? '') as string).includes('Disposición'), 'es', 5000);
      await openMapTools(page);
      const r = await tid(page, 'map-orient').evaluate((e: Element) => { const q = e.getBoundingClientRect(); return { l: q.left, r: q.right, h: q.height }; });
      expect(r.l).toBeGreaterThanOrEqual(0);
      expect(r.r).toBeLessThanOrEqual(360);
      expect(r.h).toBeGreaterThanOrEqual(40);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('UX-6 with a node selected its edges are strong and the others dimmed (A-M4.3b-19, reading F-5: classes `touch` and `faint`)', () => {
  const g = (): any =>
    G(
      [N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' }), N('d', 2, 1, { title: 'Delta' })],
      [F('f1', 'one', [S('a', 'b', 'x'), S('b', 'c', 'y'), S('a', 'c', 'z')]), F('f2', 'two', [S('b', 'd', 'q'), S('d', 'a', 'r')])],
    );
  const classes = (page: any): Promise<string[]> => tid(page, 'map-edge').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('class') ?? ''));
  const style = (page: any, i: number): Promise<{ w: number; o: number }> =>
    tid(page, 'map-edge').nth(i).evaluate((e: Element) => ({ w: parseFloat(getComputedStyle(e).strokeWidth), o: parseFloat(getComputedStyle(e).opacity) }));
  it('UX-6 selecting Beta: exactly the edges that touch Beta get `touch` (stronger line, full opacity), the others `faint` (less opaque); no node selected: neither class; Escape clears it', async () => {
    setGraph(g());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 4);
      const model = buildModel(g());
      expect(await tid(page, 'map-edge').count()).toBe(model.edges.length);
      const base = await classes(page);
      for (const c of base) expect(c).not.toMatch(/\b(touch|faint)\b/);
      const s0 = await style(page, 0);
      await nodeByTitle(page, 'Beta').click();
      const cl = await classes(page);
      const idB = 'b';
      model.edges.forEach((e, i) => {
        const touches = e.from === idB || e.to === idB;
        expect(cl[i], `edge ${e.key} touches Beta: ${touches}`).toMatch(touches ? /\btouch\b/ : /\bfaint\b/);
        expect(cl[i], `edge ${e.key} has only the right one`).not.toMatch(touches ? /\bfaint\b/ : /\btouch\b/);
      });
      expect(cl.filter((c) => /\btouch\b/.test(c)).length, 'Beta has 3 edges (a>b, b>c, b>d)').toBe(3);
      const t = await style(page, cl.findIndex((c) => /\btouch\b/.test(c)));
      const f = await style(page, cl.findIndex((c) => /\bfaint\b/.test(c)));
      expect(t.w, 'touch is thicker than a plain edge').toBeGreaterThan(s0.w);
      expect(t.o).toBe(1);
      expect(f.o, 'faint is dimmed').toBeLessThan(1);
      expect(f.o).toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      for (const c of await classes(page)) expect(c, 'cleared with the selection').not.toMatch(/\b(touch|faint)\b/);
    } finally {
      await context.close();
    }
  });
  it('UX-6 works together with the flow dimming: a flow edge that touches the node is `touch` AND `hi`; an edge outside the flow keeps data-dim=true; selecting another node moves the classes', async () => {
    setGraph(g());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 4);
      const model = buildModel(g());
      await tid(page, 'flow-picker').selectOption({ label: 'one' });
      await nodeByTitle(page, 'Beta').click();
      const cl = await classes(page);
      const dims = await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-dim')));
      model.edges.forEach((e, i) => {
        const inOne = e.flowIds.includes('f1');
        const touches = e.from === 'b' || e.to === 'b';
        expect(dims[i], `${e.key} data-dim`).toBe(String(!inOne));
        if (inOne) expect(cl[i]).toMatch(/\bhi\b/);
        expect(cl[i], `${e.key}`).toMatch(touches ? /\btouch\b/ : /\bfaint\b/);
      });
      await nodeByTitle(page, 'Alpha').click();
      const cl2 = await classes(page);
      model.edges.forEach((e, i) => expect(cl2[i], `${e.key} after selecting Alpha`).toMatch(e.from === 'a' || e.to === 'a' ? /\btouch\b/ : /\bfaint\b/));
    } finally {
      await context.close();
    }
  });
});

/** the contrast of text in a node that is drawn with opacity < 1 (A-M4.3b-20): text and node background are mixed with what is behind the node (the stage), like the browser does */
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

describe('UX-7 dimmed nodes stay readable in both themes (A-M4.3b-20)', () => {
  it('UX-7 helper sanity (green): on an UNdimmed node `dimmedContrast` gives opacity 1 and the same ratio as the real helper (so the dimmed numbers below are not made up)', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const t = nodes(page).first().locator('.mn-title');
      const a = await dimmedContrast(t);
      expect(a.opacity).toBe(1);
      expect(Math.abs(a.ratio - (await contrastOf(t, 'title')))).toBeLessThan(0.05);
    } finally {
      await context.close();
    }
  });
  for (const scheme of ['light', 'dark'] as const) {
    it(`UX-7 ${scheme}: a node outside the chosen flow has opacity >= 0.55 and its title and health word keep >= 3:1 (real numbers); nodes in the flow keep >= 4.5:1`, async () => {
      R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1, { nodeId: DEL, file: 'client/src/api.js', line: 18, source: 'rec', severity: 'high', confidence: 'high' })]) };
      const { page, context } = await R.open({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
      try {
        await waitReady(page, 11);
        await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
        await until(async () => (await tid(page, 'flow-step').count()) > 0, 'steps', 10_000);
        const all = nodes(page);
        const n = await all.count();
        let dimmed = 0;
        let lit = 0;
        for (let i = 0; i < n; i++) {
          const el = all.nth(i);
          const isDim = (await el.getAttribute('data-dim')) === 'true';
          for (const part of ['.mn-title', '[data-testid=map-node-health]']) {
            const t = el.locator(part).first();
            if (isDim) {
              const r = await dimmedContrast(t);
              expect(r.opacity, `${scheme} node ${i} opacity`).toBeGreaterThanOrEqual(0.55);
              expect(Number.isFinite(r.ratio) && r.ratio >= 1 && r.ratio <= 21.0001, `${scheme} node ${i} ${part} is a real ratio: ${r.ratio}`).toBe(true);
              expect(r.ratio, `${scheme} dimmed ${part} of node ${i}`).toBeGreaterThanOrEqual(3);
            } else {
              expect(await contrastOf(t, `${scheme} lit ${part} ${i}`), `${scheme} lit ${part} of node ${i}`).toBeGreaterThanOrEqual(4.5);
            }
          }
          if (isDim) dimmed++;
          else lit++;
        }
        expect(dimmed, 'some nodes are dimmed').toBeGreaterThan(0);
        expect(lit, 'some nodes are in the flow').toBeGreaterThan(0);
        const edgeOpacity = await tid(page, 'map-edge').evaluateAll((els: Element[]) => els.filter((e) => e.getAttribute('data-dim') === 'true').map((e) => parseFloat(getComputedStyle(e).opacity)));
        expect(edgeOpacity.length).toBeGreaterThan(0);
        for (const o of edgeOpacity) expect(o, 'dimmed edges stay visible').toBeGreaterThanOrEqual(0.3);
      } finally {
        await context.close();
      }
    });
  }
});
