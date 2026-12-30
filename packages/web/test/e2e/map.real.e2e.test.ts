/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: EXIT CRITERION 2, as written: the REAL server (createAtlasServer with the built UI), the REAL libraries and a real headless Chromium on a COPY of
// fixtures/team-chat. The map shows 11 nodes in 3 tiers; before recording every node is grey; after "Rekam" the `deleteMessage` node is red/`error` with the finding badge;
// clicking the badge focuses the finding; "lihat di peta" from the finding focuses the node; picking the DELETE flow dims the rest and lists its steps; a keyboard-only
// path works; screenshots at 1280 px and 360 px, light and dark, are saved (ATLAS_SHOT_DIR, default the system temp folder) for the user to look at.
// Also E153 (no securitypolicyviolation in a full session), E154 (at most the one tolerated 404 console line), same-origin only, no token in the DOM.
// The fixture uses the fixed ports 3001/5173: this project (`web-e2e`) runs alone, one file at a time.
import { readFileSync, statSync } from 'node:fs';
import { cp, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAtlasServer } from '../../../server/src/index.ts';
import { gatherFacts, tapStderr, withFacts } from '../../../server/test/diag.ts';
import { FIXTURES, RECORDER_MODULES, call, cleanupAfterAll, hashTree, json, tmp } from '../../../server/test/helpers.ts';
import { WEB } from '../helpers.ts';
import { contrastOf, buildDist, cleanBuild, consoleProblems, launchBrowser, mkdirp, closePanel, newUiPage, openPanel } from './helpers.ts';
import { CSP_WATCH, badgeOf, count, focusedNode, nodeByTitle, nodes, status, tid, until, view, waitReady } from './maphelpers.ts';

cleanupAfterAll();
const ID: Record<string, string> = JSON.parse(readFileSync(join(WEB, 'src', 'i18n', 'id.json'), 'utf8'));
const SHOT_DIR = process.env['ATLAS_SHOT_DIR'] ?? join(tmpdir(), 'atlas-web-shots');

let browser: any;
let dist = '';
let setup: Promise<void> | undefined;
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

describe('exit criterion 2 (M4.3b): the map on team-chat, real server, real recorder, real Chromium', () => {
  it(
    'E2E-MAP: 11 nodes in 3 tiers, all grey -> Rekam -> deleteMessage red/error with the finding badge -> badge click focuses the finding -> "lihat di peta" focuses the node -> DELETE flow dims the rest and lists its steps -> keyboard-only path -> screenshots 1280/360 x light/dark; same-origin, no CSP event, no token in the DOM',
    async () => {
      const fixture = join(FIXTURES, 'team-chat');
      const fixtureHash = await hashTree(fixture);
      const root = join(await tmp(), 'team-chat');
      await cp(fixture, root, { recursive: true });
      await mkdir(join(root, 'node_modules'));
      for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
      const srv = await createAtlasServer({ rootDir: root, trust: true, deps: { staticRoot: dist } });
      const origin = srv.url;
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID', init: CSP_WATCH });
      const shot = async (name: string): Promise<string> => {
        await mkdirp(SHOT_DIR);
        const path = join(SHOT_DIR, name);
        await page.screenshot({ path, fullPage: true });
        return path;
      };
      const tap = tapStderr();
      let recordJobId: string | null = null;
      try {
        // 1. open: the analysis runs by itself, the map shows the graph, every node is grey (read from code only)
        await page.goto(`${origin}/#t=${srv.token}`);
        await until(async () => (await count(page, 'finding')) === 1, 'the code finding shows (automatic analysis)', 90_000);
        await waitReady(page, 11);
        expect(await nodes(page).evaluateAll((els: Element[]) => [...new Set(els.map((e) => e.getAttribute('data-tier')))].sort()), '3 tiers').toEqual(['0', '2', '4']);
        expect((await tid(page, 'map-tier-label').allTextContents()).map((t: string) => t.trim())).toEqual([ID['map.tier.0'], ID['map.tier.2'], ID['map.tier.4']]);
        const tierCounts = await Promise.all(['0', '2', '4'].map((tier) => page.locator(`[data-testid=map-node][data-tier="${tier}"]`).count()));
        expect(await page.locator('.map-tier-label small').allTextContents()).toEqual(tierCounts.map((count) => ID['map.tier.count']!.replace('{0}', String(count))));
        expect(await page.locator('[data-testid=map-node][data-health=grey]').count(), 'before recording every node is grey').toBe(11);
        expect(await badgeOf(page, 'deleteMessage()').getAttribute('data-source'), 'the code finding is pinned on deleteMessage()').toBe('code');
        await shot('m43b-1-grey-1280-light.png');

        // 2. Rekam -> the finding turns into rec, the node turns red
        await openPanel(page, 'work');
        const rec = tid(page, 'job-record');
        page.on('response', (r: any) => {
          if (r.request().method() === 'POST' && r.url().endsWith('/api/jobs') && r.status() === 202) void r.json().then((b: any) => void (recordJobId = String(b.jobId)), () => undefined);
        });
        await rec.click();
        await withFacts(
          'the map after Rekam (finding rec + deleteMessage error)',
          async () => {
            await until(async () => (await page.locator('[data-testid=finding][data-source=rec]').count()) === 1, 'the finding turns into rec (recorded at runtime)', 170_000);
            await until(async () => (await nodeByTitle(page, 'deleteMessage()').getAttribute('data-health')) === 'error', 'deleteMessage turns red (health error)', 30_000);
          },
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
        await closePanel(page, 'work'); // the Work panel lay over the left of the map while the job ran
        expect(await page.locator('[data-testid=map-node][data-health=grey]').count(), 'the recording coloured the map').toBeLessThan(11);
        const del = nodeByTitle(page, 'deleteMessage()');
        expect(((await del.getByTestId('map-node-health').textContent()) ?? '').trim()).toBe(ID['map.health.error']);
        expect(await badgeOf(page, 'deleteMessage()').getAttribute('data-source'), 'now the pin is a runtime finding').toBe('rec');
        const style = await del.evaluate((e: Element) => `${getComputedStyle(e).borderTopColor}|${getComputedStyle(e).borderTopStyle}`);
        const other = await page.locator('[data-testid=map-node][data-health=ok]').first().evaluate((e: Element) => `${getComputedStyle(e).borderTopColor}|${getComputedStyle(e).borderTopStyle}`);
        expect(style, 'the error node looks different from an ok node').not.toBe(other);
        await shot('m43b-2-recorded-1280-light.png');

        // 3. the badge focuses the finding; "lihat di peta" brings the focus back to the node
        await badgeOf(page, 'deleteMessage()').click();
        await until(async () => (await page.evaluate(() => (document.activeElement?.closest('[data-testid=finding]') as HTMLElement | null)?.getAttribute('data-source'))) === 'rec', 'the badge focuses the rec finding', 5000);
        await tid(page, 'finding-on-map').first().click();
        await until(async () => (await focusedNode(page))?.includes('deleteMessage()') === true, 'focus on the deleteMessage node', 5000);
        expect(await del.getAttribute('data-selected')).toBe('true');
        const panel = ((await tid(page, 'node-panel').textContent()) ?? '').replace(/\s+/g, ' ');
        expect(panel).toContain('client/src/api.js:15');
        expect(panel).toContain(ID['map.health.error']);
        expect(panel).not.toContain(root);
        await until(async () => (await status(page)).includes('deleteMessage()'), 'the status line has deleteMessage()', 5000);
        expect(await status(page)).toContain('deleteMessage()');

        // 4. the DELETE flow: the rest is dimmed, the steps are listed in order
        await tid(page, 'flow-picker').selectOption({ label: 'DELETE /api/messages/:id' });
        await until(async () => (await count(page, 'flow-step')) === 4, 'four steps of the DELETE flow', 10_000);
        expect(await page.locator('[data-testid=map-node][data-dim=true]').count(), 'the other 6 nodes are dimmed').toBe(6);
        expect(await page.locator('[data-testid=map-node][data-dim=false]').count()).toBe(5);
        expect(await nodeByTitle(page, 'getMessages()').getAttribute('data-dim')).toBe('true');
        expect(await del.getAttribute('data-dim')).toBe('false');
        const steps = (await tid(page, 'flow-step').allTextContents()).map((s: string) => s.replace(/\s+/g, ' '));
        expect(steps[0]).toContain('MessageList');
        expect(steps[0]).toContain('deleteMessage()');
        expect(steps[3]).toContain('messages');
        await shot('m43b-3-flow-1280-light.png');
        await tid(page, 'flow-picker').selectOption({ label: ID['map.flow.all']! });
        await until(async () => (await page.locator('[data-testid=map-node][data-dim=true]').count()) === 0, 'nothing dimmed', 5000);

        // 5. keyboard only: Escape clears, Tab through to a node, arrows move, Enter selects, Tab to the panel finding, Enter focuses the finding
        await page.keyboard.press('Escape');
        await until(async () => (await del.getAttribute('data-selected')) === 'false', 'Escape clears the selection', 5000);
        expect(await focusedNode(page), 'focus stays on the node').toContain('deleteMessage()');
        await page.keyboard.press('ArrowRight');
        expect(await focusedNode(page), 'arrow moved to a node of the next column').not.toContain('deleteMessage()');
        await page.keyboard.press('ArrowLeft');
        await nodeByTitle(page, 'deleteMessage()').focus();
        await page.keyboard.press('Enter');
        await until(async () => (await del.getAttribute('data-selected')) === 'true', 'Enter selects', 5000);
        let reached = false;
        for (let i = 0; i < 40 && !reached; i++) {
          await page.keyboard.press('Tab');
          reached = (await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))) === 'node-panel-finding';
        }
        expect(reached, 'Tab reaches the panel finding button').toBe(true);
        await page.keyboard.press('Enter');
        await until(async () => (await page.evaluate(() => document.activeElement?.closest('[data-testid=finding]') !== null)) === true, 'Enter focuses the finding', 5000);

        // 6. screenshots: 1280 dark, 360 light, 360 dark (the theme follows prefers-color-scheme)
        const files: string[] = [];
        await page.emulateMedia({ colorScheme: 'dark' });
        await until(async () => (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'dark', 'dark theme', 5000);
        for (const t of ['map-node-health', 'map-node-badge']) {
          const els = tid(page, t);
          for (let i = 0; i < (await els.count()); i++) expect(await contrastOf(els.nth(i), `dark ${t}#${i}`), `dark ${t}#${i} contrast`).toBeGreaterThanOrEqual(4.5);
        }
        files.push(await shot('m43b-4-recorded-1280-dark.png'));
        await page.setViewportSize({ width: 360, height: 740 });
        await until(async () => (await tid(page, 'map').getAttribute('data-orientation')) === 'vertical', 'vertical at 360 px', 5000);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll at 360 px').toBe(true);
        files.push(await shot('m43b-5-recorded-360-dark.png'));
        await page.emulateMedia({ colorScheme: 'light' });
        await until(async () => (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'light', 'light theme', 5000);
        files.push(await shot('m43b-6-recorded-360-light.png'));
        for (const f of files) expect(statSync(f).size, f).toBeGreaterThan(5000);
        expect((await view(page)).k).toBeGreaterThan(0);

        // 7. rules over the whole session
        const bad = log.requests.map((r: any) => r.url() as string).filter((u: string) => !u.startsWith('data:') && !u.startsWith(`${origin}/`) && u !== origin);
        expect(bad, 'requests that left this origin').toEqual([]);
        for (const h of await log.headers()) expect(h.url, 'the token is in no URL').not.toContain(srv.token);
        expect(await page.evaluate(() => (window as any).__csp), 'E153 no securitypolicyviolation in the whole session').toEqual([]);
        expect(consoleProblems(log, ['409 /api/findings', '409 /api/graph']), 'E154 the only tolerated line is the 404 of /api/recording').toEqual([]);
        expect(log.console.filter((c: any) => c.text.includes('404') && c.url.endsWith('/api/recording')).length).toBeLessThanOrEqual(1);
        expect(log.pageErrors).toEqual([]);
        expect(log.dialogs).toEqual([]);
        expect(log.console.filter((c: any) => c.text.includes(srv.token))).toEqual([]);
        expect((await page.content()).includes(srv.token), 'the token is not in the DOM').toBe(false);
      } catch (e) {
        const shown = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '(no page text)');
        await shot('m43b-failure.png').catch(() => undefined);
        throw new Error(`${(e as Error).message}\n--- the page said ---\n${shown.slice(0, 600)}`, { cause: e });
      } finally {
        tap.stop();
        await context.close().catch(() => undefined);
        await srv.close();
      }
      expect(await hashTree(fixture), 'the fixture itself was never touched').toBe(fixtureHash);
    },
    480_000,
  );
});
