/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tester pass 2: the CLI wiring under hostile conditions (fake server, fake signals).
import { describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { TOKEN, fake, project } from './helpers.ts';

describe('E94 trust gate: only a real `true` grants', () => {
  it('E94: an askTrust that returns something truthy but not `true` (the string "yes", 1, an object, undefined, null) is NOT granted', async () => {
    const p = await project();
    for (const v of ['yes', 'y', 1, {}, [], undefined, null, 'true']) {
      const f = fake({ tty: true, answer: (() => Promise.resolve(v)) as any });
      const done = run([p, '--no-open'], f.io, f.deps);
      await f.started;
      f.signals.emit('SIGINT');
      expect(await done).toBe(0);
      expect(f.serverOpts[0]!.trust, `answer ${JSON.stringify(v)}`).toBe(false);
    }
  });

  it('E94: --trust given twice or with other flags is still just `true`; `--trust` never reaches the server as anything else', async () => {
    const p = await project();
    const f = fake({ tty: false });
    const done = run([p, '--no-open', '--trust', '--trust'], f.io, f.deps);
    await f.started;
    f.signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(f.serverOpts[0]!.trust).toBe(true);
  });
});

describe('E94 signals at odd moments', () => {
  it('E94: a signal while the trust prompt waits: exit 0, no server is ever created, the listeners are removed', async () => {
    const p = await project();
    let release!: (v: boolean) => void;
    const f = fake({ tty: true, answer: () => new Promise<boolean>((ok) => (release = ok)) });
    const done = run([p, '--no-open'], f.io, f.deps);
    while (f.asked.n === 0) await new Promise((r) => setImmediate(r));
    f.signals.emit('SIGINT');
    release(true); // a late "yes" must not start anything
    expect(await done).toBe(0);
    expect(f.serverOpts).toHaveLength(0);
    expect(f.signals.listenerCount('SIGINT')).toBe(0);
    expect(f.signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('E94: a signal while the server is still starting: the server is closed as soon as it exists, exit 0, no URL is opened in the browser', async () => {
    const p = await project();
    const f = fake({ tty: false });
    const orig = f.deps.createAtlasServer!;
    let release!: () => void;
    f.deps.createAtlasServer = async (o) => {
      await new Promise<void>((ok) => (release = ok));
      return orig(o);
    };
    const done = run([p, '--no-open', '--trust'], f.io, f.deps);
    while (release === undefined) await new Promise((r) => setImmediate(r));
    f.signals.emit('SIGINT');
    release();
    expect(await done).toBe(0);
    expect(f.closes.n).toBe(1);
    expect(f.opened).toEqual([]);
  });

  it('E94: a server whose close() REJECTS ends with exit 1, once, no stack trace', async () => {
    const p = await project();
    const f = fake({ tty: false });
    const orig = f.deps.createAtlasServer!;
    f.deps.createAtlasServer = async (o) => ({ ...(await orig(o)), close: () => Promise.reject(new Error('boom /secret/path')) });
    const done = run([p, '--no-open', '--trust'], f.io, f.deps);
    await f.started;
    f.signals.emit('SIGINT');
    expect(await done).toBe(1);
    expect(f.err()).not.toContain('/secret/path');
    expect(f.err()).not.toMatch(/^\s+at /m);
  });

  it('E94: a server that fails to start with a message holding a path and a token-looking text prints only the error CODE (EADDRINUSE), not the message', async () => {
    const p = await project();
    const f = fake({ tty: false, createThrows: Object.assign(new Error(`listen failed for ${p} ${TOKEN}`), { code: 'EADDRINUSE' }) });
    expect(await run([p, '--no-open', '--trust'], f.io, f.deps)).toBe(1);
    expect(f.err()).toContain('EADDRINUSE');
    expect(f.err()).not.toContain(p);
    expect(f.err()).not.toContain(TOKEN);
    expect(f.out()).not.toContain('System Atlas: http');
    expect(f.signals.listenerCount('SIGINT')).toBe(0);
  });

  it('E94: the browser opener gets the URL with the token and nothing else, and a hostile URL from a (fake) server is handed over as is (the opener is the guard, tested in open.test.ts)', async () => {
    const p = await project();
    const f = fake({ tty: false });
    const done = run([p, '--trust'], f.io, f.deps);
    await f.started;
    f.signals.emit('SIGINT');
    await done;
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#t=[A-Za-z0-9_-]{43}$/);
  });
});
