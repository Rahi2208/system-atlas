import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cleanupAfterAll, derivedSuccess, keptCopy, makeProject, runChecked, tmp, vitestPkg } from './helpers.ts';

cleanupAfterAll();

it('U01 F-2e: real Vitest projects with maxTests 1 keep the failed file and do not rerun it', async () => {
  const file = 'test/shared.test.js';
  const project = await makeProject({
    files: {
      'package.json': vitestPkg(),
      'vitest.config.js': `export default { test: { projects: [
        { test: { name: 'a', include: ['${file}'], env: { ATLAS_TEST_PROJECT: 'a' } } },
        { test: { name: 'b', include: ['${file}'], env: { ATLAS_TEST_PROJECT: 'b' } } },
      ] } };`,
      [file]: `
        import { appendFileSync } from 'node:fs';
        import { expect, it } from 'vitest';
        it('one', () => {
          const project = process.env.ATLAS_TEST_PROJECT;
          appendFileSync('history.txt', project + '\\n');
          expect(project).toBe('a');
        });`,
    },
  });

  const workRoot = await tmp();
  const { run } = await runChecked(project, { maxReruns: 2, maxTests: 1, keepCopy: true, workRoot });
  const history = await readFile(join(await keptCopy(workRoot), 'history.txt'), 'utf8');
  expect(history.trim().split('\n').sort()).toEqual(['a', 'b']);
  expect(run.tests).toHaveLength(1);
  expect(run.tests[0]?.attempts).toHaveLength(1);
  expect(run.files.map((result) => result.status).sort()).toEqual(['failed', 'passed']);
  expect(run.truncated).toBe(true);
  expect(run.diagnostics.filter(({ code }) => code === 'rerun.skipped')).toEqual([
    { code: 'rerun.skipped', severity: 'warn', args: [file, 'duplicate-path'] },
  ]);
  // Vitest does not guarantee project order in its report. Either test can be the one retained.
  expect(['pass', 'fail']).toContain(run.tests[0]?.status);
  expect(run.diagnostics.filter(({ code }) => code === 'file.failed').map(({ args }) => args)).toEqual(
    run.tests[0]?.status === 'pass' ? [[file]] : [],
  );
  expect(run.diagnostics.some(({ code }) => code === 'file.flaky')).toBe(false);
  expect(derivedSuccess(run)).toBe(false);
});
