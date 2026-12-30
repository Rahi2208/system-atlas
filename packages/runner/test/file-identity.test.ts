import { describe, expect, it } from 'vitest';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, IS_WINDOWS, makeProject, runChecked, vitestPkg } from './helpers.ts';

cleanupAfterAll();

// u01 round 3 (F-1, review blocker 4): the internal identity of a file is its REAL relative path. Two different
// paths can have the same name once redacted: with env K=abcd, `test/abcd.test.js` becomes `test/<env:K>.test.js`,
// which is also the literal name of the other file. The status of one must never be read from the other.
describe('U01 file identity: two files with the same redacted name', () => {
  // all platforms: the runner is a stand-in and the names only live in its report, so no file with `<` or `>` is made
  it('keeps file.flaky and file.failed apart, each with the right file (fake report)', async () => {
    const a = 'test/abcd.test.js';
    const b = 'test/<env:K>.test.js';
    const hookFailed = fakeReport([
      { name: a, status: 'failed', tests: [{ title: 'one', status: 'pending' }] },
      { name: b, status: 'failed', tests: [{ title: 'two', status: 'passed' }] },
    ]);
    // attempt 2 (and 3, the last step repeats): the first file recovered, the second one still fails in its hook
    const second = fakeReport([
      { name: a, status: 'passed', tests: [{ title: 'one', status: 'passed' }] },
      { name: b, status: 'failed', tests: [{ title: 'two', status: 'passed' }] },
    ]);
    // attempt 3 asks only the second file (the fake replays its step whatever is asked), so that report lists only it
    const third = fakeReport([{ name: b, status: 'failed', tests: [{ title: 'two', status: 'passed' }] }]);
    const project = await fakeProject({ steps: [{ report: hookFailed, exit: 1 }, { report: second, exit: 1 }, { report: third, exit: 1 }] });
    const { run } = await runChecked(project, { env: { K: 'abcd' } });
    const same = 'test/<env:K>.test.js';
    expect(run.files.map((f) => [f.file, f.status]).sort()).toEqual([[same, 'failed'], [same, 'passed']]);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['file.failed', [same]],
      ['file.flaky', [same]],
    ]);
    expect(derivedSuccess(run)).toBe(false);
  });

  // a real Vitest run needs real files named with `<` and `>`, which Windows does not allow
  it.skipIf(IS_WINDOWS)('keeps file.flaky and file.failed apart, each with the right file', async () => {
    const project = await makeProject({
      files: {
        'package.json': vitestPkg(),
        // recovers on the rerun: the marker is created on the first attempt
        'test/abcd.test.js': [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "import { fileURLToPath } from 'node:url';",
          "import { beforeAll, expect, it } from 'vitest';",
          "const marker = fileURLToPath(new URL('../a.marker', import.meta.url));",
          'beforeAll(() => {',
          "  if (!existsSync(marker)) { writeFileSync(marker, '1'); throw new Error('first attempt'); }",
          '});',
          "it('recovers', () => { expect(1).toBe(1); });",
          '',
        ].join('\n'),
        // never recovers
        'test/<env:K>.test.js': [
          "import { afterAll, expect, it } from 'vitest';",
          "afterAll(() => { throw new Error('always'); });",
          "it('passes, then the file fails', () => { expect(1).toBe(1); });",
          '',
        ].join('\n'),
      },
    });
    const { run } = await runChecked(project, { env: { K: 'abcd' } });
    const same = 'test/<env:K>.test.js';
    expect(run.files.map((f) => [f.file, f.status]).sort()).toEqual([[same, 'failed'], [same, 'passed']]);
    expect(run.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['file.failed', [same]],
      ['file.flaky', [same]],
    ]);
    expect(derivedSuccess(run)).toBe(false);
  });
});

describe('U01 file identity: Vitest projects share the same test path', () => {
  const file = 'test/shared.test.js';

  it.each([
    { failure: 'load', tests: [], code: 'file.error' },
    { failure: 'hook', tests: [{ title: 'second project', status: 'passed' as const }], code: 'file.failed' },
  ])('reports the second project’s $failure failure after the first project passes', async ({ tests, code }) => {
    // The Vitest JSON reporter writes one entry per project for the same physical test file.
    const report = fakeReport([
      { name: file, status: 'passed', tests: [{ title: 'first project', status: 'passed' }] },
      { name: file, status: 'failed', tests },
    ]);
    const project = await fakeProject({ steps: [{ report, exit: 1 }] });
    const { run } = await runChecked(project, { maxReruns: 0 });

    expect({
      diagnostics: run.diagnostics.map((d) => [d.code, d.args]),
      success: derivedSuccess(run),
    }).toEqual({
      diagnostics: [[code, [file]]],
      success: false,
    });
  });
});
