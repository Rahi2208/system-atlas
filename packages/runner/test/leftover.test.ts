// A-3 (E28 widened): after EVERY attempt, normal or not, the process group is killed, so nothing a test started
// survives. POSIX only. A zombie counts as gone (PID 1 on this box does not reap; `kill(pid, 0)` says alive for a
// zombie, so the state is read from /proc or `ps`).
//
// Windows: the planner accepted a documented gap (coder choice 3, 2026-11-20): after a NORMAL exit there is no
// taskkill (the pid may be reused and /T cannot find orphans through a dead pid); only timeout and abort kill the
// tree there. So the "after a normal exit" tests are SKIPPED on Windows, with this reason printed.
// The timeout and abort paths are in process.test.ts (all OSes).
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  IS_WINDOWS,
  cleanupAfterAll,
  fakeProject,
  fakeReport,
  keptCopy,
  liveProcessesIn,
  processState,
  runChecked,
  safeRemove,
  tmp,
  waitFor,
} from './helpers.ts';

cleanupAfterAll();

const WIN_REASON = 'Windows: no tree kill after a NORMAL exit (pid reuse; /T cannot find orphans through a dead pid). Documented gap, accepted by the planner. Timeout and abort kills are tested in process.test.ts.';

const failing = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x' }] }]);
const passing = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);

async function pidOf(copy: string, n: number): Promise<number> {
  const v = Number((await readFile(join(copy, `child-${n}.pid`), 'utf8')).trim());
  expect(Number.isInteger(v) && v > 0, `child-${n}.pid holds a pid`).toBe(true);
  return v;
}

async function expectGone(pid: number, label: string): Promise<void> {
  const state = await waitFor(async () => {
    const s = await processState(pid);
    return s === 'alive' ? undefined : s;
  }, 3000, 100);
  expect(state, `${label}: child ${pid} is still alive`).toBeDefined();
}

describe('A-3: the process group is killed after EVERY attempt (fake runner that leaves a sleeping child behind)', () => {
  it('one attempt, normal exit 0 with a report: the sleeping child is gone when runTests returns', async (ctx) => {
    if (IS_WINDOWS) {
      console.warn(`SKIP: ${WIN_REASON}`);
      ctx.skip(WIN_REASON);
      return;
    }
    const proj = await fakeProject({ steps: [{ report: passing, exit: 0, spawnChild: true }] });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    expect(run.tests).toHaveLength(1);
    const copy = await keptCopy(workRoot);
    try {
      const pid = await pidOf(copy, 0);
      await expectGone(pid, 'after attempt 1');
      expect(await liveProcessesIn(copy)).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('RERUN attempts too: attempt 1 fails, attempt 2 fails, attempt 3 passes, each leaves a child: all THREE children are gone', async (ctx) => {
    if (IS_WINDOWS) {
      console.warn(`SKIP: ${WIN_REASON}`);
      ctx.skip(WIN_REASON);
      return;
    }
    const proj = await fakeProject({
      steps: [
        { report: failing, exit: 1, spawnChild: true },
        { report: failing, exit: 1, spawnChild: true },
        { report: passing, exit: 0, spawnChild: true },
      ],
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    expect(run.tests[0]?.attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'passed']);
    const copy = await keptCopy(workRoot);
    try {
      const pids = [await pidOf(copy, 0), await pidOf(copy, 1), await pidOf(copy, 2)];
      expect(new Set(pids).size, 'three different children').toBe(3);
      for (const [i, pid] of pids.entries()) await expectGone(pid, `after attempt ${i + 1}`);
      expect(await liveProcessesIn(copy)).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});
