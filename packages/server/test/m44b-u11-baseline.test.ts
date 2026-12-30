/* eslint-disable @typescript-eslint/no-explicit-any */
// u11-m44b-fixes B1 (A-M4.4-27, spec 12.4 AC2): the job Test runs at the project ROOT; the fixer runs the tests after the patch in the PACKAGE folder of the
// finding's file (A-M4.4-23). The baseline handed to the fixer must say where it was made (`baselineDir`), and the REAL fixer must not mix the two.
// Fake heavy libraries (analyze, runTests, recordApp), the REAL verifyCandidate and copyProject, a copy of fixtures/team-chat as the project.
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TestRun } from '@system-atlas/schema';
import { FIXTURES, STATS, call, checkCorsAfterEach, cleanupAfterAll, expectedGraph, finished, goldenRecording, goldenTests, json, postJob, start, tmp, waitJob } from './helpers.ts';
import { attemptsOf, fixLab, me, recordAndFind, runFix } from './fix-helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

const run = (tests: { id: string; status: 'pass' | 'fail' }[]): TestRun => {
  const g = goldenTests();
  const n = (st: string): number => tests.filter((t) => t.status === st).length;
  return {
    ...g,
    exitCode: n('fail') > 0 ? 1 : 0,
    totals: { files: 1, tests: tests.length, pass: n('pass'), flaky: 0, fail: n('fail'), skipped: 0, todo: 0 },
    files: [{ file: 'x.test.js', status: n('fail') > 0 ? 'failed' : 'passed' }],
    tests: tests.map((t) => ({ id: t.id, file: 'x.test.js', fullName: t.id, ancestors: [], title: t.id, status: t.status, attempts: [] })),
    diagnostics: [],
  };
};
const ROOT_ID = 'root-suite.test.js::root only';
const PKG_ID = 'src/api.test.js::package only';

async function coping(): Promise<any> {
  const rec = goldenRecording();
  const f = rec.flows.find((x) => x.flowId === 'request:DELETE /api/messages/:id');
  if (f) f.clientErrors = [];
  const h = rec.health.find((x) => x.nodeId === 'client:client/src/api.js#deleteMessage');
  if (h) h.status = 'ok';
  return rec;
}

describe('B1: the JobManager tells the fixer where the baseline was made', () => {
  it('after a Test job the fix gets `baselineDir` = the folder the Test job ran in (the project root); before any Test job there is no baseline', async () => {
    const lab = fixLab();
    const s = await start({ trust: true, deps: lab.deps });
    const f = await recordAndFind(s);
    await runFix(s, f.id);
    expect(lab.verifyCalls[0]!.opts.baseline).toBeNull();
    const t = await postJob(me(s), 'test');
    await waitJob(me(s), json(t).jobId, finished, 'test done');
    const tests = json(await call(me(s), { path: '/api/tests' })).tests;
    await runFix(s, f.id);
    const second = lab.verifyCalls[1]!.opts;
    expect(second.baseline).toEqual(tests);
    expect(second.baselineDir).toBe(s.root);
    expect((s.calls.runTests.at(-1) as any).rootDir).toBe(s.root); // and that is where the Test job really ran
  });
});

describe('AC2 B1: a project with different suites at the root and in the target package (REAL fixer, fake libraries)', () => {
  async function monorepo(): Promise<{ s: Awaited<ReturnType<typeof start>>; root: string; seen: { rootDir: string; patched: boolean }[] }> {
    const root = join(await tmp('atlas-u11-srv-'), 'team-chat');
    await cp(join(FIXTURES, 'team-chat'), root, { recursive: true });
    const seen: { rootDir: string; patched: boolean }[] = [];
    const s = await start({
      trust: true,
      rootDir: root,
      deps: {
        analyze: (() => Promise.resolve({ graph: expectedGraph(), diagnostics: [], stats: { ...STATS } })) as any,
        runTests: ((o: any) => {
          const patched = !!o.overlay && o.overlay.length > 0;
          seen.push({ rootDir: o.rootDir, patched });
          // the root suite (what the Test job sees) is a different suite from the package suite
          if (o.rootDir === root) return Promise.resolve(run([{ id: ROOT_ID, status: 'pass' }]));
          // the package suite: green before the patch, a regression after it (the root run knows nothing about it)
          return Promise.resolve(run([{ id: PKG_ID, status: patched ? 'fail' : 'pass' }]));
        }) as any,
        recordApp: (async (o: any) => (!o.overlay || o.overlay.length === 0 ? goldenRecording() : coping())) as any,
      },
    });
    return { s, root, seen };
  }

  it('Test job at the root, then Fix: the verification runs its OWN baseline in the package folder, and the package regression is held as tests.broke', async () => {
    const { s, root, seen } = await monorepo();
    const f = await recordAndFind(s);
    const t = await postJob(me(s), 'test');
    await waitJob(me(s), json(t).jobId, finished, 'test done');
    expect(seen).toEqual([{ rootDir: root, patched: false }]);
    const { job } = await runFix(s, f.id, 'guard-status');
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(seen.slice(1)).toEqual([
      { rootDir: join(root, 'client'), patched: false },
      { rootDir: join(root, 'client'), patched: true },
    ]);
    const [a] = await attemptsOf(s);
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual([`tests.broke:${PKG_ID}`]);
    // GET /api/tests still shows the root run (the Test job and the UI are unchanged)
    expect(json(await call(me(s), { path: '/api/tests' })).tests.tests.map((x: any) => x.id)).toEqual([ROOT_ID]);
  });
});
