/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3c u23 (spec 5.3 + 5.3a, cases C8-C14 for "Alur yang direkam"): the flow rows, their steps and browser errors, the honest line, "Tampilkan di peta" and the "Aksi berhasil" card,
// in a REAL headless Chromium. AC1 a made-up `RuntimeRecording` against the fake API server; AC2 "Tampilkan di peta" = the same highlight as the map's flow picker (C11), 360 px closes
// the panel; AC3 C9 / C10 / C8; AC4 the real server + the real recorder on a copy of fixtures/team-chat (the tab must match `GET /api/recording`); C12 / C13 / C14; empty + loading + error.
// Waiting rule (u21 r8, u22): never assert "there is no X" right after the page opens. Each test waits until the page has READ the answer of `GET /api/recording` (`window.__recRead`)
// and until the tab shows the data; only then does it look at rows. No retries, no longer timeouts, no skipped case.
import { readFileSync } from 'node:fs';
import { cp, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAtlasServer } from '../../../server/src/index.ts';
import { FIXTURES, RECORDER_MODULES, call, cleanupAfterAll, json, tmp } from '../../../server/test/helpers.ts';
import { WEB, deferred } from '../helpers.ts';
import { formatDuration } from '../../src/state/testsView.ts';
import { buildDist, cleanBuild, consoleProblems, contrastOf, errorReply, launchBrowser, newUiPage, openPanel, openResultTab } from './helpers.ts';
import { CSP_WATCH, G, N, graphBody, recordingBody, rig, tid, until, waitReady } from './maphelpers.ts';
import { browserRenderBudgetMs } from './e113-budget.ts';

cleanupAfterAll();
const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const D = { id: dict('id'), en: dict('en'), es: dict('es') } as const;
const R = rig();

// ---------------------------------------------------------------- made-up recordings (they go through the strict schema: the page parses every answer too)
const GET_MSG = 'client:client/src/api.js#getMessages';
const DEL_FN = 'client:client/src/api.js#deleteMessage';
const ROUTE_GET = 'route:GET /api/messages';
const ROUTE_DEL = 'route:DELETE /api/messages/:id';
const F_GET = 'request:GET /api/messages';
const F_DEL = 'request:DELETE /api/messages/:id';
const F_POST = 'request:POST /api/messages';
type Step = { from: string; to: string; label: string; durationMs: number; status: 'ok' | 'error'; httpStatus?: number; link: 'trace' | 'time' };
const step = (over: Partial<Step> = {}): Step => ({ from: GET_MSG, to: ROUTE_GET, label: 'GET /api/messages', durationMs: 3, status: 'ok', link: 'trace', ...over });
const act = (id: string, label: string, kind: 'click' | 'submit' | 'navigate' | 'load' = 'click'): any => ({ id, kind, label, selector: id === 'a0' ? '' : `role=button[name="${label}"] >> nth=0` });
const flw = (actionId: string, flowId: string | null, steps: Step[], clientErrors: any[] = []): any => ({ actionId, flowId, steps, clientErrors });
const recBody = (actions: any[], flows: any[], over: Record<string, unknown> = {}): any => recordingBody([], { actions, flows, ...over });

/**
 * AC1: five rows in the order of the ACTIONS (the flows are listed in another order); a1 ok (7 ms), a2 bad (an error step + 2 browser errors, 15 ms), a3 ok with no map flow (20 ms),
 * a4 neutral (no step) naming a flow the graph does not have, and a flow of an action that is not in `actions` ("a9", ok, last). 3 of 5 are ok.
 */
const mixedActions = (): any[] => [act('a1', 'Muat pesan', 'navigate'), act('a2', 'Hapus pesan'), act('a3', 'Kirim pesan', 'submit'), act('a4', 'Klik kosong')];
const mixedFlows = (): any[] => [
  flw('a3', null, [step({ label: 'POST /api/messages', durationMs: 20 })]),
  flw('a9', F_POST, [step({ label: 'orphan step', durationMs: 1 })]),
  flw('a2', F_DEL, [step({ from: DEL_FN, to: ROUTE_DEL, label: 'DELETE /api/messages/:id', durationMs: 5, httpStatus: 204 }), step({ from: ROUTE_DEL, to: 'db:sqlite#messages', label: 'delete row', durationMs: 10, status: 'error', httpStatus: 500, link: 'time' })], [
    { message: 'TypeError: x is undefined', file: 'client/src/api.js', line: 15 },
    { message: 'a message with no place' },
  ]),
  flw('a4', 'request:GONE', []),
  flw('a1', F_GET, [step({ durationMs: 3, httpStatus: 200 }), step({ from: ROUTE_GET, to: 'db:sqlite#messages', label: 'select rows', durationMs: 4, link: 'time' })]),
];
const mixed = (over: Record<string, unknown> = {}): any => recBody(mixedActions(), mixedFlows(), { browserSandbox: true, ...over });
const HONEST_ALL = { browserSandbox: false, truncated: true, guardNotCovered: ['WebSocket', 'EventSource'], diagnostics: [{ code: 'action.failed', severity: 'warn', args: ['a2', 'timeout'] }] };

// ---------------------------------------------------------------- opening the tab with a recording (or without)
/** counts the `GET /api/recording` answers whose body the page has finished reading */
const COUNT_REC_READ = `(() => {
  window.__recRead = 0;
  const f = window.fetch.bind(window);
  window.fetch = async (...a) => {
    const r = await f(...a);
    if (String(a[0]).includes('/api/recording')) r.clone().text().then(() => { window.__recRead++; }, () => undefined);
    return r;
  };
})();`;
const recReply = (body: unknown): { status: number; body: unknown } => ({ status: 200, body });
/** a finished `record` job: the store then asks for `GET /api/recording` again */
const finishRecordJob = (): void => R.fake().push('job', { jobId: 'j-rec', kind: 'record', status: 'done', step: null });

async function open(o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  const streams = R.fake().count('GET', '/api/events');
  const ui = await R.open({ viewport: { width: 1280, height: 900 }, ...o, init: `${COUNT_REC_READ}\n${o.init ?? ''}`, wait: true });
  await until(async () => R.fake().count('GET', '/api/events') > streams, 'the page listens to the job events (an event sent earlier would be lost)');
  return ui;
}
const untilRead = (page: any, n: number, what: string): Promise<unknown> => until(async () => ((await page.evaluate(() => (window as any).__recRead)) as number) >= n, `the page has read ${what} (answer number ${n} of GET /api/recording)`);
/** the server already has the recording when the page opens (the load path); the tab is open and shows the flows */
async function loadRec(body: any, o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  R.fake().replies['GET /api/recording'] = recReply(body);
  const ui = await open(o);
  await untilRead(ui.page, 1, 'the answer at load');
  await openResultTab(ui.page, 'tests');
  await tid(ui.page, 'flows-body').waitFor({ state: 'visible', timeout: 20_000 });
  return ui;
}
/** the page loads with no recording (404 at load), then a `record` job ends and the server has `body` (the job path) */
async function showRec(body: any, o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  const ui = await open(o);
  await untilRead(ui.page, 1, 'the 404 at load');
  R.fake().replies['GET /api/recording'] = recReply(body);
  await openResultTab(ui.page, 'tests');
  finishRecordJob();
  await untilRead(ui.page, 2, 'the answer after the job');
  await tid(ui.page, 'flows-body').waitFor({ state: 'visible', timeout: 20_000 });
  return ui;
}
const texts = (page: any, id: string): Promise<string[]> => tid(page, id).evaluateAll((els: Element[]) => els.map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()));
const one = async (page: any, id: string): Promise<string> => ((await tid(page, id).first().textContent()) ?? '').replace(/\s+/g, ' ').trim();
const quiet = (log: any, allow: string[] = []): void => {
  expect(consoleProblems(log, allow)).toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(log.dialogs).toEqual([]);
};
const csp = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__csp);
const toggleOf = (page: any, i: number): any => tid(page, 'flow-row').nth(i).getByTestId('flow-toggle');
const labels = (page: any): Promise<string[]> => texts(page, 'flow-label');
/** what `Safe` shows for a string: every bidi control is written out as a visible mark and the raw character stays only inside its own <bdi> */
const safeText = (v: string): string => v.replace(/[‪-‮⁦-⁩‎‏؜]/g, (c) => `‹U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}›${c}`);
/** the three cards as [label, value] pairs (the Test tab needs a run for the cards to exist) */
const nums = (page: any): Promise<string[][]> => tid(page, 'tests-nums').locator('> div').evaluateAll((els: Element[]) => els.map((e) => [(e.querySelector('dt')?.textContent ?? '').trim(), (e.querySelector('dd')?.textContent ?? '').trim()]));

// a TestRun for the cases that need the number cards (they only exist with a test result)
const okRun = (): any => ({
  schemaVersion: 1,
  runner: 'vitest',
  isolation: 'none',
  limits: { timeoutMs: 120_000, maxOutputBytes: 1_048_576, cpuEnforced: false, memoryEnforced: false },
  exitCode: 0,
  timedOut: false,
  truncated: false,
  durationMs: 100,
  totals: { files: 1, tests: 1, pass: 1, flaky: 0, fail: 0, skipped: 0, todo: 0 },
  files: [{ file: 'a.test.ts', status: 'passed' }],
  tests: [{ id: 'a.test.ts::ok', file: 'a.test.ts', fullName: 'ok', ancestors: [], title: 'ok', status: 'pass', attempts: [] }],
  diagnostics: [],
});

// ================================================================ AC1: made-up recording
describe('AC1: a made-up recording -> rows, status, ms, steps, browser errors, honest line (spec 5.3 + 5.3a)', () => {
  it('rows follow the order of the actions, an unknown action id is kept at the end; status icon + words for readers, label, kind, total ms in the page language', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      expect(await labels(page), 'precondition: five rows; the flow of the unknown action "a9" is labelled with its id and comes last').toEqual(['Muat pesan', 'Hapus pesan', 'Kirim pesan', 'Klik kosong', 'a9']);
      expect(await tid(page, 'flow-row').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-status')))).toEqual(['ok', 'bad', 'ok', 'neutral', 'ok']);
      expect(await texts(page, 'flow-status'), 'status as words for a screen reader').toEqual(['ok', 'bad', 'ok', 'neutral', 'ok'].map((k) => D.id[`ui.flows.status.${k}`]));
      expect(await texts(page, 'flow-kind')).toEqual([D.id['ui.flows.kind.navigate'], D.id['ui.flows.kind.click'], D.id['ui.flows.kind.submit'], D.id['ui.flows.kind.click']]);
      expect(await tid(page, 'flow-kind').count(), 'the row of an unknown action has no kind').toBe(4);
      expect(await texts(page, 'flow-ms')).toEqual(['7 ms', '15 ms', '20 ms', '0 ms', '1 ms']);
      expect(await tid(page, 'flow-icon').locator('svg').count(), 'one icon per row').toBe(5);
      expect(await tid(page, 'flow-body').count(), 'every row starts closed').toBe(0);
      expect(await tid(page, 'flowrec-step').count()).toBe(0);
      for (let i = 0; i < 5; i++) expect(await toggleOf(page, i).getAttribute('aria-expanded')).toBe('false');
      quiet(log);
      expect(await csp(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('the map button: only where the flow is in the graph; a row with no map flow, or a flow the graph does not have, says why instead (C9)', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      const per: any[] = await tid(page, 'flow-row').evaluateAll((els: Element[]) =>
        els.map((e) => ({ map: e.getAttribute('data-map'), show: e.querySelector('[data-testid=flow-show]')?.textContent?.trim() ?? null, why: e.querySelector('[data-testid=flow-nomap]')?.textContent?.trim() ?? null })),
      );
      expect(per.map((p) => p.map)).toEqual(['yes', 'yes', 'noFlow', 'notInGraph', 'yes']);
      expect(per.map((p) => p.show)).toEqual([D.id['ui.flows.show'], D.id['ui.flows.show'], null, null, D.id['ui.flows.show']]);
      expect(per.map((p) => p.why)).toEqual([null, null, D.id['ui.flows.nomap.noFlow'], D.id['ui.flows.nomap.notInGraph'], null]);
      // the rows without a button still open
      await toggleOf(page, 2).click();
      expect(await tid(page, 'flowrec-step').count()).toBe(1);
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('an open row: the steps in order (from -> to by node title when known, label, ms, status, HTTP status, how the link was made), then the browser errors (message, file:line)', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      await toggleOf(page, 1).click();
      expect(await toggleOf(page, 1).getAttribute('aria-expanded')).toBe('true');
      const controls = await toggleOf(page, 1).getAttribute('aria-controls');
      expect(controls, 'aria-controls names the body that is on the page').not.toBeNull();
      expect(await page.evaluate((id: string) => document.getElementById(id)?.getAttribute('data-testid'), controls!)).toBe('flow-body');
      const steps = await tid(page, 'flowrec-step').evaluateAll((els: Element[]) =>
        els.map((e) => {
          const g = (id: string): string | null => e.querySelector(`[data-testid=${id}]`)?.textContent?.trim() ?? null;
          return { from: g('flowrec-step-from'), to: g('flowrec-step-to'), label: g('flowrec-step-label'), ms: g('flowrec-step-ms'), status: g('flowrec-step-status'), http: g('flowrec-step-http'), link: g('flowrec-step-link'), raw: e.getAttribute('data-status') + '/' + e.getAttribute('data-link') };
        }),
      );
      expect(steps, 'the node titles of the graph (the database node is called "messages")').toEqual([
        { from: 'deleteMessage()', to: 'DELETE /api/messages/:id', label: 'DELETE /api/messages/:id', ms: '5 ms', status: D.id['ui.flows.step.ok'], http: D.id['ui.flows.step.http']!.replace('{0}', '204'), link: D.id['ui.flows.link.trace'], raw: 'ok/trace' },
        { from: 'DELETE /api/messages/:id', to: 'messages', label: 'delete row', ms: '10 ms', status: D.id['ui.flows.step.error'], http: D.id['ui.flows.step.http']!.replace('{0}', '500'), link: D.id['ui.flows.link.time'], raw: 'error/time' },
      ]);
      expect(await tid(page, 'flowrec-steps').evaluate((e: Element) => e.tagName), 'a real ordered list').toBe('OL');
      expect(await texts(page, 'flow-error-message')).toEqual(['TypeError: x is undefined', 'a message with no place']);
      expect(await texts(page, 'flow-error-where'), 'file:line only when the error has them').toEqual(['client/src/api.js:15']);
      // opening is per row: another row opens next to it, and a second click closes
      await toggleOf(page, 0).click();
      expect(await tid(page, 'flow-body').count()).toBe(2);
      await toggleOf(page, 1).click();
      expect(await toggleOf(page, 1).getAttribute('aria-expanded')).toBe('false');
      expect(await tid(page, 'flow-body').count()).toBe(1);
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('the honest line above the list: no isolation, network and guard best-effort, guard count, browser sandbox off, recording cut short; the diagnostic goes through the dictionary', async () => {
    const a = await loadRec(mixed(HONEST_ALL), { locale: 'id-ID' });
    try {
      expect(await texts(a.page, 'flows-honest-item')).toEqual([
        D.id['ui.flows.honest.isolation'],
        D.id['ui.flows.honest.network'],
        D.id['ui.flows.honest.guard.some']!.replace('{0}', '2'),
        D.id['ui.flows.honest.sandbox'],
        D.id['ui.flows.honest.truncated'],
      ]);
      expect(await texts(a.page, 'flows-diagnostic')).toEqual([D.id['code.action.failed']]);
      // the line is above the list
      expect(await a.page.evaluate(() => { const h = document.querySelector('[data-testid=flows-honest]')!; const l = document.querySelector('[data-testid=flows-list]')!; return !!(h.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING); })).toBe(true);
    } finally {
      await a.context.close();
    }
    const b = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      expect(await texts(b.page, 'flows-honest-item'), 'a clean recording still says it had no isolation and only best-effort guards').toEqual([D.id['ui.flows.honest.isolation'], D.id['ui.flows.honest.network'], D.id['ui.flows.honest.guard']]);
      expect(await tid(b.page, 'flows-diagnostics').count()).toBe(0);
    } finally {
      await b.context.close();
    }
  });
  it('"Aksi berhasil" = rows that are ok / rows (3 / 5 here): the text of the card, data-pass / data-of, after the job path and after a reload; the order of the data does not matter', async () => {
    R.fake().replies['GET /api/tests'] = { status: 200, body: { apiVersion: 1, tests: okRun() } };
    const { page, context } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      expect(await nums(page)).toEqual([[D.id['ui.tests.num.pass'], '1 / 1'], [D.id['ui.tests.num.actions'], '3 / 5'], [D.id['ui.tests.num.duration'], '100 ms']]);
      expect(await tid(page, 'tests-num-actions').getAttribute('data-pass')).toBe('3');
      expect(await tid(page, 'tests-num-actions').getAttribute('data-of')).toBe('5');
      await page.reload();
      await untilRead(page, 1, 'the answer at load after the reload');
      await openResultTab(page, 'tests');
      await tid(page, 'flows-body').waitFor({ state: 'visible', timeout: 20_000 });
      expect(await one(page, 'tests-num-actions')).toBe('3 / 5');
    } finally {
      await context.close();
    }
    // the same recording with the actions and the flows in the reverse order: the rows come in the other order, the verdicts and the number do not change
    const rev = await loadRec(recBody([...mixedActions()].reverse(), [...mixedFlows()].reverse()), { locale: 'id-ID' });
    try {
      expect(await labels(rev.page)).toEqual(['Klik kosong', 'Kirim pesan', 'Hapus pesan', 'Muat pesan', 'a9']);
      expect(await rev.page.locator('[data-testid=flow-row]').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-status')))).toEqual(['neutral', 'ok', 'bad', 'ok', 'ok']);
      expect(await one(rev.page, 'tests-num-actions')).toBe('3 / 5');
    } finally {
      await rev.context.close();
    }
  });
  it('the strict verdict: a flow with no step and no error is neutral, a flow with a client error and ok steps is bad, an error step in the middle is bad; 0 flows = "0 / 0", not green', async () => {
    R.fake().replies['GET /api/tests'] = { status: 200, body: { apiVersion: 1, tests: okRun() } };
    const a = await loadRec(
      recBody(
        [act('a1', 'One'), act('a2', 'Two'), act('a3', 'Three')],
        [flw('a1', null, []), flw('a2', null, [step(), step()], [{ message: 'late error' }]), flw('a3', null, [step(), step({ status: 'error' }), step()])],
      ),
      { locale: 'id-ID' },
    );
    try {
      expect(await a.page.locator('[data-testid=flow-row]').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-status')))).toEqual(['neutral', 'bad', 'bad']);
      expect(await one(a.page, 'tests-num-actions')).toBe('0 / 3');
    } finally {
      await a.context.close();
    }
    const b = await loadRec(recBody([act('a1', 'One')], []), { locale: 'id-ID' });
    try {
      expect(await tid(b.page, 'flow-row').count()).toBe(0);
      expect(await one(b.page, 'flows-none')).toBe(D.id['ui.flows.none']);
      expect(await one(b.page, 'tests-num-actions')).toBe('0 / 0');
      expect(await tid(b.page, 'tests-num-actions').getAttribute('data-of')).toBe('0');
      // the honest line is still there
      expect((await texts(b.page, 'flows-honest-item')).length).toBeGreaterThan(0);
    } finally {
      await b.context.close();
    }
  });
  it('the Test tab shows the recording without a test run, and the test run without a recording (the card says "–")', async () => {
    const a = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      expect(await tid(a.page, 'tests-empty').count(), 'no test run yet').toBe(1);
      expect(await tid(a.page, 'flow-row').count(), 'the flows show anyway').toBe(5);
    } finally {
      await a.context.close();
    }
    R.fake().replies['GET /api/recording'] = errorReply(404, 'not.ready'); // the second page has no recording
    R.fake().replies['GET /api/tests'] = { status: 200, body: { apiVersion: 1, tests: okRun() } };
    const b = await open({ locale: 'id-ID' });
    try {
      await untilRead(b.page, 1, 'the 404 at load');
      await openResultTab(b.page, 'tests');
      await tid(b.page, 'tests-body').waitFor({ state: 'visible', timeout: 20_000 });
      await tid(b.page, 'flows-empty').waitFor({ state: 'visible', timeout: 20_000 });
      expect(await one(b.page, 'tests-num-actions')).toBe('–');
    } finally {
      await b.context.close();
    }
  });
});

// ================================================================ AC2 + C11: "Tampilkan di peta"
/** what the map shows for the chosen flow: the option the picker has, which nodes are dimmed, the edges' dim flags, the steps the map lists */
const highlight = (page: any): Promise<any> =>
  page.evaluate(() => {
    const sel = document.querySelector('[data-testid=flow-picker]') as HTMLSelectElement;
    return {
      picker: sel.selectedOptions[0]?.textContent ?? null,
      dim: [...document.querySelectorAll('[data-testid=map-node]')].map((n) => n.getAttribute('data-dim')).join(','),
      edges: [...document.querySelectorAll('[data-testid=map-edge]')].map((e) => e.getAttribute('data-dim')).join(','),
      steps: document.querySelectorAll('[data-testid=flow-step]').length,
      chips: document.querySelectorAll('[data-testid=map-edge-label]').length,
    };
  });
describe('AC2 + C11: "Tampilkan di peta" selects the same flow as the picker on the map', () => {
  it('the button gives the same highlight as choosing that flow in the map picker, for every flow with a button; one highlight at a time', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      await waitReady(page, 11);
      const all = await highlight(page);
      expect(all.picker, 'precondition: all flows are shown first').toBe(D.id['map.flow.all']);
      const want: Record<number, string> = { 0: 'GET /api/messages', 1: 'DELETE /api/messages/:id', 4: 'POST /api/messages' };
      const seen: string[] = [];
      for (const [i, name] of Object.entries(want)) {
        await tid(page, 'flow-row').nth(Number(i)).getByTestId('flow-show').click();
        await until(async () => (await highlight(page)).picker === name, `the map picker shows ${name}`);
        const viaButton = await highlight(page);
        expect(viaButton.steps, `${name}: the map lists the steps of the flow`).toBeGreaterThan(0);
        expect(viaButton.dim, `${name}: part of the map is dimmed`).toContain('true');
        // back to all, then the same flow through the picker
        await tid(page, 'flow-picker').selectOption({ label: D.id['map.flow.all']! });
        await until(async () => (await highlight(page)).picker === D.id['map.flow.all'], 'all flows again');
        await tid(page, 'flow-picker').selectOption({ label: name });
        await until(async () => (await highlight(page)).picker === name, `the picker chose ${name}`);
        const viaPicker = await highlight(page);
        expect(viaButton, `${name}: the same highlight`).toEqual(viaPicker);
        seen.push(JSON.stringify(viaButton));
      }
      expect(new Set(seen).size, 'three different flows, three different highlights (the check is not vacuous)').toBe(3);
      // a second click on another row replaces the first: one highlight
      await tid(page, 'flow-row').nth(0).getByTestId('flow-show').click();
      await until(async () => (await highlight(page)).picker === 'GET /api/messages', 'GET flow');
      await tid(page, 'flow-row').nth(1).getByTestId('flow-show').click();
      await until(async () => (await highlight(page)).picker === 'DELETE /api/messages/:id', 'DELETE flow replaces it');
      expect(JSON.parse(seen[1]!)).toEqual(await highlight(page));
      // the Results panel stays open at 1280 px
      expect(await tid(page, 'panel-result').getAttribute('data-open')).toBe('true');
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('360 px: the button closes the panel so the map is visible, and the picker shows that flow', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID', viewport: { width: 360, height: 740 } });
    try {
      expect(await tid(page, 'panel-result').getAttribute('data-open'), 'precondition: the panel covers the map').toBe('true');
      await tid(page, 'flow-row').nth(1).getByTestId('flow-show').click();
      await tid(page, 'panel-result').waitFor({ state: 'hidden', timeout: 10_000 });
      expect(await tid(page, 'panel-result').getAttribute('data-open')).toBe('false');
      expect(await tid(page, 'map').isVisible(), 'the map is reachable').toBe(true);
      await until(async () => (await highlight(page)).picker === 'DELETE /api/messages/:id', 'the picker shows the flow');
      expect(await tid(page, 'flow-picker').isVisible()).toBe(true);
      expect((await highlight(page)).steps).toBeGreaterThan(0);
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

// 5.3b (reviewer r1 B1, IF-7): a click on a row that OPENS it also selects the flow on the map (when the graph has it); the panel stays open; closing the row keeps the selection;
// a flow the graph does not have only opens. The button "Tampilkan di peta" stays a separate control (above).
describe('5.3b: a click on a row opens the steps AND highlights the flow on the map', () => {
  const ALL = D.id['map.flow.all'];
  it('1280 px: opening = open + the same highlight as the map picker, the panel stays open; closing keeps the highlight; a flow the graph lacks only opens; the button does not open the row', async () => {
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      await waitReady(page, 11);
      expect((await highlight(page)).picker, 'precondition: all flows are shown first').toBe(ALL);
      // row 0 = GET flow (in the graph): opens and highlights
      await toggleOf(page, 0).click();
      expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('true');
      expect(await tid(page, 'flowrec-step').count(), 'the steps are shown').toBe(2);
      await until(async () => (await highlight(page)).picker === 'GET /api/messages', 'the map picker shows the flow of the opened row');
      const viaRow = await highlight(page);
      expect(viaRow.dim, 'part of the map is dimmed').toContain('true');
      expect(await tid(page, 'panel-result').getAttribute('data-open'), 'the panel stays open').toBe('true');
      // the same highlight as choosing that flow in the picker
      await tid(page, 'flow-picker').selectOption({ label: ALL! });
      await until(async () => (await highlight(page)).picker === ALL, 'all flows again');
      await tid(page, 'flow-picker').selectOption({ label: 'GET /api/messages' });
      await until(async () => (await highlight(page)).picker === 'GET /api/messages', 'the picker chose the GET flow');
      expect(await highlight(page)).toEqual(viaRow);
      // closing the row does not change the selection
      await toggleOf(page, 0).click();
      expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('false');
      expect(await highlight(page), 'closing keeps the highlight').toEqual(viaRow);
      // rows whose flow the map cannot show (no flow id, a flow the graph does not have) only open; the selection stays the GET flow
      for (const i of [2, 3]) {
        await toggleOf(page, i).click();
        expect(await toggleOf(page, i).getAttribute('aria-expanded'), `row ${i} opens`).toBe('true');
        expect(await highlight(page), `row ${i}: the selection did not change`).toEqual(viaRow);
      }
      // Open two mapped rows and close the one whose flow is no longer selected.
      await toggleOf(page, 0).click();
      expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('true');
      await toggleOf(page, 1).click();
      await until(async () => (await highlight(page)).picker === 'DELETE /api/messages/:id', 'the DELETE row selects its flow');
      const del = await highlight(page);
      expect(del).not.toEqual(viaRow);
      await toggleOf(page, 0).click();
      expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('false');
      expect(await toggleOf(page, 1).getAttribute('aria-expanded')).toBe('true');
      expect(await highlight(page), 'closing the GET row keeps the DELETE highlight').toEqual(del);
      await toggleOf(page, 1).click();
      expect(await highlight(page)).toEqual(del);
      // the button is its own control: it selects, and does not open or close the row
      await tid(page, 'flow-row').nth(4).getByTestId('flow-show').click();
      await until(async () => (await highlight(page)).picker === 'POST /api/messages', 'the button selected the orphan row flow');
      expect(await toggleOf(page, 4).getAttribute('aria-expanded'), 'the button does not open the row').toBe('false');
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('360 px: opening a row highlights the flow and keeps the panel open (it covers the map); the button still closes it', async () => {
    const { page, context } = await loadRec(mixed(), { locale: 'id-ID', viewport: { width: 360, height: 740 } });
    try {
      expect(await tid(page, 'panel-result').getAttribute('data-open'), 'precondition: the panel covers the map').toBe('true');
      await toggleOf(page, 1).click();
      expect(await toggleOf(page, 1).getAttribute('aria-expanded')).toBe('true');
      await until(async () => (await highlight(page)).picker === 'DELETE /api/messages/:id', 'the picker holds the flow of the opened row');
      expect(await tid(page, 'panel-result').getAttribute('data-open'), 'the panel is NOT closed by a row click').toBe('true');
      expect(await tid(page, 'panel-result').isVisible()).toBe(true);
      await tid(page, 'flow-row').nth(0).getByTestId('flow-show').click();
      await tid(page, 'panel-result').waitFor({ state: 'hidden', timeout: 10_000 });
      await until(async () => (await highlight(page)).picker === 'GET /api/messages', 'the button selected the GET flow');
    } finally {
      await context.close();
    }
  });
});

// ================================================================ AC3: C9, C10, C8
describe('C9: no button for a flow the map cannot show', () => {
  it('a graph with no flows: every row has the reason and no button; the rows still open; no error, no console line', async () => {
    R.fake().replies['GET /api/graph'] = { status: 200, body: graphBody(G([N(GET_MSG, 0, 0, { title: 'getMessages()' }), N(ROUTE_GET, 1, 0, { title: 'GET /api/messages', kind: 'gateway' })], [])) };
    const { page, context, log } = await loadRec(mixed(), { locale: 'id-ID' });
    try {
      expect(await tid(page, 'flow-row').count()).toBe(5);
      expect(await tid(page, 'flow-show').count()).toBe(0);
      expect(await tid(page, 'flow-nomap').count()).toBe(5);
      expect(await tid(page, 'flow-nomap').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-reason')))).toEqual(['notInGraph', 'notInGraph', 'noFlow', 'notInGraph', 'notInGraph']);
      await toggleOf(page, 0).click();
      expect(await tid(page, 'flowrec-step').count()).toBe(2);
      expect(await tid(page, 'error-box').count()).toBe(0);
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

describe('C10: a flow with 100000 steps', () => {
  const budget = browserRenderBudgetMs();
  const big = (): any => recBody([act('a1', 'Muat banyak')], [flw('a1', F_GET, Array.from({ length: 100_000 }, (_, i) => step({ label: `step ${i}`, durationMs: 1 })))]);
  it(`200 steps in the DOM, "show more" adds 200, and the first 200 are on screen in under ${budget} ms from the click on the row (best of 3, the numbers are in the message)`, async () => {
    const body = big();
    // What this measures, and why the start is NOT the end of the answer (reported to the planner in 02-impl.md, "Masalah 1"): the steps only exist in the DOM once a row is open, and a new
    // recording always starts closed (5.3a (3)). Start point = the timestamp of the user's click on the row (`event.timeStamp`, the page's own clock, captured before React sees it).
    // Stop point = the first frame after the first of the 200 steps is VISIBLE in the ACTIVE Test tab (the tab is open and shows its empty state BEFORE the answer arrives).
    // The rows of the 100000-step answer are on screen about 480 ms after `responseEnd` on this laptop, and ~250 ms of that is `JSON.parse` + the strict schema parse of the answer
    // (measured in Node: 96 ms + 120-155 ms), before any code of this unit runs; so that path is reported (`__rowsAt` - `responseEnd`, not asserted) but cannot be the C10 render budget.
    const init = `${COUNT_REC_READ}
      (() => {
        window.__done = 0; window.__armed = false; window.__clicked = 0; window.__rowsAt = 0;
        document.addEventListener('click', (e) => { if (!window.__clicked && e.target instanceof Element && e.target.closest('[data-testid="flow-toggle"]')) window.__clicked = e.timeStamp; }, true);
        const check = () => {
          const row = document.querySelector('[data-testid="flow-row"]');
          if (row && !window.__rowsAt && row.checkVisibility()) requestAnimationFrame(() => { if (!window.__rowsAt) window.__rowsAt = performance.now(); });
          if (window.__armed) return;
          const steps = document.querySelectorAll('[data-testid="flowrec-step"]');
          if (steps.length < 200) return;
          const r = steps[0].getBoundingClientRect();
          if (!steps[0].checkVisibility() || r.width <= 0 || r.height <= 0) return;
          window.__armed = true;
          requestAnimationFrame(() => { window.__done = performance.now(); });
        };
        new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true });
      })();`;
    const times: number[] = [];
    const rowTimes: number[] = [];
    for (let i = 0; i < 3; i++) {
      R.fake().replies['GET /api/recording'] = errorReply(404, 'not.ready'); // before the job: nothing yet (the 404 at load)
      const { page, context } = await open({ init });
      try {
        await untilRead(page, 1, 'the 404 at load');
        await openResultTab(page, 'tests');
        expect(await tid(page, 'flows-empty').isVisible(), 'precondition: the Test tab is active and shows its empty state when the answer arrives').toBe(true);
        expect(await page.evaluate(() => (window as any).__done), 'precondition: the timer has not fired yet').toBe(0);
        R.fake().replies['GET /api/recording'] = recReply(body);
        finishRecordJob();
        await tid(page, 'flow-toggle').waitFor({ state: 'visible', timeout: 60_000 });
        await page.waitForFunction(() => (window as any).__rowsAt > 0, null, { timeout: 60_000 });
        expect(await page.evaluate(() => (window as any).__done), 'precondition: no step is on screen before the click (a new recording starts closed)').toBe(0);
        await toggleOf(page, 0).click();
        await page.waitForFunction(() => (window as any).__done > 0, null, { timeout: 60_000 });
        const t = await page.evaluate(() => {
          const w = window as any;
          const e = performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/recording')).pop() as PerformanceResourceTiming | undefined;
          if (e === undefined || !(e.responseEnd > 0)) throw new Error('the resource entry of the answer is missing: the start point of the rows is not verified');
          if (!(w.__clicked > 0)) throw new Error('the click was not captured: the start point is not verified');
          if (w.__clicked < w.__rowsAt - 1000 || w.__clicked > w.__done) throw new Error('the click is outside the measured span');
          if (e.responseEnd > w.__rowsAt) throw new Error('the answer ended after the rows were on screen');
          return { steps: w.__done - w.__clicked, rows: w.__rowsAt - e.responseEnd };
        });
        expect(await page.evaluate(() => performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/recording')).length), 'precondition: the load answer and the job answer are both entries').toBe(2);
        times.push(Math.round(t.steps));
        rowTimes.push(Math.round(t.rows));
        expect(await tid(page, 'flowrec-step').count(), 'only the first 200 steps are in the DOM').toBe(200);
        expect(await one(page, 'flow-steps-shown')).toBe(D.id['ui.flows.shown']!.replace('{0}', '200').replace('{1}', '100000'));
        expect(await tid(page, 'flow-row').count()).toBe(1);
        if (i === 0) {
          await tid(page, 'flow-steps-more').click();
          await until(async () => (await tid(page, 'flowrec-step').count()) === 400, '"show more" adds 200 steps');
          expect(await one(page, 'flow-steps-shown')).toBe(D.id['ui.flows.shown']!.replace('{0}', '400').replace('{1}', '100000'));
          // 5.3a (3): a NEW recording closes the row and starts the steps at 200 again; it is a new object even with the same content
          R.fake().replies['GET /api/recording'] = recReply(big());
          finishRecordJob();
          await untilRead(page, 3, 'the answer of the second recording');
          await until(async () => (await tid(page, 'flowrec-step').count()) === 0, 'the new recording closed the row (no steps in the DOM)');
          expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('false');
          await toggleOf(page, 0).click();
          await until(async () => (await tid(page, 'flowrec-step').count()) === 200, 'the row opens at 200 steps again, not at 400');
        }
      } finally {
        await context.close();
      }
    }
    expect(Math.min(...times), `ms from the click on the row to the first frame with 200 steps VISIBLE in the active Test tab: ${JSON.stringify(times)}; (not asserted) ms from the end of the answer to the first row visible: ${JSON.stringify(rowTimes)}; budget ${budget} ms`).toBeLessThan(budget);
  }, 240_000);
});

describe('5.3a (3): paging and open rows start again for a NEW recording', () => {
  /** 1000 flows (one action each), flow 0 has 250 steps and 250 browser errors; `tag` makes recording B a different result */
  const rec = (tag: string): any => {
    const actions = Array.from({ length: 1000 }, (_, i) => act(`a${i}`, `${tag} action ${i}`));
    const flows = actions.map((a, i) => (i === 0 ? flw(a.id, F_GET, Array.from({ length: 250 }, (_, k) => step({ label: `${tag} step ${k}` })), Array.from({ length: 250 }, (_, k) => ({ message: `${tag} error ${k}` }))) : flw(a.id, null, [step()])));
    return recBody(actions, flows);
  };
  it('open a row, show more steps / errors / rows of recording A; recording B starts closed and at 200 / 200 / 200, and can be opened and expanded again', async () => {
    const { page, context } = await showRec(rec('A'), { locale: 'id-ID' });
    try {
      expect(await tid(page, 'flow-row').count(), 'precondition: 200 of the 1000 rows').toBe(200);
      await toggleOf(page, 0).click();
      await tid(page, 'flow-steps-more').click();
      await tid(page, 'flow-errors-more').click();
      await tid(page, 'flows-rows-more').click();
      const counts = (): Promise<number[]> => Promise.all(['flow-row', 'flowrec-step', 'flow-error'].map((id) => tid(page, id).count()));
      await until(async () => (await counts()).join() === '400,250,250', 'rows, steps and errors are expanded (400 / 250 / 250)');
      R.fake().replies['GET /api/recording'] = recReply(rec('B'));
      finishRecordJob();
      await untilRead(page, 3, 'the answer of recording B');
      await until(async () => ((await labels(page))[0] ?? '').startsWith('B action'), 'recording B is on screen');
      expect(await counts(), 'B starts at 200 rows, closed (no steps, no errors)').toEqual([200, 0, 0]);
      expect(await toggleOf(page, 0).getAttribute('aria-expanded')).toBe('false');
      expect(await one(page, 'flows-rows-shown')).toBe(D.id['ui.flows.shown']!.replace('{0}', '200').replace('{1}', '1000'));
      await toggleOf(page, 0).click();
      await until(async () => (await counts()).join() === '200,200,200', 'the row opens at 200 steps and 200 errors again');
      await tid(page, 'flow-steps-more').click();
      await until(async () => (await tid(page, 'flowrec-step').count()) === 250, 'B can be expanded again');
    } finally {
      await context.close();
    }
  });
});

it('uses the marked action label in the map button and returns from the saved list to the map', async () => {
  const label = 'Muat \u202Epesan';
  const body = recBody([act('a1', label)], [flw('a1', F_GET, [step()])]);
  const { page, context } = await loadRec(body, { init: "localStorage.setItem('atlas.mapView', 'list')" });
  try {
    expect(await tid(page, 'map-list').isVisible()).toBe(true);
    const show = tid(page, 'flow-show');
    expect(await show.getAttribute('aria-label')).toBe(D.id['ui.flows.show.aria']!.replace('{0}', 'Muat ‹U+202E›pesan'));
    await show.click();
    await waitReady(page, 11);
    expect((await highlight(page)).picker).toBe('GET /api/messages');
  } finally {
    await context.close();
  }
});

describe('C8: hostile text from the project is only text', () => {
  const HOSTILE = {
    img: '<img src=x onerror="window.__pwned=1">',
    script: '</script><script>window.__pwned=1</script>',
    svg: '"><svg onload=window.__pwned=1>',
    tmpl: '{{constructor.constructor("window.__pwned=1")()}}',
    bidi: 'evil‮gnp.js‬',
  };
  // the schema has no control characters, so the hostile text here is HTML + bidi + length (a message is cut at 2048 characters: this one is exactly 2048)
  const longMessage = `${HOSTILE.svg} ${'W'.repeat(2048 - HOSTILE.svg.length - 1)}`;
  const hostileRec = (): any =>
    recBody(
      [act('a1', HOSTILE.img), act('a2', `${HOSTILE.bidi} ${HOSTILE.tmpl}`.slice(0, 80))],
      [
        flw('a1', null, [step({ from: HOSTILE.script, to: `${HOSTILE.bidi}`, label: `${HOSTILE.svg} ${HOSTILE.bidi}`, status: 'error' }), step({ from: HOSTILE.img, label: 'x'.repeat(200) })], [
          { message: longMessage, file: `${HOSTILE.script}/${HOSTILE.bidi}.js`, line: 3 },
          { message: `${HOSTILE.bidi} ${HOSTILE.img}` },
        ]),
        flw('a2', 'request:NOPE', [step()]),
      ],
    );
  it('labels, node ids, step labels, 2 KiB messages and file paths with HTML / bidi are shown as text: whole, no new element, no script ran, no CSP violation, no wider page', async () => {
    const { page, context, log } = await loadRec(hostileRec(), { locale: 'id-ID' });
    try {
      const a2Label = `${HOSTILE.bidi} ${HOSTILE.tmpl}`.slice(0, 80);
      // the row labels are exactly the strings (a label with a bidi control shows it as a visible mark)
      expect(await labels(page)).toEqual([safeText(HOSTILE.img), safeText(a2Label)]);
      expect(await tid(page, 'flow-label').evaluateAll((els: Element[]) => els.map((e) => e.children.length)), 'a label without a bidi control has no child element').toEqual([0, expect.any(Number)]);
      expect(await tid(page, 'flow-row').nth(0).getByTestId('flow-label').evaluate((e: Element) => e.children.length)).toBe(0);
      // the accessible name of the map button holds the label as text with the bidi control marked
      expect(await tid(page, 'flow-show').count(), 'the flow of a2 names a flow the graph does not have').toBe(0);
      await toggleOf(page, 0).click();
      expect(await tid(page, 'flowrec-step-label').allTextContents()).toEqual([safeText(`${HOSTILE.svg} ${HOSTILE.bidi}`), 'x'.repeat(200)]);
      expect(await tid(page, 'flowrec-step-from').allTextContents(), 'a node id the graph does not know is shown as text').toEqual([HOSTILE.script, HOSTILE.img]);
      expect(await tid(page, 'flowrec-step-to').allTextContents()).toEqual([safeText(HOSTILE.bidi), 'GET /api/messages']);
      // the 2 KiB message is on screen WHOLE and the file path too
      const msgs = await tid(page, 'flow-error-message').allTextContents();
      expect(msgs).toEqual([longMessage, safeText(`${HOSTILE.bidi} ${HOSTILE.img}`)]);
      expect(msgs[0]!.length).toBe(2048);
      expect(await tid(page, 'flow-error-where').allTextContents()).toEqual([safeText(`${HOSTILE.script}/${HOSTILE.bidi}.js:3`)]);
      expect(await tid(page, 'flowrec-step-from').evaluateAll((els: Element[]) => els.map((e) => e.children.length)), 'plain text only: no child element').toEqual([0, 0]);
      expect(await tid(page, 'flow-error-message').first().evaluate((e: Element) => e.children.length)).toBe(0);
      const inner = await page.evaluate(() => {
        const sec = document.querySelector('[data-testid=flows-section]')!;
        const rows = sec.querySelectorAll('li[data-testid=flow-row]').length;
        const errors = sec.querySelectorAll('li[data-testid=flow-error]').length;
        const okIcon = (e: Element): boolean => e.tagName.toLowerCase() === 'svg' && (e.matches('[data-testid=flow-icon] > svg[aria-hidden=true]') || e.matches('li[data-testid=flow-error] > svg[aria-hidden=true]')) && [...e.attributes].every((a) => ['width', 'height', 'viewBox', 'aria-hidden', 'focusable', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].includes(a.name));
        return {
          bad: [...sec.querySelectorAll('img, script, svg, iframe, style, link, object, embed, form, input')].filter((e) => !okIcon(e)).map((e) => e.tagName),
          icons: sec.querySelectorAll('svg').length,
          rows,
          errors,
          pwned: (window as any).__pwned,
          bar: document.documentElement.scrollWidth <= innerWidth,
          panel: (document.querySelector('[data-testid=panel-result] .pnl-b') as HTMLElement).scrollWidth <= (document.querySelector('[data-testid=panel-result] .pnl-b') as HTMLElement).clientWidth + 1,
        };
      });
      expect(inner.rows).toBe(2);
      expect(inner.errors).toBe(2);
      expect(inner.icons, 'the only svg are the icons of the component: one per row and one per browser error').toBe(inner.rows + inner.errors);
      expect(inner.bad, 'no element was made out of the text').toEqual([]);
      expect(inner.pwned).toBeUndefined();
      expect(inner.bar, 'the page is not wider than the window').toBe(true);
      expect(inner.panel, 'the 2 KiB message does not widen the panel').toBe(true);
      // the visible mark of a bidi control, in the rows
      expect(((await tid(page, 'flows-body').textContent()) ?? '')).toContain('‹U+202E›');
      expect(await csp(page)).toEqual([]);
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

// ================================================================ C12: the language
describe('C12: the language changes while the panel is open', () => {
  it('every label of the part follows the language (id -> en -> es -> id); labels, numbers and file names from the project stay', async () => {
    // a1 has 201 steps (so "show more" exists), a browser error and a map flow; a2 has no map flow
    const steps = Array.from({ length: 201 }, (_, i) => step({ label: `s${i}`, durationMs: 1, httpStatus: i === 0 ? 200 : undefined, link: i === 0 ? 'time' : 'trace' }));
    const body = recBody([act('a1', 'Muat pesan', 'navigate'), act('a2', 'Kirim')], [flw('a1', F_GET, steps, [{ message: 'oops', file: 'f.js', line: 1 }]), flw('a2', null, [])], { browserSandbox: false, truncated: true, guardNotCovered: ['x'] });
    R.fake().replies['GET /api/tests'] = { status: 200, body: { apiVersion: 1, tests: okRun() } };
    const { page, context } = await loadRec(body, { locale: 'id-ID' });
    try {
      await toggleOf(page, 0).click();
      for (const l of ['en', 'es', 'id'] as const) {
        await page.selectOption('[data-testid=lang-select]', l);
        await until(async () => (await one(page, 'flow-ms')).startsWith('201') && (await tid(page, 'flows-section').locator('h3').first().textContent()) === D[l]['ui.flows.title'], `the part is written in ${l}`);
        const d = D[l];
        expect(await tid(page, 'flows-section').locator('h3').first().textContent(), l).toBe(d['ui.flows.title']);
        expect(await texts(page, 'flows-honest-item'), l).toEqual([d['ui.flows.honest.isolation'], d['ui.flows.honest.network'], d['ui.flows.honest.guard.some']!.replace('{0}', '1'), d['ui.flows.honest.sandbox'], d['ui.flows.honest.truncated']]);
        expect(await texts(page, 'flow-status'), l).toEqual([d['ui.flows.status.bad'], d['ui.flows.status.neutral']]);
        expect(await texts(page, 'flow-kind'), l).toEqual([d['ui.flows.kind.navigate'], d['ui.flows.kind.click']]);
        expect(await tid(page, 'flow-show').getAttribute('aria-label'), l).toBe(d['ui.flows.show.aria']!.replace('{0}', 'Muat pesan'));
        expect(await one(page, 'flow-show'), l).toBe(d['ui.flows.show']);
        expect(await one(page, 'flow-nomap'), l).toBe(d['ui.flows.nomap.noFlow']);
        expect(await tid(page, 'flow-body').locator('h4').allTextContents(), l).toEqual([d['ui.flows.steps.title'], d['ui.flows.errors.title']]);
        expect((await texts(page, 'flowrec-step-link'))[0], l).toBe(d['ui.flows.link.time']);
        expect((await texts(page, 'flowrec-step-http'))[0], l).toBe(d['ui.flows.step.http']!.replace('{0}', '200'));
        expect((await texts(page, 'flowrec-step-status'))[0], l).toBe(d['ui.flows.step.ok']);
        expect(await one(page, 'flow-steps-shown'), l).toBe(d['ui.flows.shown']!.replace('{0}', '200').replace('{1}', '201'));
        expect(await one(page, 'flow-steps-more'), l).toBe(d['ui.flows.more']);
        expect(await labels(page), l).toEqual(['Muat pesan', 'Kirim']);
        expect(await one(page, 'flow-error-message'), l).toBe('oops');
        expect(await one(page, 'flow-error-where'), l).toBe('f.js:1');
        expect(await one(page, 'tests-num-actions'), l).toBe('0 / 2');
        expect((await texts(page, 'flow-ms'))[0], l).toBe(`201 ms`);
      }
    } finally {
      await context.close();
    }
  });
});

// ================================================================ C13 / C14
describe('C13 / C14: contrast and reduced motion', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`${scheme}: the text of the title, honest line, rows, steps, badges, errors and buttons is >= 4.5:1; the icons and the focus rings >= 3:1`, async () => {
      const steps = Array.from({ length: 201 }, (_, i) => step({ label: `s${i}`, httpStatus: 200, link: i % 2 === 0 ? 'time' : 'trace' }));
      steps[1] = step({ label: 'bad step', status: 'error', httpStatus: 500 });
      const body = recBody(
        [act('a1', 'Muat pesan', 'navigate'), act('a2', 'Kirim'), act('a3', 'Kosong'), act('a4', 'Tanpa peta')],
        [flw('a1', F_GET, steps, [{ message: 'oops', file: 'f.js', line: 1 }]), flw('a2', F_POST, [step()]), flw('a3', null, []), flw('a4', null, [step()])],
        { browserSandbox: false, truncated: true, guardNotCovered: ['x'], diagnostics: [{ code: 'action.failed', severity: 'warn', args: ['a1', 'timeout'] }] },
      );
      const { page, context } = await loadRec(body, { colorScheme: scheme });
      try {
        await toggleOf(page, 0).click();
        const sels = [
          '[data-testid=flows-section] h3', '[data-testid=flows-honest-item]', '[data-testid=flows-diagnostic]', '[data-testid=flows-diagnostics] h4',
          '[data-testid=flow-label]', '[data-testid=flow-kind]', '[data-testid=flow-ms]', '[data-testid=flow-show]', '[data-testid=flow-nomap]',
          '[data-testid=flow-body] h4', '[data-testid=flowrec-step-from]', '[data-testid=flowrec-step-label]', '[data-testid=flowrec-step-ms]',
          '[data-testid=flowrec-step][data-status=ok] [data-testid=flowrec-step-status]', '[data-testid=flowrec-step][data-status=error] [data-testid=flowrec-step-status]',
          '[data-testid=flowrec-step-http]', '[data-testid=flowrec-step-link]', '[data-testid=flow-error-message]', '[data-testid=flow-error-where]',
          '[data-testid=flow-steps-shown]', '[data-testid=flow-steps-more]',
        ];
        for (const s of sels) {
          const el = page.locator(s).first();
          expect(await el.count(), `precondition: ${s} is drawn`).toBe(1);
          expect(await contrastOf(el, `${scheme} ${s}`), `${scheme} ${s}`).toBeGreaterThanOrEqual(4.5);
        }
        // the icons (not text): ok, bad, neutral, and the browser error icon, >= 3:1 against what they sit on
        for (const s of ['[data-status=ok] [data-testid=flow-icon] svg', '[data-status=bad] [data-testid=flow-icon] svg', '[data-status=neutral] [data-testid=flow-icon] svg', '[data-testid=flow-error] > svg']) {
          const icon = page.locator(s).first();
          expect(await icon.count(), `precondition: ${s} is drawn`).toBe(1);
          expect(await contrastOf(icon, `${scheme} ${s}`), `${scheme} ${s}`).toBeGreaterThanOrEqual(3);
        }
        // the open/close mark of the row is drawn with the border colour of the arrow: measured through a probe of the same colour
        // focus rings (keyboard): a 2 px outline, >= 3:1 against the surface under it, for the row button and the map button
        for (const [id, before] of [['flow-toggle', 'flow-toggle'], ['flow-show', 'flow-toggle']] as const) {
          const el = tid(page, id).first();
          await el.focus();
          await page.keyboard.press('Shift+Tab');
          await page.keyboard.press('Tab');
          expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), `precondition: ${id} has the focus (${before})`).toBe(id);
          const ring = await el.evaluate((e: HTMLElement) => { const st = getComputedStyle(e); return { w: parseFloat(st.outlineWidth), style: st.outlineStyle }; });
          expect(ring.style, `${id}: a visible outline (focus-visible)`).not.toBe('none');
          expect(ring.w).toBeGreaterThanOrEqual(2);
          await el.evaluate((e: HTMLElement) => { const p = document.createElement('span'); p.setAttribute('data-testid', 'ring-probe'); p.textContent = 'x'; p.style.color = getComputedStyle(e).outlineColor; e.insertAdjacentElement('afterend', p); });
          expect(await contrastOf(tid(page, 'ring-probe'), `${scheme} focus ring of ${id}`), `${scheme} focus ring of ${id}`).toBeGreaterThanOrEqual(3);
          await tid(page, 'ring-probe').evaluate((e: Element) => e.remove());
        }
      } finally {
        await context.close();
      }
    });
    it(`${scheme}: the empty state of the part and the neutral flow are >= 4.5:1`, async () => {
      const a = await open({ colorScheme: scheme });
      try {
        await untilRead(a.page, 1, 'the 404 at load');
        await openResultTab(a.page, 'tests');
        for (const s of ['[data-testid=flows-empty] h4', '[data-testid=flows-empty] p', '[data-testid=flows-open-work]']) {
          const el = a.page.locator(s).first();
          expect(await el.count(), `precondition: ${s} is drawn`).toBe(1);
          expect(await contrastOf(el, `${scheme} ${s}`), `${scheme} ${s}`).toBeGreaterThanOrEqual(4.5);
        }
      } finally {
        await a.context.close();
      }
      const b = await loadRec(recBody([act('a1', 'Kosong')], [flw('a1', null, [])]), { colorScheme: scheme });
      try {
        await toggleOf(b.page, 0).click();
        expect(await contrastOf(tid(b.page, 'flow-nosteps'), `${scheme} no steps line`)).toBeGreaterThanOrEqual(4.5);
        expect(await contrastOf(tid(b.page, 'flow-label'), `${scheme} neutral row label`)).toBeGreaterThanOrEqual(4.5);
      } finally {
        await b.context.close();
      }
    });
  }
  it('prefers-reduced-motion: no animation or transition is active on the parts of "Alur yang direkam" (computed)', async () => {
    const { page, context } = await loadRec(mixed(HONEST_ALL), { reducedMotion: 'reduce' });
    try {
      await toggleOf(page, 1).click();
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        const all = document.querySelectorAll('[data-testid=flows-section], [data-testid=flows-section] *');
        if (all.length < 40) throw new Error('precondition: the part has content');
        for (const e of all) {
          for (const pseudo of [null, '::before', '::after']) {
            const s = getComputedStyle(e, pseudo);
            const anim = s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01;
            const trans = s.transitionDuration.split(',').some((d) => parseFloat(d) > 0.01);
            if (anim || trans) out.push(`${e.tagName}.${(e as HTMLElement).className} ${pseudo ?? ''} ${s.animationName} ${s.animationDuration} ${s.transitionDuration}`);
          }
        }
        return out;
      });
      expect(bad).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

// ================================================================ AC4: empty, loading, error
describe('AC4 (states): empty, loading and error', () => {
  it('empty: no recording yet says so (dictionary text, no error box) and the button opens the Work panel', async () => {
    const { page, context, log } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the 404 at load');
      await openResultTab(page, 'tests');
      await tid(page, 'flows-empty').waitFor({ state: 'visible' });
      expect(await one(page, 'flows-empty')).toContain(D.id['ui.flows.empty.title']);
      expect(await one(page, 'flows-empty')).toContain(D.id['ui.flows.empty.body']);
      expect(await tid(page, 'flows-body').count()).toBe(0);
      expect(await tid(page, 'flows-empty-reason').count(), 'no reason without a failed record job').toBe(0);
      expect(await tid(page, 'error-box').count()).toBe(0);
      expect(R.fake().count('GET', '/api/recording'), 'the page asks for the recording once at load').toBe(1);
      await tid(page, 'flows-open-work').click();
      await tid(page, 'panel-work').waitFor({ state: 'visible' });
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('empty with a reason: a record job that failed because run.json is missing says why, through the dictionary (and a record job that failed otherwise does not claim it)', async () => {
    R.fake().handlers.set('GET /api/jobs/j-rec', () => ({ status: 200, body: { apiVersion: 1, id: 'j-rec', kind: 'record', status: 'failed', step: null, startedAt: 1, endedAt: 2, error: { code: 'app.unsupported', args: ['run.json'] }, diagnostics: [] } }));
    const { page, context } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the 404 at load');
      await openResultTab(page, 'tests');
      R.fake().push('job', { jobId: 'j-rec', kind: 'record', status: 'failed', step: null });
      await tid(page, 'flows-empty-reason').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await one(page, 'flows-empty-reason')).toBe(D.id['ui.flows.empty.reason']!.replace('{0}', D.id['code.app.unsupported']!.replace('{0}', 'run.json')));
      expect(await tid(page, 'flows-empty-reason').getAttribute('data-code')).toBe('app.unsupported');
    } finally {
      await context.close();
    }
    R.fake().handlers.set('GET /api/jobs/j-rec', () => ({ status: 200, body: { apiVersion: 1, id: 'j-rec', kind: 'record', status: 'failed', step: null, startedAt: 1, endedAt: 2, error: { code: 'browser.missing', args: ['x'] }, diagnostics: [] } }));
    const b = await open({ locale: 'id-ID' });
    try {
      await untilRead(b.page, 1, 'the 404 at load');
      await openResultTab(b.page, 'tests');
      R.fake().push('job', { jobId: 'j-rec', kind: 'record', status: 'failed', step: null });
      const named = D.id['code.browser.missing']!.split('{0}')[0]!.trim();
      await until(async () => (await tid(b.page, 'job-error').count()) === 1 && ((await tid(b.page, 'job-error').textContent()) ?? '').includes(named), 'the failed job and its error code were handled by the page');
      expect(await tid(b.page, 'flows-empty-reason').count(), 'only a run.json problem is named here').toBe(0);
    } finally {
      await b.context.close();
    }
  });
  it('loading: while the request of GET /api/recording is open the part shows the loading line; then the flows replace it', async () => {
    const gate = deferred<void>();
    R.fake().handlers.set('GET /api/recording', async () => {
      await gate.promise;
      return recReply(mixed());
    });
    const { page, context } = await open({ locale: 'id-ID' });
    try {
      await openResultTab(page, 'tests');
      await tid(page, 'flows-loading').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await one(page, 'flows-loading')).toBe(D.id['ui.flows.loading']);
      expect(await tid(page, 'flows-empty').count(), 'no empty state while it loads').toBe(0);
      gate.resolve();
      await tid(page, 'flows-body').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tid(page, 'flows-loading').count()).toBe(0);
    } finally {
      gate.resolve();
      await context.close();
    }
  });
  it('error: a failed answer shows the error box with its code, in the page language; the test part is not touched', async () => {
    R.fake().replies['GET /api/recording'] = errorReply(500, 'server.error');
    const { page, context, log } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the error answer at load');
      await openResultTab(page, 'tests');
      await tid(page, 'flows-section').getByTestId('error-box').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tid(page, 'flows-section').getByTestId('error-box').getAttribute('data-code')).toBe('server.error');
      expect(await one(page, 'flows-section')).toContain(D.id['code.server.error']);
      expect(await tid(page, 'flows-body').count()).toBe(0);
      expect(await tid(page, 'tests-empty').count(), 'the test part still says "not run yet"').toBe(1);
      quiet(log, ['500 /api/recording']);
    } finally {
      await context.close();
    }
  });
});

// ================================================================ AC4: real server, real recorder
describe('AC4: the real server + the real recorder on a copy of fixtures/team-chat: the tab matches GET /api/recording', () => {
  it(
    'job Rekam -> the rows, statuses, total ms, steps, errors, map buttons and the "Aksi berhasil" card match the server answer, after the job and after a reload; "Tampilkan di peta" selects the flow of the graph',
    async () => {
      const browser = await launchBrowser();
      const dist = await buildDist();
      const root = join(await tmp(), 'team-chat');
      await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
      await mkdir(join(root, 'node_modules'));
      for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
      const srv = await createAtlasServer({ rootDir: root, trust: true, deps: { staticRoot: dist } });
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID', viewport: { width: 1280, height: 900 }, init: `${CSP_WATCH}\n${COUNT_REC_READ}` });
      try {
        await page.goto(`${srv.url}/#t=${srv.token}`);
        await waitReady(page, 11);
        await openResultTab(page, 'tests');
        await untilRead(page, 1, 'the 404 at load from the real server');
        await tid(page, 'flows-empty').waitFor({ state: 'visible' });
        expect(await tid(page, 'flows-empty').count(), 'before the job: the empty state').toBe(1);
        await openPanel(page, 'work');
        await until(async () => await tid(page, 'job-record').isEnabled(), 'the automatic analysis has ended and the record button is enabled', 90_000);
        await tid(page, 'job-record').click();
        await until(async () => (await tid(page, 'flows-body').count()) === 1, 'the Test tab shows the flows of the real recording', 170_000);
        // the server's own answers, asked AFTER the page has the data
        const r = await call({ port: srv.port, token: srv.token }, { path: '/api/recording' });
        expect(r.status).toBe(200);
        const rec = json(r).recording;
        const g = json(await call({ port: srv.port, token: srv.token }, { path: '/api/graph' })).graph;
        expect(rec.flows.length, 'precondition: the real recording has flows').toBeGreaterThan(0);
        // the oracle, written again from the answer (not from the component): order = actions, then flows of unknown actions; status; total ms; button only for a flow of the graph
        const status = (f: any): string => (f.clientErrors.length > 0 || f.steps.some((s: any) => s.status !== 'ok') ? 'bad' : f.steps.length > 0 ? 'ok' : 'neutral');
        const flowNames = new Map<string, string>(g.flows.map((f: any) => [f.id, f.name]));
        const titles = new Map<string, string>(g.nodes.map((n: any) => [n.id, n.title]));
        const ids = new Set<string>(rec.actions.map((a: any) => a.id));
        const want: { label: string; status: string; ms: string; flow: any }[] = [];
        for (const a of [...ids]) for (const f of rec.flows.filter((x: any) => x.actionId === a)) want.push({ label: rec.actions.find((x: any) => x.id === a).label, status: status(f), ms: formatDuration('id', f.steps.reduce((s: number, x: any) => s + x.durationMs, 0)), flow: f });
        for (const f of rec.flows.filter((x: any) => !ids.has(x.actionId))) want.push({ label: f.actionId, status: status(f), ms: formatDuration('id', f.steps.reduce((s: number, x: any) => s + x.durationMs, 0)), flow: f });
        const ok = want.filter((w) => w.status === 'ok').length;
        expect(want.length, 'the oracle found every flow of the answer').toBe(rec.flows.length);
        const verify = async (): Promise<void> => {
          expect(await tid(page, 'flow-row').count()).toBe(Math.min(want.length, 200));
          expect(await labels(page)).toEqual(want.map((w) => w.label));
          expect(await tid(page, 'flow-row').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-status')))).toEqual(want.map((w) => w.status));
          expect(await texts(page, 'flow-ms')).toEqual(want.map((w) => w.ms));
          expect(await tid(page, 'flow-row').evaluateAll((els: Element[]) => els.map((e) => e.querySelector('[data-testid=flow-show]') !== null))).toEqual(want.map((w) => w.flow.flowId !== null && flowNames.has(w.flow.flowId)));
        };
        await verify();
        // the steps and the errors of the first rows (up to 5) match
        for (let i = 0; i < Math.min(5, want.length); i++) {
          await toggleOf(page, i).click();
          const body = tid(page, 'flow-row').nth(i);
          const f = want[i]!.flow;
          expect(await body.getByTestId('flowrec-step-label').allTextContents(), `row ${i}: step labels`).toEqual(f.steps.slice(0, 200).map((s: any) => s.label));
          expect((await body.getByTestId('flowrec-step-from').allTextContents()).map((s: string) => s.trim()), `row ${i}: from`).toEqual(f.steps.slice(0, 200).map((s: any) => titles.get(s.from) ?? s.from));
          expect((await body.getByTestId('flowrec-step-to').allTextContents()).map((s: string) => s.trim()), `row ${i}: to`).toEqual(f.steps.slice(0, 200).map((s: any) => titles.get(s.to) ?? s.to));
          expect(await body.locator('[data-testid=flowrec-step]').evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-status') + '/' + e.getAttribute('data-link')))).toEqual(f.steps.slice(0, 200).map((s: any) => `${s.status}/${s.link}`));
          expect(await body.getByTestId('flow-error-message').allTextContents(), `row ${i}: browser errors`).toEqual(f.clientErrors.map((e: any) => e.message));
        }
        // 5.3b + 4: a row whose flow IS in the graph. Precondition (not skipped silently): at least one recorded flow matches `graph.flows`
        const withMap = want.findIndex((w) => w.flow.flowId !== null && flowNames.has(w.flow.flowId));
        expect(withMap, 'precondition: at least one flow of the real recording is a flow of the real graph').toBeGreaterThanOrEqual(0);
        const mapName = flowNames.get(want[withMap]!.flow.flowId)!;
        // the click that OPENS the row selects the flow (and keeps the Results panel open)
        const rowBtn = toggleOf(page, withMap);
        if ((await rowBtn.getAttribute('aria-expanded')) === 'true') await rowBtn.click(); // it was opened above (first 5 rows): close it, so the next click opens
        await tid(page, 'flow-picker').selectOption({ label: D.id['map.flow.all']! });
        await until(async () => (await highlight(page)).picker === D.id['map.flow.all'], 'all flows before the row click');
        await rowBtn.click();
        await until(async () => (await highlight(page)).picker === mapName, 'opening the row shows the flow of the graph in the map picker');
        expect(await rowBtn.getAttribute('aria-expanded')).toBe('true');
        expect(await tid(page, 'panel-result').getAttribute('data-open')).toBe('true');
        // the button of that row: the same flow (back to all first, so the button has something to change)
        await tid(page, 'flow-picker').selectOption({ label: D.id['map.flow.all']! });
        await until(async () => (await highlight(page)).picker === D.id['map.flow.all'], 'all flows before the button click');
        await tid(page, 'flow-row').nth(withMap).getByTestId('flow-show').click();
        await until(async () => (await highlight(page)).picker === mapName, 'the button shows the flow of the graph in the map picker');
        // the card "Aksi berhasil" (next to a test run; this fixture root has no package.json, so the real run is a run with 0 tests and the note "no tests": the card still exists):
        // the TEXT the user reads and its data attributes equal the count made again from `GET /api/recording`, after the job and after a reload (5.3 bullet "bawaan dari review u22")
        await until(async () => await tid(page, 'job-test').isEnabled(), 'the test button is enabled', 60_000);
        await tid(page, 'job-test').click();
        await until(async () => (await tid(page, 'tests-body').count()) === 1, 'the Test tab shows the result of the real test run (0 tests)', 120_000);
        expect(await one(page, 'tests-num-actions')).toBe(`${ok} / ${want.length}`);
        expect(await tid(page, 'tests-num-actions').getAttribute('data-pass')).toBe(String(ok));
        expect(await tid(page, 'tests-num-actions').getAttribute('data-of')).toBe(String(want.length));
        await page.reload();
        await untilRead(page, 1, 'the answer at load after the reload');
        await openResultTab(page, 'tests');
        await tid(page, 'flows-body').waitFor({ state: 'visible', timeout: 60_000 });
        await until(async () => (await tid(page, 'tests-body').count()) === 1, 'after the reload the Test tab shows the test result the server has', 60_000);
        await verify();
        expect(await one(page, 'tests-num-actions')).toBe(`${ok} / ${want.length}`);
        expect(await csp(page)).toEqual([]);
        expect(consoleProblems(log, ['409 /api/findings', '409 /api/graph'])).toEqual([]);
        expect(log.pageErrors).toEqual([]);
      } finally {
        await context.close();
        await browser.close().catch(() => undefined);
        await srv.close();
        await cleanBuild();
      }
    },
    420_000,
  );
});
