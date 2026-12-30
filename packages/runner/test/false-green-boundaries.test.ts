import { describe, expect, it } from 'vitest';
import { parentRedactable } from '../src/env.ts';
import { cleanupAfterAll, fakeProject, fakeReport, keptCopy, readInvocations, runChecked, tmp } from './helpers.ts';

cleanupAfterAll();

const file = 'test/a.test.js';
const firstPassingTest = { title: 'first', status: 'passed' } as const;
const passingTests = [
  firstPassingTest,
  { title: 'second', status: 'passed' } as const,
];
const passingReport = fakeReport([{ name: file, status: 'passed', tests: passingTests }]);

describe('U01 runner false-green boundaries', () => {
  it('reruns a failed file even if maxTests excludes its failing test', async () => {
    const first = fakeReport([{
      name: file,
      status: 'failed',
      tests: [firstPassingTest, { title: 'second', status: 'failed' }],
    }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: passingReport }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxTests: 1, maxReruns: 1, keepCopy: true, workRoot });
    const invocations = await readInvocations(await keptCopy(workRoot));

    expect(run.tests.map(({ title }) => title)).toEqual(['first']);
    expect(run.truncated).toBe(true);
    expect({
      filtersByAttempt: invocations.map(({ argv }) => argv.slice(5).filter((arg) => !arg.startsWith('--exclude='))),
      fileStatuses: run.files.map(({ status }) => status),
    }).toEqual({
      filtersByAttempt: [[], [`./${file}`]],
      fileStatuses: ['passed'],
    });
  });

  it.each([
    { code: 'run.exitNonZero', report: passingReport },
    { code: 'run.reportMissing', report: null },
  ])('removes the partial env value at the collected stderr boundary in $code', async ({ code, report }) => {
    const partialValue = 'tiny-fragment-marker';
    const longValue = 'prefix-' + partialValue;
    const paddingValue = 'z'.repeat(64);
    const end = 'stderr-end';
    // The collector drops "prefix-". The padding keeps the surviving fragment within the final 1 KiB after redaction.
    const paddingRoom = 4096 - partialValue.length - end.length;
    const padding = paddingValue.repeat(Math.floor(paddingRoom / paddingValue.length))
      + '.'.repeat(paddingRoom % paddingValue.length);
    const parentValueBytes = Object.values(parentRedactable()).map((value) => Buffer.byteLength(value));
    const longestParentValue = Math.max(0, ...parentValueBytes);
    const shortValueName = 'SHORT_VALUE_' + 'N'.repeat(Math.max(paddingValue.length, longestParentValue));
    const project = await fakeProject({ steps: [{
      exit: 1,
      report,
      stderr: longValue + padding + end,
      syncOutput: true,
    }] });
    const { run } = await runChecked(project, { env: {
      LONG_VALUE: longValue,
      [shortValueName]: 'tiny',
      PAD: paddingValue,
    } });

    const diagnostic = run.diagnostics.find((entry) => entry.code === code);
    expect(diagnostic?.args?.[0]).toBe(1);
    const tail = String(diagnostic?.args?.[1]);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(1024);
    expect(tail.endsWith(end)).toBe(true);
    expect(tail).not.toContain('fragment-marker');
  });
});
