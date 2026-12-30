/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: security rule 9 / E136 / E137 in a REAL headless Chromium against the fake API server: a hostile GRAPH (and recording) is shown as text,
// nothing is injected, nothing runs, no CSP violation event, no sideways scroll at 360 px, the layout finishes in budget.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from '../helpers.ts';
import { consoleProblems } from './helpers.ts';
import { openMapTools, F, G, N, RENDER_TIMER, S, count, finding, findingsResponse, focusedNode, graphBody, nodes, recordingBody, rig, tid, until, waitReady } from './maphelpers.ts';

const index = (): string => readFileSync(join(WEB, 'index.html'), 'utf8');
const R = rig();
const H = {
  img: '<img src=x onerror="window.__pwned=1">',
  script: '</script><script>window.__pwned=1</script>',
  js: 'javascript:window.__pwned=1',
  svg: '"><svg onload=window.__pwned=1>',
  rtl: '‮evil.js‬',
  zw: 'zero​width‍split',
  long: 'W'.repeat(5000),
};
const HOSTILE_IDS = ['__proto__', 'constructor', 'toString', 'a b', '"><x', 'url(#x)'];

function hostileGraph(): any {
  const nodesList = [
    N('__proto__', 0, 0, { title: H.img }),
    N('constructor', 0, 1, { title: H.script, kind: 'db' }),
    N('toString', 1, 0, { title: H.long, kind: 'service' }),
    N('a b', 1, 1, { title: H.rtl, file: H.js }),
    N('"><x', 2, 0, { title: H.svg, kind: 'queue' }),
    N('url(#x)', 2, 1, { title: H.zw, kind: 'external' }),
    N('__proto__', 3, 0, { title: 'DUPLICATE-SHOULD-NOT-SHOW' }),
    N('huge', 2147483647, 0, { title: 'tier-huge' }),
    N('plain', 0, 2, { title: 'plain node' }),
  ];
  const flows = [
    F('__proto__', H.img, [S('__proto__', 'constructor', H.script), S('constructor', 'toString', H.long), S('toString', 'a b', H.js), S('a b', '"><x', H.svg), S('"><x', 'url(#x)', H.rtl), S('url(#x)', 'ghost', 'missing'), S('huge', 'plain', 'to plain')]),
    F('constructor', H.long, [S('__proto__', 'huge', H.zw)]),
  ];
  return G(nodesList, flows);
}

async function audit(page: any, log: any, expectedNodes: number): Promise<void> {
  expect(await page.evaluate(() => (window as any).__pwned), 'no hostile script ran').toBeUndefined();
  expect(await page.evaluate(() => (window as any).__csp), 'no securitypolicyviolation event').toEqual([]);
  expect(log.dialogs).toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(consoleProblems(log, ['409 /api/findings', '409 /api/graph'])).toEqual([]);
  expect(await nodes(page).count(), 'the duplicate is dropped, every other node is drawn').toBe(expectedNodes);
  const dom = await page.evaluate((ids: string[]) => {
    const all = [...document.querySelectorAll('*')];
    const attrs: string[] = [];
    for (const e of all) for (const a of [...e.attributes]) attrs.push(`${e.tagName.toLowerCase()}|${a.name}|${a.value}`);
    return {
      scripts: document.scripts.length,
      imgs: document.querySelectorAll('img, iframe, object, embed, foreignObject, image, use, a[href]').length,
      handlers: attrs.filter((a) => /^[a-z]+\|on[a-z]+\|/.test(a)).length,
      idHits: ids.filter((i) => document.getElementById(i) !== null || attrs.some((a) => a.split('|')[1] === 'id' && a.split('|')[2] === i)),
      refHits: attrs.filter((a) => /\|(aria-controls|aria-labelledby|aria-describedby|aria-owns|aria-activedescendant|for|href|xlink:href|class)\|/.test(a) && ids.some((i) => a.split('|').slice(2).join('|').includes(i) && i.length > 3)).length,
      paths: [...document.querySelectorAll('[data-testid=map] path')].map((p) => p.getAttribute('d') ?? ''),
      markerIds: [...document.querySelectorAll('[data-testid=map] marker')].map((m) => m.id),
      urlRefs: attrs.filter((a) => /url\(#/.test(a)).map((a) => a.split('|').slice(2).join('|')),
      allIds: [...document.querySelectorAll('[data-testid=map] [id]')].map((e) => e.id),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, HOSTILE_IDS);
  expect(dom.scripts, 'no script element was added').toBe((index().match(/<script\b/gi) ?? []).length);
  expect(dom.imgs, 'no <img>, <iframe>, foreignObject, image, use or link was injected').toBe(0);
  expect(dom.handlers, 'no on... attribute').toBe(0);
  expect(dom.idHits, 'a node id is never a DOM id').toEqual([]);
  expect(dom.refHits, 'a node id is never in an id-reference or link attribute').toBe(0);
  for (const d of dom.paths) expect(d, 'rule 7: a path is numbers only').toMatch(/^[MC0-9., -]*$/);
  for (const m of dom.markerIds) expect(m).toMatch(/^[a-z][a-z0-9-]*$/);
  for (const u of dom.urlRefs) {
    const m = /^url\(#([a-z][a-z0-9-]*)\)$/.exec(u);
    expect(m, `a url(#...) is a constant marker: ${u}`).not.toBeNull();
    expect(dom.markerIds).toContain(m![1]);
  }
  for (const i of dom.allIds) for (const h of HOSTILE_IDS) expect(i.includes(h) && h.length > 3, `${i}`).toBe(false);
}

describe('rule 9 / E136: a hostile graph is text', () => {
  it('E136 hostile titles, ids (__proto__, constructor, toString, "a b", "><x, url(#x)), a duplicate id, a tier of 2147483647, 5000-character names, RTL/zero-width, javascript: text and flows to missing nodes: all text, nothing injected, no CSP event, in budget', async () => {
    R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(hostileGraph()) };
    R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody([{ nodeId: '__proto__', status: 'error', hits: 1, p95Ms: 1 }, { nodeId: 'constructor', status: 'slow', hits: 1, p95Ms: 1 }, { nodeId: 'toString', status: 'ok', hits: 1, p95Ms: 1 }, { nodeId: 'ghost', status: 'error', hits: 1, p95Ms: 1 }]) };
    const f = finding(1, { nodeId: '__proto__', routeNodeId: 'constructor', flowId: '__proto__', file: H.rtl });
    R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse([f]) };
    const { page, context, log } = await R.open({ init: RENDER_TIMER });
    try {
      await waitReady(page, 8);
      await until(async () => (await nodes(page).filter({ hasText: H.img }).first().getAttribute('data-health')) === 'error', 'health of a __proto__ id applied', 15_000);
      // text, verbatim
      expect(((await nodes(page).first().textContent()) ?? '') + ((await nodes(page).nth(1).textContent()) ?? '')).toContain('<img src=x onerror="window.__pwned=1">');
      expect(await page.locator('[data-testid=map]').innerText()).not.toContain('DUPLICATE-SHOULD-NOT-SHOW');
      // the huge tier is one more column, named as a number
      expect((await tid(page, 'map-tier-label').allTextContents()).some((t: string) => t.includes('2147483647'))).toBe(true);
      // bidi is visible, not acting
      expect(await page.locator('[data-testid=map]').innerText()).toContain('‹U+202E›');
      const longNode = nodes(page).filter({ hasText: H.long.slice(0, 20) }).first();
      expect(await longNode.getAttribute('title')).toBe(H.long);
      expect(await longNode.getAttribute('aria-label')).toContain(H.long);
      expect(await longNode.locator('.mn-title').textContent()).toBe(H.long.slice(0, 256) + '…');
      // the 5000-character name does not widen the page; its box stays 184 wide
      const w: number[] = await nodes(page).evaluateAll((els: Element[]) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
      expect(new Set(w).size, 'all boxes have the same width').toBe(1);
      // interact with the hostile data: select by keyboard + mouse, open the hostile flow, jump from the finding
      await nodes(page).first().click();
      await tid(page, 'node-panel').waitFor({ timeout: 5000 });
      expect(((await tid(page, 'node-panel').textContent()) ?? '')).toContain('<img src=x onerror="window.__pwned=1">');
      await tid(page, 'flow-picker').selectOption({ index: 1 });
      await until(async () => (await count(page, 'flow-step')) > 0, 'steps of the hostile flow', 10_000);
      expect(await tid(page, 'flow-steps').evaluate((e: Element) => e.tagName)).toBe('OL');
      await until(async () => (await count(page, 'map-edge-label')) > 0, 'chips', 10_000);
      await tid(page, 'finding-on-map').first().click();
      await until(async () => (await focusedNode(page)) !== null, 'focus moved to the hostile node', 5000);
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      // spec budget stays 400 ms; best of 3 loads so one noisy run under load does not decide (a real regression is slow in all 3)
      const measure = (): Promise<number> => page.evaluate(() => (window as any).__nodesAt[8] - (window as any).__graphAt[0]);
      const runs: number[] = [await measure()];
      for (let i = 0; i < 2 && Math.min(...runs) >= 400; i++) {
        await page.reload();
        await waitReady(page, 8);
        runs.push(await measure());
      }
      expect(Math.min(...runs), `layout + render in budget (runs: ${runs.map((r) => r.toFixed(1)).join(', ')})`).toBeLessThan(400);
      await audit(page, log, 8);
    } finally {
      await context.close();
    }
  });

  it('rule 9 the same hostile graph at 360 px: no sideways page scroll, nothing injected', async () => {
    R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(hostileGraph()) };
    const { page, context, log } = await R.open({ viewport: { width: 360, height: 740 } });
    try {
      await waitReady(page, 8);
      await audit(page, log, 8);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('vertical');
    } finally {
      await context.close();
    }
  });

  it('rule 9 / rule 6 a hostile ALIAS of the graph ids inside findings and the recording (ids that are not in the graph, "__proto__" as a flow id) cannot select, pin or colour anything that is not there', async () => {
    R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(G([N('a', 0, 0, { title: 'Alpha' })])) };
    R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody([{ nodeId: '__proto__', status: 'error', hits: 1, p95Ms: 1 }, { nodeId: 'constructor', status: 'error', hits: 1, p95Ms: 1 }]) };
    R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1, { nodeId: '__proto__', routeNodeId: 'toString', flowId: 'constructor' })]) };
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 1);
      await until(async () => (await count(page, 'finding')) === 1, 'finding listed', 15_000);
      expect(await nodes(page).first().getAttribute('data-health')).toBe('grey');
      expect(await tid(page, 'map-node-badge').count()).toBe(0);
      expect(await tid(page, 'finding-on-map').first().isDisabled()).toBe(true);
      expect(log.pageErrors).toEqual([]);
      expect(await page.evaluate(() => (window as any).__csp)).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('E137 bidi / RTL names do not reorder the layout', () => {
  it('E137 the same graph with plain titles and with RLO/RLE/zero-width titles puts every node at the same place and size; the controls are where they were; the marks are visible', async () => {
    const mk = (titles: string[]): any => G(titles.map((t, i) => N(`n${i}`, i % 3, Math.floor(i / 3), { title: t })), [F('f', 'flow', [S('n0', 'n1'), S('n1', 'n2'), S('n2', 'n3')])]);
    const plain = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
    const bidi = ['‮alpha‬', '⁧bravo⁩', '‏charlie‎', '؜delta', '‫echo‬', 'fox‮trot'];
    const rects: any[] = [];
    for (const titles of [plain, bidi]) {
      R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(mk(titles)) };
      const { page, context } = await R.open();
      try {
        await waitReady(page, 6);
        await openMapTools(page);
        rects.push({
          boxes: await nodes(page).evaluateAll((els: Element[]) => els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })),
          zoom: await tid(page, 'map-zoom-in').evaluate((e: Element) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; }),
          text: await page.locator('[data-testid=map]').innerText(),
        });
      } finally {
        await context.close();
      }
    }
    expect(rects[1].boxes).toEqual(rects[0].boxes);
    expect(rects[1].zoom).toEqual(rects[0].zoom);
    for (const m of ['‹U+202E›', '‹U+2067›', '‹U+200F›', '‹U+061C›']) expect(rects[1].text, m).toContain(m);
    expect(rects[0].text).not.toContain('‹U+');
  });
});
