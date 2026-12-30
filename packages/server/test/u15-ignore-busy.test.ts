/* eslint-disable @typescript-eslint/no-explicit-any */
// u15 (T6, Windows): `rename` over an ignore.json that another program has open fails on Windows with EPERM / EACCES / EBUSY. The writer tries the whole
// change again for a short time (each try reads the file again, so an edit that is finished before that reading is kept). The platform is a seam, so this runs everywhere.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import * as realFs from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveDeps } from '../src/deps.ts';
import { IgnoreWriter } from '../src/ignore-write.ts';
import { RULE, cleanupAfterAll, realSetTimeout, tmp } from './helpers.ts';

cleanupAfterAll();

const entry = (file: string): any => ({ rule: RULE, file, line: 1, by: 'other', at: '2020-01-01' });
const key = (file: string): any => ({ rule: RULE, file, line: 1 });
const path = (root: string): string => join(root, '.system-atlas', 'ignore.json');
const files = async (root: string): Promise<string[]> => (JSON.parse(await readFile(path(root), 'utf8')) as any[]).map((e) => e.file);
const listing = (root: string): Promise<string[]> => readdir(join(root, '.system-atlas'));

/** a writer whose rename runs `fail(n)` first (n = 1, 2, ...): a returned code is thrown, undefined = the real rename */
async function rig(platform: NodeJS.Platform, fail: (n: number, root: string) => Promise<string | undefined> | string | undefined) {
  const root = await tmp();
  await mkdir(join(root, '.system-atlas'));
  await writeFile(path(root), JSON.stringify([entry('a.js')]));
  const n = { calls: 0 };
  const rename = (async (a: any, b: any) => {
    const code = await fail(++n.calls, root);
    if (code) throw Object.assign(new Error(`${code} simulated`), { code });
    return realFs.rename(a, b);
  }) as typeof realFs.rename;
  const writer = new IgnoreWriter({ rootDir: root, deps: resolveDeps({ fs: { rename } }), now: () => 0, platform });
  return { root, n, writer };
}

describe('u15 ignore.json is open in another program (Windows)', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    it(`${code} three times, then free: the entry is saved, no temp file is left`, async () => {
      const { root, n, writer } = await rig('win32', (i) => (i <= 3 ? code : undefined));
      await writer.add(key('b.js'));
      expect(n.calls).toBe(4);
      expect(await files(root)).toEqual(['a.js', 'b.js']);
      expect(await listing(root)).toEqual(['ignore.json']);
    });
  }

  it('remove is tried again too', async () => {
    const { root, n, writer } = await rig('win32', (i) => (i === 1 ? 'EPERM' : undefined));
    await writer.remove(key('a.js'));
    expect(n.calls).toBe(2);
    expect(await files(root)).toEqual([]);
  });

  it('busy for ever: 8 tries, 1270 ms of waiting in all, then ignore.unwritable; the old file is byte-identical, no temp file, and the next write works', async () => {
    let busy = true;
    const { root, n, writer } = await rig('win32', () => (busy ? 'EPERM' : undefined));
    const before = await readFile(path(root));
    const waits: unknown[] = [];
    // the wait is written down and skipped
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => (waits.push(ms), realSetTimeout(fn, 0))) as any);
    try {
      await expect(writer.add(key('b.js'))).rejects.toMatchObject({ code: 'ignore.unwritable' });
    } finally {
      timer.mockRestore();
    }
    expect(n.calls).toBe(8);
    expect(waits).toEqual([10, 20, 40, 80, 160, 320, 640]); // 1270 ms
    expect((await readFile(path(root))).equals(before)).toBe(true);
    expect(await listing(root)).toEqual(['ignore.json']);
    busy = false;
    await writer.add(key('b.js'));
    expect(await files(root)).toEqual(['a.js', 'b.js']);
  });

  it('an entry added by hand while the writer waits is kept', async () => {
    const { root, writer } = await rig('win32', async (i, r) => {
      if (i > 1) return undefined;
      await writeFile(path(r), JSON.stringify([entry('a.js'), entry('hand.js')]));
      return 'EPERM';
    });
    await writer.add(key('b.js'));
    expect(await files(root)).toEqual(['a.js', 'b.js', 'hand.js']);
  });

  it('a file broken by hand while the writer waits is not overwritten: ignore.unreadable', async () => {
    const { root, n, writer } = await rig('win32', async (i, r) => {
      if (i > 1) return undefined;
      await writeFile(path(r), '[{ half');
      return 'EPERM';
    });
    await expect(writer.add(key('b.js'))).rejects.toMatchObject({ code: 'ignore.unreadable' });
    expect(n.calls).toBe(1);
    expect(await readFile(path(root), 'utf8')).toBe('[{ half');
    expect(await listing(root)).toEqual(['ignore.json']);
  });

  it('writes stay in order while one of them waits: nothing is lost', async () => {
    const { root, writer } = await rig('win32', (i) => (i <= 2 ? 'EBUSY' : undefined));
    await Promise.all(['b.js', 'c.js', 'd.js'].map((f) => writer.add(key(f))));
    expect(await files(root)).toEqual(['a.js', 'b.js', 'c.js', 'd.js']);
  });
});

describe('u15 what is NOT tried again', () => {
  it('another error (EIO) on Windows: one try', async () => {
    const { n, writer } = await rig('win32', () => 'EIO');
    await expect(writer.add(key('b.js'))).rejects.toMatchObject({ code: 'ignore.unwritable' });
    expect(n.calls).toBe(1);
  });
  for (const platform of ['linux', 'darwin'] as const) {
    it(`EPERM on ${platform} is permanent: one try`, async () => {
      const { n, writer } = await rig(platform, () => 'EPERM');
      await expect(writer.add(key('b.js'))).rejects.toMatchObject({ code: 'ignore.unwritable' });
      expect(n.calls).toBe(1);
    });
  }
});
