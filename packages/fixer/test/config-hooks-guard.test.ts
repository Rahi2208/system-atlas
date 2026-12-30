import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { applyAttempt } from '../src/apply.ts';
import { GIT_OVERRIDES, OVERRIDE_KEYS, runGitGuarded } from '../src/git.ts';
import type { GitDeps } from '../src/git.ts';

const listArgs = ['config', '--null', '--name-only', '--list'];
/** a clean full list: our own -c keys, one other key, then `keys` */
const list = (...keys: (string | Buffer)[]): Buffer =>
  Buffer.concat([...OVERRIDE_KEYS, 'core.bare', ...keys].map((k) => Buffer.concat([Buffer.isBuffer(k) ? k : Buffer.from(k), Buffer.from([0])])));
const readArgs = ['rev-parse', '--show-toplevel'];
const root = new URL('../../../fixtures/team-chat/', import.meta.url);
let gitBinDir: string;

beforeAll(async () => {
  gitBinDir = await mkdtemp(join(tmpdir(), 'atlas-guard-bin-'));
  // runGit resolves an absolute executable before calling the mocked execFile.
  await writeFile(join(gitBinDir, process.platform === 'win32' ? 'git.exe' : 'git'), '');
  vi.stubEnv('PATH', gitBinDir);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(gitBinDir, { recursive: true, force: true });
});

type Reply = (args: string[]) => { out?: Buffer; error?: Error };

function mockGit(reply: Reply) {
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const execFile = ((
    _file: string,
    argv: string[],
    options: { env: NodeJS.ProcessEnv },
    done: (error: Error | null, stdout: Buffer, stderr: Buffer) => void,
  ) => {
    const args = argv.slice(GIT_OVERRIDES.length);
    calls.push({ args, env: options.env });
    const { error, out } = reply(args);
    queueMicrotask(() => done(error ?? null, out ?? Buffer.alloc(0), Buffer.alloc(0)));
    return {};
  }) as unknown as NonNullable<GitDeps['execFile']>;
  return { calls, deps: { execFile } };
}

it('OVERRIDE_KEYS are the keys of every -c override, as git lists them', () => {
  expect(OVERRIDE_KEYS).toEqual(['core.fsmonitor', 'core.hookspath', 'commit.gpgsign', 'core.untrackedcache', 'core.splitindex', 'core.sshcommand', 'protocol.allow']);
  expect(OVERRIDE_KEYS.length * 2).toBe(GIT_OVERRIDES.length);
});

it('preserves distinct hook names from the config list and disables each in the child environment', async () => {
  const names = ['a=b', 'a b', 'a.b', 'salju-雪'];
  const listed = names.flatMap((name) => [`hook.${name}.event`, `hook.${name}.command`]);
  const { calls, deps } = mockGit((args) => ({
    out: args.includes('--list') ? list(...listed, 'hook.jobs') : Buffer.from('/repo\n'),
  }));

  await expect(runGitGuarded({ cwd: '.', args: readArgs }, deps)).resolves.toEqual({ ok: true, out: Buffer.from('/repo\n') });
  expect(calls.map(({ args }) => args)).toEqual([listArgs, readArgs]);
  expect(calls[1]?.env).toMatchObject({
    GIT_CONFIG_COUNT: String(names.length),
    ...Object.fromEntries(names.flatMap((name, index) => [
      [`GIT_CONFIG_KEY_${index}`, `hook.${name}.enabled`],
      [`GIT_CONFIG_VALUE_${index}`, 'false'],
    ])),
  });
});

it('allows the next Git command when the full list holds no hook key (bad bytes outside `hook.` are not read)', async () => {
  const { calls, deps } = mockGit((args) => args.includes('--list')
    ? { out: list(Buffer.from([0x72, 0x2e, 0xff, 0x2e, 0x75])) }
    : { out: Buffer.from('/repo\n') });

  await expect(runGitGuarded({ cwd: '.', args: readArgs }, deps)).resolves.toMatchObject({ ok: true });
  expect(calls.map(({ args }) => args)).toEqual([listArgs, readArgs]);
  expect(calls[1]?.env.GIT_CONFIG_COUNT).toBeUndefined();
});

it('rejects invalid UTF-8 in the list of hook keys before dispatching the next Git call', async () => {
  const invalid = list(Buffer.concat([Buffer.from('hook.'), Buffer.from([0xff]), Buffer.from('.event')]));
  const { calls, deps } = mockGit(() => ({ out: invalid }));

  const result = await runGitGuarded({ cwd: '.', args: readArgs }, deps);

  expect({ result, args: calls.map(({ args }) => args) }).toEqual({
    result: { ok: false, reason: 'hooks', status: null },
    args: [listArgs],
  });
});

it.each([
  ['config read exits 128', { error: Object.assign(new Error('config unreadable'), { code: 128 }) }],
  ['config read times out', { error: Object.assign(new Error('config timeout'), { killed: true }) }],
  ['config output hits the buffer limit', { error: Object.assign(new Error('too large'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) }],
  ['config output has no NUL terminator', { out: Buffer.from('hook.name.event') }],
  ['config read exits 1 (with --list it never means "no hook")', { error: Object.assign(new Error('exit 1'), { code: 1 }) }],
  ['config output is empty', { out: Buffer.alloc(0) }],
  ['config output lacks our own -c keys', { out: Buffer.from('core.bare\0') }],
] as const)('stops Apply before dispatching any other Git command when %s', async (_label, reply) => {
  const { calls, deps } = mockGit(() => reply);

  await expect(
    applyAttempt(
      {
        rootAbs: fileURLToPath(root),
        file: 'client/src/api.js',
        baseSha256: '0'.repeat(64),
        newText: '',
        ruleId: 'no-json-on-204',
        candidateId: 'guard-status',
      },
      deps,
    ),
  ).rejects.toMatchObject({ code: 'apply.git' });
  expect(calls.map(({ args }) => args)).toEqual([listArgs]);
});
