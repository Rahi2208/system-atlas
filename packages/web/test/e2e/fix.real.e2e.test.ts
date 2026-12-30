/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): EXIT CRITERION 2 of M4.4, as written. Real headless Chromium, the REAL server (createAtlasServer with the built UI),
// the REAL libraries (runner, recorder, findings, fixer), REAL git, on a temp COPY of fixtures/team-chat that is a git repo (git init, one commit).
// Trust granted, record, press "Coba perbaiki" => attempt 1 (guard-status) is `verified`, the diff is around line 18; the project folder tree hash
// is unchanged by the verification; "Terapkan" + confirm => branch atlas/fix-1 with exactly one changed file, the working tree still has the bug,
// `git status` as before, marker-writing hooks did not run; a second Apply shows apply.done. Screenshots (1280/360, light/dark) of the card, the
// diff and the confirmation go to ATLAS_SHOT_DIR (default: <tmp>/atlas-web-shots). If git is missing the test is SKIPPED with a message.
// Fixed ports 3001/5173 (the fixture's run.json): this project (`web-e2e`) runs alone, after `server-e2e`.
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync } from 'node:fs';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAtlasServer } from '../../../server/src/index.ts';
import type { AtlasServer } from '../../../server/src/index.ts';
import { FIXTURES, cleanupAfterAll, hashTree, tmp } from '../../../server/test/helpers.ts';
import { linkTeamChatModules } from '../../../server/test/fix-helpers.ts';
import { WEB } from '../helpers.ts';
import { buildDist, cleanBuild, consoleProblems, launchBrowser, mkdirp, newUiPage, openPanel, openResultTab, tid, until } from './helpers.ts';

cleanupAfterAll();
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
if (!HAS_GIT) console.warn('SKIPPED fix.real.e2e: git is not installed, so the Apply end-to-end test cannot run (the verification part needs a repo too)');
const D = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const ID = D('id');
const SHOT_DIR = process.env['ATLAS_SHOT_DIR'] ?? join(tmpdir(), 'atlas-web-shots');
const ALLOWED_RACE = ['409 /api/findings', '409 /api/graph'];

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

/** git with a clean environment and a fixed identity ONLY for the setup commit (the repo itself gets no user.name, so Apply may use the fallback) */
function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync('git', ['-c', 'user.name=Setup', '-c', 'user.email=setup@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

describe.skipIf(!HAS_GIT)('M4.4 exit criterion 2: team-chat copy as a git repo, real fixer, real git, real Chromium', () => {
  it(
    'E2E-FIX: record -> "Coba perbaiki" -> attempt 1 verified (diff around line 18) -> folder untouched -> screenshots -> "Terapkan" + confirm -> atlas/fix-1 (one file), working tree and git status unchanged, hooks silent -> second Apply = apply.done',
    async () => {
      const fixture = join(FIXTURES, 'team-chat');
      const root = join(await tmp(), 'team-chat');
      await cp(fixture, root, { recursive: true });
      // ROUND 9 (A-M4.4-26 item 4): REAL runTests + REAL recordApp. Besides the recorder's modules in <root>/node_modules, `client/node_modules/vitest` is linked
      // (the tests root is `client`, A-M4.4-23). Checked offline: `vitest run` in a copy of client with only this link = 1 pass + 1 fail (the 204 test).
      await linkTeamChatModules(root);
      await writeFile(join(root, '.gitignore'), 'node_modules\n');
      git(root, ['init', '-q', '-b', 'main']);
      git(root, ['add', '-A']);
      git(root, ['commit', '-q', '-m', 'initial']);
      const head0 = git(root, ['rev-parse', 'HEAD']).trim();
      // hooks that would leave a marker if git ran them (installed AFTER the setup commit)
      const markerDir = await tmp('atlas-hook-marker-');
      const marker = join(markerDir, 'ran.txt');
      // A-M4.4-26: `post-index-change` is NOT in the list: git fires it itself on every `git status` that refreshes the index (the test's own too)
      for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge', 'reference-transaction', 'prepare-commit-msg']) {
        const p = join(root, '.git', 'hooks', hook);
        await writeFile(p, `#!/bin/sh\necho "${hook}" >> "${marker}"\nexit 0\n`);
        chmodSync(p, 0o755);
      }
      const bugBefore = await readFile(join(root, 'client', 'src', 'api.js'), 'utf8');
      expect(bugBefore.replace(/\r\n/g, '\n')).toContain('  return res.json();\n}\n');

      const srv: AtlasServer = await createAtlasServer({ rootDir: root, trust: true, deps: { staticRoot: dist } });
      const origin = srv.url;
      const { page, context, log } = await newUiPage(browser, { locale: 'id-ID' });
      try {
        await page.goto(`${origin}/#t=${srv.token}`);
        await until(async () => (await tid(page, 'finding').count()) === 1, 'the code finding shows', 90_000);
        // 1. record (real recorder), the finding turns into rec and gets the Fix button
        await openPanel(page, 'work');
        await tid(page, 'job-record').click();
        await until(async () => (await page.locator('[data-testid=finding][data-source=rec]').count()) === 1, 'the finding turns into rec', 170_000);
        await until(async () => (await tid(page, 'job-record').isEnabled()) === true, 'the record job is over');
        const status0 = git(root, ['status', '--porcelain=v1', '-uall']);
        const treeBefore = await hashTree(root); // includes .git: the verification must not write anywhere in the project
        const fixBtn = page.locator('[data-testid=finding][data-source=rec]').getByTestId('finding-fix');
        expect(((await fixBtn.textContent()) ?? '').trim()).toBe('Coba perbaiki');
        expect(await fixBtn.isEnabled()).toBe(true);

        // 2. fix: the real fixer copies, patches, runs the tests, records and compares
        await fixBtn.click();
        await until(async () => (await tid(page, 'fix-attempt').count()) >= 1, 'an attempt shows', 400_000);
        await openResultTab(page, 'changes');
        const first = tid(page, 'fix-attempt').first();
        expect(await first.getAttribute('data-result'), 'attempt 1 is verified (guard-status)').toBe('verified');
        expect(await first.getAttribute('data-candidate')).toBe('guard-status');
        expect(await first.getByTestId('fix-held-reason').count()).toBe(0);
        const lines = await first.getByTestId('fix-diff-line').evaluateAll((els: any[]) => els.map((e) => [e.getAttribute('data-kind'), e.textContent]));
        const added = lines.filter((l: any) => l[0] === 'add').map((l: any) => l[1]);
        expect(added, 'one inserted guard line').toEqual(['+  if (res.status === 204) return null;']);
        expect(lines.filter((l: any) => l[0] === 'del')).toEqual([]);
        expect(lines.some((l: any) => l[1] === ' ' + '  return res.json();'), 'the diff is around line 18 (return res.json())').toBe(true);
        expect(lines.some((l: any) => /deleteMessage|fetch\(`\/api\/messages/.test(l[1]))).toBe(true);
        expect(await hashTree(root), 'the project folder (with .git) is byte-identical after the verification').toBe(treeBefore);
        expect(git(root, ['status', '--porcelain=v1', '-uall'])).toBe(status0);
        expect(existsSync(marker)).toBe(false);
        expect(await tid(page, 'finding-fix').first().isEnabled(), 'the Fix button is back after the job').toBe(true);

        // 3. screenshots: card, diff, confirmation; 1280 and 360 px, light and dark (opening the dialog sends nothing)
        await mkdirp(SHOT_DIR);
        for (const [w, h] of [[1280, 900], [360, 740]] as const) {
          for (const scheme of ['light', 'dark'] as const) {
            const shot = await newUiPage(browser, { locale: 'id-ID', viewport: { width: w, height: h }, colorScheme: scheme });
            try {
              await shot.page.goto(`${origin}/#t=${srv.token}`);
              await until(async () => (await tid(shot.page, 'fix-attempt').count()) >= 1, 'the attempt is back after a fresh load (GET /api/fixes)', 60_000);
              await openResultTab(shot.page, 'changes');
              const card = tid(shot.page, 'fix-attempt').first();
              await card.scrollIntoViewIfNeeded();
              await card.screenshot({ path: join(SHOT_DIR, `m44b-card-${w}-${scheme}.png`) });
              await tid(shot.page, 'fix-diff').first().screenshot({ path: join(SHOT_DIR, `m44b-diff-${w}-${scheme}.png`) });
              await card.getByTestId('fix-apply').click();
              await tid(shot.page, 'apply-dialog').waitFor({ timeout: 10_000 });
              await shot.page.screenshot({ path: join(SHOT_DIR, `m44b-confirm-${w}-${scheme}.png`) });
              await shot.page.keyboard.press('Escape');
              expect(consoleProblems(shot.log, ALLOWED_RACE)).toEqual([]);
            } finally {
              await shot.context.close();
            }
          }
        }

        // 4. Apply: confirm in the dialog
        await first.getByTestId('fix-apply').click();
        const dlg = tid(page, 'apply-dialog');
        await dlg.waitFor({ timeout: 10_000 });
        expect(((await tid(page, 'apply-safe-note').textContent()) ?? '')).toContain('tidak mengubah file kerjamu');
        expect(((await tid(page, 'apply-branch-rule').textContent()) ?? '')).toContain('atlas/fix-N');
        await tid(page, 'apply-confirm').click();
        await tid(page, 'apply-result').waitFor({ timeout: 60_000 });
        expect(((await tid(page, 'apply-result-branch').textContent()) ?? '')).toContain('atlas/fix-1');
        expect(await tid(page, 'apply-result-merge').textContent()).toContain('git merge atlas/fix-1');
        expect(await tid(page, 'apply-result-switch').textContent()).toContain('git switch atlas/fix-1');
        await tid(page, 'apply-result').screenshot({ path: join(SHOT_DIR, 'm44b-result-1280-light.png') });

        // 5. what git and the folder say
        expect(git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/atlas']).trim()).toBe('atlas/fix-1');
        expect(git(root, ['diff', '--name-only', 'HEAD', 'atlas/fix-1']).trim().split('\n')).toEqual(['client/src/api.js']);
        expect(git(root, ['rev-list', '--parents', '-n', '1', 'atlas/fix-1']).trim().split(' ')[1]).toBe(head0);
        expect(git(root, ['show', 'atlas/fix-1:client/src/api.js'])).toContain('if (res.status === 204) return null;');
        const commit = git(root, ['rev-parse', 'atlas/fix-1']).trim();
        expect(((await tid(page, 'apply-result-commit').textContent()) ?? '')).toContain(commit.slice(0, 7));
        expect(await readFile(join(root, 'client', 'src', 'api.js'), 'utf8'), 'the working file still has the bug').toBe(bugBefore);
        expect(git(root, ['rev-parse', 'HEAD']).trim()).toBe(head0);
        expect(git(root, ['symbolic-ref', 'HEAD']).trim()).toBe('refs/heads/main');
        expect(git(root, ['status', '--porcelain=v1', '-uall']), '`git status` as before').toBe(status0);
        expect(existsSync(marker), 'no hook ran').toBe(false);

        // 6. a second Apply of the same attempt: apply.done, no second branch
        await first.getByTestId('fix-apply').click();
        await tid(page, 'apply-dialog').waitFor({ timeout: 10_000 });
        await tid(page, 'apply-confirm').click();
        await tid(page, 'apply-error').waitFor({ timeout: 30_000 });
        expect(((await tid(page, 'apply-error').textContent()) ?? '')).toContain(ID['code.apply.done']!.replace('{0}', 'atlas/fix-1'));
        expect(git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/atlas']).trim()).toBe('atlas/fix-1');
        expect(existsSync(marker)).toBe(false);

        // 7. rules 3 and 4 over the whole session
        for (const r of log.requests) {
          const u = r.url() as string;
          expect(u.startsWith(`${origin}/`) || u.startsWith('data:'), u).toBe(true);
          expect(u).not.toContain(srv.token);
        }
        expect(await page.content()).not.toContain(srv.token);
        expect(log.console.map((c) => c.text).join('\n')).not.toContain(srv.token);
        // A-M4.4-26: Chromium prints the deliberate `409 /api/apply` (apply.done of the second Apply) as a console problem
        expect(consoleProblems(log, [...ALLOWED_RACE, '409 /api/apply'])).toEqual([]);
        expect(log.pageErrors).toEqual([]);
      } finally {
        await context.close();
        await srv.close();
      }
    },
    600_000,
  );
});
