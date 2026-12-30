import { describe, expect, it } from 'vitest';
import { DIAGNOSTIC_SEVERITY } from '@system-atlas/schema';
import {
  cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, IS_WINDOWS, keptCopy, makeProject, readInvocations,
  runChecked, runnerFixture, tmp,
} from './helpers.ts';

cleanupAfterAll();

const file = 'test/a.test.js';
const passed = fakeReport([{ name: file, status: 'passed', tests: [{ title: 'works', status: 'passed' }] }]);
const hookFailed = fakeReport([{ name: file, status: 'failed', tests: [{ title: 'works', status: 'pending' }] }]);
const testFailed = fakeReport([{ name: file, status: 'failed', tests: [{ title: 'works', status: 'failed' }] }]);

describe('U01 runner false-green contract', () => {
  it('declares the three runner diagnostics with their specified severities', () => {
    expect(DIAGNOSTIC_SEVERITY['file.failed']).toBe('error');
    expect(DIAGNOSTIC_SEVERITY['file.flaky']).toBe('warn');
    expect(DIAGNOSTIC_SEVERITY['run.exitNonZero']).toBe('error');
  });

  it('respects maxReruns: 0 for a hook that would recover', async () => {
    const project = await makeProject({ from: runnerFixture('vitest-hook-flaky') });
    const { run } = await runChecked(project, { maxReruns: 0 });
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([['file.failed', ['test/hook.test.js']]]);
    expect(run.files.map((f) => f.status)).toEqual(['failed']);
    expect(run.tests.map(({ status, attempts }) => [status, attempts])).toEqual([['skipped', []], ['skipped', []]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('records a rerun exit with the stderr tail in preference to stdout', async () => {
    const token = 'atlas-u01-private-value';
    const project = await fakeProject({ steps: [
      { exit: 1, report: hookFailed },
      { exit: 7, report: passed, stderr: 'stderr: ' + token, stdout: 'stdout only', syncOutput: true },
    ] });
    const { run } = await runChecked(project, { env: { ATLAS_TOKEN: token } });
    const [diagnostic] = run.diagnostics;
    expect(run.diagnostics.map((d) => d.code)).toEqual(['run.exitNonZero', 'file.flaky']);
    expect(diagnostic?.args).toEqual([7, 'stderr: <env:ATLAS_TOKEN>', 'rerun:1']);
    expect(run.tests[0]?.status).toBe('pass');
    expect(run.tests[0]?.attempts.map((a) => a.n)).toEqual([2]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it.skipIf(IS_WINDOWS)('reports a signal exit when a usable report has passing tests', async () => {
    const project = await fakeProject({ steps: [{ terminate: true, report: passed }] });
    const { run } = await runChecked(project);
    expect(run.exitCode).toBeNull();
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([['run.exitNonZero', ['null', '', 'first']]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('uses stdout when stderr is empty and redacts the working copy path in the tail', async () => {
    const project = await fakeProject({ steps: [
      { exit: 1, report: passed, stdout: 'report source: __CWD__', syncOutput: true },
    ] });
    const { run } = await runChecked(project);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['run.exitNonZero', [1, 'report source: <copy>', 'first']],
    ]);
  });

  it('reruns both hook and assertion failures and records a previously skipped test that fails', async () => {
    const assertionFile = 'test/b.test.js';
    const passingFile = 'test/c.test.js';
    const first = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'works', status: 'pending' }] },
      { name: assertionFile, status: 'failed', tests: [{ title: 'fails', status: 'failed' }] },
      { name: passingFile, status: 'passed', tests: [{ title: 'passes', status: 'passed' }] },
    ]);
    const rerun = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'works', status: 'failed' }] },
      { name: assertionFile, status: 'passed', tests: [{ title: 'fails', status: 'passed' }] },
    ]);
    const project = await fakeProject({ steps: [{ exit: 1, report: first }, { exit: 1, report: rerun }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const invocations = await readInvocations(await keptCopy(workRoot));
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.argv.slice(5).filter((arg) => !arg.startsWith('--exclude=')))
      .toEqual([`./${file}`, `./${assertionFile}`]);
    expect(run.tests.map(({ status, attempts }) => [status, attempts.map((a) => a.n)])).toEqual([
      ['fail', [2]], ['flaky', [1, 2]], ['pass', [1]],
    ]);
    expect(run.diagnostics).toEqual([]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('keeps file.failed suppressed when a final hook error skips a previously failing test', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: testFailed }, { exit: 1, report: hookFailed }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(run.files.map((f) => f.status)).toEqual(['failed']);
    expect(run.tests[0]?.status).toBe('fail');
    expect(run.tests[0]?.attempts.map(({ n, status }) => [n, status])).toEqual([[1, 'failed']]);
    expect(derivedSuccess(run)).toBe(false);
    expect(run.diagnostics.map((d) => d.code)).toEqual([]);
  });

  it('redacts an env value crossing the stdout tail boundary before truncation', async () => {
    const suffix = 'u01-test';
    const token = 'synthetic-secret-' + suffix;
    const project = await fakeProject({ steps: [{ exit: 1, report: passed, stdout: token + 'x'.repeat(1016), syncOutput: true }] });
    const { run } = await runChecked(project, { env: { ATLAS_TOKEN: token } });
    expect(run.diagnostics.map((d) => d.code)).toEqual(['run.exitNonZero']);
    const tail = String(run.diagnostics[0]?.args?.[1]);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(1024);
    expect(tail).toContain('x'.repeat(1000));
    expect(tail.slice(0, suffix.length)).not.toBe(suffix);
  });

  it('keeps the end of a multibyte stderr tail under the 1 KiB limit', async () => {
    const end = 'stderr-end';
    const project = await fakeProject({ steps: [{ exit: 1, report: passed, stderr: 'é'.repeat(650) + end, syncOutput: true }] });
    const { run } = await runChecked(project);
    expect(run.diagnostics.map((d) => d.code)).toEqual(['run.exitNonZero']);
    const tail = String(run.diagnostics[0]?.args?.[1]);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(1024);
    expect(tail).toContain('é'.repeat(500));
    expect(tail.endsWith(end)).toBe(true);
  });
});
