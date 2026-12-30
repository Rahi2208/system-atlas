// M4.4a tests-first (tester): apply.ts `applyAttempt` (+ git.ts) against REAL git repos in temp folders. Linux, macOS and (u19) Windows; skipped (not failed) without git.
// RED ON PURPOSE: `../src/apply.ts` does not exist yet. Pinned readings: F-13 (path refusals = apply.special), F-21 (stale is checked before dirty),
// F-22 (apply.done is detected by the library: an existing atlas/fix-* commit with the same parent and the same tree; args[0] = the branch),
// F-23 (gitlink ancestor = apply.special), F-24 (every `D/F` or exists conflict on a ref moves to the next N; all 50 taken or any unusable = branchConflict),
// F-25 (the env of the fixer's git calls, see apply-hostile.test.ts), F-26 (mixedEol is judged on the working file).
import { chmod, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import {
  ALLOWED_NEW,
  API_FILE,
  BOM,
  API_V1,
  API_V1_DROP,
  API_V1_GUARD,
  GIT_SKIP_REASON,
  HAS_GIT,
  IS_WINDOWS,
  applyOpts,
  diffSnapshots,
  gitBuf,
  makeRepo,
  sha256,
  snapRepo,
  snapshot,
  thrown,
  tmp,
  useCleanGitEnv,
  windowsTimeouts,
} from './helpers.ts';
import type { Repo } from './helpers.ts';

const env = useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();
if (SKIP)
  console.warn(`[apply tests] SKIPPED: ${GIT_SKIP_REASON}`);
const ZERO40 = /^[0-9a-f]{40}$/;
const CRLF = (s: string): string => s.replace(/\n/g, '\r\n');

/** after a successful Apply: only objects and the new branch ref are new; every other byte of the repo is as before */
async function assertOnlyNew(
  r: Repo,
  before: Awaited<ReturnType<typeof snapRepo>>,
): Promise<string[]> {
  const after = await snapRepo(r.repo);
  const w = diffSnapshots(before.work, after.work);
  expect(w, 'working tree (files, modes, links)').toEqual({ added: [], removed: [], modified: [] });
  const g = diffSnapshots(before.git, after.git);
  expect(g.removed, '.git files removed').toEqual([]);
  expect(g.modified, '.git files modified (index, HEAD, config, hooks, other refs)').toEqual([]);
  for (const a of g.added) expect(ALLOWED_NEW(a), `unexpected new .git path ${a}`).toBe(true);
  return g.added;
}
async function assertUntouched(
  r: Repo,
  before: Awaited<ReturnType<typeof snapRepo>>,
  allowNew = false,
): Promise<void> {
  const after = await snapRepo(r.repo);
  expect(diffSnapshots(before.work, after.work)).toEqual({ added: [], removed: [], modified: [] });
  const g = diffSnapshots(before.git, after.git);
  expect(g.removed).toEqual([]);
  expect(g.modified).toEqual([]);
  if (allowNew)
    for (const a of g.added)
      expect(ALLOWED_NEW(a) && !a.startsWith('refs/heads/atlas'), a).toBe(true);
  else expect(g.added, 'a refusal writes NOTHING').toEqual([]);
}
const clean = (e: { message: string; args: unknown[] } | null, r: Repo): void => {
  // F4: git output is untrusted and never shown: a code, no stderr, no path
  expect(e!.message).not.toMatch(/fatal|error:|usage:|hint:|stderr|\.git\b|\/tmp\/|\/home\//i);
  expect(e!.message).not.toContain(r.repo);
  expect(JSON.stringify(e!.args)).not.toContain(r.repo);
};
async function refusal(
  r: Repo,
  code: string,
  over: Record<string, unknown> = {},
  allowNew = false,
): Promise<void> {
  const before = await snapRepo(r.repo);
  const e = await thrown(applyAttempt(applyOpts(r, over) as never));
  expect(e, `expected ${code}`).not.toBeNull();
  expect(e!.name).toBe('AtlasError');
  expect(e!.code).toBe(code);
  clean(e, r);
  await assertUntouched(r, before, allowNew);
  expect(await readdirSafe(env.box().tmpdir), 'the temp index is deleted').toEqual([]);
}
const readdirSafe = async (d: string): Promise<string[]> =>
  (await import('node:fs/promises')).readdir(d);

describe.skipIf(SKIP)('applyAttempt: happy path (D-F2: plumbing, no checkout)', () => {
  it('happy-path: creates atlas/fix-1 with exactly one changed file; working tree, index, HEAD, config, hooks are byte-identical', async () => {
    const r = await makeRepo({ hooks: { 'post-checkout': '#!/bin/sh\nexit 0\n' } });
    const headBefore = r.g('rev-parse', 'HEAD').trim();
    const branchBefore = r.g('symbolic-ref', '--short', 'HEAD').trim();
    const statusBefore = r.g('status', '--porcelain=v1', '-uall');
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(res.commit).toMatch(ZERO40);
    expect(res.identity).toBe('user');
    expect(Object.keys(res).sort()).toEqual(['branch', 'commit', 'identity']);
    const added = await assertOnlyNew(r, before);
    expect(added.some((a) => a === 'refs/heads/atlas/fix-1')).toBe(true);
    expect(r.g('rev-parse', 'refs/heads/atlas/fix-1').trim()).toBe(res.commit);
    expect(r.g('rev-parse', 'HEAD').trim()).toBe(headBefore);
    expect(r.g('symbolic-ref', '--short', 'HEAD').trim()).toBe(branchBefore);
    expect(r.g('status', '--porcelain=v1', '-uall')).toBe(statusBefore);
    // exactly one commit on top of HEAD, one changed file
    expect(r.g('rev-parse', `${res.commit}^`).trim()).toBe(headBefore);
    expect(r.g('rev-list', '--count', `${headBefore}..${res.commit}`).trim()).toBe('1');
    expect(r.g('diff-tree', '--no-commit-id', '--name-status', '-r', headBefore, res.commit)).toBe(
      `M\t${API_FILE}\n`,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(API_V1_GUARD);
    expect(await readFile(join(r.root, API_FILE), 'utf8')).toBe(API_V1); // the bug is still in the working tree
    expect(await readdirSafe(env.box().tmpdir), 'the temp index is deleted').toEqual([]);
  });

  it('the commit message is the fixed template: rule id, candidate id and file; no newText; one commit author = the user', async () => {
    const r = await makeRepo();
    const res = await applyAttempt(applyOpts(r) as never);
    const msg = r.g('log', '-1', '--format=%B', res.commit);
    expect(msg).toContain('no-json-on-204');
    expect(msg).toContain('guard-status');
    expect(msg).toContain(API_FILE);
    expect(msg).not.toContain('res.status');
    expect(msg.length).toBeLessThan(600);
    expect(r.g('log', '-1', '--format=%an <%ae>|%cn <%ce>', res.commit).trim()).toBe(
      'Test User <test@example.test>|Test User <test@example.test>',
    );
  });

  it('E209 fix-2 when fix-1 exists (a different change); fix-3 after that', async () => {
    const r = await makeRepo();
    const a = await applyAttempt(applyOpts(r) as never);
    const before = await snapRepo(r.repo);
    const b = await applyAttempt(
      applyOpts(r, { newText: API_V1_DROP, candidateId: 'drop-json' }) as never,
    );
    expect(a.branch).toBe('atlas/fix-1');
    expect(b.branch).toBe('atlas/fix-2');
    expect(r.g('cat-file', 'blob', `atlas/fix-2:${API_FILE}`)).toBe(API_V1_DROP);
    expect(r.g('cat-file', 'blob', `atlas/fix-1:${API_FILE}`)).toBe(API_V1_GUARD);
    await assertOnlyNew(r, before);
    const c = await applyAttempt(
      applyOpts(r, {
        newText: API_V1_DROP.replace('return null;', 'return undefined;'),
        candidateId: 'drop-json',
      }) as never,
    );
    expect(c.branch).toBe('atlas/fix-3');
  });

  it('E209 a gap is filled: fix-1 deleted, fix-2 exists => the smallest free N (1)', async () => {
    const r = await makeRepo();
    r.g('branch', 'atlas/fix-2');
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-1');
  });

  it('E209 49 branches exist => fix-50 is made; all 50 exist => apply.branchConflict', async () => {
    const r = await makeRepo();
    for (let i = 1; i <= 49; i++) r.g('branch', `atlas/fix-${i}`);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-50');
    await refusal(
      r,
      'apply.branchConflict',
      { newText: API_V1_DROP, candidateId: 'drop-json' },
      true,
    );
  }, 60_000);

  it('E209 the project folder is a SUBFOLDER of the repo (the prefix is handled); the commit changes <sub>/<file>', async () => {
    const r = await makeRepo({
      sub: 'apps/web',
      files: { [API_FILE]: API_V1, 'package.json': '{}\n', '../../README.md': 'top\n' },
    });
    expect(r.root).not.toBe(r.repo);
    const headBefore = r.g('rev-parse', 'HEAD').trim();
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(r.g('diff-tree', '--no-commit-id', '--name-status', '-r', headBefore, res.commit)).toBe(
      `M\tapps/web/${API_FILE}\n`,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:apps/web/${API_FILE}`)).toBe(API_V1_GUARD);
    await assertOnlyNew(r, before);
  });

  it('E209 detached HEAD: works, HEAD stays detached at the same commit, the new branch has HEAD as parent', async () => {
    const r = await makeRepo();
    const head = r.g('rev-parse', 'HEAD').trim();
    r.g('checkout', '-q', '--detach');
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(r.g('rev-parse', `${res.commit}^`).trim()).toBe(head);
    expect(r.g('rev-parse', 'HEAD').trim()).toBe(head);
    expect(() => r.g('symbolic-ref', '-q', 'HEAD')).toThrow();
    await assertOnlyNew(r, before);
  });

  it('E209 a dirty tree in OTHER files is allowed and stays exactly as it is (modified, staged, untracked, deleted)', async () => {
    const r = await makeRepo({
      files: {
        [API_FILE]: API_V1,
        'other.js': 'a\n',
        'keep.js': 'k\n',
        'gone.js': 'g\n',
        'package.json': '{}\n',
      },
    });
    await writeFile(join(r.root, 'other.js'), 'changed\n');
    await writeFile(join(r.root, 'keep.js'), 'staged\n');
    r.g('add', 'keep.js');
    await writeFile(join(r.root, 'new-untracked.js'), 'u\n');
    await rm(join(r.root, 'gone.js'));
    const statusBefore = r.g('status', '--porcelain=v1', '-uall');
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never);
    await assertOnlyNew(r, before);
    expect(r.g('status', '--porcelain=v1', '-uall')).toBe(statusBefore);
    expect(
      r.g('diff-tree', '--no-commit-id', '--name-only', '-r', `${res.commit}^`, res.commit),
    ).toBe(`${API_FILE}\n`); // the staged keep.js is NOT in the commit
  });

  it('E209 a git worktree checkout (`.git` is a FILE) works; the branch lands in the shared repo', async () => {
    const r = await makeRepo();
    const holder = await tmp('atlas-wt-');
    const wt = join(holder, 'wt');
    r.g('worktree', 'add', '-q', wt, '-b', 'feature');
    const res = await applyAttempt({ ...applyOpts(r), rootAbs: wt } as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(r.g('rev-parse', 'refs/heads/atlas/fix-1').trim()).toBe(res.commit);
    expect(await readFile(join(wt, API_FILE), 'utf8')).toBe(API_V1);
  });

  it('keeps the executable bit (mode 100755) of the file', async () => {
    const r = await makeRepo({ exec: [API_FILE] });
    expect(r.g('ls-tree', 'HEAD', '--', API_FILE)).toMatch(/^100755 blob /);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(r.g('ls-tree', res.commit, '--', API_FILE)).toMatch(/^100755 blob /);
  });

  it('E212 file names with spaces, Unicode, a bidi mark, a leading dash and a long name', async () => {
    const names = [
      'sp ace/é 日本.js',
      '-dash.js',
      'a/-b.js',
      `${'n'.repeat(200)}.js`,
      'bidi‮name.js',
    ];
    const files: Record<string, string> = { 'package.json': '{}\n' };
    for (const n of names) files[n] = API_V1;
    // u19 (Windows): the 203-character name inside the temp folder is past MAX_PATH (260); git on Windows reaches such a file only with
    // core.longpaths=true, which a Windows user with such a file has set. Apply keeps the repo's own config, so it is set in the repo here.
    const r = await makeRepo({ files, ...(IS_WINDOWS ? { config: { 'core.longpaths': 'true' } } : {}) });
    for (const n of names) {
      const res = await applyAttempt(applyOpts(r, { file: n, newText: API_V1_GUARD }) as never);
      expect(res.branch.startsWith('atlas/fix-'), n).toBe(true);
      expect(r.g('-c', 'core.quotepath=false', 'cat-file', 'blob', `${res.commit}:${n}`), n).toBe(
        API_V1_GUARD,
      );
      // the commit message must not carry the bidi/control text raw
      expect(r.g('log', '-1', '--format=%B', res.commit)).not.toContain('\u202E');
    }
  }, 60_000);

  it('E213 a file of exactly 1 MB works', async () => {
    const big = `// ${'x'.repeat(1024 * 1024 - 4)}\n`;
    expect(Buffer.byteLength(big)).toBe(1024 * 1024);
    const r = await makeRepo({ files: { 'big.js': big, 'package.json': '{}\n' } });
    const res = await applyAttempt(
      applyOpts(r, {
        file: 'big.js',
        newText: big.replace('x', 'y'),
        baseSha256: sha256(big),
      }) as never,
    );
    expect(r.g('cat-file', '-s', `${res.commit}:big.js`).trim()).toBe(String(1024 * 1024));
  });
});

describe.skipIf(SKIP)('applyAttempt: identity, gpg, EOL', () => {
  it('E209 no user.name: the fallback identity `System Atlas <system-atlas@localhost.invalid>` for author AND committer, identity: "fallback"', async () => {
    const r = await makeRepo({ identity: false });
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.identity).toBe('fallback');
    expect(r.g('log', '-1', '--format=%an <%ae>|%cn <%ce>', res.commit).trim()).toBe(
      'System Atlas <system-atlas@localhost.invalid>|System Atlas <system-atlas@localhost.invalid>',
    );
  });
  it('only user.name (no email) is NOT enough: fallback', async () => {
    const r = await makeRepo({ identity: false, config: { 'user.name': 'Only Name' } });
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.identity).toBe('fallback');
    expect(r.g('log', '-1', '--format=%an', res.commit).trim()).toBe('System Atlas');
  });
  it('a global ~/.gitconfig identity counts as the user (the user config is NOT disabled)', async () => {
    const r = await makeRepo({ identity: false });
    const cfg = join(env.box().home, '.gitconfig');
    await writeFile(cfg, '[user]\n\tname = Global Gina\n\temail = gina@example.test\n');
    try {
      const res = await applyAttempt(applyOpts(r) as never);
      expect(res.identity).toBe('user');
      expect(r.g('log', '-1', '--format=%an <%ae>', res.commit).trim()).toBe(
        'Global Gina <gina@example.test>',
      );
    } finally {
      await unlink(cfg);
    }
  });
  it('E209 commit.gpgsign=true (and a gpg program that does not exist) does not break it; the commit is unsigned', async () => {
    const r = await makeRepo({
      config: {
        'commit.gpgsign': 'true',
        'gpg.program': '/nonexistent/gpg',
        'tag.gpgsign': 'true',
      },
    });
    const res = await applyAttempt(applyOpts(r) as never);
    expect(r.g('cat-file', 'commit', res.commit)).not.toContain('gpgsig');
  });
  it('E209 core.autocrlf=true: CRLF working file + LF blob: the new blob is LF, the working file stays CRLF, no dirty refusal', async () => {
    const r = await makeRepo({
      files: { [API_FILE]: CRLF(API_V1), 'package.json': '{}\n' },
      config: { 'core.autocrlf': 'true' },
    });
    expect(r.g('cat-file', 'blob', `HEAD:${API_FILE}`)).toBe(API_V1); // setup check: the blob is LF
    expect((await readFile(join(r.root, API_FILE))).toString()).toBe(CRLF(API_V1));
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(
      applyOpts(r, { newText: CRLF(API_V1_GUARD), baseSha256: sha256(CRLF(API_V1)) }) as never,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(API_V1_GUARD);
    await assertOnlyNew(r, before);
  });
  it('E209 .gitattributes `* text eol=crlf` with an LF blob and a CRLF working file works the same', async () => {
    const r = await makeRepo({
      files: {
        '.gitattributes': '*.js text eol=crlf\n',
        [API_FILE]: CRLF(API_V1),
        'package.json': '{}\n',
      },
    });
    expect(r.g('cat-file', 'blob', `HEAD:${API_FILE}`)).toBe(API_V1);
    const res = await applyAttempt(
      applyOpts(r, { newText: CRLF(API_V1_GUARD), baseSha256: sha256(CRLF(API_V1)) }) as never,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(API_V1_GUARD);
  });
  it('a CRLF blob (committed as CRLF, no autocrlf) gets a CRLF blob back', async () => {
    const r = await makeRepo({ files: { [API_FILE]: CRLF(API_V1), 'package.json': '{}\n' } });
    expect(r.g('cat-file', 'blob', `HEAD:${API_FILE}`)).toBe(CRLF(API_V1));
    const res = await applyAttempt(
      applyOpts(r, { newText: CRLF(API_V1_GUARD), baseSha256: sha256(CRLF(API_V1)) }) as never,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(CRLF(API_V1_GUARD));
  });
  it('the new blob is written as it is: .gitattributes `ident`/`filter` expansions and BOM are not touched (hash-object --no-filters)', async () => {
    const withBom = BOM + API_V1;
    const r = await makeRepo({
      files: { '.gitattributes': '*.js ident\n', [API_FILE]: withBom, 'package.json': '{}\n' },
    });
    const res = await applyAttempt(
      applyOpts(r, { newText: BOM + API_V1_GUARD, baseSha256: sha256(withBom) }) as never,
    );
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(BOM + API_V1_GUARD);
  });
  it('F-26 mixedEol: the working file mixes LF and CRLF => apply.mixedEol, nothing written', async () => {
    const mixed =
      'export async function f() {\r\n  const res = await fetch("/a");\n  return res.json();\r\n}\r\n';
    const r = await makeRepo({ files: { [API_FILE]: mixed, 'package.json': '{}\n' } });
    await refusal(r, 'apply.mixedEol', {
      newText: mixed.replace('  return', '  if (res.status === 204) return null;\n  return'),
      baseSha256: sha256(mixed),
    });
  });
});

describe.skipIf(SKIP)('applyAttempt: refusals (nothing is written)', () => {
  it('apply.noGit: a folder that is not in a work tree', async () => {
    const dir = await tmp('atlas-nogit-');
    await mkdir(join(dir, 'client', 'src'), { recursive: true });
    await writeFile(join(dir, API_FILE), API_V1);
    const e = await thrown(
      applyAttempt({ ...applyOpts({ root: dir } as Repo), rootAbs: dir } as never),
    );
    expect(e?.code).toBe('apply.noGit');
    expect(e?.message).not.toMatch(/fatal|not a git repository/i);
    expect(await readFile(join(dir, API_FILE), 'utf8')).toBe(API_V1);
    expect((await snapshot(dir)).has('.git')).toBe(false); // nothing like `git init` ran
  });
  it('apply.noGit: git is not installed (PATH has no git)', async () => {
    const r = await makeRepo();
    const empty = await tmp('atlas-nopath-');
    const old = process.env['PATH'];
    process.env['PATH'] = empty;
    try {
      const e = await thrown(applyAttempt(applyOpts(r) as never));
      expect(e?.code).toBe('apply.noGit');
    } finally {
      process.env['PATH'] = old;
    }
  });
  it('apply.noGit: a BARE repository (no work tree)', async () => {
    const holder = await tmp('atlas-bare-');
    const bare = join(holder, 'b.git');
    await mkdir(bare);
    gitBuf(bare, ['init', '-q', '--bare']);
    await mkdir(join(bare, 'client', 'src'), { recursive: true });
    await writeFile(join(bare, API_FILE), API_V1);
    const e = await thrown(
      applyAttempt({
        rootAbs: bare,
        file: API_FILE,
        newText: API_V1_GUARD,
        baseSha256: sha256(API_V1),
        candidateId: 'guard-status',
        ruleId: 'no-json-on-204',
      } as never),
    );
    expect(e?.code).toBe('apply.noGit');
  });
  it('apply.noCommit: an unborn HEAD (git init, no commit)', async () => {
    const r = await makeRepo({ commit: false });
    await refusal(r, 'apply.noCommit');
  });
  it('apply.untracked: the file exists but is not in HEAD (never added, or only staged)', async () => {
    const r = await makeRepo({ files: { 'package.json': '{}\n' } });
    await mkdir(join(r.root, 'client', 'src'), { recursive: true });
    await writeFile(join(r.root, API_FILE), API_V1);
    await refusal(r, 'apply.untracked');
    r.g('add', API_FILE); // staged, still not in HEAD
    await refusal(r, 'apply.untracked');
  });
  it('apply.special: the file is a symlink (also a tracked one)', async () => {
    const r = await makeRepo({ files: { 'real.js': API_V1, 'package.json': '{}\n' } });
    await symlink('real.js', join(r.root, 'link.js'));
    r.g('add', 'link.js');
    r.g('commit', '-q', '--no-verify', '-m', 'link');
    expect(r.g('ls-tree', 'HEAD', '--', 'link.js')).toMatch(/^120000 /);
    await refusal(r, 'apply.special', { file: 'link.js' });
  });
  it('apply.special: the file is a gitlink (submodule entry)', async () => {
    const r = await makeRepo();
    r.g('update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor.js`);
    r.g('commit', '-q', '--no-verify', '-m', 'gitlink');
    await mkdir(join(r.root, 'vendor.js'));
    await refusal(r, 'apply.special', { file: 'vendor.js' });
  });
  it('F-23 apply.special: the file is INSIDE a submodule (an ancestor is a gitlink)', async () => {
    const r = await makeRepo();
    r.g('update-index', '--add', '--cacheinfo', `160000,${'b'.repeat(40)},lib`);
    r.g('commit', '-q', '--no-verify', '-m', 'gitlink');
    await mkdir(join(r.root, 'lib'));
    await writeFile(join(r.root, 'lib', 'x.js'), API_V1);
    await refusal(r, 'apply.special', { file: 'lib/x.js' });
  });
  it('F-13 apply.special: a path that leaves the repo / breaks F1 (.., absolute, backslash, NUL, .git, node_modules, extension, symlinked dir)', async () => {
    const r = await makeRepo();
    const outside = await tmp('atlas-outside-');
    await writeFile(join(outside, 'x.js'), API_V1);
    await symlink(outside, join(r.root, 'out'));
    for (const file of [
      '../x.js',
      '/etc/passwd',
      'client\\src\\api.js',
      'client/src/api.js\u0000',
      '.git/config',
      '.git/hooks/pre-commit.js',
      'node_modules/x.js',
      'package.json',
      'out/x.js',
    ]) {
      await refusal(r, 'apply.special', { file });
    }
  });
  it('apply.special: a file bigger than 1 MB', async () => {
    const big = `// ${'x'.repeat(1024 * 1024)}\n`;
    const r = await makeRepo({ files: { 'big.js': big, 'package.json': '{}\n' } });
    await refusal(r, 'apply.special', {
      file: 'big.js',
      newText: big + 'y',
      baseSha256: sha256(big),
    });
  });
  it('F-21 apply.stale: the working file no longer matches the bytes that were verified (changed after verification), checked BEFORE dirty', async () => {
    const r = await makeRepo();
    await writeFile(join(r.root, API_FILE), API_V1 + '// edited after verify\n'); // E208: dirty AND not the verified bytes
    await refusal(r, 'apply.stale');
  });
  it('apply.stale: the working file equals HEAD but baseSha256 is another hash', async () => {
    const r = await makeRepo();
    await refusal(r, 'apply.stale', { baseSha256: sha256('something else') });
    await refusal(r, 'apply.stale', { baseSha256: 'x' });
    await refusal(r, 'apply.stale', { baseSha256: '' });
  });
  it('apply.dirty: the verified bytes WERE the dirty file (baseSha256 matches the working file) but it differs from the HEAD blob', async () => {
    const r = await makeRepo();
    const edited = API_V1.replace("method: 'DELETE'", "method: 'DELETE', cache: 'no-store'");
    await writeFile(join(r.root, API_FILE), edited);
    await refusal(r, 'apply.dirty', {
      baseSha256: sha256(edited),
      newText: edited.replace(
        '  return res',
        '  if (res.status === 204) return null;\n  return res',
      ),
    });
  });
  it('apply.dirty is judged after EOL normalisation: CRLF working vs LF blob (autocrlf) is NOT dirty (see the autocrlf test), a real edit is', async () => {
    const r = await makeRepo({
      files: { [API_FILE]: CRLF(API_V1), 'package.json': '{}\n' },
      config: { 'core.autocrlf': 'true' },
    });
    const edited = CRLF(API_V1).replace("'DELETE'", "'PATCH'");
    await writeFile(join(r.root, API_FILE), edited);
    await refusal(r, 'apply.dirty', { baseSha256: sha256(edited), newText: edited });
  });
  it('apply.branchConflict: a branch called `atlas` exists (atlas/fix-1 cannot be created)', async () => {
    const r = await makeRepo();
    r.g('branch', 'atlas');
    await refusal(r, 'apply.branchConflict', {}, true);
    expect(r.g('branch', '--list', 'atlas/*')).toBe('');
  });
  it('F-24 apply.branchConflict: a ref `atlas/fix-1/x` blocks atlas/fix-1 (D/F conflict); the next N is used if it is free', async () => {
    const r = await makeRepo();
    r.g('branch', 'atlas/fix-1/x');
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-2');
  });
  it('apply.git: the repo is damaged (the HEAD tree object is gone): a code, never git stderr', async () => {
    const r = await makeRepo();
    const tree = r.g('rev-parse', 'HEAD^{tree}').trim();
    await unlink(join(r.repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
    await refusal(r, 'apply.git', {}, true);
  });
  it('F-22 apply.done: the same attempt twice => the second is refused with the existing branch in args[0]; still ONE branch', async () => {
    const r = await makeRepo();
    const first = await applyAttempt(applyOpts(r) as never);
    const before = await snapRepo(r.repo);
    const e = await thrown(applyAttempt(applyOpts(r) as never));
    expect(e?.code).toBe('apply.done');
    expect(e?.args).toEqual([first.branch]);
    clean(e, r);
    await assertUntouched(r, before);
    expect(r.g('branch', '--list', 'atlas/*').trim()).toBe(first.branch);
  });
  it('F-22: the same text but a MOVED HEAD is a new attempt (fix-2), not `done`', async () => {
    const r = await makeRepo();
    await applyAttempt(applyOpts(r) as never);
    await writeFile(join(r.root, 'package.json'), '{"name":"y"}\n');
    r.g('add', 'package.json');
    r.g('commit', '-q', '--no-verify', '-m', 'move');
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-2');
  });
  it('E210 two Apply requests at once are serialised: two different attempts => fix-1 and fix-2; the same attempt twice => one ok, one apply.done', async () => {
    const r = await makeRepo();
    const [a, b] = await Promise.all([
      applyAttempt(applyOpts(r) as never),
      applyAttempt(applyOpts(r, { newText: API_V1_DROP, candidateId: 'drop-json' }) as never),
    ]);
    expect([a.branch, b.branch].sort()).toEqual(['atlas/fix-1', 'atlas/fix-2']);
    const r2 = await makeRepo();
    const out = await Promise.allSettled([
      applyAttempt(applyOpts(r2) as never),
      applyAttempt(applyOpts(r2) as never),
    ]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const bad = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect((bad.reason as { code: string }).code).toBe('apply.done');
    expect(r2.g('branch', '--list', 'atlas/*').trim().split('\n')).toHaveLength(1);
  });
  // u19 (reviewer r2 B1): this needs root (chown to another user). It used to `return` early and count as passed everywhere else, Windows
  // included; now it is a visible skip there.
  const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
  it.runIf(IS_ROOT)('E209 a repo owned by ANOTHER user (safe.directory): refused, and the fixer does not switch the check off (root only)', async () => {
    const r = await makeRepo();
    const { execFileSync } = await import('node:child_process');
    execFileSync('chown', ['-R', '65534:65534', r.repo]);
    await chmod(r.repo, 0o755);
    const before = await snapRepo(r.repo);
    const e = await thrown(applyAttempt(applyOpts(r) as never));
    expect(['apply.noGit', 'apply.git']).toContain(e?.code);
    await assertUntouched(r, before);
  });
  afterEach(async () => {
    expect(await readdirSafe(env.box().tmpdir), 'no temp index is left behind').toEqual([]);
  });
});
