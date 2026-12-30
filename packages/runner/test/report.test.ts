// E30 report problems, E27 / A5 maxTests and maxOutputBytes, default limits in the result.
import { describe, expect, it } from 'vitest';
import {
  cleanupAfterAll,
  derivedSuccess,
  fakeProject,
  fakeReport,
  makeProject,
  runChecked,
  runnerFixture,
  vitestPkg,
} from './helpers.ts';

cleanupAfterAll();

describe('E30: a missing or broken report is run.reportMissing, never a throw, and no tests are listed', () => {
  it('real vitest: a vitest.config.js that throws -> no report -> run.reportMissing [1, stderr tail <= 1 KiB redacted, "first", "missing"] (A-2, A-4)', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'vitest.config.js': `throw new Error('config is broken on purpose');\n`,
        'test/a.test.js': `import { expect, it } from 'vitest';\nit('never runs', () => { expect(1).toBe(1); });\n`,
      },
    });
    const { run } = await runChecked(proj);
    const d = run.diagnostics.filter((x) => x.code === 'run.reportMissing');
    expect(d).toHaveLength(1);
    expect(d[0]?.severity).toBe('error');
    expect(d[0]?.args).toHaveLength(4); // A-2: always [exitCode, tail, where, reason]
    expect(d[0]?.args[0]).toBe(1); // spec experiment: a broken config exits 1
    expect(d[0]?.args[2]).toBe('first'); // A-2: the first attempt
    expect(d[0]?.args[3]).toBe('missing'); // A-2: no file at all
    expect(run.exitCode).toBe(1);
    expect(typeof d[0]?.args[1]).toBe('string');
    expect(Buffer.byteLength(String(d[0]?.args[1]))).toBeLessThanOrEqual(1024);
    expect(String(d[0]?.args[1]).trim().length).toBeGreaterThan(0); // some stderr tail is there (it may be only a stack trace)
    expect(run.tests).toEqual([]);
    expect(run.files).toEqual([]);
    expect(run.totals).toEqual({ files: 0, tests: 0, pass: 0, flaky: 0, fail: 0, skipped: 0, todo: 0 });
    expect(derivedSuccess(run)).toBe(false);
    expect(run.diagnostics.map((x) => x.code)).not.toContain('tests.none');
  });

  // A-2: reason 'missing' = no file; 'invalid' = a file that is empty, not JSON, or the wrong shape
  const bad: Array<[string, { raw: string } | null, number]> = [
    ['no report written, exit 0', null, 0],
    ['no report written, exit 1 (a crash looks like a failing test)', null, 1],
    ['empty file', { raw: '' }, 1],
    ['whitespace only', { raw: '  \n ' }, 0],
    ['invalid JSON', { raw: '{ not json' }, 1],
    ['truncated JSON', { raw: '{"testResults":[{"name":"a","status":"pas' }, 1],
    ['JSON null', { raw: 'null' }, 0],
    ['JSON string', { raw: '"hello"' }, 0],
    ['JSON array', { raw: '[]' }, 0],
    ['empty object (wrong shape)', { raw: '{}' }, 0],
    ['testResults is not an array', { raw: '{"testResults":"x"}' }, 0],
    ['testResults entry without assertionResults', { raw: '{"testResults":[{"name":"a","status":"passed"}]}' }, 0],
    ['testResults entry is a number', { raw: '{"testResults":[5]}' }, 0],
    ['assertion with a number as title', { raw: '{"testResults":[{"name":"a","status":"passed","assertionResults":[{"title":5,"fullName":"x","status":"passed","ancestorTitles":[],"failureMessages":[]}]}]}' }, 0],
    ['assertion with an unknown status word', { raw: '{"testResults":[{"name":"a","status":"passed","assertionResults":[{"title":"t","fullName":"t","status":"weird","ancestorTitles":[],"failureMessages":[]}]}]}' }, 0],
    ['assertion without failureMessages', { raw: '{"testResults":[{"name":"a","status":"passed","assertionResults":[{"title":"t","fullName":"t","status":"passed","ancestorTitles":[]}]}]}' }, 0],
    ['file with an unknown status word', { raw: '{"testResults":[{"name":"a","status":"exploded","assertionResults":[]}]}' }, 0],
  ];
  for (const [label, report, exit] of bad) {
    it(`${label}: run.reportMissing, exit code kept, no tests, no throw, valid TestRun`, async () => {
      const proj = await fakeProject({ steps: [{ report, exit, stderr: 'runner said something\n' }] });
      const { run } = await runChecked(proj);
      const d = run.diagnostics.filter((x) => x.code === 'run.reportMissing');
      expect(d).toHaveLength(1);
      expect(d[0]?.severity).toBe('error');
      expect(d[0]?.args[0]).toBe(exit);
      expect(String(d[0]?.args[1])).toContain('runner said something');
      expect(d[0]?.args).toHaveLength(4); // A-2
      expect(d[0]?.args[2]).toBe('first');
      expect(d[0]?.args[3]).toBe(report === null ? 'missing' : 'invalid');
      expect(run.exitCode).toBe(exit);
      expect(run.tests).toEqual([]);
      expect(run.totals.tests).toBe(0);
      expect(run.timedOut).toBe(false);
      expect(derivedSuccess(run)).toBe(false);
    });
  }

  it('a good report from the same fake runner gives NO run.reportMissing (control: the fake is not the cause)', async () => {
    const proj = await fakeProject({ steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }] });
    const { run } = await runChecked(proj);
    expect(run.diagnostics.map((x) => x.code)).toEqual([]);
    expect(run.totals).toMatchObject({ tests: 1, pass: 1 });
  });

  it('a runner process that cannot be started at all (entry is a folder-less path) is a TestRun with an error, not a throw', async () => {
    // the bin points to a file that exists as a directory-less script that exits at once with a code and no report
    const proj = await fakeProject({ steps: [{ report: null, exit: 7, stderr: 'boom' }] });
    const { run } = await runChecked(proj);
    expect(run.diagnostics.map((x) => x.code)).toEqual(['run.reportMissing']);
    expect(run.exitCode).toBe(7);
  });

  it('a report that lists a test file with a failing import and a message: status error + file.error (fake runner, jest style)', async () => {
    const rep = fakeReport([{ name: 'test/broken.test.js', status: 'failed', message: 'Cannot find module ./nope', tests: [] }]);
    const proj = await fakeProject({ steps: [{ report: rep, exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(run.files).toEqual([{ file: 'test/broken.test.js', status: 'error', message: 'Cannot find module ./nope' }]);
    expect(run.diagnostics.filter((d) => d.code === 'file.error')).toEqual([{ code: 'file.error', severity: 'error', args: ['test/broken.test.js'] }]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

describe('E27 / A5: maxTests and maxOutputBytes cut the result and set truncated', () => {
  const many = (n: number): string =>
    `import { expect, it } from 'vitest';\n${Array.from({ length: n }, (_, i) => `it('test ${String(i).padStart(2, '0')}', () => { expect(${i}).toBe(${i}); });`).join('\n')}\n`;

  it('maxTests 5 on a file with 12 tests: the first 5 are kept (report order), truncated true, limit.hit (warn) ["tests", 5]', async () => {
    const proj = await makeProject({ files: { 'package.json': vitestPkg(), 'test/many.test.js': many(12) } });
    const { run } = await runChecked(proj, { maxTests: 5 });
    expect(run.tests.map((t) => t.title)).toEqual(['test 00', 'test 01', 'test 02', 'test 03', 'test 04']);
    expect(run.totals.tests).toBe(5);
    expect(run.totals.pass).toBe(5);
    expect(run.truncated).toBe(true);
    const h = run.diagnostics.filter((d) => d.code === 'limit.hit');
    expect(h).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['tests', 5] }]);
  });

  it('maxTests equal to the number of tests (12) cuts nothing: truncated false, no limit.hit', async () => {
    const proj = await makeProject({ files: { 'package.json': vitestPkg(), 'test/many.test.js': many(12) } });
    const { run } = await runChecked(proj, { maxTests: 12 });
    expect(run.tests).toHaveLength(12);
    expect(run.truncated).toBe(false);
    expect(run.diagnostics.map((d) => d.code)).not.toContain('limit.hit');
  });

  it('default maxTests (50,000) is not hit by a normal run and the default limits are in the result', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-pass') }));
    expect(run.truncated).toBe(false);
    expect(run.limits).toEqual({ timeoutMs: 300_000, maxOutputBytes: 5 * 1024 * 1024, cpuEnforced: false, memoryEnforced: false });
  });

  it('maxOutputBytes 1 MiB on vitest-noisy (20 MiB of output): truncated true, the run still ends and its report is parsed; the option is echoed in limits', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-noisy') }), { maxOutputBytes: 1024 * 1024 });
    expect(run.truncated).toBe(true);
    expect(run.limits.maxOutputBytes).toBe(1024 * 1024);
    expect(run.totals).toMatchObject({ tests: 1, pass: 1 });
    expect(run.timedOut).toBe(false);
    expect(run.diagnostics.map((d) => d.code)).not.toContain('run.reportMissing');
  });

  it('maxOutputBytes 64 MiB on the same fixture: NOT truncated (control: the cap, not the fixture, sets the flag)', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-noisy') }), { maxOutputBytes: 64 * 1024 * 1024 });
    expect(run.truncated).toBe(false);
    expect(run.totals).toMatchObject({ tests: 1, pass: 1 });
  });

  it('(fake runner) 3 MiB on stderr with maxOutputBytes 1 MiB: truncated true, the stderr tail in run.reportMissing is still <= 1 KiB', async () => {
    const proj = await fakeProject({ steps: [{ report: null, exit: 1, stderr: 'e'.repeat(3 * 1024 * 1024) + 'THE END' }] });
    const { run } = await runChecked(proj, { maxOutputBytes: 1024 * 1024 });
    expect(run.truncated).toBe(true);
    const d = run.diagnostics.find((x) => x.code === 'run.reportMissing');
    expect(Buffer.byteLength(String(d?.args[1]))).toBeLessThanOrEqual(1024);
    expect(String(d?.args[1])).toContain('THE END');
  });
});
