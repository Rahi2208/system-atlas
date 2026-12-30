// M4.4a tests-first (tester): paths.ts, security rule F1 (the target path), every refusal.
// RED ON PURPOSE: `../src/paths.ts` does not exist yet. The spec gives NO signature for paths.ts: F-12 pins two exports:
//   isSafeRelPath(file: string): boolean                       pure, the text rules
//   checkTarget(rootAbs: string, file: string): Promise<{ abs: string; size: number }>   lstat/realpath/size rules; rejects with an AtlasError
// F-13: every F1 refusal is `AtlasError` with code `apply.special` when it comes through applyAttempt (see apply.test.ts); here only the name is pinned.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkTarget, isSafeRelPath } from '../src/paths.ts';
import { IS_WINDOWS, chmod, mkdir, tmp, thrown, writeFile } from './helpers.ts';
import { symlink } from 'node:fs/promises';
import { join, sep } from 'node:path';

describe('F1 isSafeRelPath: the text rules', () => {
  it('happy-path: normal project files are accepted (all six extensions)', () => {
    for (const f of [
      'a.js',
      'client/src/api.js',
      'x/y/z.tsx',
      'a.jsx',
      'a.ts',
      'a.mjs',
      'a.cjs',
      'src/a.test.ts',
      'src/a.d.ts',
      'src/build/x.js',
    ])
      expect(isSafeRelPath(f), f).toBe(true);
  });
  it('E212 spaces, Unicode, a leading dash and a long name are fine (the dash is passed after `--` later)', () => {
    for (const f of [
      'sp ace/é 日本.js',
      '-dash.js',
      'a/-b.js',
      `${'a'.repeat(200)}.js`,
      'a\u202Eb.js',
      'dir.with.dots/x.js',
      '.hidden/x.js',
      '.eslintrc.cjs',
    ])
      expect(isSafeRelPath(f), JSON.stringify(f)).toBe(true);
  });
  it('refuses `..` in any position', () => {
    for (const f of ['../a.js', 'a/../b.js', 'a/..', '..', 'a/b/../../../c.js', '..\\a.js'])
      expect(isSafeRelPath(f), f).toBe(false);
  });
  it('refuses absolute paths: posix, UNC, Windows drive, with either slash', () => {
    for (const f of [
      '/etc/passwd.js',
      '/a.js',
      '//server/share/a.js',
      'C:/a.js',
      'c:\\a.js',
      'C:a.js',
      '\\a.js',
      '\\\\server\\share\\a.js',
      'file:///a.js',
    ])
      expect(isSafeRelPath(f), f).toBe(false);
  });
  it('refuses a backslash anywhere', () => {
    for (const f of ['a\\b.js', 'a/b\\c.js', 'a\\']) expect(isSafeRelPath(f), f).toBe(false);
  });
  it('refuses NUL and every control character (C0, DEL, C1)', () => {
    for (const c of ['\u0000', '\u0001', '\n', '\r', '\t', '\u001b', '\u007f', '\u0085', '\u009f'])
      expect(isSafeRelPath(`a${c}b.js`), JSON.stringify(c)).toBe(false);
    expect(isSafeRelPath('a.js\u0000.txt')).toBe(false);
    expect(isSafeRelPath('a.txt\u0000.js')).toBe(false);
  });
  it('refuses a path segment `.git`, `.system-atlas`, `node_modules`, at any depth, any case', () => {
    for (const f of [
      '.git/x.js',
      'a/.git/x.js',
      '.GIT/x.js',
      '.Git/hooks/x.js',
      '.system-atlas/x.js',
      'a/.system-atlas/b.js',
      '.System-Atlas/x.js',
      'node_modules/x/y.js',
      'a/node_modules/b.js',
      'Node_Modules/x.js',
    ]) {
      expect(isSafeRelPath(f), f).toBe(false);
    }
    // only a WHOLE segment counts
    for (const f of [
      '.github/x.js',
      'my.git/x.js',
      'node_modules_old/x.js',
      'a/.gitx.js',
      'node_modules.js',
    ])
      expect(isSafeRelPath(f), f).toBe(true);
  });
  it('refuses any other extension, no extension, a dot-only name, a trailing slash (F-12: extensions are lower case)', () => {
    for (const f of [
      'a.json',
      'a.md',
      'a.py',
      'a',
      'a.js.bak',
      'a.JS',
      'a.Ts',
      'a.js/',
      'a.js ',
      'a.js.',
      '.js',
      'a/.js',
      'Makefile',
      'a.jsx.map',
      'a.mts',
      'a.cts',
      'a.vue',
    ]) {
      expect(isSafeRelPath(f), JSON.stringify(f)).toBe(false);
    }
  });
  it('F-12: not normalised = refused (empty, ".", "./a.js", "a//b.js", "a/./b.js")', () => {
    for (const f of ['', '.', './a.js', 'a//b.js', 'a/./b.js', '/'])
      expect(isSafeRelPath(f), JSON.stringify(f)).toBe(false);
  });
  it('refuses a path longer than 512 characters (the schema limit of `file`) and non-strings', () => {
    expect(isSafeRelPath(`${'a/'.repeat(250)}x.js`)).toBe(true); // 502 chars
    expect(isSafeRelPath(`${'a'.repeat(510)}.js`)).toBe(false); // 513 chars
    for (const v of [undefined, null, 1, {}, ['a.js']] as unknown[])
      expect(isSafeRelPath(v as string), String(v)).toBe(false);
  });
});

// u19: the plain file checks run on Windows too (the hand-run that was meant to cover Windows was replaced by CI). Symlinks, FIFOs and
// mode bits do not exist there in the same way, so those tests are skipped on Windows, visibly, each with its reason.
describe(
  'F1 checkTarget: lstat, realpath, size',
  () => {
    const mk = async (): Promise<string> => {
      const root = await tmp('atlas-paths-');
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'a.js'), 'x');
      return root;
    };
    const refused = async (root: string, file: string): Promise<void> => {
      const e = await thrown(checkTarget(root, file));
      expect(e, file).not.toBeNull();
      expect(e!.name, file).toBe('AtlasError');
      expect(e!.message).not.toContain(root); // no path in the message
    };

    it('happy-path: a regular file inside the root gives its absolute path and its size', async () => {
      const root = await mk();
      const r = await checkTarget(root, 'src/a.js');
      expect(r.size).toBe(1);
      expect(r.abs.endsWith(join(sep, 'src', 'a.js'))).toBe(true);
    });
    it.skipIf(IS_WINDOWS)('a root given through a symlink is fine (the realpath of the root is used) [symlinks need a privilege on Windows (off by default); POSIX only]', async () => {
      const root = await mk();
      const holder = await tmp('atlas-paths-link-');
      await symlink(root, join(holder, 'lnk'));
      const r = await checkTarget(join(holder, 'lnk'), 'src/a.js');
      expect(r.size).toBe(1);
    });
    it('every text-rule refusal also rejects here (no fs access needed)', async () => {
      const root = await mk();
      for (const f of [
        '../a.js',
        '/etc/hosts.js',
        'src\\a.js',
        'src/a\u0000.js',
        '.git/config.js',
        'node_modules/x.js',
        '.system-atlas/x.js',
        'src/a.json',
      ])
        await refused(root, f);
    });
    it('refuses a file that does not exist, a directory named like a file, and a FIFO', async () => {
      const root = await mk();
      await mkdir(join(root, 'dir.js'));
      await refused(root, 'src/nope.js');
      await refused(root, 'dir.js');
      if (IS_WINDOWS) {
        console.warn('SKIP (partial) FIFO part: no mkfifo on Windows; the missing file and the directory ran');
        return;
      }
      execFileSync('mkfifo', [join(root, 'pipe.js')]);
      await refused(root, 'pipe.js');
    });
    it.skipIf(IS_WINDOWS)('refuses a symlink to a file, also when the target is inside the root [symlinks need a privilege on Windows (off by default); POSIX only]', async () => {
      const root = await mk();
      await symlink(join(root, 'src', 'a.js'), join(root, 'link.js'));
      await symlink('src/a.js', join(root, 'rel-link.js'));
      await refused(root, 'link.js');
      await refused(root, 'rel-link.js');
    });
    it.skipIf(IS_WINDOWS)('refuses a dangling symlink [symlinks need a privilege on Windows (off by default); POSIX only]', async () => {
      const root = await mk();
      await symlink(join(root, 'gone.js'), join(root, 'dangling.js'));
      await refused(root, 'dangling.js');
    });
    it.skipIf(IS_WINDOWS)('refuses when the realpath leaves the root: a symlinked DIRECTORY inside the root that points outside [symlinks need a privilege on Windows (off by default); POSIX only]', async () => {
      const root = await mk();
      const outside = await tmp('atlas-paths-outside-');
      await writeFile(join(outside, 'secret.js'), 'x');
      await symlink(outside, join(root, 'out'));
      await refused(root, 'out/secret.js');
    });
    it.skipIf(IS_WINDOWS)('refuses a symlinked directory chain that comes back inside is still checked by realpath, not by text (out -> ../root/src stays inside: allowed or refused, never outside) [symlinks need a privilege on Windows (off by default); POSIX only]', async () => {
      const root = await mk();
      await symlink(join(root, 'src'), join(root, 'alias'));
      const e = await thrown(checkTarget(root, 'alias/a.js'));
      if (e === null) {
        const r = await checkTarget(root, 'alias/a.js');
        expect(r.abs.startsWith(root)).toBe(true);
      } else expect(e.name).toBe('AtlasError');
    });
    it('size: exactly 1 MB (1 048 576 bytes) is accepted, one byte more is refused', async () => {
      const root = await mk();
      await writeFile(join(root, 'ok.js'), Buffer.alloc(1024 * 1024, 0x61));
      await writeFile(join(root, 'big.js'), Buffer.alloc(1024 * 1024 + 1, 0x61));
      const r = await checkTarget(root, 'ok.js');
      expect(r.size).toBe(1024 * 1024);
      await refused(root, 'big.js');
    });
    it.skipIf(IS_WINDOWS)('an unreadable file is refused or read, never a crash with a raw errno message [no unreadable mode bits on Windows: chmod 0 only sets read-only, so the check would prove nothing; POSIX only]', async () => {
      const root = await mk();
      await writeFile(join(root, 'nope.js'), 'x');
      await chmod(join(root, 'nope.js'), 0o000);
      const e = await thrown(checkTarget(root, 'nope.js'));
      if (e) expect(e.name).toBe('AtlasError'); // running as root can still read it: then no error is fine
    });
    it('a root that does not exist is refused with an AtlasError', async () => {
      const e = await thrown(checkTarget('/definitely/not/here', 'a.js'));
      expect(e?.name).toBe('AtlasError');
    });
  },
);
