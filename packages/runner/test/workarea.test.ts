// A-1 (round 5): the work area. A unique mkdtemp folder, made AFTER the checks; a caller workRoot inside the project is
// ignored with option.invalid (no raw path); a temp dir inside the project stops the run with workroot.unsafe; nothing
// is ever created inside the user's project.
//
// How the "OS temp dir" is controlled without touching the real /tmp: os.tmpdir() reads TMPDIR (POSIX) or TEMP/TMP
// (Windows) at every call, so a test sets those three variables to a folder it owns. That is a REAL run of the
// production code path (not fault injection). To make the temp dir "inside the project" the test points TMPDIR at a
// folder below the project; this is the same situation as a rootDir that contains the OS temp folder, without having
// to copy a real /tmp (which would be unsafe and huge).
import { lstat, mkdir, readdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  IS_WINDOWS,
  cleanupAfterAll,
  derivedSuccess,
  dirLink,
  fakeProject,
  fakeReport,
  keptCopy,
  linkProblem,
  listTree,
  diffListings,
  safeRemove,
  tmp,
} from './helpers.ts';
import { runTests } from '../src/index.ts';

cleanupAfterAll();

const okReport = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);
const newProject = (): Promise<string> => fakeProject({ steps: [{ report: okReport }] });

/** Run `fn` with the OS temp dir pointing at `dir` (TMPDIR for POSIX, TEMP and TMP for Windows), then restore. */
async function withTmpdir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const names = ['TMPDIR', 'TMP', 'TEMP'] as const;
  const before = names.map((n) => process.env[n]);
  for (const n of names) process.env[n] = dir;
  try {
    return await fn();
  } finally {
    names.forEach((n, i) => {
      if (before[i] === undefined) delete process.env[n];
      else process.env[n] = before[i];
    });
  }
}

/** Everything below `dir` with type, size and mtime (folders and files, empty folders too, links followed once). */
const deepList = (dir: string): Promise<Map<string, string>> => listTree(dir);

describe('A-1 step 3: the run folder comes from mkdtemp, never the fixed <tmp>/system-atlas', () => {
  it('no workRoot: the run folder is <os.tmpdir()>/system-atlas-XXXXXX (not <tmp>/system-atlas); two runs get two different names; nothing is left after a normal run', async () => {
    const fakeTmp = await tmp('atlas-faketmp-');
    const proj = await newProject();
    const names: string[] = [];
    for (let i = 0; i < 2; i++) {
      const run = await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true, keepCopy: true }));
      expect(run.tests).toHaveLength(1);
      const now = (await readdir(fakeTmp)).filter((n) => !names.includes(n));
      expect(now, 'exactly one new folder per run in the (fake) OS temp dir').toHaveLength(1);
      names.push(now[0] as string);
    }
    for (const n of names) expect(n, 'mkdtemp name').toMatch(/^system-atlas-[A-Za-z0-9]{6}$/);
    expect(names[0]).not.toBe(names[1]);
    expect(names).not.toContain('system-atlas');
    await expect(lstat(join(fakeTmp, 'system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const n of names) await safeRemove(join(fakeTmp, n));

    // keepCopy false: the run folder is removed again
    await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true }));
    expect(await readdir(fakeTmp)).toEqual([]);
  });

  it('a valid workRoot outside the project is the PARENT: <workRoot>/system-atlas-XXXXXX/project (workRoot itself is not used as the run folder, and need not exist yet)', async () => {
    const base = await tmp('atlas-wr-');
    const workRoot = join(base, 'does', 'not', 'exist', 'yet');
    const proj = await newProject();
    const run = await runTests({ rootDir: proj, trust: true, workRoot, keepCopy: true });
    expect(run.tests).toHaveLength(1);
    expect(run.diagnostics.map((d) => d.code)).toEqual([]);
    const names = await readdir(workRoot);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^system-atlas-[A-Za-z0-9]{6}$/);
    expect((await readdir(join(workRoot, names[0] as string))).sort()).toEqual(['project']);
    await safeRemove(base);
  });

  it('POSIX: the real run folder has mode 0700 and belongs to the current user (checked on a kept copy; meaningful also as root)', async (ctx) => {
    if (IS_WINDOWS || typeof process.getuid !== 'function') {
      const why = 'owner and mode bits do not exist on Windows; the product skips this check there too (per-user %TEMP%)';
      console.warn(`SKIP owner/mode of the run folder: ${why}`);
      ctx.skip(why);
      return;
    }
    const workRoot = await tmp('atlas-wr-');
    await runTests({ rootDir: await newProject(), trust: true, workRoot, keepCopy: true });
    const dir = join(workRoot, (await readdir(workRoot))[0] as string);
    const st = await lstat(dir);
    expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
    expect(st.uid).toBe(process.getuid());
    expect(st.mode & 0o077, 'no group or other bits').toBe(0);
  });
});

describe('A-1 step 1: a caller workRoot inside the project is ignored with option.invalid ["workRoot", "<project>/<relative>"], no raw path, nothing created in the project', () => {
  const cases: Array<[string, string, string]> = [
    ['a folder that does not exist yet', 'work', '<project>/work'],
    ['a deep chain that does not exist yet', 'a/b/c/d', '<project>/a/b/c/d'],
    ['an existing folder', 'src', '<project>/src'],
  ];
  for (const [label, rel, expectedArg] of cases) {
    it(`${label} (${rel}): the run goes on in the OS temp dir, args exactly ["workRoot", "${expectedArg}"], the result holds NO absolute path, the project listing (folders and files) is identical`, async () => {
      const fakeTmp = await tmp('atlas-faketmp-');
      const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'src/keep.js': 'export {};\n' } });
      const real = await realpath(proj);
      const before = await deepList(proj);
      const wanted = join(proj, ...rel.split('/'));
      const run = await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true, workRoot: wanted }));
      expect(run.tests).toHaveLength(1);
      expect(run.diagnostics.filter((d) => d.code === 'option.invalid')).toEqual([{ code: 'option.invalid', severity: 'info', args: ['workRoot', expectedArg] }]);
      const text = JSON.stringify(run);
      for (const p of [proj, real, wanted, join(real, ...rel.split('/'))]) {
        expect(text.includes(p), `raw path ${p} in the result`).toBe(false);
        expect(text.includes(p.replace(/\\/g, '/')), `raw path ${p} in the result`).toBe(false);
        expect(text.includes(p.replace(/\\/g, '\\\\')), `raw path ${p} in the result`).toBe(false);
      }
      expect(diffListings(before, await deepList(proj)), 'nothing created in or removed from the project (also no empty folder)').toEqual([]);
      expect(await readdir(fakeTmp), 'the fallback copy is removed again').toEqual([]);
    });
  }

  it('the project root itself as workRoot: args ["workRoot", "<project>"]', async () => {
    const fakeTmp = await tmp('atlas-faketmp-');
    const proj = await newProject();
    const before = await deepList(proj);
    const run = await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true, workRoot: proj }));
    expect(run.diagnostics.filter((d) => d.code === 'option.invalid').map((d) => d.args)).toEqual([['workRoot', '<project>']]);
    expect(run.tests).toHaveLength(1);
    expect(diffListings(before, await deepList(proj))).toEqual([]);
  });

  it('the fallback NEVER creates anything inside the project: deep listing before/after (folders AND files) for every variant above plus a run that has a caller env', async () => {
    const fakeTmp = await tmp('atlas-faketmp-');
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'src/a/b/keep.js': 'x', 'empty-dir-marker/.keep': '' } });
    await mkdir(join(proj, 'really-empty'));
    const before = await deepList(proj);
    for (const rel of ['work', 'a/b', 'src', 'src/a/b/new', 'really-empty', 'node_modules/x']) {
      const run = await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true, workRoot: join(proj, ...rel.split('/')), env: { SOME_VAR: 'some-value-1234' } }));
      expect(run.tests, rel).toHaveLength(1);
      expect(diffListings(before, await deepList(proj)), `after workRoot=${rel}`).toEqual([]);
    }
    expect(await readdir(fakeTmp)).toEqual([]);
  });

  it('a LINK given as workRoot is looked through: a link (outside the project) that points INTO the project is option.invalid with the relative path of the TARGET, and nothing is created in the project', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP link as workRoot: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const fakeTmp = await tmp('atlas-faketmp-');
    const proj = await newProject();
    await mkdir(join(proj, 'target'));
    const outside = await tmp('atlas-linkhome-');
    const link = join(outside, 'wr');
    await dirLink(join(proj, 'target'), link);
    const before = await deepList(proj);
    const run = await withTmpdir(fakeTmp, () => runTests({ rootDir: proj, trust: true, workRoot: link }));
    expect(run.tests).toHaveLength(1);
    expect(run.diagnostics.filter((d) => d.code === 'option.invalid')).toEqual([{ code: 'option.invalid', severity: 'info', args: ['workRoot', '<project>/target'] }]);
    expect(JSON.stringify(run)).not.toContain(link.replace(/\\/g, '/'));
    expect(diffListings(before, await deepList(proj)), 'the link target inside the project got nothing').toEqual([]);
  });

  it('a link as workRoot whose target is OUTSIDE the project: not an error, the project stays untouched and nothing is left behind (what happens to the run folder is not in the spec; see 03-tests.md)', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP link as workRoot: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const target = await tmp('atlas-target-');
    const holder = await tmp('atlas-linkhome-');
    const link = join(holder, 'wr');
    await dirLink(target, link);
    const proj = await newProject();
    const before = await deepList(proj);
    const run = await runTests({ rootDir: proj, trust: true, workRoot: link });
    expect(run.tests).toHaveLength(1);
    expect(run.diagnostics.map((d) => d.code)).toEqual([]);
    expect(await readdir(target), 'run folder removed again').toEqual([]);
    expect(diffListings(before, await deepList(proj))).toEqual([]);
  });
});

describe('A-1 step 2: an OS temp dir inside the project stops the run with workroot.unsafe, and nothing is created', () => {
  const variants: Array<[string, string, boolean]> = [
    ['an existing folder in the project', 'tmpdir', true],
    ['a folder that does not exist yet (mkdir -p must NOT happen)', 'no/such/tmp', false],
    ['the project folder itself (the "rootDir is /" shape)', '', true],
  ];
  for (const [label, rel, exists] of variants) {
    it(`TMPDIR = ${label}: error workroot.unsafe with args ['tmpInsideProject'] (A-15), exitCode null, no tests, derived success false, project listing identical`, async () => {
      const proj = await newProject();
      const dir = rel === '' ? proj : join(proj, ...rel.split('/'));
      if (exists && rel !== '') await mkdir(dir, { recursive: true });
      const before = await deepList(proj);
      const run = await withTmpdir(dir, () => runTests({ rootDir: proj, trust: true }));
      expect(run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: ['tmpInsideProject'] }]);
      expect(run.exitCode).toBeNull();
      expect(run.tests).toEqual([]);
      expect(run.files).toEqual([]);
      expect(derivedSuccess(run)).toBe(false);
      expect(run.isolation).toBe('none');
      expect(diffListings(before, await deepList(proj)), 'nothing created inside the project').toEqual([]);
    });
  }

  it('TMPDIR is a LINK (outside the project) that points into the project: still workroot.unsafe, nothing created', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP link as TMPDIR: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const proj = await newProject();
    await mkdir(join(proj, 'inside'));
    const holder = await tmp('atlas-linkhome-');
    const link = join(holder, 'tmplink');
    await symlink(join(proj, 'inside'), link, IS_WINDOWS ? 'junction' : 'dir');
    const before = await deepList(proj);
    const run = await withTmpdir(link, () => runTests({ rootDir: proj, trust: true }));
    expect(run.diagnostics.map((d) => d.code)).toEqual(['workroot.unsafe']);
    expect(diffListings(before, await deepList(proj))).toEqual([]);
  });

  it('a valid workRoot outside the project is used INSTEAD of the bad temp dir: the run works', async () => {
    const proj = await newProject();
    const dir = join(proj, 'tmpdir');
    await mkdir(dir);
    const workRoot = await tmp('atlas-wr-');
    const before = await deepList(proj);
    const run = await withTmpdir(dir, () => runTests({ rootDir: proj, trust: true, workRoot }));
    expect(run.diagnostics.map((d) => d.code)).toEqual([]);
    expect(run.tests).toHaveLength(1);
    expect(diffListings(before, await deepList(proj))).toEqual([]);
  });

  it('workRoot INSIDE the project and the temp dir inside the project too: both are said (workroot.unsafe error first, then option.invalid info), nothing created', async () => {
    const proj = await newProject();
    const dir = join(proj, 'tmpdir');
    await mkdir(dir);
    const before = await deepList(proj);
    const run = await withTmpdir(dir, () => runTests({ rootDir: proj, trust: true, workRoot: join(proj, 'w') }));
    expect(run.diagnostics).toEqual([
      { code: 'workroot.unsafe', severity: 'error', args: ['tmpInsideProject'] },
      { code: 'option.invalid', severity: 'info', args: ['workRoot', '<project>/w'] },
    ]);
    expect(diffListings(before, await deepList(proj))).toEqual([]);
  });
});

describe('A-1: keepCopy still works and the kept copy is outside the project', () => {
  it('kept copy path is <workRoot>/system-atlas-XXXXXX/project and the copy has the source files', async () => {
    const workRoot = await tmp('atlas-wr-');
    const proj = await newProject();
    await runTests({ rootDir: proj, trust: true, workRoot, keepCopy: true });
    const copy = await keptCopy(workRoot);
    expect(copy.startsWith(await realpath(workRoot))).toBe(true);
    expect((await readdir(copy)).sort()).toContain('package.json');
  });
});
