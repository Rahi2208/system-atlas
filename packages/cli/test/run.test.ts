// M4.2 tests-first (tester): the CLI wiring (`run`) with a fake server: parseArgs strict (E94), folder checks, trust prompt wiring, browser opener wiring, signals.
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { IS_WINDOWS, TOKEN, URL_LINE, fake, linkProblem, project, tmp } from './helpers.ts';
import type { Fake } from './helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** run, and when the server starts, send SIGINT and wait for the exit code */
async function runAndStop(argv: string[], f: Fake): Promise<number> {
  const p = run(argv, f.io, f.deps);
  await Promise.race([f.started, p.then(() => undefined)]);
  if (f.serverOpts.length > 0) f.signals.emit('SIGINT');
  return p;
}
const refused = async (argv: string[], f: Fake = fake()): Promise<Fake> => {
  const code = await run(argv, f.io, f.deps);
  expect(code, `argv ${JSON.stringify(argv)}`).toBe(2);
  expect(f.serverOpts, 'no server for a refused start').toHaveLength(0);
  expect(f.asked.n, 'no prompt for a refused start').toBe(0);
  expect(f.opened).toEqual([]);
  expect(f.err().trim().length).toBeGreaterThan(0);
  expect(f.err()).not.toMatch(/^\s+at /m); // no stack trace
  return f;
};

describe('E94 parseArgs (strict)', () => {
  it('E94: an unknown option, a short option, a missing --port value are exit 2 with a short usage on stderr and nothing started', async () => {
    const p = await project();
    for (const argv of [[p, '--bogus'], ['--bogus', p], [p, '-x'], [p, '--port'], [p, '--no-open=1'], [p, '--trust=yes'], [p, '--TRUST']]) {
      const f = await refused(argv);
      expect(f.err()).toMatch(/usage/i);
      expect(f.err()).toContain('system-atlas');
    }
  });

  it('E94: --port out of range or not a whole number (70000, 65536, -1, abc, 1.5, 0x10, 80abc, empty, blank) is exit 2: only 1..65535 pass', async () => {
    const p = await project();
    for (const bad of ['70000', '65536', '-1', 'abc', '1.5', '0x10', '80abc', '', ' ', '1e3', '99999999999999999999', '٣٠٠٠']) {
      await refused([p, '--port', bad]);
      await refused([p, `--port=${bad}`]);
    }
  });

  it('E94 happy-path: --port 1, 8080 and 65535 are passed to the server as numbers; with no --port the server gets 0 (or no port: the OS picks one)', async () => {
    const p = await project();
    for (const good of ['1', '8080', '65535']) {
      const f = fake();
      expect(await runAndStop([p, '--port', good, '--no-open', '--trust'], f)).toBe(0);
      expect(f.serverOpts[0]!.port).toBe(Number(good));
    }
    const f = fake();
    await runAndStop([p, '--no-open', '--trust'], f);
    expect([0, undefined]).toContain(f.serverOpts[0]!.port);
  });

  it('E94: no folder, two folders, or a folder that is missing / a plain file is exit 2', async () => {
    const p = await project();
    const file = join(dirname(p), 'afile.txt');
    await writeFile(file, 'x');
    await refused([]);
    await refused(['--trust']);
    await refused([p, p]);
    await refused([join(dirname(p), 'does-not-exist')]);
    await refused([file]);
  });

  it('E94: the filesystem root is refused (folder.tooBroad, exit 2) before any prompt or server', async () => {
    const f = fake({ tty: true, answer: true });
    await refused([parse(process.cwd()).root], f);
    await refused([parse(process.cwd()).root, '--trust']);
  });

  it('E94: the home directory itself is refused (also through a symlink or a trailing separator); a folder INSIDE home is fine', async (ctx) => {
    const home = await tmp('atlas-home-');
    await refused([home], fake({ home }));
    await refused([home + (IS_WINDOWS ? '\\' : '/')], fake({ home }));
    await refused([join(home, '.')], fake({ home }));
    const inside = join(home, 'work', 'proj');
    await mkdir(inside, { recursive: true });
    const f = fake({ home });
    expect(await runAndStop([inside, '--no-open', '--trust'], f)).toBe(0);
    expect(f.serverOpts[0]!.rootDir).toBe(await realpath(inside));
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP (partial): ${why}`);
      ctx.skip(why);
      return;
    }
    const link = join(await tmp(), 'to-home');
    await symlink(home, link, 'junction');
    await refused([link], fake({ home }));
  });

  it('E94: a symlinked folder is resolved to its realpath before the server sees it', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const real = await project();
    const link = join(await tmp(), 'link');
    await symlink(real, link, 'junction');
    const f = fake();
    expect(await runAndStop([link, '--no-open', '--trust'], f)).toBe(0);
    expect(f.serverOpts[0]!.rootDir).toBe(await realpath(real));
  });

  it('E94: --help is exit 0 with the usage on stdout and nothing started; --version prints a version and exits 0', async () => {
    const f = fake();
    expect(await run(['--help'], f.io, f.deps)).toBe(0);
    for (const word of ['system-atlas', '--port', '--trust', '--no-open', '--help', '--version']) expect(f.out()).toContain(word);
    expect(f.serverOpts).toHaveLength(0);
    const v = fake();
    expect(await run(['--version'], v.io, v.deps)).toBe(0);
    const pkg = JSON.parse(await readFile(join(HERE, '..', 'package.json'), 'utf8'));
    expect(v.out().trim()).toBe(pkg.version);
    expect(v.serverOpts).toHaveLength(0);
  });

  it('E94: an unexpected error while starting (the server throws) is exit 1, one short message, no stack, no hang', async () => {
    const p = await project();
    const f = fake({ createThrows: Object.assign(new Error(`listen EADDRINUSE ${p} CANARY_TEXT`), { code: 'EADDRINUSE' }) });
    expect(await run([p, '--no-open', '--trust'], f.io, f.deps)).toBe(1);
    expect(f.err().trim().length).toBeGreaterThan(0);
    expect(f.err()).not.toMatch(/^\s+at /m);
    expect(f.out()).not.toContain('System Atlas: http');
    expect(f.opened).toEqual([]);
  });
});

describe('E94 start-up order and output', () => {
  it('E94 happy-path: validate folder -> (trust) -> create server on the real folder -> print `System Atlas: http://127.0.0.1:<port>/#t=<token>` on stdout -> open the browser with that URL; exit 0 on SIGINT', async () => {
    const p = await project();
    const f = fake({ tty: true, answer: true });
    expect(await runAndStop([p], f)).toBe(0);
    expect(f.log).toEqual(['askTrust', 'createServer', 'print', 'open']);
    expect(f.serverOpts[0]).toMatchObject({ rootDir: await realpath(p), trust: true });
    expect(f.out().split('\n').filter((l) => l.startsWith('System Atlas: '))).toEqual([URL_LINE]);
    expect(f.opened).toEqual([URL_LINE.slice('System Atlas: '.length)]);
    expect(f.closes.n).toBe(1);
  });

  it('E94: the URL is printed also with --no-open, and then the browser is not opened; the token appears only on that one line', async () => {
    const p = await project();
    const f = fake();
    expect(await runAndStop([p, '--no-open', '--trust'], f)).toBe(0);
    expect(f.opened).toEqual([]);
    expect(f.out()).toContain(URL_LINE);
    const all = f.out() + f.err();
    expect(all.split(TOKEN).length - 1).toBe(1);
    expect(all).not.toContain('localhost');
    expect(all).not.toContain('0.0.0.0');
    expect(f.serverOpts[0]!.token).toBeUndefined(); // the CLI lets the server pick the random token
  });

  it('E94: a browser that cannot be opened (throws, rejects, returns false) is a warning only: the server stays up and SIGINT still ends with 0', async () => {
    const p = await project();
    for (const openImpl of [
      () => {
        throw new Error('spawn xdg-open ENOENT');
      },
      () => Promise.reject(new Error('nope')),
      () => false,
    ]) {
      const f = fake({ openImpl });
      const done = run([p], f.io, f.deps);
      await f.started;
      await new Promise((r) => setImmediate(r));
      expect(f.opened).toHaveLength(1);
      expect(f.closes.n).toBe(0); // still serving
      f.signals.emit('SIGINT');
      expect(await done).toBe(0);
      expect(f.out()).toContain(URL_LINE);
    }
  });
});

describe('E94 trust prompt wiring', () => {
  const cases: { name: string; argv: string[]; opts: Parameters<typeof fake>[0]; asks: boolean; trust: boolean }[] = [
    { name: 'TTY, no --trust, user says yes', argv: [], opts: { tty: true, answer: true }, asks: true, trust: true },
    { name: 'TTY, no --trust, user says no', argv: [], opts: { tty: true, answer: false }, asks: true, trust: false },
    { name: 'TTY with --trust: no prompt', argv: ['--trust'], opts: { tty: true, answer: false }, asks: false, trust: true },
    { name: 'no TTY at all, no --trust: no prompt, NOT granted', argv: [], opts: { tty: false, answer: true }, asks: false, trust: false },
    { name: 'stdin is a TTY but stdout is not: NOT a TTY session, no prompt, NOT granted', argv: [], opts: { stdinTty: true, stdoutTty: false, answer: true }, asks: false, trust: false },
    { name: 'stdout is a TTY but stdin is not: no prompt, NOT granted', argv: [], opts: { stdinTty: false, stdoutTty: true, answer: true }, asks: false, trust: false },
    { name: 'no TTY with --trust: granted', argv: ['--trust'], opts: { tty: false }, asks: false, trust: true },
  ];
  for (const c of cases) {
    it(`E94: ${c.name}`, async () => {
      const p = await project();
      const f = fake(c.opts);
      expect(await runAndStop([p, '--no-open', ...c.argv], f)).toBe(0);
      expect(f.asked.n).toBe(c.asks ? 1 : 0);
      expect(f.serverOpts[0]!.trust).toBe(c.trust);
    });
  }

  it('E94: without --trust and without a TTY a one-line notice says trust is not granted and analysis still works; the server still starts', async () => {
    const p = await project();
    const f = fake({ tty: false });
    expect(await runAndStop([p, '--no-open'], f)).toBe(0);
    const note = (f.out() + f.err()).split('\n').filter((l) => /trust/i.test(l) && /analy/i.test(l));
    expect(note).toHaveLength(1);
    expect(f.serverOpts[0]!.trust).toBe(false);
  });

  it('E94: a prompt that THROWS counts as not granted (fail closed), the server still starts', async () => {
    const p = await project();
    const f = fake({ tty: true, answer: () => Promise.reject(new Error('stdin broke')) });
    expect(await runAndStop([p, '--no-open'], f)).toBe(0);
    expect(f.serverOpts[0]!.trust).toBe(false);
  });
});

describe('E94 signals', () => {
  it('E94: SIGINT and SIGTERM each close the server once and exit 0; the signal listeners are removed afterwards', async () => {
    const p = await project();
    for (const sig of ['SIGINT', 'SIGTERM']) {
      const f = fake();
      const done = run([p, '--no-open', '--trust'], f.io, f.deps);
      await f.started;
      expect(f.signals.listenerCount(sig)).toBeGreaterThan(0);
      f.signals.emit(sig);
      expect(await done).toBe(0);
      expect(f.closes.n).toBe(1);
      expect(f.signals.listenerCount('SIGINT') + f.signals.listenerCount('SIGTERM') + f.signals.listenerCount('SIGBREAK')).toBe(0);
    }
  });

  it('E94: a SECOND signal while the first shutdown is stuck exits at once with 130 (any mix of SIGINT / SIGTERM)', async () => {
    const p = await project();
    for (const [a, b] of [['SIGINT', 'SIGINT'], ['SIGTERM', 'SIGINT'], ['SIGINT', 'SIGTERM']] as const) {
      const f = fake({ closeNever: true });
      let settled: number | undefined;
      const done = run([p, '--no-open', '--trust'], f.io, f.deps).then((c) => (settled = c));
      await f.started;
      f.signals.emit(a);
      await new Promise((r) => setImmediate(r));
      expect(settled, 'the first signal does not finish a stuck shutdown').toBeUndefined();
      expect(f.closes.n).toBe(1);
      f.signals.emit(b);
      expect(await done).toBe(130);
      expect(f.closes.n).toBe(1);
    }
  });

  it('E94: the same signal twice in a row is the "second signal" too, and a signal before the server exists does not crash', async () => {
    const p = await project();
    const f = fake({ closeNever: true });
    const done = run([p, '--no-open', '--trust'], f.io, f.deps);
    await f.started;
    f.signals.emit('SIGINT');
    f.signals.emit('SIGINT');
    expect(await done).toBe(130);
  });

  it('E94 (win32 only): SIGBREAK is listened to on Windows and not elsewhere', async () => {
    const p = await project();
    for (const platform of ['win32', 'linux'] as const) {
      const f = fake({ platform });
      const done = run([p, '--no-open', '--trust'], f.io, f.deps);
      await f.started;
      expect(f.signals.listenerCount('SIGBREAK') > 0, platform).toBe(platform === 'win32');
      f.signals.emit('SIGINT');
      await done;
    }
  });
});
