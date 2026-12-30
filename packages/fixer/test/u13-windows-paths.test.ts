// u13 (T5): L-4 = names that Windows reads as ANOTHER file are refused on every platform; I-1 = quoted entries of a Windows PATH are read.
// Written before the fix: the L-4 refusals and the I-1 "is found" cases are red on e63954d.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveGit } from '../src/git.ts';
import { checkTarget, isSafeRelPath } from '../src/paths.ts';
import { IS_WINDOWS, thrown, tmp } from './helpers.ts';

describe('L-4 isSafeRelPath: names that Windows reads as another file', () => {
  it('refuses `:` in ANY segment (NTFS stream names such as `a.js:x.js`), not only in the first one', () => {
    for (const f of [
      'src/a.js:evil.js',
      'a.js:evil.js',
      'src/a:b.js',
      'src/a.js::$DATA.js',
      'src:x/a.js',
      'src/C:/a.js',
      'a/b/c:d/e.js',
      ':a.js',
      'src/:a.js',
      '1:a.js', // not a drive and not a URL scheme, so the old first-segment rule let it pass
      'é:a.js',
      'src/.git::$INDEX_ALLOCATION/x.js',
    ])
      expect(isSafeRelPath(f), f).toBe(false);
  });

  it('refuses a segment that ends in a dot or a space: Windows drops them, so `.git.` is `.git`', () => {
    for (const f of [
      '.git./x.js',
      '.git /x.js',
      'a/.git. ./x.js',
      'node_modules./x.js',
      'node_modules /x.js',
      '.system-atlas./x.js',
      'src./a.js',
      'src /a.js',
      'a/b. /c.js',
      '.../a.js',
      '. /a.js',
      '.. /a.js',
      ' /a.js',
      'src/a.js.',
      'src/a.js ',
    ])
      expect(isSafeRelPath(f), JSON.stringify(f)).toBe(false);
  });

  it('keeps accepting dots and spaces in other places, and the look-alikes of `:`', () => {
    for (const f of [
      'dir.with.dots/x.js',
      'sp ace/a b.js',
      ' lead/ a.js',
      '.hidden/x.js',
      '..a/x.js',
      'a .js',
      'a..js',
      'src\u00a0/a.js', // a no-break space is an ordinary character for Windows
      'src/a\uff1ab.js', // full-width colon
    ])
      expect(isSafeRelPath(f), JSON.stringify(f)).toBe(true);
  });

  it.skipIf(IS_WINDOWS)('checkTarget refuses them with apply.special even when the file really exists', async () => {
    const root = await tmp('atlas-u13-');
    for (const [dir, name] of [
      ['src', 'a.js:evil.js'],
      ['src', '1:a.js'],
      ['dot.', 'a.js'],
      ['space ', 'a.js'],
    ] as const) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, name), 'x');
      const e = await thrown(checkTarget(root, `${dir}/${name}`));
      expect(e?.code, `${dir}/${name}`).toBe('apply.special');
    }
  });
});

/** an existsFile fake: true for exactly these paths; records every path it was asked about */
const files = (...present: string[]) => {
  const asked: string[] = [];
  return { asked, fn: (p: string): boolean => (asked.push(p), present.includes(p)) };
};

describe('I-1 resolveGit on win32: quoted PATH entries', () => {
  const W = 'C:\\Program Files\\Git\\cmd';

  it('finds git in a quoted entry: alone, first, in the middle, last', () => {
    for (const path of [
      `"${W}"`,
      `"${W}";C:\\Windows`,
      `C:\\Windows;"${W}";C:\\x`,
      `C:\\Windows;"${W}"`,
    ])
      expect(resolveGit(path, 'win32', files(`${W}\\git.exe`).fn), path).toBe(`${W}\\git.exe`);
  });

  it('a `;` inside quotes belongs to the folder name', () => {
    const f = files('C:\\a;b\\git.exe', 'C:\\a\\git.exe');
    expect(resolveGit('C:\\x;"C:\\a;b"', 'win32', f.fn)).toBe('C:\\a;b\\git.exe');
    expect(f.asked.some((p) => p.startsWith('C:\\a\\'))).toBe(false);
  });

  it('quotes around a part of the entry, and a UNC entry, work too', () => {
    expect(resolveGit('C:\\"Program Files"\\Git\\cmd', 'win32', files(`${W}\\git.exe`).fn)).toBe(`${W}\\git.exe`);
    const unc = '\\\\srv\\share\\git.exe';
    expect(resolveGit('"\\\\srv\\share"', 'win32', files(unc).fn)).toBe(unc);
  });

  it('PATH order still decides', () => {
    const f = files('C:\\one\\git.exe', 'C:\\two\\git.exe');
    expect(resolveGit('"C:\\one";C:\\two', 'win32', f.fn)).toBe('C:\\one\\git.exe');
    expect(resolveGit('C:\\two;"C:\\one"', 'win32', f.fn)).toBe('C:\\two\\git.exe');
  });

  it('quotes do not hide an unsafe entry: empty, `.`, relative, drive-relative and rooted entries are still never probed', () => {
    const all: string[] = [];
    const r = resolveGit('"";".";"..";"bin";".\\bin";"..\\x";"C:bin";"\\bin"', 'win32', (p) => (all.push(p), true));
    expect(r).toBeNull();
    expect(all).toEqual([]);
  });

  it('a quote that is never closed: that entry is skipped, the entries after it are still read', () => {
    const f = files('C:\\bad\\git.exe', `${W}\\git.exe`);
    expect(resolveGit(`"C:\\bad;${W}`, 'win32', f.fn)).toBe(`${W}\\git.exe`);
    expect(resolveGit(`C:\\bad";${W}`, 'win32', f.fn)).toBe(`${W}\\git.exe`);
    for (const p of f.asked) expect(p).not.toContain('"');
    // a stray quote does not pair up with a quote of a later entry
    for (const path of [`C:\\bad";"${W}"`, `"C:\\bad;"${W}"`, `C:\\b"ad;C:\\x;"${W}"`])
      expect(resolveGit(path, 'win32', files(`${W}\\git.exe`).fn), path).toBe(`${W}\\git.exe`);
  });

  it('a very long PATH full of quotes is read quickly', () => {
    const t = Date.now();
    expect(resolveGit('"'.repeat(32_767), 'win32', () => true)).toBeNull();
    expect(resolveGit('";'.repeat(16_000) + '"', 'win32', () => true)).toBeNull();
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it('posix: a quote is an ordinary character, nothing is removed', () => {
    const f = files('/usr/bin/git', '/opt/"x"/git');
    expect(resolveGit('"/usr/bin"', 'linux', f.fn)).toBeNull();
    expect(resolveGit('/opt/"x"', 'linux', f.fn)).toBe('/opt/"x"/git');
  });
});
