/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3c u22 (spec 5.2, cases C7, C8, C12, C13, C14 for the Test tab): the numbers, the table per file, the failed tests and the honest line, in a REAL headless
// Chromium. AC1 a made-up `TestRun` against the fake API server; AC2 the real server + the real runner on a copy of fixtures/team-chat (the tab must
// match `GET /api/tests`); AC3 C7 / C8 / C12 / C13; AC4 empty + loading + error states.
// Waiting rule (u21 r8): the page only asks `GET /api/tests` after a finished `test` job, so each test pushes that job event itself, waits until the page has
// READ the answer (`window.__testsRead`) and until the tab shows the data; only then does it look at numbers or rows. No retries, no longer timeouts.
import { readFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '@system-atlas/schema';
import { createAtlasServer } from '../../../server/src/index.ts';
import { linkTeamChatModules } from '../../../server/test/fix-helpers.ts';
import { FIXTURES, call, cleanupAfterAll, json, tmp } from '../../../server/test/helpers.ts';
import { WEB, deferred } from '../helpers.ts';
import { formatDuration } from '../../src/state/testsView.ts';
import { buildDist, cleanBuild, consoleProblems, contrastOf, errorReply, launchBrowser, newUiPage, openPanel, openResultTab } from './helpers.ts';
import { CSP_WATCH, rig, tid, until } from './maphelpers.ts';
import { browserRenderBudgetMs } from './e113-budget.ts';

cleanupAfterAll();
const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const D = { id: dict('id'), en: dict('en'), es: dict('es') } as const;
const R = rig();

// ---------------------------------------------------------------- made-up TestRun objects (they must pass the strict schema: the page parses every answer)
type Att = ['passed' | 'failed', string?];
const tc = (file: string, fullName: string, status: string, attempts: Att[] = []): any => ({
  id: `${file}::${fullName}`,
  file,
  fullName,
  ancestors: [],
  title: fullName,
  status,
  attempts: attempts.map(([s, message], i) => ({ n: i + 1, status: s, durationMs: 1, ...(message === undefined ? {} : { message }) })),
});
function makeRun(tests: any[], over: Record<string, unknown> = {}, files?: any[]): any {
  const n = (s: string): number => tests.filter((x) => x.status === s).length;
  const fl = files ?? [...new Set(tests.map((x) => x.file))].map((file) => ({ file, status: tests.some((x) => x.file === file && x.status === 'fail') ? 'failed' : 'passed' }));
  return {
    schemaVersion: SCHEMA_VERSION,
    runner: 'vitest',
    isolation: 'none',
    limits: { timeoutMs: 120_000, maxOutputBytes: 1_048_576, cpuEnforced: false, memoryEnforced: false },
    exitCode: 0,
    timedOut: false,
    truncated: false,
    durationMs: 1234,
    totals: { files: fl.length, tests: tests.length, pass: n('pass'), flaky: n('flaky'), fail: n('fail'), skipped: n('skipped'), todo: n('todo') },
    files: fl,
    tests,
    diagnostics: [],
    ...over,
  };
}
const LAST = 'expected 1 to be 2 // the LAST failed attempt';
/** AC1: passed, failed, flaky, skipped, a file that could not run, timedOut, truncated; 10 tests: pass 5, flaky 1, fail 1, skipped 2, todo 1 -> 6 / 7 */
const mixed = (): any =>
  makeRun(
    [
      tc('src/bad.test.ts', 'bad suite fails here', 'fail', [['failed', 'first message'], ['failed', 'second message'], ['failed', LAST]]),
      tc('src/bad.test.ts', 'bad suite passes here', 'pass'),
      tc('src/flaky.test.ts', 'flaky suite sometimes', 'flaky', [['failed', 'boom'], ['failed', 'boom 2'], ['passed']]),
      tc('src/flaky.test.ts', 'flaky suite always', 'pass'),
      tc('src/skip.test.ts', 'skip a', 'skipped'),
      tc('src/skip.test.ts', 'skip b', 'skipped'),
      tc('src/skip.test.ts', 'todo c', 'todo'),
      tc('src/ok.test.ts', 'ok 1', 'pass'),
      tc('src/ok.test.ts', 'ok 2', 'pass'),
      tc('src/ok.test.ts', 'ok 3', 'pass'),
    ],
    { timedOut: true, truncated: true, exitCode: 1, diagnostics: [{ code: 'tests.none', severity: 'info', args: [] }] },
    [
      { file: 'src/ok.test.ts', status: 'passed' },
      { file: 'src/skip.test.ts', status: 'skipped' },
      { file: 'src/flaky.test.ts', status: 'passed' },
      { file: 'src/err.test.ts', status: 'error', message: 'SyntaxError: Unexpected token in err.test.ts' },
      { file: 'src/bad.test.ts', status: 'failed' },
    ],
  );

// ---------------------------------------------------------------- opening the tab with a run (or without)
/** counts the `GET /api/tests` answers whose body the page has finished reading */
const COUNT_TESTS_READ = `(() => {
  window.__testsRead = 0;
  const f = window.fetch.bind(window);
  window.fetch = async (...a) => {
    const r = await f(...a);
    if (String(a[0]).includes('/api/tests')) r.clone().text().then(() => { window.__testsRead++; }, () => undefined);
    return r;
  };
})();`;
const testsReply = (run: any): { status: number; body: unknown } => ({ status: 200, body: { apiVersion: 1, tests: run } });
/** a finished `test` job: the store then asks for `GET /api/tests` */
const finishTestJob = (): void => R.fake().push('job', { jobId: 'j-test', kind: 'test', status: 'done', step: null });

async function open(o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  const streams = R.fake().count('GET', '/api/events');
  const ui = await R.open({ viewport: { width: 1280, height: 900 }, ...o, init: `${COUNT_TESTS_READ}\n${o.init ?? ''}`, wait: true });
  await until(async () => R.fake().count('GET', '/api/events') > streams, 'the page listens to the job events (an event sent earlier would be lost)');
  return ui;
}
const readCount = (page: any): Promise<number> => page.evaluate(() => (window as any).__testsRead);
/** the page has read this many answers of GET /api/tests (the one at load is the first) */
const untilRead = (page: any, n: number, what: string): Promise<unknown> => until(async () => (await readCount(page)) >= n, `the page has read ${what} (answer number ${n} of GET /api/tests)`);
/**
 * shows the run in the tab through the JOB path: the page loads (the server has no result yet: 404 at load, 5.2a), then a `test` job ends, the server now has the
 * run, the page asks again, and the data replaces the empty state. The first wait is the load answer, the second the job answer, then the data on screen.
 */
async function showRun(run: any, o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  const ui = await open(o);
  await untilRead(ui.page, 1, 'the answer at load');
  R.fake().replies['GET /api/tests'] = testsReply(run);
  await openResultTab(ui.page, 'tests');
  finishTestJob();
  await untilRead(ui.page, 2, 'the answer after the job');
  await tid(ui.page, 'tests-body').waitFor({ state: 'visible', timeout: 20_000 });
  return ui;
}
/** shows the run through the LOAD path (5.2a): the server already has it when the page opens */
async function loadRun(run: any, o: Parameters<typeof R.open>[0] = {}): Promise<{ page: any; context: any; log: any }> {
  R.fake().replies['GET /api/tests'] = testsReply(run);
  const ui = await open(o);
  await untilRead(ui.page, 1, 'the answer at load');
  await openResultTab(ui.page, 'tests');
  await tid(ui.page, 'tests-body').waitFor({ state: 'visible', timeout: 20_000 });
  return ui;
}
const texts = (page: any, id: string): Promise<string[]> => tid(page, id).evaluateAll((els: Element[]) => els.map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()));
/** the three cards as [label, value] pairs */
const nums = (page: any): Promise<string[][]> => tid(page, 'tests-nums').locator('> div').evaluateAll((els: Element[]) => els.map((e) => [(e.querySelector('dt')?.textContent ?? '').trim(), (e.querySelector('dd')?.textContent ?? '').trim()]));
const one = async (page: any, id: string): Promise<string> => ((await tid(page, id).first().textContent()) ?? '').replace(/\s+/g, ' ').trim();
const quiet = (log: any, allow: string[] = []): void => {
  expect(consoleProblems(log, allow)).toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(log.dialogs).toEqual([]);
};
const csp = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__csp);

// ================================================================ AC1: made-up TestRun
describe('AC1: a made-up TestRun -> numbers, table order, failed tests, flaky, honest line (spec 5.2)', () => {
  it('the number cards: (pass + flaky) / (tests - skipped - todo), the actions card is a dash until u23, the duration in the page language', async () => {
    const { page, context, log } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      expect(await one(page, 'tests-num-pass')).toBe('6 / 7');
      expect(await tid(page, 'tests-num-pass').getAttribute('data-pass')).toBe('6');
      expect(await tid(page, 'tests-num-pass').getAttribute('data-of')).toBe('7');
      expect(await one(page, 'tests-num-actions')).toBe('–');
      expect(await one(page, 'tests-num-duration')).toBe('1,2 s');
      expect(await nums(page)).toEqual([[D.id['ui.tests.num.pass'], '6 / 7'], [D.id['ui.tests.num.actions'], '–'], [D.id['ui.tests.num.duration'], '1,2 s']]);
      quiet(log);
      expect(await csp(page)).toEqual([]);
    } finally {
      await context.close();
    }
  });
  it('the table: error / failed first, then files with flaky, then the rest, each group by path; "a / b" per file; the "n flaky" badge', async () => {
    const { page, context } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      const rows: { file: string; pass: string; status: string | null; flaky: string }[] = await tid(page, 'tests-row').evaluateAll((els: Element[]) =>
        els.map((e) => ({
          file: (e.querySelector('th')?.textContent ?? '').trim(),
          pass: (e.querySelector('[data-testid=tests-row-pass]')?.textContent ?? '').trim(),
          status: e.getAttribute('data-status'),
          flaky: (e.querySelector('[data-testid=tests-row-flaky]')?.textContent ?? '').trim(),
        })),
      );
      expect(rows.map((r) => r.file), 'precondition: the five files are there').toEqual(['src/bad.test.ts', 'src/err.test.ts', 'src/flaky.test.ts', 'src/ok.test.ts', 'src/skip.test.ts']);
      expect(rows.map((r) => r.status)).toEqual(['failed', 'error', 'passed', 'passed', 'skipped']);
      expect(rows.map((r) => r.pass)).toEqual(['1 / 2', '0 / 0', '2 / 2', '3 / 3', '0 / 0']);
      expect(rows.map((r) => r.flaky)).toEqual(['', '', D.id['ui.tests.flakyBadge']!.replace('{0}', '1'), '', '']);
      expect(await texts(page, 'tests-row-status')).toEqual([
        D.id['ui.tests.file.status.failed'],
        D.id['ui.tests.file.status.error'],
        D.id['ui.tests.file.status.passed'],
        D.id['ui.tests.file.status.passed'],
        D.id['ui.tests.file.status.skipped'],
      ]);
    } finally {
      await context.close();
    }
  });
  it('the failed list: the file that could not run (with its message) and the failed test (file + the message of the LAST failed attempt); flaky says "failed, then passed (n attempts)"', async () => {
    const { page, context } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      const items = await tid(page, 'tests-failure').evaluateAll((els: Element[]) =>
        els.map((e) => ({ kind: e.getAttribute('data-kind'), name: e.querySelector('[data-testid=tests-failure-name]')?.textContent, file: e.querySelector('[data-testid=tests-failure-file]')?.textContent, message: e.querySelector('[data-testid=tests-failure-message]')?.textContent })),
      );
      expect(items).toEqual([
        { kind: 'file', name: 'src/err.test.ts', file: D.id['ui.tests.fail.fileError'], message: 'SyntaxError: Unexpected token in err.test.ts' },
        { kind: 'test', name: 'bad suite fails here', file: 'src/bad.test.ts', message: LAST },
      ]);
      expect(await tid(page, 'tests-allpass').count(), 'there ARE failures: no "all passed" line').toBe(0);
      expect(await texts(page, 'tests-flaky-line')).toEqual([D.id['ui.tests.flaky.line']!.replace('{0}', '3')]);
    } finally {
      await context.close();
    }
  });
  it('the honest line: no isolation, CPU and memory not limited, timed out, cut short; no exit-code label while a test failed; the diagnostic goes through the dictionary', async () => {
    const { page, context } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      expect(await texts(page, 'tests-honest-item')).toEqual(
        ['isolation', 'cpu', 'ram', 'timedOut', 'truncated'].map((k) => D.id[`ui.tests.honest.${k}`]),
      );
      expect(await texts(page, 'tests-diagnostic')).toEqual([D.id['code.tests.none']]);
    } finally {
      await context.close();
    }
  });
  it('an exit code other than 0 with NO failed test is shown with the code; a run that was killed says so', async () => {
    const r1 = makeRun([tc('a.test.ts', 'ok', 'pass')], { exitCode: 3 });
    const a = await showRun(r1, { locale: 'id-ID' });
    try {
      expect(await texts(a.page, 'tests-honest-item')).toContain(D.id['ui.tests.honest.exit']!.replace('{0}', '3'));
      expect(await tid(a.page, 'tests-allpass').count(), 'exit code 3 is not a clean run: no green line (5.2b)').toBe(0);
      expect(await one(a.page, 'tests-neutral')).toBe(D.id['ui.tests.neutral.notClean']);
    } finally {
      await a.context.close();
    }
    const b = await showRun(makeRun([tc('a.test.ts', 'ok', 'pass')], { exitCode: null }), { locale: 'id-ID' });
    try {
      expect(await texts(b.page, 'tests-honest-item')).toContain(D.id['ui.tests.honest.killed']);
      expect(await tid(b.page, 'tests-allpass').count()).toBe(0);
      expect(await tid(b.page, 'tests-neutral').getAttribute('data-kind')).toBe('notClean');
    } finally {
      await b.context.close();
    }
  });
  it('0 tests and all skipped: the divisor is 0, the card says so (a dash + a line), nothing is NaN or "0 / 0"', async () => {
    for (const run of [makeRun([]), makeRun([tc('a.test.ts', 's1', 'skipped'), tc('a.test.ts', 't1', 'todo')], {}, [{ file: 'a.test.ts', status: 'skipped' }])]) {
      const { page, context } = await showRun(run, { locale: 'id-ID' });
      try {
        expect(await one(page, 'tests-num-pass')).toBe('–');
        expect(await one(page, 'tests-none-counted')).toBe(D.id['ui.tests.num.noneCounted']);
        expect(await one(page, 'tests-body')).not.toMatch(/NaN|Infinity/);
        expect(await tid(page, 'tests-allpass').count(), 'nothing ran: no green line (5.2b)').toBe(0);
        expect(await one(page, 'tests-neutral')).toBe(D.id['ui.tests.neutral.nothing']);
      } finally {
        await context.close();
      }
    }
  });
});

// ================================================================ 5.2a: tests are asked once at load
describe('5.2a: the page asks GET /api/tests at load, so a reload or a second page shows the result', () => {
  it('after a test job, reload() shows the same result (not "Tes belum dijalankan"); the 404 before any run is tolerated and is not a problem', async () => {
    const { page, context, log } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      expect(await one(page, 'tests-num-pass')).toBe('6 / 7');
      await page.reload();
      await untilRead(page, 1, 'the answer at load after the reload');
      await openResultTab(page, 'tests');
      await tid(page, 'tests-body').waitFor({ state: 'visible', timeout: 20_000 });
      expect(await tid(page, 'tests-empty').count()).toBe(0);
      expect(await one(page, 'tests-num-pass')).toBe('6 / 7');
      expect(await texts(page, 'tests-row')).toHaveLength(5);
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('a second page opened after the job sees the result too', async () => {
    const first = await showRun(mixed(), { locale: 'id-ID' });
    const second = await loadRun(mixed(), { locale: 'id-ID' });
    try {
      expect(await one(second.page, 'tests-num-pass')).toBe('6 / 7');
      expect(await tid(second.page, 'tests-empty').count()).toBe(0);
    } finally {
      await first.context.close();
      await second.context.close();
    }
  });
  it('the request at load is sent once; 404 at load = the empty state and one tolerated console line, nothing else', async () => {
    const { page, context, log } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the 404 at load');
      expect(R.fake().count('GET', '/api/tests')).toBe(1);
      await openResultTab(page, 'tests');
      expect(await tid(page, 'tests-empty').count()).toBe(1);
      expect(await tid(page, 'error-box').count()).toBe(0);
      expect(log.console.filter((c: any) => c.text.includes('404') && c.url.endsWith('/api/tests')).length).toBeLessThanOrEqual(1);
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

// ================================================================ AC2: real server, real runner
describe('AC2: the real server + the real runner on a copy of fixtures/team-chat: the tab matches GET /api/tests', () => {
  it(
    'job Tes -> the Test tab shows the same totals, files, failed tests and duration as the server answer',
    async () => {
      const browser = await launchBrowser();
      const dist = await buildDist();
      const root = join(await tmp(), 'team-chat');
      await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
      await linkTeamChatModules(root);
      // the tests of team-chat live in `client` (expected-tests.json: rootDir = fixtures/team-chat/client); the folder given to the server is the one the runner runs in
      const srv = await createAtlasServer({ rootDir: join(root, 'client'), trust: true, deps: { staticRoot: dist } });
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID', viewport: { width: 1280, height: 900 }, init: `${CSP_WATCH}\n${COUNT_TESTS_READ}` });
      try {
        await page.goto(`${srv.url}/#t=${srv.token}`);
        await openResultTab(page, 'tests');
        await untilRead(page, 1, 'the initial 404 from the real server');
        await tid(page, 'tests-empty').waitFor({ state: 'visible' });
        expect(await tid(page, 'tests-empty').count(), 'before the job: the empty state').toBe(1);
        await openPanel(page, 'work');
        // the first (automatic) analysis is a job too: "Jalankan test" is enabled only after it has ended
        await until(async () => await tid(page, 'job-test').isEnabled(), 'the automatic analysis has ended and the test button is enabled', 90_000);
        await tid(page, 'job-test').click();
        await until(async () => (await tid(page, 'tests-body').count()) === 1, 'the Test tab shows the result of the real run', 170_000);
        // the server's own answer, asked AFTER the page has the data
        const r = await call({ port: srv.port, token: srv.token }, { path: '/api/tests' });
        expect(r.status).toBe(200);
        const run = json(r).tests;
        expect(run.tests.length, 'precondition: the real run has tests (the fixture has 2)').toBeGreaterThan(0);
        const want = { pass: run.totals.pass + run.totals.flaky, of: run.totals.tests - run.totals.skipped - run.totals.todo };
        expect(await tid(page, 'tests-num-pass').getAttribute('data-pass')).toBe(String(want.pass));
        expect(await tid(page, 'tests-num-pass').getAttribute('data-of')).toBe(String(want.of));
        // u23 (5.3, bullet from the u22 review): the TEXT of the card (what the user reads), not only its data attributes, equals the count made again from `GET /api/tests`
        const cardText = want.of === 0 ? '–' : `${want.pass} / ${want.of}`;
        expect(await one(page, 'tests-num-pass'), 'the text of the card "Test lulus" after the job').toBe(cardText);
        expect(await one(page, 'tests-num-duration')).toBe(formatDuration('id', run.durationMs));
        expect(await tid(page, 'tests-row').count()).toBe(new Set<string>([...run.files.map((f: any) => f.file), ...run.tests.map((t: any) => t.file)]).size);
        const shownFiles = await tid(page, 'tests-row').evaluateAll((els: Element[]) => els.map((e) => (e.querySelector('th')?.textContent ?? '').trim()));
        expect(shownFiles.sort()).toEqual([...new Set<string>([...run.files.map((f: any) => f.file), ...run.tests.map((t: any) => t.file)])].sort());
        const failedNames = run.tests.filter((t: any) => t.status === 'fail').map((t: any) => t.fullName).sort();
        expect(failedNames.length, 'precondition: the fixture has one test that fails on purpose').toBeGreaterThan(0);
        expect((await tid(page, 'tests-failure-name').allTextContents()).map((s: string) => s.trim()).sort()).toEqual(failedNames);
        // the oracle of the message: the message of the LAST failed attempt of the server's own answer (spaces normalised), for every failed test
        const norm = (v: string): string => v.replace(/\s+/g, ' ').trim();
        const failedTests = run.tests.filter((t: any) => t.status === 'fail');
        for (const ft of failedTests) {
          const last = [...ft.attempts].reverse().find((a: any) => a.status === 'failed');
          expect(last, `precondition: ${ft.fullName} has a failed attempt`).toBeDefined();
          const item = page.locator('[data-testid=tests-failure][data-kind=test]').filter({ hasText: ft.fullName });
          expect(await item.count(), `the failure of ${ft.fullName} is listed once`).toBe(1);
          const shown = norm((await item.getByTestId('tests-failure-message').textContent()) ?? '');
          expect(shown, `the message of ${ft.fullName}`).toBe(last.message === undefined ? norm(D.id['ui.tests.fail.noMessage']!) : norm(last.message));
          expect(shown.length, 'the real run gives a message').toBeGreaterThan(0);
        }
        // the oracle of a / b per file: counted again from the answer (pass + flaky out of tests - skipped - todo)
        const perFile = new Map<string, { a: number; b: number }>();
        for (const f of run.files) perFile.set(f.file, { a: 0, b: 0 });
        for (const t of run.tests) {
          const c = perFile.get(t.file) ?? { a: 0, b: 0 };
          if (t.status !== 'skipped' && t.status !== 'todo') c.b++;
          if (t.status === 'pass' || t.status === 'flaky') c.a++;
          perFile.set(t.file, c);
        }
        const shownRatios = await tid(page, 'tests-row').evaluateAll((els: Element[]) => els.map((e) => [(e.querySelector('th')?.textContent ?? '').trim(), (e.querySelector('[data-testid=tests-row-pass]')?.textContent ?? '').trim()]));
        expect(shownRatios.length, 'precondition: rows are drawn').toBeGreaterThan(0);
        expect(Object.fromEntries(shownRatios)).toEqual(Object.fromEntries([...perFile].map(([f, c]) => [f, `${c.a} / ${c.b}`])));
        expect(await texts(page, 'tests-honest-item')).toEqual(expect.arrayContaining([D.id['ui.tests.honest.isolation'], D.id['ui.tests.honest.cpu'], D.id['ui.tests.honest.ram']]));
        // 5.2a: a reload asks the server at load and shows the same result (the server keeps it)
        await page.reload();
        await until(async () => (await tid(page, 'tests-body').count()) === 1, 'after the reload the Test tab shows the result the server has', 60_000);
        expect(await tid(page, 'tests-num-pass').getAttribute('data-pass')).toBe(String(want.pass));
        expect(await tid(page, 'tests-num-pass').getAttribute('data-of')).toBe(String(want.of));
        expect(await one(page, 'tests-num-pass'), 'the text of the card "Test lulus" after the reload').toBe(cardText);
        expect(await tid(page, 'tests-empty').count()).toBe(0);
        expect(await csp(page)).toEqual([]);
        expect(consoleProblems(log, ['404 /api/tests'])).toEqual([]);
      } finally {
        await context.close();
        await browser.close().catch(() => undefined);
        await srv.close();
        await cleanBuild();
      }
    },
    300_000,
  );
});

// ================================================================ AC3: C7 / C8 / C12 / C13 / C14
describe('C7: 5000 tests in 1000 files', () => {
  const budget = browserRenderBudgetMs();
  const big = (): any => {
    const tests: any[] = [];
    for (let f = 0; f < 1000; f++) for (let i = 0; i < 5; i++) {
      const bad = f % 100 === 0 && i === 0;
      tests.push(tc(`pkg/f${String(f).padStart(4, '0')}.test.ts`, `file ${f} test ${i}`, bad ? 'fail' : 'pass', bad ? [['failed', `fail ${f}`]] : []));
    }
    return makeRun(tests);
  };
  it(`shows 200 rows in the active Test tab in under ${budget} ms after the answer arrives (best of 3 loads, the numbers are in the message), only 200 rows are in the DOM, "show more" adds 200`, async () => {
    const run = big();
    // Start point (verified below): `responseEnd` of the answer that carries the 5000 tests, in the page's own clock. Stop point: the first frame after the first of the 200 rows
    // is VISIBLE in the ACTIVE Test tab (the tab is opened and shows its empty state BEFORE the answer arrives, so nothing is hidden when the rows come).
    const init = `${COUNT_TESTS_READ}
      (() => {
        window.__done = 0; window.__armed = false;
        const check = () => {
          if (window.__armed) return;
          const rows = document.querySelectorAll('[data-testid="tests-row"]');
          if (rows.length < 200) return;
          const r = rows[0].getBoundingClientRect();
          if (!rows[0].checkVisibility() || r.width <= 0 || r.height <= 0) return;
          window.__armed = true;
          requestAnimationFrame(() => { window.__done = performance.now(); });
        };
        new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true });
      })();`;
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      R.fake().replies['GET /api/tests'] = errorReply(404, 'not.ready'); // before the job: nothing yet (the 404 at load)
      const { page, context } = await open({ init });
      try {
        await untilRead(page, 1, 'the 404 at load');
        await openResultTab(page, 'tests');
        expect(await tid(page, 'tests-empty').isVisible(), 'precondition: the Test tab is active and shows its empty state when the answer arrives').toBe(true);
        expect(await page.evaluate(() => (window as any).__done), 'precondition: the timer has not fired yet').toBe(0);
        R.fake().replies['GET /api/tests'] = testsReply(run);
        finishTestJob();
        await page.waitForFunction(() => (window as any).__done > 0, null, { timeout: 30_000 });
        const t = await page.evaluate(() => {
          const e = performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/tests')).pop() as PerformanceResourceTiming | undefined;
          if (e === undefined || !(e.responseEnd > 0)) throw new Error('the resource entry of the answer is missing: the start point is not verified');
          if (e.responseEnd > (window as any).__done) throw new Error('the start point is after the stop point');
          return (window as any).__done - e.responseEnd;
        });
        expect(await page.evaluate(() => performance.getEntriesByType('resource').filter((r) => r.name.endsWith('/api/tests')).length), 'precondition: the load answer and the job answer are both entries').toBe(2);
        times.push(Math.round(t));
        expect(await tid(page, 'tests-row').count(), 'only the first 200 rows are in the DOM').toBe(200);
        expect(await tid(page, 'tests-num-pass').getAttribute('data-of')).toBe('5000');
        expect(await one(page, 'tests-rows-shown')).toBe(D.id['ui.tests.shown']!.replace('{0}', '200').replace('{1}', '1000'));
        if (i === 0) {
          await tid(page, 'tests-rows-more').click();
          await until(async () => (await tid(page, 'tests-row').count()) === 400, 'show more adds 200 rows');
          expect(await tid(page, 'tests-failure').count(), '10 tests fail: all of them are listed').toBe(10);
        }
      } finally {
        await context.close();
      }
    }
    console.info(`C7 ms: ${JSON.stringify(times)}`);
    expect(Math.min(...times), `ms from the end of the answer to the first frame with 200 rows VISIBLE in the active Test tab: ${JSON.stringify(times)}; budget ${budget} ms`).toBeLessThan(budget);
  }, 120_000);
});

describe('paging starts again at 200 for a new run (reviewer r2 B1)', () => {
  /** 1000 files, 1 test each: every 4th file fails (250 failed tests), the next every 4th is flaky (250 flaky tests); `tag` makes run B a different result */
  const run = (tag: string): any => {
    const tests: any[] = [];
    for (let f = 0; f < 1000; f++) {
      const file = `pkg${tag}/f${String(f).padStart(4, '0')}.test.ts`;
      if (f % 4 === 0) tests.push(tc(file, `${tag} fail ${f}`, 'fail', [['failed', `${tag} message ${f}`]]));
      else if (f % 4 === 1) tests.push(tc(file, `${tag} flaky ${f}`, 'flaky', [['failed', 'x'], ['passed']]));
      else tests.push(tc(file, `${tag} ok ${f}`, 'pass'));
    }
    return makeRun(tests, { exitCode: 1 });
  };
  it('expand the table, the failed list and the flaky list of run A; the result of run B starts at 200 / 200 / 200 again, and can be expanded again', async () => {
    const { page, context } = await showRun(run('A'), { locale: 'id-ID' });
    try {
      const counts = (): Promise<number[]> => Promise.all(['tests-row', 'tests-failure', 'tests-flaky-item'].map((id) => tid(page, id).count()));
      expect(await counts(), 'precondition: run A starts at 200 / 200 / 200').toEqual([200, 200, 200]);
      await tid(page, 'tests-rows-more').click();
      await tid(page, 'tests-failures-more').click();
      await tid(page, 'tests-flaky-more').click();
      await until(async () => (await counts()).join() === '400,250,250', 'the three lists are expanded (400 / 250 / 250)');
      // run B arrives (a different result): the job ends again and the server now has B
      R.fake().replies['GET /api/tests'] = testsReply(run('B'));
      finishTestJob();
      await untilRead(page, 3, 'the answer of run B');
      await until(async () => ((await tid(page, 'tests-failure-name').first().textContent()) ?? '').startsWith('B fail'), 'run B is on screen');
      expect(await counts(), 'run B starts at 200 / 200 / 200 again, not at the 400 / 250 / 250 the user opened for run A').toEqual([200, 200, 200]);
      expect(await one(page, 'tests-rows-shown')).toBe(D.id['ui.tests.shown']!.replace('{0}', '200').replace('{1}', '1000'));
      await tid(page, 'tests-rows-more').click();
      await until(async () => (await tid(page, 'tests-row').count()) === 400, 'run B can be expanded again');
    } finally {
      await context.close();
    }
  });
});

describe('C8: hostile text from the project is only text', () => {
  const HOSTILE = {
    img: '<img src=x onerror="window.__pwned=1">',
    script: '</script><script>window.__pwned=1</script>',
    svg: '"><svg onload=window.__pwned=1>',
    tmpl: '{{constructor.constructor("window.__pwned=1")()}}',
    bidi: 'evil‮gnp.js‬',
    ctl: 'ctl\u0001\u0007\u001b[31m red \u0000end',
    long: 'W'.repeat(2048),
  };
  it('names, file paths, messages with HTML / bidi / control characters / 2 KiB are shown as text: no new element, no script ran, no CSP violation', async () => {
    const run = makeRun(
      [
        tc(`${HOSTILE.script}/${HOSTILE.bidi}.test.ts`, HOSTILE.img, 'fail', [['failed', `${HOSTILE.svg} ${HOSTILE.ctl}\n${HOSTILE.long}`]]),
        tc(`${HOSTILE.tmpl}.test.ts`, `${HOSTILE.bidi} ${HOSTILE.long}`, 'flaky', [['failed', HOSTILE.img], ['passed']]),
      ],
      { diagnostics: [{ code: HOSTILE.img, severity: 'warn', args: [HOSTILE.script] }] },
      [
        { file: `${HOSTILE.script}/${HOSTILE.bidi}.test.ts`, status: 'failed' },
        { file: `${HOSTILE.tmpl}.test.ts`, status: 'passed' },
        { file: HOSTILE.svg, status: 'error', message: HOSTILE.img },
      ],
    );
    const { page, context, log } = await showRun(run, { locale: 'id-ID' });
    try {
      const names = await tid(page, 'tests-failure-name').allTextContents();
      expect(names, 'the plain-text name is exactly the string').toContain(HOSTILE.img);
      // what `Safe` shows for a string: every bidi control is written out as a visible mark and the raw character stays only inside its own <bdi>
      const safeText = (v: string): string => v.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, (c) => `\u2039U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}\u203A${c}`);
      // the 2 KiB message is on screen WHOLE, as text, in the order and with the characters it has (HTML, control characters, a line break, 2048 W)
      const longMessage = `${HOSTILE.svg} ${HOSTILE.ctl}\n${HOSTILE.long}`;
      const messages = await tid(page, 'tests-failure-message').allTextContents();
      expect(messages, 'the long message appears whole').toContain(longMessage);
      expect(messages.find((m: string) => m === longMessage)!.length).toBeGreaterThan(2048);
      expect(messages).toContain(HOSTILE.img);
      // the flaky name (bidi + 2 KiB) and the failed test's file path (HTML + bidi) are whole too
      expect(await tid(page, 'tests-flaky-item').locator('b').allTextContents()).toEqual([safeText(`${HOSTILE.bidi} ${HOSTILE.long}`)]);
      expect(await tid(page, 'tests-failure-file').allTextContents()).toContain(safeText(`${HOSTILE.script}/${HOSTILE.bidi}.test.ts`));
      const inner = await page.evaluate(() => {
        const body = document.querySelector('[data-testid=tests-body]')!;
        const svgs = [...body.querySelectorAll('svg')];
        return {
          // the ONLY elements of these kinds that may exist are the fail icons the component draws itself: a direct child of a failure card, hidden from readers, no attribute but the ones of the icon
          bad: [...body.querySelectorAll('img, script, svg, iframe, style, link, object, embed, form, input')]
            .filter((e) => !(e.tagName.toLowerCase() === 'svg' && e.matches('li[data-testid=tests-failure] > svg[aria-hidden=true]') && [...e.attributes].every((a) => ['width', 'height', 'viewBox', 'aria-hidden', 'focusable', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].includes(a.name))))
            .map((e) => e.tagName),
          icons: svgs.length,
          failures: body.querySelectorAll('li[data-testid=tests-failure]').length,
          pwned: (window as any).__pwned,
          nameKids: [...document.querySelectorAll('[data-testid=tests-failure-name]')].map((e) => e.children.length),
        };
      });
      expect(inner.icons, 'one icon per failure card, nothing else drawn as svg').toBe(inner.failures);
      expect(inner.failures, 'precondition: the file that could not run and the failed test').toBe(2);
      expect(inner.nameKids, 'a name without a bidi control has no child element (plain text only)').toEqual([0, 0]);
      expect(inner.bad, 'no element was made out of the text').toEqual([]);
      expect(inner.pwned).toBeUndefined();
      // the file-error row and the bidi name: the bidi control is written out as a mark (Safe), the page is not reordered
      const body = (await tid(page, 'tests-body').textContent()) ?? '';
      expect(body).toContain('‹U+202E›');
      expect(await tid(page, 'tests-row').count()).toBe(3);
      // 2 KiB does not widen the page
      const m = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, inner: innerWidth, panel: (document.querySelector('[data-testid=panel-result] .pnl-b') as HTMLElement).scrollWidth, panelClient: (document.querySelector('[data-testid=panel-result] .pnl-b') as HTMLElement).clientWidth }));
      expect(m.doc).toBeLessThanOrEqual(m.inner);
      expect(m.panel).toBeLessThanOrEqual(m.panelClient + 1);
      expect(await csp(page)).toEqual([]);
      quiet(log);
    } finally {
      await context.close();
    }
  });
});

describe('C12: the language changes while the panel is open', () => {
  it('every label of the tab follows the language (id -> en -> es), numbers and file names stay', async () => {
    const { page, context } = await showRun(mixed(), { locale: 'id-ID' });
    try {
      for (const l of ['en', 'es', 'id'] as const) {
        await page.selectOption('[data-testid=lang-select]', l);
        await until(async () => (await one(page, 'tests-num-duration')) === formatDuration(l, 1234), `the duration is written for ${l}`);
        const d = D[l];
        expect(await nums(page), l).toEqual([[d['ui.tests.num.pass'], '6 / 7'], [d['ui.tests.num.actions'], '–'], [d['ui.tests.num.duration'], formatDuration(l, 1234)]]);
        expect(await texts(page, 'tests-honest-item'), l).toEqual(['isolation', 'cpu', 'ram', 'timedOut', 'truncated'].map((k) => d[`ui.tests.honest.${k}`]));
        expect(await tid(page, 'tests-files').locator('h3').textContent(), l).toBe(d['ui.tests.files.title']);
        expect(await tid(page, 'tests-table').locator('thead th').allTextContents(), l).toEqual([d['ui.tests.files.file'], d['ui.tests.files.passed'], d['ui.tests.files.status']]);
        expect(await tid(page, 'tests-fails').locator('h3').first().textContent(), l).toBe(d['ui.tests.fails.title']);
        expect(await texts(page, 'tests-flaky-line'), l).toEqual([d['ui.tests.flaky.line']!.replace('{0}', '3')]);
        expect(await texts(page, 'tests-row-flaky'), l).toEqual([d['ui.tests.flakyBadge']!.replace('{0}', '1')]);
        expect(await texts(page, 'tests-diagnostic'), l).toEqual([d['code.tests.none']]);
        expect((await texts(page, 'tests-row'))[0], l).toContain('src/bad.test.ts');
      }
    } finally {
      await context.close();
    }
  });
});

describe('C13 / C14: contrast and reduced motion', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`${scheme}: the text of the cards, honest line, table, badges, failed and flaky lists is >= 4.5:1`, async () => {
      const { page, context } = await showRun(mixed(), { colorScheme: scheme });
      try {
        const sels = [
          '[data-testid=tests-nums] dt', '[data-testid=tests-num-pass]', '[data-testid=tests-num-actions]', '[data-testid=tests-num-duration]',
          '[data-testid=tests-honest-item]', '[data-testid=tests-diagnostic]', '[data-testid=tests-files] h3', '[data-testid=tests-table] thead th',
          '[data-testid=tests-row] th', '[data-testid=tests-row-pass]', '[data-testid=tests-row][data-status=failed] [data-testid=tests-row-status]',
          '[data-testid=tests-row][data-status=error] [data-testid=tests-row-status]', '[data-testid=tests-row][data-status=passed] [data-testid=tests-row-status]',
          '[data-testid=tests-row][data-status=skipped] [data-testid=tests-row-status]', '[data-testid=tests-row-flaky]',
          '[data-testid=tests-failure-name]', '[data-testid=tests-failure-file]', '[data-testid=tests-failure-message]',
          '[data-testid=tests-flaky-item] b', '[data-testid=tests-flaky-item] .mu', '[data-testid=tests-flaky-line]',
        ];
        for (const s of sels) {
          const el = page.locator(s).first();
          expect(await el.count(), `precondition: ${s} is drawn`).toBe(1);
          expect(await contrastOf(el, `${scheme} ${s}`), `${scheme} ${s}`).toBeGreaterThanOrEqual(4.5);
        }
        // the fail icon (not text): >= 3:1 against the red card it sits on
        const icon = page.locator('[data-testid=tests-failure] svg').first();
        expect(await icon.count(), 'precondition: the fail icon is drawn').toBe(1);
        expect(await contrastOf(icon, `${scheme} fail icon`), `${scheme} fail icon`).toBeGreaterThanOrEqual(3);
      } finally {
        await context.close();
      }
    });
    it(`${scheme}: the neutral lines ("not clean", "nothing ran") are >= 4.5:1`, async () => {
      for (const r of [makeRun([tc('a.test.ts', 'ok', 'pass')], { timedOut: true }), makeRun([])]) {
        const { page, context } = await showRun(r, { colorScheme: scheme });
        try {
          const el = page.locator('[data-testid=tests-neutral]');
          expect(await el.count(), 'precondition: the neutral line is drawn').toBe(1);
          expect(await contrastOf(el, `${scheme} neutral line`)).toBeGreaterThanOrEqual(4.5);
        } finally {
          await context.close();
        }
      }
    });
    it(`${scheme}: the "all tests passed" line and the "show more" button are >= 4.5:1`, async () => {
      const many = makeRun(Array.from({ length: 250 }, (_, i) => tc(`f${String(i).padStart(3, '0')}.test.ts`, 'ok', 'pass')));
      const { page, context } = await showRun(many, { colorScheme: scheme });
      try {
        for (const s of ['[data-testid=tests-allpass]', '[data-testid=tests-rows-more]', '[data-testid=tests-rows-shown]']) {
          const el = page.locator(s).first();
          expect(await el.count(), `precondition: ${s} is drawn`).toBe(1);
          expect(await contrastOf(el, `${scheme} ${s}`), `${scheme} ${s}`).toBeGreaterThanOrEqual(4.5);
        }
        // the focus ring of "Tampilkan lagi" (keyboard focus): a 2 px outline, >= 3:1 against the surface under it
        const more = tid(page, 'tests-rows-more');
        await more.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid')), 'precondition: the button has the focus').toBe('tests-rows-more');
        const ring = await more.evaluate((e: HTMLElement) => { const st = getComputedStyle(e); return { w: parseFloat(st.outlineWidth), style: st.outlineStyle }; });
        expect(ring.style, 'a visible outline (focus-visible)').not.toBe('none');
        expect(ring.w).toBeGreaterThanOrEqual(2);
        // a probe next to the button that has the colour of the outline: the same helper (`contrastOf`) then measures it against the background under the ring
        await more.evaluate((e: HTMLElement) => { const p = document.createElement('span'); p.setAttribute('data-testid', 'ring-probe'); p.textContent = 'x'; p.style.color = getComputedStyle(e).outlineColor; e.insertAdjacentElement('afterend', p); });
        expect(await contrastOf(tid(page, 'ring-probe'), `${scheme} focus ring of "Tampilkan lagi"`), `${scheme} focus ring`).toBeGreaterThanOrEqual(3);
        await tid(page, 'ring-probe').evaluate((e: Element) => e.remove());
      } finally {
        await context.close();
      }
    });
  }
  it('prefers-reduced-motion: no animation or transition is active on the parts of the Test tab (computed)', async () => {
    const { page, context } = await showRun(mixed(), { reducedMotion: 'reduce' });
    try {
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        const all = document.querySelectorAll('[data-testid=tests-body], [data-testid=tests-body] *');
        if (all.length < 20) throw new Error('precondition: the tab has content');
        for (const e of all) {
          const s = getComputedStyle(e);
          const anim = s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01;
          const trans = s.transitionDuration.split(',').some((d) => parseFloat(d) > 0.01);
          if (anim || trans) out.push(`${e.tagName}.${e.className} ${s.animationName} ${s.animationDuration} ${s.transitionDuration}`);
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
describe('AC4: empty, loading and error states', () => {
  it('empty: before any test job the tab says so (dictionary text) and its button opens the Work panel', async () => {
    const { page, context, log } = await open({ locale: 'id-ID' });
    try {
      await openResultTab(page, 'tests');
      expect(await one(page, 'tests-empty')).toContain(D.id['ui.tests.empty.title']);
      expect(await tid(page, 'tests-body').count()).toBe(0);
      expect(R.fake().count('GET', '/api/tests'), 'the page asks for tests once at load (5.2a)').toBe(1);
      await tid(page, 'tests-open-work').click();
      await tid(page, 'panel-work').waitFor({ state: 'visible' });
      quiet(log);
    } finally {
      await context.close();
    }
  });
  it('empty: the server answers 404 not.ready after a test job -> still the empty state, no error box', async () => {
    const { page, context } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the 404 at load');
      await openResultTab(page, 'tests');
      finishTestJob();
      await untilRead(page, 2, 'the 404 after the job');
      expect(await tid(page, 'tests-empty').count()).toBe(1);
      expect(await tid(page, 'error-box').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
  it('loading: while the request of GET /api/tests (at load) is open the tab shows the loading line; then the result replaces it', async () => {
    const gate = deferred<void>();
    R.fake().handlers.set('GET /api/tests', async () => {
      await gate.promise;
      return testsReply(makeRun([tc('a.test.ts', 'ok', 'pass')]));
    });
    const { page, context } = await open({ locale: 'id-ID' });
    try {
      await openResultTab(page, 'tests');
      await tid(page, 'tests-loading').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await one(page, 'tests-loading')).toBe(D.id['ui.tests.loading']);
      expect(await tid(page, 'tests-empty').count(), 'no empty state while it loads').toBe(0);
      gate.resolve();
      await tid(page, 'tests-body').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tid(page, 'tests-loading').count()).toBe(0);
    } finally {
      gate.resolve();
      await context.close();
    }
  });
  it('error: a failed answer shows the error box with its code, in the page language', async () => {
    R.fake().replies['GET /api/tests'] = errorReply(500, 'server.error');
    const { page, context, log } = await open({ locale: 'id-ID' });
    try {
      await untilRead(page, 1, 'the error answer at load');
      await openResultTab(page, 'tests');
      const box = tid(page, 'tests-body').or(tid(page, 'error-box'));
      await box.first().waitFor({ state: 'visible', timeout: 10_000 });
      expect(await tid(page, 'error-box').getAttribute('data-code')).toBe('server.error');
      expect(await one(page, 'error-box')).toContain(D.id['code.server.error']);
      expect(await tid(page, 'tests-body').count()).toBe(0);
      quiet(log, ['500 /api/tests']);
    } finally {
      await context.close();
    }
  });
});
