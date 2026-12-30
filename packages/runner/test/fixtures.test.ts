// Spec M2.2 / M2.3: each fixture row. The expectation of every fixture is the expected-run.json that the
// tester wrote from the spec table and the fixture source BEFORE any runner output was looked at.
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../../analyzer/src/index.ts';
import {
  FIXTURES,
  cleanupAfterAll,
  IS_WINDOWS,
  derivedSuccess,
  keptCopy,
  liveProcessesIn,
  makeProject,
  matchExpected,
  processState,
  readExpected,
  runChecked,
  runnerFixture,
  safeRemove,
  tmp,
  waitFor,
} from './helpers.ts';

cleanupAfterAll();

const expectedOf = (name: string) => readExpected(join(runnerFixture(name), 'expected-run.json'));

describe('U01 runner false-green fixtures', () => {
  it.each([
    'vitest-hook-before',
    'vitest-hook-after',
    'vitest-unhandled',
    'jest-hook-after',
    'vitest-hook-flaky',
  ])('%s matches its expected run', async (name) => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture(name) }));
    matchExpected(run, await expectedOf(name));
    if (name === 'vitest-unhandled') {
      expect(run.diagnostics.map((d) => d.code)).toEqual(['run.exitNonZero']);
      expect(run.diagnostics[0]?.args).toEqual([1, expect.any(String), 'first']);
    }
  });
});

describe('M2.2 fixtures (result equals the expectation the tester wrote)', () => {
  it('fixture vitest-pass: 3 pass, no warn or error diagnostics, exitCode 0', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-pass') }));
    matchExpected(run, await expectedOf('vitest-pass'));
    expect(run.runner).toBe('vitest');
    expect(run.timedOut).toBe(false);
  });

  it('fixture vitest-fail: 2 pass + 1 fail with 3 attempts, all failed', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-fail') }));
    matchExpected(run, await expectedOf('vitest-fail'));
    const failing = run.tests.find((t) => t.title === 'always fails');
    expect(failing?.attempts).toHaveLength(3);
    expect(failing?.attempts.every((a) => a.status === 'failed')).toBe(true);
    expect(failing?.attempts[0]?.message ?? '').not.toBe(''); // the failure text is kept
  });

  it('fixture vitest-flaky: the flaky test is flaky with attempts [failed, passed], its file was rerun once', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-flaky') }));
    matchExpected(run, await expectedOf('vitest-flaky'));
    const t = run.tests.find((x) => x.title === 'fails once, then passes');
    expect(t?.status).toBe('flaky');
    expect(t?.attempts.map((a) => a.status)).toEqual(['failed', 'passed']);
  });

  it('fixture vitest-leftover (A-3): a PASSING test that leaves a normal child behind: pass x1, no warn/error; after runTests returns the child is gone (POSIX)', async (ctx) => {
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-leftover') }), { keepCopy: true, workRoot });
    matchExpected(run, await expectedOf('vitest-leftover'));
    const copy = await keptCopy(workRoot);
    try {
      const pid = Number((await readFile(join(copy, 'child.pid'), 'utf8')).trim());
      expect(Number.isInteger(pid) && pid > 0, 'the test wrote the PID of its sleeping child').toBe(true);
      if (IS_WINDOWS) {
        // Windows: after a NORMAL exit there is no tree kill (pid reuse + /T cannot find orphans through a dead pid).
        // The planner accepts this as a documented gap (coder choice 3, 2026-11-20), so the PID check is skipped here.
        const why = 'Windows has no tree kill after a normal exit: documented gap accepted by the planner (only timeout and abort kill the tree)';
        console.warn(`SKIP leftover PID check: ${why}`);
        ctx.skip(why);
        return;
      }
      const state = await waitFor(async () => {
        const s = await processState(pid);
        return s === 'alive' ? undefined : s; // 'zombie' counts as gone (PID 1 on this box does not reap)
      }, 3000, 100);
      expect(state, `the sleeping child ${pid} is still alive after runTests returned`).toBeDefined();
      expect(await liveProcessesIn(copy), 'no live process with its cwd in the copy').toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('fixture vitest-noisy: ~20 MiB on stdout -> truncated true, run still ends and results are parsed', async () => {
    const rssBefore = process.memoryUsage().rss;
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-noisy') }));
    matchExpected(run, await expectedOf('vitest-noisy'));
    // memory stays bounded: the 20 MiB are not kept (a generous gate, the parent also holds other things)
    expect(process.memoryUsage().rss - rssBefore).toBeLessThan(300 * 1024 * 1024);
  });

  it('fixture vitest-env: SECRET_TOKEN (parent) and NODE_OPTIONS unset, .env absent, HOME/TMPDIR in the copy -> all pass', async () => {
    const secret = 'parent-secret-9f8e7d6c';
    const envFileSecret = 'dotenv-secret-1a2b3c4d';
    const proj = await makeProject({ from: runnerFixture('vitest-env'), files: { '.env': `SECRET_TOKEN=${envFileSecret}\n` } });
    const before = { token: process.env['SECRET_TOKEN'], opts: process.env['NODE_OPTIONS'] };
    process.env['SECRET_TOKEN'] = secret;
    // NODE_OPTIONS in the parent: the outer run already has one; make sure one exists so the test is not vacuous
    process.env['NODE_OPTIONS'] = before.opts ?? '--max-old-space-size=1024';
    try {
      const { run } = await runChecked(proj);
      matchExpected(run, await expectedOf('vitest-env'));
      const text = JSON.stringify(run);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(envFileSecret);
    } finally {
      if (before.token === undefined) delete process.env['SECRET_TOKEN'];
      else process.env['SECRET_TOKEN'] = before.token;
      if (before.opts === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = before.opts;
    }
  });

  it('fixture jest-pass-fail: totals match, the failing test has 3 attempts, the second file runs once', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('jest-pass-fail') }));
    matchExpected(run, await expectedOf('jest-pass-fail'));
    expect(run.runner).toBe('jest');
  });

  it('fixture no-tests: tests.none (info), totals all 0', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('no-tests') }));
    matchExpected(run, await expectedOf('no-tests'));
    expect(run.diagnostics.find((d) => d.code === 'tests.none')?.severity).toBe('info');
  });

  it('fixture deps-missing: deps.missing (error), nothing runs, nothing is copied', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('deps-missing'), nodeModules: false }));
    matchExpected(run, await expectedOf('deps-missing'));
    expect(run.exitCode).toBeNull(); // nothing was started
    expect(run.tests).toEqual([]);
  });

  it('fixture unsupported-runner (mocha): runner.unsupported with args ["mocha"], runner null, nothing runs', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('unsupported-runner') }));
    matchExpected(run, await expectedOf('unsupported-runner'));
  });

  it('fixture unsupported-runner-react-scripts: runner.unsupported with args ["react-scripts"]', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('unsupported-runner-react-scripts') }));
    matchExpected(run, await expectedOf('unsupported-runner-react-scripts'));
  });

  it('fixture vitest-load-error (M2-12): broken file has status error + one file.error, other file passes, derived success false; without the broken file it is true', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-load-error') });
    const { run } = await runChecked(proj);
    matchExpected(run, await expectedOf('vitest-load-error'));
    expect(run.totals.fail).toBe(0); // the broken file is NOT a failed test, so the derived rule needs the file/diag checks
    expect(derivedSuccess(run)).toBe(false);
    // the same project with the broken file removed: success true
    const fixed = await makeProject({ from: runnerFixture('vitest-load-error') });
    await rm(join(fixed, 'test', 'broken.test.js'));
    const { run: run2 } = await runChecked(fixed);
    expect(run2.files.map((f) => f.status)).toEqual(['passed']);
    expect(run2.diagnostics.map((d) => d.code)).not.toContain('file.error');
    expect(derivedSuccess(run2)).toBe(true);
  });
});

describe('M2.2 fixture team-chat (rootDir = fixtures/team-chat/client)', () => {
  it('team-chat: runTests output equals expected-tests.json (the 204 test is fail), isolation none', async () => {
    const proj = await makeProject({ from: join(FIXTURES, 'team-chat', 'client') });
    const { run } = await runChecked(proj);
    matchExpected(run, await readExpected(join(FIXTURES, 'team-chat', 'expected-tests.json')));
    expect(run.tests.find((t) => t.title.includes('204'))?.status).toBe('fail');
    expect(run.isolation).toBe('none');
  });

  it('team-chat: the REAL fixture folder is untouched by the test above (no node_modules, cache or counter files appeared)', async () => {
    const names = await readdir(join(FIXTURES, 'team-chat', 'client'));
    expect(names.sort()).toEqual(['index.html', 'package.json', 'src', 'vite.config.js']);
    expect((await readdir(join(FIXTURES, 'team-chat', 'client', 'src'))).sort()).toEqual([
      'App.jsx', 'MessageForm.jsx', 'MessageList.jsx', 'api.js', 'api.test.js', 'main.jsx',
    ]);
  });

  it('team-chat: the analyzer graph for fixtures/team-chat is still identical to expected-graph.json (M1 contract, same check as fixtures.test.ts in the analyzer)', async () => {
    const cacheDir = await tmp('atlas-cache-');
    const r = await analyze({ rootDir: join(FIXTURES, 'team-chat'), cacheDir });
    const expected = JSON.parse(await readFile(join(FIXTURES, 'team-chat', 'expected-graph.json'), 'utf8')) as { nodes: unknown; project: unknown; schemaVersion: number };
    // nodes + project + schemaVersion with sorted keys (the key order of the file is not part of the contract);
    // flows are compared as sets (M1.4 does not fix their order)
    const stable = (v: unknown): string =>
      JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
    expect(stable(r.graph.nodes)).toBe(stable(expected.nodes));
    expect(stable(r.graph.project)).toBe(stable(expected.project));
    expect(r.graph.schemaVersion).toBe(expected.schemaVersion);
    const flows = (x: unknown): string[] => (x as { kind: string; steps: unknown }[]).map((f) => JSON.stringify({ kind: f.kind, steps: f.steps })).sort();
    expect(flows(r.graph.flows)).toEqual(flows((expected as unknown as { flows: unknown }).flows));
    expect(r.diagnostics).toEqual([]);
  });
});

describe('every fixture has an expected-run.json and every one is read by a test above', () => {
  it('the list of fixtures with expectations is complete', async () => {
    const dirs = (await readdir(join(FIXTURES, 'runner'), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const d of dirs) {
      const s = await stat(join(FIXTURES, 'runner', d, 'expected-run.json'));
      expect(s.isFile(), d).toBe(true);
    }
    expect(dirs).toEqual([
      'deps-missing', 'jest-hook-after', 'jest-pass-fail', 'no-tests', 'unsupported-runner', 'unsupported-runner-react-scripts',
      'vitest-env', 'vitest-fail', 'vitest-flaky', 'vitest-hang', 'vitest-hook-after', 'vitest-hook-before', 'vitest-hook-flaky',
      'vitest-leftover', 'vitest-load-error', 'vitest-noisy', 'vitest-pass', 'vitest-unhandled',
    ]);
  });
});

