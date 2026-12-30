/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: EXIT CRITERION 2, exactly as written: real headless Chromium, the REAL server (createAtlasServer with the built UI as its
// static root), the REAL libraries, on a COPY of fixtures/team-chat. Open `http://127.0.0.1:<port>/#t=<token>`; the fragment goes away; the
// analysis runs by itself and the code finding (med/med) shows; "Rekam" -> steps appear -> the finding turns into rec/high/high at
// client/src/api.js:18; "Bukan bug" -> ignored + `.system-atlas/ignore.json` in the copy; undo restores; without trust the buttons are
// disabled with the reason. Plus rules 3 and 4 over the whole session (same-origin request log, no console error, token scan), E110, E119.
// The fixture uses the fixed ports 3001/5173 (its run.json): this project (`web-e2e`) runs alone, after `server-e2e`.
// UI contract pinned for the coder (03-tests.md F40..F42): `data-testid` names and the `data-*` attributes read below.
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAtlasServer } from '../../../server/src/index.ts';
import type { AtlasServer } from '../../../server/src/index.ts';
import { FIXTURES, RECORDER_MODULES, cleanupAfterAll, hashTree, tmp } from '../../../server/test/helpers.ts';
import { WEB } from '../helpers.ts';
import { gatherFacts, tapStderr, withFacts } from '../../../server/test/diag.ts';
import { call, json } from '../../../server/test/helpers.ts';
import { STEP_RECORDER, buildDist, cleanBuild, consoleProblems, count, launchBrowser, mkdirp, newUiPage, openPanel, tid, until } from './helpers.ts';

cleanupAfterAll();
const dict = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
// the only API answers that may show up as a console line: the 409 `not.ready` of graph/findings while the first analysis is still running
const ALLOWED_RACE = ['409 /api/findings', '409 /api/graph'];
const SHOT_DIR = process.env['ATLAS_SHOT_DIR'] ?? join(tmpdir(), 'atlas-web-shots');

let browser: any;
let dist = '';
let setup: Promise<void> | undefined;
// a failed build shows as a RED test in every test (not as skipped ones), so the setup runs from beforeEach, once
beforeEach(async () => {
  setup ??= (async () => {
    dist = await buildDist();
    browser = await launchBrowser();
  })();
  await setup;
}, 200_000);
afterAll(async () => {
  await browser?.close().catch(() => undefined);
  await cleanBuild();
});

/** every non-data request of the page must be to this origin */
function expectSameOrigin(log: { requests: any[] }, origin: string): void {
  const bad = log.requests.map((r) => r.url() as string).filter((u) => !u.startsWith('data:') && !u.startsWith(`${origin}/`) && u !== origin);
  expect(bad, 'requests that left this origin').toEqual([]);
}

describe('exit criterion 2: team-chat, real server, real libraries, real Chromium', () => {
  it(
    'E2E-UI: open with the token fragment (gone from the URL) -> analysis by itself -> code finding med/med -> Rekam -> steps -> rec/high/high at client/src/api.js:18 -> Bukan bug -> ignored + ignore.json -> undo; two tabs (E119); same-origin only; no console error; no token in DOM/URL/console; screenshot',
    async () => {
      const fixture = join(FIXTURES, 'team-chat');
      const fixtureHash = await hashTree(fixture);
      const root = join(await tmp(), 'team-chat');
      await cp(fixture, root, { recursive: true });
      await mkdir(join(root, 'node_modules'));
      for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
      const srv: AtlasServer = await createAtlasServer({ rootDir: root, trust: true, deps: { staticRoot: dist } });
      const origin = srv.url;
      const ids = dict('id');
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID', init: STEP_RECORDER });
      const shot = async (name: string): Promise<void> => {
        await mkdirp(SHOT_DIR);
        await page.screenshot({ path: join(SHOT_DIR, name), fullPage: true });
      };
      try {
        // 1. open the address the terminal prints
        await page.goto(`${origin}/#t=${srv.token}`);
        await until(async () => (await count(page, 'finding')) === 1, 'the code finding shows (automatic analysis)', 90_000);
        expect(page.url(), 'the fragment is gone from the address bar').toBe(`${origin}/`);
        expect(await page.evaluate(() => Object.values(sessionStorage))).toEqual([srv.token]); // D-W2: only the tab's sessionStorage
        expect(await page.evaluate(() => Object.values(localStorage).join('|'))).not.toContain(srv.token);
        expect(await page.evaluate(() => document.documentElement.lang)).toBe('id');
        expect(await tid(page, 'conn-bar').getAttribute('data-state')).toBe('live');

        const f = tid(page, 'finding').first();
        expect(await f.getAttribute('data-source')).toBe('code');
        expect(await f.getAttribute('data-severity')).toBe('med');
        expect(await f.getAttribute('data-confidence')).toBe('med');
        expect(await f.getAttribute('data-ignored')).toBe('false');
        const where = (await f.getByTestId('finding-where').textContent()) ?? '';
        expect(where).toContain('client/src/api.js');
        expect(where).toContain('deleteMessage');
        expect(where, 'never a machine path').not.toContain(root);
        expect((await f.getByTestId('finding-source').textContent())?.trim(), 'E110: the badge says it in words').toBe(ids['source.code']);
        const badgeStyle = (e: Element): string => getComputedStyle(e).backgroundColor + '|' + getComputedStyle(e).color;
        const codeBadge: string = await f.getByTestId('finding-source').evaluate(badgeStyle);
        await shot('m43a-1-code-finding.png');

        // E119: a second tab opens the same address in the same browser
        const tab2 = await context.newPage();
        await tab2.goto(`${origin}/#t=${srv.token}`);
        await until(async () => (await tab2.getByTestId('finding').count()) === 1, 'tab 2 shows the finding', 60_000);

        // 2. Rekam: the recording job (trust is granted)
        await openPanel(page, 'work');
        const rec = tid(page, 'job-record');
        expect((await rec.textContent())?.trim()).toBe('Rekam');
        expect(await rec.isEnabled()).toBe(true);
        await page.evaluate(() => {
          (window as any).__steps = []; // only the steps of THIS job (the automatic analysis had its own)
        });
        // R4-1 (M4.3b): a timeout here says why (last job, recorder diagnostics, observations, durations, server stderr tail; redacted)
        const tap = tapStderr();
        let recordJobId: string | null = null;
        page.on('response', (r: any) => {
          if (r.request().method() === 'POST' && r.url().endsWith('/api/jobs') && r.status() === 202) void r.json().then((b: any) => void (recordJobId = String(b.jobId)), () => undefined);
        });
        await rec.click();
        try {
          await withFacts(
            'the finding turns into rec (recorded at runtime)',
            () => until(async () => (await page.locator('[data-testid=finding][data-source=rec]').count()) === 1, 'the finding turns into rec (recorded at runtime)', 170_000),
            () =>
              gatherFacts({
                getJson: async (path) => {
                  const r = await call({ port: srv.port, token: srv.token }, { path });
                  return { status: r.status, body: r.body.startsWith('{') ? json(r) : {} };
                },
                jobId: recordJobId,
                stderr: tap.lines(),
                secrets: [srv.token, root],
              }),
            [srv.token, root],
          );
        } finally {
          tap.stop();
        }
        const steps: string[] = await page.evaluate(() => (window as any).__steps);
        expect(steps, 'the progress element showed the steps').toContain('record');
        expect(steps.indexOf('link')).toBeGreaterThan(steps.indexOf('record'));
        expect(await tid(page, 'job-progress').getAttribute('aria-live'), 'progress is announced').toMatch(/^(polite|assertive)$/);
        const g = tid(page, 'finding').first();
        expect(await g.getAttribute('data-severity')).toBe('high');
        expect(await g.getAttribute('data-confidence')).toBe('high');
        expect(((await g.getByTestId('finding-where').textContent()) ?? '')).toContain('client/src/api.js:18');
        expect((await g.getByTestId('finding-source').textContent())?.trim()).toBe(ids['source.rec']);
        const recBadge: string = await g.getByTestId('finding-source').evaluate(badgeStyle);
        expect(recBadge, 'E110: rec and code also differ in colour, not only in words').not.toBe(codeBadge);
        expect(await g.getByTestId('candidate').count(), 'the two fix candidates are listed').toBe(2);
        expect(await page.getByRole('button', { name: /apply|terapkan|aplicar/i }).count(), 'no Apply button before M4.4').toBe(0);
        await shot('m43a-2-recorded-finding.png');

        // 3. Bukan bug
        await g.getByTestId('finding-ignore').click();
        await until(async () => (await page.locator('[data-testid=finding][data-ignored=true]').count()) === 1, 'the finding is ignored', 30_000);
        expect(await page.locator('[data-testid=finding][data-ignored=false]').count()).toBe(0);
        const ignoreFile = join(root, '.system-atlas', 'ignore.json');
        await until(() => existsSync(ignoreFile), 'ignore.json exists in the project copy', 10_000);
        const entries = JSON.parse(await readFile(ignoreFile, 'utf8'));
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ rule: 'no-json-on-204', file: 'client/src/api.js', line: 18, by: 'local' });
        expect((await readdir(join(root, '.system-atlas'))).filter((n) => n.includes('.tmp-'))).toEqual([]);
        // it stays visible, in the collapsed group, and the undo button is there once the group is open
        const group = tid(page, 'ignored-group');
        expect(await group.count()).toBe(1);
        expect(await group.evaluate((e: Element) => (e as HTMLDetailsElement).open), 'the ignored group starts collapsed').toBe(false);
        await group.locator('summary').click();
        expect((await tid(page, 'finding-undo').first().textContent())?.trim()).toBe('Batalkan');

        // E119: tab 2 sees it on its next load (a job event makes it fetch again)
        await openPanel(tab2, 'work');
        await tab2.getByTestId('job-analyze').click();
        await until(async () => (await tab2.locator('[data-testid=finding][data-ignored=true]').count()) === 1, 'tab 2 shows the ignore after its next refetch', 60_000);

        // 4. undo
        await tid(page, 'finding-undo').first().click();
        await until(async () => (await page.locator('[data-testid=finding][data-ignored=false]').count()) === 1, 'undo restores the finding', 30_000);
        expect(JSON.parse(await readFile(ignoreFile, 'utf8').catch(() => '[]'))).toEqual([]);

        // 5. rules 3 and 4 over the whole session
        expectSameOrigin(log, origin);
        const heads = await log.headers();
        for (const h of heads) {
          expect(h.url, 'the token is in no URL').not.toContain(srv.token);
          if (h.url.startsWith(`${origin}/api/`)) expect(h.headers['authorization']).toBe(`Bearer ${srv.token}`);
          else expect(h.headers['authorization'], `no token sent to a static file (${h.url})`).toBeUndefined();
          expect(h.headers['cookie']).toBeUndefined();
        }
        expect(heads.some((h) => h.url === `${origin}/api/findings`)).toBe(true);
        expect(consoleProblems(log, ALLOWED_RACE), 'console errors/warnings (CSP violations show up here too)').toEqual([]);
        expect(log.pageErrors).toEqual([]);
        expect(log.dialogs).toEqual([]);
        expect(log.console.filter((c) => c.text.includes(srv.token))).toEqual([]);
        expect((await page.content()).includes(srv.token), 'the token is not in the DOM').toBe(false);
        expect(await page.evaluate(() => document.cookie)).toBe('');
        expect(await context.cookies()).toEqual([]);
        const html = await page.evaluate(() => document.documentElement.outerHTML);
        expect(html.includes(srv.token)).toBe(false);
        await shot('m43a-3-final.png');
      } catch (e) {
        // what the page showed when it went wrong (a red test is easier to read with it)
        const shown = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '(no page text)');
        await shot('m43a-failure.png').catch(() => undefined);
        throw new Error(`${(e as Error).message}\n--- the page said ---\n${shown.slice(0, 600)}`, { cause: e });
      } finally {
        await context.close().catch(() => undefined);
        await srv.close();
      }
      expect(await hashTree(fixture), 'the fixture itself was never touched').toBe(fixtureHash);
    },
    420_000,
  );

  it(
    'E2E-UI no trust: record and test are disabled with the reason, analysis still works and is shown',
    async () => {
      const fixture = join(FIXTURES, 'team-chat');
      const root = join(await tmp(), 'team-chat');
      await cp(fixture, root, { recursive: true });
      const srv = await createAtlasServer({ rootDir: root, trust: false, deps: { staticRoot: dist } });
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID' });
      try {
        await page.goto(`${srv.url}/#t=${srv.token}`);
        await until(async () => (await count(page, 'finding')) === 1, 'the code finding shows without trust', 90_000);
        await openPanel(page, 'work');
        for (const id of ['job-test', 'job-record']) {
          expect(await tid(page, id).isDisabled(), `${id} is disabled`).toBe(true);
        }
        expect(await tid(page, 'job-analyze').isEnabled()).toBe(true);
        expect(await page.getByText('trust belum diberikan: jalankan CLI dengan --trust atau jawab y').count(), 'the reason is on the page, in words').toBeGreaterThan(0);
        expect(consoleProblems(log, ALLOWED_RACE)).toEqual([]);
        await page.screenshot({ path: join(SHOT_DIR, 'm43a-4-no-trust.png'), fullPage: true }).catch(() => undefined);
      } finally {
        await context.close().catch(() => undefined);
        await srv.close();
      }
    },
    200_000,
  );

  it(
    'E100/E102 with the real server: an address with no token shows the "open the address from your terminal" screen and the page asks the server for NOTHING; an old token (server restarted) shows the session-ended screen',
    async () => {
      const root = join(await tmp(), 'team-chat');
      await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
      const srv = await createAtlasServer({ rootDir: root, trust: false, deps: { staticRoot: dist } });
      const none = await newUiPage(browser, { locale: 'id-ID' });
      const old = await newUiPage(browser, { locale: 'id-ID' });
      try {
        await none.page.goto(`${srv.url}/`);
        await tid(none.page, 'screen-no-token').waitFor({ timeout: 30_000 });
        expect(none.log.requests.map((r: any) => r.url()).filter((u: string) => u.includes('/api/'))).toEqual([]);
        expect(consoleProblems(none.log)).toEqual([]);

        const stale = 'A'.repeat(43);
        await old.page.goto(`${srv.url}/#t=${stale}`);
        await tid(old.page, 'screen-ended').waitFor({ timeout: 30_000 });
        expect(await old.page.evaluate(() => Object.values(sessionStorage)), 'the dead token is forgotten').toEqual([]);
        const apiCalls = old.log.requests.filter((r: any) => r.url().includes('/api/')).length;
        await new Promise((ok) => setTimeout(ok, 2500)); // no retry loop: nothing more is asked
        expect(old.log.requests.filter((r: any) => r.url().includes('/api/')).length).toBe(apiCalls);
      } finally {
        await none.context.close().catch(() => undefined);
        await old.context.close().catch(() => undefined);
        await srv.close();
      }
    },
    120_000,
  );
});
