// M3.0 N-8: createWorkBase compares dev/ino of the folder it checked (lstat) with the folder realpath points to.
// `node:fs/promises` is mocked as a thin wrapper (copy.ts imports lstat/realpath by name, so the mock reaches it).
// By default the wrapper passes everything through; a test turns on ONE kind of swap, only for our own
// `system-atlas-XXXXXX` run folder, and the wrapper is switched off again after each test.
import { mkdtemp, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, linkProblem, dirLink, tmp } from './helpers.ts';

const swap = vi.hoisted(() => ({
  // 'none' = pass through; 'folder' = realpath answers with another real folder (the classic swap);
  // 'dev' / 'ino' = the second lstat (of the real path) reports a different device / inode
  mode: 'none' as 'none' | 'folder' | 'dev' | 'ino',
  other: '',
  lstatCalls: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const isRun = (p: unknown): boolean => typeof p === 'string' && /^system-atlas-/.test(p.replace(/\\/g, '/').split('/').pop() ?? '');
  return {
    ...actual,
    realpath: (async (p: string, ...rest: unknown[]) => {
      if (swap.mode === 'folder' && isRun(p)) return swap.other;
      return (actual.realpath as (...a: unknown[]) => Promise<string>)(p, ...rest);
    }) as typeof actual.realpath,
    lstat: (async (p: string, ...rest: unknown[]) => {
      const st = await (actual.lstat as (...a: unknown[]) => Promise<import('node:fs').Stats>)(p, ...rest);
      if ((swap.mode === 'dev' || swap.mode === 'ino') && isRun(p)) {
        swap.lstatCalls++;
        if (swap.lstatCalls === 2) {
          // same folder, but a different identity on the second look
          // copy.ts asks for bigint stats (exact); handle a plain number too. +1n is exact, a number +1 may round to the same
          // value for a 64-bit NTFS file id (that was the Windows CI failure), so a number is doubled (or 0 -> 1) instead
          const v = st[swap.mode] as number | bigint;
          const other = typeof v === 'bigint' ? v + 1n : v === 0 ? 1 : v * 2;
          return Object.create(st, { [swap.mode]: { value: other } }) as import('node:fs').Stats;
        }
      }
      return st;
    }) as typeof actual.lstat,
  };
});

// imported AFTER vi.mock (vitest hoists vi.mock, so a normal import is fine too)
import { createWorkBase } from '../src/copy.ts';
import { runTests } from '../src/index.ts';

cleanupAfterAll();

afterEach(() => {
  swap.mode = 'none';
  swap.other = '';
  swap.lstatCalls = 0;
});

const runFolders = async (parent: string): Promise<string[]> => (await readdir(parent)).filter((n) => n.startsWith('system-atlas-'));
const okReport = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]);

describe('N-8 swap between lstat and realpath: createWorkBase', () => {
  it('N-8 happy-path: no swap -> ok, base is the real path of the folder it made', async () => {
    const parent = await tmp('atlas-swap-parent-');
    const root = await tmp('atlas-swap-root-');
    const w = await createWorkBase(parent, await realpath(root));
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    expect(w.base).toBe(await realpath(w.given));
    expect(await runFolders(parent)).toHaveLength(1);
  });

  it('N-8 happy-path: the given parent is a link to the same folder -> ok (same dev/ino), given spelling differs from base', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP link parent: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const real = await tmp('atlas-swap-real-');
    const linkHolder = await tmp('atlas-swap-linkholder-');
    const link = join(linkHolder, 'via-link');
    await dirLink(real, link);
    const root = await tmp('atlas-swap-root-');
    const w = await createWorkBase(link, await realpath(root));
    expect(w).toMatchObject({ ok: true });
    if (!w.ok) return;
    expect(w.given.startsWith(link)).toBe(true);
    expect(w.base.startsWith(await realpath(real))).toBe(true);
    expect(w.base).not.toBe(w.given);
    expect(await runFolders(real)).toHaveLength(1);
  });

  it('N-8 E-swap: realpath points at ANOTHER folder -> ok:false step realpath, run folder removed, no raw path in the result', async () => {
    const parent = await tmp('atlas-swap-parent-');
    const root = await tmp('atlas-swap-root-');
    swap.other = await realpath(await mkdtemp(join(await tmp('atlas-swap-other-'), 'x-')));
    swap.mode = 'folder';
    const w = await createWorkBase(parent, await realpath(root));
    expect(w).toEqual({ ok: false, step: 'realpath' });
    expect(Object.keys(w).sort()).toEqual(['ok', 'step']);
    expect(JSON.stringify(w)).not.toContain(parent);
    expect(await runFolders(parent)).toEqual([]);
    // the other folder (the "swapped in" one) is NOT touched
    expect((await stat(swap.other)).isDirectory()).toBe(true);
  });

  it('N-8 E-swap-dev: same inode but different device -> stops with realpath', async () => {
    const parent = await tmp('atlas-swap-parent-');
    const root = await tmp('atlas-swap-root-');
    swap.mode = 'dev';
    expect(await createWorkBase(parent, await realpath(root))).toEqual({ ok: false, step: 'realpath' });
    expect(swap.lstatCalls).toBeGreaterThanOrEqual(2);
    expect(await runFolders(parent)).toEqual([]);
  });

  it('N-8 E-swap-ino: same device but different inode -> stops with realpath', async () => {
    const parent = await tmp('atlas-swap-parent-');
    const root = await tmp('atlas-swap-root-');
    swap.mode = 'ino';
    const w = await createWorkBase(parent, await realpath(root));
    expect(w, `swap ino: got ${JSON.stringify(w)}`).toEqual({ ok: false, step: 'realpath' });
    expect(await runFolders(parent)).toEqual([]);
  });
});

describe('N-8 swap through runTests: workroot.unsafe with args [realpath]', () => {
  it('N-8 E-swap e2e: the run stops with workroot.unsafe [realpath], leaves nothing in workRoot, carries no raw path', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'src/real.js': 'x' } });
    const workRoot = await tmp('atlas-swap-work-');
    swap.other = await realpath(await mkdtemp(join(await tmp('atlas-swap-other-'), 'x-')));
    swap.mode = 'folder';
    const run = await runTests({ rootDir: proj, trust: true, workRoot });
    const unsafe = run.diagnostics.filter((d) => d.code === 'workroot.unsafe');
    expect(unsafe, `diagnostics: ${JSON.stringify(run.diagnostics.map((d) => [d.code, d.args]))}`).toHaveLength(1);
    expect(unsafe[0]).toMatchObject({ severity: 'error', args: ['realpath'] });
    expect(derivedSuccess(run)).toBe(false);
    expect(await readdir(workRoot)).toEqual([]);
    const text = JSON.stringify(run);
    for (const raw of [workRoot, basename(workRoot), proj, swap.other]) expect(text).not.toContain(raw);
  });

  it('N-8 happy-path e2e: no swap -> no workroot.unsafe', async () => {
    const proj = await fakeProject({ steps: [{ report: okReport }], files: { 'src/real.js': 'x' } });
    const workRoot = await tmp('atlas-swap-work-');
    const run = await runTests({ rootDir: proj, trust: true, workRoot });
    expect(run.diagnostics.map((d) => d.code)).not.toContain('workroot.unsafe');
  });
});
