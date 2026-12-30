/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): the fix / Apply UI in a REAL headless Chromium against the fake API server. RED ON PURPOSE until the UI has it.
// DOM CONTRACT (F-D4b, pinned in 03-tests.md; every name is a `data-testid`):
//   finding-fix            button inside a `finding` card; ONLY on source `rec` findings that have candidates (none on `code` findings)
//   finding-fix-reason     visible text next to the button, present exactly when the button is disabled (trust, running job, ignored)
//   fixes                  the section of attempts (in the DOM only when there is at least one attempt); fix-attempt = one <li> per attempt
//                          (data-result verified|held, data-attempt id, data-candidate), with fix-result, fix-candidate, fix-file, fix-held-reason (x n,
//                          data-code = code before the first colon), fix-diff (the block) with fix-diff-line (x n, data-kind ctx|add|del, textContent =
//                          ' ' | '+' | '-' followed by the text), fix-apply (button, verified attempts only; stays after a success)
//   apply-dialog           role=dialog aria-modal=true aria-labelledby, with apply-branch-rule, apply-safe-note, apply-diff (fix-diff-line inside),
//                          apply-cmd-merge, apply-cmd-switch (text commands with the literal `atlas/fix-N`), apply-confirm, apply-cancel, apply-error (role=alert)
//   apply-result           the result card (tabindex -1, focus moves there), apply-result-branch, apply-result-commit, apply-result-merge,
//                          apply-result-switch (commands with the REAL branch), apply-fallback-note (only for identity `fallback`)
// Opening the dialog sends NOTHING. Initial focus = apply-cancel. Escape/cancel closes and returns focus to the fix-apply button that opened it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from '../helpers.ts';
import { applyResponse, attempt, fixesResponse, recFinding } from '../fix-helpers.ts';
import { runningJob } from '../helpers.ts';
import { CONTRAST_FN, STEP_RECORDER, consoleProblems, contrastOf, errorReply, openResultTab } from './helpers.ts';
import { finding, findingsResponse, rig, session, tid, until } from './maphelpers.ts';

const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const D = { id: dict('id'), en: dict('en'), es: dict('es') } as const;
const fill = (t: string, args: (string | number)[] = []): string => t.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? `{${i}}`));
const R = rig();
void CONTRAST_FN;

const REC = recFinding(finding);
const CODE_F = finding(2, { source: 'code' });
function seed(o: { fixes?: any[]; trust?: boolean; running?: any; findings?: any[] } = {}): void {
  const f = R.fake();
  f.replies['GET /api/findings'] = { status: 200, body: findingsResponse(o.findings ?? [REC, CODE_F]) };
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
const quiet = (log: any, allow: string[] = []): void => {
  expect(consoleProblems(log, allow)).toEqual([]);
  expect(log.pageErrors).toEqual([]);
  expect(log.dialogs).toEqual([]);
};
const recCard = (page: any): any => page.locator('[data-testid=finding][data-source=rec]');
const lineTexts = (loc: any): Promise<string[]> => loc.evaluateAll((els: any[]) => els.map((e) => e.textContent));

describe('the Fix button (rule: `rec` findings only)', () => {
  it('happy-path: "Coba perbaiki" is on the rec finding, not on the code finding; it is enabled with trust and no job', async () => {
    seed();
    const { page, context, log } = await open();
    try {
      expect(await tid(page, 'finding-fix').count()).toBe(1);
      expect(await recCard(page).getByTestId('finding-fix').count()).toBe(1);
      expect(await page.locator('[data-testid=finding][data-source=code] [data-testid=finding-fix]').count()).toBe(0);
      const b = tid(page, 'finding-fix');
      expect(((await b.textContent()) ?? '').trim()).toBe(D.id['ui.fix.button']);
      expect(await b.isDisabled()).toBe(false);
      expect(await tid(page, 'finding-fix-reason').count()).toBe(0);
      quiet(log);
    } finally {
      await context.close();
    }
  });

  it('E88 without trust: disabled AND a VISIBLE reason text (not only a title attribute); a forced click sends nothing', async () => {
    seed({ trust: false });
    const { page, context } = await open();
    try {
      const b = tid(page, 'finding-fix');
      expect(await b.isDisabled()).toBe(true);
      const why = tid(page, 'finding-fix-reason').first();
      expect(await why.isVisible()).toBe(true);
      const shown = ((await why.textContent()) ?? '').trim();
      expect(shown.length).toBeGreaterThan(10);
      expect(shown).toBe(D.id['ui.fix.reason.trust']);
      await page.evaluate(() => (document.querySelector('[data-testid=finding-fix]') as HTMLButtonElement).click());
      expect(R.fake().count('POST', '/api/fix')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E206 while a job runs: disabled with the visible "busy" reason; an ignored rec finding: disabled with the "ignored" reason', async () => {
    seed({ running: runningJob({ id: 'j9', kind: 'record', step: 'record' }) });
    const a = await open();
    try {
      expect(await tid(a.page, 'finding-fix').isDisabled()).toBe(true);
      expect(((await tid(a.page, 'finding-fix-reason').first().textContent()) ?? '').trim()).toBe(D.id['ui.fix.reason.busy']);
    } finally {
      await a.context.close();
    }
    seed({ findings: [{ ...REC, ignored: true }] });
    const b = await open();
    try {
      await b.page.locator('[data-testid=ignored-group] > summary').click();
      const fb = b.page.locator('[data-testid=ignored-group] [data-testid=finding-fix]');
      if ((await fb.count()) > 0) {
        expect(await fb.first().isDisabled()).toBe(true);
        expect(((await b.page.locator('[data-testid=ignored-group] [data-testid=finding-fix-reason]').first().textContent()) ?? '').trim()).toBe(D.id['ui.fix.reason.ignored']);
      }
    } finally {
      await b.context.close();
    }
  });

  it('E105 double-click sends ONE POST /api/fix with exactly { findingId }; nothing else is in the body', async () => {
    seed();
    const { page, context } = await open();
    try {
      await tid(page, 'finding-fix').dblclick();
      await until(async () => R.fake().count('POST', '/api/fix') >= 1, 'POST /api/fix');
      await new Promise((r) => setTimeout(r, 300));
      expect(R.fake().count('POST', '/api/fix')).toBe(1);
      const req = R.fake().requests.find((r) => r.method === 'POST' && r.path === '/api/fix')!;
      expect(JSON.parse(req.body)).toEqual({ findingId: REC.id });
      expect(req.auth).toBe(`Bearer ${R.token}`);
    } finally {
      await context.close();
    }
  });

  it('E207/E209 a refused fix shows its code translated in the toast (fix.needsRecording, finding.unknown, finding.ignored, job.busy)', async () => {
    for (const [status, code] of [[409, 'fix.needsRecording'], [404, 'finding.unknown'], [409, 'finding.ignored'], [409, 'job.busy'], [403, 'trust.required']] as const) {
      seed();
      R.fake().replies['POST /api/fix'] = errorReply(status, code);
      const { page, context } = await open();
      try {
        await tid(page, 'finding-fix').click();
        await tid(page, 'toast').waitFor({ timeout: 15_000 });
        expect(((await tid(page, 'toast').textContent()) ?? '')).toContain(D.id[`code.${code}`]!.slice(0, 20));
      } finally {
        await context.close();
      }
    }
  });
});

describe('E90 progress with translated step names', () => {
  it('the six steps show in order, translated in the three languages; the job kind reads as a fix; after `done` the attempts are asked again (GET /api/fixes twice)', async () => {
    for (const [locale, lang] of [['id-ID', 'id'], ['en-US', 'en'], ['es-ES', 'es']] as const) {
      seed();
      // A-M4.4-26 (round 9): the fake counts requests over the whole test; start every language from zero so `=== 1` and `toBe(2)` mean "this language"
      R.fake().requests.length = 0;
      const { page, context } = await open({ locale, init: STEP_RECORDER });
      try {
        await tid(page, 'finding-fix').click();
        await until(async () => R.fake().count('POST', '/api/fix') === 1, 'POST /api/fix');
        const steps = ['copy', 'baseline', 'patch', 'tests', 'record', 'compare'];
        for (const s of steps) {
          R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'running', step: s });
          await until(async () => (await tid(page, 'job-progress').getAttribute('data-step')) === s, `data-step ${s}`);
          const said = ((await tid(page, 'job-progress').textContent()) ?? '');
          expect(said, `${lang} ${s}`).toContain(D[lang][`step.${s}`]!);
          expect(said).toContain(D[lang]['ui.job.kind.fix']!);
        }
        expect(await page.evaluate(() => (window as any).__steps)).toEqual(steps);
        R.fake().replies['GET /api/fixes'] = { status: 200, body: fixesResponse([attempt(1)]) };
        R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
        await openResultTab(page, 'changes'); // 5.1b: the Changes tab is not picked for the user
        await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
        expect(R.fake().count('GET', '/api/fixes')).toBe(2);
      } finally {
        await context.close();
      }
    }
  });
});

describe('the attempt card', () => {
  const HOSTILE_ID = '<img src=x onerror="window.__pwned=1">‮{0}$&';
  const held = attempt(2, {
    result: 'held',
    candidateId: 'drop-json',
    heldBecause: [`tests.broke:${HOSTILE_ID}`, 'tests.broke:a.test.js::deletes a message: and more', 'tests.broke.more:3', 'recording.newError:request:DELETE /api/messages/:id', 'recording.newError.more:2', 'recording.nodeError', 'finding.remains', 'recording.failed', 'candidate.notApplicable', 'tests.unavailable', 'mystery.code:7'],
  });
  const ver = attempt(1);

  it('E201 verified and held cards: result word, candidate name, file, every heldBecause entry translated (incl. the .more forms, hostile ids as text, an unknown code as itself), no Apply on a held card', async () => {
    for (const lang of ['id', 'en', 'es'] as const) {
      seed({ fixes: [held, ver] });
      const { page, context, log } = await open({ locale: lang === 'id' ? 'id-ID' : lang === 'en' ? 'en-US' : 'es-ES' });
      try {
        await openResultTab(page, 'changes');
        await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
        const cards = tid(page, 'fix-attempt');
        expect(await cards.count()).toBe(2);
        const h = cards.nth(0);
        const v = cards.nth(1);
        expect([await h.getAttribute('data-result'), await v.getAttribute('data-result')]).toEqual(['held', 'verified']);
        expect(await h.getAttribute('data-attempt')).toBe(held.id);
        expect(((await h.getByTestId('fix-result').textContent()) ?? '').trim()).toBe(D[lang]['ui.fix.result.held']);
        expect(((await v.getByTestId('fix-result').textContent()) ?? '').trim()).toBe(D[lang]['ui.fix.result.verified']);
        expect(((await h.getByTestId('fix-candidate').textContent()) ?? '')).toContain(D[lang]['ui.fix.candidate.drop-json']!);
        expect(((await v.getByTestId('fix-candidate').textContent()) ?? '')).toContain(D[lang]['ui.fix.candidate.guard-status']!);
        expect(((await h.getByTestId('fix-file').textContent()) ?? '')).toContain('client/src/api.js');
        const reasons = (await lineTexts(h.getByTestId('fix-held-reason'))).map((s) => s.replace(/‹U\+[0-9A-F]{4}›/g, '').replace(/[‪-‮⁦-⁩‎‏؜]/g, ''));
        const want = [
          fill(D[lang]['held.tests.broke']!, [HOSTILE_ID.replace(/‮/g, '')]),
          fill(D[lang]['held.tests.broke']!, ['a.test.js::deletes a message: and more']),
          fill(D[lang]['held.tests.broke.more']!, [3]),
          fill(D[lang]['held.recording.newError']!, ['request:DELETE /api/messages/:id']),
          fill(D[lang]['held.recording.newError.more']!, [2]),
          D[lang]['held.recording.nodeError']!,
          D[lang]['held.finding.remains']!,
          D[lang]['held.recording.failed']!,
          D[lang]['held.candidate.notApplicable']!,
          D[lang]['held.tests.unavailable']!,
          'mystery.code:7',
        ];
        // the hostile entry is checked with its placeholder text as it is (the function must not expand {0} again)
        expect(reasons.length).toBe(want.length);
        for (let i = 0; i < want.length; i++) expect(reasons[i]!.trim(), `${lang} reason ${i}`).toBe(want[i]!.replace('{0}', '{0}').trim());
        expect(await page.locator('[data-testid=fixes] img').count()).toBe(0);
        expect(await h.getByTestId('fix-apply').count()).toBe(0);
        expect(await v.getByTestId('fix-apply').count()).toBe(1);
        expect(((await v.getByTestId('fix-apply').textContent()) ?? '').trim()).toBe(D[lang]['ui.fix.apply']);
        expect(await v.getByTestId('fix-held-reason').count()).toBe(0);
        quiet(log);
      } finally {
        await context.close();
      }
    }
  });

  it('E213/E217 the diff is TEXT: hostile lines (html, bidi, a 400-char line, tabs, </script>, javascript:) inject no element, run no script, keep tabs, show bidi as visible marks, and never break the layout (1280 and 360 px)', async () => {
    const lines = [
      { kind: 'ctx', text: '\tconst a = 1; // a tab' },
      { kind: 'del', text: '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>' },
      { kind: 'add', text: '</script><svg onload="window.__pwned=3"> javascript:alert(1) ‮ evil ⁩ {0} $& --trust' },
      { kind: 'add', text: 'x'.repeat(400) },
      { kind: 'ctx', text: 'a​b‏c؜⁦d' },
    ];
    const hostile = attempt(1, { file: 'client/src/<b>x</b>‮.js', diff: lines });
    seed({ fixes: [hostile] });
    for (const viewport of [{ width: 1280, height: 900 }, { width: 360, height: 740 }]) {
      const { page, context, log } = await open({ viewport });
      try {
        await openResultTab(page, 'changes');
        await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
        const diff = tid(page, 'fix-diff').first();
        const rows = diff.getByTestId('fix-diff-line');
        expect(await rows.count()).toBe(5);
        expect(await lineTexts(rows.nth(0))).toEqual([' \tconst a = 1; // a tab']);
        expect(await rows.nth(0).getAttribute('data-kind')).toBe('ctx');
        expect(await rows.nth(1).getAttribute('data-kind')).toBe('del');
        expect((await lineTexts(rows.nth(1)))[0]).toBe(`-${lines[1]!.text}`);
        expect((await lineTexts(rows.nth(3)))[0]).toBe(`+${'x'.repeat(400)}`);
        // bidi: the visible mark is there, and the raw character lives only inside an aria-hidden <bdi> that holds nothing else
        const third = (await lineTexts(rows.nth(2)))[0]!;
        expect(third).toContain('‹U+202E›');
        expect(third).toContain('‹U+2069›');
        const outside = await rows.nth(2).evaluate((el: any) => {
          const c = el.cloneNode(true) as HTMLElement;
          c.querySelectorAll('bdi').forEach((b) => b.remove());
          return /[‪-‮⁦-⁩‎‏؜]/.test(c.textContent ?? '');
        });
        expect(outside).toBe(false);
        // tabs are kept by the CSS, the line does not wrap into the layout
        const ws = await rows.nth(0).evaluate((el: any) => [getComputedStyle(el).whiteSpace, getComputedStyle(el).tabSize]);
        expect(ws[0]).toMatch(/^pre/);
        // nothing was injected anywhere in the cards
        expect(await page.locator('[data-testid=fixes] :is(img,script,iframe,object,embed,form,input,a,style,link)').count()).toBe(0);
        expect(await page.evaluate(() => [(window as any).__pwned, (window as any).__csp])).toEqual([undefined, []]);
        const widths = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
        expect(widths[0], `no sideways page scroll at ${viewport.width}`).toBeLessThanOrEqual(widths[1]!);
        const file = ((await tid(page, 'fix-file').first().textContent()) ?? '');
        expect(file).toContain('<b>x</b>');
        expect(file).toContain('‹U+202E›');
        quiet(log);
      } finally {
        await context.close();
      }
    }
  });
});

describe('E217 the Apply confirmation', () => {
  async function opened(o: Parameters<typeof R.open>[0] = {}): Promise<any> {
    seed({ fixes: [attempt(1)] });
    const ui = await open(o);
    await openResultTab(ui.page, 'changes');
    await tid(ui.page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
    await tid(ui.page, 'fix-apply').first().click();
    await tid(ui.page, 'apply-dialog').waitFor({ timeout: 10_000 });
    return ui;
  }
  const inside = (page: any): Promise<boolean> => page.evaluate(() => !!document.activeElement && !!document.querySelector('[data-testid=apply-dialog]')?.contains(document.activeElement));

  it('happy-path: a real dialog that names the branch rule, says the working files are not changed, shows the diff and the git commands as selectable text; opening it sends nothing', async () => {
    for (const lang of ['id', 'en', 'es'] as const) {
      const { page, context, log } = await opened({ locale: lang === 'id' ? 'id-ID' : lang === 'en' ? 'en-US' : 'es-ES' });
      try {
        const dlg = tid(page, 'apply-dialog');
        expect(await dlg.getAttribute('role')).toBe('dialog');
        expect(await dlg.getAttribute('aria-modal')).toBe('true');
        const labelled = await dlg.getAttribute('aria-labelledby');
        expect(labelled).toBeTruthy();
        const heading = await page.evaluate((id: string) => document.getElementById(id)?.textContent ?? null, labelled!);
        expect(heading).toContain(D[lang]['ui.apply.title']!);
        expect(((await tid(page, 'apply-branch-rule').textContent()) ?? '')).toContain('atlas/fix-N');
        expect(((await tid(page, 'apply-safe-note').textContent()) ?? '')).toContain(lang === 'id' ? 'tidak mengubah file kerjamu' : D[lang]['ui.apply.safeNote']!.slice(0, 12));
        expect(await tid(page, 'apply-cmd-merge').textContent()).toContain('git merge atlas/fix-N');
        expect(await tid(page, 'apply-cmd-switch').textContent()).toContain('git switch atlas/fix-N');
        for (const id of ['apply-cmd-merge', 'apply-cmd-switch']) {
          expect(await tid(page, id).evaluate((e: any) => getComputedStyle(e).userSelect), id).not.toBe('none');
        }
        const rows = tid(page, 'apply-diff').getByTestId('fix-diff-line');
        expect(await lineTexts(rows)).toEqual((attempt(1).diff as any[]).map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`));
        expect(R.fake().count('POST', '/api/apply')).toBe(0);
        expect(await page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-testid'))).toBe('apply-cancel');
        quiet(log);
      } finally {
        await context.close();
      }
    }
  });

  it('E116 focus trap: Tab and Shift+Tab never leave the dialog; Escape closes it, sends nothing, and returns focus to the button that opened it', async () => {
    const { page, context } = await opened();
    try {
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        expect(await inside(page), `tab ${i}`).toBe(true);
      }
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Shift+Tab');
        expect(await inside(page), `shift+tab ${i}`).toBe(true);
      }
      await page.keyboard.press('Escape');
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      expect(R.fake().count('POST', '/api/apply')).toBe(0);
      const f = await page.evaluate(() => [(document.activeElement as HTMLElement).getAttribute('data-testid'), (document.activeElement as HTMLElement).getAttribute('data-attempt')]);
      expect(f).toEqual(['fix-apply', attempt(1).id]);
    } finally {
      await context.close();
    }
  });

  it('the cancel button closes it the same way (focus back on the opener, nothing sent)', async () => {
    const { page, context } = await opened();
    try {
      await tid(page, 'apply-cancel').click();
      await until(async () => (await tid(page, 'apply-dialog').count()) === 0, 'dialog closed');
      expect(await page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('data-testid'))).toBe('fix-apply');
      expect(R.fake().count('POST', '/api/apply')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('E105 confirm: double-click sends ONE POST /api/apply with exactly { attemptId }; then the dialog closes, the result card shows the branch, commit and the two commands, and takes the focus', async () => {
    const { page, context, log } = await opened();
    try {
      await tid(page, 'apply-confirm').dblclick();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      await new Promise((r) => setTimeout(r, 300));
      expect(R.fake().count('POST', '/api/apply')).toBe(1);
      const req = R.fake().requests.find((r) => r.method === 'POST' && r.path === '/api/apply')!;
      expect(JSON.parse(req.body)).toEqual({ attemptId: attempt(1).id });
      expect(await tid(page, 'apply-dialog').count()).toBe(0);
      const res = tid(page, 'apply-result');
      expect(((await tid(page, 'apply-result-branch').textContent()) ?? '')).toContain('atlas/fix-1');
      expect(((await tid(page, 'apply-result-commit').textContent()) ?? '')).toContain(applyResponse().commit.slice(0, 7));
      expect(await tid(page, 'apply-result-merge').textContent()).toContain('git merge atlas/fix-1');
      expect(await tid(page, 'apply-result-switch').textContent()).toContain('git switch atlas/fix-1');
      expect(await tid(page, 'apply-fallback-note').count()).toBe(0);
      expect(await res.evaluate((e: any) => document.activeElement === e || e.contains(document.activeElement))).toBe(true);
      expect(await page.locator('[data-testid=apply-result]').innerText()).not.toMatch(/push|force|--hard/i);
      quiet(log);
    } finally {
      await context.close();
    }
  });

  it('F-41 identity `fallback` adds a visible note that says the commit has a placeholder author', async () => {
    seed({ fixes: [attempt(1)] });
    R.fake().replies['POST /api/apply'] = { status: 200, body: applyResponse({ identity: 'fallback' }) };
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      expect(await tid(page, 'apply-fallback-note').isVisible()).toBe(true);
      expect(((await tid(page, 'apply-fallback-note').textContent()) ?? '').trim()).toBe(D.id['ui.apply.fallbackNote']);
    } finally {
      await context.close();
    }
  });

  const CODES = ['apply.noGit', 'apply.noCommit', 'apply.untracked', 'apply.special', 'apply.dirty', 'apply.stale', 'apply.mixedEol', 'apply.branchConflict', 'apply.git', 'apply.done', 'attempt.unknown', 'attempt.notVerified', 'job.busy', 'trust.required'];
  it('E209 every apply.* code (and the attempt/job/trust ones) is shown translated INSIDE the dialog (role=alert), which stays open; confirm works again; apply.done shows the branch', async () => {
    const { page, context } = await opened();
    try {
      for (const code of CODES) {
        const args = code === 'apply.done' ? ['atlas/fix-2'] : [];
        const status = code === 'attempt.unknown' ? 404 : code === 'trust.required' ? 403 : 409;
        R.fake().replies['POST /api/apply'] = errorReply(status, code, args);
        await tid(page, 'apply-confirm').click();
        const box = tid(page, 'apply-error');
        await box.waitFor({ timeout: 10_000 });
        expect(await box.getAttribute('role')).toBe('alert');
        expect(((await box.textContent()) ?? '').trim(), code).toContain(fill(D.id[`code.${code}`]!, args));
        expect(await tid(page, 'apply-dialog').count(), code).toBe(1);
        expect(await tid(page, 'apply-confirm').isEnabled(), code).toBe(true);
        expect(await tid(page, 'apply-result').count()).toBe(0);
      }
      expect(R.fake().count('POST', '/api/apply')).toBe(CODES.length);
    } finally {
      await context.close();
    }
  });

  it('E209 after the card shows a result, a second Apply that the server refuses with apply.done shows that text (the button is still there)', async () => {
    const { page, context } = await opened();
    try {
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      R.fake().replies['POST /api/apply'] = errorReply(409, 'apply.done', ['atlas/fix-1']);
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-error').waitFor({ timeout: 10_000 });
      expect(((await tid(page, 'apply-error').textContent()) ?? '')).toContain(fill(D.id['code.apply.done']!, ['atlas/fix-1']));
    } finally {
      await context.close();
    }
  });

  it('E117/E149 360 px: the dialog fits the screen (inside the viewport, scrolls inside itself when tall), buttons are >= 40 px tall and reachable, no sideways page scroll', async () => {
    const long = attempt(1, { diff: Array.from({ length: 60 }, (_, i) => ({ kind: i === 30 ? 'add' : 'ctx', text: `line ${i} ${'y'.repeat(120)}` })) });
    seed({ fixes: [long] });
    const { page, context } = await open({ viewport: { width: 360, height: 640 } });
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      const dlg = tid(page, 'apply-dialog');
      await dlg.waitFor();
      const box = await dlg.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(360 + 0.5);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(640 + 0.5);
      for (const id of ['apply-confirm', 'apply-cancel']) {
        const b = tid(page, id);
        await b.scrollIntoViewIfNeeded();
        const bb = await b.boundingBox();
        expect(bb!.height, id).toBeGreaterThanOrEqual(40);
        expect(bb!.x + bb!.width, id).toBeLessThanOrEqual(360 + 0.5);
        expect(bb!.y + bb!.height, id).toBeLessThanOrEqual(640 + 0.5);
      }
      const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
      expect(w[0]).toBeLessThanOrEqual(w[1]!);
    } finally {
      await context.close();
    }
  });
});

describe('E115 contrast (real numbers) in both themes', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it(`E115 ${scheme}: the result badges, held reasons, the add/del diff lines, the Fix reason, the dialog text and buttons are >= 4.5:1 (the helper throws on a non-number)`, async () => {
      seed({ fixes: [attempt(2, { result: 'held', heldBecause: ['finding.remains'] }), attempt(1)], trust: true });
      const { page, context } = await open({ colorScheme: scheme });
      try {
        await openResultTab(page, 'changes');
        await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
        const ratios: Record<string, number> = {};
        for (const [name, loc] of [
          ['held badge', tid(page, 'fix-result').nth(0)],
          ['verified badge', tid(page, 'fix-result').nth(1)],
          ['held reason', tid(page, 'fix-held-reason').first()],
          ['add line', page.locator('[data-testid=fix-diff-line][data-kind=add]').first()],
          ['ctx line', page.locator('[data-testid=fix-diff-line][data-kind=ctx]').first()],
          ['apply button', tid(page, 'fix-apply').first()],
        ] as const) ratios[name] = await contrastOf(loc, name);
        await tid(page, 'fix-apply').first().click();
        await tid(page, 'apply-dialog').waitFor();
        for (const [name, id] of [['safe note', 'apply-safe-note'], ['branch rule', 'apply-branch-rule'], ['merge cmd', 'apply-cmd-merge'], ['confirm', 'apply-confirm'], ['cancel', 'apply-cancel']] as const) ratios[name] = await contrastOf(tid(page, id), name);
        for (const [k, v] of Object.entries(ratios)) expect(v, `${scheme} ${k}`).toBeGreaterThanOrEqual(4.5);
        expect(new Set(Object.values(ratios)).size, 'different elements give different numbers (not a constant)').toBeGreaterThan(2);
      } finally {
        await context.close();
      }
    });
  }
  it('E115 the Fix button reason text in both themes (no trust)', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      seed({ trust: false });
      const { page, context } = await open({ colorScheme: scheme });
      try {
        expect(await contrastOf(tid(page, 'finding-fix-reason').first(), 'reason')).toBeGreaterThanOrEqual(4.5);
      } finally {
        await context.close();
      }
    }
  });
});

describe('E214 secrets, same origin, reload', () => {
  it('rule 3/4: after fix, progress and Apply every request is same-origin with the token only in Authorization; the token is nowhere in the DOM, console, storage keys, or URL', async () => {
    seed({ fixes: [attempt(1)] });
    const { page, context, log } = await open();
    try {
      await tid(page, 'finding-fix').click();
      await until(async () => R.fake().count('POST', '/api/fix') === 1, 'fix');
      R.fake().job({ jobId: 'j-fix', kind: 'fix', status: 'done', step: 'compare' });
      await openResultTab(page, 'changes');
      await tid(page, 'fix-apply').first().click();
      await tid(page, 'apply-confirm').click();
      await tid(page, 'apply-result').waitFor({ timeout: 15_000 });
      const origin = R.fake().origin;
      for (const r of log.requests) expect(new URL(r.url()).origin, r.url()).toBe(origin);
      for (const h of await log.headers()) {
        expect(h.url).not.toContain(R.token);
        for (const [k, v] of Object.entries(h.headers)) if (k !== 'authorization') expect(v, `${k} of ${h.url}`).not.toContain(R.token);
      }
      expect(await page.content()).not.toContain(R.token);
      expect(await page.evaluate(() => document.body.innerText + document.title + location.href)).not.toContain(R.token);
      expect(log.console.map((c: any) => c.text).join('\n')).not.toContain(R.token);
      expect(await page.evaluate(() => JSON.stringify(Object.entries(localStorage)))).not.toContain(R.token);
      expect(await page.locator('[data-testid=apply-result] *').evaluateAll((els: any[]) => els.filter((e) => e.tagName === 'A').length)).toBe(0);
    } finally {
      await context.close();
    }
  });
  it('E215 a reload keeps the attempts: the list comes from GET /api/fixes again (the page keeps nothing), in the server order', async () => {
    seed({ fixes: [attempt(3), attempt(2, { result: 'held', heldBecause: ['finding.remains'] }), attempt(1)] });
    const { page, context } = await open();
    try {
      await openResultTab(page, 'changes');
      await tid(page, 'fix-attempt').first().waitFor({ timeout: 15_000 });
      await page.reload();
      await until(async () => (await tid(page, 'fix-attempt').count()) === 3, 'three attempts after the reload');
      expect(await page.locator('[data-testid=fix-attempt]').evaluateAll((els: any[]) => els.map((e) => e.getAttribute('data-attempt')))).toEqual([attempt(3).id, attempt(2).id, attempt(1).id]);
      expect(R.fake().count('GET', '/api/fixes')).toBe(2);
    } finally {
      await context.close();
    }
  });
  it('a GET /api/fixes that fails (500) shows a translated error and does not break the findings', async () => {
    seed();
    R.fake().replies['GET /api/fixes'] = errorReply(500, 'server.error');
    const { page, context, log } = await open();
    try {
      expect(await tid(page, 'finding').count()).toBeGreaterThan(0);
      await until(async () => (await tid(page, 'fixes-error').count()) > 0 || (await tid(page, 'toast').count()) > 0, 'an error is shown');
      expect(consoleProblems(log, ['500 /api/fixes'])).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
