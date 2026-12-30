// A-2 (report read: regular file, at most maxReportBytes) and A-4 (a rerun without a usable report).
// run.reportMissing args are always [exitCode, tail, where, reason]; reason in missing | invalid | tooLarge | notRegular;
// where = 'first' | 'rerun:<n>' (n counts reruns: the first rerun is 1).
import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { IS_WINDOWS, cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, runChecked } from './helpers.ts';

cleanupAfterAll();

const failing = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'boom' }] }]);
const passing = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);
const reportMissing = (run: { diagnostics: { code: string; args: (string | number)[] }[] }) => run.diagnostics.filter((d) => d.code === 'run.reportMissing');

describe('A-2: an oversized report is run.reportMissing with reason "tooLarge" (maxReportBytes small)', () => {
  it('report 5,000 bytes, maxReportBytes 4,000 -> run.reportMissing [exit, tail, "first", "tooLarge"], no tests, exit code kept, valid TestRun', async () => {
    const proj = await fakeProject({ steps: [{ report: passing, padTo: 5000, exit: 0, stderr: 'tail text' }] });
    const { run } = await runChecked(proj, { maxReportBytes: 4000 });
    const d = reportMissing(run);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'error' });
    expect(d[0]?.args).toEqual([0, 'tail text', 'first', 'tooLarge']);
    expect(run.tests).toEqual([]);
    expect(run.exitCode).toBe(0);
    expect(derivedSuccess(run)).toBe(false);
    expect(run.diagnostics.map((x) => x.code)).not.toContain('tests.none');
  });

  it('boundary: a report of EXACTLY maxReportBytes is read; one byte more is tooLarge (control: the cap, not the content, decides)', async () => {
    const exact = await fakeProject({ steps: [{ report: passing, padTo: 4000 }] });
    const a = await runChecked(exact, { maxReportBytes: 4000 });
    expect(a.run.diagnostics.map((x) => x.code)).toEqual([]);
    expect(a.run.tests).toHaveLength(1);
    const over = await fakeProject({ steps: [{ report: passing, padTo: 4001 }] });
    const b = await runChecked(over, { maxReportBytes: 4000 });
    expect(reportMissing(b.run).map((d) => d.args[3])).toEqual(['tooLarge']);
    expect(b.run.tests).toEqual([]);
  });

  it('the same 5,000 byte report with the default cap (32 MiB) is fine (control)', async () => {
    const proj = await fakeProject({ steps: [{ report: passing, padTo: 5000 }] });
    const { run } = await runChecked(proj);
    expect(run.diagnostics.map((x) => x.code)).toEqual([]);
    expect(run.tests).toHaveLength(1);
  });

  it('maxReportBytes is validated like the other options: 0 / -1 / NaN give option.invalid and the default is used', async () => {
    for (const v of [0, -1, Number.NaN]) {
      const proj = await fakeProject({ steps: [{ report: passing }] });
      const { run } = await runChecked(proj, { maxReportBytes: v });
      expect(run.diagnostics.filter((d) => d.code === 'option.invalid').map((d) => d.args[0])).toEqual(['maxReportBytes']);
      expect(run.tests).toHaveLength(1);
    }
  });

  it('the cap is also applied to a RERUN report: attempt 1 small and fine, the rerun report too big -> run.reportMissing with where "rerun:1" and reason "tooLarge", attempt 1 kept', async () => {
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: failing, exit: 1, padTo: 5000 }] });
    const { run } = await runChecked(proj, { maxReportBytes: 4000 });
    expect(reportMissing(run).map((d) => d.args)).toEqual([[1, '', 'rerun:1', 'tooLarge']]);
    expect(run.tests).toHaveLength(1);
    expect(run.tests[0]?.attempts.map((a) => a.status)).toEqual(['failed']);
  });
});

describe('A-2: a report that is not a regular file is "notRegular", and it never hangs (every test has a timeout)', () => {
  it('a DIRECTORY at the report path -> reason notRegular (works on every OS)', async () => {
    const proj = await fakeProject({ steps: [{ reportKind: 'dir', exit: 0 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args)).toEqual([[0, '', 'first', 'notRegular']]);
    expect(run.tests).toEqual([]);
  }, 30_000);

  it('a FIFO at the report path -> reason notRegular, returns at once (a plain read would block forever)', async (ctx) => {
    if (IS_WINDOWS) {
      const why = 'Windows has no mkfifo (POSIX only check)';
      console.warn(`SKIP FIFO report: ${why}`);
      ctx.skip(why);
      return;
    }
    const proj = await fakeProject({ steps: [{ reportKind: 'fifo', exit: 0 }] });
    const t0 = Date.now();
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args)).toEqual([[0, '', 'first', 'notRegular']]);
    expect(run.tests).toEqual([]);
    expect(Date.now() - t0, 'did not hang').toBeLessThan(20_000);
  }, 30_000);

  it('a SYMLINK at the report path (even one that points to a valid report) -> reason notRegular', async (ctx) => {
    if (IS_WINDOWS) {
      const why = 'creating file links needs a privilege on Windows (POSIX only check)';
      console.warn(`SKIP symlink report: ${why}`);
      ctx.skip(why);
      return;
    }
    const proj = await fakeProject({ steps: [{ reportKind: 'symlink', exit: 0 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args)).toEqual([[0, '', 'first', 'notRegular']]);
    expect(run.tests).toEqual([]);
  }, 30_000);

  it('a FIFO on a RERUN: where "rerun:1", reason notRegular, attempt 1 kept', async (ctx) => {
    if (IS_WINDOWS) {
      ctx.skip('Windows has no mkfifo (POSIX only check)');
      return;
    }
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { reportKind: 'fifo', exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args)).toEqual([[1, '', 'rerun:1', 'notRegular']]);
    expect(run.tests[0]?.attempts.map((a) => a.status)).toEqual(['failed']);
  }, 30_000);
});

describe('A-4: a broken rerun gives run.reportMissing with where "rerun:<n>" and keeps the first attempt', () => {
  it('rerun 1 writes no report: [exit, tail, "rerun:1", "missing"]; the failing test keeps its ONE attempt (failed); derived success false; exitCode is the first attempt\'s', async () => {
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: null, exit: 9, stderr: 'rerun crashed' }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args)).toEqual([[9, 'rerun crashed', 'rerun:1', 'missing']]);
    expect(reportMissing(run)[0]).toMatchObject({ severity: 'error' });
    expect(run.exitCode).toBe(1);
    expect(run.tests).toHaveLength(1);
    expect(run.tests[0]).toMatchObject({ status: 'fail', title: 't' });
    expect(run.tests[0]?.attempts).toHaveLength(1);
    expect(run.tests[0]?.attempts[0]).toMatchObject({ n: 1, status: 'failed' });
    expect(run.files.map((f) => f.status)).toEqual(['failed']);
    expect(derivedSuccess(run)).toBe(false);
    expect(run.totals).toMatchObject({ tests: 1, fail: 1 });
  });

  it('rerun 1 writes garbage (invalid JSON): reason "invalid"', async () => {
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: { raw: '{nope' }, exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => [d.args[2], d.args[3]])).toEqual([['rerun:1', 'invalid']]);
    expect(run.tests[0]?.attempts).toHaveLength(1);
  });

  it('rerun 2 is the broken one (rerun 1 was fine and still failing): where "rerun:2"; the first two attempts are kept', async () => {
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: failing, exit: 1 }, { report: { raw: '' }, exit: 1 }] });
    const { run } = await runChecked(proj); // default maxReruns 2
    expect(reportMissing(run).map((d) => [d.args[2], d.args[3]])).toEqual([['rerun:2', 'invalid']]);
    expect(run.tests[0]?.attempts.map((a) => [a.n, a.status])).toEqual([[1, 'failed'], [2, 'failed']]);
    expect(run.tests[0]?.status).toBe('fail');
  });

  it('control: when every rerun report is fine there is no run.reportMissing at all', async () => {
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: failing, exit: 1 }, { report: passing, exit: 0 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run)).toEqual([]);
    expect(run.tests[0]?.attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'passed']);
    expect(run.tests[0]?.status).toBe('flaky');
  });

  it('a FIRST attempt without a report still says "first" (not "rerun:0") and does no rerun', async () => {
    const proj = await fakeProject({ steps: [{ report: null, exit: 2 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => d.args[2])).toEqual(['first']);
    expect(run.tests).toEqual([]);
    expect(await readdir(proj)).toContain('fake.json'); // (source untouched; runChecked also checks)
  });
});
