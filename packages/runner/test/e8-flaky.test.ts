// E8 (source tree changes during the run) and M2-7 (flaky rules). Real Vitest unless the test says fake.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanupAfterAll,
  fakeProject,
  fakeReport,
  keptCopy,
  makeProject,
  readInvocations,
  runChecked,
  runnerFixture,
  safeRemove,
  tmp,
  vitestPkg,
} from './helpers.ts';

cleanupAfterAll();

// ---------------------------------------------------------------- E8
describe('E8: the source tree is hashed before and after; a change gives source.changed (warn) with the count', () => {
  const mutator = `import fs from 'node:fs';
import { expect, it } from 'vitest';
it('changes the USER folder on purpose', () => {
  if (process.env.ATLAS_EDIT_A) fs.appendFileSync(process.env.ATLAS_EDIT_A, 'EDITED');
  if (process.env.ATLAS_DELETE_B) fs.rmSync(process.env.ATLAS_DELETE_B);
  if (process.env.ATLAS_ADD_C) fs.writeFileSync(process.env.ATLAS_ADD_C, 'new');
  expect(1).toBe(1);
});
`;
  const files = { 'package.json': vitestPkg(), 'src/a.txt': 'original a', 'src/b.txt': 'original b', 'test/mut.test.js': mutator };

  it('a test that edits one source file during the run -> source.changed (warn) args [1]; the test itself passed', async () => {
    const proj = await makeProject({ files });
    const a = join(proj, 'src', 'a.txt');
    const { run } = await runChecked(proj, { sourceMayChange: true, env: { ATLAS_EDIT_A: a } });
    expect(await readFile(a, 'utf8')).toBe('original aEDITED'); // it really changed (non-vacuous)
    const d = run.diagnostics.filter((x) => x.code === 'source.changed');
    expect(d).toHaveLength(1);
    expect(d[0]?.severity).toBe('warn');
    expect(d[0]?.args).toEqual([1]);
    expect(run.totals.pass).toBe(1);
  });

  it('one file edited and one deleted -> args [2]', async () => {
    const proj = await makeProject({ files });
    const a = join(proj, 'src', 'a.txt');
    const b = join(proj, 'src', 'b.txt');
    const { run } = await runChecked(proj, { sourceMayChange: true, env: { ATLAS_EDIT_A: a, ATLAS_DELETE_B: b } });
    expect((await readdir(join(proj, 'src'))).sort()).toEqual(['a.txt']);
    expect(run.diagnostics.filter((x) => x.code === 'source.changed').map((x) => x.args)).toEqual([[2]]);
  });

  it('no change -> no source.changed (control: the same project, the same test, without the env switches)', async () => {
    const proj = await makeProject({ files });
    const { run } = await runChecked(proj);
    expect(run.diagnostics.map((x) => x.code)).not.toContain('source.changed');
    expect(run.totals.pass).toBe(1);
  });

  it('shared assertion works: runChecked would fail on a changed source (sanity check of the check itself)', async () => {
    const proj = await makeProject({ files });
    const a = join(proj, 'src', 'a.txt');
    await expect(runChecked(proj, { env: { ATLAS_EDIT_A: a } })).rejects.toThrow(/E8: source tree changed/);
  });
});

// ---------------------------------------------------------------- flaky rules
describe('M2-7 flaky rules (real vitest)', () => {
  const logging = (name: string, extra = ''): string =>
    `import fs from 'node:fs';\nimport { expect, it } from 'vitest';\nfs.appendFileSync(new URL('../${name}.log', import.meta.url), 'x');\n${extra}`;

  it('a test that passes in a rerun is flaky (fixture vitest-flaky: [failed, passed]); the run stops reruns once the file passes even with maxReruns 5', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-flaky') }), { maxReruns: 5 });
    const t = run.tests.find((x) => x.title === 'fails once, then passes');
    expect(t?.status).toBe('flaky');
    expect(t?.attempts.map((a) => a.status)).toEqual(['failed', 'passed']);
    expect(run.totals).toMatchObject({ flaky: 1, fail: 0, pass: 1 });
  });

  it('a test that fails in all attempts is fail (3 attempts with the default maxReruns 2)', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-fail') }));
    const t = run.tests.find((x) => x.title === 'always fails');
    expect(t?.status).toBe('fail');
    expect(t?.attempts.map((a) => a.status)).toEqual(['failed', 'failed', 'failed']);
    expect(run.totals.flaky).toBe(0);
  });

  it('maxReruns 0 turns flaky detection off: the flaky test is fail with ONE attempt, no flaky at all', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-flaky') }), { maxReruns: 0 });
    expect(run.limits).toBeDefined();
    const t = run.tests.find((x) => x.title === 'fails once, then passes');
    expect(t?.status).toBe('fail');
    expect(t?.attempts.map((a) => a.status)).toEqual(['failed']);
    expect(run.totals.flaky).toBe(0);
    expect(run.tests.every((x) => x.attempts.length === 1)).toBe(true);
    expect(run.diagnostics.map((d) => d.code)).not.toContain('option.invalid'); // 0 is valid for maxReruns
  });

  it('maxReruns 1 gives exactly 2 attempts; maxReruns 3 gives exactly 4 attempts', async () => {
    const one = await runChecked(await makeProject({ from: runnerFixture('vitest-fail') }), { maxReruns: 1 });
    expect(one.run.tests.find((x) => x.title === 'always fails')?.attempts).toHaveLength(2);
    const three = await runChecked(await makeProject({ from: runnerFixture('vitest-fail') }), { maxReruns: 3 });
    expect(three.run.tests.find((x) => x.title === 'always fails')?.attempts).toHaveLength(4);
  });

  it('the rerun runs ONLY the failing files (checked from the files that executed and from the runner\'s own last report)', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/a.test.js': logging('a') + `it('a fails', () => { expect(1).toBe(2); });\n`,
        'test/b.test.js': logging('b') + `it('b passes', () => { expect(1).toBe(1); });\n`,
      },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      // each execution of a file appends one 'x': a ran in attempts 1, 2, 3; b ran once
      expect((await readFile(join(copy, 'a.log'), 'utf8')).length).toBe(3);
      expect((await readFile(join(copy, 'b.log'), 'utf8')).length).toBe(1);
      // the report of the LAST attempt only lists the file that was rerun
      const rep = JSON.parse(await readFile(join(copy, '.atlas', 'report.json'), 'utf8')) as { testResults: { name: string }[] };
      expect(rep.testResults.map((r) => r.name.replace(/\\/g, '/').split('/').pop())).toEqual(['a.test.js']);
      expect(run.tests.find((t) => t.title === 'b passes')?.attempts).toHaveLength(1);
      expect(run.tests.find((t) => t.title === 'a fails')?.attempts).toHaveLength(3);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('only files that STILL fail are rerun again: file F flaky (passes in attempt 2) runs twice, file G (always fails) runs three times', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/f.test.js': logging('f') + `import { existsSync, writeFileSync } from 'node:fs';\nconst c = new URL('../f.counter', import.meta.url);\nit('f flaky', () => { if (!existsSync(c)) { writeFileSync(c, '1'); expect.fail('first'); } });\n`,
        'test/g.test.js': logging('g') + `it('g fails', () => { expect(1).toBe(2); });\n`,
      },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      expect((await readFile(join(copy, 'f.log'), 'utf8')).length).toBe(2);
      expect((await readFile(join(copy, 'g.log'), 'utf8')).length).toBe(3);
      expect(run.tests.find((t) => t.title === 'f flaky')?.status).toBe('flaky');
      expect(run.tests.find((t) => t.title === 'g fails')?.status).toBe('fail');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('a test that passes first and FAILS in a rerun has both passed and failed attempts: flaky (spec: "has both")', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/p.test.js': `import { existsSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
const c = new URL('../p.counter', import.meta.url);
it('p passes once then fails', () => { const second = existsSync(c); writeFileSync(c, '1'); expect(second).toBe(false); });
it('q always fails', () => { expect(1).toBe(2); });
`,
      },
    });
    const { run } = await runChecked(proj);
    const p = run.tests.find((t) => t.title === 'p passes once then fails');
    expect(p?.attempts.map((a) => a.status)).toEqual(['passed', 'failed', 'failed']);
    expect(p?.status).toBe('flaky');
    expect(run.tests.find((t) => t.title === 'q always fails')?.status).toBe('fail');
  });

  it('skipped and todo stay as the runner says (not turned into pass), and are not rerun-failures', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/s.test.js': `import { expect, it } from 'vitest';
it('passes', () => { expect(1).toBe(1); });
it.skip('is skipped', () => { expect(1).toBe(2); });
it.todo('is a todo');
`,
      },
    });
    const { run } = await runChecked(proj);
    const by = (title: string) => run.tests.find((t) => t.title === title);
    expect(by('passes')?.status).toBe('pass');
    expect(by('is skipped')?.status).toBe('skipped');
    expect(by('is a todo')?.status).toBe('todo');
    expect(run.totals).toMatchObject({ tests: 3, pass: 1, skipped: 1, todo: 1, fail: 0, flaky: 0 });
    expect(by('passes')?.attempts).toHaveLength(1); // nothing failed, so no rerun
  });

  it('(fake runner) a rerun report that is broken does not throw; the result keeps attempt 1 and stays a valid TestRun', async () => {
    const failing = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x' }] }]);
    const proj = await fakeProject({ steps: [{ report: failing, exit: 1 }, { report: { raw: '{broken' }, exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(run.tests).toHaveLength(1);
    expect(run.tests[0]?.attempts[0]?.status).toBe('failed');
  });

  it('(fake runner) rerun arguments name only the failing files (the passing file is not in the argument list)', async () => {
    const rep = fakeReport([
      { name: 'test/a.test.js', status: 'failed', tests: [{ title: 'ta', status: 'failed', message: 'x' }] },
      { name: 'test/b.test.js', status: 'passed', tests: [{ title: 'tb', status: 'passed' }] },
    ]);
    const proj = await fakeProject({ steps: [{ report: rep, exit: 1 }] });
    const workRoot = await tmp('atlas-work-');
    await runChecked(proj, { keepCopy: true, workRoot, maxReruns: 1 });
    const copy = await keptCopy(workRoot);
    try {
      const inv = await readInvocations(copy);
      expect(inv).toHaveLength(2);
      const rerunArgs = inv[1]?.argv.slice(2) ?? [];
      expect(rerunArgs.slice(0, 3)).toEqual(['run', '--reporter=json', `--outputFile=${join(copy, '.atlas', 'report.json')}`]);
      const files = rerunArgs.slice(3).filter((x) => !x.startsWith('--exclude=')); // round 12: exclude args are checked in rerun-extra-files.test.ts
      expect(files.length).toBe(1);
      expect(files[0]).toMatch(/a\.test\.js$/);
      expect(rerunArgs.join(' ')).not.toContain('b.test.js');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('(fake jest) rerun uses --runTestsByPath with the failing file only', async () => {
    const rep = fakeReport([
      { name: 'test/a.test.js', status: 'failed', tests: [{ title: 'ta', status: 'failed', message: 'x' }] },
      { name: 'test/b.test.js', status: 'passed', tests: [{ title: 'tb', status: 'passed' }] },
    ]);
    const proj = await fakeProject({ runner: 'jest', steps: [{ report: rep, exit: 1 }] });
    const workRoot = await tmp('atlas-work-');
    await runChecked(proj, { keepCopy: true, workRoot, maxReruns: 1 });
    const copy = await keptCopy(workRoot);
    try {
      const inv = await readInvocations(copy);
      const args = inv[1]?.argv.slice(2) ?? [];
      const at = args.indexOf('--runTestsByPath');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(args.slice(at + 1)).toHaveLength(1);
      expect(args[at + 1]).toMatch(/a\.test\.js$/);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});

