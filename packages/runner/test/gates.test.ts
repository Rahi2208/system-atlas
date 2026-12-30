// M2-6 trust gate, folder errors, detection (M2-1, step 1), deps.missing (M2-2, E31, E32), unsupported runners.
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtlasError as SchemaAtlasError } from '@system-atlas/schema';
import { AtlasError, detectRunner, runTests } from '../src/index.ts';
import {
  cleanupAfterAll,
  codesOf,
  fakeProject,
  makeProject,
  nodeModulesFarm,
  runChecked,
  runnerFixture,
  snapshotTree,
  diffListings,
  tmp,
  vitestPkg,
  writeFiles,
} from './helpers.ts';

cleanupAfterAll();

const fail = async (p: Promise<unknown>): Promise<AtlasError | unknown> => p.then(() => null, (e: unknown) => e);

describe('M2-6 trust gate: trust must be exactly true', () => {
  const cases: Array<[string, unknown]> = [
    ['trust missing', undefined],
    ['trust: false', false],
    ['trust: "true" (a string)', 'true'],
    ['trust: 1', 1],
    ['trust: null', null],
    ['trust: {}', {}],
  ];
  for (const [label, trust] of cases) {
    it(`${label} throws AtlasError('trust.required') and nothing is copied or run`, async () => {
      const proj = await makeProject({ from: runnerFixture('vitest-pass') });
      const workRoot = await tmp('atlas-work-');
      const before = await snapshotTree(proj);
      const e = await fail(runTests({ rootDir: proj, trust, workRoot } as never));
      expect(e).toBeInstanceOf(AtlasError);
      expect((e as AtlasError).code).toBe('trust.required');
      expect(await readdir(workRoot)).toEqual([]);
      expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    });
  }

  it('the trust gate comes BEFORE the folder checks (spec step 1: trust gate, then folder checks)', async () => {
    const base = await tmp('atlas-base-');
    const e = await fail(runTests({ rootDir: join(base, 'nope'), trust: false }));
    expect((e as AtlasError).code).toBe('trust.required');
  });

  it('AtlasError from the runner is the same class as the analyzer / schema one (instanceof works across packages)', async () => {
    const e = await fail(runTests({ rootDir: '/nonexistent-atlas-test', trust: false }));
    expect(e).toBeInstanceOf(SchemaAtlasError);
    expect((e as Error).name).toBe('AtlasError');
  });
});

describe('folder errors', () => {
  it('nonexistent root throws AtlasError folder.notFound', async () => {
    const base = await tmp('atlas-base-');
    const e = await fail(runTests({ rootDir: join(base, 'nope'), trust: true }));
    expect(e).toBeInstanceOf(AtlasError);
    expect((e as AtlasError).code).toBe('folder.notFound');
  });

  it('a file instead of a folder throws AtlasError folder.notDirectory', async () => {
    const base = await tmp('atlas-base-');
    await writeFile(join(base, 'f.txt'), 'x');
    const e = await fail(runTests({ rootDir: join(base, 'f.txt'), trust: true }));
    expect((e as AtlasError).code).toBe('folder.notDirectory');
  });

  it('unreadable root (chmod 000) throws folder.unreadable; NOT TESTED when this user can read it anyway (root, like F10); fault injection is in faults.test.ts', async (ctx) => {
    const base = await tmp('atlas-base-');
    const dir = join(base, 'locked');
    await mkdir(dir);
    await chmod(dir, 0o000);
    let readable = true;
    try {
      await readdir(dir);
    } catch {
      readable = false;
    }
    if (readable) {
      await chmod(dir, 0o700);
      const who = typeof process.getuid === 'function' ? `uid ${process.getuid()}` : process.platform;
      console.warn(`NOT TESTED folder.unreadable for runTests (real chmod 000): still readable here (${who})`);
      ctx.skip(`chmod 000 does not block reads for ${who}`);
      return;
    }
    try {
      const e = await fail(runTests({ rootDir: dir, trust: true }));
      expect((e as AtlasError).code).toBe('folder.unreadable');
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it('runTests throws only the five documented codes; everything about the project is a TestRun (no node_modules, mocha, empty folder, broken package.json)', async () => {
    const empty = await tmp('atlas-empty-');
    const r1 = await runTests({ rootDir: empty, trust: true, workRoot: await tmp('atlas-work-') });
    expect(r1.tests).toEqual([]);
    expect(r1.diagnostics.some((d) => d.severity === 'error')).toBe(true);
    const bad = await tmp('atlas-bad-');
    await writeFile(join(bad, 'package.json'), '{ not json');
    const r2 = await runTests({ rootDir: bad, trust: true, workRoot: await tmp('atlas-work-') });
    expect(r2.tests).toEqual([]);
    expect(r2.diagnostics.some((d) => d.severity === 'error')).toBe(true);
  });
});

describe('detection (spec step 1): package.json dependencies and scripts.test', () => {
  const both = async (pkg: Record<string, unknown> | string): Promise<string> => {
    const proj = await makeProject({ nodeModules: false });
    await writeFiles(proj, { 'package.json': typeof pkg === 'string' ? pkg : JSON.stringify(pkg) });
    await mkdir(join(proj, 'node_modules'), { recursive: true });
    for (const [name, bin] of [['vitest', 'vitest.mjs'], ['jest', 'bin/jest.js']] as const) {
      await writeFiles(join(proj, 'node_modules', name), {
        'package.json': JSON.stringify({ name, version: '0.0.0', bin: { [name]: `./${bin}` } }),
        [bin]: '// not run\n',
      });
    }
    return proj;
  };

  it('vitest in devDependencies -> vitest, entry = node_modules/vitest/vitest.mjs of the TARGET', async () => {
    const proj = await both({ devDependencies: { vitest: '^5' } });
    const info = await detectRunner(proj);
    expect(info.runner).toBe('vitest');
    expect(info.entry).toBe(join(proj, 'node_modules', 'vitest', 'vitest.mjs'));
    expect(info.reasons).toEqual([]);
  });

  it('jest in dependencies (not dev) -> jest, entry = node_modules/jest/bin/jest.js', async () => {
    const proj = await both({ dependencies: { jest: '^30' } });
    const info = await detectRunner(proj);
    expect(info.runner).toBe('jest');
    expect(info.entry).toBe(join(proj, 'node_modules', 'jest', 'bin', 'jest.js'));
  });

  it('both present: the one named in scripts.test wins', async () => {
    expect((await detectRunner(await both({ scripts: { test: 'jest --ci' }, devDependencies: { vitest: '1', jest: '1' } }))).runner).toBe('jest');
    expect((await detectRunner(await both({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '1', jest: '1' } }))).runner).toBe('vitest');
  });

  it('both present and scripts.test names neither (or is missing): vitest', async () => {
    expect((await detectRunner(await both({ scripts: { test: 'node run-tests.js' }, devDependencies: { vitest: '1', jest: '1' } }))).runner).toBe('vitest');
    expect((await detectRunner(await both({ devDependencies: { vitest: '1', jest: '1' } }))).runner).toBe('vitest');
  });

  it('react-scripts present -> runner.unsupported ["react-scripts"], even next to jest', async () => {
    const info = await detectRunner(await both({ scripts: { test: 'react-scripts test' }, devDependencies: { 'react-scripts': '5', jest: '30' } }));
    expect(info.runner).toBeNull();
    expect(info.reasons).toEqual([{ code: 'runner.unsupported', severity: 'error', args: ['react-scripts'] }]);
  });

  it('only mocha -> runner.unsupported ["mocha"]', async () => {
    const info = await detectRunner(await both({ devDependencies: { mocha: '11' } }));
    expect(info.runner).toBeNull();
    expect(info.reasons).toEqual([{ code: 'runner.unsupported', severity: 'error', args: ['mocha'] }]);
  });

  it('the `runner` option forces a runner (entry resolved from the target)', async () => {
    const proj = await both({ devDependencies: { vitest: '^5' } });
    const info = await detectRunner(proj, 'jest');
    expect(info.runner).toBe('jest');
    expect(info.entry).toBe(join(proj, 'node_modules', 'jest', 'bin', 'jest.js'));
  });

  it('detection reads only: nothing in the project changes, nothing is installed or run', async () => {
    const proj = await both({ devDependencies: { vitest: '^5' } });
    const before = await snapshotTree(proj);
    await detectRunner(proj);
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });

  it('real farm: detectRunner finds the real vitest and the real jest bins', async () => {
    const v = await detectRunner(await makeProject({ from: runnerFixture('vitest-pass') }));
    expect(v.runner).toBe('vitest');
    expect(v.entry?.replace(/\\/g, '/')).toMatch(/node_modules\/vitest\/vitest\.mjs$/);
    const j = await detectRunner(await makeProject({ from: runnerFixture('jest-pass-fail') }));
    expect(j.runner).toBe('jest');
    expect(j.entry?.replace(/\\/g, '/')).toMatch(/node_modules\/jest\/bin\/jest\.js$/);
    expect(await nodeModulesFarm()).toBeTruthy();
  });

  it('runner option wins in runTests: runner "jest" on a vitest-only declaration with fake jest runs the fake jest', async () => {
    const proj = await fakeProject({
      runner: 'jest',
      steps: [{ report: { testResults: [] } }],
      packageJson: JSON.stringify({ name: 'x', devDependencies: { vitest: '1', jest: '1' }, scripts: { test: 'vitest run' } }),
    });
    const { run } = await runChecked(proj, { runner: 'jest' });
    expect(run.runner).toBe('jest');
  });
});

describe('unsupported project shapes: a TestRun with runner.unsupported, never a throw (spec: runTests throws only 5 codes)', () => {
  it('react-scripts + vitest both declared: unsupported react-scripts (spec: react-scripts present = unsupported)', async () => {
    const proj = await makeProject({ files: { 'package.json': JSON.stringify({ devDependencies: { 'react-scripts': '5', vitest: '5' }, scripts: { test: 'vitest run' } }) } });
    const { run } = await runChecked(proj);
    expect(run.runner).toBeNull();
    expect(run.diagnostics).toEqual([{ code: 'runner.unsupported', severity: 'error', args: ['react-scripts'] }]);
  });

  it('no package.json at all: a TestRun with an error diagnostic, no tests, no throw (args are not specified by the spec)', async () => {
    const proj = await makeProject({ files: { 'readme.txt': 'hi' } });
    const { run } = await runChecked(proj);
    expect(run.runner).toBeNull();
    expect(run.tests).toEqual([]);
    expect(run.diagnostics.filter((d) => d.severity === 'error')).toHaveLength(1);
    expect(codesOf(run)).toEqual(['runner.unsupported']);
  });
});

describe('deps.missing (E31) and the ancestor rule (E32)', () => {
  it('no node_modules anywhere above: deps.missing (error), no run, no copy', async () => {
    const proj = await makeProject({ files: { 'package.json': vitestPkg() }, nodeModules: false });
    const { run, workRoot } = await runChecked(proj);
    expect(run.diagnostics).toHaveLength(1);
    expect(run.diagnostics[0]).toMatchObject({ code: 'deps.missing', severity: 'error' });
    expect(run.tests).toEqual([]);
    expect(run.exitCode).toBeNull();
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('only an ANCESTOR node_modules (workspace layout): deps.missing with args ["ancestor"] (E32), no run', async () => {
    const base = await tmp('atlas-ws-');
    await mkdir(join(base, 'node_modules'));
    const proj = join(base, 'packages', 'app');
    await mkdir(proj, { recursive: true });
    await writeFile(join(proj, 'package.json'), vitestPkg());
    const workRoot = await tmp('atlas-work-');
    const run = await runTests({ rootDir: proj, trust: true, workRoot });
    expect(run.diagnostics).toEqual([{ code: 'deps.missing', severity: 'error', args: ['ancestor'] }]);
    expect(run.tests).toEqual([]);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('node_modules exists but does not contain the declared runner: deps.missing (error), no run (args are not specified by the spec)', async () => {
    const proj = await makeProject({ files: { 'package.json': vitestPkg(), 'node_modules/.keep': '' }, nodeModules: false });
    const { run } = await runChecked(proj);
    expect(run.diagnostics).toHaveLength(1);
    expect(run.diagnostics[0]).toMatchObject({ code: 'deps.missing', severity: 'error' });
    expect(run.tests).toEqual([]);
  });

  it('the runner never installs anything: the project still has no node_modules after a deps.missing run', async () => {
    const proj = await makeProject({ files: { 'package.json': vitestPkg() }, nodeModules: false });
    await runChecked(proj);
    expect((await readdir(proj)).sort()).toEqual(['package.json']);
  });
});
