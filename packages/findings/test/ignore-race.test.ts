// M4.1 pass 2 (tester): A-M4.1-14 (B-2, B-3) readIgnore: `.system-atlas` itself a link, and the dev/ino check between lstat and fstat.
// Linux only for now (CI is unavailable). RED = new behavior the code does not have yet (on purpose); GREEN = the code already complies.
//
// SEAM (the code needs one, the coder must add it): `readIgnore(rootDir, { fs })`, the second argument is OPTIONAL,
//   `fs?: { lstat?: typeof import('node:fs/promises').lstat; open?: typeof import('node:fs/promises').open }`
// and defaults to node:fs/promises. The code must call `lstat(path, { bigint: true })` and `handle.stat({ bigint: true })` and compare
// `dev` and `ino` as bigint (a mismatch -> `ignore.unreadable`). The test fake below accepts bigint or number results. The test casts the
// function type, so it compiles today; if the coder picks another seam name, change ONLY `seamed()` below, not the expectations.
import { lstat, mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import type { Stats, BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readIgnore } from '../src/index.ts';
import { IgnoreEntrySchema } from '@system-atlas/schema';
import { cleanupAfterAll, entry, hashTree, tmp, tryLink, tryMkfifo, writeIgnore } from './helpers.ts';

cleanupAfterAll();

const UNREADABLE = [{ code: 'ignore.unreadable', severity: 'warn', args: [] }];
type LstatFn = (p: string, o?: { bigint?: boolean }) => Promise<Stats | BigIntStats>;
const seamed = (root: string, fs: { lstat?: LstatFn }) => (readIgnore as unknown as (r: string, o: { fs: unknown }) => ReturnType<typeof readIgnore>)(root, { fs });
const bump = (v: number | bigint): number | bigint => (typeof v === 'bigint' ? v + 1n : v + 1);
/** the real lstat answer, with one field changed (the prototype stays, so isFile() and friends still work) */
const lyingLstat = (field: 'ino' | 'dev'): LstatFn => async (p, o) => {
  const s = (await lstat(p, o as never)) as Stats | BigIntStats;
  return Object.create(s, { [field]: { value: bump(s[field]) } }) as Stats | BigIntStats;
};
async function projWithIgnore(): Promise<string> {
  const root = await tmp();
  await mkdir(join(root, '.system-atlas'));
  await writeFile(join(root, '.system-atlas', 'ignore.json'), JSON.stringify([entry()]));
  return root;
}

describe('A-M4.1-14 (B-3): `.system-atlas` itself is a symlink to a folder that holds a valid ignore.json', () => {
  it('A-M4.1-14 RED: -> ignore.unreadable and [] (the folder is not followed); the project folder is not changed', async (ctx) => {
    const root = await tmp();
    const real = await tmp();
    await writeFile(join(real, 'ignore.json'), JSON.stringify([entry()]));
    try {
      await symlink(real, join(root, '.system-atlas'), 'dir');
    } catch (e) {
      return void (console.warn(`SKIP dir symlink: ${(e as Error).message.slice(0, 80)}`), ctx.skip('cannot make a symlink here'));
    }
    const before = await hashTree(root);
    const r = await readIgnore(root);
    expect(await hashTree(root)).toBe(before);
    expect(r).toEqual({ entries: [], diagnostics: UNREADABLE });
    expect(JSON.stringify(r)).not.toContain(real);
  });
  it('A-M4.1-14 GREEN: control: a real `.system-atlas` folder with the same file is read (1 entry, no diagnostic)', async () => {
    const root = await projWithIgnore();
    expect(await readIgnore(root)).toEqual({ entries: [entry()], diagnostics: [] });
  });
});

describe('A-M4.1-14 (B-2): dev/ino of the lstat and of the fstat of the open handle must match (bigint), a mismatch -> ignore.unreadable (needs the `{ fs }` seam)', () => {
  it('A-M4.1-14 GREEN (needs seam to stay green): control: a pass-through lstat gives the entries and no diagnostic', async () => {
    const root = await projWithIgnore();
    const r = await seamed(root, { lstat: async (p, o) => lstat(p, o as never) });
    expect(r).toEqual({ entries: [entry()], diagnostics: [] });
  });
  it('A-M4.1-14 RED: the lstat says another ino than the open handle -> ignore.unreadable, [] (a file swapped between lstat and open)', async () => {
    const root = await projWithIgnore();
    expect(await seamed(root, { lstat: lyingLstat('ino') })).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('A-M4.1-14 RED: the lstat says another dev than the open handle -> ignore.unreadable, []', async () => {
    const root = await projWithIgnore();
    expect(await seamed(root, { lstat: lyingLstat('dev') })).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('A-M4.1-14 RED: the mismatch result carries no path and no text (only code, severity, empty args)', async () => {
    const root = await projWithIgnore();
    const r = await seamed(root, { lstat: lyingLstat('ino') });
    expect(JSON.stringify(r)).not.toContain(root);
    expect(r.diagnostics).toEqual(UNREADABLE);
  });
});

describe('mutant survivors M12 (O_NOFOLLOW) and M12b (O_NONBLOCK): only reachable with the `{ fs }` seam (a lying lstat = the file was swapped after the lstat)', () => {
  it('M12 GREEN today (a real guard once the seam exists): lstat says "regular file" (it followed the link), the path is really a symlink to a valid file -> ignore.unreadable, because O_NOFOLLOW refuses the open', async (ctx) => {
    const root = await tmp();
    const real = join(root, 'real.json');
    await writeFile(real, JSON.stringify([entry()]));
    await mkdir(join(root, '.system-atlas'));
    const why = await tryLink(real, join(root, '.system-atlas', 'ignore.json'));
    if (why) return void (console.warn(`SKIP symlink: ${why}`), ctx.skip(why));
    if (process.platform === 'win32') {
      // there is no O_NOFOLLOW on Windows: the real lstat and the dev/ino check (A-M4.1-14 above) are what refuses a link
      expect(await readIgnore(root)).toEqual({ entries: [], diagnostics: UNREADABLE });
      return;
    }
    const followingLstat: LstatFn = async (p, o) => (await stat(p, o as never)) as Stats | BigIntStats; // same dev/ino as the target, isFile() true
    expect(await seamed(root, { lstat: followingLstat })).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
  it('M12b GREEN today (a real guard once the seam exists): lstat says "regular file" but the path is a FIFO with no writer -> returns (ignore.unreadable), never hangs in open()', { timeout: 10_000 }, async (ctx) => {
    const root = await tmp();
    const real = join(root, 'real.json');
    await writeFile(real, JSON.stringify([entry()]));
    await mkdir(join(root, '.system-atlas'));
    const fifo = join(root, '.system-atlas', 'ignore.json');
    const why = tryMkfifo(fifo);
    if (why) return void (console.warn(`SKIP FIFO: ${why}`), ctx.skip(why));
    const lyingLstat: LstatFn = async (_p, o) => (await lstat(real, o as never)) as Stats | BigIntStats; // a regular file's answer for the FIFO path
    expect(await seamed(root, { lstat: lyingLstat })).toEqual({ entries: [], diagnostics: UNREADABLE });
  });
});

describe('mutant survivors M19b (IgnoreEntry.line >= 1) and M28 (empty root is not the working directory)', () => {
  it('M19b GREEN: IgnoreEntry.line 0, -1, 1.5, "3" is refused by the schema; 1 is accepted', () => {
    for (const bad of [0, -1, 1.5, '3', null]) expect(IgnoreEntrySchema.safeParse(entry({ line: bad })).success, JSON.stringify(bad)).toBe(false);
    expect(IgnoreEntrySchema.safeParse(entry({ line: 1 })).success).toBe(true);
  });
  it('M19b GREEN (A-M4.1-4): a file with line 0 and line -1 entries: the 2 bad ones are dropped and counted in ONE ignore.invalid [2]; the good ones stay', async () => {
    const root = await tmp();
    await writeIgnore(root, JSON.stringify([entry({ line: 0 }), entry({ line: 7 }), entry({ line: -1 }), entry()]));
    expect(await readIgnore(root)).toEqual({ entries: [entry({ line: 7 }), entry()], diagnostics: [{ code: 'ignore.invalid', severity: 'warn', args: [2] }] });
  });
  it('M28 GREEN: readIgnore("") does NOT read <cwd>/.system-atlas/ignore.json (an empty root is not a project): [] and no throw', async (ctx) => {
    const cwd = process.cwd();
    const root = await projWithIgnore();
    try {
      process.chdir(root);
    } catch (e) {
      return void (console.warn(`SKIP chdir: ${(e as Error).message.slice(0, 80)}`), ctx.skip('process.chdir is not available in this worker'));
    }
    try {
      expect((await readIgnore('')).entries).toEqual([]);
      expect((await readIgnore(root)).entries).toEqual([entry()]); // control: the same folder by its real name works
    } finally {
      process.chdir(cwd);
    }
  });
});
