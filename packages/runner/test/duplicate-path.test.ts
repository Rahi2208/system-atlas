import { describe, expect, it } from 'vitest';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, keptCopy, makeProject, readInvocations, runChecked, tmp, vitestPkg } from './helpers.ts';

cleanupAfterAll();

// u01 round 10 (F-2e): a path that a report lists more than once (Vitest `projects`) is never rerun. Test attempts
// and the file status of such a path come from the report that listed it twice; the rerun.skipped warning says so.
// A path that attempt 1 lists once but a rerun report lists twice: that rerun result is ignored.
const file = 'test/shared.test.js';
const other = 'test/other.test.js';
const skipped = (run: { diagnostics: { code: string; args: unknown[] }[] }): unknown[] =>
  run.diagnostics.filter((d) => d.code === 'rerun.skipped').map((d) => d.args);
const codes = (run: { diagnostics: { code: string }[] }): string[] => run.diagnostics.map((d) => d.code);

const aPass = { name: file, status: 'passed' as const, tests: [{ title: 'one', status: 'passed' as const }] };
const bFail = { name: file, status: 'failed' as const, tests: [{ title: 'one', status: 'failed' as const, message: 'boom' }] };

describe('U01 F-2e: a path listed twice in attempt 1 is not rerun (fake runner)', () => {
  // (a) U01-13: maxTests cuts the failing twin off; the path must still not be read as green
  it('maxTests 1, [A passed, B failed]: one invocation, A pass, file.failed, rerun.skipped, not successful', async () => {
    const project = await fakeProject({ steps: [{ report: fakeReport([aPass, bFail]), exit: 1 }, { report: fakeReport([aPass]), exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxTests: 1, maxReruns: 1, keepCopy: true, workRoot });
    expect(await readInvocations(await keptCopy(workRoot))).toHaveLength(1);
    expect(run.tests.map((t) => t.status)).toEqual(['pass']);
    expect(run.truncated).toBe(true);
    expect(codes(run)).toContain('file.failed');
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // (b) U01-14: two entries, the second fails, reruns allowed
  it('two entries, B fails, maxReruns 2: no rerun, A pass, B fail, rerun.skipped, not successful', async () => {
    const project = await fakeProject({ steps: [{ report: fakeReport([aPass, bFail]), exit: 1 }, { report: fakeReport([aPass, aPass]), exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 2, keepCopy: true, workRoot });
    expect(await readInvocations(await keptCopy(workRoot))).toHaveLength(1);
    expect(run.tests.map((t) => [t.id, t.status, t.attempts.length])).toEqual([
      [`${file}::one`, 'pass', 1],
      [`${file}::one#2`, 'fail', 1],
    ]);
    expect(codes(run)).not.toContain('file.flaky');
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('a hook failure only (no failing test) in a path listed twice: no rerun, file.failed, rerun.skipped', async () => {
    const report = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'a', status: 'passed' }] },
      { name: file, status: 'failed', tests: [{ title: 'b', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }, { report: fakeReport([aPass]), exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    expect(await readInvocations(await keptCopy(workRoot))).toHaveLength(1);
    expect(codes(run)).toEqual(['file.failed', 'rerun.skipped'].sort());
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('a duplicate path next to a single failing path: only the single path is rerun', async () => {
    const first = fakeReport([
      aPass,
      bFail,
      { name: other, status: 'failed', tests: [{ title: 'o', status: 'failed', message: 'x' }] },
    ]);
    const second = fakeReport([{ name: other, status: 'passed', tests: [{ title: 'o', status: 'passed' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const inv = await readInvocations(await keptCopy(workRoot));
    expect(inv).toHaveLength(2);
    expect(inv[1]?.argv.join(' ')).toContain(other.replace('test/', ''));
    expect(inv[1]?.argv.join(' ')).not.toContain('shared');
    expect(run.tests.map((t) => [t.fullName, t.status])).toEqual([
      ['o', 'flaky'],
      ['one', 'pass'],
      ['one', 'fail'],
    ]);
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // (d) reruns are off: nothing is skipped, so nothing is said
  it('a failing path listed twice with maxReruns 0: no rerun.skipped', async () => {
    const project = await fakeProject({ steps: [{ report: fakeReport([aPass, bFail]), exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(codes(run)).not.toContain('rerun.skipped');
    expect(run.tests.map((t) => t.status)).toEqual(['pass', 'fail']);
    expect(derivedSuccess(run)).toBe(false);
  });

  // (e) nothing would have been rerun
  it('a path listed twice where everything passes: no rerun.skipped, one invocation, successful', async () => {
    const project = await fakeProject({ steps: [{ report: fakeReport([aPass, aPass]), exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 2, keepCopy: true, workRoot });
    expect(await readInvocations(await keptCopy(workRoot))).toHaveLength(1);
    expect(run.diagnostics).toEqual([]);
    expect(derivedSuccess(run)).toBe(true);
  });
});

describe('U01 F-2e: a path listed once in attempt 1 but twice in a rerun report (fake runner)', () => {
  // (c)
  it('the rerun result of that path is ignored: attempt 1 stands (fail), no third run, one rerun.skipped', async () => {
    const first = fakeReport([{ name: file, status: 'failed', tests: [{ title: 'one', status: 'failed', message: 'boom' }] }]);
    const second = fakeReport([aPass, aPass]); // would turn the test green if it were used
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }, { report: second, exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 2, keepCopy: true, workRoot });
    expect(await readInvocations(await keptCopy(workRoot))).toHaveLength(2);
    expect(run.tests.map((t) => [t.status, t.attempts.length])).toEqual([['fail', 1]]);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([[file, 'failed']]);
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(codes(run)).not.toContain('file.flaky');
    expect(derivedSuccess(run)).toBe(false);
  });

  it('other paths of the same rerun report are still used', async () => {
    const first = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'one', status: 'failed', message: 'boom' }] },
      { name: other, status: 'failed', tests: [{ title: 'o', status: 'failed', message: 'x' }] },
    ]);
    const second = fakeReport([aPass, aPass, { name: other, status: 'passed', tests: [{ title: 'o', status: 'passed' }] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 0 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(run.tests.map((t) => [t.fullName, t.status])).toEqual([
      ['o', 'flaky'],
      ['one', 'fail'],
    ]);
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

describe('U01 F-2e: a path listed once keeps the n-th pairing (fake runner)', () => {
  it('twins in one entry are paired by their place in the report', async () => {
    const first = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'one', status: 'passed' }, { title: 'one', status: 'failed', message: 'boom' }] },
    ]);
    const second = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'one', status: 'failed', message: 'boom' }, { title: 'one', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(run.tests.map((t) => [t.id, t.status, t.attempts.map((a) => a.status)])).toEqual([
      [`${file}::one`, 'flaky', ['passed', 'failed']],
      [`${file}::one#2`, 'flaky', ['failed', 'passed']],
    ]);
    expect(codes(run)).not.toContain('rerun.skipped');
  });
});

// (f) A real Vitest run with `test.projects`: the same file in two projects, the test "always" fails only in project b.
describe('U01 F-2e: real Vitest `projects`, a test that fails in one project only', () => {
  it('maxReruns 2: no rerun (every test has one attempt), fail, rerun.skipped, not successful', async () => {
    const project = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'vitest.config.js': [
          "import { defineConfig } from 'vitest/config';",
          'export default defineConfig({',
          '  test: {',
          '    projects: [',
          "      { test: { name: 'a', include: ['test/shared.test.js'] } },",
          "      { test: { name: 'b', include: ['test/shared.test.js'], env: { FAIL_B: '1' } } },",
          '    ],',
          '  },',
          '});',
          '',
        ].join('\n'),
        'test/shared.test.js': [
          "import { expect, it } from 'vitest';",
          "it('always', () => { expect(process.env.FAIL_B).toBeUndefined(); });",
          '',
        ].join('\n'),
      },
    });
    const { run } = await runChecked(project, { maxReruns: 2 });
    // a rerun would add attempts to the failing test; there is no invocation log with the real runner
    expect(run.tests.map((t) => [t.status, t.attempts.length]).sort()).toEqual([['fail', 1], ['pass', 1]]);
    expect(run.totals.fail).toBe(1);
    expect(skipped(run)).toEqual([[file, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });
});
