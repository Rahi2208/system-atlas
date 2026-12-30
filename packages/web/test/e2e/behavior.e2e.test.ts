/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: the behaviour of the screens in a REAL headless Chromium against a fake API server (test/e2e/helpers.ts):
// E100..E111, E114, E118 (and E104 with a controlled clock). The data comes from the REAL strict schemas (helpers), so a fixture cannot drift.
// UI contract pinned here (03-tests.md F40..F42): `data-testid` values `screen-no-token`, `screen-ended`, `screen-unsupported`, `conn-bar`
// (`data-state`), `job-analyze|job-test|job-record|job-cancel` (real `disabled`), `job-progress` (`data-step`, `aria-live`), `job-error`,
// `job-reason`, `toast` (`data-level`), `finding` (`data-source|severity|confidence|ignored`), `finding-title|where|source|severity|
// confidence|ignore|undo`, `candidate`, `ignored-group` (a <details>), `notes-box` (a <details>), `error-box` (`data-code`),
// `findings-loading`, `empty-findings`, `lang-select`, `theme-toggle`. Texts come from the dictionaries (`src/i18n/*.json`, keys in i18n.test.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { WEB, newToken } from '../helpers.ts';
import { cleanBuild, consoleProblems, count, errorReply, finding, findingsResponse, goldenGraphResponse, launchBrowser, makeFake, newUiPage, openPanel, session, text, tid, until } from './helpers.ts';
import type { FakeApi } from './helpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = dict('id');
const fill = (t: string, args: (string | number)[] = []): string => t.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? `{${i}}`));
const TOKEN = newToken();

let browser: any;
let fake: FakeApi;
let setup: Promise<void> | undefined;
// a failed build shows as a RED test in every test (not as skipped ones), so the setup runs from beforeEach, once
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

async function open(o: Parameters<typeof newUiPage>[1] = {}, hash = `#t=${TOKEN}`): Promise<{ page: any; context: any; log: any }> {
  const ui = await newUiPage(browser, o);
  await ui.page.goto(`${fake.origin}/${hash}`);
  return ui;
}
const ready = (page: any): Promise<any> => until(async () => (await count(page, 'finding')) > 0, 'the findings show', 30_000);
const quiet = (log: any, allow: string[] = []): void => {
  expect(consoleProblems(log, allow), 'console errors/warnings (a CSP violation shows up here too)').toEqual([]);
  expect(log.pageErrors).toEqual([]);
};
const api = (): number => fake.requests.length;

describe('E100, E101, E118: nothing to ask the server with', () => {
  it('E100 no fragment and nothing stored: the "open the address from your terminal" screen and ZERO api requests', async () => {
    const { page, context, log } = await open({}, '');
    try {
      await tid(page, 'screen-no-token').waitFor({ timeout: 20_000 });
      expect(await text(page, 'screen-no-token')).toContain(ID['ui.screen.noToken.title']);
      expect(api()).toBe(0);
      expect(await count(page, 'finding')).toBe(0);
      expect(await page.evaluate(() => [Object.keys(sessionStorage).length, document.documentElement.lang])).toEqual([0, 'id']);
      quiet(log);
    } finally {
      await context.close();
    }
  });

  it('E101 malformed fragments (short, long, two `#t=`, encoded, bad characters): the same screen, nothing stored, no request', async () => {
    const t = TOKEN;
    for (const hash of [`#t=${t.slice(0, 42)}`, `#t=${t}A`, `#t=${t}&t=${t}`, `#t=${t.slice(0, 40)}%41%41`, `#t=${t.slice(0, 42)}!`]) {
      const { page, context } = await open({}, hash);
      try {
        await tid(page, 'screen-no-token').waitFor({ timeout: 20_000 });
        expect(await page.evaluate(() => Object.keys(sessionStorage).length), hash).toBe(0);
      } finally {
        await context.close();
      }
    }
    expect(api()).toBe(0);
  });

  it('E118 a browser without streaming (`ReadableStream` removed): a clear "browser not supported" screen, not a blank page, and no request', async () => {
    const { page, context, log } = await open({ init: "Object.defineProperty(window, 'ReadableStream', { value: undefined, configurable: true });" });
    try {
      await tid(page, 'screen-unsupported').waitFor({ timeout: 20_000 });
      expect(await text(page, 'screen-unsupported')).toContain(ID['ui.screen.unsupported.title']);
      expect((await page.locator('body').innerText()).length).toBeGreaterThan(20);
      expect(api()).toBe(0);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('E102: a wrong or old token', () => {
  it('E102 every call is 401: ONE "session ended" screen, the stored token is cleared, no retry loop', async () => {
    const stale = newToken();
    const { page, context, log } = await newUiPage(browser, {});
    try {
      await page.goto(`${fake.origin}/#t=${stale}`);
      await tid(page, 'screen-ended').waitFor({ timeout: 20_000 });
      expect(await text(page, 'screen-ended')).toContain(ID['ui.screen.ended.title']);
      expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
      const seen = api();
      await new Promise((ok) => setTimeout(ok, 2500));
      expect(api(), 'no retry after the session ended').toBe(seen);
      expect(log.pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E102/E104 the server restarts with a new token while the page is open: the next reload of data gets 401 and the page says the session ended (and stops asking)', async () => {
    const { page, context } = await open();
    try {
      await ready(page);
      fake.replies['GET /api/findings'] = errorReply(401, 'auth.required');
      fake.job({ status: 'done' });
      await tid(page, 'screen-ended').waitFor({ timeout: 20_000 });
      const seen = api();
      await new Promise((ok) => setTimeout(ok, 2500));
      expect(api()).toBe(seen);
    } finally {
      await context.close();
    }
  });
});

describe('E103, E104: the connection bar', () => {
  it('E103 the server goes away: the bar says `down`, the page backs off (few requests), nothing is thrown; it comes back by itself when the server does, and the data is loaded again', async () => {
    const { page, context, log } = await open();
    try {
      await ready(page);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'live', 'the bar is live', 20_000);
      const port = fake.port;
      await fake.stop();
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'down', 'the bar says down', 20_000);
      const t0 = log.requests.length;
      await new Promise((ok) => setTimeout(ok, 5000));
      const attempts = log.requests.slice(t0).filter((r: any) => r.url().includes('/api/')).length;
      expect(attempts, 'backoff: at most a few attempts in 5 s while down').toBeLessThanOrEqual(5);
      fake.requests.length = 0;
      await fake.start(port);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'live', 'the bar is live again by itself', 40_000);
      await until(() => fake.count('GET', '/api/findings') > 0, 'the data is loaded again after the reconnect', 20_000);
      expect(log.pageErrors).toEqual([]);
      expect(await tid(page, 'finding').count()).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  it('E104 no heartbeat for 25 s (a controlled clock): `down`; and it recovers when the stream is back', async () => {
    const { page, context } = await open({ clock: true });
    try {
      await ready(page);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'live', 'live', 20_000);
      fake.eventsReply = errorReply(503, 'server.error'); // the next connection fails, so `down` stays visible
      await page.clock.runFor(20_000);
      expect(await tid(page, 'conn-bar').getAttribute('data-state'), '20 s of silence is not yet down').toBe('live');
      await page.clock.runFor(6_000);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'down', 'down after more than 25 s without a heartbeat', 20_000);
      fake.eventsReply = undefined;
      await page.clock.runFor(20_000);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'live', 'live again', 30_000);
    } finally {
      await context.close();
    }
  });

  it('E104 the 5th client (429 sse.full): `down`, the translated reason is shown ONCE, the data still works', async () => {
    fake.eventsReply = errorReply(429, 'sse.full');
    const { page, context } = await open();
    try {
      await ready(page);
      await until(async () => (await tid(page, 'conn-bar').getAttribute('data-state')) === 'down', 'down', 20_000);
      const body: string = await page.locator('body').innerText();
      const reason = ID['code.sse.full']!;
      await until(async () => (await page.locator('body').innerText()).includes(reason), 'the reason is on the page', 10_000);
      expect(body.split(reason).length - 1 <= 1, 'shown once').toBe(true);
      const eventsAt = fake.count('GET', '/api/events');
      await new Promise((ok) => setTimeout(ok, 3000));
      expect(fake.count('GET', '/api/events') - eventsAt, 'no hammering after a 429').toBeLessThanOrEqual(0);
      expect(((await page.locator('body').innerText()).split(reason).length - 1) <= 1).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('E105, E106: the job buttons', () => {
  it('E105 happy-path: one click is ONE POST; steps show with their translated names and an aria-live region; buttons are off while it runs; cancel is ONE POST; `cancelled` brings the data again', async () => {
    const { page, context } = await open();
    try {
      await ready(page);
      await openPanel(page, 'work');
      await tid(page, 'job-analyze').dblclick(); // a double click
      await until(() => fake.count('POST', '/api/jobs') >= 1, 'POST /api/jobs', 10_000);
      await new Promise((ok) => setTimeout(ok, 400));
      expect(fake.count('POST', '/api/jobs'), 'a double click is one request').toBe(1);
      expect(JSON.parse(fake.requests.find((r) => r.method === 'POST' && r.path === '/api/jobs')!.body)).toEqual({ kind: 'analyze' });
      fake.job({ status: 'running', step: 'read' });
      await until(async () => (await tid(page, 'job-progress').getAttribute('data-step')) === 'read', 'the step shows', 10_000);
      expect(await text(page, 'job-progress')).toContain(ID['step.read']);
      expect(await tid(page, 'job-progress').getAttribute('aria-live')).toMatch(/^(polite|assertive)$/);
      for (const id of ['job-analyze', 'job-test', 'job-record']) expect(await tid(page, id).isDisabled(), `${id} is off while a job runs`).toBe(true);
      fake.job({ status: 'running', step: 'link' });
      await until(async () => (await tid(page, 'job-progress').getAttribute('data-step')) === 'link', 'the next step shows', 10_000);
      await tid(page, 'job-cancel').dblclick();
      await until(() => fake.count('POST', '/api/jobs/j-new/cancel') >= 1, 'POST cancel', 10_000);
      await new Promise((ok) => setTimeout(ok, 400));
      expect(fake.count('POST', '/api/jobs/j-new/cancel')).toBe(1);
      const before = fake.count('GET', '/api/findings');
      fake.job({ status: 'cancelled', step: null });
      await until(() => fake.count('GET', '/api/findings') > before, 'the findings are loaded again after the job ended', 10_000);
      await until(async () => (await tid(page, 'job-analyze').isEnabled()), 'the buttons are back', 10_000);
    } finally {
      await context.close();
    }
  });

  it('E105 `job.busy` (another tab or the CLI started one): a calm, translated message; `job.finished` on a late cancel: calm too (not an error style)', async () => {
    const { page, context, log } = await open();
    try {
      await ready(page);
      await openPanel(page, 'work');
      fake.replies['POST /api/jobs'] = errorReply(409, 'job.busy');
      await tid(page, 'job-analyze').click();
      await until(async () => (await page.getByTestId('toast').allInnerTexts()).join('|').includes(ID['code.job.busy']!), 'job.busy is shown, translated', 10_000);
      fake.reset();
      fake.job({ status: 'running', step: 'read' });
      await until(async () => (await tid(page, 'job-cancel').count()) > 0, 'the cancel button is there', 10_000);
      fake.replies['POST /api/jobs/j-new/cancel'] = errorReply(409, 'job.finished');
      await tid(page, 'job-cancel').click();
      await until(async () => (await page.getByTestId('toast').allInnerTexts()).join('|').includes(ID['code.job.finished']!), 'job.finished is shown, translated', 10_000);
      const level = await page.locator('[data-testid=toast]', { hasText: ID['code.job.finished']! }).first().getAttribute('data-level');
      expect(level, 'a late cancel is not an error').not.toBe('error');
      quiet(log, ['409 /api/jobs', '409 /api/jobs/j-new/cancel']);
    } finally {
      await context.close();
    }
  });

  it('E105 a failed job shows its error as code + args through the dictionary (app.unsupported ["run.json"], job.stuck)', async () => {
    const { page, context } = await open();
    try {
      await ready(page);
      for (const [code, args] of [['app.unsupported', ['run.json']], ['job.stuck', []]] as [string, string[]][]) {
        fake.replies['GET /api/jobs/j-new'] = { status: 200, body: { apiVersion: 1, id: 'j-new', kind: 'record', status: 'failed', step: 'record', startedAt: 1, endedAt: 2, error: { code, args }, diagnostics: [] } };
        fake.job({ kind: 'record', status: 'failed', step: 'record' });
        await until(async () => (await count(page, 'job-error')) > 0 && (await text(page, 'job-error')).includes(fill(ID[`code.${code}`]!, args)), `the ${code} error shows, translated`, 10_000);
        fake.job({ kind: 'record', status: 'running', step: 'record' });
        fake.job({ kind: 'record', status: 'done', step: null });
      }
    } finally {
      await context.close();
    }
  });

  it('E106 trust not granted: test and record are disabled WITH the reason on the page, the run.json hint is NOT shown (A-M4.3a-13), analyze works; no request goes out from a disabled button', async () => {
    fake.replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: false } }) };
    const { page, context } = await open();
    try {
      await ready(page);
      await openPanel(page, 'work');
      expect(await tid(page, 'job-test').isDisabled()).toBe(true);
      expect(await tid(page, 'job-record').isDisabled()).toBe(true);
      expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
      const body: string = await page.locator('body').innerText();
      expect(body).toContain(ID['ui.trust.reason']);
      expect(body).not.toContain(ID['ui.record.needsRunJson']);
      await tid(page, 'job-record').click({ force: true, timeout: 2000 }).catch(() => undefined);
      await new Promise((ok) => setTimeout(ok, 300));
      expect(fake.count('POST', '/api/jobs')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E106 trust granted: the run.json hint IS shown (A-M4.3a-13), the trust reason is not', async () => {
    const { page, context } = await open();
    try {
      await ready(page);
      await openPanel(page, 'work');
      expect(await tid(page, 'job-record').isEnabled()).toBe(true);
      const body: string = await page.locator('body').innerText();
      expect(body).toContain(ID['ui.record.needsRunJson']);
      expect(body).not.toContain(ID['ui.trust.reason']);
    } finally {
      await context.close();
    }
  });

  it('E106 a stale page that still thinks trust is granted gets 403 trust.required: the same message as the disabled button', async () => {
    fake.replies['POST /api/jobs'] = errorReply(403, 'trust.required');
    const { page, context } = await open();
    try {
      await ready(page);
      await openPanel(page, 'work');
      await tid(page, 'job-test').click();
      await until(async () => (await page.getByTestId('toast').allInnerTexts()).join('|').includes(ID['code.trust.required']!), 'trust.required is shown, translated', 10_000);
    } finally {
      await context.close();
    }
  });
});

describe('E107..E111: the findings area', () => {
  it('E107 the first analysis is still running (findings and graph 409 not.ready): a progress/"loading" area, NOT an error; when it ends the list appears', async () => {
    fake.replies['GET /api/findings'] = errorReply(409, 'not.ready');
    fake.replies['GET /api/graph'] = errorReply(409, 'not.ready');
    fake.replies['GET /api/session'] = { status: 200, body: session({ jobs: { running: { id: 'j-new', kind: 'analyze', status: 'running', step: 'read', startedAt: 1, diagnostics: [] } } }) };
    const { page, context, log } = await open();
    try {
      await tid(page, 'findings-loading').waitFor({ timeout: 20_000 });
      expect(await count(page, 'error-box')).toBe(0);
      expect(await tid(page, 'job-progress').getAttribute('data-step')).toBe('read');
      fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1), finding(2)]) };
      fake.replies['GET /api/graph'] = { status: 200, body: goldenGraphResponse() };
      fake.replies['GET /api/session'] = { status: 200, body: session() };
      fake.job({ status: 'done', step: null });
      await until(async () => (await count(page, 'finding')) === 2, 'the two findings show', 10_000);
      expect(await count(page, 'findings-loading')).toBe(0);
      quiet(log, ['409 /api/findings', '409 /api/graph']);
    } finally {
      await context.close();
    }
  });

  it('E108 the analysis failed (graph 422 stack.unsupported): a translated explanation in an error box, no blank page, the buttons still work', async () => {
    fake.replies['GET /api/graph'] = errorReply(422, 'stack.unsupported', ['nextjs']);
    fake.replies['GET /api/findings'] = errorReply(409, 'not.ready');
    const { page, context } = await open();
    try {
      await tid(page, 'error-box').first().waitFor({ timeout: 20_000 });
      expect(await tid(page, 'error-box').first().getAttribute('data-code')).toBe('stack.unsupported');
      expect(await text(page, 'error-box')).toContain(fill(ID['code.stack.unsupported']!, ['nextjs']));
      expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
      expect(await count(page, 'findings-loading'), 'a failed analysis is not "still loading"').toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E108/E-notes diagnostics are in ONE collapsible "Catatan" box, translated by code with their args; an unknown code is shown as the code itself (text, not markup)', async () => {
    fake.replies['GET /api/findings'] = {
      status: 200,
      body: findingsResponse([finding(1)], {
        diagnostics: [
          { code: 'ignore.invalid', severity: 'warn', args: [2] },
          { code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', 'client:a.js#f'] },
          { code: '<b>weird.code</b>', severity: 'warn', args: ['<img src=x onerror=window.__pwned=1>'] },
        ],
      }),
    };
    const { page, context } = await open();
    try {
      await ready(page);
      const box = tid(page, 'notes-box');
      expect(await count(page, 'notes-box'), 'one box').toBe(1);
      expect(await box.evaluate((e: Element) => e.tagName.toLowerCase())).toBe('details');
      expect((await box.locator('summary').textContent())?.trim()).toContain(ID['ui.notes']);
      await box.locator('summary').click();
      const t: string = await box.innerText();
      expect(t).toContain(fill(ID['code.ignore.invalid']!, [2]));
      expect(t).toContain('<b>weird.code</b>');
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(await box.locator('img, b').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E109 no findings: a friendly empty state that says what was checked (rule 204) and what was NOT (no recording = a guess from the code)', async () => {
    fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([]) };
    const { page, context } = await open();
    try {
      await tid(page, 'empty-findings').waitFor({ timeout: 20_000 });
      const t = await text(page, 'empty-findings');
      expect(t).toContain('204');
      expect(t).toMatch(/rekaman/i);
      expect(t).toMatch(/tebakan/i);
      expect(await count(page, 'finding')).toBe(0);
      expect(await count(page, 'error-box')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E110 code (a guess) and rec (seen at runtime) look clearly different and say so in WORDS: badge text from the dictionary, attributes, and a different colour', async () => {
    fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1), finding(2, { source: 'rec', severity: 'high', confidence: 'high', link: 'trace' })]) };
    const { page, context } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 2, 'two findings', 20_000);
      const code = page.locator('[data-testid=finding][data-source=code]');
      const rec = page.locator('[data-testid=finding][data-source=rec]');
      expect((await code.getByTestId('finding-source').textContent())?.trim()).toBe(ID['source.code']);
      expect((await rec.getByTestId('finding-source').textContent())?.trim()).toBe(ID['source.rec']);
      expect((await code.getByTestId('finding-severity').textContent())?.trim()).toBe(ID['severity.med']);
      expect((await rec.getByTestId('finding-severity').textContent())?.trim()).toBe(ID['severity.high']);
      expect((await code.getByTestId('finding-confidence').textContent())?.trim()).toBe(ID['confidence.med']);
      expect((await rec.getByTestId('finding-confidence').textContent())?.trim()).toBe(ID['confidence.high']);
      const style = (e: Element): string => getComputedStyle(e).backgroundColor + '|' + getComputedStyle(e).color;
      expect(await code.getByTestId('finding-source').evaluate(style)).not.toBe(await rec.getByTestId('finding-source').evaluate(style));
    } finally {
      await context.close();
    }
  });

  it('E111 "Bukan bug": ONE request even on a double click, NOT optimistic (the finding stays in the list until the server answers), then it moves into the collapsed ignored group; undo goes back the same way; 409 shows the translated reason and changes nothing', async () => {
    let gate!: () => void;
    const open1 = new Promise<void>((ok) => (gate = ok));
    fake.handlers.set('POST /api/ignore', async () => {
      await open1;
      return { status: 200, body: findingsResponse([finding(1, { ignored: true })]) };
    });
    const { page, context } = await open();
    try {
      await ready(page);
      await tid(page, 'finding-ignore').first().dblclick();
      await until(() => fake.count('POST', '/api/ignore') >= 1, 'POST /api/ignore', 10_000);
      await new Promise((ok) => setTimeout(ok, 400));
      expect(fake.count('POST', '/api/ignore'), 'one request').toBe(1);
      expect(JSON.parse(fake.requests.find((r) => r.path === '/api/ignore')!.body)).toEqual({ rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 });
      expect(await page.locator('[data-testid=finding][data-ignored=false]').count(), 'not optimistic: still not ignored before the answer').toBe(1);
      gate();
      await until(async () => (await page.locator('[data-testid=finding][data-ignored=true]').count()) === 1 && (await page.locator('[data-testid=finding][data-ignored=false]').count()) === 0, 'it moved to the ignored group', 10_000);
      const group = tid(page, 'ignored-group');
      expect(await group.evaluate((e: Element) => (e as HTMLDetailsElement).open)).toBe(false);
      await group.locator('summary').click();
      fake.handlers.set('DELETE /api/ignore', () => ({ status: 200, body: findingsResponse([finding(1)]) }));
      await tid(page, 'finding-undo').first().click();
      await until(async () => (await page.locator('[data-testid=finding][data-ignored=false]').count()) === 1, 'undo moved it back', 10_000);
      expect(JSON.parse(fake.requests.find((r) => r.method === 'DELETE')!.body)).toEqual({ rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 });
      fake.handlers.set('POST /api/ignore', () => errorReply(409, 'ignore.unreadable'));
      await tid(page, 'finding-ignore').first().click();
      await until(async () => (await page.getByTestId('toast').allInnerTexts()).join('|').includes(ID['code.ignore.unreadable']!), 'the 409 reason is shown, translated', 10_000);
      expect(await page.locator('[data-testid=finding][data-ignored=false]').count(), 'nothing moved').toBe(1);
    } finally {
      await context.close();
    }
  });

  it('E111 an ignored finding never silently disappears: the group says how many it holds', async () => {
    fake.replies['GET /api/findings'] = { status: 200, body: findingsResponse([finding(1), finding(2, { ignored: true }), finding(3, { ignored: true })]) };
    const { page, context } = await open();
    try {
      await until(async () => (await count(page, 'finding')) === 3, 'three findings', 20_000);
      expect(await page.locator('[data-testid=finding][data-ignored=false]').count()).toBe(1);
      expect(await page.locator('[data-testid=ignored-group] [data-testid=finding][data-ignored=true]').count()).toBe(2);
      expect(await text(page, 'ignored-group')).toContain(fill(ID['ui.findings.ignoredGroup']!, [2]));
    } finally {
      await context.close();
    }
  });
});

describe('E114: language', () => {
  it('E114 the first language follows the browser (id-ID, en-US, es-MX, anything else = English); `lang` on <html> and the texts follow; the choice is remembered across a reload', async () => {
    for (const [locale, lang] of [['id-ID', 'id'], ['en-US', 'en'], ['es-MX', 'es'], ['fr-FR', 'en']] as const) {
      const { page, context } = await open({ locale });
      try {
        await ready(page);
        expect(await page.evaluate(() => document.documentElement.lang), locale).toBe(lang);
        expect((await text(page, 'job-record')).trim(), locale).toBe(dict(lang)['ui.job.record']);
      } finally {
        await context.close();
      }
    }
    const { page, context } = await open({ locale: 'id-ID' });
    try {
      await ready(page);
      await tid(page, 'lang-select').selectOption('es');
      await until(async () => (await page.evaluate(() => document.documentElement.lang)) === 'es', 'lang is es', 5000);
      expect((await text(page, 'job-record')).trim()).toBe(dict('es')['ui.job.record']);
      await page.reload();
      await ready(page);
      expect(await page.evaluate(() => document.documentElement.lang), 'remembered').toBe('es');
      expect(await page.evaluate(() => Object.values(localStorage).includes('es'))).toBe(true);
      expect(await page.evaluate(() => Object.values(localStorage).join('|')).then((v: string) => v.includes(TOKEN))).toBe(false);
    } finally {
      await context.close();
    }
  });

  it('E114 every finding message shows in the chosen language (the rule text is the dictionary text with the args in)', async () => {
    const { page, context } = await open({ locale: 'en-US' });
    try {
      await ready(page);
      const f = finding(1);
      const expected = fill(dict('en')['msg.rule.noJson204']!, f.message.args);
      expect((await text(page, 'finding-title')).trim()).toContain(expected);
      await tid(page, 'lang-select').selectOption('id');
      await until(async () => (await text(page, 'finding-title')).includes(fill(ID['msg.rule.noJson204']!, f.message.args)), 'the title is Indonesian now', 5000);
    } finally {
      await context.close();
    }
  });
});
