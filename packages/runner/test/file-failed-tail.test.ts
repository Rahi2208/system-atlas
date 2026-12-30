import { describe, expect, it } from 'vitest';
import { createRedactor, redactedTail } from '../src/redact.ts';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, keptCopy, readInvocations, runChecked, tmp } from './helpers.ts';

cleanupAfterAll();

const file = 'test/a.test.js';

// u01 round 4 (F-2b): a file that keeps failing because of a test that maxTests does not keep is not a false green
describe('U01 file.failed for a failing test beyond maxTests', () => {
  it('reruns the file and ends with file.failed and a false derived success', async () => {
    const report = fakeReport([
      { name: file, status: 'failed', tests: [{ title: 'first', status: 'passed' }, { title: 'second', status: 'failed' }] },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxTests: 1, maxReruns: 1, keepCopy: true, workRoot });
    const invocations = await readInvocations(await keptCopy(workRoot));
    expect(invocations.map(({ argv }) => argv.slice(5).filter((x) => !x.startsWith('--exclude=')))).toEqual([[], [`./${file}`]]);
    expect(run.tests.map(({ title }) => title)).toEqual(['first']);
    expect(run.files.map((f) => f.status)).toEqual(['failed']);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['file.failed', [file]],
      ['limit.hit', ['tests', 1]],
    ]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

// u01 round 4 (F-1c): the start of a cut output may be the tail of a secret
describe('U01 redactedTail', () => {
  const make = (): ReturnType<typeof createRedactor> =>
    createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env: { V1: 'abcdwxyz', V2: 'wxyzQRST' }, parentEnv: undefined });

  it('removes a chain of secret tails from the start of a cut text, then redacts', () => {
    expect(redactedTail(make(), 'wxyzQRSTtail', true, 1024)).toBe('tail');
  });

  it('does not touch the start of a text that was not cut', () => {
    expect(redactedTail(make(), 'wxyzQRSTtail', false, 1024)).toBe('<env:V2>tail');
  });

  it('keeps a short value inside what is left redacted, and the end of the text', () => {
    const redact = createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env: { LONG: 'prefix-fragment', SHORT: 'tiny' }, parentEnv: undefined });
    const out = redactedTail(redact, 'fragment tiny ' + 'x'.repeat(2000) + 'end', true, 1024);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(1024);
    expect(out.endsWith('end')).toBe(true);
    expect(out).not.toContain('fragment');
    const small = redactedTail(redact, 'fragment tiny end', true, 1024);
    expect(small).toBe(' <env:SHORT> end');
  });
});
