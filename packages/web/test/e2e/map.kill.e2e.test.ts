/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2: tests added to kill the survivors of the mutant pass over the map UI (ids A01.. B.. C.. in 03-tests.md "M4.3b tester pass 2").
// Each test names the mutant ids it kills. Real headless Chromium against the fake API server.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from '../helpers.ts';
import { closePanel, errorReply, openPanel } from './helpers.ts';
import { clickMapControl, DEL, F, G, N, S, badgeOf, count, finding, findingsResponse, graphBody, mapState, nodeByTitle, recordingBody, rig, status, tid, until, view, waitReady } from './maphelpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = dict('id');
const fmt = (s: string, a: (string | number)[]): string => s.replace(/\{(\d+)\}/g, (w, n) => (a[Number(n)] === undefined ? w : String(a[Number(n)])));
const R = rig();
const setGraph = (g: any): void => {
  R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(g) };
};
const setRecording = (health: any[]): void => {
  R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody(health) };
};
const setFindings = (list: any[]): void => {
  R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse(list) };
};
const trio = (): any => G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' }), N('c', 2, 0, { title: 'Gamma' })], [F('f', 'flow', [S('a', 'b', 'x'), S('b', 'c', 'y')])]);
const r2 = (v: number): number => Math.round(v * 100) / 100;
const rectOf = (loc: any): Promise<{ l: number; t: number; r: number; b: number }> => loc.evaluate((e: Element) => { const q = e.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom }; });
/** dispatch a synthetic event on the stage; false = something called preventDefault */
const fire = async (page: any, kind: 'wheel' | 'key', init: Record<string, unknown>, target = '[data-testid=map-stage]'): Promise<boolean> => {
  const out: boolean = await page.evaluate(
    ([k, i, sel]: [string, any, string]) => {
      const el = document.querySelector(sel) as HTMLElement;
      const r = (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect();
      const ev = k === 'wheel' ? new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, ...i }) : new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...i });
      return el.dispatchEvent(ev);
    },
    [kind, init, target] as [string, any, string],
  );
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); // let React render the new view
  return out;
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

describe('orientation threshold and fit padding (A01, A02, A03)', () => {
  it('A01/A02 the orientation follows the container width exactly: >= 720 px is horizontal, 719 px is vertical (checked on real container widths around the threshold)', async () => {
    setGraph(trio());
    const { page, context } = await R.open({ viewport: { width: 1000, height: 700 } });
    try {
      await waitReady(page, 3);
      const seen = new Map<number, string>();
      for (let w = 700; w <= 780; w += 1) {
        await page.setViewportSize({ width: w, height: 700 });
        await page.evaluate(() => new Promise((r) => setTimeout(r, 90)));
        const s = await page.evaluate(() => ({ cw: (document.querySelector('[data-testid=map]') as HTMLElement).clientWidth, o: document.querySelector('[data-testid=map]')!.getAttribute('data-orientation') }));
        if (!seen.has(s.cw)) seen.set(s.cw, s.o!);
        expect(s.o, `container ${s.cw} px`).toBe(s.cw >= 720 ? 'horizontal' : 'vertical');
      }
      expect(seen.has(719), 'a container of 719 px was hit').toBe(true);
      expect(seen.has(720), 'a container of exactly 720 px was hit').toBe(true);
      expect(seen.get(720)).toBe('horizontal');
      expect(seen.get(719)).toBe('vertical');
    } finally {
      await context.close();
    }
  });

  it('A03 "fit" on a wide stage leaves 16 px above and below and 44 px at the sides (16 px padding + room for the 40 px edge tabs), so no edge tab covers a node', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const { sides, ends, covered } = await page.evaluate(() => {
        const s = (document.querySelector('[data-testid=map-stage]') as HTMLElement).getBoundingClientRect();
        const w = (document.querySelector('[data-testid=map-world]') as HTMLElement).getBoundingClientRect();
        const tabs = [...document.querySelectorAll('.edge')].map((e) => e.getBoundingClientRect());
        const nodes = [...document.querySelectorAll('[data-testid=map-node]')].map((e) => e.getBoundingClientRect());
        const covered = nodes.filter((n) => tabs.some((t) => t.left < n.right && n.left < t.right && t.top < n.bottom && n.top < t.bottom)).length;
        return { sides: Math.min(w.left - s.left, s.right - w.right), ends: Math.min(w.top - s.top, s.bottom - w.bottom), covered };
      });
      expect(sides).toBeGreaterThanOrEqual(43);
      expect(ends).toBeGreaterThanOrEqual(15);
      expect(Math.min(sides - 44, ends - 16)).toBeLessThanOrEqual(1.5); // one of the two is tight
      expect(covered).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('zoom and keys (A05, A15, A16, A18, A19, A20, A22, A25, A26, A28, D01)', () => {
  it('D01/A05/A25/A26 buttons and keys zoom by x1.25 and x0.8; "=" works like "+", "_" like "-"', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const k0 = (await view(page)).k;
      await clickMapControl(page, 'map-zoom-in');
      expect(Math.abs((await view(page)).k - r2(k0 * 1.25))).toBeLessThanOrEqual(0.011);
      await clickMapControl(page, 'map-zoom-out');
      expect(Math.abs((await view(page)).k - k0)).toBeLessThanOrEqual(0.011);
      await tid(page, 'map-stage').focus();
      await page.keyboard.press('+');
      expect(Math.abs((await view(page)).k - r2(k0 * 1.25))).toBeLessThanOrEqual(0.011);
      await page.keyboard.press('-');
      expect(Math.abs((await view(page)).k - k0)).toBeLessThanOrEqual(0.011);
      await page.keyboard.press('=');
      expect(Math.abs((await view(page)).k - r2(k0 * 1.25))).toBeLessThanOrEqual(0.011);
      await page.keyboard.press('_');
      expect(Math.abs((await view(page)).k - k0)).toBeLessThanOrEqual(0.011);
    } finally {
      await context.close();
    }
  });

  it('A15/A16/A18/A19/A20 wheel: ctrl or meta zooms and the event is cancelled (the page does not zoom), line-mode deltas count x16, a huge delta is capped at x2 per event; no modifier = not cancelled, no zoom', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const k0 = (await view(page)).k;
      expect(await fire(page, 'wheel', { deltaY: -100 }), 'plain wheel: not cancelled').toBe(true);
      expect((await view(page)).k).toBe(k0);
      expect(await fire(page, 'wheel', { deltaY: -100, ctrlKey: true }), 'ctrl+wheel: cancelled').toBe(false);
      const k1 = (await view(page)).k;
      expect(k1).toBeGreaterThan(k0);
      expect(await fire(page, 'wheel', { deltaY: -100, metaKey: true }), 'meta+wheel: cancelled').toBe(false);
      expect((await view(page)).k, 'meta zooms too').toBeGreaterThan(k1);
      await clickMapControl(page, 'map-fit');
      const k2 = (await view(page)).k;
      await fire(page, 'wheel', { deltaY: -3, deltaMode: 1, ctrlKey: true });
      const ratio = (await view(page)).k / k2;
      expect(ratio, 'three lines = 48 px = e^0.12').toBeGreaterThan(1.09);
      expect(ratio).toBeLessThan(1.16);
      await clickMapControl(page, 'map-fit');
      await fire(page, 'wheel', { deltaY: -1000, ctrlKey: true });
      expect((await view(page)).k, 'one event can at most double').toBeLessThanOrEqual(r2(k2 * 2) + 0.011);
      await clickMapControl(page, 'map-fit');
      await fire(page, 'wheel', { deltaY: 100000, ctrlKey: true });
      expect((await view(page)).k, 'one event can at most halve').toBeGreaterThanOrEqual(Math.max(0.15, r2(k2 * 0.5)) - 0.011);
    } finally {
      await context.close();
    }
  });

  it('A22/A28 stage keys: arrows, + - = _ 0 are handled (cancelled so the page does not scroll); ctrl/meta/alt + arrow and other keys are left alone and do not pan', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await tid(page, 'map-stage').focus();
      const v0 = await view(page);
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', '+', '-', '=', '_', '0']) expect(await fire(page, 'key', { key }), `${key} is handled`).toBe(false);
      for (const mod of ['ctrlKey', 'metaKey', 'altKey']) expect(await fire(page, 'key', { key: 'ArrowRight', [mod]: true }), `${mod}+arrow is not ours`).toBe(true);
      expect(await fire(page, 'key', { key: 'a' }), 'a plain letter is not ours').toBe(true);
      await clickMapControl(page, 'map-fit');
      expect(await view(page)).toEqual(v0);
      for (const mod of ['ctrlKey', 'metaKey', 'altKey']) await fire(page, 'key', { key: 'ArrowRight', [mod]: true });
      expect(await view(page), 'modified arrows never pan').toEqual(v0);
    } finally {
      await context.close();
    }
  });

  it('A32 arrows on a focused node are cancelled (the page never scrolls), whether or not there is a neighbour', async () => {
    setGraph(trio());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Alpha').focus();
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) {
        await nodeByTitle(page, 'Alpha').focus();
        expect(await fire(page, 'key', { key }, '[data-testid=map-node][title=Alpha]'), `${key} on a node is handled`).toBe(false);
      }
    } finally {
      await context.close();
    }
  });
});

describe('pointer: who may pan (A09, B01, B13, A12)', () => {
  it('A09 the right mouse button never pans', async () => {
    setGraph(trio());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down({ button: 'right' });
      await page.mouse.move(p.x + 40, p.y + 20, { steps: 5 });
      await page.mouse.up({ button: 'right' });
      expect(await view(page)).toEqual(v0);
    } finally {
      await context.close();
    }
  });

  it('B01/B13 a press that starts on a node or on a badge and moves 40 px never pans the map', async () => {
    setGraph(trio());
    setFindings([finding(1, { nodeId: 'a', routeNodeId: 'a', file: 'a.js', line: 1 })]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const v0 = await view(page);
      for (const loc of [nodeByTitle(page, 'Beta'), badgeOf(page, 'Alpha')]) {
        const b = await loc.boundingBox();
        await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
        await page.mouse.down();
        await page.mouse.move(b.x + b.width / 2 + 40, b.y + b.height / 2 + 15, { steps: 6 });
        await page.mouse.up();
        expect(await view(page)).toEqual(v0);
      }
    } finally {
      await context.close();
    }
  });

  it('A12/A73 a drag pans by exactly the pointer move (no compounding); pointercancel ends it: later moves with the button still down do not pan', async () => {
    setGraph(trio());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      const v0 = await view(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 30, p.y + 10, { steps: 6 });
      const v1 = await view(page);
      expect(Math.abs(v1.x - v0.x - 30), 'x moved by the pointer, once').toBeLessThanOrEqual(1.5);
      expect(Math.abs(v1.y - v0.y - 10)).toBeLessThanOrEqual(1.5);
      await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })));
      expect(await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).hasPointerCapture(1)), 'capture released by cancel').toBe(false);
      await page.mouse.move(p.x + 90, p.y + 60, { steps: 6 });
      expect(await view(page), 'after a cancel the still-pressed pointer does not pan').toEqual(v1);
      await page.mouse.up();
    } finally {
      await context.close();
    }
  });
});

describe('focus and keyboard details (A31, A36, A38, G01)', () => {
  it('A31 a node revealed by focus keeps a 16 px margin to the stage edge', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await closePanel(page, 'result'); // the stage edge is the visible edge only while no panel covers a side of it (O-1)
      for (let i = 0; i < 8; i++) await clickMapControl(page, 'map-zoom-in');
      const last = page.locator('[data-testid=map-node]').last();
      // C15a (u21 r2): on the bigger stage the node is still in view after 8 zooms, so the view is first moved (arrow keys on the stage) until the node is
      // completely outside the stage; the test then fails hard if that did not happen (no empty pass).
      await tid(page, 'map-stage').focus();
      for (let i = 0; i < 120; i++) {
        const o = { s: await rectOf(tid(page, 'map-stage')), n: await rectOf(last) };
        if (o.n.r < o.s.l || o.n.l > o.s.r || o.n.b < o.s.t || o.n.t > o.s.b) break;
        await page.keyboard.press('ArrowRight');
      }
      const before = { s: await rectOf(tid(page, 'map-stage')), n: await rectOf(last) };
      expect(before.n.r < before.s.l || before.n.l > before.s.r || before.n.b < before.s.t || before.n.t > before.s.b, 'precondition: the target node is completely outside the visible stage before the focus').toBe(true);
      await last.focus();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const s = await rectOf(tid(page, 'map-stage'));
      const n = await rectOf(last);
      const margins = [n.l - s.l, s.r - n.r, n.t - s.t, s.b - n.b];
      expect(Math.min(...margins), `margins ${margins.map((m) => Math.round(m))}`).toBeGreaterThanOrEqual(-1);
      // the side it was moved in from keeps the padding: at least one margin is the 16 px pad (+-1) and none of the touched ones is below 15
      expect(margins.some((m) => m >= 15 && m <= 17.5)).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('A36 the badge of a node with a code finding AND a rec finding leads to the rec finding, even when the code finding is listed first', async () => {
    setGraph(trio());
    const code = finding(1, { nodeId: 'b', routeNodeId: 'b', file: 'b.js', line: 1, source: 'code' });
    const rec = finding(2, { nodeId: 'b', routeNodeId: 'b', file: 'b2.js', line: 2, source: 'rec', severity: 'high', confidence: 'high' });
    setFindings([code, rec]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await until(async () => (await count(page, 'finding')) === 2, 'two findings', 10_000);
      await badgeOf(page, 'Beta').click();
      const target = tid(page, 'finding').filter({ has: tid(page, 'finding-where').filter({ hasText: 'b2.js:2' }) });
      await until(() => target.evaluate((el: Element) => el === document.activeElement), 'the rec card has focus', 5000);
      expect(await target.getAttribute('data-source')).toBe('rec');
      expect(await badgeOf(page, 'Beta').getAttribute('data-source')).toBe('rec');
    } finally {
      await context.close();
    }
  });

  it('G01 the badge works again and again: after the finding was focused, moving focus away and clicking the same badge focuses the finding once more', async () => {
    setGraph(trio());
    setFindings([finding(1, { nodeId: 'b', routeNodeId: 'b', file: 'b.js', line: 1 })]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const focused = (): Promise<boolean> => tid(page, 'finding').evaluate((el: Element) => el === document.activeElement);
      await badgeOf(page, 'Beta').click();
      await until(focused, 'first focus', 5000);
      await nodeByTitle(page, 'Alpha').focus();
      expect(await focused()).toBe(false);
      await badgeOf(page, 'Beta').click();
      await until(focused, 'second focus on the same finding', 5000);
    } finally {
      await context.close();
    }
  });

  it('A38 Escape from the flow picker clears the selection and puts the focus back on the node that was selected', async () => {
    setGraph(trio());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await nodeByTitle(page, 'Beta').click();
      await tid(page, 'flow-picker').focus();
      await page.keyboard.press('Escape');
      expect(await nodeByTitle(page, 'Beta').getAttribute('data-selected')).toBe('false');
      expect(await page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('title'))).toBe('Beta');
    } finally {
      await context.close();
    }
  });
});

describe('flow, chips, tier labels (A50, A51, A52, A70, C01, C03, C06, C07, D03, F06, F07)', () => {
  it('A50 every node of a flow, including the node that is only ever the END of a step, is not dimmed (team-chat DELETE flow)', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
      await until(async () => (await tid(page, 'flow-step').count()) === 4, 'steps', 10_000);
      for (const t of ['MessageList', 'deleteMessage()', 'Express app', 'DELETE /api/messages/:id', 'messages']) expect(await nodeByTitle(page, t).getAttribute('data-dim'), t).toBe('false');
      for (const t of ['App', 'MessageForm', 'getMessages()', 'sendMessage()', 'GET /api/messages', 'POST /api/messages']) expect(await nodeByTitle(page, t).getAttribute('data-dim'), t).toBe('true');
    } finally {
      await context.close();
    }
  });

  it('A51/A52 chips: a reply listed first does not take the number of the real edge; two steps over one edge give ONE chip (the first real one, with its step number)', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'reply first', true), S('a', 'b', 'req'), S('a', 'b', 'req again')])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      await tid(page, 'flow-picker').selectOption({ label: 'flow' });
      await until(async () => (await tid(page, 'flow-step').count()) === 3, 'steps', 10_000);
      const chips = (await tid(page, 'map-edge-label').allTextContents()).map((c: string) => c.replace(/\s+/g, ' ').trim());
      expect(chips).toEqual(['2 req']);
    } finally {
      await context.close();
    }
  });

  it('C01 a chip label is cut at 40 characters: 40 stay whole, 41 become 40 + "…"; the full text is in `title`', async () => {
    const l40 = 'x'.repeat(40);
    const l41 = 'y'.repeat(41);
    setGraph(G([N('a', 0, 0), N('b', 1, 0), N('c', 2, 0)], [F('f', 'flow', [S('a', 'b', l40), S('b', 'c', l41)])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await tid(page, 'flow-picker').selectOption({ label: 'flow' });
      await until(async () => (await tid(page, 'map-edge-label').count()) === 2, 'chips', 10_000);
      const chips = (await tid(page, 'map-edge-label').allTextContents()).map((c: string) => c.replace(/\s+/g, ' ').trim());
      expect(chips).toEqual([`1 ${l40}`, `2 ${'y'.repeat(40)}…`]);
      expect(await tid(page, 'map-edge-label').nth(1).getAttribute('title')).toBe(l41);
    } finally {
      await context.close();
    }
  });

  it('C03 edges of the picked flow use the highlight arrow, the others the plain one', async () => {
    setGraph(G([N('a', 0, 0), N('b', 1, 0), N('c', 2, 0)], [F('f1', 'one', [S('a', 'b', 'x')]), F('f2', 'two', [S('b', 'c', 'y')])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const markers = async (): Promise<string[]> => page.locator('[data-testid=map-edge]').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('marker-end') ?? ''));
      expect(await markers()).toEqual(['url(#map-arrow)', 'url(#map-arrow)']);
      await tid(page, 'flow-picker').selectOption({ label: 'one' });
      await until(async () => (await tid(page, 'map-edge-label').count()) === 1, 'chip', 5000);
      expect((await markers()).sort()).toEqual(['url(#map-arrow)', 'url(#map-arrow-hi)']);
    } finally {
      await context.close();
    }
  });

  it('C06/C07/F06 bidi controls in a step label and a flow name are shown as visible marks in the chip text, the chip title and the picker option', async () => {
    const rlo = 'x‮y';
    setGraph(G([N('a', 0, 0), N('b', 1, 0)], [F('f', `flow ${rlo}`, [S('a', 'b', `label ${rlo}`)])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      const opt = (await tid(page, 'flow-picker').locator('option').allTextContents()).map((s: string) => s.trim());
      expect(opt[1]).toBe('flow x‹U+202E›y');
      await tid(page, 'flow-picker').selectOption({ index: 1 });
      await until(async () => (await tid(page, 'map-edge-label').count()) === 1, 'chip', 5000);
      expect(((await tid(page, 'map-edge-label').textContent()) ?? '').replace(/\s+/g, ' ')).toContain('label x‹U+202E›');
      expect(await tid(page, 'map-edge-label').getAttribute('title')).toBe('label x‹U+202E›y');
    } finally {
      await context.close();
    }
  });

  it('D03 (A-M4.3b-18, UX-5) the orientation button reads as the CURRENT state "Susunan: mendatar" (horizontal now), and flips to "Susunan: menurun" after the click', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('horizontal');
      expect(((await tid(page, 'map-orient').textContent()) ?? '').trim()).toBe('Susunan: mendatar');
      expect(await tid(page, 'map-orient').getAttribute('aria-label')).toContain('Susunan: mendatar');
      await clickMapControl(page, 'map-orient');
      await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical', 5000);
      expect(((await tid(page, 'map-orient').textContent()) ?? '').trim()).toBe('Susunan: menurun');
    } finally {
      await context.close();
    }
  });

  it('A13 a second pointer (another pointerId) moving during a drag never moves the map', async () => {
    setGraph(trio());
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const p = await emptySpot(page);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down();
      await page.mouse.move(p.x + 20, p.y, { steps: 4 });
      const v1 = await view(page);
      await page.evaluate(() => (document.querySelector('[data-testid=map-stage]') as HTMLElement).dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: 5, clientY: 5, bubbles: true })));
      expect(await view(page)).toEqual(v1);
      await page.mouse.up();
    } finally {
      await context.close();
    }
  });

  it('A70 each tier name sits just above the first box of ITS row (vertical): within 60 px above it, never far away', async () => {
    const { page, context } = await R.open({ viewport: { width: 420, height: 800 } });
    try {
      await waitReady(page, 11);
      const gaps = await page.evaluate(() => {
        const labels = [...document.querySelectorAll('[data-testid=map-tier-label]')].map((e) => e.getBoundingClientRect());
        const nodes = [...document.querySelectorAll('[data-testid=map-node]')] as HTMLElement[];
        const tiers = [...new Set(nodes.map((n) => n.getAttribute('data-tier')))];
        return tiers.map((t, i) => { const first = nodes.find((n) => n.getAttribute('data-tier') === t)!.getBoundingClientRect(); return first.top - labels[i]!.bottom; });
      });
      for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(0); expect(g).toBeLessThan(60 * 0.4 + 20); }
    } finally {
      await context.close();
    }
  });

  it('A70b in the vertical layout a tier name sits in the free band above its row: it overlaps no node box', async () => {
    const { page, context } = await R.open({ viewport: { width: 420, height: 800 } });
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('vertical');
      const hits = await page.evaluate(() => {
        const labels = [...document.querySelectorAll('[data-testid=map-tier-label]')].map((e) => e.getBoundingClientRect());
        const boxes = [...document.querySelectorAll('[data-testid=map-node]')].map((e) => e.getBoundingClientRect());
        const out: string[] = [];
        labels.forEach((l, i) => boxes.forEach((b, j) => { if (l.left < b.right && b.left < l.right && l.top < b.bottom && b.top < l.bottom) out.push(`label ${i} x node ${j}`); }));
        return out;
      });
      expect(hits).toEqual([]);
      // and the labels are in tier order top to bottom
      const tops = await tid(page, 'map-tier-label').evaluateAll((els: Element[]) => els.map((e) => e.getBoundingClientRect().top));
      expect([...tops].sort((a: number, b: number) => a - b)).toEqual(tops);
    } finally {
      await context.close();
    }
  });

  it('F07 a graph without flows: the picker is disabled and says "tidak ada alur terbaca"', async () => {
    setGraph(G([N('a', 0, 0)], []));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 1);
      expect(await tid(page, 'flow-picker').isDisabled()).toBe(true);
      expect(((await tid(page, 'map').textContent()) ?? '')).toContain(ID['map.noFlows']);
    } finally {
      await context.close();
    }
  });
});

describe('panel and node details (A62, A69, B02, B03, B14, G05, P01, P02, P04, P05)', () => {
  it('A62/P01/P02/P04/P05/B03 the panel: ignored findings are not listed, hits 0 is shown, p95 is rounded, the file text is shown through Safe, "close" clears the selection; aria-pressed follows the selection', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Alpha', file: 'src/a‮b.js:3' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'x')])]));
    setRecording([{ nodeId: 'a', status: 'unseen', hits: 0, p95Ms: 12.6 }]);
    setFindings([finding(1, { nodeId: 'a', routeNodeId: 'a', file: 'a.js', line: 1 }), finding(2, { nodeId: 'a', routeNodeId: 'a', file: 'a2.js', line: 2, ignored: true })]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      await until(async () => (await nodeByTitle(page, 'Alpha').getAttribute('data-health')) === 'unseen', 'health', 10_000);
      expect(await nodeByTitle(page, 'Alpha').getAttribute('aria-pressed')).toBe('false');
      await nodeByTitle(page, 'Alpha').click();
      expect(await nodeByTitle(page, 'Alpha').getAttribute('aria-pressed')).toBe('true');
      const panel = ((await tid(page, 'node-panel').textContent()) ?? '').replace(/\s+/g, ' ');
      expect(await tid(page, 'node-panel-finding').count(), 'the ignored finding is not in the panel').toBe(1);
      expect(panel).toContain(fmt(ID['map.panel.hits']!, [0]));
      expect(panel).toContain(fmt(ID['map.panel.p95']!, [13]));
      expect(panel).toContain('src/a‹U+202E›');
      expect(panel).toContain('b.js:3');
      await tid(page, 'node-panel-close').click();
      expect(await count(page, 'node-panel')).toBe(0);
      expect(await nodeByTitle(page, 'Alpha').getAttribute('data-selected')).toBe('false');
      expect(await nodeByTitle(page, 'Alpha').getAttribute('aria-pressed')).toBe('false');
    } finally {
      await context.close();
    }
  });

  it('A69/B02 a node title with a bidi control: the node `title` and the status line show the visible mark', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Al‮pha' })]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 1);
      expect(await page.locator('[data-testid=map-node]').getAttribute('title')).toBe('Al‹U+202E›pha');
      await page.locator('[data-testid=map-node]').click();
      await until(async () => (await status(page)) !== '', 'status', 5000);
      expect(await status(page)).toBe(fmt(ID['map.status.node']!, ['Al‹U+202E›pha']));
    } finally {
      await context.close();
    }
  });

  it('B14 the badge of a rec finding and of a code finding carry their own words (title and aria-label), with the count', async () => {
    setGraph(trio());
    setFindings([finding(1, { nodeId: 'a', routeNodeId: 'a', file: 'a.js', line: 1, source: 'rec' }), finding(2, { nodeId: 'b', routeNodeId: 'b', file: 'b.js', line: 2 }), finding(3, { nodeId: 'b', routeNodeId: 'b', file: 'b3.js', line: 3 })]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      await until(async () => (await badgeOf(page, 'Alpha').count()) === 1, 'badge', 10_000);
      expect(await badgeOf(page, 'Alpha').getAttribute('title')).toBe(fmt(ID['map.badge.rec']!, [1]));
      expect(await badgeOf(page, 'Alpha').getAttribute('aria-label')).toBe(fmt(ID['map.badge.rec']!, [1]));
      expect(await badgeOf(page, 'Beta').getAttribute('title')).toBe(fmt(ID['map.badge.code']!, [2]));
      expect(ID['map.badge.rec']).not.toBe(ID['map.badge.code']);
    } finally {
      await context.close();
    }
  });

  it('G05 only duplicate node ids (no skipped step): the "Catatan" line still appears, with 0 skipped steps and 1 duplicate', async () => {
    setGraph(G([N('a', 0, 0, { title: 'first' }), N('a', 1, 0, { title: 'second' })], [F('f', 'flow', [])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 1);
      await page.locator('[data-testid=notes-box] summary').click();
      await until(async () => (await count(page, 'map-skipped')) === 1, 'the skipped line', 10_000);
      expect(((await tid(page, 'map-skipped').textContent()) ?? '').trim()).toBe(fmt(ID['map.skipped']!, [0, 1]));
    } finally {
      await context.close();
    }
  });
});

describe('toast (T04)', () => {
  it('T04 "job.finished" is a calm notice like "job.busy": level info and gone after 6 s', async () => {
    R.fake().replies['POST /api/jobs'] = errorReply(409, 'job.finished');
    const { page, context } = await R.open({ clock: true, wait: false });
    try {
      await until(async () => (await tid(page, 'job-analyze').count()) === 1 && (await tid(page, 'job-analyze').isEnabled()), 'app up', 20_000);
      await openPanel(page, 'work');
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      await tid(page, 'job-analyze').click();
      await until(async () => (await count(page, 'toast')) === 1, 'a notice shows', 10_000);
      expect(await tid(page, 'toast').getAttribute('data-level')).toBe('info');
      await page.clock.runFor(6100);
      await until(async () => (await count(page, 'toast')) === 0, 'gone', 3000);
      expect(await mapState(page)).not.toBeNull();
    } finally {
      await context.close();
    }
  });
});

void DEL;
