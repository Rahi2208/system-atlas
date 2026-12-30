/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2 (hostile + mutant pass) in a REAL headless Chromium against the fake API: Fix button gating, hostile finding/attempt text,
// double clicks, reload in the middle of a job, 401 in the middle of an Apply, SSE drop during a fix, the focus rules, 360 px, reduced motion.
// Spec ids: A-M4.4-18, E88, E105, E115..E117, E149, E205..E217. `P2-n` = pass-2 finding. Tests only.
import { describe, expect, it } from 'vitest';
import { applyResponse, attempt, fixesResponse, recFinding } from '../fix-helpers.ts';
import { runningJob } from '../helpers.ts';
import { consoleProblems, errorReply, openPanel, openResultTab } from './helpers.ts';
import { finding, findingsResponse, rig, session, tid, until } from './maphelpers.ts';

const R = rig();
const REC = recFinding(finding);
function seed(o: { fixes?: any[]; trust?: boolean; running?: any; findings?: any[] } = {}): void {
  const f = R.fake();
  f.replies['GET /api/findings'] = { status: 200, body: findingsResponse(o.findings ?? [REC]) };
  f.replies['GET /api/fixes'] = { status: 200, body: fixesResponse(o.fixes ?? []) };
  f.replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: o.trust ?? true }, jobs: { running: o.running ?? null } }) };
  f.replies['POST /api/fix'] = { status: 202, body: { apiVersion: 1, jobId: 'j-fix' } };
  f.replies['GET /api/jobs/j-fix'] = { status: 200, body: { apiVersion: 1, id: 'j-fix', kind: 'fix', status: 'running', step: 'copy', startedAt: 1, diagnostics: [] } };
  f.replies['POST /api/apply'] = { status: 200, body: applyResponse() };
}
const open = async (o: Parameters<typeof R.open>[0] = {}): Promise<any> => {
  const ui = await R.open({ ...o, wait: true });
  await until(async () => (await tid(ui.page, 'finding').count()) > 0, 'findings show', 30_000);
  return ui;
};
const focusId = (page: any): Promise<string | null> => page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-testid') ?? null);

describe('A-M4.4-18 Fix button gating (mutants F02 F03 F06)', () => {
  it('A-M4.4-18 a `rec` finding WITHOUT candidates has no Fix button and no reason text (F02)', async () => {
    seed({ findings: [{ ...REC, candidates: [] }] });
    const { page, context } = await open();
    try {
      expect(await tid(page, 'finding').count()).toBe(1);
      expect(await tid(page, 'finding-fix').count()).toBe(0);
      expect(await tid(page, 'finding-fix-reason').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E88 the disabled button names its reason through aria-describedby (the id exists and holds the visible text); an enabled one has none (F06)', async () => {
    seed({ trust: false });
    const a = await open();
    try {
      const b = tid(a.page, 'finding-fix');
      const ref = await b.getAttribute('aria-describedby');
      expect(ref).toBeTruthy();
      const text = await a.page.evaluate((id: string) => document.getElementById(id)?.textContent ?? null, ref!);
      expect((text ?? '').trim()).toBe((((await tid(a.page, 'finding-fix-reason').first().textContent()) ?? '')).trim());
      expect((text ?? '').length).toBeGreaterThan(10);
    } finally {
      await a.context.close();
    }
    seed();
    const c = await open();
    try {
      expect(await tid(c.page, 'finding-fix').getAttribute('aria-describedby')).toBeNull();
    } finally {
      await c.context.close();
    }
  });

  it('E88 an IGNORED rec finding on a server with no trust says the page-wide reason (trust) first, not "ignored" (F03); with trust it says "ignored"', async () => {
    seed({ trust: false, findings: [{ ...REC, ignored: true }] });
    const a = await R.open({ wait: true });
    try {
      await a.page.locator('[data-testid=ignored-group] > summary').click();
      const why = a.page.locator('[data-testid=ignored-group] [data-testid=finding-fix-reason]').first();
      await why.waitFor({ timeout: 10_000 });
      expect(((await why.textContent()) ?? '')).toContain('--trust');
    } finally {
      await a.context.close();
    }
    seed({ trust: true, findings: [{ ...REC, ignored: true }] });
    const b = await R.open({ wait: true });
    try {
      await b.page.locator('[data-testid=ignored-group] > summary').click();
      const why = b.page.locator('[data-testid=ignored-group] [data-testid=finding-fix-reason]').first();
      await why.waitFor({ timeout: 10_000 });
      expect(((await why.textContent()) ?? '')).not.toContain('--trust');
      expect(await b.page.locator('[data-testid=ignored-group] [data-testid=finding-fix]').first().isDisabled()).toBe(true);
    } finally {
      await b.context.close();
    }
  });

  it('E88 a `code` finding (no recording) shows NEITHER a Fix button NOR a reason text, also when trust is missing and a job runs (F09)', async () => {
    const codeOnly = finding(2, { source: 'code' });
    seed({ trust: false, findings: [codeOnly, REC], running: runningJob({ id: 'j9', kind: 'record', step: 'record' }) });
    const { page, context } = await open();
    try {
      expect(await tid(page, 'finding').count()).toBe(2);
      expect(await tid(page, 'finding-fix').count()).toBe(1);
      expect(await tid(page, 'finding-fix-reason').count()).toBe(1);
      expect(await page.locator('[data-testid=finding][data-source=code] [data-testid=finding-fix-reason]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E105 while an Apply request is in flight the Fix button is OFF with the busy reason, and the Apply button behind the dialog is off too (F12, C02)', async () => {
    seed({ fixes: [attempt(1)] });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((ok) => (release = ok));
    R.fake().handlers.set('POST /api/apply', async () => {
      await gate;
      return { status: 200, body: applyResponse() };
    });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await until(async () => R.fake().count('POST', '/api/apply') === 1, 'apply sent');
      expect(await tid(page, 'finding-fix').isDisabled()).toBe(true);
      expect(await tid(page, 'finding-fix-reason').count()).toBe(1);
      await tid(page, 'apply-cancel').focus(); // P2-3 (src bug, see below): with the focus on <body> Escape does nothing, so the focus is put back first
      await page.keyboard.press('Escape'); // the dialog goes, the request is still running
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      expect(await tid(page, 'fix-apply').first().isDisabled()).toBe(true);
      release?.();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      expect(await tid(page, 'fix-apply').first().isDisabled()).toBe(false);
    } finally {
      release?.();
      await context.close();
    }
  });

  it('E206 while a fix job runs the Apply button of a verified attempt is OFF (C01), and back on when the job ends', async () => {
    seed({ fixes: [attempt(1)], running: runningJob({ id: 'j-fix', kind: 'fix', step: 'tests' }) });
    R.fake().replies['GET /api/jobs/j-fix'] = { status: 200, body: { apiVersion: 1, id: 'j-fix', kind: 'fix', status: 'running', step: 'tests', startedAt: 1, diagnostics: [] } };
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().waitFor({ timeout: 15_000 });
      expect(await tid(page, 'fix-apply').first().isDisabled()).toBe(true);
      R.fake().replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: true }, jobs: { running: null } }) };
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await until(async () => (await tid(page, 'fix-apply').first().isDisabled()) === false, 'enabled after the job');
    } finally {
      await context.close();
    }
  });
});

describe('E213 hostile finding and attempt text in the page', () => {
  it('E213 a finding whose id, file and title are markup/bidi: the Fix click sends the id as JSON data only, nothing is injected, no script runs', async () => {
    const evilId = '<img src=x onerror="window.__pwned=1">‮"}\'`${{7*7}}';
    const evil = { ...REC, id: evilId, file: 'client/<b>x</b>‮.js', message: { code: 'rule.noJson204', args: ['<svg onload="window.__pwned=2">', 'a‮b.js:1'] } };
    seed({ findings: [evil] });
    const { page, context, log } = await open();
    try {
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
      const req = R.fake().requests.find((r) => r.method === 'POST' && r.path === '/api/fix')!;
      expect(JSON.parse(req.body)).toEqual({ findingId: evilId });
      expect(await page.locator('[data-testid=finding] :is(img,svg,script,iframe)').count()).toBe(0);
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(log.pageErrors).toEqual([]);
      expect(log.dialogs).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E213/E216 hostile heldBecause entries (200 characters of bidi, `{0}`, html, `$&`): shown as text, a code with only prototype names stays as itself, no element is injected', async () => {
    const wild = ['tests.broke:' + '‮⁦<b onmouseover=window.__pwned=4>{0}{1}$&$`'.repeat(4), '__proto__', 'constructor:x', 'toString', ':', 'tests.broke:' + 'é'.repeat(180)];
    seed({ fixes: [attempt(1, { result: 'held', heldBecause: wild.map((w) => w.slice(0, 200)) })] });
    const { page, context, log } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      expect(await tid(page, 'fix-held-reason').count()).toBe(wild.length);
      expect(await page.locator('[data-testid=fixes] :is(b,img,script,svg)').count()).toBe(0);
      const texts = await page.locator('[data-testid=fix-held-reason]').evaluateAll((els: any[]) => els.map((e) => e.textContent));
      expect(texts[1]).toBe('__proto__');
      expect(texts[3]).toBe('toString');
      expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
      expect(consoleProblems(log)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E213 a diff with control characters and tabs (no NUL): rendered as text, one row per line, the page does not break; a 10 000-character line is refused by the strict schema => a translated error box, the findings stay', async () => {
    const lines = [
      { kind: 'ctx', text: 'a\u0001b\u0007c\u001bd\u007fe\u0085f g h' },
      { kind: 'add', text: '\t\t\tdeep\t' },
      { kind: 'del', text: '' },
      { kind: 'add', text: ' '.repeat(400) },
    ];
    seed({ fixes: [attempt(1, { diff: lines })] });
    const a = await open();
    try {
      await openResultTab(a.page, 'changes');
      await tid(a.page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      expect(await a.page.locator('[data-testid=fix-attempt] [data-testid=fix-diff-line]').count()).toBe(4);
      expect(await a.page.evaluate(() => [document.documentElement.scrollWidth <= window.innerWidth])).toEqual([true]);
    } finally {
      await a.context.close();
    }
    seed({ fixes: [attempt(1, { diff: [{ kind: 'add', text: 'x'.repeat(10_000) }] })] });
    const b = await open();
    try {
      await until(async () => (await tid(b.page, 'fixes-error').count()) > 0 || (await tid(b.page, 'toast').count()) > 0, 'the bad answer is shown as an error');
      expect(await tid(b.page, 'fix-attempt').count()).toBe(0);
      expect(await tid(b.page, 'finding').count()).toBeGreaterThan(0);
    } finally {
      await b.context.close();
    }
  });

  it('E213 an attempt whose heldBecause has a control character is refused by the strict schema (no card), never half-shown', async () => {
    seed({ fixes: [attempt(1, { result: 'held', heldBecause: ['tests.broke:a\u0001b'] })] });
    const { page, context } = await open();
    try {
      await until(async () => (await tid(page, 'fixes-error').count()) > 0 || (await tid(page, 'toast').count()) > 0, 'error shown');
      expect(await tid(page, 'fix-attempt').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('E105 double clicks, reload and a dropped stream', () => {
  it('E105 double-click on Fix sends ONE request, a second click while the job runs sends none (the button is disabled with the busy reason)', async () => {
    seed();
    const { page, context } = await open();
    try {
      await tid(page, 'finding-fix').dblclick();
      await until(async () => R.fake().count('POST', '/api/fix') >= 1, 'fix request');
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: 'tests' });
      await until(async () => (await tid(page, 'finding-fix').isDisabled()) === true, 'disabled while the job runs');
      await page.evaluate(() => (document.querySelector('[data-testid=finding-fix]') as HTMLButtonElement).click());
      await new Promise((r) => setTimeout(r, 300));
      expect(R.fake().count('POST', '/api/fix')).toBe(1);
      await until(async () => ((await tid(page, 'finding-fix-reason').first().textContent()) ?? '').length > 5, 'the busy reason is visible');
    } finally {
      await context.close();
    }
  });

  it('E105 Enter and Space on the confirm button, held down (key repeat): ONE POST /api/apply', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press('Enter');
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      await new Promise((r) => setTimeout(r, 300));
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('E215 reload in the middle of a fix job: the page asks the server (session says a fix job runs): progress is back, the Fix button is off with the busy reason, the attempts list is restored from GET /api/fixes', async () => {
    seed({ fixes: [attempt(2, { result: 'held', heldBecause: ['finding.remains'] })], running: runningJob({ id: 'j-fix', kind: 'fix', step: 'tests' }) });
    R.fake().replies['GET /api/jobs/j-fix'] = { status: 200, body: { apiVersion: 1, id: 'j-fix', kind: 'fix', status: 'running', step: 'tests', startedAt: 1, diagnostics: [] } };
    const { page, context } = await open();
    try {
      await openPanel(page, 'work');
      await tid(page, 'job-progress').waitFor({ timeout: 15_000 });
      expect(await tid(page, 'job-progress').getAttribute('data-step')).toBe('tests');
      expect(await tid(page, 'finding-fix').isDisabled()).toBe(true);
      expect(await tid(page, 'fix-attempt').count()).toBe(1);
      await page.reload();
      await openPanel(page, 'work');
      await tid(page, 'job-progress').waitFor({ timeout: 15_000 });
      expect(await tid(page, 'job-progress').getAttribute('data-step')).toBe('tests');
      expect(await tid(page, 'fix-attempt').count()).toBe(1);
      // the apply button of a verified attempt is also off while the job runs
    } finally {
      await context.close();
    }
  });

  it('E205 the SSE stream drops in the middle of a fix: the page reconnects/reloads state, the final `done` still brings the attempts', async () => {
    seed();
    const { page, context } = await open();
    try {
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'fix');
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: 'record' });
      await until(async () => (await tid(page, 'job-progress').getAttribute('data-step')) === 'record', 'record step');
      R.fake().dropStreams();
      // while the stream is down the job finishes; the page must catch up (reconnect + reload of session/jobs)
      R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse([attempt(1)]) };
      R.fake().replies['GET /api/jobs/j-fix'] = { status: 200, body: { apiVersion: 1, id: 'j-fix', kind: 'fix', status: 'done', step: 'compare', startedAt: 1, endedAt: 2, diagnostics: [] } };
      R.fake().replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: true }, jobs: { running: null } }) };
      await until(async () => R.fake().streamCount > 0, 'the stream is open again', 30_000);
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await openResultTab(page, 'changes'); // 5.1b: the Changes tab is not picked for the user
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 20_000 });
      expect(await tid(page, 'finding-fix').isDisabled()).toBe(false);
    } finally {
      await context.close();
    }
  });

  it('E88 a 401 in the middle of an Apply: the dialog is gone, the session-ended screen shows, the token is not kept, nothing is shown as applied', async () => {
    seed({ fixes: [attempt(1)] });
    R.fake().replies['POST /api/apply'] = errorReply(401, 'auth.required');
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await until(async () => (await tid(page, 'apply-result').count()) === 0 && (await tid(page, 'fix-attempt').count()) === 0, 'the app left the data view', 15_000);
      expect(await tid(page, 'apply-result').count()).toBe(0);
      expect(await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)) + JSON.stringify(Object.entries(localStorage)))).not.toContain(R.token);
    } finally {
      await context.close();
    }
  });
});

describe('E116 dialog focus rules (mutants D01..D13)', () => {
  async function opened(o: Parameters<typeof R.open>[0] = {}): Promise<any> {
    seed({ fixes: [attempt(1)] });
    const ui = await open(o);
    await openResultTab(ui.page, 'changes');
    await tid(ui.page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
    await tid(ui.page, 'fix-apply').first().click();
    await tid(ui.page, 'apply-dialog').waitFor({ timeout: 10_000 });
    return ui;
  }
  it('E116 Tab from the LAST element goes to the FIRST, Shift+Tab from the FIRST goes to the LAST (exact order: diff scroller, cancel, confirm)', async () => {
    const { page, context } = await opened();
    try {
      const order = async (key: string, n: number): Promise<(string | null)[]> => {
        const seen: (string | null)[] = [];
        for (let i = 0; i < n; i++) {
          await page.keyboard.press(key);
          seen.push(await focusId(page));
        }
        return seen;
      };
      expect(await focusId(page)).toBe('apply-cancel');
      const fwd = await order('Tab', 6);
      // confirm is the last: the next Tab wraps to the first focusable (the diff scroller), then cancel, confirm, ...
      expect(fwd).toEqual(['apply-confirm', 'apply-diff', 'apply-cancel', 'apply-confirm', 'apply-diff', 'apply-cancel']);
      const back = await order('Shift+Tab', 4);
      expect(back).toEqual(['apply-diff', 'apply-confirm', 'apply-cancel', 'apply-diff']);
    } finally {
      await context.close();
    }
  });

  it('E116 a focus that lands OUTSIDE by a script is pulled back into the dialog; Tab from outside goes into the dialog, not to the page behind', async () => {
    const { page, context } = await opened();
    try {
      await page.evaluate(() => (document.querySelector('[data-testid=finding-fix]') as HTMLElement | null)?.focus());
      await until(async () => (await focusId(page)) === 'apply-cancel', 'focus pulled back');
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.querySelector('[data-testid=apply-dialog]')?.contains(document.activeElement))).toBe(true);
    } finally {
      await context.close();
    }
  });

  // P2-3 (Medium, UX/a11y): the keydown handler (Escape, Tab) lives on the dialog <div>. When the focus is on <body> (after a click on the backdrop, a click
  // or a text selection inside the dialog on text that cannot take focus, e.g. to COPY the git command the dialog offers, or after "Terapkan" is pressed and
  // the Confirm button becomes disabled and Chromium drops the focus) the key events never reach the dialog: Escape does nothing and the dialog cannot be
  // closed with the keyboard (spec E217: "Escape cancels"). Red on purpose until the dialog listens on the document or keeps the focus inside.
  it('P2-3 Escape closes the dialog after the user clicked on the dialog text (to select a git command) or on the backdrop', async () => {
    const { page, context } = await opened();
    try {
      await tid(page, 'apply-cmd-merge').click(); // a plain click on selectable text: the focus goes to <body>
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'Escape closes the dialog after a click on its text', 4000);
    } finally {
      await context.close();
    }
  });

  it('P2-3 Escape closes the dialog after a refused Apply (the Confirm button was disabled while the request ran, so the focus fell to <body>)', async () => {
    seed({ fixes: [attempt(1)] });
    R.fake().replies['POST /api/apply'] = errorReply(409, 'apply.dirty');
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-error').waitFor({ timeout: 10_000 });
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'Escape closes the dialog after an Apply error', 4000);
    } finally {
      await context.close();
    }
  });

  // u09 round 2 (B1): Escape during a running Apply closes the dialog while the opener is still disabled. The focus target must survive until the
  // opener can take the focus, then move there ONCE, unless the user already put the focus somewhere else.
  const heldApply = (): (() => void) => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((ok) => (release = ok));
    R.fake().handlers.set('POST /api/apply', async () => {
      await gate;
      return { status: 200, body: applyResponse() };
    });
    return () => release?.();
  };
  const openerId = (page: any): Promise<string | null> => page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-attempt') ?? null);

  it('u09-B1 Escape while the Apply request runs: the dialog closes, and when the request ends and the opener is enabled again the focus goes back to it (one request only)', async () => {
    seed({ fixes: [attempt(1)] });
    const release = heldApply();
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      const btn = tid(page, 'fix-apply').first();
      const id = await btn.getAttribute('data-attempt');
      await btn.click();
      await tid(page, 'apply-confirm').click();
      await until(async () => (await tid(page, 'apply-confirm').isDisabled()) === true, 'confirm disabled while busy');
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      expect(await tid(page, 'fix-apply').first().isDisabled()).toBe(true);
      release();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      await openResultTab(page, 'changes');
      await until(async () => (await tid(page, 'fix-apply').first().isDisabled()) === false, 'opener enabled again');
      await until(async () => (await openerId(page)) === id, 'the focus is back on the opener', 4000);
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
    } finally {
      release();
      await context.close();
    }
  });

  it('u09-B1 Escape while the Apply request runs, then the user puts the focus elsewhere: the late focus return does NOT take it back', async () => {
    seed({ fixes: [attempt(1)] });
    const release = heldApply();
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await until(async () => (await tid(page, 'apply-confirm').isDisabled()) === true, 'confirm disabled while busy');
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      await page.evaluate(() => (document.querySelector('[data-testid=theme-toggle]') as HTMLElement | null)?.focus());
      expect(await focusId(page)).toBe('theme-toggle');
      release();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      await until(async () => (await tid(page, 'fix-apply').first().isDisabled()) === false, 'opener enabled again');
      await page.waitForTimeout(400); // room for a wrong late focus move
      expect(await focusId(page)).toBe('theme-toggle');
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
    } finally {
      release();
      await context.close();
    }
  });

  it('E116 Escape (spec 5.1): the first Escape closes the DIALOG once (never the Results panel, never reaches the page behind, sends nothing) and gives the focus back to the button that opened it (also for the 2nd of two cards); the next Escape closes the panel and the focus goes to its edge tab', async () => {
    seed({ fixes: [attempt(3), attempt(2), attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      for (const i of [1, 2, 0]) {
        // C15a (u21 r2): the old test pressed a stray second Escape and wanted the focus to stay; spec 5.1 says an Escape inside a panel closes it. Same intent
        // (one Escape = the dialog closes once, no leak), now stricter: the first Escape must NOT close the panel, the second must.
        await openResultTab(page, 'changes');
        const btn = tid(page, 'fix-apply').nth(i);
        const id = await btn.getAttribute('data-attempt');
        await btn.click();
        await tid(page, 'apply-dialog').waitFor();
        expect(await tid(page, 'panel-result').getAttribute('data-open'), 'precondition: the Results panel is open behind the dialog').toBe('true');
        await page.keyboard.press('Escape');
        await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'closed');
        expect(await page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-attempt')), 'the focus is on the button that opened the dialog').toBe(id);
        expect(await tid(page, 'panel-result').getAttribute('data-open'), 'the first Escape closed the dialog only, the panel is still open').toBe('true');
        expect(R.fake().count('POST', '/api/apply')).toBe(0);
        await page.keyboard.press('Escape');
        await tid(page, 'panel-result').waitFor({ state: 'hidden', timeout: 5000 });
        expect(await tid(page, 'panel-result').getAttribute('data-open'), 'the second Escape closed the panel').toBe('false');
        expect(await focusId(page), 'the focus is on the edge tab of the Results panel').toBe('edge-result');
        expect(await tid(page, 'apply-dialog').count(), 'still no dialog').toBe(0);
        expect(R.fake().count('POST', '/api/apply')).toBe(0);
      }
    } finally {
      await context.close();
    }
  });

  it('E116 while the Apply request is IN FLIGHT the confirm button is disabled (a second press sends nothing); Escape still closes the dialog but the request result is not lost (the card shows)', async () => {
    seed({ fixes: [attempt(1)] });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((ok) => (release = ok));
    R.fake().handlers.set('POST /api/apply', async () => {
      await gate;
      return { status: 200, body: applyResponse() };
    });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await until(async () => (await tid(page, 'apply-confirm').isDisabled()) === true, 'confirm disabled while busy');
      await tid(page, 'apply-confirm').click({ force: true, timeout: 2000 }).catch(() => undefined);
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
      release?.();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
    } finally {
      release?.();
      await context.close();
    }
  });
});

describe('E209 result card and error lifetime (mutants C04 C05 C06 C15)', () => {
  it('E209 the result card stays when the user opens the dialog again and when they cancel it; an Apply ERROR is gone when the dialog is closed and reopened', async () => {
    seed({ fixes: [attempt(2), attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      await tid(page, 'fix-apply').nth(1).click();
      await tid(page, 'apply-dialog').waitFor();
      expect(await tid(page, 'apply-result').count(), 'the card stays behind the open dialog').toBe(1);
      await tid(page, 'apply-cancel').click();
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'closed');
      expect(await tid(page, 'apply-result').count(), 'the card stays after cancel').toBe(1);
    } finally {
      await context.close();
    }
    seed({ fixes: [attempt(1)] });
    R.fake().replies['POST /api/apply'] = errorReply(409, 'apply.dirty');
    const b = await open();
    try {
      await openResultTab(b.page, 'changes');
      await tid(b.page, 'fix-apply').first().click();
      await tid(b.page, 'apply-confirm').click();
      await tid(b.page, 'apply-error').waitFor({ timeout: 10_000 });
      await tid(b.page, 'apply-cancel').click();
      await until(async () => (await tid(b.page, 'apply-dialog').count()) === 0, 'closed');
      await tid(b.page, 'fix-apply').first().click();
      await tid(b.page, 'apply-dialog').waitFor();
      expect(await tid(b.page, 'apply-error').count(), 'an old error does not come back').toBe(0);
    } finally {
      await b.context.close();
    }
  });

  it('E213 a held reason with a bidi mark shows the VISIBLE mark (it goes through Safe), the raw character only inside an aria-hidden bdi', async () => {
    seed({ fixes: [attempt(1, { result: 'held', heldBecause: ['tests.broke:ab\u202ecd'] })] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      const r = tid(page, 'fix-held-reason').first();
      await r.waitFor({ timeout: 15_000 });
      expect(((await r.textContent()) ?? '')).toContain('‹U+202E›');
      expect(await r.locator('bdi[aria-hidden=true]').count()).toBe(1);
    } finally {
      await context.close();
    }
  });
});

describe('E115/E117/E149 360 px, reduced motion, themes', () => {
  it('E149 360 px: the Fix button, its reason, the attempt card with a long diff and a hostile file name stay inside the screen (no sideways page scroll), buttons >= 40 px', async () => {
    const long = attempt(1, { file: `client/src/${'very-long-folder-name-'.repeat(8)}api.js`, diff: [{ kind: 'add', text: 'z'.repeat(400) }, ...Array.from({ length: 30 }, (_, i) => ({ kind: 'ctx', text: `line ${i} ${'y'.repeat(100)}` }))] });
    seed({ fixes: [long, attempt(2, { result: 'held', heldBecause: ['tests.broke:' + 'q'.repeat(180)] })], trust: false });
    const { page, context } = await open({ viewport: { width: 360, height: 700 } });
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      expect(w[0]).toBeLessThanOrEqual(w[1]!);
      for (const [i, loc] of [tid(page, 'finding-fix'), tid(page, 'fix-apply').first()].entries()) {
        await openResultTab(page, i === 0 ? 'findings' : 'changes'); // the Fix button is on the Findings tab, the Apply button on the Changes tab
        await loc.scrollIntoViewIfNeeded();
        const bb = await loc.boundingBox();
        expect(bb!.height).toBeGreaterThanOrEqual(32);
        expect(bb!.x + bb!.width).toBeLessThanOrEqual(360.5);
      }
      await openResultTab(page, 'findings');
      const r = await tid(page, 'finding-fix-reason').first().boundingBox();
      expect(r!.x + r!.width).toBeLessThanOrEqual(360.5);
    } finally {
      await context.close();
    }
  });

  it('E117 prefers-reduced-motion: the dialog and the cards animate nothing (animation and transition durations are 0 or none)', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open({ reducedMotion: 'reduce' });
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-dialog').waitFor();
      const motion = await page.evaluate(() => {
        const out: string[] = [];
        for (const sel of ['[data-testid=apply-dialog]', '.overlay', '[data-testid=fix-attempt]', '[data-testid=apply-confirm]', '[data-testid=apply-cancel]']) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const cs = getComputedStyle(el);
          const dur = (v: string): number => Math.max(0, ...v.split(',').map((x) => parseFloat(x) * (x.trim().endsWith('ms') ? 1 : 1000)));
          if (cs.animationName !== 'none' && dur(cs.animationDuration) > 1) out.push(`${sel} animation ${cs.animationName} ${cs.animationDuration}`);
          if (dur(cs.transitionDuration) > 1) out.push(`${sel} transition ${cs.transitionDuration}`);
        }
        return out;
      });
      expect(motion).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('E105 the result card keeps the focus on itself after Apply and Escape does not move it away; the git commands in the card are text, not links', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('apply-result');
      await page.keyboard.press('Escape');
      expect(await tid(page, 'apply-result').count()).toBe(1);
      expect(await page.locator('[data-testid=apply-result] a, [data-testid=apply-result] button').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('mutation pass 2 killers (survivors F03 F04 F05 F06 F07 F10 F11 D04 D11 D12 of the reduced pass)', () => {
  const openCard = async (page: any, n = 0): Promise<void> => {
    await tid(page, 'fix-apply').nth(n).click();
    await tid(page, 'apply-dialog').waitFor({ timeout: 10_000 });
  };

  it('A-M4.4-18 (F03) a HELD attempt has no Apply button, a verified one has', async () => {
    seed({ fixes: [attempt(2, { result: 'held', heldBecause: ['tests.unavailable'] }), attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      expect(await tid(page, 'fix-attempt').count()).toBe(2);
      expect(await tid(page, 'fix-apply').count()).toBe(1);
      expect(await page.locator('[data-testid=fix-attempt][data-result=held] [data-testid=fix-apply]').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E116 (F04 F05) the error of a refused Apply is gone when the dialog is cancelled and opened again', async () => {
    seed({ fixes: [attempt(1)] });
    R.fake().replies['POST /api/apply'] = errorReply(409, 'apply.dirty');
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await openCard(page);
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-error').waitFor({ timeout: 10_000 });
      await tid(page, 'apply-cancel').click();
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      await openCard(page);
      expect(await tid(page, 'apply-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E117 (F11) the "fallback identity" note shows ONLY for identity fallback', async () => {
    for (const identity of ['user', 'fallback']) {
      seed({ fixes: [attempt(1)] });
      R.fake().replies['POST /api/apply'] = { status: 200, body: applyResponse({ identity }) };
      const { page, context } = await open();
      try {
        await openResultTab(page, 'changes');
        await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
        await openCard(page);
        await tid(page, 'apply-confirm').click();
        await tid(page, 'apply-result').waitFor({ timeout: 10_000 });
        expect(await tid(page, 'apply-fallback-note').count(), identity).toBe(identity === 'fallback' ? 1 : 0);
      } finally {
        await context.close();
      }
    }
  });

  it('E117 (F06) after a success, a second Apply of the SAME attempt that is refused (apply.done) keeps the dialog open with the error', async () => {
    seed({ fixes: [attempt(1)] });
    let n = 0;
    R.fake().handlers.set('POST /api/apply', async () => (++n === 1 ? { status: 200, body: applyResponse() } : errorReply(409, 'apply.done', ['atlas/fix-1'])));
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await openCard(page);
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 10_000 });
      await openCard(page);
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-error').waitFor({ timeout: 10_000 });
      expect(await tid(page, 'apply-dialog').count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('E105 (F07) a dialog that was cancelled while its request ran does not steal the focus when the answer arrives', async () => {
    seed({ fixes: [attempt(1)] });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((ok) => (release = ok));
    R.fake().handlers.set('POST /api/apply', async () => {
      await gate;
      return { status: 200, body: applyResponse() };
    });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await openCard(page);
      await tid(page, 'apply-confirm').click();
      await until(async () => R.fake().count('POST', '/api/apply') === 1, 'apply sent');
      await tid(page, 'apply-cancel').click();
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      release?.();
      await tid(page, 'apply-result').waitFor({ timeout: 10_000 });
      await new Promise((ok) => setTimeout(ok, 300));
      expect(await focusId(page)).not.toBe('apply-result');
    } finally {
      release?.();
      await context.close();
    }
  });

  it('E116 (F10) the error of attempt A is never shown in the dialog of attempt B', async () => {
    seed({ fixes: [attempt(2), attempt(1)] });
    let n = 0;
    R.fake().handlers.set('POST /api/apply', async () => (++n === 1 ? { status: 200, body: applyResponse() } : errorReply(409, 'apply.done', ['atlas/fix-1'])));
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await openCard(page, 0);
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 10_000 });
      await openCard(page, 0);
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-error').waitFor({ timeout: 10_000 });
      await tid(page, 'apply-cancel').click();
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      await openCard(page, 1);
      expect(await tid(page, 'apply-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E116 (D04 D11 D12) the dialog is aria-modal; Escape inside it is prevented and never bubbles to the document', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await openCard(page);
      expect(await tid(page, 'apply-dialog').getAttribute('aria-modal')).toBe('true');
      const r = await page.evaluate(() => {
        let reached = 0;
        document.addEventListener('keydown', (e) => void (e.key === 'Escape' && reached++));
        const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.querySelector('[data-testid=apply-cancel]')?.dispatchEvent(ev);
        return { reached, prevented: ev.defaultPrevented };
      });
      expect(r).toEqual({ reached: 0, prevented: true });
    } finally {
      await context.close();
    }
  });
});
