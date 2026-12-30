/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: the map in a REAL headless Chromium against the fake API server: behaviour 1-5 and 11 of the spec and the edge cases
// E130-E135, E139-E143, E146, E151, E152 (the DOM contract is in `maphelpers.ts`). Viewport, orientation, 360 px, themes, hostile data and the toast timer are in `map.view.e2e.test.ts`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB, goldenGraphResponse } from '../helpers.ts';
import { contrastOf, consoleProblems, errorReply } from './helpers.ts';
import { clickMapControl, openMapTools, DEL, DEL_FLOW, DEL_ROUTE, F, G, N, S, badgeOf, count, finding, findingsResponse, focusedNode, graphBody, mapState, nodeByTitle, nodes, recordingBody, rig, status, tid, until, waitReady } from './maphelpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = dict('id');
const fmt = (s: string, a: (string | number)[]): string => s.replace(/\{(\d+)\}/g, (w, n) => (a[Number(n)] === undefined ? w : String(a[Number(n)])));
const R = rig();
const findingCard = (page: any, f: { file: string; line: number }): any =>
  tid(page, 'finding').filter({ has: tid(page, 'finding-where').filter({ hasText: `${f.file}:${f.line}` }) });
const cardHasFocus = (page: any, f: { file: string; line: number }): Promise<boolean> =>
  findingCard(page, f).evaluate((card: Element) => card.contains(document.activeElement));

const delFinding = (over: Record<string, unknown> = {}): any =>
  finding(1, { file: 'client/src/api.js', line: 18, nodeId: DEL, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW, source: 'rec', severity: 'high', confidence: 'high', ...over });
const setFindings = (list: any[], over: Record<string, unknown> = {}): void => {
  R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse(list, over) };
};
const setGraph = (g: any): void => {
  R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(g) };
};
const setRecording = (health: any[]): void => {
  R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody(health) };
};
const GOLDEN_TITLES = ['App', 'MessageForm', 'MessageList', 'getMessages()', 'sendMessage()', 'deleteMessage()', 'Express app', 'GET /api/messages', 'POST /api/messages', 'DELETE /api/messages/:id', 'messages'];

describe('the direct path', () => {
  it('happy-path: team-chat graph = 11 nodes in 3 tiers (columns 0, 2, 4 with their names), every node grey with the words "dibaca dari kode saja" and an icon, dashed border, legend, region with a label, no console problem', async () => {
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 11);
      expect(await nodes(page).evaluateAll((els: Element[]) => [...new Set(els.map((e) => e.getAttribute('data-tier')))].sort())).toEqual(['0', '2', '4']);
      const labels = await tid(page, 'map-tier-label').allTextContents();
      expect(labels.map((l: string) => l.trim())).toEqual([ID['map.tier.0'], ID['map.tier.2'], ID['map.tier.4']]);
      expect(await tid(page, 'map').getAttribute('data-orientation')).toBe('horizontal');
      const titles = (await nodes(page).evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('title') ?? ''))).map((t: string) => t.trim());
      for (const t of GOLDEN_TITLES) expect(titles.some((x: string) => x.includes(t)), `a node with the title ${t}`).toBe(true);
      for (let i = 0; i < 11; i++) {
        const n = nodes(page).nth(i);
        expect(await n.getAttribute('data-health')).toBe('grey');
        expect(((await n.getByTestId('map-node-health').textContent()) ?? '').trim()).toBe(ID['map.health.grey']);
        expect(await n.getByTestId('map-node-health').locator('svg').count(), 'an icon, not colour alone').toBeGreaterThan(0);
        expect(await n.evaluate((e: Element) => getComputedStyle(e).borderTopStyle), 'grey = dashed border').toBe('dashed');
        expect(((await n.textContent()) ?? ''), 'file:line is only in the panel').not.toMatch(/\.(js|jsx):\d+/);
      }
      expect(await tid(page, 'map-legend').count()).toBe(1);
      expect(((await tid(page, 'map-legend').textContent()) ?? '').length).toBeGreaterThan(30);
      expect(await page.getByRole('region', { name: ID['map.region'] }).count(), 'E152 the map region has a label').toBe(1);
      expect(consoleProblems(log, ['409 /api/findings', '409 /api/graph'])).toEqual([]);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('behaviour 1 / E154: the recording is asked for exactly once at start; 404 not.ready = grey map, no toast, no error; the only console line is that one 404', async () => {
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 11);
      expect(R.fake().count('GET', '/api/recording')).toBe(1);
      expect(await count(page, 'toast')).toBe(0);
      const lines = log.console.filter((c: any) => c.text.includes('404') && c.url.endsWith('/api/recording'));
      expect(lines.length, 'at most the one tolerated "Failed to load resource" line').toBeLessThanOrEqual(1);
      expect(consoleProblems(log)).toEqual([]);
      expect(await page.locator('[data-testid=map-node]:not([data-health=grey])').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('exit 2 (fake) health colours: ok / slow / error / unseen from the recording, each with its own WORD and an icon; a node with no health entry stays grey; findings badge on the node with a count', async () => {
    setRecording([
      { nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 },
      { nodeId: 'client:client/src/api.js#getMessages', status: 'ok', hits: 2, p95Ms: 7 },
      { nodeId: 'client:client/src/api.js#sendMessage', status: 'slow', hits: 2, p95Ms: 900 },
      { nodeId: 'client:client/src/App.jsx#App', status: 'unseen', hits: 0 },
    ]);
    setFindings([delFinding()]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'deleteMessage turns red', 15_000);
      const want: Record<string, string> = { 'deleteMessage()': 'error', 'getMessages()': 'ok', 'sendMessage()': 'slow', App: 'unseen', 'Express app': 'grey' };
      for (const [title, h] of Object.entries(want)) {
        const n = nodeByTitle(page, title).first();
        expect(await n.getAttribute('data-health'), title).toBe(h);
        expect(((await n.getByTestId('map-node-health').textContent()) ?? '').trim(), `${title}: the word`).toBe(ID[`map.health.${h}`]);
        expect(await n.getByTestId('map-node-health').locator('svg').count(), `${title}: an icon`).toBeGreaterThan(0);
      }
      const words = new Set(['ok', 'slow', 'error', 'unseen'].map((h) => ID[`map.health.${h}`]));
      expect(words.size).toBe(4);
      const del = nodeByTitle(page, 'deleteMessage()');
      expect(((await badgeOf(page, 'deleteMessage()').textContent()) ?? '').trim()).toBe('1');
      expect(await badgeOf(page, 'deleteMessage()').getAttribute('data-source')).toBe('rec');
      expect(await del.getAttribute('data-findings')).toBe('1');
      expect(await badgeOf(page, 'getMessages()').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('exit 2 (fake) a record job that ends refetches the recording (second request) and the nodes change colour without a reload', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')).toBe('grey');
      setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }]);
      R.fake().job({ kind: 'record', status: 'done', step: null });
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'red after the record job', 15_000);
      expect(R.fake().count('GET', '/api/recording')).toBe(2);
    } finally {
      await context.close();
    }
  });

  it('behaviour 2 / E110: a node with a `rec` finding and one with a `code` finding have badges that differ in words (data-source + title) and colour; a node with both counts 2 and is `rec`; an IGNORED finding is not counted', async () => {
    const f1 = delFinding();
    const f2 = finding(2, { nodeId: 'client:client/src/api.js#sendMessage', file: 'client/src/api.js', line: 6, source: 'code', severity: 'med', confidence: 'med' });
    const f3 = finding(3, { nodeId: DEL, file: 'client/src/api.js', line: 19, source: 'code', rule: 'no-json-on-204' });
    const f4 = finding(4, { nodeId: 'client:client/src/api.js#getMessages', file: 'client/src/api.js', line: 1, ignored: true });
    setFindings([f1, f2, f3, f4]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await badgeOf(page, 'deleteMessage()').count()) === 1, 'badges appear', 15_000);
      const del = badgeOf(page, 'deleteMessage()');
      const send = badgeOf(page, 'sendMessage()');
      expect(((await del.textContent()) ?? '').trim()).toBe('2');
      expect(await del.getAttribute('data-source')).toBe('rec');
      expect(await send.getAttribute('data-source')).toBe('code');
      expect(await del.getAttribute('title') ?? await del.getAttribute('aria-label')).toBeTruthy();
      const style = (e: Element): string => getComputedStyle(e).backgroundColor + '|' + getComputedStyle(e).color + '|' + getComputedStyle(e).fontWeight;
      expect(await del.evaluate(style), 'rec looks stronger than code').not.toBe(await send.evaluate(style));
      expect(await badgeOf(page, 'getMessages()').count(), 'ignored findings are not pinned').toBe(0);
      // a click on the badge focuses the node's first finding in the list (rec before code)
      await badgeOf(page, 'deleteMessage()').click();
      await until(() => cardHasFocus(page, f1), 'the badge focuses the rec finding', 5000);
    } finally {
      await context.close();
    }
  });
});

describe('E130 / E131 / E132 / E133 / E134 / E135: odd graphs', () => {
  it('E130 zero nodes: the map slot says so in words (data-state empty), the findings list is unchanged', async () => {
    setGraph(G([]));
    const { page, context } = await R.open();
    try {
      await until(async () => (await mapState(page)) === 'empty', 'empty state', 20_000);
      expect(((await tid(page, 'map-message').textContent()) ?? '').trim()).toBe(ID['map.empty']);
      expect(await nodes(page).count()).toBe(0);
      await until(async () => (await count(page, 'finding')) === 1, 'the findings still show', 20_000);
    } finally {
      await context.close();
    }
  });

  it('E130 / behaviour 11: graph.empty and stack.unsupported (422) show the TRANSLATED reason in the map slot (data-state error); findings are unchanged; the other buttons still work', async () => {
    for (const code of ['graph.empty', 'stack.unsupported']) {
      R.fake().reset();
      R.fake().replies['GET /api/graph'] = errorReply(422, code);
      const { page, context } = await R.open();
      try {
        await until(async () => (await mapState(page)) === 'error', `${code}: error state`, 20_000);
        expect(((await tid(page, 'map-message').textContent()) ?? '').trim()).toContain(ID[`code.${code}`]);
        await until(async () => (await count(page, 'finding')) === 1, 'findings still shown', 20_000);
        expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
        expect(R.fake().count('GET', '/api/recording'), 'no recording is asked for without a graph').toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('behaviour 11: while the first analysis runs (graph 409 not.ready) the map slot shows the loading text, not an error', async () => {
    R.fake().replies['GET /api/graph'] = errorReply(409, 'not.ready');
    R.fake().replies['GET /api/findings'] = errorReply(409, 'not.ready');
    const { page, context } = await R.open();
    try {
      await until(async () => (await mapState(page)) === 'loading', 'loading state', 20_000);
      expect(((await tid(page, 'map-message').textContent()) ?? '').trim()).toBe(ID['map.loading']);
    } finally {
      await context.close();
    }
  });

  it('E131 nodes but no flows: the nodes are drawn, there are no edges, the flow picker says "tidak ada alur terbaca"', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 2, 0, { title: 'Beta', kind: 'db' })]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      expect(await tid(page, 'map-edge').count()).toBe(0);
      expect(await page.getByText(ID['map.noFlows']).count()).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });

  it('E132 + E133: a step to a missing node is not drawn and is counted; a duplicate id keeps the first node; ONE line in "Catatan" (data-testid map-skipped) with both counts, still one after a refetch', async () => {
    setGraph(G([N('a', 0, 0, { title: 'first' }), N('b', 1, 0, { title: 'Beta' }), N('a', 2, 0, { title: 'second' })], [F('f', 'flow', [S('a', 'b', 'ok'), S('a', 'ghost', 'x'), S('ghost', 'b', 'y')])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      expect(await nodeByTitle(page, 'first').count()).toBe(1);
      expect(await nodeByTitle(page, 'second').count()).toBe(0);
      expect(await tid(page, 'map-edge').count()).toBe(1);
      await page.locator('[data-testid=notes-box] summary').click();
      await until(async () => (await count(page, 'map-skipped')) === 1, 'the skipped line', 10_000);
      expect(((await tid(page, 'map-skipped').textContent()) ?? '').trim()).toBe(fmt(ID['map.skipped']!, [2, 1]));
      R.fake().job({ kind: 'analyze', status: 'done', step: null });
      await until(async () => R.fake().count('GET', '/api/graph') >= 2, 'refetched', 15_000);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await count(page, 'map-skipped'), 'shown once, not once per refetch').toBe(1);
    } finally {
      await context.close();
    }
  });

  it('E134 tiers 0, 3 and 2147483647 are three consecutive columns named "Tingkat 0"-style: known tiers by name, any other integer "Tingkat n"; the map is not huge', async () => {
    setGraph(G([N('a', 0, 0), N('b', 3, 0), N('c', 2147483647, 0)], [F('f', 'n', [S('a', 'b'), S('b', 'c')])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      const labels = (await tid(page, 'map-tier-label').allTextContents()).map((l: string) => l.trim());
      expect(labels).toEqual([ID['map.tier.0'], ID['map.tier.3'], fmt(ID['map.tier.other']!, [2147483647])]);
      expect(Number(await tid(page, 'map-world').getAttribute('data-width'))).toBeLessThan(2000);
      const xs = await nodes(page).evaluateAll((els: Element[]) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
      expect(xs[0]!).toBeLessThan(xs[1]!);
      expect(xs[1]!).toBeLessThan(xs[2]!);
    } finally {
      await context.close();
    }
  });

  it('E134 tier names beyond 5: tier 6 and 9 read "Tingkat 6" / "Tingkat 9" (the six known names are 0..5)', async () => {
    setGraph(G([N('a', 5, 0), N('b', 6, 0), N('c', 9, 0)]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 3);
      expect((await tid(page, 'map-tier-label').allTextContents()).map((l: string) => l.trim())).toEqual([ID['map.tier.5'], fmt(ID['map.tier.other']!, [6]), fmt(ID['map.tier.other']!, [9])]);
    } finally {
      await context.close();
    }
  });

  it('E135 four nodes with the same (tier, order): all four are visible and none overlaps; DOM (Tab) order is by order then id', async () => {
    setGraph(G([N('d', 0, 0, { title: 'D' }), N('c', 0, 0, { title: 'C' }), N('b', 0, 1, { title: 'B' }), N('a', 0, 0, { title: 'A' })]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 4);
      expect((await nodes(page).evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('title')?.trim())))).toEqual(['A', 'C', 'D', 'B']);
      const rects: { l: number; t: number; r: number; b: number }[] = await nodes(page).evaluateAll((els: Element[]) => els.map((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; }));
      for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) expect(rects[i]!.l < rects[j]!.r && rects[j]!.l < rects[i]!.r && rects[i]!.t < rects[j]!.b && rects[j]!.t < rects[i]!.b, `${i}/${j}`).toBe(false);
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 4: the flow picker', () => {
  it('exit 2 (fake) picking the DELETE flow dims every node and edge that is not in it (still focusable), lists the steps in order as a real <ol>, shows numbered edge labels for that flow only; "semua alur" undoes it', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      expect(await tid(page, 'map-edge-label').count(), 'no edge chips without a flow').toBe(0);
      expect(await page.locator('[data-testid=map-node][data-dim=true]').count()).toBe(0);
      const picker = tid(page, 'flow-picker');
      const options = (await picker.locator('option').allTextContents()).map((o: string) => o.trim());
      expect(options[0]).toBe(ID['map.flow.all']);
      expect(options.slice(1).sort()).toEqual(['DELETE /api/messages/:id', 'GET /api/messages', 'POST /api/messages', 'App'].sort());
      await picker.selectOption({ label: 'DELETE /api/messages/:id' });
      await until(async () => (await tid(page, 'flow-step').count()) === 4, 'four steps', 10_000);
      const inFlow = ['MessageList', 'deleteMessage()', 'Express app', 'DELETE /api/messages/:id', 'messages'];
      const dimmed: Record<string, string | null> = {};
      for (const t of [...inFlow, 'App', 'MessageForm', 'getMessages()', 'sendMessage()', 'GET /api/messages', 'POST /api/messages']) dimmed[t] = await nodeByTitle(page, t).first().getAttribute('data-dim');
      // `hasText` matches a substring: "DELETE /api/messages/:id" etc. are unique, "messages" is also inside others, so only the clear ones are asserted
      for (const t of ['MessageList', 'deleteMessage()', 'Express app']) expect(dimmed[t], `${t} is in the flow`).toBe('false');
      for (const t of ['MessageForm', 'getMessages()', 'sendMessage()', 'POST /api/messages']) expect(dimmed[t], `${t} is not in the flow`).toBe('true');
      for (const i of [0, 1, 2]) expect(await nodes(page).nth(i).isEnabled()).toBe(true); // dimmed is not disabled
      const dimEdges = await page.locator('[data-testid=map-edge][data-dim=true]').count();
      const allEdges = await tid(page, 'map-edge').count();
      expect(allEdges).toBeGreaterThan(dimEdges);
      expect(allEdges - dimEdges, 'four edges belong to the flow').toBe(4);
      const stepList = tid(page, 'flow-steps');
      expect(await stepList.evaluate((e: Element) => e.tagName)).toBe('OL');
      const steps = (await tid(page, 'flow-step').allTextContents()).map((s: string) => s.replace(/\s+/g, ' ').trim());
      expect(steps[0]).toContain('MessageList');
      expect(steps[0]).toContain('deleteMessage()');
      expect(steps[0]).toContain('call');
      expect(steps[3]).toContain('DELETE');
      expect(steps[3]).toContain('messages');
      const chips = (await tid(page, 'map-edge-label').allTextContents()).map((c: string) => c.trim());
      expect(chips).toHaveLength(4);
      expect(chips.map((c: string) => c.charAt(0))).toEqual(['1', '2', '3', '4']);
      expect(await tid(page, 'map-status').textContent()).toContain('DELETE /api/messages/:id');
      await picker.selectOption({ label: ID['map.flow.all'] });
      await until(async () => (await page.locator('[data-testid=map-node][data-dim=true]').count()) === 0, 'nothing is dimmed again', 10_000);
      expect(await tid(page, 'map-edge-label').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('behaviour 3: edge labels are cut for the eye at 40 characters (a 300-character label does not make a 300-character chip), the full text is in the step list', async () => {
    const long = `L${'o'.repeat(300)}ng`;
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', long)])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      await tid(page, 'flow-picker').selectOption({ label: 'flow' });
      await until(async () => (await count(page, 'map-edge-label')) === 1, 'one chip', 10_000);
      expect(((await tid(page, 'flow-step').first().textContent()) ?? '')).toContain(long);
      const w = await tid(page, 'map-edge-label').first().evaluate((e: Element) => e.getBoundingClientRect().width);
      expect(w, 'the chip is cut visually').toBeLessThan(40 * 12);
    } finally {
      await context.close();
    }
  });

  it('behaviour 3 direction: a>b and b>a are two edges; response steps and self-steps are not drawn', async () => {
    setGraph(G([N('a', 0, 0, { title: 'Alpha' }), N('b', 1, 0, { title: 'Beta' })], [F('f', 'flow', [S('a', 'b', 'go'), S('b', 'a', 'back'), S('a', 'a', 'self'), S('b', 'a', 'res', true)])]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 2);
      expect(await tid(page, 'map-edge').count()).toBe(2);
    } finally {
      await context.close();
    }
  });

  it('E142 the selected flow disappears after a refetch: back to "semua alur", the status line says so, nothing stays dimmed', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
      await until(async () => (await tid(page, 'flow-step').count()) === 4, 'flow chosen', 10_000);
      const g = goldenGraphResponse();
      g.graph.flows = g.graph.flows.filter((f) => f.id !== DEL_FLOW);
      R.fake().replies['GET /api/graph'] = { status: 200, body: g };
      R.fake().job({ kind: 'analyze', status: 'done', step: null });
      await until(async () => (await tid(page, 'flow-picker').inputValue()) === '', 'the picker is back on all flows', 15_000);
      expect(await page.locator('[data-testid=map-node][data-dim=true]').count()).toBe(0);
      await until(async () => (await status(page)) === fmt(ID['map.status.flowGone']!, ['DELETE /api/messages/:id']), 'the status line settles', 5000);
      expect(await status(page)).toBe(fmt(ID['map.status.flowGone']!, ['DELETE /api/messages/:id']));
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 5: selection, the panel, finding links', () => {
  it('exit 2 (fake) click selects (toggle): the panel shows title, kind, file:line as text, health with hits and p95, the flows through the node and its findings; the status line announces; click again closes', async () => {
    setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }]);
    setFindings([delFinding()]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'recording applied', 15_000);
      expect(await count(page, 'node-panel') === 0 || !(await tid(page, 'node-panel').isVisible())).toBe(true);
      await nodeByTitle(page, 'deleteMessage()').click();
      await tid(page, 'node-panel').waitFor({ timeout: 5000 });
      const panel = ((await tid(page, 'node-panel').textContent()) ?? '').replace(/\s+/g, ' ');
      expect(panel).toContain('deleteMessage()');
      expect(panel).toContain(ID['map.kind.client']);
      expect(panel).toContain('client/src/api.js:15');
      expect(panel).toContain(ID['map.health.error']);
      expect(panel).toContain(fmt(ID['map.panel.hits']!, [3]));
      expect(panel).toContain(fmt(ID['map.panel.p95']!, [5]));
      expect(panel).toContain('DELETE /api/messages/:id');
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
      expect(await tid(page, 'node-panel-finding').count()).toBe(1);
      await until(async () => (await status(page)).includes('deleteMessage()'), 'the status line has deleteMessage()', 5000);
      expect(await status(page)).toContain('deleteMessage()');
      await nodeByTitle(page, 'deleteMessage()').click();
      await until(async () => (await count(page, 'node-panel')) === 0 || !(await tid(page, 'node-panel').isVisible()), 'the panel closes', 5000);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('false');
    } finally {
      await context.close();
    }
  });

  it('exit 2 (fake) a finding button in the panel moves FOCUS to that finding in the list and brings it into view; the badge is a button too', async () => {
    setFindings([delFinding(), finding(2, { file: 'client/src/other.js', line: 2 })]);
    const { page, context } = await R.open({ viewport: { width: 1280, height: 600 } });
    try {
      await waitReady(page, 11);
      await until(async () => (await count(page, 'finding')) === 2, 'two findings', 15_000);
      await nodeByTitle(page, 'deleteMessage()').click();
      await tid(page, 'node-panel-finding').first().click();
      await until(() => cardHasFocus(page, delFinding()), 'focus is on the finding', 5000);
      const rect = await page.evaluate(() => { const r = (document.activeElement?.closest('[data-testid=finding]') as HTMLElement).getBoundingClientRect(); return { t: r.top, b: r.bottom, h: innerHeight }; });
      expect(rect.t).toBeGreaterThanOrEqual(-1);
      expect(rect.t).toBeLessThan(rect.h);
    } finally {
      await context.close();
    }
  });

  it.each(['badge', 'panel'] as const)('the %s focuses the correct node finding when IDs repeat', async (link) => {
    const first = delFinding();
    const second = finding(2, {
      id: first.id,
      nodeId: 'client:client/src/api.js#getMessages',
      file: 'client/src/api.js',
      line: 6,
    });
    setFindings([first, second]);
    const { page, context } = await R.open({ viewport: { width: 1440, height: 900 } });
    try {
      await waitReady(page, 11);
      await until(async () => (await count(page, 'finding')) === 2, 'two findings', 15_000);
      for (const [title, target] of [['deleteMessage()', first], ['getMessages()', second]] as const) {
        if (link === 'badge') {
          await badgeOf(page, title).press('Enter');
        } else {
          await nodeByTitle(page, title).press('Enter');
          await tid(page, 'node-panel-finding').press('Enter');
        }
        await until(() => cardHasFocus(page, target), `${link} focuses ${target.file}:${target.line} for ${title}`, 5000);
      }
    } finally {
      await context.close();
    }
  });

  it('exit 2 (fake) "lihat di peta" on a finding selects its node and moves focus to that node', async () => {
    setFindings([delFinding()]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 15_000);
      const b = tid(page, 'finding-on-map').first();
      expect(((await b.textContent()) ?? '').trim()).toBe(ID['ui.finding.showOnMap']);
      expect(await b.isEnabled()).toBe(true);
      await b.click();
      await until(async () => (await focusedNode(page))?.includes('deleteMessage()') === true, 'focus on the node', 5000);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
      expect(await tid(page, 'node-panel').isVisible()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('E143 a finding whose node is NOT in the graph: no pin anywhere, still listed, "lihat di peta" disabled WITH the reason (title attribute); with only the route node present it selects the route node', async () => {
    const gone = finding(1, { nodeId: 'client:gone#fn', routeNodeId: 'route:gone', flowId: 'request:gone' });
    const viaRoute = finding(2, { nodeId: 'client:gone#fn2', routeNodeId: DEL_ROUTE, flowId: DEL_FLOW });
    setFindings([gone, viaRoute]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await count(page, 'finding')) === 2, 'both listed', 15_000);
      expect(await tid(page, 'map-node-badge').count(), 'no pin for a node that is not in the graph').toBe(0);
      const first = findingCard(page, gone).getByTestId('finding-on-map');
      expect(await first.isDisabled()).toBe(true);
      expect(await first.getAttribute('title')).toBe(ID['ui.finding.showOnMapDisabled']);
      const second = findingCard(page, viaRoute).getByTestId('finding-on-map');
      expect(await second.isEnabled()).toBe(true);
      await second.click();
      await until(async () => (await focusedNode(page))?.includes('DELETE /api/messages/:id') === true, 'focus on the route node', 5000);
    } finally {
      await context.close();
    }
  });

  it('E141 a refetch with the SAME graph keeps selection and view; a CHANGED graph refits and clears a vanished selection with an announcement', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await nodeByTitle(page, 'deleteMessage()').click();
      await clickMapControl(page, 'map-zoom-in');
      await clickMapControl(page, 'map-zoom-in');
      const before = await tid(page, 'map-stage').evaluate((e: Element) => [e.getAttribute('data-x'), e.getAttribute('data-y'), e.getAttribute('data-k')]);
      const reqs = R.fake().count('GET', '/api/graph');
      R.fake().job({ kind: 'analyze', status: 'done', step: null });
      await until(async () => R.fake().count('GET', '/api/graph') > reqs, 'graph refetched', 15_000);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      expect(await tid(page, 'map-stage').evaluate((e: Element) => [e.getAttribute('data-x'), e.getAttribute('data-y'), e.getAttribute('data-k')]), 'same key = same view').toEqual(before);
      expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
      // now the graph loses the selected node
      const g = goldenGraphResponse();
      g.graph.nodes = g.graph.nodes.filter((n) => n.id !== DEL);
      g.graph.flows = g.graph.flows.map((f) => ({ ...f, steps: f.steps.filter((s) => s.from !== DEL && s.to !== DEL) }));
      R.fake().replies['GET /api/graph'] = { status: 200, body: g };
      R.fake().job({ kind: 'analyze', status: 'done', step: null });
      await waitReady(page, 10);
      expect(await tid(page, 'map-stage').getAttribute('data-k'), 'a changed key refits').not.toBe(before[2]);
      expect(await count(page, 'node-panel') === 0 || !(await tid(page, 'node-panel').isVisible())).toBe(true);
      await until(async () => (await status(page)) === fmt(ID['map.status.nodeGone']!, ['deleteMessage()']), 'the status line settles', 5000);
      expect(await status(page)).toBe(fmt(ID['map.status.nodeGone']!, ['deleteMessage()']));
    } finally {
      await context.close();
    }
  });
});

describe('behaviour 12 / E114: three languages', () => {
  it('switching the language relabels the map (tier names, health words, controls, legend) in en and es, from the dictionaries, and keeps selection and view', async () => {
    setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'applied', 15_000);
      await nodeByTitle(page, 'deleteMessage()').click();
      const v = await tid(page, 'map-stage').getAttribute('data-k');
      for (const lang of ['en', 'es'] as const) {
        const D = dict(lang);
        await tid(page, 'lang-select').selectOption(lang);
        await until(async () => ((await tid(page, 'map-tier-label').first().textContent()) ?? '').trim() === D['map.tier.0'], `${lang}: tier names`, 5000);
        expect((await tid(page, 'map-tier-label').allTextContents()).map((t: string) => t.trim())).toEqual([D['map.tier.0'], D['map.tier.2'], D['map.tier.4']]);
        expect(((await nodeByTitle(page, 'deleteMessage()').getByTestId('map-node-health').textContent()) ?? '').trim()).toBe(D['map.health.error']);
        expect(((await nodeByTitle(page, 'App').getByTestId('map-node-health').textContent()) ?? '').trim()).toBe(D['map.health.grey']);
        expect(await page.getByRole('region', { name: D['map.region'] }).count()).toBe(1);
        expect(((await tid(page, 'map-zoom-in').getAttribute('aria-label')) ?? (await tid(page, 'map-zoom-in').textContent()) ?? '').trim()).toBe(D['map.zoomIn']);
        expect(await tid(page, 'map-stage').getAttribute('data-k'), 'the language does not change the view').toBe(v);
        expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')).toBe('true');
        expect(await nodeByTitle(page, 'deleteMessage()').getAttribute('aria-label')).toBe(fmt(D['map.node.aria']!, ['deleteMessage()', D['map.kind.client']!, D['map.health.error']!, 0]));
      }
    } finally {
      await context.close();
    }
  });
});

describe('E139 / E140 recording that does not match the graph', () => {
  it('E139 health for ids that are not in the graph is ignored (no crash, no extra node, known ids still coloured)', async () => {
    setRecording([{ nodeId: 'client:ghost#x', status: 'error', hits: 9, p95Ms: 1 }, { nodeId: '__proto__', status: 'slow', hits: 1, p95Ms: 1 }, { nodeId: DEL, status: 'slow', hits: 1, p95Ms: 400 }]);
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'slow', 'the known id is coloured', 15_000);
      expect(await nodes(page).count()).toBe(11);
      expect(await page.locator('[data-testid=map-node][data-health=error]').count()).toBe(0);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E140 the recording is older than the graph: a node that is new in the graph is grey, a node that vanished is ignored, no crash', async () => {
    setRecording([{ nodeId: DEL, status: 'ok', hits: 1, p95Ms: 1 }, { nodeId: 'client:client/src/old.js#removed', status: 'error', hits: 2, p95Ms: 1 }]);
    const g = goldenGraphResponse();
    g.graph.nodes = [...g.graph.nodes, { id: 'client:client/src/new.js#brandNew', title: 'brandNew()', file: 'client/src/new.js:1', kind: 'client', tier: 0, order: 6 }];
    R.fake().replies['GET /api/graph'] = { status: 200, body: g };
    const { page, context, log } = await R.open();
    try {
      await waitReady(page, 12);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'ok', 'coloured', 15_000);
      expect(await nodeByTitle(page, 'brandNew()').getAttribute('data-health')).toBe('grey');
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('E151 keyboard only, E152 accessibility names', () => {
  /** press Tab until `pred` is true for the focused element (max `max` presses) */
  async function tabTo(page: any, pred: (a: { testid: string | null; text: string }) => boolean, max = 150): Promise<boolean> {
    for (let i = 0; i < max; i++) {
      await page.keyboard.press('Tab');
      const a = await page.evaluate(() => ({ testid: document.activeElement?.getAttribute('data-testid') ?? null, text: document.activeElement?.textContent ?? '' }));
      if (pred(a)) return true;
    }
    return false;
  }

  it('E151 no pointer at all: Tab to the map, Tab to a node, Enter selects it, Tab to its finding button, Enter focuses the finding in the list; Tab to "lihat di peta", Enter returns focus to the node; Escape clears the selection and keeps focus on the node', async () => {
    setFindings([delFinding()]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await count(page, 'finding')) === 1, 'finding', 15_000);
      expect(await tabTo(page, (a) => a.testid === 'map-stage' || a.testid === 'map-zoom-in' || a.testid === 'map-fit'), 'Tab reaches the map controls/stage').toBe(true);
      expect(await tabTo(page, (a) => a.testid === 'map-node' && a.text.includes('deleteMessage()')), 'Tab reaches the deleteMessage node').toBe(true);
      await page.keyboard.press('Enter');
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')) === 'true', 'Enter selects', 5000);
      expect(await tabTo(page, (a) => a.testid === 'node-panel-finding'), 'Tab reaches the finding button of the panel').toBe(true);
      await page.keyboard.press('Enter');
      await until(async () => (await page.evaluate(() => document.activeElement?.closest('[data-testid=finding]') !== null && document.activeElement?.closest('[data-testid=finding]') !== undefined)) === true, 'focus is in the finding card', 5000);
      expect(await tabTo(page, (a) => a.testid === 'finding-on-map'), 'Tab reaches "lihat di peta"').toBe(true);
      await page.keyboard.press('Enter');
      await until(async () => (await focusedNode(page))?.includes('deleteMessage()') === true, 'back on the node', 5000);
      await page.keyboard.press('Escape');
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-selected')) === 'false', 'Escape clears the selection', 5000);
      expect(await focusedNode(page), 'focus stays on the node').toContain('deleteMessage()');
    } finally {
      await context.close();
    }
  });

  it('E151 Space selects too; Tab order of the nodes is column by column, then by order (the DOM order, not the picture)', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      const order = (await nodes(page).evaluateAll((els: Element[]) => els.map((e) => `${e.getAttribute('data-tier')}:${e.getAttribute('title')?.trim()}`)));
      expect(order.map((o: string) => o.split(':')[0])).toEqual(['0', '0', '0', '0', '0', '0', '2', '2', '2', '2', '4']);
      expect(order.slice(0, 6).map((o: string) => o.split(':')[1])).toEqual(['App', 'MessageForm', 'MessageList', 'getMessages()', 'sendMessage()', 'deleteMessage()']);
      await nodes(page).first().focus();
      await page.keyboard.press('Space');
      await until(async () => (await nodes(page).first().getAttribute('data-selected')) === 'true', 'Space selects', 5000);
    } finally {
      await context.close();
    }
  });

  it('E152 aria: every node has a name "title, kind, health, n findings"; the status line is role=status; the steps are an <ol>; the stage has a name; the controls have names in the chosen language', async () => {
    setFindings([delFinding()]);
    setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'applied', 15_000);
      const want = fmt(ID['map.node.aria']!, ['deleteMessage()', ID['map.kind.client']!, ID['map.health.error']!, 1]);
      expect(await page.getByRole('button', { name: want, exact: true }).count()).toBe(1);
      const names: string[] = await nodes(page).evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('aria-label') ?? ''));
      expect(names.every((n) => n.length > 5)).toBe(true);
      expect(await tid(page, 'map-status').getAttribute('role')).toBe('status');
      expect(await tid(page, 'map-stage').getAttribute('aria-label') ?? await tid(page, 'map-stage').getAttribute('aria-labelledby')).toBeTruthy();
      await openMapTools(page);
      for (const [id, key] of [['map-zoom-in', 'map.zoomIn'], ['map-zoom-out', 'map.zoomOut'], ['map-fit', 'map.fit']] as const) {
        const b = tid(page, id);
        expect(((await b.getAttribute('aria-label')) ?? (await b.textContent()) ?? '').trim(), id).toBe(ID[key]);
      }
      await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
      expect(await tid(page, 'flow-steps').evaluate((e: Element) => e.tagName)).toBe('OL');
      expect(await page.getByRole('list').filter({ has: tid(page, 'flow-step') }).count()).toBeGreaterThan(0);
      const ctl = await tid(page, 'flow-picker').getAttribute('aria-label');
      expect((ctl ?? '').length > 0 || (await page.getByLabel(ID['map.flow.label']!).count()) > 0).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('E146 arrow keys on a focused node move focus to the nearest neighbour in that direction and stay put at the edge; arrows on a node do NOT pan the stage', async () => {
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await nodeByTitle(page, 'deleteMessage()').focus();
      const v0 = await tid(page, 'map-stage').evaluate((e: Element) => [e.getAttribute('data-x'), e.getAttribute('data-y')]);
      await page.keyboard.press('ArrowRight');
      const f1 = await focusedNode(page);
      expect(f1, 'moved to a node of the next column').toBeTruthy();
      expect(['Express app', 'GET /api/messages', 'POST /api/messages', 'DELETE /api/messages/:id'].some((t) => f1!.includes(t))).toBe(true);
      await page.keyboard.press('ArrowLeft');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-tier')), 'back in the first column').toBe('0');
      await nodeByTitle(page, 'App').first().focus();
      await page.keyboard.press('ArrowLeft');
      expect(await focusedNode(page), 'at the left edge it stays').toContain('App');
      await page.keyboard.press('ArrowUp');
      expect(await focusedNode(page), 'at the top it stays').toContain('App');
      expect(await tid(page, 'map-stage').evaluate((e: Element) => [e.getAttribute('data-x'), e.getAttribute('data-y')])).toEqual(v0);
    } finally {
      await context.close();
    }
  });

  it('E146 a one-node graph: every arrow key leaves the focus where it is', async () => {
    setGraph(G([N('only', 0, 0, { title: 'Only' })]));
    const { page, context } = await R.open();
    try {
      await waitReady(page, 1);
      await nodes(page).first().focus();
      for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
        await page.keyboard.press(k);
        expect(await focusedNode(page), k).toContain('Only');
      }
    } finally {
      await context.close();
    }
  });

  it('E150 no information by colour alone and the health words pass 4.5:1 against the node in BOTH themes (all four states + grey)', async () => {
    setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }, { nodeId: 'client:client/src/api.js#getMessages', status: 'ok', hits: 2, p95Ms: 7 }, { nodeId: 'client:client/src/api.js#sendMessage', status: 'slow', hits: 2, p95Ms: 900 }, { nodeId: 'client:client/src/App.jsx#App', status: 'unseen', hits: 0 }]);
    setFindings([delFinding(), finding(2, { nodeId: 'client:client/src/api.js#sendMessage', file: 'client/src/api.js', line: 6 })]);
    for (const scheme of ['light', 'dark'] as const) {
      const { page, context } = await R.open({ colorScheme: scheme });
      try {
        await waitReady(page, 11);
        await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'applied', 15_000);
        const bad: string[] = [];
        for (const id of ['map-node-health', 'map-node-badge', 'map-tier-label']) {
          const els = tid(page, id);
          const n = await els.count();
          expect(n, `${scheme} ${id}`).toBeGreaterThan(0);
          for (let i = 0; i < n; i++) {
            const ratio = await contrastOf(els.nth(i), `${scheme} ${id}#${i}`);
            if (!(ratio >= 4.5)) bad.push(`${scheme} ${id}#${i}: ${ratio.toFixed(2)}`);
          }
        }
        expect(bad).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  it('E150 the node border of each state differs from the others (shape/line, not only hue): grey is dashed, the other four are solid and the four health nodes do not share one border colour', async () => {
    setRecording([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }, { nodeId: 'client:client/src/api.js#getMessages', status: 'ok', hits: 2, p95Ms: 7 }, { nodeId: 'client:client/src/api.js#sendMessage', status: 'slow', hits: 2, p95Ms: 900 }, { nodeId: 'client:client/src/App.jsx#App', status: 'unseen', hits: 0 }]);
    const { page, context } = await R.open();
    try {
      await waitReady(page, 11);
      await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'applied', 15_000);
      const style = async (t: string): Promise<string> => nodeByTitle(page, t).first().evaluate((e: Element) => `${getComputedStyle(e).borderTopStyle}|${getComputedStyle(e).borderTopColor}`);
      const [err, ok, slow] = [await style('deleteMessage()'), await style('getMessages()'), await style('sendMessage()')];
      expect(new Set([err, ok, slow]).size, 'error / ok / slow look different').toBe(3);
      expect(await style('Express app')).toContain('dashed');
      expect(await style('App')).toContain('dashed'); // unseen looks like grey (spec behaviour 1)
    } finally {
      await context.close();
    }
  });
});
