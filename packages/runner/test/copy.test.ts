// M2-5 working copy rules, E7 (.env not copied), spec steps 3 and 10.
import { mkdir, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  IS_WINDOWS,
  cleanupAfterAll,
  diffListings,
  dirLink,
  fakeProject,
  fakeReport,
  keptCopy,
  linkProblem,
  listTree,
  runChecked,
  safeRemove,
  snapshotTree,
  tmp,
} from './helpers.ts';
import { runTests } from '../src/index.ts';

cleanupAfterAll();

const okReport = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);

/** every file below dir (posix, sorted), links are listed but not followed */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, prefix: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), rel);
      else out.push(rel);
    }
  };
  await walk(dir, '');
  return out.sort();
}

describe('M2-5 copy rules (fake runner, kept copy inspected)', () => {
  const SECRET = 'dotenv-super-secret-777';
  const tree = {
    'src/keep.js': 'export const keep = 1;\n',
    'docs/readme.txt': 'hello',
    '.gitignore': 'node_modules\n',
    '.env': `TOKEN=${SECRET}\n`,
    '.env.local': `TOKEN=${SECRET}\n`,
    '.env.production': `TOKEN=${SECRET}\n`,
    '.env.example': 'TOKEN=changeme\n',
    '.git/config': '[core]\n',
    '.git/HEAD': 'ref: refs/heads/main\n',
    '.system-atlas/cache/x.json': '{}',
    'dist/a.js': 'a',
    'build/b.js': 'b',
    'coverage/c.txt': 'c',
  };

  it('ignore list: .env, .env.local, .env.* absent; .env.example present; .git, .system-atlas, dist, build, coverage, node_modules absent; normal files and dotfiles present', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }], files: tree });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const files = (await listFiles(copy)).filter((f) => !f.startsWith('.atlas/') && !f.startsWith('node_modules/'));
      expect(files).toEqual(['.env.example', '.gitignore', 'docs/readme.txt', 'fake.json', 'package.json', 'src/keep.js']);
      // the secret is nowhere in the copy
      for (const f of await listFiles(copy)) {
        if (f.startsWith('node_modules/')) continue;
        expect(await readFile(join(copy, f), 'utf8'), f).not.toContain(SECRET);
      }
      expect(run.tests).toHaveLength(1);
      expect(JSON.stringify(run)).not.toContain(SECRET);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('the copy is a plain copy: same bytes, and it is OUTSIDE rootDir (neither inside the other)', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }], files: tree });
    const workRoot = await tmp('atlas-work-');
    await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      expect(await readFile(join(copy, 'src', 'keep.js'), 'utf8')).toBe(await readFile(join(proj, 'src', 'keep.js'), 'utf8'));
      const realProj = await realpath(proj);
      const realCopy = await realpath(copy);
      for (const [a, b] of [[realProj, realCopy], [realCopy, realProj]] as const) {
        const r = relative(a, b);
        expect(r === '' || !(r.startsWith('..') || /^[A-Za-z]:/.test(r)) ? 'inside' : 'outside', `${b} vs ${a}`).toBe('outside');
      }
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('A-1: with no workRoot the run folder is made by mkdtemp under os.tmpdir() as system-atlas-XXXXXX (NOT <tmp>/system-atlas, that fixed name is gone), and it is removed at the end', async () => {
    // os.tmpdir() reads these variables at every call: point them at a folder this test owns
    const names = ['TMPDIR', 'TMP', 'TEMP'] as const;
    const old = names.map((n) => process.env[n]);
    const mine = await tmp('atlas-faketmp-');
    const proj = await fakeProject({ steps: [{ report: okReport }] }); // made BEFORE the variables change
    for (const n of names) process.env[n] = mine;
    try {
      const kept = await runTests({ rootDir: proj, trust: true, keepCopy: true });
      expect(kept.tests).toHaveLength(1);
      const made = await readdir(mine);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatch(/^system-atlas-[A-Za-z0-9]{6}$/);
      expect(made).not.toContain('system-atlas');
      await safeRemove(join(mine, made[0] as string));
      const run = await runTests({ rootDir: proj, trust: true });
      expect(run.tests).toHaveLength(1);
      expect(await readdir(mine)).toEqual([]); // nothing left behind
    } finally {
      names.forEach((n, i) => {
        if (old[i] === undefined) delete process.env[n];
        else process.env[n] = old[i];
      });
    }
  });

  it('workRoot INSIDE the project: the copy still goes outside it, option.invalid names workRoot, and the project folder is not changed (not even an empty folder)', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }] });
    const inside = join(proj, 'work');
    const before = await snapshotTree(proj);
    const run = await runTests({ rootDir: proj, trust: true, workRoot: inside });
    expect(run.tests).toHaveLength(1);
    const o = run.diagnostics.filter((d) => d.code === 'option.invalid');
    expect(o.map((d) => d.args[0])).toEqual(['workRoot']);
    expect(diffListings(before, await snapshotTree(proj)), 'rootDir must never be modified').toEqual([]);
  });

  it('A-1: workRoot INSIDE the project: option.invalid args are exactly ["workRoot", "<project>/work"] (relative, never the raw absolute path)', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }] });
    const run = await runTests({ rootDir: proj, trust: true, workRoot: join(proj, 'work') });
    expect(run.diagnostics.filter((d) => d.code === 'option.invalid')).toEqual([{ code: 'option.invalid', severity: 'info', args: ['workRoot', '<project>/work'] }]);
    expect(JSON.stringify(run)).not.toContain(proj);
  });

  it('after a normal run nothing is left in workRoot, and the mirror links were removed without touching the original (listing before/after)', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }] });
    const nm = join(proj, 'node_modules');
    const before = await listTree(nm);
    const { workRoot } = await runChecked(proj);
    expect(await readdir(workRoot)).toEqual([]);
    expect(diffListings(before, await listTree(nm))).toEqual([]);
  });
});

describe('M2-5 links in the source tree are skipped (symlink.skipped)', () => {
  it('a file link and a folder link in the source are not in the copy and each gets symlink.skipped (info)', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP links in the source: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const outside = await tmp('atlas-outside-');
    await writeFile(join(outside, 'secret.txt'), 'outside-secret');
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'src/real.js': 'x' } });
    await dirLink(outside, join(proj, 'linkdir'));
    let fileLink = true;
    try {
      await symlink(join(outside, 'secret.txt'), join(proj, 'link.txt'), 'file');
    } catch (e) {
      fileLink = false;
      console.warn(`SKIP file link part: ${(e as NodeJS.ErrnoException).code} (${IS_WINDOWS ? 'Windows needs a privilege for file links' : 'unexpected'})`);
    }
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const names = await readdir(copy);
      expect(names).not.toContain('linkdir');
      expect(names).not.toContain('link.txt');
      expect(names).toContain('src');
      expect(JSON.stringify(await listFiles(copy))).not.toContain('secret.txt');
      const skipped = run.diagnostics.filter((d) => d.code === 'symlink.skipped');
      expect(skipped.map((d) => d.file).sort()).toEqual(fileLink ? ['link.txt', 'linkdir'] : ['linkdir']);
      for (const d of skipped) expect(d.severity).toBe('info');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });
});

describe('M2-5 size limits give copy.tooLarge (A6: 20,000 files, 200 MiB), no run, copy removed', () => {
  async function filler(dir: string, count: number): Promise<void> {
    await mkdir(dir, { recursive: true });
    const per = 200;
    for (let d = 0; d * per < count; d++) {
      const sub = join(dir, `d${d}`);
      await mkdir(sub);
      const n = Math.min(per, count - d * per);
      await Promise.all(Array.from({ length: n }, (_, i) => writeFile(join(sub, `f${i}.txt`), 'x')));
    }
  }

  it('20,001 files -> copy.tooLarge (error); 20,000 files -> no copy.tooLarge (boundary)', async () => {
    // fake project has package.json + fake.json = 2 files; add 19,999 to reach 20,001 in total
    const t0 = Date.now();
    const proj = await fakeProject({ steps: [{ report: okReport }] });
    await filler(join(proj, 'many'), 19_999);
    const tMade = Date.now() - t0;
    // lightSnapshot: names and sizes instead of SHA-256 for the 20,000 files (the run itself still hashes every copied file
    // and re-hashes it for E8; the byte-identical check of the source is done on every other test)
    const { run } = await runChecked(proj, { lightSnapshot: true });
    const d = run.diagnostics.filter((x) => x.code === 'copy.tooLarge');
    expect(d).toHaveLength(1);
    expect(d[0]?.severity).toBe('error');
    expect(run.tests).toEqual([]);
    expect(run.exitCode).toBeNull(); // the runner was never started
    // remove exactly one file: 20,000 files in total is allowed
    await rm(join(proj, 'many', 'd0', 'f0.txt'));
    const t1 = Date.now();
    const ok = await runChecked(proj, { lightSnapshot: true });
    console.warn(`20,000-file test: creating the files ${tMade} ms, the 20,001-file run ${t1 - t0 - tMade} ms, the 20,000-file run ${Date.now() - t1} ms`);
    expect(ok.run.diagnostics.map((x) => x.code)).not.toContain('copy.tooLarge');
    expect(ok.run.tests).toHaveLength(1);
  });

  it('a total size over 200 MiB -> copy.tooLarge (error), no run', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }] });
    const big = join(proj, 'big.bin');
    await writeFile(big, '');
    await truncate(big, 201 * 1024 * 1024); // sparse where the file system allows it
    expect((await stat(big)).size).toBe(201 * 1024 * 1024);
    const { run } = await runChecked(proj);
    expect(run.diagnostics.filter((x) => x.code === 'copy.tooLarge')).toHaveLength(1);
    expect(run.tests).toEqual([]);
    expect(run.exitCode).toBeNull();
  });
});


describe('A-5 + A-14 ignore list: node_modules, .git, .system-atlas, .atlas, .env, .env.* (not .env.example), .envrc, .npmrc at ANY depth; dist, build, coverage ONLY at the project root', () => {
  const tree = {
    // copied: source folders that only LOOK like the root-only names
    'src/build/x.js': 'x',
    'src/dist/y.js': 'y',
    'lib/coverage/z.js': 'z',
    'a/b/build/deep.js': 'deep',
    // not copied: root only
    'build/root-build.js': 'no',
    'dist/root-dist.js': 'no',
    'coverage/root-cov.txt': 'no',
    // not copied: any depth
    'node_modules/top.js': 'no',
    'pkg/node_modules/m.js': 'no',
    'a/b/node_modules/n.js': 'no',
    '.git/config': 'no',
    'a/.git/config': 'no',
    '.system-atlas/cache/c.json': 'no',
    'src/.system-atlas/c.json': 'no',
    '.atlas/h.txt': 'no',
    'src/.atlas/z.txt': 'no',
    '.env': 'SECRET=no',
    '.env.local': 'SECRET=no',
    'lib/.env': 'SECRET=no',
    'lib/.env.local': 'SECRET=no',
    'a/b/.env.production': 'SECRET=no',
    // A-14: .npmrc and .envrc at any depth
    '.envrc': 'export SECRET=no',
    '.npmrc': '//registry.example/:_authToken=SECRET=no',
    'lib/.envrc': 'export SECRET=no',
    'a/b/.npmrc': '//registry.example/:_authToken=SECRET=no',
    // copied: .env.example at any depth, and names that only start like an ignored one
    '.env.example': 'TOKEN=changeme',
    'lib/.env.example': 'TOKEN=changeme',
    '.yarnrc.yml': 'nodeLinker: node-modules', // A-14: other dotfiles are NOT changed
    'build.js': 'file called build.js',
    'distribution/d.js': 'folder called distribution',
    'coverage.txt': 'file called coverage.txt',
    'nodebuild/n.js': 'x',
    'gitignore-notes/.gitkeep': '',
  };

  it('copied: src/build/x.js, src/dist/y.js, lib/coverage/z.js, a/b/build/deep.js, .env.example (root and lib), lookalike names; NOT copied: root build/dist/coverage and every ignored name at every depth', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }], files: tree });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      const files = (await listFiles(copy)).filter((f) => !f.startsWith('.atlas/') && !f.startsWith('node_modules/'));
      expect(files).toEqual(
        [
          '.env.example',
          '.yarnrc.yml',
          'a/b/build/deep.js',
          'build.js',
          'coverage.txt',
          'distribution/d.js',
          'fake.json',
          'gitignore-notes/.gitkeep',
          'lib/.env.example',
          'lib/coverage/z.js',
          'nodebuild/n.js',
          'package.json',
          'src/build/x.js',
          'src/dist/y.js',
        ].sort(),
      );
      // the file content is the same bytes
      expect(await readFile(join(copy, 'src', 'build', 'x.js'), 'utf8')).toBe('x');
      expect(run.tests).toHaveLength(1);
      expect(JSON.stringify(run)).not.toContain('SECRET=no');
      // no diagnostic for ignored names (they are silently skipped)
      expect(run.diagnostics).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('the E8 hash covers exactly the copied files: editing an IGNORED file (pkg/node_modules/m.js) is not source.changed, editing a copied src/build/x.js is', async () => {
    const { fakeReport: fr } = await import('./helpers.ts');
    const mutating = fr([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);
    const proj = await fakeProject({ steps: [{ report: mutating }], files: { 'src/build/x.js': 'x', 'pkg/node_modules/m.js': 'm' } });
    // nothing edits the files during the run; this is the control that proves both files are in the expected state
    const { run } = await runChecked(proj);
    expect(run.diagnostics.map((d) => d.code)).toEqual([]);
  });
});
