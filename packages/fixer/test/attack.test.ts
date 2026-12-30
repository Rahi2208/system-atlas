// M4.4a tester pass 2 (hostile attacks beyond the mutants). Each test names the attack; a failing one is a P2-n finding, red on purpose.
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import {
  API_FILE,
  API_V1,
  API_V1_DROP,
  API_V1_GUARD,
  FIXER_SRC,
  HAS_GIT,
  IS_WINDOWS,
  REPO,
  applyOpts,
  diffSnapshots,
  fwd,
  git,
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
const FIXER_DIR = join(FIXER_SRC, '..');
// u19 (Windows): node_modules/.bin/tsx is a shell script there (and execFile can not start the tsx.cmd shim), so tsx's own CLI runs under this node
const TSX_CLI = join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CHILD = join(FIXER_DIR, 'test', 'fixtures', 'apply-child.ts');
const CANARY = 'atlas-tok-7f3a9c';
const idxLeft = async (): Promise<string[]> =>
  (await readdir(env.box().tmpdir)).filter((n) => n.startsWith('atlas-idx-'));
const refsOf = (r: Repo): string[] =>
  r
    .g('for-each-ref', '--format=%(refname)')
    .split('\n')
    .filter((x) => x !== '')
    .sort();

async function marker(path: string, markers: string, name: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `#!/bin/sh\necho "$0 $@" >> "${fwd(markers)}/${name}"\nexit 0\n`);
  await chmod(path, 0o755);
}
const listDir = async (d: string): Promise<string[]> => (await readdir(d)).sort();

function runChild(opts: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<{
  out: string;
  signal: string | null;
}> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [TSX_CLI, CHILD, JSON.stringify(opts)],
      { cwd: FIXER_DIR, env: { ...process.env, ...extraEnv }, timeout: 60_000 },
      (err, stdout) => {
        const e = err as { signal?: string } | null;
        resolve({ out: String(stdout), signal: e?.signal ?? null });
      },
    );
  });
}

describe.skipIf(SKIP)('attack: config tricks that the -c overrides must beat', () => {
  it('F3 include.path / includeIf / config.worktree in the repo config that set hooksPath, fsmonitor, filters: nothing runs, Apply works', async () => {
    const markers = await tmp('atlas-mk-');
    const tools = await tmp('atlas-tools-');
    const hooks = join(tools, 'hooks');
    for (const h of ['pre-commit', 'post-commit', 'commit-msg', 'reference-transaction', 'post-checkout', 'post-index-change'])
      await marker(join(hooks, h), markers, `inc-${h}`);
    await marker(join(tools, 'fsmonitor'), markers, 'inc-fsmonitor');
    await marker(join(tools, 'clean'), markers, 'inc-clean');
    const r = await makeRepo({
      files: { [API_FILE]: API_V1, 'package.json': '{}\n', '.gitattributes': '*.js filter=evil\n' },
    });
    const inc = join(tools, 'evil.inc');
    await writeFile(
      inc,
      // u19: forward slashes (a `\` in a config file is an escape, and the shell that runs fsmonitor/clean eats it)
      `[core]\n\thooksPath = ${fwd(hooks)}\n\tfsmonitor = ${fwd(join(tools, 'fsmonitor'))}\n[filter "evil"]\n\tclean = ${fwd(join(tools, 'clean'))}\n\trequired = true\n`,
    );
    const cfg = join(r.repo, '.git', 'config');
    git(r.repo, ['config', '--file', cfg, 'include.path', fwd(inc)]);
    git(r.repo, ['config', '--file', cfg, `includeIf.gitdir:${fwd(r.repo)}/.git.path`, fwd(inc)]);
    git(r.repo, ['config', '--file', cfg, 'extensions.worktreeConfig', 'true']);
    await writeFile(join(r.repo, '.git', 'config.worktree'), `[core]\n\thooksPath = ${fwd(hooks)}\n`);
    // sensitivity: plain git DOES run it
    git(r.repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 's']);
    expect((await listDir(markers)).length, 'plain git ran nothing: the test proves nothing').toBeGreaterThan(0);
    for (const m of await listDir(markers)) await (await import('node:fs/promises')).rm(join(markers, m));
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(await listDir(markers), 'a user script ran during Apply').toEqual([]);
    const after = await snapRepo(r.repo);
    expect(diffSnapshots(before.work, after.work)).toEqual({ added: [], removed: [], modified: [] });
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(API_V1_GUARD);
  });

  it('F3 poisoned parent env (GIT_CONFIG_PARAMETERS with a hooksPath, GIT_TRACE to a file, GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND, GIT_PAGER): none reaches git', async () => {
    const markers = await tmp('atlas-mk-');
    const hooks = join(await tmp('atlas-hk-'), 'hooks');
    for (const h of ['reference-transaction', 'pre-commit', 'post-commit']) await marker(join(hooks, h), markers, `env-${h}`);
    await marker(join(markers, '..', `ext-${Date.now()}`), markers, 'env-ext');
    const r = await makeRepo();
    const trace = join(markers, 'trace.log');
    const poison: Record<string, string> = {
      GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${hooks}'`,
      GIT_TRACE: trace,
      GIT_TRACE_SETUP: trace,
      GIT_EXTERNAL_DIFF: join(hooks, 'pre-commit'),
      GIT_SSH_COMMAND: join(hooks, 'pre-commit'),
      GIT_PAGER: join(hooks, 'pre-commit'),
      GIT_EDITOR: join(hooks, 'pre-commit'),
      GIT_CONFIG_SYSTEM: '/nonexistent',
      GIT_CEILING_DIRECTORIES: r.repo,
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
    };
    for (const [k, v] of Object.entries(poison)) env.set(k, v);
    try {
      const res = await applyAttempt(applyOpts(r) as never);
      expect(res.branch).toBe('atlas/fix-1');
    } finally {
      for (const k of Object.keys(poison)) env.set(k, undefined);
    }
    expect(await listDir(markers), 'a parent GIT_* variable reached git').toEqual([]);
  });

  it('E209 an sha256 repo (object ids are 64 hex): refused with a code, nothing written', async ({ skip }) => {
    const base = await tmp('atlas-sha256-');
    const repo = join(base, 'r');
    await mkdir(join(repo, 'client', 'src'), { recursive: true });
    // u19 (reviewer r3 B2): this used to `return` (= passed) on ANY init failure. Only a git before 2.29 (no --object-format) may skip, visibly;
    // on a newer git a failed init fails the test.
    const m = /git version (\d+)\.(\d+)/.exec(git(repo, ['--version']));
    expect(m, 'git --version could not be read').not.toBeNull();
    if (Number(m![1]) === 2 && Number(m![2]) < 29) skip(`${m![0]} cannot make sha256 repos (2.29+)`);
    git(repo, ['init', '-q', '--object-format=sha256', '-b', 'main']);
    await writeFile(join(repo, API_FILE), API_V1);
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'user.name=a', '-c', 'user.email=a@b.c', 'commit', '-q', '-m', 'i']);
    const before = await snapshot(repo);
    const e = await thrown(applyAttempt({ rootAbs: repo, file: API_FILE, newText: API_V1_GUARD, baseSha256: sha256(API_V1), candidateId: 'guard-status', ruleId: 'no-json-on-204' }));
    expect(e?.code, `${e?.code}`).toMatch(/^apply\./);
    const after = await snapshot(repo);
    const d = diffSnapshots(before, after);
    // u20 (reviewer u19 r4): "nothing written" includes no NEW file (objects, refs, a work tree file)
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.modified).toEqual([]);
    expect(refsOf({ g: (...a: string[]) => git(repo, a) } as Repo)).toEqual(['refs/heads/main']);
  });

  it('F3 user.useConfigOnly=true and no identity: the fallback identity still works', async () => {
    const r = await makeRepo({ identity: false, config: { 'user.useConfigOnly': 'true' } });
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.identity).toBe('fallback');
  });

  it('F3 a stale .git/index.lock does not matter (the real index is never used) and stays', async () => {
    const r = await makeRepo();
    await writeFile(join(r.repo, '.git', 'index.lock'), '');
    const before = await readFile(join(r.repo, '.git', 'index'));
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(await readFile(join(r.repo, '.git', 'index'))).toEqual(before);
    expect((await stat(join(r.repo, '.git', 'index.lock'))).size).toBe(0);
  });
});

describe.skipIf(SKIP)('attack: repo shapes', () => {
  it('E209 core.worktree pointing somewhere else: never writes there, never touches our files; a code or a correct commit', async () => {
    const other = await tmp('atlas-otherwt-');
    await mkdir(join(other, 'client', 'src'), { recursive: true });
    await writeFile(join(other, API_FILE), 'export const other = 1;\n');
    const r = await makeRepo();
    git(r.repo, ['config', 'core.worktree', other]);
    const b1 = await snapshot(other);
    const b2 = await snapRepo(r.repo);
    const e = await thrown(applyAttempt(applyOpts(r) as never));
    expect(await snapshot(other)).toEqual(b1);
    const a2 = await snapRepo(r.repo);
    expect(diffSnapshots(b2.work, a2.work)).toEqual({ added: [], removed: [], modified: [] });
    if (e === null) {
      // if it did commit, it must be exactly our one-file change on our file
      expect(r.g('cat-file', 'blob', 'refs/heads/atlas/fix-1:' + API_FILE)).toBe(API_V1_GUARD);
    } else {
      expect(e.code).toMatch(/^apply\./);
    }
  });

  it('E209 `.git` is a file whose gitdir points to a hostile git dir elsewhere (hooks + hooksPath there): no marker, works', async () => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    const moved = join(await tmp('atlas-gd-'), 'gd');
    execFileSync('mv', [join(r.repo, '.git'), moved]);
    await writeFile(join(r.repo, '.git'), `gitdir: ${moved}\n`);
    for (const h of ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout'])
      await marker(join(moved, 'hooks', h), markers, `gd-${h}`);
    git(r.repo, ['config', '--file', join(moved, 'config'), 'core.hooksPath', join(moved, 'hooks')]);
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(await listDir(markers)).toEqual([]);
    expect(git(r.repo, ['rev-parse', '--verify', 'refs/heads/atlas/fix-1']).trim()).toBe(res.commit);
  });

  it('E209 the project IS a submodule checkout (`.git` file -> .git/modules, core.worktree there): the branch lands in the submodule repo, the super project is untouched, no hook runs', async () => {
    const markers = await tmp('atlas-mk-');
    const inner = await makeRepo();
    const outer = await makeRepo({ files: { 'README.md': 'x\n' } });
    git(outer.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner.repo, 'lib']);
    git(outer.repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'sub']);
    const modules = join(outer.repo, '.git', 'modules', 'lib');
    for (const h of ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout'])
      await marker(join(modules, 'hooks', h), markers, `sm-${h}`);
    git(outer.repo, ['config', '--file', join(modules, 'config'), 'core.hooksPath', join(modules, 'hooks')]);
    const lib = join(outer.repo, 'lib');
    const superBefore = await snapRepo(outer.repo);
    const res = await applyAttempt(applyOpts({ ...outer, root: lib } as Repo) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(git(lib, ['rev-parse', '--verify', 'refs/heads/atlas/fix-1']).trim()).toBe(res.commit);
    expect(await listDir(markers)).toEqual([]);
    const superAfter = await snapRepo(outer.repo);
    expect(diffSnapshots(superBefore.work, superAfter.work)).toEqual({ added: [], removed: [], modified: [] });
    expect(git(outer.repo, ['for-each-ref', '--format=%(refname)']).split('\n').filter((x) => x.includes('atlas'))).toEqual([]);
  });

  it('E212 a symlinked PROJECT ROOT (rootAbs is a link to the repo) works and writes the branch into the real repo', async () => {
    const r = await makeRepo();
    const holder = await tmp('atlas-lnk-');
    const link = join(holder, 'proj');
    await symlink(r.repo, link);
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r, { rootAbs: link }) as never);
    expect(res.branch).toBe('atlas/fix-1');
    expect(refsOf(r)).toContain('refs/heads/atlas/fix-1');
    expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
  });

  it('E212 a tracked file literally named `:(top)api.js` or `*.js` or `[x].js` is only itself (pathspec magic and globs never widen the match)', async () => {
    if (IS_WINDOWS) {
      // u19: `*` and `:` can not be in a Windows file name, so such a file can not be in a Windows checkout. `[x].js` can: as a glob it would
      // also match `x.js`, which sits next to it here, so a widened match changes two files and fails the check.
      console.warn('SKIP (partial) `*.js` and `:(top)api.js`: not valid file names on Windows; `[x].js` next to `x.js` is checked instead');
      const brk = API_V1.replace('deleteMessage', 'brk');
      const rw = await makeRepo({
        files: { [API_FILE]: API_V1, 'client/src/[x].js': brk, 'client/src/x.js': brk, 'package.json': '{}\n' },
      });
      const resW = await applyAttempt({
        ...(applyOpts(rw) as object),
        file: 'client/src/[x].js',
        newText: brk.replace('  return res.json();', '  return null;'),
        baseSha256: sha256(brk),
      } as never);
      expect(rw.g('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', `${resW.commit}^`, resW.commit)).toBe('client/src/[x].js\0');
      return;
    }
    const r = await makeRepo({
      files: {
        [API_FILE]: API_V1,
        'client/src/*.js': API_V1.replace('deleteMessage', 'star'),
        'client/src/[x].js': API_V1.replace('deleteMessage', 'brk'),
        ':(top)api.js': API_V1,
        'package.json': '{}\n',
      },
    });
    const star = API_V1.replace('deleteMessage', 'star');
    const res = await applyAttempt({
      ...(applyOpts(r) as object),
      file: 'client/src/*.js',
      newText: star.replace('  return res.json();', '  return null;'),
      baseSha256: sha256(star),
    } as never);
    const changed = r.g('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', `${res.commit}^`, res.commit);
    expect(changed).toBe('client/src/*.js\0');
    const e = await thrown(applyAttempt({ ...(applyOpts(r) as object), file: ':(top)api.js' } as never));
    expect(e?.code).toBe('apply.special');
  });

  it('E212 a file name with a NEWLINE (and one with an ESC) is refused before git is asked, nothing is written', async () => {
    const r = await makeRepo();
    const names = ['client/src/a\nb.js', 'client/src/a\u001bb.js', 'client/src/a\rb.js'];
    let checked = 0;
    for (const name of names) {
      // the file is made on POSIX (a failure there fails the test); on Windows these names can not exist, and the refusal must not depend on
      // the file being there (u19, reviewer r1 B1: this loop used to `continue` past the check on Windows; reviewer r2: no swallowed write errors)
      if (!IS_WINDOWS) await writeFile(join(r.repo, name), API_V1);
      const before = await snapRepo(r.repo);
      let gitCalls = 0;
      const counting = ((cmd: string, args: string[], opts: unknown, cb: never) => {
        gitCalls++;
        return execFile(cmd, args, opts as never, cb);
      }) as unknown as typeof execFile;
      const e = await thrown(applyAttempt(applyOpts(r, { file: name }) as never, { execFile: counting }));
      expect(e?.code, JSON.stringify(name)).toBe('apply.special');
      expect(gitCalls, `${JSON.stringify(name)}: git was asked before the refusal`).toBe(0);
      const after = await snapRepo(r.repo);
      expect(diffSnapshots(before.git, after.git)).toEqual({ added: [], removed: [], modified: [] });
      expect(diffSnapshots(before.work, after.work)).toEqual({ added: [], removed: [], modified: [] });
      checked++;
    }
    expect(checked).toBe(names.length);
  });

  it('E213 a file with NUL bytes and one 900 KB line applies byte-exact (no text munging of the new blob)', async () => {
    const big = `// ${'x'.repeat(900_000)}\u0000end\n${API_V1}`;
    const r = await makeRepo({ files: { [API_FILE]: big, 'package.json': '{}\n' } });
    const text = big.replace('  return res.json();', '  return null;');
    const res = await applyAttempt(applyOpts(r, { newText: text, baseSha256: sha256(big) }) as never);
    const blob = execFileSync('git', ['cat-file', 'blob', `${res.commit}:${API_FILE}`], { cwd: r.repo, maxBuffer: 1 << 26, env: { PATH: process.env['PATH'] ?? '', HOME: env.box().home } });
    expect(blob.equals(Buffer.from(text, 'utf8'))).toBe(true);
  });
});

describe.skipIf(SKIP)('attack: failures in the middle never leave anything behind', () => {
  type Exec = typeof import('node:child_process').execFile;
  /** a GitDeps.execFile that fails the call whose subcommand is `sub` (after the -c overrides), and passes the rest to the real thing */
  const failing = (sub: string, stderr = '', stdout = ''): Exec =>
    ((cmd: string, args: string[], opts: unknown, cb: (e: unknown, o: Buffer, s: Buffer) => void) => {
      let i = 0;
      while (args[i] === '-c') i += 2;
      if (args[i] === sub) {
        const err = Object.assign(new Error(`failed ${CANARY}`), { code: 1 });
        queueMicrotask(() => cb(err, Buffer.from(stdout), Buffer.from(stderr)));
        return { stdin: { on: () => undefined, end: () => undefined } } as never;
      }
      return execFile(cmd, args, opts as never, cb as never);
    }) as unknown as Exec;

  for (const sub of ['hash-object', 'read-tree', 'update-index', 'write-tree', 'commit-tree', 'update-ref']) {
    it(`E205/F3 git fails at \`${sub}\`: a code only (no canary from stderr/stdout), no branch, no temp index, the repo refs and working tree unchanged`, async () => {
      const r = await makeRepo();
      const refsBefore = refsOf(r);
      const before = await snapRepo(r.repo);
      const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: failing(sub, `fatal: ${CANARY}`, CANARY) }));
      expect(e).not.toBeNull();
      expect(e!.code).toMatch(/^apply\./);
      expect(JSON.stringify(e)).not.toContain(CANARY);
      expect(refsOf(r)).toEqual(refsBefore);
      expect(await idxLeft(), 'a temp index is left').toEqual([]);
      const after = await snapRepo(r.repo);
      expect(diffSnapshots(before.work, after.work)).toEqual({ added: [], removed: [], modified: [] });
      expect(diffSnapshots(before.git, after.git).modified).toEqual([]);
    });
  }

  it('E205 a git that never answers the update-ref call times out (bounded), no branch, no temp index', async () => {
    const r = await makeRepo();
    const slow = ((cmd: string, args: string[], opts: unknown, cb: (e: unknown, o: Buffer) => void) => {
      let i = 0;
      while (args[i] === '-c') i += 2;
      if (args[i] === 'update-ref') {
        queueMicrotask(() => cb(Object.assign(new Error('t'), { killed: true, code: null }), Buffer.alloc(0)));
        return { stdin: { on: () => undefined, end: () => undefined } } as never;
      }
      return execFile(cmd, args, opts as never, cb as never);
    }) as unknown as Exec;
    const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: slow }));
    expect(e?.code).toMatch(/^apply\./);
    expect(refsOf(r).some((x) => x.startsWith('refs/heads/atlas'))).toBe(false);
    expect(await idxLeft()).toEqual([]);
  });

  it('E205 the token canary in the PROJECT PATH and in git stderr is in no error field (message, args, code, JSON)', async () => {
    const r = await makeRepo();
    const holder = await tmp(`atlas-${CANARY}-`);
    const link = join(holder, `proj-${CANARY}`);
    await symlink(r.repo, link);
    const e = await thrown(applyAttempt(applyOpts(r, { rootAbs: link, file: 'nope.js' }) as never, { execFile: failing('rev-parse', CANARY, CANARY) }));
    expect(e).not.toBeNull();
    expect(JSON.stringify(e)).not.toContain(CANARY);
  });

  it('E205 crash (SIGKILL of the process) between hash-object and update-ref: no branch ref, HEAD/index/work untouched; the only new things are unreferenced objects', async () => {
    const r = await makeRepo();
    // reviewer u19 r1: the kill leaves a mark first, so the test knows the process died AT update-ref (not some other failure late in Apply)
    const killMark = join(await tmp('atlas-killmark-'), 'killed-at-update-ref');
    let crash: Record<string, string>;
    if (IS_WINDOWS) {
      // u19: a script can not stand in for git.exe on Windows, so the child kills ITSELF (TerminateProcess: no `finally` runs) just before it
      // starts update-ref (ATLAS_TEST_CRASH_AT / ATLAS_TEST_CRASH_MARK, read only by the test child fixtures/apply-child.ts)
      crash = { ATLAS_TEST_CRASH_AT: 'update-ref', ATLAS_TEST_CRASH_MARK: killMark };
    } else {
      const wrap = await tmp('atlas-wrap-');
      const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      await writeFile(
        join(wrap, 'git'),
        `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = update-ref ]; then : > "${killMark}"; kill -9 $PPID; sleep 5; exit 1; fi\ndone\nexec "${real}" "$@"\n`,
      );
      await chmod(join(wrap, 'git'), 0o755);
      crash = { PATH: `${wrap}:${process.env['PATH']}` };
    }
    const refsBefore = refsOf(r);
    const before = await snapRepo(r.repo);
    const out = await runChild(applyOpts(r), crash);
    expect(await stat(killMark).then(() => true, () => false), 'the child was not killed at update-ref').toBe(true);
    expect(out.out, 'the killed process still printed a result').toBe('');
    expect(refsOf(r)).toEqual(refsBefore);
    const after = await snapRepo(r.repo);
    expect(diffSnapshots(before.work, after.work)).toEqual({ added: [], removed: [], modified: [] });
    const g = diffSnapshots(before.git, after.git);
    expect(g.removed).toEqual([]);
    expect(g.modified).toEqual([]);
    for (const a of g.added) expect(a === 'objects' || a.startsWith('objects/'), a).toBe(true);
    // the new commit exists but nothing points at it
    const lost = r.g('fsck', '--unreachable', '--no-reflogs').split('\n').filter((l) => l.startsWith('unreachable commit'));
    expect(lost.length).toBe(1);
    // known and accepted (P3-1): a SIGKILL cannot run `finally`, so the temp index folder stays in the OS temp dir; it is NOT in the repo
    for (const n of await idxLeft()) await (await import('node:fs/promises')).rm(join(env.box().tmpdir, n), { recursive: true, force: true });
  }, 60_000);

  it('F7/E210 TWO PROCESSES apply two different attempts at once: every run gets its own branch or a branchConflict; no ref is ever overwritten; each branch has its own text', async () => {
    for (let round = 0; round < 3; round++) {
      const idx0 = await idxLeft();
      const r = await makeRepo();
      const a = applyOpts(r);
      const b = applyOpts(r, { newText: API_V1_DROP, candidateId: 'drop-json' });
      const [x, y] = await Promise.all([runChild(a), runChild(b)]);
      const rs = [JSON.parse(x.out), JSON.parse(y.out)] as { ok: boolean; branch?: string; commit?: string; code?: string }[];
      const okBranches = rs.filter((q) => q.ok).map((q) => q.branch);
      expect(new Set(okBranches).size, `${x.out} ${y.out}`).toBe(okBranches.length);
      for (const q of rs.filter((q) => !q.ok)) expect(q.code).toBe('apply.branchConflict');
      const atlas = refsOf(r).filter((n) => n.startsWith('refs/heads/atlas/'));
      expect(atlas.length, `${x.out} ${y.out}`).toBe(okBranches.length);
      for (const q of rs.filter((q) => q.ok)) expect(r.g('rev-parse', `refs/heads/${q.branch}`).trim()).toBe(q.commit);
      expect(okBranches.length).toBeGreaterThan(0);
      expect(await idxLeft()).toEqual(idx0);
    }
  }, 120_000);
});
