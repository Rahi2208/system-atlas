// M4.4a tests-first (tester): Apply against a HOSTILE repo (F3, F4, F5, E214), the env/argv allow-list (F-25), and the "no network, no porcelain" grep tests.
// RED ON PURPOSE: `../src/apply.ts` does not exist yet. The grep tests also go red until `packages/fixer/src` exists.
// The git calls of the fixer are observed WITHOUT any GitDeps shape (the spec does not give one): a `git` wrapper first in PATH logs argv + env of every call.
// u19 (Windows): a shell script can not stand in for git.exe, so there the wrapper dir holds an empty git.exe (the product must still pick it
// through PATH) and the GitDeps.execFile seam logs the same argv + env in the same format, then runs the real git with them.
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import {
  ALLOWED_NEW,
  API_FILE,
  API_V1,
  API_V1_GUARD,
  FIXER_SRC,
  GIT_SKIP_REASON,
  HAS_GIT,
  IS_WINDOWS,
  applyOpts,
  diffSnapshots,
  fwd,
  git,
  makeRepo,
  realGitPath,
  snapRepo,
  thrown,
  tmp,
  useCleanGitEnv,
  windowsTimeouts,
} from './helpers.ts';
import type { GitDeps } from '../src/git.ts';
import type { Repo } from './helpers.ts';

const env = useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();
if (SKIP)
  console.warn(
    `[apply-hostile tests] SKIPPED: ${GIT_SKIP_REASON}`,
  );

const HOOK_NAMES = [
  'post-checkout',
  'pre-commit',
  'post-commit',
  'commit-msg',
  'prepare-commit-msg',
  'reference-transaction',
  'post-index-change',
  'pre-auto-gc',
  'post-merge',
  'post-rewrite',
  'pre-push',
  'pre-merge-commit',
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'push-to-checkout',
  'pre-rebase',
  'fsmonitor-watchman',
  'post-update',
];
async function script(path: string, markers: string, name: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `#!/bin/sh\necho "$0 $@" >> "${fwd(markers)}/${name}"\nexit 0\n`);
  await chmod(path, 0o755);
}
/** a repo whose config, attributes, hooks dir and hooksPath all try to run our marker script */
async function hostileRepo(markers: string, where: 'local' | 'global'): Promise<Repo> {
  const r = await makeRepo({
    files: {
      [API_FILE]: API_V1,
      'package.json': '{}\n',
      '.gitattributes': '*.js filter=evil diff=evil\n',
    },
  });
  const evilHooks = join(await tmp('atlas-evilhooks-'), 'hooks');
  for (const h of HOOK_NAMES) {
    await script(join(r.repo, '.git', 'hooks', h), markers, `dothooks-${h}`);
    await script(join(evilHooks, h), markers, `hookspath-${h}`);
  }
  const tools = await tmp('atlas-eviltools-');
  for (const t of [
    'fsmonitor',
    'external',
    'clean',
    'smudge',
    'ssh',
    'pager',
    'editor',
    'gpg',
    'cred',
    'askpass',
    'textconv',
    'alias',
  ])
    await script(join(tools, t), markers, `tool-${t}`);
  const settings: [string, string][] = [
    ['core.hooksPath', evilHooks],
    ['core.fsmonitor', join(tools, 'fsmonitor')],
    ['diff.external', join(tools, 'external')],
    ['diff.evil.command', join(tools, 'external')],
    ['diff.evil.textconv', join(tools, 'textconv')],
    ['filter.evil.clean', join(tools, 'clean')],
    ['filter.evil.smudge', join(tools, 'smudge')],
    ['filter.evil.required', 'true'],
    ['core.sshCommand', join(tools, 'ssh')],
    ['core.pager', join(tools, 'pager')],
    ['core.editor', join(tools, 'editor')],
    ['core.askPass', join(tools, 'askpass')],
    ['gpg.program', join(tools, 'gpg')],
    ['commit.gpgsign', 'true'],
    ['credential.helper', join(tools, 'cred')],
    ['alias.update-ref', `!${join(tools, 'alias')}`],
    ['core.untrackedCache', 'true'],
  ];
  const cfgFile =
    where === 'local' ? join(r.repo, '.git', 'config') : join(env.box().home, '.gitconfig');
  // u19: forward slashes, else the shell that runs fsmonitor/filters/pager on Windows eats the backslashes and the sensitivity check fails
  for (const [k, v] of settings) git(r.repo, ['config', '--file', cfgFile, k, fwd(v)]);
  return r;
}
const markersOf = async (d: string): Promise<string[]> => (await readdir(d)).sort();

describe.skipIf(SKIP)('F3 hostile repo: nothing of the user code/config runs', () => {
  for (const where of ['local', 'global'] as const) {
    it(`hostile ${where} config (core.hooksPath, core.fsmonitor, diff.external, filter.*, pager, ssh, gpg, alias) + hooks in .git/hooks: no marker appears, Apply still works`, async () => {
      const markers = await tmp('atlas-markers-');
      const r = await hostileRepo(markers, where);
      try {
        // sensitivity check: plain git DOES run the hostile hooks here, else this test would prove nothing
        git(r.repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'sens'], {
          env: { HOME: env.box().home },
        });
        git(r.repo, ['update-ref', 'refs/heads/sens', 'HEAD'], { env: { HOME: env.box().home } });
        const seen = await markersOf(markers);
        expect(
          seen.some((m) => m.startsWith('hookspath-') || m.startsWith('dothooks-')),
          `plain git ran no hook (${seen.join(',')})`,
        ).toBe(true);
        for (const m of seen) await (await import('node:fs/promises')).rm(join(markers, m));
        const before = await snapRepo(r.repo);

        const res = await applyAttempt(applyOpts(r) as never);

        expect(await markersOf(markers), 'a user script ran during Apply').toEqual([]);
        expect(res.branch).toBe('atlas/fix-1');
        const after = await snapRepo(r.repo);
        expect(diffSnapshots(before.work, after.work)).toEqual({
          added: [],
          removed: [],
          modified: [],
        });
        const g = diffSnapshots(before.git, after.git);
        expect(g.removed).toEqual([]);
        expect(g.modified).toEqual([]);
        for (const a of g.added) expect(ALLOWED_NEW(a), a).toBe(true);
        // the blob is exactly the new text: no clean filter ran (hash-object --no-filters)
        expect(
          git(r.repo, ['cat-file', 'blob', `${res.commit}:${API_FILE}`], {
            env: { HOME: env.box().home },
          }),
        ).toBe(API_V1_GUARD);
      } finally {
        if (where === 'global')
          await (
            await import('node:fs/promises')
          ).rm(join(env.box().home, '.gitconfig'), { force: true });
      }
    });
  }

  it('core.fsmonitor=true (the built-in daemon) is switched off: no daemon socket or new file appears in .git', async () => {
    const r = await makeRepo({
      config: { 'core.fsmonitor': 'true', 'core.untrackedCache': 'true' },
    });
    const before = await snapRepo(r.repo);
    await applyAttempt(applyOpts(r) as never);
    const after = await snapRepo(r.repo);
    for (const a of diffSnapshots(before.git, after.git).added)
      expect(ALLOWED_NEW(a), a).toBe(true);
    expect(diffSnapshots(before.git, after.git).modified).toEqual([]);
  });

  it('F4 git output is never shown: a broken .git/config makes git print `fatal: bad config ...`; the error is a code only', async () => {
    const r = await makeRepo();
    const cfg = join(r.repo, '.git', 'config');
    await writeFile(cfg, (await readFile(cfg, 'utf8')) + '\n[broken\n\tx = ');
    const e = await thrown(applyAttempt(applyOpts(r) as never));
    expect(e).not.toBeNull();
    expect(e!.name).toBe('AtlasError');
    expect(['apply.git', 'apply.noGit']).toContain(e!.code);
    expect(`${e!.message} ${JSON.stringify(e!.args)}`).not.toMatch(
      /bad config|fatal|broken|\.git|config line/i,
    );
  });

  it('F4 the result is only the exact shapes: branch atlas/fix-<n>, 40 hex, identity user|fallback', async () => {
    const r = await makeRepo();
    const res = await applyAttempt(applyOpts(r) as never);
    expect(res.branch).toMatch(/^atlas\/fix-[1-9][0-9]?$/);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(['user', 'fallback']).toContain(res.identity);
  });
});

// ---------------------------------------------------------------- the git wrapper (argv + env of every call)
interface Call {
  argv: string[];
  env: Record<string, string>;
}
async function installSpy(): Promise<{
  log: string;
  read: () => Promise<Call[]>;
  restore: () => void;
  deps: GitDeps;
}> {
  const dir = await tmp('atlas-spy-');
  const log = join(dir, 'calls.log');
  const real = realGitPath();
  await writeFile(log, '');
  const old = process.env['PATH'] ?? '';
  let deps: GitDeps = {};
  if (IS_WINDOWS) {
    const placeholder = join(dir, 'git.exe');
    await writeFile(placeholder, '');
    deps = {
      execFile: ((exe: string, args: string[], o: { env?: NodeJS.ProcessEnv }, cb: never) => {
        const kv = Object.entries(o.env ?? {}).map(([k, v]) => `${k}=${v ?? ''}`);
        // a git found anywhere but the wrapper dir is logged as such, so the argv checks below fail loudly
        const head = exe === placeholder ? 'CALL' : `CALL\0WRONG-EXE:${exe}`;
        appendFileSync(log, [head, ...args, 'ENV', ...kv, 'END', ''].join('\0'));
        return execFile(real, args, o as never, cb);
      }) as unknown as GitDeps['execFile'],
    };
    process.env['PATH'] = `${dir};${old}`;
  } else {
    const wrapper = join(dir, 'git');
    await writeFile(
      wrapper,
      `#!/bin/sh\n{ printf 'CALL\\0'; for a in "$@"; do printf '%s\\0' "$a"; done; printf 'ENV\\0'; env -0; printf 'END\\0'; } >> "${log}"\nexec "${real}" "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    process.env['PATH'] = `${dir}:${old}`;
  }
  return {
    log,
    deps,
    restore: () => {
      process.env['PATH'] = old;
    },
    read: async () => {
      const toks = (await readFile(log, 'utf8')).split('\0');
      const calls: Call[] = [];
      for (let i = 0; i < toks.length; i++) {
        if (toks[i] !== 'CALL') continue;
        const argv: string[] = [];
        i++;
        while (i < toks.length && toks[i] !== 'ENV') argv.push(toks[i++]!);
        i++;
        const e: Record<string, string> = {};
        while (i < toks.length && toks[i] !== 'END') {
          const kv = toks[i++]!;
          const eq = kv.indexOf('=');
          if (eq > 0) e[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        calls.push({ argv, env: e });
      }
      return calls;
    },
  };
}
const sub = (argv: string[]): string => {
  let i = 0;
  while (i < argv.length && argv[i] === '-c') i += 2;
  return argv[i] ?? '';
};
const SHELL_NOISE = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);
const ENV_ALLOWED = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'GIT_INDEX_FILE',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
]);
const PLUMBING = new Set([
  '--version',
  'version',
  'rev-parse',
  'ls-tree',
  'ls-files',
  'hash-object',
  'read-tree',
  'update-index',
  'write-tree',
  'commit-tree',
  'update-ref',
  'config',
  'cat-file',
  'for-each-ref',
  'show-ref',
  'symbolic-ref',
]);

describe.skipIf(SKIP)(
  'F-25 / F5 / E214: every git call (argv, env), observed through a `git` wrapper',
  () => {
    const TOKENS = ['atlas-tok-7f3a9c', 'AKIAEXAMPLESECRET', 'npm_secret_zzz'];
    async function run(): Promise<{
      calls: Call[];
      res: { branch: string; commit: string };
      r: Repo;
      raw: string;
    }> {
      const r = await makeRepo({
        files: { [API_FILE]: API_V1, '-dash.js': API_V1, 'package.json': '{}\n' },
      });
      const spy = await installSpy();
      const poisoned: Record<string, string> = {
        GIT_DIR: '/nonexistent/gitdir',
        GIT_WORK_TREE: '/nonexistent/wt',
        GIT_INDEX_FILE: '/nonexistent/idx',
        GIT_CONFIG_GLOBAL: '/nonexistent/cfg',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: '/nonexistent/hooks',
        GIT_SSH_COMMAND: '/nonexistent/ssh',
        GIT_ASKPASS: '/nonexistent/askpass',
        GIT_EXEC_PATH: '/nonexistent/exec',
        GIT_NAMESPACE: 'evil',
        GIT_OBJECT_DIRECTORY: '/nonexistent/objects',
        GIT_AUTHOR_NAME: 'Parent Author',
        ATLAS_TOKEN: TOKENS[0]!,
        SYSTEM_ATLAS_TOKEN: TOKENS[0]!,
        AWS_SECRET_ACCESS_KEY: TOKENS[1]!,
        NPM_TOKEN: TOKENS[2]!,
        MY_SECRET: TOKENS[2]!,
      };
      for (const [k, v] of Object.entries(poisoned)) env.set(k, v);
      try {
        const res = await applyAttempt(applyOpts(r, { file: '-dash.js' }) as never, spy.deps);
        const calls = await spy.read();
        // u19 (reviewer r1 B2): every check below loops over `calls`; with an empty log they would all pass without seeing anything
        expect(calls.length, 'the spy saw (almost) no git call: the checks below would prove nothing').toBeGreaterThan(5);
        return { calls, res, r, raw: await readFile(spy.log, 'utf8') };
      } finally {
        for (const k of Object.keys(poisoned)) env.set(k, undefined);
        spy.restore();
      }
    }

    it('happy-path: with a poisoned parent environment Apply still works on the right repo (the parent GIT_DIR etc. do not leak in)', async () => {
      const { res, r, calls } = await run();
      expect(res.branch).toBe('atlas/fix-1');
      expect(r.g('rev-parse', 'refs/heads/atlas/fix-1').trim()).toBe(res.commit);
      expect(calls.length).toBeGreaterThan(5);
    });

    it('F-25 the env of every call is the allow-list: nothing from the parent beyond PATH, HOME, TEMP/TMP(DIR), LANG; GIT_TERMINAL_PROMPT=0 and GIT_OPTIONAL_LOCKS=0 on all', async () => {
      const { calls } = await run();
      for (const c of calls) {
        const keys = Object.keys(c.env).filter((k) => !SHELL_NOISE.has(k));
        for (const k of keys)
          expect(ENV_ALLOWED.has(k), `${sub(c.argv)}: env ${k} is not on the allow-list`).toBe(
            true,
          );
        expect(c.env['GIT_TERMINAL_PROMPT'], sub(c.argv)).toBe('0');
        expect(c.env['GIT_OPTIONAL_LOCKS'], sub(c.argv)).toBe('0');
        for (const bad of [
          'GIT_DIR',
          'GIT_WORK_TREE',
          'GIT_CONFIG_GLOBAL',
          'GIT_CONFIG_COUNT',
          'GIT_SSH_COMMAND',
          'GIT_ASKPASS',
          'GIT_EXEC_PATH',
          'GIT_OBJECT_DIRECTORY',
          'GIT_NAMESPACE',
        ])
          expect(c.env[bad], bad).toBeUndefined();
        if (c.env['GIT_AUTHOR_NAME'] !== undefined)
          expect(c.env['GIT_AUTHOR_NAME']).not.toBe('Parent Author');
        if (c.env['GIT_INDEX_FILE'] !== undefined) {
          expect(c.env['GIT_INDEX_FILE']).not.toBe('/nonexistent/idx');
          expect(
            c.env['GIT_INDEX_FILE'].startsWith(env.box().tmpdir + sep),
            'the temp index lives in the OS temp dir',
          ).toBe(true);
        }
      }
    });

    it('F-25 the temp index (GIT_INDEX_FILE) is used by read-tree, update-index and write-tree, never by the calls that look at the real index', async () => {
      const { calls } = await run();
      for (const name of ['read-tree', 'update-index', 'write-tree']) {
        const cs = calls.filter((c) => sub(c.argv) === name);
        expect(cs.length, name).toBeGreaterThan(0);
        for (const c of cs) expect(c.env['GIT_INDEX_FILE'], name).toBeDefined();
      }
      for (const name of ['commit-tree', 'update-ref', 'hash-object', 'ls-tree', 'rev-parse'])
        for (const c of calls.filter((x) => sub(x.argv) === name))
          expect(c.env['GIT_INDEX_FILE'], name).toBeUndefined();
    });

    it('F3/F5 every call carries the overrides: core.fsmonitor=false, core.hooksPath=<null device>, commit.gpgsign=false, core.untrackedCache=false, core.sshCommand=, protocol.allow=never', async () => {
      const { calls } = await run();
      for (const c of calls) {
        const cfg: string[] = [];
        for (let i = 0; i < c.argv.length && c.argv[i] === '-c'; i += 2)
          cfg.push(c.argv[i + 1] ?? '');
        for (const want of [
          'core.fsmonitor=false',
          `core.hooksPath=${IS_WINDOWS ? 'NUL' : '/dev/null'}`,
          'commit.gpgsign=false',
          'core.untrackedCache=false',
          'core.sshCommand=',
          'protocol.allow=never',
        ]) {
          expect(cfg, `${sub(c.argv)} lacks -c ${want}`).toContain(want);
        }
      }
    });

    it('F5 only plumbing subcommands are ever run: no push, fetch, remote, clone, pull, checkout, switch, commit, add, merge, worktree, ...', async () => {
      const { calls } = await run();
      const used = new Set(calls.map((c) => sub(c.argv)));
      for (const u of used)
        expect(PLUMBING.has(u), `git ${u} is not on the plumbing list`).toBe(true);
      for (const must of [
        'hash-object',
        'read-tree',
        'update-index',
        'write-tree',
        'commit-tree',
        'update-ref',
      ])
        expect(used.has(must), must).toBe(true);
    });

    it('F5 hash-object is `-w --no-filters`; update-ref is create-only (the old value is 40 zeros); read-tree reads HEAD', async () => {
      const { calls } = await run();
      const h = calls.find((c) => sub(c.argv) === 'hash-object')!;
      expect(h.argv).toContain('-w');
      expect(h.argv).toContain('--no-filters');
      const u = calls.find((c) => sub(c.argv) === 'update-ref')!;
      expect(u.argv[u.argv.length - 1]).toBe('0'.repeat(40));
      expect(u.argv.some((a) => /^refs\/heads\/atlas\/fix-\d+$/.test(a))).toBe(true);
      const rt = calls.find((c) => sub(c.argv) === 'read-tree')!;
      expect(rt.argv).toContain('HEAD');
    });

    it('E212 a path that starts with `-` is only ever passed after `--` (or inside a mode,sha,path pair)', async () => {
      const { calls } = await run();
      expect(calls.some((c) => c.argv.includes('-dash.js')), '-dash.js never reached git: the position check would prove nothing').toBe(true);
      for (const c of calls) {
        c.argv.forEach((a, i) => {
          if (a === '-dash.js')
            expect(c.argv.slice(0, i), `${sub(c.argv)}: -dash.js before --`).toContain('--');
        });
      }
    });

    it('E214 the token and every other secret of the parent env is in NO argument and NO environment of any git call', async () => {
      const { raw } = await run();
      for (const t of TOKENS) expect(raw.includes(t), t).toBe(false);
    });

    it('E214 and not in the commit (message, author) or in a thrown error either', async () => {
      const r = await makeRepo({ commit: false });
      env.set('ATLAS_TOKEN', TOKENS[0]);
      try {
        const e = await thrown(applyAttempt(applyOpts(r) as never)); // unborn HEAD: a refusal
        expect(JSON.stringify(e)).not.toContain(TOKENS[0]!);
      } finally {
        env.set('ATLAS_TOKEN', undefined);
      }
      const r2 = await makeRepo();
      env.set('ATLAS_TOKEN', TOKENS[0]);
      try {
        const res = await applyAttempt(applyOpts(r2) as never);
        expect(r2.g('cat-file', 'commit', res.commit)).not.toContain(TOKENS[0]!);
        expect(r2.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).not.toContain(TOKENS[0]!);
      } finally {
        env.set('ATLAS_TOKEN', undefined);
      }
    });

    it('each call is bounded: the wrapper sees every call finish (no call hangs; the whole Apply takes well under the 20 s per-call cap)', async () => {
      const t0 = Date.now();
      await run();
      expect(Date.now() - t0).toBeLessThan(20_000);
    });
  },
);

// ---------------------------------------------------------------- grep / lint tests on packages/fixer/src (F5, F-27)
/** the files that build git argument lists (F-27: the word scans are limited to them, `transform.ts` legitimately says 'fetch' and `hunk.ts` says 'add') */
const gitOnly = (files: { path: string; code: string }[]): { path: string; code: string }[] =>
  files.filter((f) => /[\\/](?:apply|git)\.ts$/.test(f.path));
async function srcFiles(dir: string): Promise<{ path: string; code: string }[]> {
  const out: { path: string; code: string }[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name))
        out.push({ path: p, code: stripComments(await readFile(p, 'utf8')) });
    }
  };
  await walk(dir);
  return out;
}
/** comments and the text of strings are different things: strip only comments (a forbidden word inside a comment is allowed) */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

describe('F5 / F-27: grep tests over packages/fixer/src (red until the source exists)', () => {
  it('the source folder exists and has the planned files', async () => {
    const st = await stat(FIXER_SRC).catch(() => null);
    expect(st?.isDirectory(), 'packages/fixer/src exists').toBe(true);
    const names = (await readdir(FIXER_SRC)).sort();
    for (const f of [
      'index.ts',
      'transform.ts',
      'hunk.ts',
      'verify.ts',
      'apply.ts',
      'git.ts',
      'paths.ts',
    ])
      expect(names, f).toContain(f);
  });
  it('no network git subcommand as a string literal: push, fetch, pull, clone, remote, ls-remote, send-pack, fetch-pack, submodule, lfs', async () => {
    const files = gitOnly(await srcFiles(FIXER_SRC));
    expect(files.length, 'apply.ts and git.ts exist').toBe(2);
    const bad =
      /['"`](?:push|fetch|pull|clone|remote|ls-remote|send-pack|fetch-pack|upload-pack|receive-pack|submodule|lfs|daemon|http-fetch|http-push)(?:\s[^'"`]*)?['"`]/;
    for (const f of files)
      expect(bad.test(f.code), `${f.path} names a network git subcommand`).toBe(false);
    for (const f of files)
      expect(
        /git\s+(push|fetch|pull|clone|remote)\b/.test(f.code),
        `${f.path}: "git <network command>" text`,
      ).toBe(false);
  });
  it('no porcelain that touches the working tree, the index, HEAD or runs hooks: checkout, switch, reset, restore, add, commit, merge, rebase, stash, worktree, clean, apply, am, gc, init, config --global', async () => {
    const files = gitOnly(await srcFiles(FIXER_SRC));
    expect(files.length).toBe(2);
    const bad =
      /['"`](?:checkout|switch|reset|restore|add|commit|merge|rebase|stash|worktree|clean|apply|am|gc|init|cherry-pick|revert|pull|mv|rm|branch|tag|notes|filter-branch|replace)['"`]/;
    for (const f of files)
      expect(bad.test(f.code), `${f.path} names a porcelain git subcommand`).toBe(false);
  });
  it('git is only run through execFile (no shell): no exec(, execSync(, spawn(, spawnSync(, shell option, `sh -c`, `cmd /c`', async () => {
    const files = await srcFiles(FIXER_SRC);
    for (const f of files) {
      expect(
        /\b(?:exec|execSync|spawn|spawnSync|fork)\s*\(/.test(f.code),
        `${f.path}: exec/spawn without File`,
      ).toBe(false);
      expect(/\bshell\s*:/.test(f.code), `${f.path}: shell option`).toBe(false);
      expect(
        /['"`](?:sh|bash|cmd|cmd\.exe|powershell)['"`]\s*,\s*\[/.test(f.code),
        `${f.path}: a shell is started`,
      ).toBe(false);
    }
  });
  it('the parent environment is never spread into a child: no `...process.env` and no `env: process.env`', async () => {
    const files = await srcFiles(FIXER_SRC);
    for (const f of files) {
      expect(/\.\.\.\s*process\.env\b/.test(f.code), `${f.path}: ...process.env`).toBe(false);
      expect(/env\s*:\s*process\.env\b/.test(f.code), `${f.path}: env: process.env`).toBe(false);
    }
  });
  it('the fixer never sets or reads a token, and does not disable the safety checks: no safe.directory, no GIT_CONFIG_NOSYSTEM, no --no-verify, no `-c protocol.allow=always`', async () => {
    const files = gitOnly(await srcFiles(FIXER_SRC));
    expect(files.length).toBe(2);
    for (const f of files) {
      expect(/safe\.directory/.test(f.code), `${f.path}: safe.directory`).toBe(false);
      expect(/GIT_CONFIG_NOSYSTEM/.test(f.code), `${f.path}: GIT_CONFIG_NOSYSTEM`).toBe(false);
      expect(
        /protocol\.allow=(?!never)/.test(f.code),
        `${f.path}: protocol.allow other than never`,
      ).toBe(false);
      expect(/token/i.test(f.code), `${f.path}: mentions a token`).toBe(false);
    }
  });
  it('the fixer source never calls the server, the web UI or a network API (fetch, http, https, net, dgram, WebSocket)', async () => {
    const files = await srcFiles(FIXER_SRC);
    for (const f of files) {
      expect(
        /from\s+['"](?:node:)?(?:http|https|net|dgram|tls|http2|dns)['"]/.test(f.code),
        `${f.path}: network module`,
      ).toBe(false);
      expect(
        /\bfetch\s*\(/.test(f.code.replace(/['"`][^'"`\n]*['"`]/g, '""')),
        `${f.path}: fetch(`,
      ).toBe(false);
      expect(
        /@system-atlas\/(?:server|web|cli)/.test(f.code),
        `${f.path}: imports a package above it`,
      ).toBe(false);
    }
  });
});
