/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2 (A-M4.3b-12): the screenshots for the UX review plus the numbers behind them (the zoom `k` after "fit", the real on-screen
// size of the node text). It writes `m43b-ux-*.png` and `m43b-ux-measure.json` into ATLAS_SHOT_DIR (default: the temp folder `atlas-web-shots`).
// Asserts only what is not a matter of taste: the page never scrolls sideways, the whole map sits in the stage, controls are reachable.
// The taste findings (tiny text at k = 0.4, fit about 0.6 at 1280) are UX-n findings for the planner, not asserted here.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mkdirp } from './helpers.ts';
import { DEL, DEL_FLOW, DEL_ROUTE, F, G, N, S, finding, findingsResponse, graphBody, nodeByTitle, recordingBody, rig, tid, until, waitReady } from './maphelpers.ts';
import { KINDS } from '../map-helpers.ts';

const R = rig();
const OUT = process.env['ATLAS_SHOT_DIR'] ?? join(tmpdir(), 'atlas-web-shots');
const measures: Record<string, unknown> = {};

/** 60 nodes in 3 tiers (0, 2, 4) with six flows that walk tier 0 -> 2 -> 4 and back (replies), some steps to a node that does not exist */
function gen60(): any {
  const nodes: any[] = [];
  for (let i = 0; i < 60; i++) {
    const tier = i < 24 ? 0 : i < 48 ? 2 : 4;
    nodes.push(N(`n${i}`, tier, i, { title: `${['screen', 'service', 'queue', 'table'][tier / 2]}${i}()`, kind: KINDS[i % KINDS.length], file: `src/f${i}.js:${i + 1}` }));
  }
  const flows = Array.from({ length: 6 }, (_, f) =>
    F(`flow${f}`, `flow number ${f}`, [S(`n${f * 3}`, `n${24 + f * 3}`, 'call'), S(`n${24 + f * 3}`, `n${48 + f * 2}`, 'query'), S(`n${48 + f * 2}`, `n${24 + f * 3}`, 'rows', true), S(`n${24 + f * 3}`, `n${f * 3}`, 'ok', true), S(`n${f * 3}`, `n${f * 3 + 1}`, 'next'), S(`n${f * 3 + 1}`, 'ghost', 'lost')]),
  );
  return G(nodes, flows);
}

const measure = async (page: any): Promise<Record<string, unknown>> =>
  page.evaluate(() => {
    const st = document.querySelector('[data-testid=map-stage]') as HTMLElement;
    const sr = st.getBoundingClientRect();
    const n = document.querySelector('[data-testid=map-node]') as HTMLElement;
    const title = n.querySelector('.mn-title') as HTMLElement;
    const health = n.querySelector('.mn-health') as HTMLElement;
    const k = Number(st.getAttribute('data-k'));
    const nr = n.getBoundingClientRect();
    const w = (document.querySelector('[data-testid=map-world]') as HTMLElement).getBoundingClientRect();
    return {
      k,
      viewport: [window.innerWidth, window.innerHeight],
      stage: [Math.round(sr.width), Math.round(sr.height)],
      nodeBoxPx: [Math.round(nr.width), Math.round(nr.height)],
      titleCssPx: parseFloat(getComputedStyle(title).fontSize),
      titleOnScreenPx: Math.round(parseFloat(getComputedStyle(title).fontSize) * k * 10) / 10,
      healthOnScreenPx: Math.round(parseFloat(getComputedStyle(health).fontSize) * k * 10) / 10,
      worldOnScreen: [Math.round(w.width), Math.round(w.height)],
      worldInsideStage: w.left >= sr.left - 1 && w.right <= sr.right + 1 && (w.top >= sr.top - 1 && w.bottom <= sr.bottom + 1 || document.querySelector('[data-testid=map]')!.getAttribute('data-orientation') === 'vertical'), // A-M4.3b-16: vertical fit is width only, the user pans down
      pageScrollsSideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      mapTopPx: Math.round(sr.top + window.scrollY),
    };
  });

describe('A-M4.3b-12 UX screenshots', () => {
  for (const [w, h] of [[1280, 900], [360, 740]] as const) {
    for (const scheme of ['light', 'dark'] as const) {
      it(`${w} px ${scheme}: the team-chat graph with health, findings, a picked flow and a selected node`, async () => {
        R.fake().replies['GET /api/recording'] = {
          status: 200,
          body: recordingBody([
            { nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 },
            { nodeId: 'client:client/src/api.js#getMessages', status: 'ok', hits: 2, p95Ms: 7 },
            { nodeId: 'client:client/src/api.js#sendMessage', status: 'slow', hits: 2, p95Ms: 900 },
            { nodeId: 'client:client/src/App.jsx#App', status: 'unseen', hits: 0 },
          ]),
        };
        R.fake().replies['GET /api/findings'] = {
          status: 200,
          body: findingsResponse([
            finding(1, { file: 'client/src/api.js', line: 18, nodeId: DEL, routeNodeId: DEL_ROUTE, flowId: DEL_FLOW, source: 'rec', severity: 'high', confidence: 'high' }),
            finding(2, { nodeId: 'client:client/src/api.js#sendMessage', file: 'client/src/api.js', line: 6 }),
          ]),
        };
        await mkdirp(OUT);
        const { page, context } = await R.open({ viewport: { width: w, height: h }, colorScheme: scheme });
        try {
          await waitReady(page, 11);
          await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'health applied', 15_000);
          const m1 = await measure(page);
          measures[`team-chat ${w} ${scheme} fit`] = m1;
          await page.screenshot({ path: join(OUT, `m43b-ux-${w}-${scheme}-1-fit.png`), fullPage: false });
          await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
          await until(async () => (await tid(page, 'flow-step').count()) > 0, 'steps', 10_000);
          await nodeByTitle(page, 'deleteMessage()').click();
          await tid(page, 'node-panel').scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(OUT, `m43b-ux-${w}-${scheme}-2-flow-panel.png`), fullPage: true });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways page scroll').toBe(true);
          expect(m1['worldInsideStage'], 'the whole map fits in the stage after "fit" (vertical: the width)').toBe(true);
        } finally {
          await context.close();
        }
      });
    }
  }

  for (const [w, h, scheme] of [[1280, 900, 'light'], [360, 740, 'dark'], [1280, 900, 'dark']] as const) {
    it(`${w} px ${scheme}: a generated graph with 60 nodes (3 tiers, 6 flows, replies and missing nodes)`, async () => {
      R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(gen60()) };
      R.fake().replies['GET /api/recording'] = { status: 200, body: recordingBody([{ nodeId: 'n3', status: 'error', hits: 2, p95Ms: 9 }, { nodeId: 'n30', status: 'slow', hits: 4, p95Ms: 800 }, { nodeId: 'n50', status: 'ok', hits: 9, p95Ms: 3 }]) };
      R.fake().replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1, { nodeId: 'n3', file: 'src/f3.js', line: 4, source: 'rec', severity: 'high', confidence: 'high' }), finding(2, { nodeId: 'n30', file: 'src/f30.js', line: 31 })]) };
      await mkdirp(OUT);
      const { page, context } = await R.open({ viewport: { width: w, height: h }, colorScheme: scheme });
      try {
        await waitReady(page, 60);
        const m1 = await measure(page);
        measures[`gen60 ${w} ${scheme} fit`] = m1;
        await page.screenshot({ path: join(OUT, `m43b-ux-gen60-${w}-${scheme}-1-fit.png`), fullPage: false });
        await tid(page, 'flow-picker').selectOption({ label: 'flow number 2' });
        await until(async () => (await tid(page, 'flow-step').count()) === 6, '6 steps', 10_000);
        await page.screenshot({ path: join(OUT, `m43b-ux-gen60-${w}-${scheme}-2-flow.png`), fullPage: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      } finally {
        await context.close();
      }
    });
  }

  it('writes the measurements', async () => {
    await mkdirp(OUT);
    writeFileSync(join(OUT, 'm43b-ux-measure.json'), JSON.stringify(measures, null, 2));
    expect(Object.keys(measures).length).toBeGreaterThan(0);
  });
});
