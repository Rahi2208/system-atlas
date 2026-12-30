/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2: hostile attacks on the overlay (A-M4.4-22) and killers for the mutants that the round-9 tests let live.
// Spec ids: A-M4.4-22 (rules, `overlay.invalid`, copy only), F-55..F-59. `P2-n` = pass-2 finding. Tests only; production code is not touched.
import { link, lstat, mkdir, readFile, readdir, realpath, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_OVERLAY_BYTES, applyOverlay, runTests, validateOverlay } from '../src/index.ts';
import type { RunTestsOptions } from '../src/index.ts';
import { IS_WINDOWS, REPO, cleanupAfterAll, diffListings, keptCopy, makeProject, runChecked, snapshotTree, tmp, vitestPkg } from './helpers.ts';

cleanupAfterAll();

const BUGGY = 'export function add(a, b) {\n  return a - b;\n}\n';
const FIXED = 'export function add(a, b) {\n  return a + b;\n}\n';
const TEST = `import { expect, it } from 'vitest';\nimport { add } from '../src/add.js';\nit('adds', () => {\n  expect(add(2, 3)).toBe(5);\n});\n`;
const as = (o: Record<string, unknown>): RunTestsOptions => o as unknown as RunTestsOptions;
const project = (extra: Record<string, string> = {}): Promise<string> =>
  makeProject({ files: { 'package.json': vitestPkg(), 'src/add.js': BUGGY, 'src/other.js': 'export const x = 1;\n', 'test/add.test.js': TEST, ...extra } });

function codeOf(fn: () => unknown): { code: string; args: unknown[] } | null {
  try {
    fn();
    return null;
  } catch (e) {
    const x = e as { code?: string; args?: unknown[] };
    return { code: String(x.code), args: x.args ?? [] };
  }
}
async function codeOfAsync(p: Promise<unknown>): Promise<{ code: string; args: unknown[] } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; args?: unknown[] };
    return { code: String(x.code), args: x.args ?? [] };
  }
}
const INVALID = { code: 'overlay.invalid', args: [] };

describe('A-M4.4-22 validateOverlay: the pure rules (mutants O08 O11 O13 O14 O18 O19 O20)', () => {
  it('A-M4.4-22 the 1 MiB limit counts BYTES: 400 000 three-byte characters (1.2 MB, only 400 000 UTF-16 units) is refused (O08)', () => {
    const text = '€'.repeat(400_000);
    expect(text.length).toBeLessThan(MAX_OVERLAY_BYTES);
    expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_OVERLAY_BYTES);
    expect(codeOf(() => validateOverlay([{ rel: 'a.js', text }]))).toEqual(INVALID);
    // exactly at the limit with 3-byte characters: 349 525 x 3 = 1 048 575 bytes is fine, one more character is 1 048 578: refused
    expect(validateOverlay([{ rel: 'a.js', text: '€'.repeat(349_525) }])).toHaveLength(1);
    expect(codeOf(() => validateOverlay([{ rel: 'a.js', text: '€'.repeat(349_526) }]))).toEqual(INVALID);
  });

  it('A-M4.4-22 lone surrogates are counted as what is WRITTEN (3 bytes each, U+FFFD): 349 526 of them are over the limit', () => {
    expect(validateOverlay([{ rel: 'a.js', text: '\ud800'.repeat(349_525) }])).toHaveLength(1);
    expect(codeOf(() => validateOverlay([{ rel: 'a.js', text: '\ud800'.repeat(349_526) }]))).toEqual(INVALID);
  });

  it('A-M4.4-22 `null` is NOT "no overlay": only `undefined` is (O11); `[]` is fine', () => {
    expect(validateOverlay(undefined)).toEqual([]);
    expect(validateOverlay([])).toEqual([]);
    for (const bad of [null, 0, '', 'a.js', {}, { length: 1, 0: { rel: 'a.js', text: '' } }, true, () => [], new Set([{ rel: 'a.js', text: '' }])]) expect(codeOf(() => validateOverlay(bad)), String(bad)).toEqual(INVALID);
  });

  it('A-M4.4-22 an entry must be a plain object: arrays, null, undefined, numbers, strings, functions are refused (O13, O14)', () => {
    for (const bad of [[['a.js', 'x']], [null], [undefined], [1], ['a.js'], [() => ({ rel: 'a.js', text: '' })], [[]], [Object.assign(['x'], { rel: 'a.js', text: 'x' })], [new Map([['rel', 'a.js']])]]) {
      expect(codeOf(() => validateOverlay(bad)), JSON.stringify(bad)).toEqual(INVALID);
    }
    // a sparse array (a hole is `undefined`)
    // eslint-disable-next-line no-sparse-arrays
    expect(codeOf(() => validateOverlay([{ rel: 'a.js', text: '' }, , { rel: 'b.js', text: '' }]))).toEqual(INVALID);
  });

  it('A-M4.4-22 an empty `rel` and an absurdly long one are refused; the cap is 512 UTF-16 units, inclusive (O18, O19, O20)', () => {
    expect(codeOf(() => validateOverlay([{ rel: '', text: '' }]))).toEqual(INVALID);
    const at = (n: number): string => `${'d'.repeat(n - 3)}.js`; // one segment, n characters
    const seg = (n: number): string => `${'a/'.repeat(Math.floor((n - 5) / 2))}${'b'.repeat(n - 2 * Math.floor((n - 5) / 2) - 3)}.js`;
    expect(seg(512).length).toBe(512);
    expect(validateOverlay([{ rel: seg(512), text: '' }])).toHaveLength(1);
    expect(codeOf(() => validateOverlay([{ rel: seg(513), text: '' }]))).toEqual(INVALID);
    expect(validateOverlay([{ rel: seg(511), text: '' }])).toHaveLength(1);
    expect(at(10)).toHaveLength(10);
  });

  it('A-M4.4-22 getters and proxies are read ONCE: the validated copy is what is applied (O55), later changes of the caller do not matter', () => {
    let reads = 0;
    const evil = {
      get rel(): string {
        return ++reads === 1 ? 'src/ok.js' : '../../../etc/passwd';
      },
      text: 'x',
    };
    const out = validateOverlay([evil]);
    expect(out[0]!.rel).toBe('src/ok.js');
    expect(reads).toBe(1);
    expect(out[0]).not.toBe(evil);
    const arr = [{ rel: 'src/a.js', text: 'one' }];
    const out2 = validateOverlay(arr);
    arr[0]!.rel = '../x.js';
    arr.push({ rel: 'src/b.js', text: '' });
    expect(out2).toEqual([{ rel: 'src/a.js', text: 'one' }]);
  });

  it('A-M4.4-22 extra keys in an entry are dropped (only rel and text go on); `__proto__` as an own key does not pollute', () => {
    const entry = JSON.parse('{"rel":"a.js","text":"t","__proto__":{"rel":"../b.js"},"extra":1}');
    const out = validateOverlay([entry]);
    expect(Object.keys(out[0]!)).toEqual(['rel', 'text']);
    expect(({} as any).rel).toBeUndefined();
  });

  it('A-M4.4-22 hostile rel strings, one by one: NUL, newline, tab, CR, DEL, C1, bidi-looking names stay literal but are never a path trick', () => {
    for (const rel of ['a\u001f.js', 'a\u001e.js', 'a\u0001.js', 'a\u0000.js', 'a\n.js', 'a\r.js', 'a\t.js', 'a\u007f.js', 'a\u0085.js', 'a\u009f.js', 'src/\n../a.js', 'a.js\u0000', 'a.js\n', '\u0000', 'src/a.js\u0000.png']) {
      expect(codeOf(() => validateOverlay([{ rel, text: '' }])), JSON.stringify(rel)).toEqual(INVALID);
    }
    // not control characters, and not path tricks: ordinary (legal) file names; the apply step decides if they exist
    for (const rel of ['9a:b.js', 'x y:z.js', '-a:b.js', '-evil.js', 'a b.js', 'ünï/çode.js', 'src/-x/-y.ts', '日本語.mjs', 'a\u202eb.js', 'a\u200b.js', 'src/ａ.js', '．．/a.js', 'src/..a.js', 'src/a..js', 'src/.a.js']) {
      expect(validateOverlay([{ rel, text: '' }]), JSON.stringify(rel)).toHaveLength(1);
    }
  });

  it('A-M4.4-22 an existing file of the project named like a trick is STILL refused by the rule itself (not only because it does not exist): leading slash, backslash, control character, scheme, `..` that lands on a real file', async () => {
    // Windows cannot hold the names with a line break or a colon (there `a\\b.js` is the file b.js in the folder a); the rule must refuse all of them anyway
    const proj = await project(IS_WINDOWS ? { 'abs/file.js': 'export const a = 1;\n', 'a/b.js': 'export const b = 1;\n' } : { 'abs/file.js': 'export const a = 1;\n', 'a\\b.js': 'export const b = 1;\n', 'c\nd.js': 'export const c = 1;\n', 'C:a.js': 'export const d = 1;\n', 'file:/x.js': 'export const e = 1;\n' });
    const before = await snapshotTree(proj);
    for (const rel of ['/abs/file.js', 'a\\b.js', 'c\nd.js', 'C:a.js', 'file:/x.js', 'abs/../src/add.js', 'src/./add.js', 'src//add.js']) {
      expect(await codeOfAsync(runTests(as({ rootDir: proj, trust: true, overlay: [{ rel, text: FIXED }] }))), JSON.stringify(rel)).toEqual(INVALID);
    }
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });

  it('A-M4.4-22 the pure rules come BEFORE the mirror: a project whose node_modules cannot be mirrored (a link loop) still gets overlay.invalid for a bad overlay (and not a quiet mirror.failed run)', async () => {
    if (IS_WINDOWS) return;
    const proj = await project();
    // `makeProject` links node_modules to a SHARED farm: take the link away first, or the loop would be planted in the farm
    await unlink(join(proj, 'node_modules')).catch(() => undefined);
    await mkdir(join(proj, 'node_modules'));
    await symlink(await realpath(join(REPO, 'node_modules', 'vitest')), join(proj, 'node_modules', 'vitest'), 'dir');
    await symlink('loop', join(proj, 'node_modules', 'loop'));
    const quiet = await runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: 'src/add.js', text: FIXED }] }));
    expect(quiet.diagnostics.map((d) => d.code)).toContain('mirror.failed'); // the trap works: a GOOD overlay ends in mirror.failed, not in a run
    expect(await codeOfAsync(runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: '../x.js', text: '' }] })))).toEqual(INVALID);
    expect(await codeOfAsync(runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: 'src/none.js', text: '' }] })))).toEqual(INVALID);
  });

  it('A-M4.4-22 more path tricks: `a/./b.js`, `a//b.js`, trailing slash, `a/../b.js`, `~`, `%2e%2e`, url schemes, UNC, drive letters, backslashes', () => {
    for (const rel of ['a/./b.js', 'a//b.js', 'a/b.js/', './a.js', '../a.js', 'a/../b.js', 'a/b/../../c.js', '/a.js', '//host/share/a.js', 'C:a.js', 'c:/a.js', 'FILE:/a.js', 'Zip+x.y-z:/a.js', 'file:///etc/a.js', 'http://x/a.js', 'a\\b.js', '\\\\host\\a.js', '.git/config.js', 'a/.GIT/x.js', 'a/node_modules/x.js', 'NODE_MODULES/x.js', '.system-atlas/x.js', '.System-Atlas/x.js', 'a.JS', 'a.json', 'a', 'a.js.map', 'a.d.ts.txt', '.js', 'ajs', 'xjs', 'a-js', 'src/mjs', 'x_ts', 'atsx']) {
      expect(codeOf(() => validateOverlay([{ rel, text: '' }])), JSON.stringify(rel)).toEqual(INVALID);
    }
    for (const rel of ['a.d.ts', 'a.test.tsx', 'a.min.js', 'a/b/c/d.cjs', 'x.mjs', 'a.js', 'a.jsx', 'a.ts', 'a.tsx', 'a.cjs', 'a.mjs', 'git/x.js', 'a/node_modules_x/y.js', 'a/.gitignore.js', 'a/.github/x.js']) {
      expect(validateOverlay([{ rel, text: '' }]), rel).toHaveLength(1);
    }
  });
});

describe('A-M4.4-22 applyOverlay: writes only into a copy, only onto regular files, all or nothing (mutants O56 O57 O58 O59 O62)', () => {
  it('A-M4.4-22 a SYMLINK at the overlay path is refused, whatever it points at, and the target is not written (O56)', async () => {
    if (IS_WINDOWS) return;
    const copy = await tmp('atlas-ov-copy-');
    const outside = await tmp('atlas-ov-out-');
    await writeFile(join(outside, 'secret.js'), 'ORIGINAL', 'utf8');
    await mkdir(join(copy, 'src'));
    await symlink(join(outside, 'secret.js'), join(copy, 'src', 'link.js'));
    await symlink(outside, join(copy, 'src', 'dirlink.js'));
    await symlink(join(outside, 'does-not-exist.js'), join(copy, 'src', 'dangling.js'));
    await symlink('link.js', join(copy, 'src', 'chain.js'));
    for (const rel of ['src/link.js', 'src/dirlink.js', 'src/dangling.js', 'src/chain.js']) {
      expect(await codeOfAsync(applyOverlay(copy, [{ rel, text: 'PWNED' }])), rel).toEqual(INVALID);
    }
    expect(await readFile(join(outside, 'secret.js'), 'utf8')).toBe('ORIGINAL');
    expect(await readdir(outside)).toEqual(['secret.js']);
  });

  it('A-M4.4-22 a directory with the same name as the file, a missing file, a FIFO-less odd name: refused, nothing created (O57, O58)', async () => {
    const copy = await tmp('atlas-ov-copy-');
    await mkdir(join(copy, 'src', 'dir.js'), { recursive: true });
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'src/dir.js', text: 'x' }]))).toEqual(INVALID);
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'src/missing.js', text: 'x' }]))).toEqual(INVALID);
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'nodir/missing.js', text: 'x' }]))).toEqual(INVALID);
    await expect(lstat(join(copy, 'src', 'missing.js'))).rejects.toThrow();
    await expect(lstat(join(copy, 'nodir'))).rejects.toThrow();
    expect((await lstat(join(copy, 'src', 'dir.js'))).isDirectory()).toBe(true);
  });

  it('A-M4.4-22 all or nothing: a bad SECOND (or LAST) entry means the first good one was not written either (O59, O62)', async () => {
    const copy = await tmp('atlas-ov-copy-');
    await mkdir(join(copy, 'src'));
    await writeFile(join(copy, 'src', 'a.js'), 'A0');
    await writeFile(join(copy, 'src', 'b.js'), 'B0');
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'src/a.js', text: 'A1' }, { rel: 'src/none.js', text: 'x' }]))).toEqual(INVALID);
    expect(await readFile(join(copy, 'src', 'a.js'), 'utf8')).toBe('A0');
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'src/a.js', text: 'A1' }, { rel: 'src/b.js', text: 'B1' }, { rel: 'src/zzz.js', text: 'x' }]))).toEqual(INVALID);
    expect(await readFile(join(copy, 'src', 'a.js'), 'utf8')).toBe('A0');
    expect(await readFile(join(copy, 'src', 'b.js'), 'utf8')).toBe('B0');
    await applyOverlay(copy, [{ rel: 'src/a.js', text: 'A1' }, { rel: 'src/b.js', text: 'B1' }]);
    expect([await readFile(join(copy, 'src', 'a.js'), 'utf8'), await readFile(join(copy, 'src', 'b.js'), 'utf8')]).toEqual(['A1', 'B1']);
  });

  it('A-M4.4-22 the text is written byte for byte: a BOM, NUL bytes, CRLF, lone surrogates (as U+FFFD), a missing last newline', async () => {
    const copy = await tmp('atlas-ov-copy-');
    await writeFile(join(copy, 'a.js'), 'old');
    const text = '\ufeffconst a = "\u0000";\r\nconst b = "\ud800";';
    await applyOverlay(copy, [{ rel: 'a.js', text }]);
    expect([...(await readFile(join(copy, 'a.js')))]).toEqual([...Buffer.from(text, 'utf8')]);
    expect((await readFile(join(copy, 'a.js'))).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  it('A-M4.4-22 a file in a nested folder and a name with spaces, dashes and Unicode: written where it should', async () => {
    const copy = await tmp('atlas-ov-copy-');
    await mkdir(join(copy, 'a b', '-d', 'ünï'), { recursive: true });
    await writeFile(join(copy, 'a b', '-d', 'ünï', '-x y.ts'), 'old');
    await applyOverlay(copy, [{ rel: 'a b/-d/ünï/-x y.ts', text: 'new' }]);
    expect(await readFile(join(copy, 'a b', '-d', 'ünï', '-x y.ts'), 'utf8')).toBe('new');
  });

  // P2-1 (Low, defence in depth): `applyOverlay` checks `lstat().isFile()` but not the link count. A HARD link at the overlay path inside the copy
  // would be written THROUGH to the other name (the user's file, if the copy ever had one). `copyProject` uses `copyFile` (a new inode), so today
  // no copy contains one and the user's folder is safe (the runTests-level test below proves it). It is `it.fails` so the gate stays green and the gap is on record.
  it.fails('P2-1 applyOverlay refuses a file with more than one hard link (a write would reach the other name)', async () => {
    if (IS_WINDOWS) throw new Error('n/a');
    const copy = await tmp('atlas-ov-copy-');
    const outside = await tmp('atlas-ov-out-');
    await writeFile(join(outside, 'victim.js'), 'ORIGINAL');
    await link(join(outside, 'victim.js'), join(copy, 'hard.js'));
    expect(await codeOfAsync(applyOverlay(copy, [{ rel: 'hard.js', text: 'PWNED' }]))).toEqual(INVALID);
    expect(await readFile(join(outside, 'victim.js'), 'utf8')).toBe('ORIGINAL');
  });
});

describe('A-M4.4-22 runTests with hostile projects and names (the user\'s folder never changes)', () => {
  it('A-M4.4-22 a hard link in the USER folder (src/add.js shares its inode with src/twin.js and with a file outside): both stay byte-identical, the run sees the patch', async () => {
    if (IS_WINDOWS) return;
    const proj = await project();
    const outside = await tmp('atlas-ov-out-');
    await link(join(proj, 'src', 'add.js'), join(proj, 'src', 'twin.js'));
    await link(join(proj, 'src', 'add.js'), join(outside, 'third.js'));
    expect((await stat(join(proj, 'src', 'add.js'))).nlink).toBe(3);
    const before = await snapshotTree(proj);
    const r = await runChecked(proj, { overlay: [{ rel: 'src/add.js', text: FIXED }] } as any);
    expect(r.run.totals).toMatchObject({ pass: 1, fail: 0 });
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    expect(await readFile(join(proj, 'src', 'twin.js'), 'utf8')).toBe(BUGGY);
    expect(await readFile(join(outside, 'third.js'), 'utf8')).toBe(BUGGY);
  });

  it('A-M4.4-22 a SYMLINK in the project at the overlay path (the copy does not hold links): overlay.invalid, the link target is untouched', async () => {
    if (IS_WINDOWS) return;
    const outside = await tmp('atlas-ov-out-');
    await writeFile(join(outside, 'real.js'), BUGGY);
    const proj = await project();
    await symlink(join(outside, 'real.js'), join(proj, 'src', 'linked.js'));
    const err = await codeOfAsync(runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: 'src/linked.js', text: FIXED }] })));
    expect(err).toEqual(INVALID);
    expect(await readFile(join(outside, 'real.js'), 'utf8')).toBe(BUGGY);
  });

  it('A-M4.4-22 case and Unicode variants of an existing name: refused with nothing written where the file system calls them another name (case-sensitive Linux), accepted with the patch in the copy where it calls them the same name (case-insensitive or normalizing disk)', async () => {
    const proj = await project({ 'src/Ünï.js': 'export const u = 1;\n' });
    const before = await snapshotTree(proj);
    for (const rel of ['SRC/add.js', 'src/ADD.js', 'src/Add.js', 'src/add.JS', 'src/Un\u0308i.js' /* NFD of Ünï without the first accent: not equal */, 'src/U\u0308nï.js' /* NFD Ü */, 'src/ünï.js']) {
      // only a name that really exists may pass: on a case-insensitive disk `SRC/add.js` IS src/add.js, so there the patch goes into the copy (the user's tree: below)
      const there = await lstat(join(proj, ...rel.split('/'))).then(() => true, () => false);
      const workRoot = await tmp('atlas-work-');
      const r = await codeOfAsync(runTests(as({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay: [{ rel, text: FIXED }] })));
      if (there && rel.endsWith('.js')) {
        expect(r, rel).toBeNull();
        expect(await readFile(join(await keptCopy(workRoot), ...rel.split('/')), 'utf8'), rel).toBe(FIXED); // accepted = the copy really holds the patch
      } else {
        expect(r, rel).toEqual(INVALID);
        expect(await readdir(workRoot), rel).toEqual([]); // refused = no copy at all
      }
    }
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });

  it('A-M4.4-22 leading dash, spaces and Unicode in an EXISTING name work (no shell, no option parsing): the copy gets the text', async () => {
    const proj = await project({ 'src/-dash file.js': 'export const d = 1;\n' });
    const workRoot = await tmp('atlas-work-');
    await runTests(as({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay: [{ rel: 'src/-dash file.js', text: 'export const d = 2;\n' }] }));
    expect(await readFile(join(await keptCopy(workRoot), 'src', '-dash file.js'), 'utf8')).toBe('export const d = 2;\n');
    expect(await readFile(join(proj, 'src', '-dash file.js'), 'utf8')).toBe('export const d = 1;\n');
  });

  it('A-M4.4-22 a text with NUL bytes and a BOM is written verbatim into the copy; the user file keeps its bytes', async () => {
    const proj = await project();
    const workRoot = await tmp('atlas-work-');
    const text = `\ufeff${FIXED}\u0000// nul`;
    await runTests(as({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay: [{ rel: 'src/add.js', text }] }));
    expect([...(await readFile(join(await keptCopy(workRoot), 'src', 'add.js')))]).toEqual([...Buffer.from(text, 'utf8')]);
    expect(await readFile(join(proj, 'src', 'add.js'), 'utf8')).toBe(BUGGY);
  });

  it('F-59 a project WITHOUT a package.json: a valid overlay does not throw and does not write anywhere (runner null); a bad overlay is refused first', async () => {
    const proj = await makeProject({ files: { 'src/add.js': BUGGY } });
    const before = await snapshotTree(proj);
    const run = await runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: 'src/add.js', text: FIXED }] }));
    expect(run.runner).toBeNull();
    expect(await codeOfAsync(runTests(as({ rootDir: proj, trust: true, overlay: [{ rel: '../x.js', text: '' }] })))).toEqual(INVALID);
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });

  it('F-56 every refusal leaves NO copy behind (also with keepCopy), and no child ran: a marker test never wrote its file', async () => {
    const proj = await project();
    const workRoot = await tmp('atlas-work-');
    for (const overlay of [[{ rel: 'src/none.js', text: 'x' }], [{ rel: '../a.js', text: 'x' }], new Array(6).fill({ rel: 'src/add.js', text: 'x' }), [{ rel: 'src/add.js', text: 'x'.repeat(MAX_OVERLAY_BYTES + 1) }]]) {
      expect(await codeOfAsync(runTests(as({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay }))), JSON.stringify(overlay).slice(0, 60)).toEqual(INVALID);
      expect(await readdir(workRoot)).toEqual([]);
    }
  });

  it('A-M4.4-22 the same overlay twice (two runs at once) does not mix: each run gets its own copy, the user tree stays identical', async () => {
    const proj = await project();
    const before = await snapshotTree(proj);
    const [a, b] = await Promise.all([runChecked(proj, { overlay: [{ rel: 'src/add.js', text: FIXED }] } as any), runChecked(proj)]);
    expect(a.run.totals).toMatchObject({ pass: 1, fail: 0 });
    expect(b.run.totals).toMatchObject({ pass: 0, fail: 1 });
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });
});
