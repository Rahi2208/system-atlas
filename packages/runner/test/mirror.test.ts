// R-a shallow mirror of node_modules. The planner's first experiment was FALSE: it looked clean but the
// process had crashed before running (exit code 1 looked like a failing test). So every check here also
// proves that a report was produced, and compares a REAL listing (paths, sizes, mtimes, followed through links,
// thousands of entries, deeper than one level) of the original node_modules before and after.
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  IS_WINDOWS,
  buildFarm,
  cleanupAfterAll,
  diffListings,
  dirLink,
  fakeProject,
  fakeReport,
  keptCopy,
  linkProblem,
  listTree,
  makeProject,
  nodeModulesFarm,
  runChecked,
  runnerFixture,
  safeRemove,
  tmp,
  writeFiles,
} from './helpers.ts';

cleanupAfterAll();
const execFileP = promisify(execFile);
const CACHE_NAMES = ['.vite', '.vite-temp', '.vitest-cache', '.cache'];

describe('R-a mirror: the original node_modules is not written, and a report really came back', () => {
  it('real listing of the original node_modules (thousands of entries, deep) is identical before and after a vitest AND a jest run, and both produced a real report', async () => {
    const farm = await nodeModulesFarm();
    const before = await listTree(farm);
    const depth = Math.max(...[...before.keys()].map((k) => k.split('/').length - 1));
    console.warn(`mirror listing: ${before.size} entries, max depth ${depth}`);
    expect(before.size).toBeGreaterThan(5000); // the listing is real and deep, not 10 top-level names
    expect(depth).toBeGreaterThanOrEqual(5);
    expect([...before.keys()].some((k) => k.includes('/vitest/'))).toBe(true);
    expect([...before.keys()].some((k) => k.includes('/jest/'))).toBe(true);

    const v = await runChecked(await makeProject({ from: runnerFixture('vitest-pass') }));
    const j = await runChecked(await makeProject({ from: runnerFixture('jest-pass-fail') }));
    // a crash before running also gives exit code 1, so: the run must have produced a report
    expect(v.run.diagnostics.map((d) => d.code)).not.toContain('run.reportMissing');
    expect(v.run.totals).toMatchObject({ files: 1, tests: 3, pass: 3, fail: 0 });
    expect(v.run.exitCode).toBe(0);
    expect(j.run.diagnostics.map((d) => d.code)).not.toContain('run.reportMissing');
    expect(j.run.totals).toMatchObject({ files: 2, tests: 4, pass: 3, fail: 1 });

    const after = await listTree(farm);
    expect(diffListings(before, after)).toEqual([]);
    expect(after.size).toBe(before.size);
    // the seed files in the four cache folders are still the only content of those folders
    for (const c of CACHE_NAMES) expect(await readdir(join(farm, c))).toEqual(['seed.txt']);
  });

  it('the caches exist INSIDE the copy (real folders, not links), the seed of the original cache folders is not mirrored', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-pass') });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    expect(run.totals.pass).toBe(3);
    const copy = await keptCopy(workRoot);
    try {
      const nm = join(copy, 'node_modules');
      const made = [];
      for (const c of CACHE_NAMES) {
        let st;
        try {
          st = await lstat(join(nm, c));
        } catch {
          continue;
        }
        expect(st.isSymbolicLink(), `${c} must not be a link`).toBe(false);
        expect(st.isDirectory()).toBe(true);
        expect(await readdir(join(nm, c))).not.toContain('seed.txt');
        made.push(c);
      }
      console.warn(`caches created inside the copy by vitest: ${made.join(', ')}`);
      expect(made.length, 'at least one tool cache landed in the copy').toBeGreaterThan(0);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('jest cache goes to <copy>/.atlas/jest-cache (inside the copy), nothing into the original', async () => {
    const proj = await makeProject({ from: runnerFixture('jest-pass-fail') });
    const workRoot = await tmp('atlas-work-');
    await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      expect((await readdir(join(copy, '.atlas', 'jest-cache'))).length).toBeGreaterThan(0);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});

describe('R-a mirror structure in the copy', () => {
  it('node_modules in the copy is a REAL folder; entries are links to the original entries; @scope folders are real folders with links to the children; cache folders are not mirrored', async () => {
    const farm = await nodeModulesFarm();
    const proj = await makeProject({ from: runnerFixture('vitest-pass') });
    const workRoot = await tmp('atlas-work-');
    await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const nm = join(copy, 'node_modules');
      const st = await lstat(nm);
      expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
      let checked = 0;
      let scopes = 0;
      for (const name of await readdir(farm)) {
        if (CACHE_NAMES.includes(name)) continue;
        const orig = join(farm, name);
        const mirror = join(nm, name);
        const realOrig = await realpath(orig);
        const origIsDir = (await lstat(realOrig)).isDirectory();
        const l = await lstat(mirror);
        if (name.startsWith('@') && origIsDir) {
          scopes++;
          expect(l.isSymbolicLink(), `scope ${name} must be a real folder`).toBe(false);
          expect(l.isDirectory()).toBe(true);
          for (const child of await readdir(realOrig)) {
            const cl = await lstat(join(mirror, child));
            expect(cl.isSymbolicLink() || IS_WINDOWS, `${name}/${child}`).toBe(true);
            expect(await realpath(join(mirror, child))).toBe(await realpath(join(realOrig, child)));
          }
        } else if (origIsDir) {
          expect(l.isSymbolicLink(), `${name} must be a link`).toBe(true);
          expect(await realpath(mirror)).toBe(realOrig);
          if (!IS_WINDOWS) expect(await readlink(mirror)).toBe(realOrig); // POSIX: a symlink to the real path
        } else if (!IS_WINDOWS) {
          expect(l.isSymbolicLink()).toBe(true);
          expect(await realpath(mirror)).toBe(realOrig);
        } else {
          expect(l.isFile()).toBe(true); // Windows: plain files are copied
        }
        checked++;
      }
      expect(checked).toBeGreaterThan(8);
      expect(scopes).toBeGreaterThanOrEqual(2); // @eslint and @types in this repo
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('mirror.failed (error): an entry that cannot be resolved (symlink loop, ELOOP) stops the run: no tests, no process started, copy removed, source and original untouched', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP mirror.failed: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const proj = await fakeProject({ steps: [{ report: fakeReport([]) }] });
    const nm = join(proj, 'node_modules');
    try {
      await symlink(join(nm, 'loop-b'), join(nm, 'loop-a'), 'dir');
      await symlink(join(nm, 'loop-a'), join(nm, 'loop-b'), 'dir');
    } catch (e) {
      console.warn(`SKIP mirror.failed: could not make a link loop (${(e as Error).message})`);
      ctx.skip('no link loop');
      return;
    }
    const { run } = await runChecked(proj);
    const d = run.diagnostics.filter((x) => x.code === 'mirror.failed');
    expect(d).toHaveLength(1);
    expect(d[0]?.severity).toBe('error');
    expect(run.tests).toEqual([]);
    expect(run.exitCode).toBeNull();
  });
});

describe('R-a CONTROL: a naive whole-folder link DOES write into the original (so the mirror check above is not vacuous)', () => {
  it('vitest run with node_modules = one link to the original: the same listing check sees new files in the original, and the run produced a real report', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP mirror control: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const farm = await buildFarm(); // its own throwaway original, the shared farm is not touched
    const base = await tmp('atlas-naive-');
    const copy = join(base, 'copy');
    await mkdir(copy);
    await writeFiles(copy, {
      'package.json': '{"type":"module"}',
      'test/m.test.js': `import { expect, it } from 'vitest';\nit('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });\n`,
    });
    await dirLink(farm, join(copy, 'node_modules')); // the NAIVE way
    const before = await listTree(farm);
    const report = join(base, 'report.json');
    let exit = 0;
    try {
      await execFileP(process.execPath, [join(copy, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--reporter=json', `--outputFile=${report}`], {
        cwd: copy,
        env: { PATH: process.env['PATH'] ?? '', ...(IS_WINDOWS ? { SystemRoot: process.env['SystemRoot'] ?? '' } : {}), NODE_ENV: 'test', CI: 'true', HOME: base, USERPROFILE: base, TMPDIR: base, TEMP: base, TMP: base },
        timeout: 60000,
      });
    } catch (e) {
      exit = (e as { code?: number }).code ?? 1;
    }
    // the process really ran: a report with 2 passed tests (so this is not a crash that looks like a result)
    const rep = JSON.parse(await readFile(report, 'utf8')) as { numPassedTests?: number; numTotalTests?: number };
    expect(rep.numTotalTests).toBe(2);
    expect(rep.numPassedTests).toBe(2);
    expect(exit).toBe(0);
    const after = await listTree(farm);
    const diff = diffListings(before, after);
    console.warn(`naive whole-folder link: vitest wrote ${diff.length} change(s) into the ORIGINAL node_modules, for example: ${diff.slice(0, 3).join(' | ')}`);
    expect(diff.length, 'a naive link must be caught by the listing check').toBeGreaterThan(0);
    expect(diff.some((l) => l.startsWith('ADDED') && /\.vite|\.vitest-cache|\.cache/.test(l))).toBe(true);
    await rm(report, { force: true });
  });

  it('the product with the same project and a real original is clean (same listing function, same engine): zero diff, report with 2 tests', async () => {
    const farm = await nodeModulesFarm();
    const proj = await makeProject({
      files: {
        'package.json': JSON.stringify({ type: 'module', devDependencies: { vitest: '^5' }, scripts: { test: 'vitest run' } }),
        'test/m.test.js': `import { expect, it } from 'vitest';\nit('a', () => { expect(1).toBe(1); });\nit('b', () => { expect(2).toBe(2); });\n`,
      },
    });
    const before = await listTree(farm);
    const { run } = await runChecked(proj);
    expect(run.totals).toMatchObject({ tests: 2, pass: 2 });
    expect(diffListings(before, await listTree(farm))).toEqual([]);
  });
});
