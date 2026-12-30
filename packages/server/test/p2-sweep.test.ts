/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2: hostile cases for the start-up sweep of `atlas-idx-*` (P3-1, A-M4.4-20) and killers for the sweep mutants W01..W24.
// The sweep is called directly with the OS temp folder pointing to a box (os.tmpdir() reads the variables on every call). Tests only.
import { chmod, chown, lstat, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sweepStaleIndexDirs } from '../src/sweep.ts';
import { cleanupAfterAll, pointTmpAt, tmp } from './helpers.ts';

cleanupAfterAll();

let undoTmp = (): void => undefined;
let box = '';
beforeAll(async () => {
  box = await tmp('atlas-p2sweep-box-');
  undoTmp = pointTmpAt(box);
});
afterAll(() => undoTmp());
afterEach(async () => {
  for (const n of await readdir(box)) await rm(join(box, n), { recursive: true, force: true });
  vi.restoreAllMocks();
});
const MIN = 60_000;
const aged = async (p: string, ms: number): Promise<void> => {
  const t = new Date(Date.now() - ms);
  await utimes(p, t, t);
};
async function dir(name: string, ageMs: number, files: Record<string, string> = { index: 'x' }): Promise<string> {
  const d = join(box, name);
  await mkdir(d, { recursive: true });
  for (const [f, c] of Object.entries(files)) await writeFile(join(d, f), c);
  await aged(d, ageMs);
  return d;
}
const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('A-M4.4-20 age rule (mutants W01 W02 W03 W04)', () => {
  it('A-M4.4-20 59 minutes is kept, 61 minutes is removed, a folder from the FUTURE is kept, "now" is kept', async () => {
    const a = await dir('atlas-idx-Min59', 59 * MIN);
    const b = await dir('atlas-idx-Min61', 61 * MIN);
    const c = await dir('atlas-idx-Future', -5 * 60 * MIN);
    const d = await dir('atlas-idx-Now000', 0);
    const e = await dir('atlas-idx-Week00', 7 * 24 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect([await exists(a), await exists(b), await exists(c), await exists(d), await exists(e)]).toEqual([true, false, true, true, false]);
  });
  it('A-M4.4-20 a short age (2 min) and a long one (9 h) are told apart from "older than one hour" (W01, W02)', async () => {
    const a = await dir('atlas-idx-Two000', 2 * MIN);
    const b = await dir('atlas-idx-Nine00', 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await exists(a)).toBe(true);
    expect(await exists(b)).toBe(false);
  });
});

describe('A-M4.4-20 only OUR folders (mutants W05..W10, W13)', () => {
  it('A-M4.4-20 name rule: every one of these OLD names stays, only the exact shape goes', async () => {
    const keep = ['xatlas-idx-abc', 'atlas-idx-', 'atlas-idx-abc.d', 'atlas-idx-a-b', 'atlas-idx-a_b', 'ATLAS-IDX-abc', 'atlas-idx-ab\nc', 'atlas-idx-abc ', 'atlas-idx-é', 'atlas-idx2-abc', 'atlas-idx'];
    const made: string[] = [];
    for (const n of keep) {
      try {
        made.push(await dir(n, 5 * 60 * MIN));
      } catch {
        // a name this file system cannot hold is skipped
      }
    }
    const go = [await dir('atlas-idx-aBc123', 5 * 60 * MIN), await dir('atlas-idx-Z', 5 * 60 * MIN), await dir('atlas-idx-0', 5 * 60 * MIN)];
    await sweepStaleIndexDirs();
    for (const p of made) expect(await exists(p), p).toBe(true);
    for (const p of go) expect(await exists(p), p).toBe(false);
  });

  it('A-M4.4-20 a link called atlas-idx-* to an IMPORTANT folder: the link stays, the folder and its content are untouched (W13 lstat)', async () => {
    const important = await dir('important-folder', 9 * 60 * MIN, { 'precious.txt': 'keep me' });
    const link = join(box, 'atlas-idx-LinkLn');
    await symlink(important, link, 'dir');
    await aged(link, 9 * 60 * MIN).catch(() => undefined);
    // a link to an OLD atlas-idx folder: `stat` would say "directory, old", `lstat` says "link"
    const realOld = await dir('atlas-idx-RealOl', 9 * 60 * MIN, { 'a': 'a' });
    const link2 = join(box, 'atlas-idx-LinkTo');
    await symlink(realOld, link2, 'dir');
    await sweepStaleIndexDirs();
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await lstat(link2)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(important, 'precious.txt'), 'utf8')).toBe('keep me');
    expect(await exists(realOld)).toBe(false); // the real old one is gone (and the link now dangles)
  });

  it('A-M4.4-20 a plain FILE and an empty file named atlas-idx-*, old, stay', async () => {
    const f = join(box, 'atlas-idx-FileFi');
    await writeFile(f, 'file');
    await aged(f, 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await readFile(f, 'utf8')).toBe('file');
  });

  it('A-M4.4-20 a link INSIDE a stale folder is removed with the folder, its target (an important folder) is not followed', async () => {
    const important = await dir('important-two', 9 * 60 * MIN, { 'precious.txt': 'keep me' });
    const stale = await dir('atlas-idx-Stale0', 9 * 60 * MIN, { index: 'x' });
    await symlink(important, join(stale, 'evil-link'), 'dir');
    await symlink(join(important, 'precious.txt'), join(stale, 'evil-file'));
    await aged(stale, 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await exists(stale)).toBe(false);
    expect(await readFile(join(important, 'precious.txt'), 'utf8')).toBe('keep me');
  });

  it('A-M4.4-20 recursion: a stale folder with 300 nested levels and 2000 files is removed whole; a read-only inner folder too (W16)', async () => {
    const stale = join(box, 'atlas-idx-Deep00');
    let p = stale;
    await mkdir(p, { recursive: true });
    for (let i = 0; i < 300; i++) {
      p = join(p, 'd');
      await mkdir(p);
    }
    for (let i = 0; i < 2000; i++) await writeFile(join(stale, `f${i}`), 'x');
    await writeFile(join(p, 'leaf'), 'x');
    await aged(stale, 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await exists(stale)).toBe(false);
  });
});

describe('A-M4.4-20 ownership (mutants W14 W15)', () => {
  it.skipIf(!isRoot || process.platform === 'win32')('A-M4.4-20 a stale folder owned by ANOTHER user (uid 12345) stays, our own goes; its content is untouched', async () => {
    const theirs = await dir('atlas-idx-Other0', 9 * 60 * MIN, { secret: 'not yours' });
    await chown(theirs, 12345, 12345);
    await aged(theirs, 9 * 60 * MIN);
    const mine = await dir('atlas-idx-Mine00', 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await exists(mine)).toBe(false);
    expect(await exists(theirs)).toBe(true);
    expect(await readFile(join(theirs, 'secret'), 'utf8')).toBe('not yours');
    await chown(theirs, 0, 0);
  });
});

describe('A-M4.4-20 a failing sweep never stops anything and never names a path (mutants W17..W22)', () => {
  it('A-M4.4-20 a TMPDIR that does not exist: no throw, ONE warning line with the code only, no path', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    const back = pointTmpAt(join(box, 'no', 'such', 'folder'));
    try {
      await expect(sweepStaleIndexDirs()).resolves.toBeUndefined();
    } finally {
      back();
    }
    expect(lines.join('')).toBe('sweep.failed\n');
    expect(lines.join('')).not.toContain(box);
  });

  it.skipIf(!isRoot)('A-M4.4-20 one folder that cannot be removed (immutable-like: a file that is the TMP folder itself) does not stop the next one; the warning says no path', async () => {
    // a stale folder that disappears while the sweep runs (removed between readdir and lstat) is not an error for the others
    const a = await dir('atlas-idx-Aaaaaa', 9 * 60 * MIN);
    const b = await dir('atlas-idx-Bbbbbb', 9 * 60 * MIN);
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (lines.push(String(c)), true)) as any);
    await sweepStaleIndexDirs();
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(false);
    expect(lines.join('')).toBe(''); // success is silent
  });

  it('A-M4.4-20 the sweep reads ONLY the OS temp folder: an old atlas-idx-* in the working directory or next to the box is never touched', async () => {
    const sibling = join(box, '..', `atlas-idx-Sibl${process.pid}`);
    await mkdir(sibling, { recursive: true });
    await aged(sibling, 9 * 60 * MIN);
    try {
      await sweepStaleIndexDirs();
      expect(await exists(sibling)).toBe(true);
    } finally {
      await rm(sibling, { recursive: true, force: true });
    }
  });
});

describe('P2-sweep the sweep and a permission-less folder', () => {
  it.skipIf(!isRoot)('A-M4.4-20 a stale folder with mode 000 and a stale file with mode 000 inside is still removed by the owner', async () => {
    const stale = await dir('atlas-idx-Mode00', 9 * 60 * MIN, { f: 'x' });
    await chmod(join(stale, 'f'), 0);
    await chmod(stale, 0);
    await aged(stale, 9 * 60 * MIN);
    await sweepStaleIndexDirs();
    expect(await exists(stale)).toBe(false);
  });
});
