import { describe, expect, it } from 'vitest';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, makeProject, runChecked, vitestPkg } from './helpers.ts';

cleanupAfterAll();

// u01 round 7 (F-2c, tester U01-09 / U01-10): Vitest `projects` writes one report entry per project for the same
// physical test file, so one real path can appear twice (or more) in one report. The report has no project name and
// no promised order, so the identity of a file stays its real path. Its status is the worst one of its entries.
const file = 'test/shared.test.js';
const one = (d: { code: string; args: unknown[] }[]): unknown[] => d.map((x) => [x.code, x.args]);

describe('U01 F-2c: one path, several report entries (fake runner)', () => {
  // (a) U01-09: project A passes, project B cannot load the file
  it('project A passes, project B fails to load: exactly one file.error, not successful', async () => {
    const report = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'failed', tests: [] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.error', [file]]]);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[file, 'passed'], [file, 'error']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('the same, with the failing entry first (order of the entries does not matter)', async () => {
    const report = fakeReport([
      { name: file, status: 'failed', tests: [] },
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.error', [file]]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('two entries that both fail to load: still one file.error', async () => {
    const report = fakeReport([
      { name: file, status: 'failed', tests: [] },
      { name: file, status: 'failed', tests: [] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.error', [file]]]);
    expect(run.files).toHaveLength(2);
  });

  // (b) U01-10: project A passes, afterAll of project B throws, no rerun allowed
  it('project A passes, afterAll of project B fails, maxReruns 0: exactly one file.failed (not file.flaky), not successful', async () => {
    const report = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'failed', tests: [{ title: 'b', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.failed', [file]]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // (c) the same with reruns on (round 10, F-2e): a path listed twice is not rerun, so the hook failure stays
  it('the hook failure with maxReruns 1: the path is not rerun (F-2e): file.failed + rerun.skipped, not successful', async () => {
    const first = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'failed', tests: [{ title: 'b', status: 'passed' }] },
    ]);
    const second = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'passed', tests: [{ title: 'b', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(one(run.diagnostics)).toEqual([
      ['file.failed', [file]],
      ['rerun.skipped', [file, 'duplicate-path']],
    ]);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[file, 'passed'], [file, 'failed']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // (d) an `error` entry in attempt 1 next to a failing test (round 10: not rerun, the error stays)
  it('an error entry in attempt 1 with maxReruns 1: not rerun (F-2e), file.error + rerun.skipped, not successful', async () => {
    const first = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'a', status: 'failed', message: 'boom' }] },
      { name: file, status: 'failed', tests: [] },
    ]);
    const second = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'passed', tests: [{ title: 'b', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(one(run.diagnostics)).toEqual([
      ['file.error', [file]],
      ['rerun.skipped', [file, 'duplicate-path']],
    ]);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[file, 'failed'], [file, 'error']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // a path that is not in the rerun report keeps its old entries; the other path is replaced
  it('a path that the rerun report does not list keeps its entries', async () => {
    const other = 'test/other.test.js';
    const first = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'a', status: 'failed', message: 'boom' }] },
      { name: other, status: 'passed', tests: [{ title: 'o', status: 'passed' }] },
      { name: other, status: 'passed', tests: [{ title: 'o2', status: 'passed' }] },
    ]);
    const second = fakeReport([{ name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(run.files.map((f) => [f.file, f.status])).toEqual([
      [other, 'passed'],
      [other, 'passed'],
      [file, 'passed'],
    ]);
    expect(derivedSuccess(run)).toBe(true);
  });

  // a failing test in one entry, nothing wrong in the other: the path is listed twice, so it is not rerun (F-2e)
  it('a failing test in one entry: not rerun (F-2e), only rerun.skipped, test fails', async () => {
    const report = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'failed', tests: [{ title: 'b', status: 'failed', message: 'boom' }] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(one(run.diagnostics)).toEqual([['rerun.skipped', [file, 'duplicate-path']]]);
    expect(run.tests.map((t) => [t.fullName, t.status])).toEqual([['a', 'pass'], ['b', 'fail']]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

// A real Vitest run with `test.projects`: two projects include the same file. The project is built in a temp dir by
// the helpers (no fixture folder). Project `b` is the one that breaks.
describe('U01 F-2c: real Vitest `projects`, the same test file in two projects', () => {
  const config = (setupB: boolean, envB: boolean): string =>
    [
      "import { defineConfig } from 'vitest/config';",
      'export default defineConfig({',
      '  test: {',
      '    projects: [',
      "      { test: { name: 'a', include: ['test/shared.test.js'] } },",
      `      { test: { name: 'b', include: ['test/shared.test.js']${setupB ? ", setupFiles: ['./setup-b.js']" : ''}${envB ? ", env: { FAIL_HOOK: '1' }" : ''} } },`,
      '    ],',
      '  },',
      '});',
      '',
    ].join('\n');

  it('project b fails to load the file: one file.error, not successful', async () => {
    const project = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'vitest.config.js': config(true, false),
        'setup-b.js': "throw new Error('project b cannot load');\n",
        'test/shared.test.js': "import { expect, it } from 'vitest';\nit('works', () => { expect(1).toBe(1); });\n",
      },
    });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.error', [file]]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('afterAll of project b throws, maxReruns 0: one file.failed, not file.flaky, not successful', async () => {
    const project = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'vitest.config.js': config(false, true),
        'test/shared.test.js': [
          "import { afterAll, expect, it } from 'vitest';",
          "afterAll(() => { if (process.env.FAIL_HOOK) throw new Error('hook of project b'); });",
          "it('works', () => { expect(1).toBe(1); });",
          '',
        ].join('\n'),
      },
    });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(one(run.diagnostics)).toEqual([['file.failed', [file]]]);
    expect(derivedSuccess(run)).toBe(false);
  });
});
