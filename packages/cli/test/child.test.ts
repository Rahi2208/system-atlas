// M4.2 tests-first (tester): exit criterion 4. ONE real CLI child process on a COPY of fixtures/team-chat: `--no-open --trust`.
// It prints the URL, serves the API with the token, exits 0 on SIGINT with no process left and no temp folder left (POSIX; Windows has no SIGINT for a child: the signal part is skipped there).
import { spawn } from 'node:child_process';
import { cp, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { IS_WINDOWS, realClearTimeout, realSetTimeout, tmp } from './helpers.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const BIN = join(REPO, 'packages', 'cli', 'src', 'bin.ts');
const FIXTURE = join(REPO, 'fixtures', 'team-chat');
const LINE = /^System Atlas: (http:\/\/127\.0\.0\.1:([0-9]{1,5}))\/#t=([A-Za-z0-9_-]{43})$/m;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const until = async <T>(fn: () => Promise<T | undefined> | T | undefined, what: string, ms = 90_000, dead?: () => string | undefined): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    const gone = dead?.();
    if (gone !== undefined) throw new Error(`the child ended while waiting for: ${what} (${gone})`);
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => realSetTimeout(r, 25));
  }
};

describe('E94 / exit criterion 4: the real CLI as a child process', () => {
  it(
    'E94: prints the URL line, serves /api/session and /api/graph with the token (401 without), and on SIGINT exits 0 with the port closed, no process left and the temp folder empty',
    async () => {
      const project = join(await tmp(), 'team-chat');
      await cp(FIXTURE, project, { recursive: true });
      const tmpHome = await tmp('atlas-cli-tmp-'); // the child's TMPDIR: whatever the server makes there must be gone after the exit
      const tsx = createRequire(join(REPO, 'package.json')).resolve('tsx');
      expect(tsx.length).toBeGreaterThan(0);
      const child = spawn(process.execPath, ['--import', 'tsx', BIN, project, '--no-open', '--trust'], {
        cwd: REPO,
        env: { ...process.env, TMPDIR: tmpHome, TEMP: tmpHome, TMP: tmpHome, BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (err += String(d)));
      let endInfo: string | undefined;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) =>
        child.once('exit', (code, signal) => {
          endInfo = `exit code ${code}, signal ${signal}, stderr: ${err.replace(/\s+/g, ' ').slice(0, 200)}`;
          ok({ code, signal });
        }),
      );
      const guard = realSetTimeout(() => child.kill('SIGKILL'), 150_000);
      try {
        const m = await until(() => LINE.exec(out.replace(/\r\n/g, '\n')) ?? undefined, 'the URL line on stdout', 90_000, () => endInfo);
        const [, base, port, token] = m;
        expect(base).toBe(`http://127.0.0.1:${port}`);
        expect(out.split(token!).length - 1).toBe(1); // the token is printed once
        expect(err).not.toContain(token!);

        // the API answers with the token and refuses without it
        const noTok = await fetch(`${base}/api/session`);
        expect(noTok.status).toBe(401);
        const ses = await fetch(`${base}/api/session`, { headers: { Authorization: `Bearer ${token}` } });
        expect(ses.status).toBe(200);
        expect(await ses.json()).toMatchObject({ apiVersion: 1, trust: { granted: true }, project: { name: 'team-chat' } });
        await until(async () => {
          const g = await fetch(`${base}/api/graph`, { headers: { Authorization: `Bearer ${token}` } });
          return g.status === 200 ? true : undefined;
        }, 'the automatic analysis to finish', 90_000, () => endInfo);

        if (IS_WINDOWS) {
          console.warn('SKIP (partial): Node cannot deliver SIGINT to a child on Windows; the signal part of this test is skipped there (spec, E94)');
          child.kill();
          await exited;
          return;
        }
        expect((await readdir(tmpHome)).filter((n) => n.startsWith('atlas-server-'))).toHaveLength(1); // while it runs the server's temp folder exists (so the check after the exit is not vacuous)
        const pid = child.pid!;
        child.kill('SIGINT');
        const end = await exited;
        expect(end, `stderr: ${err.slice(0, 300)}`).toEqual({ code: 0, signal: null });
        expect(isAlive(pid)).toBe(false);
        await expect(fetch(`${base}/api/session`)).rejects.toBeTruthy(); // the port is closed
        expect((await readdir(tmpHome)).filter((n) => n.startsWith('atlas-'))).toEqual([]); // the server's temp folder (atlas-server-*) is gone (tsx keeps its own tsx-* folder there; that is not ours)
        expect(err).not.toMatch(/^\s+at /m);
      } finally {
        realClearTimeout(guard);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    },
    200_000,
  );

  it('E94: the child exits 2 for a bad option and for a missing folder, without ever opening a port', async () => {
    for (const args of [['--bogus'], [join(await tmp(), 'nope'), '--no-open']]) {
      const child = spawn(process.execPath, ['--import', 'tsx', BIN, ...args], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (err += String(d)));
      const code = await new Promise<number | null>((ok) => child.once('exit', (c) => ok(c)));
      expect(code, `stderr: ${err.replace(/\s+/g, ' ').slice(0, 200)}`).toBe(2);
      expect(out).not.toContain('System Atlas: http');
    }
  }, 60_000);
});
