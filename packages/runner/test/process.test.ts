// M2-3, M2-8, E3, E28: timeout, abort, no leftover process, and no shell / exec in the source.
// A "leftover" check reads the process STATE: a zombie counts as gone (PID 1 on the CI box and on this box
// does not reap, `kill(pid, 0)` says alive for a zombie).
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import { runTests } from '../src/index.ts';
import {
  REPO,
  cleanupAfterAll,
  keptCopy,
  liveProcessesIn,
  makeProject,
  matchExpected,
  processState,
  readExpected,
  runChecked,
  runnerFixture,
  safeRemove,
  sleep,
  tmp,
  waitFor,
} from './helpers.ts';

cleanupAfterAll();

async function readPid(copy: string): Promise<number | undefined> {
  try {
    const n = Number((await readFile(join(copy, 'child.pid'), 'utf8')).trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** the kept copy appears in workRoot when the run starts; find its child.pid (wait for the test to write it) */
async function waitForPid(workRoot: string, ms: number): Promise<{ pid: number; copy: string } | undefined> {
  return waitFor(async () => {
    const names = await readdir(workRoot).catch(() => []);
    for (const n of names) {
      const copy = join(workRoot, n, 'project');
      const pid = await readPid(copy);
      if (pid !== undefined) return { pid, copy };
    }
    return undefined;
  }, ms, 100);
}

async function expectGone(pid: number, label: string): Promise<void> {
  // the kill waits for the group; give the OS a moment to update the process table
  const state = await waitFor(async () => {
    const s = await processState(pid);
    return s === 'alive' ? undefined : s;
  }, 3000, 100);
  expect(state, `${label}: child ${pid} is still alive`).toBeDefined();
}

describe('E3 / E28 timeout: vitest-hang with timeoutMs 8000', () => {
  it('vitest-hang: timedOut true, run.timeout, back in well under 30 s, the sleeping child process is gone (PID state check)', async () => {
    const exp = await readExpected(join(runnerFixture('vitest-hang'), 'expected-run.json'));
    const proj = await makeProject({ from: runnerFixture('vitest-hang') });
    const workRoot = await tmp('atlas-work-');
    const t0 = Date.now();
    const { run } = await runChecked(proj, { timeoutMs: 8000, keepCopy: true, workRoot });
    const elapsed = Date.now() - t0;
    console.warn(`vitest-hang: returned after ${elapsed} ms, exitCode ${String(run.exitCode)}, diagnostics ${run.diagnostics.map((d) => d.code).join(',')}`);
    matchExpected(run, exp);
    expect(elapsed).toBeLessThan(exp.maxElapsedMs ?? 30000);
    expect(elapsed).toBeGreaterThanOrEqual(7500); // it really waited for the budget
    expect(run.limits.timeoutMs).toBe(8000);

    const copy = await keptCopy(workRoot);
    try {
      const pid = await readPid(copy);
      expect(pid, 'child.test.js wrote the PID of its sleeping child').toBeDefined();
      await expectGone(pid as number, 'after timeout');
      const live = await liveProcessesIn(copy);
      if (process.platform !== 'linux') console.warn('SKIP extra check: /proc scan of live processes in the copy (Linux only); PID state check ran');
      expect(live, `live processes still running in the copy: ${live.join(',')}`).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('timeout budget is TOTAL: a rerun gets only the time that is left (fake runner: attempt 1 fails fast, attempt 2 hangs)', async () => {
    const { fakeProject, fakeReport } = await import('./helpers.ts');
    const failing = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x' }] }]);
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1, sleepBeforeMs: 2000 }, { report: failing, exit: 1, hangAfter: true }] });
    const { run } = await runChecked(proj, { timeoutMs: 3000 });
    console.warn(`shared budget: durationMs ${run.durationMs} (attempt 1 takes 2000 ms, budget 3000 ms)`);
    expect(run.timedOut).toBe(true);
    expect(run.diagnostics.map((d) => d.code)).toContain('run.timeout');
    // shared budget: about 3000 ms + copy time. If every attempt had its own 3000 ms it would be >= 5000 ms.
    expect(run.durationMs).toBeLessThan(4400);
    expect(run.durationMs).toBeGreaterThanOrEqual(2900);
    expect(run.exitCode).toBe(1); // of the FIRST attempt (spec), not null from the killed rerun
  });

  it('a timed-out run does no reruns (fake runner: attempt 1 writes a failing report then hangs; exactly one invocation)', async () => {
    const { fakeProject, fakeReport, readInvocations } = await import('./helpers.ts');
    const failing = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x' }] }]);
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1, hangAfter: true }] });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { timeoutMs: 1500, keepCopy: true, workRoot });
    expect(run.timedOut).toBe(true);
    expect(run.exitCode).toBeNull(); // killed: null (spec)
    const copy = await keptCopy(workRoot);
    try {
      expect(await readInvocations(copy)).toHaveLength(1);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});

describe('E28 abort: AbortSignal kills the whole tree', () => {
  it('abort in the middle of vitest-hang: runTests throws AtlasError("aborted"), returns fast, no child left', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-hang') });
    const workRoot = await tmp('atlas-work-');
    const ac = new AbortController();
    const p = runTests({ rootDir: proj, trust: true, workRoot, keepCopy: true, timeoutMs: 120000, signal: ac.signal }).then(
      () => null,
      (e: unknown) => e,
    );
    const found = await waitForPid(workRoot, 40000);
    expect(found, 'the hang fixture started its child').toBeDefined();
    const t0 = Date.now();
    ac.abort();
    const err = await p;
    const elapsed = Date.now() - t0;
    console.warn(`abort: runTests rejected ${elapsed} ms after abort()`);
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    expect(elapsed).toBeLessThan(10000);
    try {
      await expectGone((found as { pid: number }).pid, 'after abort');
      expect(await liveProcessesIn((found as { copy: string }).copy)).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('an already aborted signal throws AtlasError("aborted") before anything is copied', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-pass') });
    const workRoot = await tmp('atlas-work-');
    const ac = new AbortController();
    ac.abort();
    const err = await runTests({ rootDir: proj, trust: true, workRoot, signal: ac.signal }).then(() => null, (e: unknown) => e);
    expect((err as AtlasError).code).toBe('aborted');
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('abort cleans up: the copy is removed (keepCopy false) and the source is unchanged', async () => {
    const { fakeProject, fakeReport, snapshotTree, diffListings } = await import('./helpers.ts');
    const proj = await fakeProject({ steps: [{ report: fakeReport([]), hangAfter: true }] });
    const before = await snapshotTree(proj);
    const workRoot = await tmp('atlas-work-');
    const ac = new AbortController();
    const p = runTests({ rootDir: proj, trust: true, workRoot, timeoutMs: 60000, signal: ac.signal }).then(() => null, (e: unknown) => e);
    await sleep(1500);
    ac.abort();
    const err = await p;
    expect((err as AtlasError).code).toBe('aborted');
    expect(await readdir(workRoot)).toEqual([]);
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });
});

describe('M2-8: how the runner is started', () => {
  it('the child is node (process.execPath) + the runner JS entry, with the documented argument list, in the copy as cwd', async () => {
    const { fakeProject, fakeReport, readInvocations } = await import('./helpers.ts');
    const proj = await fakeProject({ steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }] });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const inv = await readInvocations(copy);
      expect(inv).toHaveLength(1);
      const a = inv[0] as (typeof inv)[number];
      expect(a.execPath).toBe(process.execPath);
      expect(a.argv[1]).toMatch(/vitest\.mjs$/);
      expect(a.argv.slice(2)).toEqual(['run', '--reporter=json', `--outputFile=${join(copy, '.atlas', 'report.json')}`]);
      expect(a.cwd).toBe(copy);
      expect(run.tests).toHaveLength(1);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('jest args: --json --outputFile=<copy>/.atlas/report.json --cacheDirectory=<copy>/.atlas/jest-cache (fake jest)', async () => {
    const { fakeProject, fakeReport, readInvocations } = await import('./helpers.ts');
    const proj = await fakeProject({ runner: 'jest', steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }] });
    const workRoot = await tmp('atlas-work-');
    // the fake writes its report to --outputFile=...; for jest the flag is the same
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const a = (await readInvocations(copy))[0] as { argv: string[] };
      expect(a.argv[1]).toMatch(/jest\.js$/);
      expect(a.argv.slice(2)).toEqual(['--json', `--outputFile=${join(copy, '.atlas', 'report.json')}`, `--cacheDirectory=${join(copy, '.atlas', 'jest-cache')}`]);
      expect(run.runner).toBe('jest');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('a file name with spaces and shell characters reaches the runner as ONE argument and nothing is executed (no shell)', async () => {
    const weird = 'test/we ird $(touch PWNED); echo `id` & x.test.js';
    const proj = await makeProject({
      files: {
        'package.json': (await import('./helpers.ts')).vitestPkg(),
        [weird]: `import { expect, it } from 'vitest';\nit('fails always', () => { expect(1).toBe(2); });\n`,
      },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot, maxReruns: 1 });
    const copy = await keptCopy(workRoot);
    try {
      expect(run.tests).toHaveLength(1);
      expect(run.tests[0]?.attempts.map((a) => a.status)).toEqual(['failed', 'failed']); // the rerun really ran this file
      expect(await readdir(copy)).not.toContain('PWNED');
      expect(await readdir(proj)).not.toContain('PWNED');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});

describe('M2-8: no shell, no exec in packages/runner/src (grep test)', () => {
  it('no `shell: true`, no exec( , no execSync / execFileSync / spawnSync, only spawn + execFile are imported from child_process', async () => {
    const dir = join(REPO, 'packages', 'runner', 'src');
    const names = (await readdir(dir)).filter((n) => n.endsWith('.ts'));
    expect(names.length).toBeGreaterThanOrEqual(10);
    const imports = new Set<string>();
    for (const n of names) {
      const text = await readFile(join(dir, n), 'utf8');
      const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''); // comments may talk about it
      expect(code, `${n}: shell: true`).not.toMatch(/shell\s*:\s*(true|1|['"`])/);
      expect(code, `${n}: shell option set to anything but false`).not.toMatch(/shell\s*:\s*(?!false\b)\S/);
      expect(code, `${n}: exec(`).not.toMatch(/(^|[^A-Za-z0-9_$])exec\s*\(/);
      expect(code, `${n}: .exec(`).not.toMatch(/\.exec\s*\(/);
      expect(code, `${n}: execSync`).not.toMatch(/execSync/);
      expect(code, `${n}: execFileSync / spawnSync`).not.toMatch(/(execFileSync|spawnSync)/);
      expect(code, `${n}: eval or new Function`).not.toMatch(/(^|[^A-Za-z0-9_$.])eval\s*\(|new\s+Function\s*\(/);
      for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g)) {
        for (const part of (m[1] as string).split(',')) imports.add(part.trim().replace(/^type\s+/, '').replace(/\s+as\s+.*/, ''));
      }
      expect(code, `${n}: default or namespace import of child_process`).not.toMatch(/import\s+(\*\s+as\s+\w+|\w+)\s+from\s*['"](?:node:)?child_process['"]/);
      expect(code, `${n}: require of child_process`).not.toMatch(/require\(\s*['"](?:node:)?child_process['"]/);
    }
    const allowed = new Set(['spawn', 'execFile', 'ChildProcess', '']);
    expect([...imports].filter((i) => !allowed.has(i)), 'unexpected child_process imports').toEqual([]);
    // non-vacuous: the file that spawns is there and uses spawn with a false shell
    const exec = await readFile(join(dir, 'exec.ts'), 'utf8');
    expect(exec).toMatch(/shell:\s*false/);
    expect(exec).toMatch(/spawn\(process\.execPath/);
  });
});
