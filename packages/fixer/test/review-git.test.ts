// M4.4a review-fix tests (tester): M-5 / A-M4.4-13 (git is resolved to an ABSOLUTE path; nothing from the project folder or a relative PATH entry).
// RED ON PURPOSE until `resolveGit` is exported from ../src/git.ts and apply.ts calls git by the absolute path it returns.
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import * as gitMod from '../src/git.ts';
import type { GitDeps } from '../src/git.ts';
import {
  GIT_SKIP_REASON,
  HAS_GIT,
  IS_WINDOWS,
  applyOpts,
  fwd,
  makeRepo,
  realGitPath,
  thrown,
  tmp,
  useCleanGitEnv,
  windowsTimeouts,
} from './helpers.ts';

type ResolveGit = (
  pathEnv: string | undefined,
  platform: NodeJS.Platform,
  existsFile: (p: string) => boolean,
) => string | null;
const resolveGit = (gitMod as unknown as { resolveGit: ResolveGit }).resolveGit;
useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();
if (SKIP)
  console.warn(
    `[review-git env tests] SKIPPED: ${GIT_SKIP_REASON}`,
  );

/** an existsFile fake: true for exactly these paths; records every path it was asked about */
const files = (...present: string[]) => {
  const asked: string[] = [];
  return { asked, fn: (p: string): boolean => (asked.push(p), present.includes(p)) };
};

describe('M-5 / A-M4.4-13: resolveGit(pathEnv, platform, existsFile) is exported and pure', () => {
  it('M-5 it is a function exported from git.ts', () => {
    expect(typeof resolveGit).toBe('function');
  });

  it('M-5 happy-path (posix): the first ABSOLUTE PATH entry that has a `git` file wins, in PATH order', () => {
    const f = files('/usr/bin/git', '/opt/git/bin/git');
    expect(resolveGit('/opt/git/bin:/usr/bin', 'linux', f.fn)).toBe('/opt/git/bin/git');
    expect(resolveGit('/nope:/usr/bin:/opt/git/bin', 'linux', f.fn)).toBe('/usr/bin/git');
    expect(resolveGit('/usr/bin', 'darwin', f.fn)).toBe('/usr/bin/git');
  });

  it('M-5 posix: empty entries and relative entries are skipped, and existsFile is NEVER asked about them (even when it would say yes)', () => {
    const f = files('git', './git', 'bin/git', '../x/git', '/git', '/usr/bin/git');
    expect(resolveGit(':.:bin:../x:./:~/bin:/usr/bin', 'linux', f.fn)).toBe('/usr/bin/git');
    for (const p of f.asked)
      expect(p.startsWith('/'), `asked about a relative path: ${p}`).toBe(true);
  });

  it('M-5 only relative/empty entries => null (=> apply.noGit), also for an empty or missing PATH', () => {
    const f = files('git', './git', 'bin/git');
    expect(resolveGit(':.:bin', 'linux', f.fn)).toBeNull();
    expect(resolveGit('', 'linux', f.fn)).toBeNull();
    expect(resolveGit(undefined, 'linux', f.fn)).toBeNull();
    expect(f.asked).toEqual([]);
  });

  it('M-5 nothing found => null, and an existsFile that THROWS counts as "not here" (no exception leaves resolveGit)', () => {
    expect(resolveGit('/a:/b', 'linux', () => false)).toBeNull();
    expect(
      resolveGit('/a:/usr/bin', 'linux', (p) => {
        if (p.startsWith('/a')) throw new Error('EACCES');
        return p === '/usr/bin/git';
      }),
    ).toBe('/usr/bin/git');
  });

  it('M-5 the result is always absolute (posix: starts with /)', () => {
    const r = resolveGit('/x/y/', 'linux', (p) => p.endsWith('/git'));
    expect(r).not.toBeNull();
    expect(r!.startsWith('/')).toBe(true);
    expect(r).toMatch(/\/git$/);
  });

  it('M-5 posix: a `git.exe` / `git.com` is not a git on linux', () => {
    expect(
      resolveGit('/usr/bin', 'linux', (p) => p === '/usr/bin/git.exe' || p === '/usr/bin/git.com'),
    ).toBeNull();
  });

  // ---- win32: the separator is `;`, entries are windows paths
  const W = 'C:\\Program Files\\Git\\cmd';
  it('M-5 win32 happy-path: `;` separated, finds C:\\...\\git.exe (the absolute path comes back with backslashes)', () => {
    const f = files(`${W}\\git.exe`);
    expect(resolveGit(`C:\\Windows;${W}`, 'win32', f.fn)).toBe(`${W}\\git.exe`);
  });

  it('M-5 win32: `git.com` is accepted when there is no git.exe; git.exe wins when both exist', () => {
    expect(resolveGit(W, 'win32', files(`${W}\\git.com`).fn)).toBe(`${W}\\git.com`);
    expect(resolveGit(W, 'win32', files(`${W}\\git.com`, `${W}\\git.exe`).fn)).toBe(
      `${W}\\git.exe`,
    );
  });

  it('M-5 win32: empty, `.`, `..`, relative (`bin`, `.\\bin`, `..\\x`), drive-relative (`C:bin`) and rooted-without-drive (`\\bin`) entries are skipped and never probed', () => {
    const f = files(
      'git.exe',
      '.\\git.exe',
      'bin\\git.exe',
      '..\\git.exe',
      '..\\x\\git.exe',
      '.\\bin\\git.exe',
      'C:bin\\git.exe',
      '\\bin\\git.exe',
      'git.com',
    );
    expect(resolveGit(`;.;..;bin;.\\bin;..\\x;C:bin;\\bin`, 'win32', f.fn)).toBeNull();
    for (const p of f.asked)
      expect(
        /^[A-Za-z]:\\/.test(p) || p.startsWith('\\\\'),
        `probed a non-absolute path: ${p}`,
      ).toBe(true);
  });

  it('M-5 win32 (the exact attack): a git.exe in the project folder is never chosen, whether the folder is `.`, empty, or relative; a later absolute entry is', () => {
    const project = 'C:\\Users\\me\\proj';
    const f = files(`${project}\\git.exe`, 'git.exe', '.\\git.exe', `${W}\\git.exe`);
    // the cwd of the child is the project: "." and "" point at it
    expect(resolveGit(`.;;${W}`, 'win32', f.fn)).toBe(`${W}\\git.exe`);
    for (const p of f.asked)
      expect(p.startsWith(project), `looked into the project folder: ${p}`).toBe(false);
    // and with nothing else on PATH there is no git at all
    expect(resolveGit('.;', 'win32', files('git.exe', '.\\git.exe').fn)).toBeNull();
  });
});

// ---------------------------------------------------------------- env level: apply.ts really uses the absolute path
describe.skipIf(SKIP)(
  'M-5 / A-M4.4-13 env level: apply never runs a `git` found through the child working directory',
  () => {
    /**
     * a fake `git` that leaves a marker file when it runs; `where` is relative to the project folder.
     * u19 (Windows): the product looks for git.exe there, so a junk git.exe is planted too. It can not run, so if it were picked
     * Apply could not make its branch: the `res.branch` checks catch that, where the marker can not.
     */
    async function plant(root: string, where: string, markers: string): Promise<void> {
      const p = join(root, where);
      await mkdir(join(p, '..'), { recursive: true });
      await writeFile(p, `#!/bin/sh\necho "$0 $@" >> "${fwd(markers)}/planted"\nexit 1\n`);
      await chmod(p, 0o755);
      if (IS_WINDOWS) await writeFile(`${p}.exe`, 'not a program\n');
    }
    const ran = async (markers: string): Promise<boolean> =>
      (await readdir(markers)).includes('planted');
    const withPath = async <T>(value: string, fn: () => Promise<T>): Promise<T> => {
      const old = process.env['PATH'];
      process.env['PATH'] = value;
      try {
        return await fn();
      } finally {
        if (old === undefined) delete process.env['PATH'];
        else process.env['PATH'] = old;
      }
    };
    const realDirs = (): string =>
      (process.env['PATH'] ?? '')
        .split(delimiter)
        .filter((d) => isAbsolute(d))
        .join(delimiter);

    it('M-5 an EMPTY PATH entry (= the cwd) with a planted `git` in the project folder: apply works with the real git and the planted one never runs', async () => {
      const r = await makeRepo();
      const markers = await tmp('atlas-mark-');
      await plant(r.root, 'git', markers);
      const res = await withPath(`${delimiter}${realDirs()}`, () =>
        applyAttempt(applyOpts(r) as never),
      );
      expect(res.branch).toBe('atlas/fix-1');
      expect(await ran(markers), 'the planted git ran').toBe(false);
    });

    it('M-5 a RELATIVE PATH entry (`bin`, `.`) with a planted `git` under it: never runs, apply still works', async () => {
      const r = await makeRepo();
      const markers = await tmp('atlas-mark-');
      await plant(r.root, 'bin/git', markers);
      await plant(r.root, 'git', markers);
      const res = await withPath(`bin${delimiter}.${delimiter}${realDirs()}`, () =>
        applyAttempt(applyOpts(r) as never),
      );
      expect(res.branch).toBe('atlas/fix-1');
      expect(await ran(markers), 'the planted git ran').toBe(false);
    });

    it('M-5 PATH holds ONLY relative/empty entries and a planted git: apply.noGit, the planted git never runs, nothing is written', async () => {
      const r = await makeRepo();
      const markers = await tmp('atlas-mark-');
      await plant(r.root, 'git', markers);
      await plant(r.root, 'bin/git', markers);
      const e = await withPath(`${delimiter}.${delimiter}bin`, () =>
        thrown(applyAttempt(applyOpts(r) as never)),
      );
      expect(e?.code).toBe('apply.noGit');
      expect(await ran(markers), 'the planted git ran').toBe(false);
      // u19 (Windows): a bare `git` with the project as cwd starts the planted git.exe there (Windows looks in the cwd before PATH; probe 2
      // showed it), which is exactly why the product calls git by an absolute path. The check below does the same.
      const branches = execFileSync(realGitPath(), ['branch', '--list', 'atlas/*'], { cwd: r.repo, encoding: 'utf8' });
      expect(branches.trim()).toBe('');
    });

    it('M-5 the git that runs is the one found by an ABSOLUTE entry: a logging wrapper in an absolute dir is called (by path), and PATH order is kept', async () => {
      const r = await makeRepo();
      const markers = await tmp('atlas-mark-');
      const dir = await tmp('atlas-wrap-');
      const real = realGitPath();
      // u19 (Windows): a script can not be git.exe, so the wrapper dir holds an empty git.exe and the GitDeps.execFile seam logs the path the
      // product picked, then runs the real git with the same arguments and options
      let deps: GitDeps = {};
      if (IS_WINDOWS) {
        await writeFile(join(dir, 'git.exe'), '');
        deps = {
          execFile: ((exe: string, args: string[], o: unknown, cb: never) => {
            appendFileSync(join(markers, 'abs'), `${exe}\n`);
            return execFile(real, args, o as never, cb);
          }) as unknown as GitDeps['execFile'],
        };
      } else {
        await writeFile(
          join(dir, 'git'),
          `#!/bin/sh\necho "$0" >> "${markers}/abs"\nexec "${real}" "$@"\n`,
        );
        await chmod(join(dir, 'git'), 0o755);
      }
      const res = await withPath(`${delimiter}bin${delimiter}${dir}${delimiter}${realDirs()}`, () =>
        applyAttempt(applyOpts(r) as never, deps),
      );
      expect(res.branch).toBe('atlas/fix-1');
      const lines = (await readFile(join(markers, 'abs'), 'utf8')).trim().split('\n');
      expect(lines.length).toBeGreaterThan(5);
      for (const l of lines)
        expect(l, 'git was not called by its absolute path').toBe(join(dir, IS_WINDOWS ? 'git.exe' : 'git'));
    });
  },
);
