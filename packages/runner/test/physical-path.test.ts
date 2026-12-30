// N-1 (reviewer round 2): the run folder must be used by its REAL path. Vitest and Jest work from the physical cwd,
// so when the temp parent goes through a link (macOS: /var -> /private/var; Linux: TMPDIR or workRoot is a link)
// the file names they report are physical, and a copy path that is the GIVEN (linked) path cannot be made relative.
//
// Expectations come from the spec (M2-7, A-1, A-6) and the TestCase format, not from the runner's output:
//  - every tests[].file and files[].file is relative, forward slashes, never absolute, never `<copy>...`, never `..`
//  - tests[].id is `<relative file>::<fullName>`
//  - flaky fixture: the flaky test is `flaky` with attempts [failed, passed] (its file was rerun once)
//  - failing fixture: the failing test has 3 attempts, all failed, status `fail`
//  - jest fixture: the failing test has 3 attempts
// These tests are RED on head f4a2545 until the coder fix for N-1 lands (createWorkBase returns realpath(base)).
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TestRun } from '@system-atlas/schema';
import { runTests } from '../src/index.ts';
import { cleanupAfterAll, dirLink, linkProblem, makeProject, nodeModulesFarm, runnerFixture, tmp } from './helpers.ts';

cleanupAfterAll();

const ENV_NAMES = ['TMPDIR', 'TMP', 'TEMP'] as const;

/** run `fn` with os.tmpdir() pointing at `dir` (TMPDIR for POSIX, TMP/TEMP for Windows); restore afterwards */
async function withTmpdir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const saved = ENV_NAMES.map((n) => [n, process.env[n]] as const);
  for (const n of ENV_NAMES) process.env[n] = dir;
  try {
    return await fn();
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

/** a real folder and a link to it; returns both (real path is already realpath'd) */
async function realAndLink(): Promise<{ real: string; link: string }> {
  const base = await tmp('atlas-n1-');
  const real = join(base, 'real');
  await mkdir(real);
  const link = join(base, 'link');
  await dirLink(real, link);
  return { real, link };
}

const looksAbsolute = (f: string): boolean => f.startsWith('/') || /^[A-Za-z]:/.test(f) || f.startsWith('\\\\');

function expectRelativeNames(run: TestRun): void {
  expect(run.tests.length, 'the run found tests (non-vacuous)').toBeGreaterThan(0);
  for (const f of [...run.tests.map((t) => t.file), ...run.files.map((f) => f.file)]) {
    expect(looksAbsolute(f), `file name must be relative: ${f}`).toBe(false);
    expect(f.includes('\\'), `forward slashes only: ${f}`).toBe(false);
    expect(f.startsWith('..'), `must not start with ..: ${f}`).toBe(false);
    expect(f.includes('system-atlas-'), `must not start with the copy folder: ${f}`).toBe(false);
    expect(/^test\/[^/]+\.test\.js$/.test(f), `expected test/<name>.test.js, got: ${f}`).toBe(true);
  }
  for (const t of run.tests) expect(t.id).toBe(`${t.file}::${t.fullName}`);
}

type Mode = 'TMPDIR is a link (no workRoot)' | 'workRoot is a link';

async function runThroughLink(mode: Mode, fixture: string): Promise<{ run: TestRun; real: string }> {
  await nodeModulesFarm(); // build the farm BEFORE TMPDIR is changed
  const project = await makeProject({ from: runnerFixture(fixture) }); // a realpath'd project, as the helper makes it
  const { real, link } = await realAndLink();
  const run =
    mode === 'TMPDIR is a link (no workRoot)'
      ? await withTmpdir(link, () => runTests({ rootDir: project, trust: true }))
      : await runTests({ rootDir: project, trust: true, workRoot: link });
  // the copy is removed again, in the REAL folder behind the link (so the run really used it)
  expect(await readdir(real), 'run folder removed').toEqual([]);
  return { run, real };
}

const problem = await linkProblem();
if (problem !== null) console.warn(`N-1 tests SKIPPED: this machine cannot make links (${problem})`);

describe.skipIf(problem !== null)('N-1: run folder reached through a link (Vitest and Jest report physical paths)', () => {
  it('N-1 sanity: the link really is a link (realpath differs from the given path)', async () => {
    const { real, link } = await realAndLink();
    expect(await realpath(link)).toBe(real);
    expect(link).not.toBe(real);
  });

  for (const mode of ['TMPDIR is a link (no workRoot)', 'workRoot is a link'] as const) {
    describe(`N-1 [${mode}]`, () => {
      it('N-1 happy: vitest-fail, names are relative, id is file::fullName, failing test has 3 failed attempts and status fail', async () => {
        const { run } = await runThroughLink(mode, 'vitest-fail');
        expect(run.runner).toBe('vitest');
        const bad = run.tests.find((t) => t.title === 'always fails');
        expect(bad?.status).toBe('fail');
        expect(bad?.attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'failed']);
        expectRelativeNames(run);
        expect(run.files.map((f) => f.file)).toEqual(['test/mixed.test.js']);
        expect(run.tests.map((t) => t.id)).toEqual([
          'test/mixed.test.js::mixed passes one',
          'test/mixed.test.js::mixed passes two',
          'test/mixed.test.js::mixed always fails',
        ]);
      });

      it('N-1 flaky: vitest-flaky, the flaky test is flaky with attempts [failed, passed] (the file was rerun once), names relative', async () => {
        const { run } = await runThroughLink(mode, 'vitest-flaky');
        const t = run.tests.find((x) => x.title === 'fails once, then passes');
        expect(t?.status).toBe('flaky');
        expect(t?.attempts.map((a) => a.status)).toEqual(['failed', 'passed']);
        expect(run.totals).toMatchObject({ flaky: 1, fail: 0, pass: 1 });
        expectRelativeNames(run);
        expect(run.files.map((f) => f.file)).toEqual(['test/flaky.test.js']);
        expect(t?.id).toBe('test/flaky.test.js::flaky fails once, then passes');
      });

      it('N-1 jest: jest-pass-fail, names relative, id is file::fullName, the failing test has 3 failed attempts', async () => {
        const { run } = await runThroughLink(mode, 'jest-pass-fail');
        expect(run.runner).toBe('jest');
        const bad = run.tests.find((t) => t.title === 'always fails');
        expect(bad?.status).toBe('fail');
        expect(bad?.attempts).toHaveLength(3);
        expect(bad?.attempts.every((a) => a.status === 'failed')).toBe(true);
        expectRelativeNames(run);
        expect(run.files.map((f) => f.file)).toEqual(['test/calc.test.js', 'test/other.test.js']);
        expect(bad?.file).toBe('test/calc.test.js');
      });
    });
  }
});
