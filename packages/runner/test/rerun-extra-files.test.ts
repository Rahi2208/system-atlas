// u01 round 12 (U01-15/U01-16, decision "detect + partly prevent"): a rerun report that lists a file that was not asked
// is `rerun.extraFile` (error), and a new file whose path starts with an asked path is kept out of the rerun by `--exclude`.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, keptCopy, makeProject, readInvocations, runChecked, tmp, vitestPkg,
} from './helpers.ts';

cleanupAfterAll();

const lines = async (copy: string, name: string): Promise<string[]> => (await readFile(join(copy, name), 'utf8')).trim().split('\n');
const extra = (run: { diagnostics: { code: string; args: unknown[] }[] }): unknown[][] =>
  run.diagnostics.filter((d) => d.code === 'rerun.extraFile').map((d) => d.args);

describe('U01-15 real Vitest: a project with its own root runs a file nobody asked for', () => {
  it('workspace/other/test/a.test.js passes in attempt 1 and fails in the rerun -> rerun.extraFile, not successful', async () => {
    const asked = 'workspace/test/a.test.js';
    const stray = 'workspace/other/test/a.test.js';
    const project = await makeProject({ files: {
      'package.json': vitestPkg(),
      'vitest.config.js': `import { fileURLToPath } from 'node:url';
export default { test: { projects: [{
  root: fileURLToPath(new URL('./workspace/', import.meta.url)),
  test: { name: 'nested', include: ['**/*.test.js'] },
}] } };
`,
      [asked]: `import { existsSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
it('passes only on the rerun', () => {
  const marker = new URL('./asked.marker', import.meta.url);
  const seen = existsSync(marker);
  writeFileSync(marker, '1');
  expect(seen).toBe(true);
});
`,
      [stray]: `import { appendFileSync, existsSync } from 'node:fs';
import { expect, it } from 'vitest';
it('passes once, fails when it runs again', () => {
  const history = new URL('./stray.history', import.meta.url);
  const seen = existsSync(history);
  appendFileSync(history, 'ran\\n');
  expect(seen).toBe(false);
});
`,
    } });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    expect(await lines(copy, 'workspace/other/test/stray.history')).toEqual(['ran', 'ran']); // it did run again
    expect(extra(run)).toEqual([[stray]]);
    expect(run.tests.find((t) => t.file === stray)).toMatchObject({ status: 'pass' }); // its rerun result is not used
    expect(run.tests.find((t) => t.file === stray)?.attempts).toHaveLength(1);
    expect(run.tests.find((t) => t.file === asked)?.status).toBe('flaky');
    expect(derivedSuccess(run)).toBe(false);
  });
});

describe('U01-16 real Vitest: a file created by attempt 1 whose path starts with an asked path', () => {
  it('test/a.test.js.generated.test.js does not run in the rerun and gives no rerun.extraFile', async () => {
    const generated = `import { appendFileSync } from 'node:fs';
import { expect, it } from 'vitest';
it('must not run in the rerun', () => {
  appendFileSync(new URL('./generated.history', import.meta.url), 'ran\\n');
  expect(true).toBe(false);
});
`;
    const project = await makeProject({ files: {
      'package.json': vitestPkg(),
      'test/a.test.js': `import { existsSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
it('writes a new test file, passes only on the rerun', () => {
  const marker = new URL('./asked.marker', import.meta.url);
  const seen = existsSync(marker);
  writeFileSync(marker, '1');
  if (!seen) writeFileSync(new URL('./a.test.js.generated.test.js', import.meta.url), ${JSON.stringify(generated)});
  expect(seen).toBe(true);
});
`,
    } });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    const report = JSON.parse(await readFile(join(copy, '.atlas', 'report.json'), 'utf8')) as { testResults: { name: string }[] };
    expect(report.testResults.map((r) => r.name.slice(copy.length + 1).split('\\').join('/'))).toEqual(['test/a.test.js']);
    await expect(readFile(join(copy, 'test', 'generated.history'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(extra(run)).toEqual([]);
    expect(run.tests.map((t) => [t.file, t.status])).toEqual([['test/a.test.js', 'flaky']]);
    expect(derivedSuccess(run)).toBe(true);
  });
});

it('reruns both requested files when one path is a prefix of the other', async () => {
  const first = 'test/a.test.js';
  const second = 'test/a.test.js.extra.test.js';
  const recover = (marker: string) => `import { existsSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
it('recovers on the rerun', () => {
  const marker = new URL('./${marker}', import.meta.url);
  const seen = existsSync(marker);
  writeFileSync(marker, '1');
  expect(seen).toBe(true);
});
`;
  const project = await makeProject({ files: {
    'package.json': vitestPkg(),
    [first]: recover('first.marker'),
    [second]: recover('second.marker'),
  } });
  const { run } = await runChecked(project, { maxReruns: 1 });
  expect(run.tests.map(({ file, status, attempts }) => [file, status, attempts.length])).toEqual([
    [first, 'flaky', 2], [second, 'flaky', 2],
  ]);
  expect(extra(run)).toEqual([]);
  expect(derivedSuccess(run)).toBe(true);
});

const t = (title: string, status: 'passed' | 'failed') => ({ title, status });
const A = 'test/a.test.js';
const B = 'test/b.test.js';
const first = (): unknown => fakeReport([
  { name: A, status: 'failed', tests: [t('a', 'failed')] },
  { name: B, status: 'passed', tests: [t('b', 'passed')] },
]);

describe('rerun.extraFile with a fake runner (Vitest and Jest)', () => {
  for (const runner of ['vitest', 'jest'] as const) {
    it(`${runner}: a passing file that was not asked in the rerun report -> rerun.extraFile once, not successful`, async () => {
      const rerun = fakeReport([
        { name: A, status: 'passed', tests: [t('a', 'passed')] },
        { name: B, status: 'passed', tests: [t('b', 'passed')] },
      ]);
      const project = await fakeProject({ runner, steps: [{ report: first(), exit: 1 }, { report: rerun, exit: 0 }] });
      const { run } = await runChecked(project, { maxReruns: 1 });
      expect(extra(run)).toEqual([[B]]);
      expect(run.diagnostics.find((d) => d.code === 'rerun.extraFile')?.severity).toBe('error');
      expect(run.tests.map((x) => [x.file, x.status, x.attempts.length])).toEqual([[A, 'flaky', 2], [B, 'pass', 1]]);
      expect(derivedSuccess(run)).toBe(false);
    });
  }

  it('vitest: an unasked path listed twice gives one rerun.extraFile, an asked path listed twice stays rerun.skipped', async () => {
    const rerun = fakeReport([
      { name: A, status: 'passed', tests: [t('a', 'passed')] },
      { name: A, status: 'passed', tests: [t('a', 'passed')] },
      { name: B, status: 'passed', tests: [t('b', 'passed')] },
      { name: B, status: 'passed', tests: [t('b', 'passed')] },
    ]);
    const project = await fakeProject({ steps: [{ report: first(), exit: 1 }, { report: rerun, exit: 0 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(extra(run)).toEqual([[B]]);
    expect(run.diagnostics.filter((d) => d.code === 'rerun.skipped').map((d) => d.args)).toEqual([[A, 'duplicate-path']]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('vitest: the rerun excludes every longer path that starts with an asked path (argv)', async () => {
    const rerun = fakeReport([{ name: A, status: 'passed', tests: [t('a', 'passed')] }]);
    const project = await fakeProject({ steps: [{ report: first(), exit: 1 }, { report: rerun, exit: 0 }] });
    const workRoot = await tmp();
    await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    const argv = (await readInvocations(copy))[1]?.argv.map((a) => a.split('\\').join('/')) ?? [];
    expect(argv.some((a) => a.startsWith('--exclude=') && a.endsWith('/test/a.test.js?*'))).toBe(true);
    expect(argv).toContain('./test/a.test.js');
  });

  for (const runner of ['vitest', 'jest'] as const) {
    it(`${runner} control: a normal rerun without a stray file gives no rerun.extraFile`, async () => {
      const rerun = fakeReport([{ name: A, status: 'passed', tests: [t('a', 'passed')] }]);
      const project = await fakeProject({ runner, steps: [{ report: first(), exit: 1 }, { report: rerun, exit: 0 }] });
      const { run } = await runChecked(project, { maxReruns: 1 });
      expect(extra(run)).toEqual([]);
      expect(run.tests.map((x) => [x.file, x.status, x.attempts.length])).toEqual([[A, 'flaky', 2], [B, 'pass', 1]]);
      expect(derivedSuccess(run)).toBe(true);
    });
  }
});
