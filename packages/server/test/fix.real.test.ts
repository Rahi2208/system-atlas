/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): the REAL fixer library behind the server (real copy, real patch, real findings engine, real git refusal);
// only the slow/heavy libraries (analyze, runTests, recordApp) are fakes. RED ON PURPOSE until the server wires the fixer in.
// ROUND 9 (A-M4.4-22..24, logged in decision-log.md): the fixer now hands the USER's folders plus an `overlay` to runTests/recordApp, so the fakes below tell
// "patched" from "baseline" by `o.overlay` (they used `o.rootDir === root`, which is no longer true: the tests root is `client`). The last describe has
// the REAL runTests/recordApp on a git copy of team-chat (needs the fixed ports 3001/5173: see the F-n in 03-tests.md).
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import type { Deps } from '../src/index.ts';
import {
  FIXTURES,
  STATS,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectError,
  expectedGraph,
  finished,
  goldenRecording,
  goldenTests,
  hashTree,
  json,
  openSse,
  parseData,
  pointTmpAt,
  postJob,
  start,
  tmp,
  waitFor,
  waitJob,
} from './helpers.ts';
import type { Started } from './helpers.ts';
import { attemptsOf, linkTeamChatModules, me, postApply, postFix, recordAndFind, runFix, useFreePorts } from './fix-helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

let undoTmp = (): void => undefined;
let sandbox = '';
beforeAll(async () => {
  sandbox = await tmp('atlas-fixreal-tmp-');
  undoTmp = pointTmpAt(sandbox); // os.tmpdir() reads it on every call: the fixer's work copy lands here, so leftovers are visible
});
afterAll(() => undoTmp());
const workCopies = async (): Promise<string[]> => (await readdir(sandbox)).filter((n) => n.startsWith('system-atlas-'));

async function coping(): Promise<any> {
  const rec = await goldenRecording();
  const f = rec.flows.find((x) => x.flowId === 'request:DELETE /api/messages/:id');
  if (f) f.clientErrors = [];
  const h = rec.health.find((x) => x.nodeId === 'client:client/src/api.js#deleteMessage');
  if (h) h.status = 'ok';
  return rec;
}

/** a real copy of fixtures/team-chat is the project; fakes for the heavy libraries */
async function realProject(extra: Partial<Deps> = {}): Promise<{
  s: Started;
  root: string;
  unpatchedTestRoots: string[];
  patchedTests: { n: number; hold?: ReturnType<typeof deferred<void>> };
}> {
  const root = join(await tmp('atlas-fixreal-'), 'team-chat');
  await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
  const unpatchedTestRoots: string[] = [];
  const patchedTests: { n: number; hold?: ReturnType<typeof deferred<void>> } = { n: 0 };
  const s = await start({
    trust: true,
    rootDir: root,
    deps: {
      analyze: (() => Promise.resolve({ graph: expectedGraph(), diagnostics: [], stats: { ...STATS } })) as any,
      runTests: ((o: any) => {
        if (!o.overlay || o.overlay.length === 0) {
          unpatchedTestRoots.push(o.rootDir);
          return Promise.resolve(goldenTests());
        }
        patchedTests.n++;
        const h = patchedTests.hold;
        if (!h) return Promise.resolve(goldenTests());
        return new Promise((ok, bad) => {
          o.signal?.addEventListener('abort', () => bad(new AtlasError('aborted')), { once: true });
          void h.promise.then(() => ok(goldenTests()));
        });
      }) as any,
      recordApp: (async (o: any) => (!o.overlay || o.overlay.length === 0 ? goldenRecording() : coping())) as any,
      ...extra,
    },
  });
  return { s, root, unpatchedTestRoots, patchedTests };
}

describe('M4.4b real fixer behind the server', () => {
  it('happy-path (real library): record, fix => attempt `verified`, the diff adds the status guard around line 18, nothing was written into the project, no work copy is left', async () => {
    const { s, root } = await realProject();
    const f = await recordAndFind(s);
    expect(f.line).toBe(18);
    const before = await hashTree(root);
    const { job } = await runFix(s, f.id);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const [a] = await attemptsOf(s);
    expect(a).toMatchObject({ candidateId: 'guard-status', result: 'verified', heldBecause: [], file: 'client/src/api.js' });
    const added = a.diff.filter((d: any) => d.kind === 'add').map((d: any) => d.text);
    expect(added.join('\n')).toContain('status === 204');
    expect(await hashTree(root)).toBe(before);
    expect(await workCopies()).toEqual([]);
    expect(JSON.stringify(a)).not.toContain(root);
  });

  it('E90 real steps over SSE: both fixes run the baseline in the target package, even after a root Test job', async () => {
    const { s, root, unpatchedTestRoots } = await realProject();
    const f = await recordAndFind(s);
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    const one = await runFix(s, f.id, 'guard-status');
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === one.jobId && parseData(e).status === 'done', 'done');
    const stepsOf = (id: string): string[] => {
      const out: string[] = [];
      for (const e of c.events.filter((x) => x.event === 'job').map(parseData).filter((d) => d.jobId === id)) if (e.step && out[out.length - 1] !== e.step) out.push(e.step);
      return out;
    };
    expect(stepsOf(one.jobId)).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
    expect(unpatchedTestRoots).toEqual([join(root, 'client')]);
    const t = await postJob(me(s), 'test');
    await waitJob(me(s), json(t).jobId, finished, 'tests done');
    const two = await runFix(s, f.id, 'guard-status');
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === two.jobId && parseData(e).status === 'done', 'done 2');
    expect(stepsOf(two.jobId)).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
    expect(unpatchedTestRoots).toEqual([join(root, 'client'), root, join(root, 'client')]);
  });

  it('AC3: a missing patched test report holds the attempt and Apply returns attempt.notVerified', async () => {
    const { s } = await realProject({
      runTests: async (opts) => {
        const run = goldenTests();
        if (!opts.overlay?.length) return run;
        return {
          ...run,
          exitCode: 1,
          totals: { files: 0, tests: 0, pass: 0, flaky: 0, fail: 0, skipped: 0, todo: 0 },
          files: [],
          tests: [],
          diagnostics: [{ code: 'run.reportMissing', severity: 'error', args: [1, '', 'first', 'missing'] }],
        };
      },
    });
    const f = await recordAndFind(s);
    const { job } = await runFix(s, f.id, 'guard-status');
    expect(job.status).toBe('done');
    const [attempt] = await attemptsOf(s);
    expect(attempt).toMatchObject({ result: 'held', heldBecause: ['tests.unavailable'] });
    expectError(await postApply(s, { attemptId: attempt.id }), 409, 'attempt.notVerified');
  });

  it('E205 cancel in the tests step: the child work stops (signal aborted), the job is `cancelled`, the temp COPY is removed, the project is untouched, no attempt is stored', async () => {
    const { s, root, patchedTests } = await realProject();
    const f = await recordAndFind(s);
    const t = await postJob(me(s), 'test');
    await waitJob(me(s), json(t).jobId, finished, 'tests done');
    const before = await hashTree(root);
    patchedTests.hold = deferred<void>();
    const r = await postFix(s, { findingId: f.id, candidateId: 'guard-status' });
    const id = json(r).jobId as string;
    await waitFor(() => (patchedTests.n > 0 ? true : undefined), 'patched tests running');
    expect((await workCopies()).length).toBe(1); // the copy exists while the step runs (so "removed" below means something)
    expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` })).status).toBe(202);
    const job = await waitJob(me(s), id, finished, 'cancelled');
    expect(job.status).toBe('cancelled');
    await waitFor(async () => ((await workCopies()).length === 0 ? true : undefined), 'work copy removed');
    expect(await hashTree(root)).toBe(before);
    expect(await attemptsOf(s)).toEqual([]);
  });

  it('F3/E209 Apply with the REAL library on a folder that is not a git repo: 409 apply.noGit, body is code + empty args, the project is unchanged; the attempt can be retried', async () => {
    const { s, root } = await realProject();
    const f = await recordAndFind(s);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    const before = await hashTree(root);
    const r = await postApply(s, { attemptId: a.id });
    expectError(r, 409, 'apply.noGit');
    expect(json(r).error.args).toEqual([]);
    expect(r.body).not.toContain(root);
    expect(await hashTree(root)).toBe(before);
    expectError(await postApply(s, { attemptId: a.id }), 409, 'apply.noGit');
  });

  it('E206 the old routes keep working next to the fixer: a second fix after a finished one is accepted (one job at a time, no leak of the lock)', async () => {
    const { s } = await realProject();
    const f = await recordAndFind(s);
    await runFix(s, f.id);
    const { job } = await runFix(s, f.id);
    expect(job.status).toBe('done');
    expect(await attemptsOf(s)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// ROUND 9, A-M4.4-26 item 4: the REAL runTests and the REAL recordApp (no fakes for the heavy libraries) on a temp COPY of team-chat that is a git repo.
// Reaches `verified` only with the overlay design (A-M4.4-22..24): tests root `client` (its package.json, vitest linked), recording root = the project.
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=Setup', '-c', 'user.email=setup@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

describe.skipIf(!HAS_GIT)('M4.4b round 9: REAL runTests + REAL recordApp behind the server, on a git copy of team-chat (exit criterion 2 without the browser)', () => {
  it(
    'E2E-FIX (server): record (real) -> fix => attempt 1 `guard-status` is `verified` (baseline 1 pass + 1 fail, patched 2 pass, the DELETE flow has no client error), project tree (with .git) identical, no work copy left; Apply => atlas/fix-1 with exactly client/src/api.js, hooks silent',
    async () => {
      const root = join(await tmp('atlas-fixreal-git-'), 'team-chat');
      await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
      await linkTeamChatModules(root);
      await useFreePorts(root);
      await writeFile(join(root, '.gitignore'), 'node_modules\n');
      git(root, ['init', '-q', '-b', 'main']);
      git(root, ['add', '-A']);
      git(root, ['commit', '-q', '-m', 'initial']);
      const head0 = git(root, ['rev-parse', 'HEAD']).trim();
      const markerDir = await tmp('atlas-hook-marker-');
      const marker = join(markerDir, 'ran.txt');
      // F-61: `post-index-change` is NOT in this list: git itself fires it on every `git status` that refreshes the index, also the test's own
      for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge', 'reference-transaction', 'prepare-commit-msg']) {
        const p = join(root, '.git', 'hooks', hook);
        await writeFile(p, `#!/bin/sh\necho "${hook}" >> "${marker}"\nexit 0\n`);
        chmodSync(p, 0o755);
      }
      const bugBefore = await readFile(join(root, 'client', 'src', 'api.js'), 'utf8');
      // the test helper `start` waits for the automatic analysis; `real` removes the fast fakes, so analyze, runTests and recordApp are the REAL libraries
      const s = await start({ trust: true, rootDir: root, real: ['analyze', 'runTests', 'recordApp'] });
      const srv = s.srv;
      try {
        const f = await recordAndFind(s); // the REAL recorder, the REAL graph
        expect(f.line).toBe(18);
        const status0 = git(root, ['status', '--porcelain=v1', '-uall']);
        const treeBefore = await hashTree(root);
        const { job } = await runFix(s, f.id, 'guard-status');
        expect(job.status, JSON.stringify(job.error)).toBe('done');
        const [a] = await attemptsOf(s);
        expect(a, JSON.stringify(a)).toMatchObject({ candidateId: 'guard-status', result: 'verified', heldBecause: [], file: 'client/src/api.js' });
        expect(a.diff.filter((d: any) => d.kind === 'add').map((d: any) => d.text)).toEqual(['  if (res.status === 204) return null;']);
        expect(await hashTree(root), 'the project folder (with .git) is byte-identical after the verification').toBe(treeBefore);
        expect(git(root, ['status', '--porcelain=v1', '-uall'])).toBe(status0);
        expect(await workCopies(), 'no work copy of the fixer, the runner or the recorder is left').toEqual([]);
        expect(JSON.stringify(a)).not.toContain(root);

        const ok = await postApply(s, { attemptId: a.id });
        expect(ok.status, ok.body).toBe(200);
        expect(json(ok).branch).toBe('atlas/fix-1');
        expect(git(root, ['diff', '--name-only', 'HEAD', 'atlas/fix-1']).trim().split('\n')).toEqual(['client/src/api.js']);
        expect(git(root, ['rev-list', '--parents', '-n', '1', 'atlas/fix-1']).trim().split(' ')[1]).toBe(head0);
        expect(await readFile(join(root, 'client', 'src', 'api.js'), 'utf8'), 'the working file still has the bug').toBe(bugBefore);
        expect(git(root, ['status', '--porcelain=v1', '-uall'])).toBe(status0);
        expect(existsSync(marker), 'no hook ran').toBe(false);
        expectError(await postApply(s, { attemptId: a.id }), 409, 'apply.done'); // a second Apply of the same attempt
      } finally {
        await srv.close();
      }
    },
    500_000,
  );
});
