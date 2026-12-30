// FAULT INJECTION on node:fs/promises (honest label: these are NOT real disk failures; a vanishing rootDir mid-run is not
// deterministic, so the failure is injected). Spec A-1 (owner/mode/link checks of the run folder) and A-9 (raw throws
// turned into diagnostics; runTests throws ONLY the AtlasError codes of M2.1).
//
// The wrapper: every listed fs function counts its calls while `ctl.active` is true. A rule makes a call fail with a
// given errno code; `failAt` fails exactly the n-th counted call (used by the sweep at the bottom). The control
// tests prove that the wrapper itself is not the cause (a pass-through run is a normal success).
import { rmSync, type BigIntStats } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

interface Rule {
  fn: string;
  /** path (first argument) test */
  match: (p: string) => boolean;
  code: string;
}
type StatFake = Partial<Pick<BigIntStats, 'uid' | 'mode' | 'dev' | 'ino'>> & { link?: boolean; notDir?: boolean };

const ctl = vi.hoisted(() => ({
  active: false,
  count: 0,
  failAt: 0,
  rules: [] as Rule[],
  /** how a stat of the new run folder is faked: undefined = real */
  statFake: undefined as StatFake | undefined,
  workBaseRealpath: undefined as { path: string; statFake?: StatFake; statOptions: unknown[] } | undefined,
  hits: [] as string[],
}));

vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  const names = ['lstat', 'mkdir', 'mkdtemp', 'rm', 'realpath', 'readdir', 'copyFile', 'open', 'stat', 'symlink', 'unlink', 'rmdir', 'readFile', 'readlink'] as const;
  const out: Record<string, unknown> = { ...actual };
  for (const name of names) {
    const real = actual[name] as (...a: unknown[]) => Promise<unknown>;
    out[name] = async (...args: unknown[]) => {
      if (ctl.active) {
        ctl.count++;
        const p = typeof args[0] === 'string' ? args[0] : '';
        const norm = p.replace(/\\/g, '/');
        for (const r of ctl.rules) {
          if (r.fn === name && r.match(norm)) {
            ctl.hits.push(`${name} ${norm}`);
            throw Object.assign(new Error(`${r.code}: injected`), { code: r.code });
          }
        }
        if (ctl.failAt > 0 && ctl.count === ctl.failAt) {
          ctl.hits.push(`#${ctl.count} ${name} ${norm}`);
          throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
        }
        const isWorkBase = /\/system-atlas-[A-Za-z0-9]{6}$/.test(norm);
        if (name === 'realpath' && isWorkBase && ctl.workBaseRealpath) {
          return ctl.workBaseRealpath.path;
        }
        if (name === 'lstat') {
          const redirected = ctl.workBaseRealpath?.path === p ? ctl.workBaseRealpath : undefined;
          if (isWorkBase || redirected) ctl.workBaseRealpath?.statOptions.push(args[1]);
          const fake = isWorkBase ? ctl.statFake : redirected?.statFake;
          if (fake) {
            const st = (await real(...args)) as BigIntStats;
            return new Proxy(st, {
              get(t, prop) {
                if (prop === 'uid' || prop === 'mode' || prop === 'dev' || prop === 'ino') {
                  if (fake[prop] !== undefined) return fake[prop];
                }
                if (prop === 'isSymbolicLink' && fake.link) return () => true;
                if (prop === 'isDirectory' && fake.notDir) return () => false;
                const v = Reflect.get(t, prop, t) as unknown;
                return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
              },
            });
          }
        }
      }
      return real(...args);
    };
  }
  return out;
});

const { runTests, AtlasError } = await import('../src/index.ts');
const { TestRunSchema } = await import('@system-atlas/schema');
const { IS_WINDOWS, cleanupAfterAll, diffListings, fakeProject, fakeReport, snapshotTree, tmp, safeRemove } = await import('./helpers.ts');
cleanupAfterAll();

const okReport = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);
const newProject = (): Promise<string> => fakeProject({ steps: [{ report: okReport }] });

function reset(): void {
  ctl.active = false;
  ctl.count = 0;
  ctl.failAt = 0;
  ctl.rules = [];
  ctl.statFake = undefined;
  ctl.workBaseRealpath = undefined;
  ctl.hits = [];
}

type Outcome = { run: Awaited<ReturnType<typeof runTests>> } | { error: unknown };
async function outcome(opts: Parameters<typeof runTests>[0]): Promise<Outcome> {
  ctl.active = true;
  try {
    return { run: await runTests(opts) };
  } catch (error) {
    return { error };
  } finally {
    ctl.active = false;
  }
}

const ALLOWED = ['folder.notFound', 'folder.notDirectory', 'folder.unreadable', 'trust.required', 'aborted'];

describe('control: the wrapper alone changes nothing', () => {
  it('a pass-through run (wrapper active, no rule) is a normal success with the folder removed again', async () => {
    reset();
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.tests.length).toBe(1);
    expect('run' in o && o.run.diagnostics).toEqual([]);
    expect(ctl.count).toBeGreaterThan(10); // it really counted calls
    expect(await readdir(workRoot)).toEqual([]);
  });
});

describe('A-1 step 3 (POSIX checks of the new run folder) by fault injection: owner, mode, link, not a directory', () => {
  // The real mkdtemp folder is always ours and 0700, so these checks cannot fail in a real run; the stat result of the
  // new folder is faked. Meaningful also when running as root (the faked uid differs from process.getuid()).
  // A-15: args is [step]; the expected step comes from the spec text (the first four steps are the A-1 safety checks):
  // owner -> 'owner', any group/other permission bit -> 'mode', a link or not a directory -> 'link'.
  const cases: Array<[string, NonNullable<typeof ctl.statFake>, boolean, string]> = [
    ['owned by another user (uid + 1)', { uid: BigInt(process.getuid?.() ?? 0) + 1n }, true, 'owner'],
    ['group readable (0750)', { mode: 0o40750n }, true, 'mode'],
    ['group writable (0770)', { mode: 0o40770n }, true, 'mode'],
    ['other readable (0705)', { mode: 0o40705n }, true, 'mode'],
    ['other writable (0707)', { mode: 0o40707n }, true, 'mode'],
    ['a link (isSymbolicLink)', { link: true }, false, 'link'],
    ['not a directory', { notDir: true }, false, 'link'],
  ];
  for (const [label, fake, posixOnly, step] of cases) {
    it(`${label} -> workroot.unsafe (error, args ['${step}'], A-15), the folder is removed again, no run, exitCode null`, async (ctx) => {
      if (posixOnly && (IS_WINDOWS || typeof process.getuid !== 'function')) {
        const why = 'owner and mode checks are POSIX only (the product skips them on Windows)';
        console.warn(`SKIP ${label}: ${why}`);
        ctx.skip(why);
        return;
      }
      reset();
      const workRoot = await tmp('atlas-wr-');
      const proj = await newProject();
      const before = await snapshotTree(proj);
      ctl.statFake = fake;
      const o = await outcome({ rootDir: proj, trust: true, workRoot });
      expect('run' in o, 'a TestRun, not a throw').toBe(true);
      if (!('run' in o)) return;
      expect(o.run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: [step] }]);
      expect(o.run.exitCode).toBeNull();
      expect(o.run.tests).toEqual([]);
      expect(TestRunSchema.safeParse(o.run).success).toBe(true);
      expect(await readdir(workRoot), 'unsafe folder removed').toEqual([]);
      expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    });
  }

  it('control: the same proxy with mode 0700 and our own uid changes nothing -> success (the proxy is not the cause)', async (ctx) => {
    if (IS_WINDOWS || typeof process.getuid !== 'function') {
      ctx.skip('POSIX only');
      return;
    }
    reset();
    ctl.statFake = { uid: BigInt(process.getuid()), mode: 0o40700n };
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics).toEqual([]);
    expect('run' in o && o.run.tests.length).toBe(1);
  });
});

const workBaseIdentity = { dev: 1n, ino: 9_007_199_254_740_992n };
it.each([
  { label: 'a different directory', baseStat: undefined, targetStat: undefined },
  { label: 'a different large inode', baseStat: workBaseIdentity, targetStat: { ...workBaseIdentity, ino: workBaseIdentity.ino + 1n } },
  { label: 'a different device', baseStat: workBaseIdentity, targetStat: { ...workBaseIdentity, dev: 2n } },
  { label: 'a non-directory stat', baseStat: workBaseIdentity, targetStat: { ...workBaseIdentity, notDir: true } },
])('N-8: $label after realpath gives workroot.unsafe [realpath] and preserves the target', async ({ baseStat, targetStat }) => {
  reset();
  const workRoot = await tmp('atlas-wr-');
  const target = await tmp('atlas-target-');
  const marker = join(target, 'marker.txt');
  await writeFile(marker, 'keep this');
  const statOptions: unknown[] = [];
  ctl.statFake = baseStat;
  ctl.workBaseRealpath = { path: target, statFake: targetStat, statOptions };

  const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });

  expect(statOptions).toEqual([{ bigint: true }, { bigint: true }]);
  expect('run' in o && o.run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: ['realpath'] }]);
  expect('run' in o && o.run.exitCode).toBeNull();
  expect(await readdir(workRoot)).toEqual([]);
  expect(await readdir(target)).toEqual(['marker.txt']);
  expect(await readFile(marker, 'utf8')).toBe('keep this');
});

describe('A-9 wrapped throws: the code the coder chose (workroot.unsafe for the run folder, env folder, report removal; file.unreadable for a sub folder)', () => {
  it('mkdtemp of the run folder fails (EACCES) -> workroot.unsafe [runDir] (A-15), no throw', async () => {
    reset();
    ctl.rules = [{ fn: 'mkdtemp', match: (p) => /\/system-atlas-$/.test(p), code: 'EACCES' }];
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: ['runDir'] }]);
    expect(ctl.hits.length).toBe(1);
  });

  it('mkdir of the parent (workRoot that cannot be made) fails -> workroot.unsafe', async () => {
    reset();
    const base = await tmp('atlas-wr-');
    const workRoot = `${base}/new-parent`;
    ctl.rules = [{ fn: 'mkdir', match: (p) => p.endsWith('/new-parent'), code: 'EACCES' }];
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics.map((d) => d.code)).toEqual(['workroot.unsafe']);
    expect('run' in o && o.run.diagnostics[0]?.args).toEqual(['runDir']); // A-15: disk failure on our own folder
    expect(await readdir(base)).toEqual([]);
  });

  it('the copy cannot make the project folder in the run folder (mkdir of .../project fails) -> workroot.unsafe, the run folder is removed', async () => {
    reset();
    ctl.rules = [{ fn: 'mkdir', match: (p) => /\/system-atlas-[A-Za-z0-9]{6}\/project$/.test(p), code: 'ENOSPC' }];
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics.map((d) => d.code)).toEqual(['workroot.unsafe']);
    expect('run' in o && o.run.diagnostics[0]?.args).toEqual(['runDir']); // A-15
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('env folders (<copy>/.atlas/home) cannot be made (ENOTDIR, like a project that ships .atlas as a file would cause) -> workroot.unsafe [envDir] (A-15)', async () => {
    reset();
    ctl.rules = [{ fn: 'mkdir', match: (p) => p.endsWith('/.atlas/home'), code: 'ENOTDIR' }];
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: ['envDir'] }]);
    expect('run' in o && o.run.exitCode).toBeNull(); // the runner was never started
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('removing the old report (<copy>/.atlas/report.json) fails -> workroot.unsafe [reportRemove] (A-15), the runner is not started', async () => {
    reset();
    ctl.rules = [{ fn: 'rm', match: (p) => p.endsWith('/.atlas/report.json'), code: 'EPERM' }];
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot });
    expect('run' in o && o.run.diagnostics).toEqual([{ code: 'workroot.unsafe', severity: 'error', args: ['reportRemove'] }]);
    expect('run' in o && o.run.exitCode).toBeNull();
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('a SUB folder cannot be made in the copy (EEXIST, the case-insensitive Foo/ and foo/ shape) -> file.unreadable (warn, file = the folder, args ["EEXIST"]); the folder is skipped, the run goes on', async () => {
    reset();
    ctl.rules = [{ fn: 'mkdir', match: (p) => /\/project\/lib$/.test(p), code: 'EEXIST' }];
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'lib/x.js': 'x', 'src/y.js': 'y' } });
    const workRoot = await tmp('atlas-wr-');
    const o = await outcome({ rootDir: proj, trust: true, workRoot, keepCopy: true });
    expect('run' in o, 'no throw').toBe(true);
    if (!('run' in o)) return;
    expect(o.run.diagnostics).toEqual([{ code: 'file.unreadable', severity: 'warn', file: 'lib', args: ['EEXIST'] }]);
    expect(o.run.tests).toHaveLength(1); // the run went on
    const names = await readdir(workRoot);
    const copyFiles = await readdir(`${workRoot}/${names[0]}/project`);
    expect(copyFiles).toContain('src');
    expect(copyFiles).not.toContain('lib');
    await safeRemove(`${workRoot}/${names[0]}`);
  });

  it('control for the rules above: the same project with NO rule has no diagnostic at all', async () => {
    reset();
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'lib/x.js': 'x', 'src/y.js': 'y' } });
    const o = await outcome({ rootDir: proj, trust: true, workRoot: await tmp('atlas-wr-') });
    expect('run' in o && o.run.diagnostics).toEqual([]);
  });
});

describe("A-15 realpath(rootDir): ENOENT -> AtlasError folder.notFound, any other error -> folder.unreadable (FAULT INJECTION: the folder vanishing between the first check and the realpath is not reproducible on demand)", () => {
  const norm = (p: string): string => p.replace(/\\/g, '/');
  const cases: Array<[string, string, string]> = [
    ['ENOENT', 'ENOENT', 'folder.notFound'],
    ['EACCES', 'EACCES', 'folder.unreadable'],
    ['EIO', 'EIO', 'folder.unreadable'],
    ['ELOOP', 'ELOOP', 'folder.unreadable'],
  ];
  for (const [label, code, expected] of cases) {
    it(`realpath(rootDir) fails with ${label} (injected) -> throws AtlasError '${expected}', nothing created in workRoot, source tree untouched`, async () => {
      reset();
      const proj = await newProject();
      const before = await snapshotTree(proj);
      const workRoot = await tmp('atlas-wr-');
      ctl.rules = [{ fn: 'realpath', match: (p) => p === norm(proj), code }];
      const o = await outcome({ rootDir: proj, trust: true, workRoot });
      expect(ctl.hits, 'the rule really fired on realpath(rootDir)').toEqual([`realpath ${norm(proj)}`]);
      expect('error' in o, 'a throw, as A-15 says').toBe(true);
      if (!('error' in o)) return;
      expect(o.error).toBeInstanceOf(AtlasError);
      expect((o.error as InstanceType<typeof AtlasError>).code).toBe(expected);
      expect(await readdir(workRoot)).toEqual([]);
      expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    });
  }

  it('the folder REALLY vanishes between the first check and realpath (the folder is removed inside the hook right before the real realpath runs; only the timing is injected) -> folder.notFound', async () => {
    reset();
    const proj = await newProject();
    const workRoot = await tmp('atlas-wr-');
    ctl.rules = [
      {
        fn: 'realpath',
        match: (p) => {
          if (p === norm(proj)) rmSync(proj, { recursive: true, force: true });
          return false; // no injected error: the real realpath now fails with the real ENOENT
        },
        code: 'unused',
      },
    ];
    const o = await outcome({ rootDir: proj, trust: true, workRoot });
    expect('error' in o).toBe(true);
    if (!('error' in o)) return;
    expect(o.error).toBeInstanceOf(AtlasError);
    expect((o.error as InstanceType<typeof AtlasError>).code).toBe('folder.notFound');
    expect(await readdir(workRoot)).toEqual([]);
  });
});

describe('hostile inputs: runTests throws nothing but the AtlasError codes of the spec', () => {
  it('NUL in rootDir, a missing rootDir and a file as rootDir give folder codes (AtlasError), never a raw error', async () => {
    reset();
    const file = `${await tmp('atlas-f-')}/f.txt`;
    await writeFile(file, 'x');
    for (const [root, code] of [
      ['/nonexistent/atlas/\u0000bad', 'folder.notFound'],
      ['/nonexistent/atlas/xyz', 'folder.notFound'],
      [file, 'folder.notDirectory'],
    ] as const) {
      const o = await outcome({ rootDir: root, trust: true });
      expect('error' in o, root).toBe(true);
      if ('error' in o) {
        expect(o.error).toBeInstanceOf(AtlasError);
        expect((o.error as InstanceType<typeof AtlasError>).code).toBe(code);
      }
    }
  });

  it('odd options (NaN, Infinity, negative, fraction, strings, NUL workRoot, empty-string env name) never throw: a valid TestRun comes back', async () => {
    reset();
    const bad = [
      { timeoutMs: Number.NaN },
      { timeoutMs: -5 },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { timeoutMs: '5' as unknown as number },
      { maxOutputBytes: 0 },
      { maxTests: 1.5 },
      { maxReruns: -1 },
      { maxReruns: 1e12 },
      { maxReportBytes: Number.NaN },
      { env: { '': 'x' } },
      { env: { 'A=B': 'x' } },
      { env: { OK_NAME: 'x\u0000y' } },
      { env: { 'BAD\u0000NAME': 'xxxx' } },
    ] as Array<Partial<Parameters<typeof runTests>[0]>>;
    const sweep = bad.map((extra, i) => ({ extra, i }));
    for (const { extra, i } of sweep) {
      const o = await outcome({ rootDir: await newProject(), trust: true, workRoot: await tmp('atlas-wr-'), maxReruns: 0, ...extra });
      if ('error' in o) {
        expect(o.error, `option set #${i} ${JSON.stringify(extra)}`).toBeInstanceOf(AtlasError);
        expect(ALLOWED).toContain((o.error as InstanceType<typeof AtlasError>).code);
      } else {
        expect(TestRunSchema.safeParse(o.run).success, `option set #${i}`).toBe(true);
      }
    }
    // a NUL workRoot: the mkdir fails -> workroot.unsafe
    const o = await outcome({ rootDir: await newProject(), trust: true, workRoot: '/tmp/atlas\u0000x' });
    expect('run' in o && o.run.diagnostics.map((d) => d.code)).toEqual(['workroot.unsafe']);
  });
});

describe('SWEEP: one injected EIO at every counted fs call of a normal run (call 1, 2, 3, ...) -> never a raw throw', () => {
  it('for every n: the outcome is a schema-valid TestRun or an AtlasError with an allowed code; the user source tree is never changed', async () => {
    reset();
    const probeRoot = await tmp('atlas-wr-');
    const probe = await outcome({ rootDir: await newProject(), trust: true, workRoot: probeRoot });
    const total = ctl.count;
    expect('run' in probe && probe.run.tests.length).toBe(1);
    expect(total).toBeGreaterThan(20);
    const offenders: string[] = [];
    const seen = new Map<string, number>();
    for (let n = 1; n <= total; n++) {
      reset();
      const proj = await newProject();
      const before = await snapshotTree(proj);
      const workRoot = await tmp('atlas-wr-');
      ctl.failAt = n;
      const o = await outcome({ rootDir: proj, trust: true, workRoot });
      const hit = ctl.hits[0] ?? '(not reached: the run took another path)';
      let label: string;
      if ('error' in o) {
        const code = (o.error as { code?: string }).code;
        label = `throw ${o.error instanceof AtlasError ? 'AtlasError ' : 'RAW '}${String(code)}`;
        if (!(o.error instanceof AtlasError) || !ALLOWED.includes(code ?? '')) offenders.push(`#${n} ${hit} -> ${label}: ${String((o.error as Error).message).slice(0, 120)}`);
      } else {
        const ok = TestRunSchema.safeParse(o.run).success;
        label = `run ${o.run.diagnostics.map((d) => d.code).join(',') || 'clean'}`;
        if (!ok) offenders.push(`#${n} ${hit} -> TestRun is not schema valid`);
      }
      seen.set(label, (seen.get(label) ?? 0) + 1);
      const changed = diffListings(before, await snapshotTree(proj));
      if (changed.length > 0) offenders.push(`#${n} ${hit} -> user source changed: ${changed.join('; ')}`);
      ctl.hits.length = 0;
    }
    console.warn(`SWEEP: ${total} injection points, outcomes: ${JSON.stringify(Object.fromEntries(seen))}`);
    expect(offenders, 'raw throws or changed sources at these injection points').toEqual([]);
  }, 300_000);
});

