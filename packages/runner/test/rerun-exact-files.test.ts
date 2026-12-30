// u01 round 11 (U01-15, M2-7): a rerun runs only the files that were asked for. Real Vitest and real Jest.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, keptCopy, makeProject, runChecked, tmp, vitestPkg,
} from './helpers.ts';

cleanupAfterAll();

const jestPkg = JSON.stringify({ name: 'tmp-proj', private: true, version: '1.0.0', devDependencies: { jest: '^30.5.2' } });
const lines = async (copy: string, name: string): Promise<string[]> => (await readFile(join(copy, name), 'utf8')).trim().split('\n');
const reportFiles = async (copy: string): Promise<string[]> => {
  const report = JSON.parse(await readFile(join(copy, '.atlas', 'report.json'), 'utf8')) as { testResults: { name: string }[] };
  return report.testResults.map((r) => r.name.slice(copy.length + 1).split('\\').join('/')).sort();
};

// the asked file fails on its first run (no marker yet) and passes on the rerun; the other file only counts its runs
const vitestFlip = (marker: string): string => `import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
const marker = fileURLToPath(new URL('../${marker}', import.meta.url));
it('flips to pass', () => {
  const seen = existsSync(marker);
  writeFileSync(marker, '1');
  expect(seen).toBe(true);
});
`;
const vitestCount = (history: string): string => `import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
it('passes and counts', () => {
  appendFileSync(fileURLToPath(new URL('../${history}', import.meta.url)), 'ran\\n');
  expect(1).toBe(1);
});
`;

describe('U01-15 rerun runs only the asked files', () => {
  it('Vitest: a.test.js is rerun, a.test.js.extra.test.js (its name contains the asked path) runs once', async () => {
    const project = await makeProject({ files: {
      'package.json': vitestPkg(),
      'test/a.test.js': vitestFlip('a.marker'),
      'test/a.test.js.extra.test.js': vitestCount('extra.history'),
    } });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    expect(await lines(copy, 'extra.history')).toEqual(['ran']); // once: the first attempt only
    expect(await reportFiles(copy)).toEqual(['test/a.test.js']); // the report of the rerun
    expect(run.tests.map((t) => [t.file, t.status, t.attempts.length])).toEqual([
      ['test/a.test.js', 'flaky', 2],
      ['test/a.test.js.extra.test.js', 'pass', 1],
    ]);
    expect(derivedSuccess(run)).toBe(true);
  });

  it('Vitest: names with glob characters and capital letters are excluded as plain names', async () => {
    const asked = 'test/b[1].test.js';
    const project = await makeProject({ files: {
      'package.json': vitestPkg(),
      [asked]: vitestFlip('b.marker'),
      'test/b[1].test.js.(x)!.test.js': vitestCount('x.history'),
      'test/B[1].TEST.js.up.test.js': vitestCount('up.history'),
      'test/b1.test.js': vitestCount('plain.history'), // not a match for the filter and not matched by an unescaped glob
    } });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    expect(await reportFiles(copy)).toEqual([asked]);
    for (const h of ['x.history', 'up.history', 'plain.history']) expect(await lines(copy, h), h).toEqual(['ran']);
    expect(run.tests.find((t) => t.file === asked)?.status).toBe('flaky');
  });

  it('Jest: --runTestsByPath already runs exactly the asked file', async () => {
    const flip = `const fs = require('node:fs');
const marker = require('node:path').join(__dirname, '..', 'a.marker');
it('flips to pass', () => {
  const seen = fs.existsSync(marker);
  fs.writeFileSync(marker, '1');
  expect(seen).toBe(true);
});
`;
    const count = `const fs = require('node:fs');
it('passes and counts', () => {
  fs.appendFileSync(require('node:path').join(__dirname, '..', 'extra.history'), 'ran\\n');
  expect(1).toBe(1);
});
`;
    const project = await makeProject({ files: {
      'package.json': jestPkg,
      'jest.config.js': "module.exports = { testEnvironment: 'node' };\n",
      'test/a.test.js': flip,
      'test/a.test.js.extra.test.js': count,
    } });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    expect(await lines(copy, 'extra.history')).toEqual(['ran']);
    expect(await reportFiles(copy)).toEqual(['test/a.test.js']);
    expect(run.tests.map((t) => [t.file, t.status, t.attempts.length])).toEqual([
      ['test/a.test.js', 'flaky', 2],
      ['test/a.test.js.extra.test.js', 'pass', 1],
    ]);
  });
});

// u01 round 11 (F-2b, reviewer r8 blocker 2): a failed test that maxTests leaves out is never hidden by a flaky one
describe('F-2b file.failed with a stored flaky test next to an unstored failure', () => {
  const file = 'test/a.test.js';
  const t = (title: string, status: 'passed' | 'failed') => ({ title, status });

  it('maxTests 1: A passed/B failed, then A failed/B failed -> A flaky, one file.failed, not successful', async () => {
    const first = fakeReport([{ name: file, status: 'failed', tests: [t('A', 'passed'), t('B', 'failed')] }]);
    const second = fakeReport([{ name: file, status: 'failed', tests: [t('A', 'failed'), t('B', 'failed')] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 1 }] });
    const { run } = await runChecked(project, { maxTests: 1, maxReruns: 1 });
    expect(run.tests.map((x) => [x.title, x.status])).toEqual([['A', 'flaky']]);
    expect(run.diagnostics.filter((d) => d.code === 'file.failed').map((d) => d.args)).toEqual([[file]]);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('control, no maxTests cut: A passed->failed and B failed->passed gives no file.failed', async () => {
    const first = fakeReport([{ name: file, status: 'failed', tests: [t('A', 'passed'), t('B', 'failed')] }]);
    const second = fakeReport([{ name: file, status: 'failed', tests: [t('A', 'failed'), t('B', 'passed')] }]);
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: second, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 1 });
    expect(run.tests.map((x) => [x.title, x.status])).toEqual([['A', 'flaky'], ['B', 'flaky']]);
    expect(run.diagnostics.filter((d) => d.code === 'file.failed')).toEqual([]);
  });
});
