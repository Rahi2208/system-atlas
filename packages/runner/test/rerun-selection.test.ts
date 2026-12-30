import { describe, expect, it } from 'vitest';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, keptCopy, readInvocations, runChecked, tmp } from './helpers.ts';

cleanupAfterAll();

const a = 'test/a.test.js';
const b = 'test/b.test.js';

async function attemptFilters(workRoot: string): Promise<string[][]> {
  return (await readInvocations(await keptCopy(workRoot))).map(({ argv }) => argv.slice(5).filter((x) => !x.startsWith('--exclude='))); // round 12: the exclude args are checked in rerun-extra-files.test.ts
}

// u01 round 5 (U01-06): the next rerun is built from the full report of the LAST attempt only
describe('U01 rerun selection', () => {
  it.each([1, 2])('stops after 2 attempts when the failed test is skipped in the rerun and the file passes (maxTests %i)', async (maxTests) => {
    const first = fakeReport([{ name: a, status: 'failed', tests: [{ title: 'one', status: 'passed' }, { title: 'two', status: 'failed' }] }]);
    const second = fakeReport([{ name: a, status: 'passed', tests: [{ title: 'one', status: 'passed' }, { title: 'two', status: 'pending' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxTests, keepCopy: true, workRoot });
    expect(await attemptFilters(workRoot)).toEqual([[], [`./${a}`]]);
    expect(run.files.map((f) => f.status)).toEqual(['passed']);
  });

  it('does not run a file again when the rerun report does not list it', async () => {
    const first = fakeReport([
      { name: a, status: 'failed', tests: [{ title: 'one', status: 'passed' }] },
      { name: b, status: 'failed', tests: [{ title: 'two', status: 'passed' }] },
    ]);
    // the rerun report lists only the first file, and it passes
    const second = fakeReport([{ name: a, status: 'passed', tests: [{ title: 'one', status: 'passed' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { keepCopy: true, workRoot });
    expect(await attemptFilters(workRoot)).toEqual([[], [`./${a}`, `./${b}`]]);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['file.failed', [b]],
      ['file.flaky', [a]],
    ]);
  });
});

// u01 round 6 (U01-08): file.error comes from the FINAL status of a file, also when it only broke in a rerun
describe('U01 file.error after a rerun', () => {
  // a rerun report where the module did not load: status failed with no test results = status error
  const notLoaded = fakeReport([{ name: a, status: 'failed', tests: [] }]);

  it('emits exactly one file.error when a hook-failed file fails to load in the rerun', async () => {
    const first = fakeReport([{ name: a, status: 'failed', tests: [{ title: 'one', status: 'pending' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: notLoaded, exit: 1 }] });
    const { run } = await runChecked(project);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[a, 'error']]);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([['file.error', [a]]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('emits exactly one file.error when a file with a failed assertion fails to load in the rerun', async () => {
    const first = fakeReport([{ name: a, status: 'failed', tests: [{ title: 'one', status: 'failed' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: notLoaded, exit: 1 }] });
    const { run } = await runChecked(project);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[a, 'error']]);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([['file.error', [a]]]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

// u01 round 5 (U01-07): stdout is the fallback only when stderr is really empty
describe('U01 exitNonZero tail source', () => {
  const passing = fakeReport([{ name: a, status: 'passed', tests: [{ title: 'one', status: 'passed' }] }]);

  it('uses the stderr tail when stderr was cut and its tail is only whitespace', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: passing, stderr: 'stderr-message' + ' '.repeat(5000), stdout: 'stdout-fallback', syncOutput: true }] });
    const { run } = await runChecked(project);
    const tail = String(run.diagnostics.find((d) => d.code === 'run.exitNonZero')?.args[1]);
    expect(tail).toBe(' '.repeat(1024));
  });

  it('falls back to stdout when the whole stderr is only whitespace', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: passing, stderr: '  \n  ', stdout: 'stdout-fallback', syncOutput: true }] });
    const { run } = await runChecked(project);
    const tail = String(run.diagnostics.find((d) => d.code === 'run.exitNonZero')?.args[1]);
    expect(tail).toContain('stdout-fallback');
  });
});
