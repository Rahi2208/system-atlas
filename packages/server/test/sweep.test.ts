// M4.4b tests-first (tester): P3-1 / A-M4.4-18, the start-up sweep of stale `atlas-idx-*` temp folders left by a killed Apply.
// RED ON PURPOSE. Pinned (F-45): at start, BEFORE `createAtlasServer` resolves, every DIRECTORY (not a link, not a file) in os.tmpdir() whose
// name matches ^atlas-idx-[A-Za-z0-9]+$ and whose mtime is older than 1 hour is removed with everything in it; nothing else is touched.
import { lstat, mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCorsAfterEach, cleanupAfterAll, hashTree, makeProject, pointTmpAt, start, stop, tmp } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

let undoTmp = (): void => undefined;
let box = '';
beforeAll(async () => {
  box = await tmp('atlas-sweep-box-');
  undoTmp = pointTmpAt(box);
});
afterAll(() => undoTmp());
const HOUR = 3_600_000;
const aged = async (path: string, ageMs: number): Promise<void> => {
  const t = new Date(Date.now() - ageMs);
  await utimes(path, t, t);
};
async function dirWith(name: string, ageMs: number, file = 'index'): Promise<string> {
  const d = join(box, name);
  await mkdir(d, { recursive: true });
  await writeFile(join(d, file), 'x');
  await aged(d, ageMs);
  return d;
}
const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);

describe('P3-1 start-up sweep of stale atlas-idx-* folders', () => {
  it('a stale (2 h old) atlas-idx-<random> folder with a file in it is removed at start; a fresh one (5 min) and a 30 min one stay', async () => {
    const stale = await dirWith('atlas-idx-Ab12Cd', 2 * HOUR);
    const stale2 = await dirWith('atlas-idx-zzzzzz', 48 * HOUR);
    const fresh = await dirWith('atlas-idx-Fr35h1', 5 * 60_000);
    const mid = await dirWith('atlas-idx-Mid123', 30 * 60_000);
    const s = await start({ trust: false });
    expect(await exists(stale)).toBe(false);
    expect(await exists(stale2)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(mid)).toBe(true);
    await stop(s.srv);
  });

  it('only OURS: old folders with other names, a name that merely contains the word, a plain FILE and a link called atlas-idx-* are never removed; a link target outside is untouched', async () => {
    const keep: string[] = [];
    for (const n of ['other-old-folder', 'atlas-server-abc123', 'xatlas-idx-abc123', 'atlas-idx-', 'atlas-idx-abc123.bak', 'atlas-idx-a b', 'atlas-idx-ünï', 'atlas-idx']) keep.push(await dirWith(n, 5 * HOUR));
    const file = join(box, 'atlas-idx-FileFi');
    await writeFile(file, 'i am a file');
    await aged(file, 5 * HOUR);
    const outside = await tmp('atlas-sweep-outside-');
    await writeFile(join(outside, 'precious'), 'keep me');
    const link = join(box, 'atlas-idx-LinkLn');
    await symlink(outside, link, 'junction');
    const s = await start({ trust: false });
    for (const k of keep) expect(await exists(k), k).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('i am a file');
    expect(await readFile(join(outside, 'precious'), 'utf8')).toBe('keep me'); // never followed
    await stop(s.srv);
  });

  it('the sweep reads only the OS temp folder: an old atlas-idx-* folder inside the project is left alone and the project hash does not change', async () => {
    const root = await makeProject();
    const inside = join(root, 'atlas-idx-Inside');
    await mkdir(inside);
    await writeFile(join(inside, 'f'), 'x');
    await aged(inside, 9 * HOUR);
    const before = await hashTree(root);
    const s = await start({ trust: false, rootDir: root });
    expect(await exists(inside)).toBe(true);
    expect(await hashTree(root)).toBe(before);
    await stop(s.srv);
  });

  it('the sweep is finished when the server answers (no race), and a second start with nothing stale works (idempotent)', async () => {
    const stale = await dirWith('atlas-idx-Race01', 3 * HOUR);
    const s = await start({ trust: false });
    expect(await exists(stale)).toBe(false);
    await stop(s.srv);
    const s2 = await start({ trust: false });
    await stop(s2.srv);
  });
});
