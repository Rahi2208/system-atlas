// u10-config-hooks (M-6, F3, spec 12.2). Since git 2.54 a hook can be defined in CONFIG (`hook.<name>.event` + `hook.<name>.command`) and it
// still runs under `-c core.hooksPath=/dev/null`; only `hook.<name>.enabled=false` stops it. Apply must never run a program that the user's
// repo (or global config) names. The marker of every hook here is a `touch` in a private folder; the folder must stay empty.
import { execFile, spawnSync } from 'node:child_process';
import { appendFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import { GIT_OVERRIDES, OVERRIDE_KEYS } from '../src/git.ts';
import { FIXER_SRC, HAS_GIT, applyOpts, diffSnapshots, fwd, git, makeRepo, snapRepo, thrown, tmp, useCleanGitEnv, windowsTimeouts } from './helpers.ts';
import type { Repo } from './helpers.ts';

const env = useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();
type Exec = typeof import('node:child_process').execFile;
const EVENTS = ['reference-transaction', 'post-index-change'] as const;

/** what a clean `git config --null --name-only --list` holds at least: our own `-c` keys; `extra` keys follow */
const listOf = (...extra: string[]): string => [...OVERRIDE_KEYS, 'core.bare', ...extra, ''].join('\0');

const listDir = async (d: string): Promise<string[]> => (await readdir(d)).sort();
const refsOf = (r: Repo): string[] =>
  r
    .g('for-each-ref', '--format=%(refname)')
    .split('\n')
    .filter((x) => x !== '')
    .sort();
const atlasRefs = (r: Repo): string[] => refsOf(r).filter((n) => n.startsWith('refs/heads/atlas'));

/** `hook.<name>.event` (one or more) and `.command` (a `touch` of `<markers>/<tag>`), written with `git config` into `file` (default: .git/config) */
function defineHook(r: Repo, markers: string, name: string, events: readonly string[], opts: { file?: string; tag?: string } = {}): void {
  const f = opts.file ? ['--file', opts.file] : [];
  r.g('config', ...f, `hook.${name}.command`, `touch '${join(markers, opts.tag ?? `hook-${events.join('+')}`)}'`);
  for (const e of events) r.g('config', ...f, '--add', `hook.${name}.event`, e);
}

/**
 * the control (see controlFires): the SAME hook really fires when the plain git of the test makes the same kind of write. A git that does not know config
 * hooks (before 2.54) cannot be attacked this way, so the test is skipped there instead of passing for nothing (needControl: on 2.54+ it must fire).
 */
function fireControl(r: Repo, markers: string, event: (typeof EVENTS)[number]): void {
  const before = r.g('rev-parse', 'HEAD').trim();
  if (event === 'reference-transaction') {
    r.g('update-ref', 'refs/heads/atlas-control', before);
    r.g('update-ref', '-d', 'refs/heads/atlas-control');
  } else {
    git(r.repo, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: join(markers, '..', 'ctl-index') } });
  }
}
const clearDir = async (d: string): Promise<void> => {
  for (const n of await readdir(d)) await rm(join(d, n), { recursive: true, force: true });
};
/** runs the control; true when the hook left a marker (the marker is then removed) */
async function controlFires(r: Repo, markers: string, event: (typeof EVENTS)[number]): Promise<boolean> {
  fireControl(r, markers, event);
  const hit = (await listDir(markers)).length > 0;
  await clearDir(markers);
  return hit;
}

/** `git --version` of the git these tests run (the same PATH as makeRepo); null when it can not be read */
function gitVersion(): { text: string; major: number; minor: number } | null {
  const out = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout ?? '';
  const m = /git version (\d+)\.(\d+)/.exec(out);
  return m ? { text: out.trim(), major: Number(m[1]), minor: Number(m[2]) } : null;
}
const GIT = HAS_GIT ? gitVersion() : null;
/** config hooks came with git 2.54 */
const KNOWS_CONFIG_HOOKS = GIT !== null && (GIT.major > 2 || (GIT.major === 2 && GIT.minor >= 54));

/**
 * u18 (backlog u10): the control decides between "test" and "skip". Only a git that does not know config hooks may skip; on a git that
 * does, a control that leaves no marker means the test setup is broken, and the test fails instead of passing for nothing.
 */
async function needControl(r: Repo, markers: string, event: (typeof EVENTS)[number], skip: (note?: string) => void): Promise<void> {
  if (await controlFires(r, markers, event)) return;
  expect(GIT, 'git --version could not be read, so "old git" can not be told from a broken setup (reviewer u18)').not.toBeNull();
  expect(KNOWS_CONFIG_HOOKS, `the control hook (${event}) did not fire on ${GIT?.text ?? 'an unreadable git version'}, which knows config hooks: this test would prove nothing`).toBe(false);
  skip(`${GIT?.text ?? 'git'} does not know config hooks (2.54+)`);
}

async function applyAndExpectClean(r: Repo, markers: string): Promise<void> {
  const before = await snapRepo(r.repo);
  const res = await applyAttempt(applyOpts(r) as never);
  expect(res.branch).toBe('atlas/fix-1');
  expect(await listDir(markers), 'a config hook ran during Apply').toEqual([]);
  expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
}

describe.skipIf(SKIP)('F3 config hooks (hook.<name>.event + .command) never run during Apply', () => {
  for (const event of EVENTS) {
    it(`${event}: a hook in .git/config`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      defineHook(r, markers, 'probe', [event]);
      await needControl(r, markers, event, skip);
      await applyAndExpectClean(r, markers);
    });

    it(`${event}: a hook that comes in through include.path (a file in the repo)`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      const inc = join(r.repo, '.git', 'extra-hooks.cfg');
      defineHook(r, markers, 'probe', [event], { file: inc });
      r.g('config', 'include.path', inc);
      await needControl(r, markers, event, skip);
      await applyAndExpectClean(r, markers);
    });

    it(`${event}: a hook that comes in through includeIf "gitdir:"`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      const inc = join(r.repo, '.git', 'cond-hooks.cfg');
      defineHook(r, markers, 'probe', [event], { file: inc });
      // u19: a `gitdir:` pattern is a glob where `\` escapes, so Git for Windows only matches it with forward slashes
      r.g('config', `includeIf.gitdir:${fwd(join(r.repo, '.git'))}.path`, inc);
      await needControl(r, markers, event, skip);
      await applyAndExpectClean(r, markers);
    });

    it(`${event}: a hook in the GLOBAL config (HOME)`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      const rc = join(env.box().home, '.gitconfig');
      defineHook(r, markers, 'probe', [event], { file: rc });
      try {
        await needControl(r, markers, event, skip);
        await applyAndExpectClean(r, markers);
      } finally {
        await rm(rc, { force: true });
      }
    });

    it(`${event}: hook.<name>.enabled=true in the repo does not turn it back on`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      defineHook(r, markers, 'probe', [event]);
      r.g('config', 'hook.probe.enabled', 'true');
      await needControl(r, markers, event, skip);
      await applyAndExpectClean(r, markers);
    });
  }

  it('one hook with BOTH events, and two more hooks (a name that differs only in case): none runs', async ({ skip }) => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    defineHook(r, markers, 'both', EVENTS, { tag: 'both' });
    defineHook(r, markers, 'Probe', ['reference-transaction'], { tag: 'upper' });
    defineHook(r, markers, 'probe', ['post-index-change'], { tag: 'lower' });
    await needControl(r, markers, 'reference-transaction', skip);
    await applyAndExpectClean(r, markers);
  });

  it('a config with no hook at all, and with only hook.jobs (not a hook name): Apply works as before', async () => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    r.g('config', 'hook.jobs', '2');
    await applyAndExpectClean(r, markers);
  });

  // AC2: names that need care in a key
  for (const [label, name] of [
    ['an equals sign', 'a=b'],
    ['a space', 'with space'],
    ['a dot', 'a.b'],
    ['unicode', 'ünï-日本'],
    ['a quote and a dollar sign', `it's $HOME`],
    ['an empty name', ''],
  ] as const) {
    it(`AC2 a hook name with ${label} is switched off too`, async ({ skip }) => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      defineHook(r, markers, name, EVENTS);
      await needControl(r, markers, 'reference-transaction', skip);
      await applyAndExpectClean(r, markers);
    });
  }

  it('GIT_CONFIG_COUNT / KEY / VALUE of the PARENT process do not reach git (a hook defined only there never exists)', async () => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    const poison: Record<string, string> = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'hook.envhook.event',
      GIT_CONFIG_VALUE_0: 'reference-transaction',
      GIT_CONFIG_KEY_1: 'hook.envhook.command',
      GIT_CONFIG_VALUE_1: `touch '${join(markers, 'env-hook')}'`,
    };
    for (const [k, v] of Object.entries(poison)) env.set(k, v);
    try {
      const res = await applyAttempt(applyOpts(r) as never);
      expect(res.branch).toBe('atlas/fix-1');
    } finally {
      for (const k of Object.keys(poison)) env.set(k, undefined);
    }
    expect(await listDir(markers)).toEqual([]);
  });

  it('a hook that is only named in a sub-folder repo root (Apply in a folder of the repo) is off too', async ({ skip }) => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo({ sub: 'proj' });
    defineHook(r, markers, 'probe', EVENTS);
    await needControl(r, markers, 'reference-transaction', skip);
    await applyAndExpectClean(r, markers);
  });
});

describe.skipIf(SKIP)('AC3 F3: the list of config hooks cannot be read -> Apply stops, no new ref', () => {
  type Reply = { fail: { code?: number | null; killed?: boolean } } | { stdout: string | Buffer };
  /** an execFile seam that answers the `git config ... --list` call (the hook-list read) with `reply`; everything else is the real git */
  const answering = (reply: Reply, seen: string[][] = []): Exec =>
    ((cmd: string, args: string[], opts: unknown, cb: (e: unknown, o: Buffer, s: Buffer) => void) => {
      let i = 0;
      while (args[i] === '-c') i += 2;
      if (args[i] === 'config' && args.includes('--list')) {
        seen.push(args.slice(i));
        queueMicrotask(() => {
          if ('fail' in reply) cb(Object.assign(new Error('x'), reply.fail), Buffer.alloc(0), Buffer.alloc(0));
          else cb(null, Buffer.isBuffer(reply.stdout) ? reply.stdout : Buffer.from(reply.stdout), Buffer.alloc(0));
        });
        return { stdin: { on: () => undefined, end: () => undefined } } as never;
      }
      return execFile(cmd, args, opts as never, cb as never);
    }) as unknown as Exec;

  const cases: [string, Reply][] = [
    ['exit 128 (git cannot read its config)', { fail: { code: 128 } }],
    ['exit 2', { fail: { code: 2 } }],
    ['a timeout', { fail: { killed: true, code: null } }],
    ['no exit code at all', { fail: { code: null } }],
    ['output that is not NUL-terminated', { stdout: 'hook.probe.event' }],
    ['exit 1 (with --list it never means "no hook")', { fail: { code: 1 } }],
    ['empty output', { stdout: '' }],
    ['output without our own -c keys (git did not list the whole config)', { stdout: 'core.bare\0' }],
    ['output with only some of our -c keys', { stdout: `${OVERRIDE_KEYS.slice(1).join('\0')}\0` }],
  ];
  for (const [label, reply] of cases) {
    it(`${label}: an apply.* code, no atlas ref, no temp index, working tree unchanged`, async () => {
      const r = await makeRepo();
      const before = await snapRepo(r.repo);
      const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: answering(reply) }));
      expect(e).not.toBeNull();
      expect(e!.code).toMatch(/^apply\./);
      expect(atlasRefs(r)).toEqual([]);
      expect((await readdir(env.box().tmpdir)).filter((n) => n.startsWith('atlas-idx-'))).toEqual([]);
      expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
    });
  }

  it('a full list without any hook key means "no hook" and is NOT an error; a key that is not valid UTF-8 outside `hook.` is not read', async () => {
    const r = await makeRepo();
    // u18 (reviewer u16): a raw 0xff byte, as git prints it. A JS string '\xff' would become the valid UTF-8 pair C3 BF in Buffer.from.
    const raw = Buffer.concat([Buffer.from(listOf()), Buffer.from('remote.a'), Buffer.from([0xff]), Buffer.from('b.url\0hookx.y.event\0')]);
    expect(raw.includes(Buffer.from([0x61, 0xff, 0x62]))).toBe(true);
    expect(raw.includes(Buffer.from([0xc3, 0xbf]))).toBe(false);
    const res = await applyAttempt(applyOpts(r) as never, { execFile: answering({ stdout: raw }) });
    expect(res.branch).toBe('atlas/fix-1');
  });

  it('the hook-list read uses a fixed argument list (no shell, no user text) and the same -c overrides', async () => {
    const r = await makeRepo();
    const seen: string[][] = [];
    await applyAttempt(applyOpts(r) as never, { execFile: answering({ stdout: listOf() }, seen) });
    expect(seen.length).toBeGreaterThan(0);
    for (const a of seen) expect(a).toEqual(['config', '--null', '--name-only', '--list']);
  });

  it('a hook list that names a hook: the next git call gets it switched off (the env is set by the fixer, not by `-c`)', async () => {
    const r = await makeRepo();
    const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const spy = ((cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }, cb: (e: unknown, o: Buffer, s: Buffer) => void) => {
      calls.push({ args, env: opts.env });
      let i = 0;
      while (args[i] === '-c') i += 2;
      if (args[i] === 'config' && args.includes('--list')) {
        queueMicrotask(() => cb(null, Buffer.from(listOf('hook.a=b.event', 'hook.a=b.command', 'hook.x.y.event')), Buffer.alloc(0)));
        return { stdin: { on: () => undefined, end: () => undefined } } as never;
      }
      return execFile(cmd, args, opts as never, cb as never);
    }) as unknown as Exec;
    await applyAttempt(applyOpts(r) as never, { execFile: spy });
    const real = calls.filter((c) => !c.args.includes('--list'));
    expect(real.length).toBeGreaterThan(0);
    for (const c of real) {
      expect(c.env['GIT_CONFIG_COUNT']).toBe('2');
      const pairs = new Map([0, 1].map((n) => [c.env[`GIT_CONFIG_KEY_${n}`], c.env[`GIT_CONFIG_VALUE_${n}`]]));
      expect(pairs).toEqual(
        new Map([
          ['hook.a=b.enabled', 'false'],
          ['hook.x.y.enabled', 'false'],
        ]),
      );
      expect(c.args.join(' ')).not.toContain('enabled');
    }
  });
});

describe.skipIf(SKIP)('u16 (T6, macOS) a pattern search that answers "no such key" can not switch the guard off', () => {
  // On macOS (T6) Apply did not stop for a hook with an overlong-encoded name: the old read (`--get-regexp '^hook\\.'`) answered exit 1
  // ("no such key") there (u16 probe, CI run 47321403566). Here a seam makes EVERY pattern search answer that. The hook list must not depend on it: Apply stops, and the hook never runs.
  const patternSaysNothing: Exec = ((cmd: string, args: string[], opts: unknown, cb: (e: unknown, o: Buffer, s: Buffer) => void) => {
    if (args.includes('--get-regexp')) {
      queueMicrotask(() => cb(Object.assign(new Error('no such key'), { code: 1 }), Buffer.alloc(0), Buffer.alloc(0)));
      return { stdin: { on: () => undefined, end: () => undefined } } as never;
    }
    return execFile(cmd, args, opts as never, cb as never);
  }) as unknown as Exec;

  it('a hook with a valid name: switched off, Apply works, the hook never runs (the control fires it; skipped on a git before config hooks)', async ({ skip }) => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    defineHook(r, markers, 'probe', EVENTS);
    await needControl(r, markers, 'reference-transaction', skip);
    const before = await snapRepo(r.repo);
    const res = await applyAttempt(applyOpts(r) as never, { execFile: patternSaysNothing });
    expect(res.branch).toBe('atlas/fix-1');
    expect(await listDir(markers), 'a config hook ran during Apply').toEqual([]);
    expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
  });

  it('a hook with an overlong-encoded name: apply.git, no atlas ref, the hook never runs', async () => {
    const markers = await tmp('atlas-mk-');
    const r = await makeRepo();
    await appendFile(
      join(r.repo, '.git', 'config'),
      Buffer.concat([Buffer.from('[hook "'), Buffer.from([0xc0, 0xaf]), Buffer.from(`"]\n\tevent = reference-transaction\n\tcommand = touch '${fwd(join(markers, 'raw-hook'))}'\n`)]),
    );
    const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: patternSaysNothing }));
    expect(e?.code).toBe('apply.git');
    expect(atlasRefs(r)).toEqual([]);
    expect(await listDir(markers), 'a config hook ran during Apply').toEqual([]);
  });
});

describe('F3 wiring: only runGitGuarded may start git outside git.ts', () => {
  it('no file in packages/fixer/src but git.ts mentions runGit directly (they must use runGitGuarded)', async () => {
    const offenders: string[] = [];
    for (const f of await readdir(FIXER_SRC)) {
      if (!f.endsWith('.ts') || f === 'git.ts') continue;
      const text = await readFile(join(FIXER_SRC, f), 'utf8');
      if (/\brunGit\b/.test(text) || /node:child_process/.test(text)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});

describe.skipIf(SKIP)('B1 (U10-01) a hook name that is not valid UTF-8 can not be switched off exactly, so Apply stops', () => {
  // real git, real bytes in .git/config: git keeps them as they are and prints them as they are; a lossy decode would turn the 0xff into
  // U+FFFD and switch off a DIFFERENT name, while the real hook stays on
  const rawHook = async (r: Repo, markers: string, name: Buffer): Promise<void> => {
    await appendFile(
      join(r.repo, '.git', 'config'),
      Buffer.concat([
        Buffer.from('[hook "'),
        name,
        // u19: raw config text, where `\` is an escape: forward slashes
        Buffer.from(`"]\n\tevent = reference-transaction\n\tevent = post-index-change\n\tcommand = touch '${fwd(join(markers, 'raw-hook'))}'\n`),
      ]),
    );
  };
  /** u16: what this system's git prints for the hook name, by the old read (pattern) and the new one (whole list); for the CI log of every system */
  const probe = (r: Repo): string => {
    const run = (args: string[]): string => {
      const p = spawnSync('git', [...GIT_OVERRIDES, ...args], { cwd: r.repo, env: process.env });
      const hooks = (p.stdout ?? Buffer.alloc(0)).toString('latin1').split('\0').filter((k) => k.startsWith('hook.'));
      return `exit ${p.status}, hook keys ${JSON.stringify(hooks.map((k) => Buffer.from(k, 'latin1').toString('hex')))}`;
    };
    return `git --get-regexp: ${run(['config', '--null', '--name-only', '--get-regexp', '^hook\\.'])}; git --list: ${run(['config', '--null', '--name-only', '--list'])}; LANG=${process.env['LANG'] ?? '-'} LC_ALL=${process.env['LC_ALL'] ?? '-'}`;
  };
  for (const [label, name] of [
    ['a lone 0xff byte', Buffer.from([0x61, 0xff, 0x62])],
    ['a truncated multi-byte sequence', Buffer.from([0x61, 0xe6, 0x97])],
    ['an overlong encoding', Buffer.from([0xc0, 0xaf])],
  ] as const) {
    it(`${label} in the subsection: apply.git, no atlas ref, no temp index, no marker, working tree unchanged`, async () => {
      const markers = await tmp('atlas-mk-');
      const r = await makeRepo();
      await rawHook(r, markers, name);
      const before = await snapRepo(r.repo);
      const why = probe(r);
      process.stderr.write(`u16 probe B1 ${label}: ${why}\n`);
      const e = await thrown(applyAttempt(applyOpts(r) as never));
      expect(e?.code, why).toBe('apply.git');
      expect(atlasRefs(r)).toEqual([]);
      expect((await readdir(env.box().tmpdir)).filter((n) => n.startsWith('atlas-idx-'))).toEqual([]);
      expect(await listDir(markers), 'a config hook ran during Apply').toEqual([]);
      expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
    });
  }
});
