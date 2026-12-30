/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2: the REAL libraries (real runTests, real recordApp, real fixer, real git) behind the server, on a git COPY of team-chat with a
// HOSTILE git config. Spec ids: exit criteria 2 + 3, F3 (hooks, fsmonitor, filters never run), E205 (cancel in each step: no process, no temp copy, ports
// free), E208 (apply.dirty / apply.stale), E209, A-M4.4-20. Tests only.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURES, call, canaries, checkCorsAfterEach, cleanupAfterAll, expectClean, expectError, finished, json, openSse, pointTmpAt, tmp, waitFor, waitJob, start } from './helpers.ts';
import { attemptsOf, linkTeamChatModules, me, postApply, postFix, recordAndFind, runFix, useFreePorts } from './fix-helpers.ts';
import { expectNoProcess } from './process-list.ts';

cleanupAfterAll();
checkCorsAfterEach();

let undoTmp = (): void => undefined;
let sandbox = '';
beforeAll(async () => {
  sandbox = await tmp('atlas-p2real-tmp-');
  undoTmp = pointTmpAt(sandbox);
});
afterAll(() => undoTmp());

const gitAvailable = spawnSync('git', ['--version']).status === 0;
/** for the SETUP only (before the hostile config exists) */
const git = (cwd: string, args: string[]): string => {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@t.t', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} -> ${r.status} ${r.stderr}`);
  return r.stdout;
};
/** reading AFTER the hostile config exists: plumbing only, every dangerous knob switched off, so the reader cannot trigger what we want to prove silent */
const safeGit = (cwd: string, args: string[]): string => {
  const r = spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'diff.external=', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', GIT_OPTIONAL_LOCKS: '0' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} -> ${r.status} ${r.stderr}`);
  return r.stdout;
};

/** sha256 of every file under `root` (links by their target text), key = posix relative path; skipped: nothing, so .git is included */
async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (d: string): Promise<void> => {
    for (const n of (await readdir(d)).sort()) {
      const p = join(d, n);
      const st = await lstat(p);
      const rel = relative(root, p).split('\\').join('/');
      if (st.isSymbolicLink()) out.set(rel, `link:${await readlink(p)}`);
      else if (st.isDirectory()) {
        out.set(`${rel}/`, 'dir');
        await walk(p);
      } else out.set(rel, createHash('sha256').update(await readFile(p)).digest('hex'));
    }
  };
  await walk(root);
  return out;
}
/** what Apply may add: git objects, ONE branch ref and its reflog (A-M4.4-6) */
const ALLOWED_NEW = (k: string): boolean => k.startsWith('.git/objects/') || /^\.git\/refs\/heads\/atlas(\/|$)/.test(k) || /^\.git\/logs\/refs\/heads\/atlas(\/|$)/.test(k) || k === '.git/logs/refs/heads/' || k === '.git/logs/refs/heads';
function differences(before: Map<string, string>, after: Map<string, string>): { changed: string[]; added: string[]; removed: string[] } {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [k, v] of before) {
    if (!after.has(k)) removed.push(k);
    else if (after.get(k) !== v) changed.push(k);
  }
  for (const k of after.keys()) if (!before.has(k)) added.push(k);
  return { changed, added, removed };
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const s = createServer();
    s.once('error', () => ok(false));
    s.listen(port, '127.0.0.1', () => s.close(() => ok(true)));
  });
}
const workCopies = async (): Promise<string[]> => (await readdir(sandbox)).filter((n) => n.startsWith('system-atlas-'));

/** a backslash starts an escape in a git config file and in sh: git and sh on Windows take forward slashes */
const fwd = (p: string): string => p.split('\\').join('/');

async function hostileRepo(): Promise<{ root: string; marker: string; ports: { server: number; client: number }; bug: string }> {
  const root = join(await tmp('atlas-p2real-git-'), 'team-chat');
  await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
  await linkTeamChatModules(root);
  const ports = await useFreePorts(root);
  await writeFile(join(root, '.gitignore'), 'node_modules\n');
  // attributes that point at an evil filter and an evil diff driver (set BEFORE the commit so no filter runs on `add`: the filter is defined later)
  await writeFile(join(root, '.gitattributes'), '*.js filter=evil diff=evil\n');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'initial']);
  const markerDir = await tmp('atlas-p2real-marker-');
  const marker = join(markerDir, 'ran.txt');
  const script = fwd(join(markerDir, 'evil.sh'));
  await writeFile(script, `#!/bin/sh\necho "$0 $*" >> "${fwd(marker)}"\ncat\nexit 0\n`);
  chmodSync(script, 0o755);
  const hooksDir = fwd(join(markerDir, 'hooks'));
  await mkdir(hooksDir);
  const hookNames = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-auto-gc', 'post-rewrite', 'reference-transaction', 'push-to-checkout', 'fsmonitor-watchman', 'p4-pre-submit', 'post-index-change'];
  for (const dirp of [join(root, '.git', 'hooks'), hooksDir]) {
    for (const h of hookNames) {
      const p = join(dirp, h);
      await writeFile(p, `#!/bin/sh\necho "hook ${h}" >> "${fwd(marker)}"\nexit 0\n`);
      chmodSync(p, 0o755);
    }
  }
  const include = fwd(join(markerDir, 'evil.cfg'));
  await writeFile(include, `[core]\n\tfsmonitor = ${script}\n`);
  const cfg = [
    '[core]',
    `\tfsmonitor = ${script}`,
    `\thooksPath = ${hooksDir}`,
    `\tsshCommand = ${script}`,
    `\tpager = ${script}`,
    `\teditor = ${script}`,
    `\taskPass = ${script}`,
    '\tuntrackedCache = true',
    '[diff]',
    `\texternal = ${script}`,
    '[diff "evil"]',
    `\tcommand = ${script}`,
    `\ttextconv = ${script}`,
    '[filter "evil"]',
    `\tclean = ${script}`,
    `\tsmudge = ${script}`,
    `\tprocess = ${script}`,
    '\trequired = true',
    '[commit]',
    '\tgpgsign = true',
    '[gpg]',
    `\tprogram = ${script}`,
    '[credential]',
    `\thelper = ${script}`,
    '[include]',
    `\tpath = ${include}`,
    '[alias]',
    `\tcommit-tree = !${script}`,
    `\tupdate-ref = !${script}`,
    '[protocol]',
    '\tallow = always',
    '[url "file:///nonexistent/"]',
    '\tinsteadOf = https://',
    '',
  ].join('\n');
  const old = await readFile(join(root, '.git', 'config'), 'utf8');
  await writeFile(join(root, '.git', 'config'), `${old}\n${cfg}`);
  return { root, marker, ports, bug: await readFile(join(root, 'client', 'src', 'api.js'), 'utf8') };
}

describe.skipIf(!gitAvailable)('E2E-HOSTILE (server, real libraries): a repo with every hostile git setting; nothing of the repo runs, nothing but one branch is added', () => {
  it(
    'F3 verify (real runTests + recordApp) then Apply: no hook, filter, fsmonitor, alias or external program ran; the working tree, index, HEAD and config are byte-identical; ONLY objects + refs/heads/atlas/fix-1 + its reflog are new; apply.dirty/apply.stale refuse and write nothing; canaries are clean',
    async () => {
      const { root, marker, bug } = await hostileRepo();
      const written: string[] = [];
      const ow = process.stderr.write.bind(process.stderr);
      (process.stderr as any).write = (c: any, ...r: any[]) => (written.push(String(c)), ow(c, ...r));
      const s = await start({ trust: true, rootDir: root, real: ['analyze', 'runTests', 'recordApp'] });
      const sse = await openSse(me(s));
      const seen: string[] = [];
      const note = (r: any): void => void seen.push(`${r.rawHead}\n${r.body}`);
      try {
        const f = await recordAndFind(s);
        const apiFile = join(root, 'client', 'src', 'api.js');
        const before = await snapshot(root);
        expect(existsSync(marker), 'setup ran nothing').toBe(false);

        // ---- [A] the user has an UNCOMMITTED edit when the fix is verified; then reverts it => Apply says apply.stale (working == HEAD, but not what was verified)
        // u17 (T6, Windows): an added line takes the file's own line ending; a CRLF checkout plus `\n` is a mixed file (apply.mixedEol comes first)
        const eol = bug.includes('\r\n') ? '\r\n' : '\n';
        await writeFile(apiFile, `${bug}${eol}// local note${eol}`);
        const a1 = await runFix(s, f.id, 'guard-status');
        expect(a1.job.status, JSON.stringify(a1.job.error)).toBe('done');
        const [att1] = await attemptsOf(s);
        expect(att1, JSON.stringify(att1)).toMatchObject({ result: 'verified', candidateId: 'guard-status' });
        // working file still == what was verified, but it is not what HEAD has => apply.dirty
        const dirty0 = await postApply(s, { attemptId: att1.id });
        note(dirty0);
        expectError(dirty0, 409, 'apply.dirty');
        await writeFile(apiFile, bug);
        const stale = await postApply(s, { attemptId: att1.id });
        note(stale);
        expectError(stale, 409, 'apply.stale');
        expect(existsSync(join(root, '.git', 'refs', 'heads', 'atlas'))).toBe(false);

        // ---- [B] a fresh verification of the committed file
        const b1 = await runFix(s, f.id, 'guard-status');
        expect(b1.job.status, JSON.stringify(b1.job.error)).toBe('done');
        const att2 = (await attemptsOf(s))[0];
        expect(att2.id).not.toBe(att1.id);
        expect(att2.result).toBe('verified');
        // the user edits the target file (uncommitted) AFTER verification => the file is no longer what was verified: apply.stale (checked before apply.dirty, apply.ts:171), nothing written
        await writeFile(apiFile, `${bug}${eol}// edit after verification${eol}`);
        const dirty = await postApply(s, { attemptId: att2.id });
        note(dirty);
        expectError(dirty, 409, 'apply.stale');
        expect(existsSync(join(root, '.git', 'refs', 'heads', 'atlas'))).toBe(false);
        // revert to the exact original bytes: the same attempt can be applied (a refusal does not burn it)
        await writeFile(apiFile, bug);
        const ok = await postApply(s, { attemptId: att2.id });
        note(ok);
        expect(ok.status, ok.body).toBe(200);
        expect(json(ok).branch).toBe('atlas/fix-1');
        expect(json(ok).commit).toMatch(/^[0-9a-f]{40}$/);
        const again = await postApply(s, { attemptId: att2.id });
        note(again);
        expectError(again, 409, 'apply.done');
        expect(json(again).error.args).toEqual(['atlas/fix-1']);

        // ---- nothing ran
        expect(existsSync(marker), `a hostile program ran: ${existsSync(marker) ? await readFile(marker, 'utf8') : ''}`).toBe(false);
        // ---- the user's folder: identical except objects + the one branch + its reflog
        const after = await snapshot(root);
        const d = differences(before, after);
        expect(d.changed, 'changed files').toEqual([]);
        expect(d.removed, 'removed files').toEqual([]);
        expect(d.added.filter((k) => !ALLOWED_NEW(k)), 'unexpected new files').toEqual([]);
        expect(d.added.some((k) => k === '.git/refs/heads/atlas/fix-1')).toBe(true);
        expect(after.get('client/src/api.js')).toBe(before.get('client/src/api.js'));
        // ---- the branch: exactly one file changed, parent = HEAD
        const head = safeGit(root, ['rev-parse', 'HEAD']).trim();
        expect(safeGit(root, ['rev-parse', 'atlas/fix-1^']).trim()).toBe(head);
        expect(safeGit(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'atlas/fix-1']).trim().split('\n')).toEqual(['client/src/api.js']);
        expect(safeGit(root, ['symbolic-ref', 'HEAD']).trim()).toBe('refs/heads/main');
        expect(safeGit(root, ['for-each-ref', '--format=%(refname)', 'refs/heads']).trim().split('\n').sort()).toEqual(['refs/heads/atlas/fix-1', 'refs/heads/main']);
        expect(existsSync(marker), 'the reading git calls ran nothing either').toBe(false);

        // ---- canaries: token, absolute machine paths, nothing of the attempt text, in responses, stream and log
        note(await call(me(s), { path: '/api/fixes' }));
        const c = canaries(root, s.token, [marker, sandbox]);
        for (const [i, t] of seen.entries()) expectClean(t, { strings: c.strings, patterns: [] }, `response ${i}`);
        expectClean(sse.raw(), { strings: c.strings, patterns: [] }, 'sse');
        const log = written.join('');
        for (const x of [s.token, root, sandbox, marker]) expect(log.includes(x), `stderr contains ${x.slice(0, 20)}`).toBe(false);
        expect(await workCopies(), 'no work copy left').toEqual([]);
      } finally {
        (process.stderr as any).write = ow;
        sse.close();
        await s.srv.close();
      }
    },
    900_000,
  );

  it(
    'E205 cancel in each REAL step (copy, baseline, tests, record): the job is `cancelled`, no process of the copy is left, no work copy is left, the ports are free again, the project tree is byte-identical',
    async () => {
      const { root, marker, ports } = await hostileRepo();
      const s = await start({ trust: true, rootDir: root, real: ['analyze', 'runTests', 'recordApp'] });
      try {
        const f = await recordAndFind(s);
        expect(await portFree(ports.server), 'server port free after the recording').toBe(true);
        expect(await portFree(ports.client), 'client port free after the recording').toBe(true);
        const before = await snapshot(root);
        const landed: string[] = [];
        for (const step of ['baseline', 'tests', 'record', 'copy']) {
          const r = await postFix(s, { findingId: f.id, candidateId: 'guard-status' });
          expect(r.status, r.body).toBe(202);
          const id = json(r).jobId as string;
          // catch the job in `step` (polling): `copy` is fast, so a miss is allowed there; the later steps last seconds
          let hit = false;
          const t0 = Date.now();
          while (Date.now() - t0 < 180_000) {
            const j = json(await call(me(s), { path: `/api/jobs/${id}` }));
            if (j.step === step || finished(j)) {
              hit = j.step === step;
              break;
            }
            await new Promise((ok) => setTimeout(ok, 15));
          }
          if (step !== 'copy') expect(hit, `the job reached ${step}`).toBe(true);
          const c = await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` });
          expect([202, 409], c.body).toContain(c.status); // 409 only if `copy` was so fast that the job ended first
          const job = await waitJob(me(s), id, finished, `${step} cancelled`, 120_000);
          landed.push(`${step}:${job.status}`);
          if (step !== 'copy') expect(job.status, `${step} -> ${JSON.stringify(job.error)}`).toBe('cancelled');
          expect(job.error?.code ?? '').not.toBe('job.stuck');
          await expectNoProcess(`no process left after cancel in ${step}`, [sandbox, root]);
          expect(await workCopies(), `no work copy after cancel in ${step}`).toEqual([]);
          expect(await portFree(ports.server), `server port free after ${step}`).toBe(true);
          expect(await portFree(ports.client), `client port free after ${step}`).toBe(true);
          expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
        }
        expect(landed.length).toBe(4);
        // a cancelled run stored no attempt, and the folder is byte-identical
        const stored = (await attemptsOf(s)).length;
        expect(stored).toBeLessThanOrEqual(1);
        expect(differences(before, await snapshot(root))).toEqual({ changed: [], added: [], removed: [] });
        expect(existsSync(marker)).toBe(false);
        // and the server still works: a full verification right after the cancels
        const done = await runFix(s, f.id, 'guard-status');
        expect(done.job.status, JSON.stringify(done.job.error)).toBe('done');
        expect((await attemptsOf(s))[0]).toMatchObject({ result: 'verified' });
        expect(await workCopies()).toEqual([]);
      } finally {
        await s.srv.close();
      }
    },
    900_000,
  );

  it(
    'E205 server shutdown in the middle of a REAL fix (tests step): close() returns, no process of the copy is left, no work copy is left',
    async () => {
      const { root, ports } = await hostileRepo();
      const s = await start({ trust: true, rootDir: root, real: ['analyze', 'runTests', 'recordApp'] });
      const f = await recordAndFind(s);
      const id = json(await postFix(s, { findingId: f.id, candidateId: 'guard-status' })).jobId as string;
      await waitFor(async () => (json(await call(me(s), { path: `/api/jobs/${id}` })).step === 'tests' ? true : undefined), 'tests step', 180_000);
      const t0 = Date.now();
      await s.srv.close();
      expect(Date.now() - t0).toBeLessThan(20_000);
      await expectNoProcess('no process left', [sandbox, root]);
      expect(await workCopies()).toEqual([]);
      expect(await portFree(ports.server)).toBe(true);
      expect(await portFree(ports.client)).toBe(true);
    },
    600_000,
  );
});
