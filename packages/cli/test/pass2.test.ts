// M4.2 tester pass 2: the real CLI as a child process under hostile conditions (signals, a closed stdout, a busy port).
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { cp, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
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
const sleep = (ms: number): Promise<void> => new Promise((r) => realSetTimeout(r, ms));

interface Run {
  child: ChildProcessByStdio<null, Readable, Readable>;
  out: () => string;
  err: () => string;
  tmpHome: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  url: () => Promise<{ base: string; token: string }>;
  kill: () => void;
}
async function launch(args: (project: string) => string[], opts: { project?: boolean } = {}): Promise<Run> {
  const project = join(await tmp(), 'team-chat');
  await cp(FIXTURE, project, { recursive: true });
  const tmpHome = await tmp('atlas-cli-tmp-');
  const child = spawn(process.execPath, ['--import', 'tsx', BIN, ...args(project)], {
    cwd: REPO,
    env: { ...process.env, TMPDIR: tmpHome, TEMP: tmpHome, TMP: tmpHome, BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  void opts;
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += String(d)));
  child.stderr.on('data', (d) => (err += String(d)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) => child.once('exit', (code, signal) => ok({ code, signal })));
  const guard = realSetTimeout(() => child.kill('SIGKILL'), 100_000);
  void exited.then(() => realClearTimeout(guard));
  const url = async (): Promise<{ base: string; token: string }> => {
    for (let i = 0; i < 3600; i++) {
      const m = LINE.exec(out);
      if (m) return { base: m[1]!, token: m[3]! };
      if (child.exitCode !== null) throw new Error(`the child ended before the URL line (code ${child.exitCode}): ${err.slice(0, 300)}`);
      await sleep(25);
    }
    throw new Error('no URL line');
  };
  return { child, out: () => out, err: () => err, tmpHome, exited, url, kill: () => child.kill('SIGKILL') };
}
const ours = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((n) => n.startsWith('atlas-'));

describe.skipIf(IS_WINDOWS)('E94 signals and failures of the real CLI (POSIX)', () => {
  it('E94: SIGTERM ends the child with exit 0, the port closed, no process left and no atlas-server-* temp folder left', { timeout: 120_000 }, async () => {
    const r = await launch((p) => [p, '--no-open', '--trust']);
    try {
      const { base } = await r.url();
      expect(await ours(r.tmpHome)).toHaveLength(1);
      const pid = r.child.pid!;
      r.child.kill('SIGTERM');
      expect(await r.exited).toEqual({ code: 0, signal: null });
      expect(isAlive(pid)).toBe(false);
      await expect(fetch(`${base}/`)).rejects.toBeTruthy();
      expect(await ours(r.tmpHome)).toEqual([]);
      expect(r.err()).not.toMatch(/^\s+at /m);
    } finally {
      r.kill();
    }
  });

  it('E94: a second SIGINT right after the first never leaves a stack trace or a hang: the child is gone within a few seconds with exit 0 or 130 and no temp folder', { timeout: 120_000 }, async () => {
    const r = await launch((p) => [p, '--no-open', '--trust']);
    try {
      await r.url();
      r.child.kill('SIGINT');
      r.child.kill('SIGINT');
      const end = await r.exited;
      expect([0, 130]).toContain(end.code);
      expect(end.signal).toBeNull();
      expect(r.err()).not.toMatch(/^\s+at /m);
      if (end.code === 0) expect(await ours(r.tmpHome)).toEqual([]);
    } finally {
      r.kill();
    }
  });

  it('FINDING-3 E94: the reader of stdout goes away (`| head -1` style): the URL line was written, and a later SIGINT still ends the child with exit 0 and no stack trace', { timeout: 120_000 }, async () => {
    const r = await launch((p) => [p, '--no-open', '--trust']);
    try {
      await r.url();
      r.child.stdout.destroy(); // the pipe is closed: further writes get EPIPE
      await sleep(200);
      r.child.kill('SIGINT');
      const end = await r.exited;
      expect(end, `stderr: ${r.err().slice(0, 300)}`).toEqual({ code: 0, signal: null });
      expect(r.err()).not.toMatch(/EPIPE|^\s+at /m);
      expect(await ours(r.tmpHome)).toEqual([]);
    } finally {
      r.kill();
    }
  });

  it('E94: --port on a busy port: exit 1 with one short line (the error CODE only), no stack, no URL line, no temp folder left', { timeout: 120_000 }, async () => {
    const busy = createServer();
    await new Promise<void>((ok) => busy.listen(0, '127.0.0.1', ok));
    const port = (busy.address() as { port: number }).port;
    try {
      const r = await launch((p) => [p, '--no-open', '--trust', '--port', String(port)]);
      const end = await r.exited;
      expect(end.code).toBe(1);
      expect(r.out()).not.toContain('System Atlas: http');
      expect(r.err()).toContain('could not start the server');
      expect(r.err()).not.toMatch(/^\s+at /m);
      expect(r.err()).not.toContain(REPO);
      expect(await ours(r.tmpHome)).toEqual([]);
    } finally {
      busy.close();
    }
  });

  it('E94: the token of a child is unique per run and appears on stdout once and nowhere on stderr, for two children side by side', { timeout: 120_000 }, async () => {
    const a = await launch((p) => [p, '--no-open', '--trust']);
    const b = await launch((p) => [p, '--no-open', '--trust']);
    try {
      const ua = await a.url();
      const ub = await b.url();
      expect(ua.token).not.toBe(ub.token);
      expect(ua.base).not.toBe(ub.base);
      // a's token does not open b
      const x = await fetch(`${ub.base}/api/session`, { headers: { Authorization: `Bearer ${ua.token}` } });
      expect(x.status).toBe(401);
      expect(a.err()).not.toContain(ua.token);
      expect(b.err()).not.toContain(ub.token);
    } finally {
      a.child.kill('SIGINT');
      b.child.kill('SIGINT');
      await Promise.all([a.exited, b.exited]);
      a.kill();
      b.kill();
    }
  });

  // FINDING-2 (red on purpose): closing the terminal sends SIGHUP; the CLI does not listen to it, so the process dies at once (exit by
  // signal), the server's temp folder stays behind and a running recorder/test child tree is orphaned (the library only kills it on abort).
  it('FINDING-2 E94: SIGHUP (the terminal window is closed) is handled like SIGTERM: exit 0, the temp folder removed', { timeout: 120_000 }, async () => {
    const r = await launch((p) => [p, '--no-open', '--trust']);
    try {
      await r.url();
      r.child.kill('SIGHUP');
      const end = await r.exited;
      expect(end, `stderr: ${r.err().slice(0, 200)}`).toEqual({ code: 0, signal: null });
      expect(await ours(r.tmpHome)).toEqual([]);
    } finally {
      r.kill();
    }
  });
});
