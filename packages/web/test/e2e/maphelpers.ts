/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b browser-test helpers. THE DOM CONTRACT the tests read (pinned in 03-tests.md F-D1; the coder follows it, `data-testid` names and `data-*` values):
//   [map]                section with aria-label (role region); data-state = loading|ready|empty|error|toobig; data-orientation = horizontal|vertical (the one USED);
//                        data-layouts = how many times layout() has run (a counter, so "no relayout" is testable)
//   [map-message]        the text inside the map slot when data-state is not ready (data-kind = same word as data-state)
//   [map-stage]          the pannable, focusable (tabindex=0) box; data-x, data-y, data-k = the view (numbers)
//   [map-world]          the transformed content; data-width, data-height = the laid out size
//   [map-tier-label]     one per column (horizontal) or row (vertical), the tier name
//   [map-node]           a <button>: data-health = ok|slow|error|unseen|grey, data-tier, data-selected, data-dim = true|false, data-findings = count; aria-label = map.node.aria
//   [map-node-wrap]      wraps one node: the [map-node] button AND, when it has findings, a SEPARATE sibling <button data-testid=map-node-badge> (a button in a button is invalid HTML):
//                        the badge shows the count, data-source = rec|code (rec when any open finding on the node is rec), and a click focuses that node's first finding in the list (rec first)
//     [map-node-health]  inside [map-node]: the health word + an <svg> icon
//   [map-edge]           an svg <path>, data-dim;  [map-edge-label] chips, ONLY for the selected flow, text starts with the step number
//   [map-zoom-in] [map-zoom-out] [map-fit] [map-orient]   buttons (map-orient forces the OTHER orientation than the one used)
//   [flow-picker]        a <select> (first option = all flows, value ""), [flow-steps] an <ol> of [flow-step]
//   [node-panel]         the detail panel, [node-panel-finding] a button per finding on the node;  [map-status] role=status line;  [map-legend]
//   [finding-on-map]     the "lihat di peta" button in every finding card;  [map-skipped] the one line in the "Catatan" box
import { afterAll, beforeEach } from 'vitest';
import { newToken } from '../helpers.ts';
import { cleanBuild, count, finding, findingsResponse, launchBrowser, makeFake, newUiPage, session, tid, until } from './helpers.ts';
import type { FakeApi } from './helpers.ts';
import { F, G, N, S, graphBody, recordingBody } from '../map-helpers.ts';
import type { Health } from '../map-helpers.ts';

export { F, G, N, S, graphBody, recordingBody, finding, findingsResponse, session, tid, until, count };
export type { Health };

export async function openMapTools(page: any): Promise<void> {
  if (!(await tid(page, 'map-tools').isVisible())) await tid(page, 'map-tools-toggle').click();
}

export async function clickMapControl(page: any, id: 'map-zoom-in' | 'map-zoom-out' | 'map-fit' | 'map-orient'): Promise<void> {
  await openMapTools(page);
  await tid(page, id).click();
}

export const DEL = 'client:client/src/api.js#deleteMessage';
export const DEL_ROUTE = 'route:DELETE /api/messages/:id';
export const DEL_FLOW = 'request:DELETE /api/messages/:id';

/** collects every CSP violation of the page (E153, rule 9) */
export const CSP_WATCH = `
(() => {
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI), true);
  window.__pwned = undefined;
})();`;
/** time from the graph answer to the moment N nodes are in the DOM (E138) */
export const RENDER_TIMER = `
(() => {
  const orig = window.fetch.bind(window);
  window.__graphAt = []; window.__nodesAt = {};
  window.fetch = async (...a) => { const r = await orig(...a); try { if (String(a[0]).endsWith('/api/graph')) window.__graphAt.push(performance.now()); } catch {} return r; };
  new MutationObserver(() => { const n = document.querySelectorAll('[data-testid="map-node"]').length; if (n && !(n in window.__nodesAt)) window.__nodesAt[n] = performance.now(); }).observe(document, { subtree: true, childList: true });
})();`;

export interface Rig {
  browser: () => any;
  fake: () => FakeApi;
  token: string;
  open(o?: Parameters<typeof newUiPage>[1] & { wait?: boolean }): Promise<{ page: any; context: any; log: any }>;
}
/** the usual set-up of a browser test file against the fake API server (one build, one browser, a reset before every test) */
export function rig(): Rig {
  const TOKEN = newToken();
  let browser: any;
  let fake: FakeApi;
  let setup: Promise<void> | undefined;
  let missing = false;
  beforeEach(async () => {
    setup ??= (async () => {
      ({ fake } = await makeFake(TOKEN));
      browser = await launchBrowser();
    })();
    await setup;
    fake.reset();
    fake.requests.length = 0;
  }, 200_000);
  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await fake?.stop();
    await cleanBuild();
  });
  return {
    browser: () => browser,
    fake: () => fake,
    token: TOKEN,
    async open(o = {}) {
      const ui = await newUiPage(browser, { ...o, init: `${CSP_WATCH}\n${o.init ?? ''}` });
      await ui.page.goto(`${fake.origin}/#t=${TOKEN}`);
      if (o.wait !== false) {
        // after one miss (the feature is not there yet) the next opens only wait briefly, so a red run does not take a minute per test; one hit resets it
        try {
          await until(async () => (await tid(ui.page, 'map').count()) === 1, 'the map section is on the page (data-testid=map)', missing ? 1500 : 12_000);
          missing = false;
        } catch (e) {
          missing = true;
          await ui.context.close().catch(() => undefined);
          throw e;
        }
      }
      return ui;
    },
  };
}

export const view = async (page: any): Promise<{ x: number; y: number; k: number }> => {
  const s = tid(page, 'map-stage');
  return { x: Number(await s.getAttribute('data-x')), y: Number(await s.getAttribute('data-y')), k: Number(await s.getAttribute('data-k')) };
};
export const mapState = (page: any): Promise<string | null> => tid(page, 'map').getAttribute('data-state');
export const nodes = (page: any): any => tid(page, 'map-node');
/** a node by its FULL title (the `title` attribute is the title through `mark()`); plain test titles only, never hostile ones */
export const nodeByTitle = (page: any, title: string): any => page.locator(`[data-testid=map-node][title=${JSON.stringify(title)}]`);
/** the findings badge of the node with this exact title */
export const badgeOf = (page: any, title: string): any => page.locator('[data-testid=map-node-wrap]').filter({ has: nodeByTitle(page, title) }).getByTestId('map-node-badge');
export const waitReady = (page: any, n?: number): Promise<void> =>
  until(async () => (await mapState(page)) === 'ready' && (n === undefined || (await nodes(page).count()) === n), `the map is ready${n === undefined ? '' : ` with ${n} nodes`}`, 30_000).then(() => undefined);
export const status = async (page: any): Promise<string> => ((await tid(page, 'map-status').textContent()) ?? '').trim();
/** the title of the focused map node, or null */
export const focusedNode = (page: any): Promise<string | null> =>
  page.evaluate(() => {
    const a = document.activeElement as HTMLElement | null;
    return a && a.getAttribute('data-testid') === 'map-node' ? (a.textContent ?? '') : null;
  });
/** after the last relayout nothing changes for two animation frames: the layout counter is steady */
export async function layouts(page: any): Promise<number> {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return Number(await tid(page, 'map').getAttribute('data-layouts'));
}
