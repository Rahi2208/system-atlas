// startApp (M3-1, M3-3, spec M3.1). Spec ids: trust gate (E11), E9, E2, E3/E28, E7, E40, order, env, readyTimeoutMs, abort.
// Every test uses free ports from freePort() and a throwaway project, so nothing collides with other tests.
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtlasError, startApp } from '../src/index.ts';
import type { RunningApp } from '../src/index.ts';
import { HTTP_APP, IS_WINDOWS, cleanupAfterAll, freePort, isAlive, makeProject, occupy, readPid, tmp, waitFor } from './helpers.ts';

cleanupAfterAll();

const running: RunningApp[] = [];
async function start(opts: Parameters<typeof startApp>[0]): Promise<RunningApp> {
  const app = await startApp(opts);
  running.push(app);
  return app;
}
import { afterEach } from 'vitest';
afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
});

const err = async (p: Promise<unknown>): Promise<AtlasError> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e, 'expected startApp to reject').toBeInstanceOf(AtlasError);
  return e as AtlasError;
};
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
const abs = (p: string): string => JSON.stringify(p);

// app sources (CommonJS, so they run in a project with no package "type")
const markerApp = (marker: string, rest = HTTP_APP): string => `require('node:fs').writeFileSync(${abs(marker)}, String(process.pid));\n${rest}`;
const NEVER_LISTENS = `setInterval(() => {}, 1000);`;
const SILENT_SOCKET = `require('node:net').createServer(() => {}).listen(Number(process.env.PORT), process.env.HOST);`;
const slowApp = (ms: number): string => `setTimeout(() => { ${HTTP_APP} }, ${ms});`;
const exitApp = (text: string): string => `process.stderr.write(${text}, () => process.exit(1));`;

describe('trust gate (E11: starting the app runs the user code)', () => {
  it.each([
    ['trust: false', { trust: false }],
    ['trust missing', {}],
    ['trust "true" (a string)', { trust: 'true' }],
    ['trust 1', { trust: 1 }],
    ['trust null', { trust: null }],
  ])('E11: %s -> trust.required, nothing is created and nothing runs', async (_n, extra) => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const marker = join(markers, 'ran');
    const root = await makeProject({ processes: [{ name: 'a', port, code: markerApp(marker) }] });
    const workRoot = await tmp('atlas-work-');
    const e = await err(startApp({ rootDir: root, workRoot, ...extra } as unknown as Parameters<typeof startApp>[0]));
    expect(e.code).toBe('trust.required');
    expect(await exists(marker)).toBe(false);
    expect(await readdir(workRoot)).toEqual([]);
    expect(await readdir(markers)).toEqual([]);
  });

  it('E11: the trust check comes FIRST (a missing folder with no trust says trust.required, not something else)', async () => {
    const e = await err(startApp({ rootDir: join(await tmp(), 'nope') } as unknown as Parameters<typeof startApp>[0]));
    expect(e.code).toBe('trust.required');
  });

  it('happy-path: trust: true starts the app, the plan is returned, copyDir is NOT the user folder', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const app = await start({ rootDir: root, trust: true });
    expect(app.plan.processes.map((p) => p.name)).toEqual(['a']);
    expect(app.plan.source).toBe('run.json');
    expect(app.copyDir).not.toBe(root);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });
});

describe('app.unsupported is thrown by startApp', () => {
  it('E-run.json-missing: no run.json -> AtlasError app.unsupported args [run.json], nothing created', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    await (await import('node:fs/promises')).rm(join(root, '.system-atlas'), { recursive: true });
    const workRoot = await tmp('atlas-work-');
    const e = await err(startApp({ rootDir: root, trust: true, workRoot }));
    expect([e.code, e.args]).toEqual(['app.unsupported', ['run.json']]);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E-script-refused: a shell script -> app.unsupported args [start]', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, script: 'node app.js && echo hi' }] });
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect([e.code, e.args]).toEqual(['app.unsupported', ['start']]);
  });
});

describe('E9: port busy is found BEFORE anything starts', () => {
  it('E9: a busy port -> app.portBusy [port], no process spawned, no copy folder, original untouched', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const marker = join(markers, 'ran');
    const root = await makeProject({ processes: [{ name: 'a', port, code: markerApp(marker) }] });
    const blocker = await occupy(port);
    const workRoot = await tmp('atlas-work-');
    const e = await err(startApp({ rootDir: root, trust: true, workRoot }));
    expect(e.code).toBe('app.portBusy');
    expect(e.args).toEqual([port]);
    // proof that nothing was started: the process would have written the marker at once; wait longer than it needs
    await new Promise((r) => setTimeout(r, 1500));
    expect(await exists(marker)).toBe(false);
    expect(await readdir(workRoot)).toEqual([]);
    blocker.close();
  });

  it('E9: the SECOND process port is busy -> the FIRST process is not started either', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const markers = await tmp('atlas-marker-');
    const root = await makeProject({
      processes: [
        { name: 'first', port: a, cwd: 'one', code: markerApp(join(markers, 'first')) },
        { name: 'second', port: b, cwd: 'two', code: markerApp(join(markers, 'second')) },
      ],
    });
    const blocker = await occupy(b);
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect([e.code, e.args]).toEqual(['app.portBusy', [b]]);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await readdir(markers)).toEqual([]);
    expect(await (await import('./helpers.ts')).accepts(a)).toBe(false);
    blocker.close();
  });

  it('E9: when both ports are busy the FIRST one in run.json order is reported', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const root = await makeProject({
      processes: [
        { name: 'first', port: a, cwd: 'one' },
        { name: 'second', port: b, cwd: 'two' },
      ],
    });
    const blockers = [await occupy(a), await occupy(b)];
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect(e.args).toEqual([a]);
    for (const s of blockers) s.close();
  });

  it('E9: after the blocker is gone the same project starts (the failed try left nothing behind)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const blocker = await occupy(port);
    await err(startApp({ rootDir: root, trust: true }));
    await new Promise<void>((r) => blocker.close(() => r()));
    const app = await start({ rootDir: root, trust: true });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    expect(app.plan.processes[0]?.port).toBe(port);
  });
});

describe('E2: the app does not start -> app.startFailed with a reason, no hang', () => {
  it('E2: a process that exits at once -> reason exit, redacted stderr tail, no raw path, no secret (canary in env)', async () => {
    const port = await freePort();
    const secret = 'CANARY-s3cr3t-value-0123456789';
    const root = await makeProject({
      processes: [
        {
          // a long PATH (CI) must not push the asserted parts out of the 1 KiB tail: they come LAST
          name: 'boom',
          port,
          code: exitApp(`'path=' + process.env.PATH + ' home=' + process.env.HOME + ' cwd=' + process.cwd() + ' dir=' + __dirname + ' boom ' + process.env.ATLAS_CANARY`),
        },
      ],
    });
    const workRoot = await tmp('atlas-work-');
    const t0 = Date.now();
    const e = await err(startApp({ rootDir: root, trust: true, workRoot, env: { ATLAS_CANARY: secret }, readyTimeoutMs: 20_000 }));
    expect(Date.now() - t0, 'it must not wait for the ready timeout when the process is already dead').toBeLessThan(15_000);
    expect(e.code).toBe('app.startFailed');
    const [name, reason, tail] = e.args as [string, string, string];
    expect([name, reason]).toEqual(['boom', 'exit']);
    expect(e.args).toHaveLength(3);
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(1024);
    expect(tail).toContain('boom');
    // no secret, no raw path of the user's folder or of the copy / run folder, in any part of the error
    const everything = JSON.stringify({ code: e.code, message: e.message, args: e.args, stack: e.stack });
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain(root);
    expect(everything).not.toContain(workRoot);
    expect(everything).not.toContain(process.env['PATH'] ?? '\u0000');
    expect(tail).toContain('<copy>');
    expect(tail).toContain('<env:ATLAS_CANARY>');
    // the failed start cleaned up
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E2: a huge stderr -> the tail in the error is cut to 1 KiB (bytes, also with multi-byte text)', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'loud', port, code: exitApp(`'line-1 start\\n' + 'x'.repeat(20000) + '\\u00e9\\u4e2d'.repeat(2000) + ' THE-END'`) }],
    });
    const e = await err(startApp({ rootDir: root, trust: true }));
    const tail = (e.args as string[])[2] ?? '';
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(1024);
    expect(tail.length).toBeGreaterThan(100);
    expect(tail).not.toContain('line-1 start'); // it is the END of the output that is kept
    expect(tail).not.toContain('�'); // not cut in the middle of a character
  });

  // B-3 (Medium, REAL BUG, not fixed by the tester): start.ts cuts the raw stderr to its last 1024 chars BEFORE the
  // redactor runs, so a secret (or a path) that straddles the cut is no longer a whole value and is shown in part.
  // Fix idea: redact the whole 4 KiB tail first, then cut (redact(raw, 1024) does that when the raw slice is dropped).
  // `it.fails` keeps the suite green while the bug is open; it turns red once fixed (then remove `.fails`).
  it('E7 B-3 (fixed by A-M3-1): a secret that sits across the 1 KiB cut of the stderr tail is not shown in part (redact first, then cut)', async () => {
    const port = await freePort();
    const secret = Array.from({ length: 200 }, (_v, i) => String.fromCharCode(97 + (i % 26)) + String(i % 10)).join('').slice(0, 200);
    const root = await makeProject({
      processes: [{ name: 'cut', port, code: exitApp(`process.env.ATLAS_CANARY + 'B'.repeat(900)`) }],
    });
    const e = await err(startApp({ rootDir: root, trust: true, env: { ATLAS_CANARY: secret } }));
    const tail = (e.args as string[])[2] ?? '';
    // any 12-char piece of the secret would be a leak
    const leaked: string[] = [];
    for (let i = 0; i + 12 <= secret.length; i += 6) if (tail.includes(secret.slice(i, i + 12))) leaked.push(secret.slice(i, i + 12));
    expect(leaked).toEqual([]);
  });

  it('E2: nothing on stderr -> reason exit with an empty tail (still 3 args)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'quiet', port, code: 'process.exit(3);' }] });
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect(e.args).toEqual(['quiet', 'exit', '']);
  });

  it('E2: a missing dependency (no node_modules) shows up as reason exit with the module name (the .env / dependency case is said in the reason)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'dep', port, code: `require('definitely-not-here-pkg');` }] });
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect(e.args[1]).toBe('exit');
    // The tail is the LAST 1 KiB of stderr: with a long CI path the module name can be cut out, the error code never.
    expect(e.args[2]).toContain('MODULE_NOT_FOUND');
  });

  it('E2: never listens -> reason notListening after readyTimeoutMs, no hang, the process is killed', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const pidFile = join(markers, 'pid');
    const root = await makeProject({ processes: [{ name: 'idle', port, code: markerApp(pidFile, NEVER_LISTENS) }] });
    const workRoot = await tmp('atlas-work-');
    const e = await err(startApp({ rootDir: root, trust: true, workRoot, readyTimeoutMs: 1500 }));
    expect([e.code, e.args.slice(0, 2)]).toEqual(['app.startFailed', ['idle', 'notListening']]);
    const pid = await readPid(pidFile);
    expect(pid).toBeDefined();
    expect(await waitFor(() => (isAlive(pid as number) ? undefined : true), 5000)).toBe(true);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E2: accepts a TCP connection but never answers HTTP -> reason timeout (not notListening)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'mute', port, code: SILENT_SOCKET }] });
    const t0 = Date.now();
    const e = await err(startApp({ rootDir: root, trust: true, readyTimeoutMs: 2000 }));
    expect(e.args.slice(0, 2)).toEqual(['mute', 'timeout']);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(await (await import('./helpers.ts')).accepts(port)).toBe(false); // killed
  });

  it('E2: a process that answers with an error status (500, 404) IS ready (any HTTP status counts)', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'err', port, code: `require('http').createServer((q, r) => { r.statusCode = 500; r.end('x'); }).listen(Number(process.env.PORT), process.env.HOST);` }],
    });
    await start({ rootDir: root, trust: true, readyTimeoutMs: 5000 });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(500);
  });

  it('E2: the SECOND process fails -> the first is stopped again, the copy is gone, ports refuse', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const markers = await tmp('atlas-marker-');
    const root = await makeProject({
      processes: [
        { name: 'good', port: a, cwd: 'one', code: markerApp(join(markers, 'good-pid')) },
        { name: 'bad', port: b, cwd: 'two', code: exitApp(`'bad'`) },
      ],
    });
    const workRoot = await tmp('atlas-work-');
    const e = await err(startApp({ rootDir: root, trust: true, workRoot }));
    expect(e.args.slice(0, 2)).toEqual(['bad', 'exit']);
    const h = await import('./helpers.ts');
    expect(await h.accepts(a)).toBe(false);
    const pid = await readPid(join(markers, 'good-pid'));
    expect(await waitFor(() => (isAlive(pid as number) ? undefined : true), 5000)).toBe(true);
    expect(await readdir(workRoot)).toEqual([]);
  });
});

describe('order: processes start in run.json order, each ready before the next', () => {
  it('order: B starts only after A answers (B looks at A\'s port the moment it starts)', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const aCode = slowApp(900); // A needs ~1 s before it listens
    const bCode = `
      const net = require('node:net');
      let seen = 'pending';
      const s = net.connect({ port: ${a}, host: '127.0.0.1' });
      s.on('connect', () => { seen = 'connected'; s.destroy(); });
      s.on('error', () => { seen = 'refused'; });
      setTimeout(() => {
        require('http').createServer((q, r) => r.end(seen)).listen(Number(process.env.PORT), process.env.HOST);
      }, 500);`;
    const root = await makeProject({
      processes: [
        { name: 'a', port: a, cwd: 'one', code: aCode },
        { name: 'b', port: b, cwd: 'two', code: bCode },
      ],
    });
    const app = await start({ rootDir: root, trust: true, readyTimeoutMs: 15_000 });
    expect(app.plan.processes.map((p) => p.name)).toEqual(['a', 'b']);
    expect(await (await fetch(`http://127.0.0.1:${b}/`)).text()).toBe('connected');
  });

  it('order: the reverse order in run.json gives the reverse start (B first: A sees B listening)', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const probe = (port: number): string => `
      const net = require('node:net');
      let seen = 'pending';
      const s = net.connect({ port: ${port}, host: '127.0.0.1' });
      s.on('connect', () => { seen = 'connected'; s.destroy(); });
      s.on('error', () => { seen = 'refused'; });
      setTimeout(() => {
        require('http').createServer((q, r) => r.end(seen)).listen(Number(process.env.PORT), process.env.HOST);
      }, 400);`;
    const root = await makeProject({
      processes: [
        { name: 'b', port: b, cwd: 'two', code: slowApp(500) },
        { name: 'a', port: a, cwd: 'one', code: probe(b) },
      ],
    });
    await start({ rootDir: root, trust: true, readyTimeoutMs: 15_000 });
    expect(await (await fetch(`http://127.0.0.1:${a}/`)).text()).toBe('connected');
  });

  it('order: the first process fails -> the second is never started', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const markers = await tmp('atlas-marker-');
    const root = await makeProject({
      processes: [
        { name: 'first', port: a, cwd: 'one', code: exitApp(`'x'`) },
        { name: 'second', port: b, cwd: 'two', code: markerApp(join(markers, 'second')) },
      ],
    });
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect(e.args.slice(0, 2)).toEqual(['first', 'exit']);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await readdir(markers)).toEqual([]);
  });

  it('order: readyPath is the path that is polled (a server that only answers 200 on /health and 404 elsewhere is ready either way; the path reaches the app)', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const hits = join(markers, 'hits');
    const code = `require('http').createServer((q, r) => { require('node:fs').appendFileSync(${abs(hits)}, q.url + '\\n'); r.end('ok'); }).listen(Number(process.env.PORT), process.env.HOST);`;
    const root = await makeProject({ processes: [{ name: 'a', port, code, readyPath: '/health/ready' }] });
    await start({ rootDir: root, trust: true });
    const seen = (await readFile(hits, 'utf8')).split('\n').filter(Boolean);
    expect(seen[0]).toBe('/health/ready');
  });
});

describe('trace: false (A-M3-13)', () => {
  const ARGV_APP = `
    require('http').createServer((q, r) => {
      r.setHeader('content-type', 'application/json');
      r.end(JSON.stringify({ execArgv: process.execArgv, spans: process.env.ATLAS_SPANS_FILE ?? null }));
    }).listen(Number(process.env.PORT), process.env.HOST);`;

  it('a process with trace: false has no --import and no ATLAS_SPANS_FILE; the other one has both', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const root = await makeProject({
      processes: [
        { name: 'plain', port: a, cwd: 'one', code: ARGV_APP, trace: false },
        { name: 'traced', port: b, cwd: 'two', code: ARGV_APP },
      ],
    });
    const app = await start({ rootDir: root, trust: true });
    const get = async (port: number): Promise<{ execArgv: string[]; spans: string | null }> =>
      (await fetch(`http://127.0.0.1:${port}/`)).json() as Promise<{ execArgv: string[]; spans: string | null }>;
    const plain = await get(a);
    expect(plain.execArgv).toEqual([]);
    expect(plain.spans).toBeNull();
    const traced = await get(b);
    expect(traced.execArgv).toContain('--import');
    expect(app.spansFiles).toEqual({ traced: traced.spans }); // only the traced process has a file
    expect(traced.spans).toMatch(/spans-1\.jsonl$/);
  });
});

describe('env of the started app (E40, E7, M2-4)', () => {
  const ENV_APP = `
    const fs = require('node:fs');
    require('http').createServer((q, r) => {
      if (q.url === '/ls') { r.end(JSON.stringify(fs.readdirSync(process.cwd()))); return; }
      r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(process.env));
    }).listen(Number(process.env.PORT), process.env.HOST);`;

  it('E40: env has HOST=127.0.0.1, PORT=<port>, BROWSER=none; the process list of a run gets its OWN port each', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const root = await makeProject({
      processes: [
        { name: 'a', port: a, cwd: 'one', code: ENV_APP },
        { name: 'b', port: b, cwd: 'two', code: ENV_APP },
      ],
    });
    await start({ rootDir: root, trust: true });
    for (const port of [a, b]) {
      const env = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as Record<string, string>;
      expect(env['HOST']).toBe('127.0.0.1');
      expect(env['PORT']).toBe(String(port));
      expect(env['BROWSER']).toBe('none');
    }
  });

  it('M2-4: NODE_OPTIONS is never passed (not from the caller, not from the parent); other caller vars are passed', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ENV_APP }] });
    const before = process.env['NODE_OPTIONS'];
    process.env['NODE_OPTIONS'] = '--no-warnings';
    try {
      await start({ rootDir: root, trust: true, env: { NODE_OPTIONS: '--require /evil.js', node_options: '--require /evil2.js', ATLAS_EXTRA: 'extra-value' } });
    } finally {
      if (before === undefined) delete process.env['NODE_OPTIONS'];
      else process.env['NODE_OPTIONS'] = before;
    }
    const env = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as Record<string, string>;
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'NODE_OPTIONS')).toEqual([]);
    expect(JSON.stringify(env)).not.toContain('evil');
    expect(env['ATLAS_EXTRA']).toBe('extra-value');
  });

  it('E7: a secret in the PARENT env and values from .env files do not reach the app; .env* files are not in the copy', async () => {
    const port = await freePort();
    const root = await makeProject({
      processes: [{ name: 'a', port, code: ENV_APP }],
      files: {
        '.env': 'DOTENV_CANARY=dotenv-canary-value\n',
        '.env.local': 'LOCAL_CANARY=local-canary-value\n',
        '.env.production': 'PROD_CANARY=prod-canary-value\n',
        'keep.txt': 'x',
      },
    });
    process.env['ATLAS_PARENT_SECRET'] = 'parent-secret-canary-value';
    try {
      await start({ rootDir: root, trust: true });
    } finally {
      delete process.env['ATLAS_PARENT_SECRET'];
    }
    const text = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    for (const c of ['dotenv-canary-value', 'local-canary-value', 'prod-canary-value', 'parent-secret-canary-value', 'ATLAS_PARENT_SECRET']) {
      expect(text, c).not.toContain(c);
    }
    const ls = (await (await fetch(`http://127.0.0.1:${port}/ls`)).json()) as string[];
    expect(ls).toContain('keep.txt');
    expect(ls.filter((n) => n === '.env' || n.startsWith('.env.'))).toEqual([]);
  });

  it('E7: HOME / TMPDIR point into the copy, not into the user home', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port, code: ENV_APP }] });
    const app = await start({ rootDir: root, trust: true });
    const env = (await (await fetch(`http://127.0.0.1:${port}/`)).json()) as Record<string, string>;
    const home = env[IS_WINDOWS ? 'USERPROFILE' : 'HOME'] ?? '';
    expect(home.startsWith(app.copyDir)).toBe(true);
    expect((env['TMPDIR'] ?? '').startsWith(app.copyDir)).toBe(true);
  });
});

describe('readyTimeoutMs', () => {
  it('readyTimeoutMs: honoured (a short value ends a never-listening app soon)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'idle', port, code: NEVER_LISTENS }] });
    const t0 = Date.now();
    const e = await err(startApp({ rootDir: root, trust: true, readyTimeoutMs: 1200 }));
    const took = Date.now() - t0;
    expect(e.args.slice(0, 2)).toEqual(['idle', 'notListening']);
    expect(took).toBeGreaterThanOrEqual(1100);
    expect(took).toBeLessThan(10_000);
  });

  it('readyTimeoutMs: the limit is per process (a slow app ready inside a long limit starts; the same app fails inside a short one)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'slow', port, code: slowApp(1500) }] });
    const e = await err(startApp({ rootDir: root, trust: true, readyTimeoutMs: 500 }));
    expect(e.args.slice(0, 2)).toEqual(['slow', 'notListening']);
    await start({ rootDir: root, trust: true, readyTimeoutMs: 15_000 });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });

  it.each([[0], [-5], [Number.NaN], [1.5], [Number.POSITIVE_INFINITY]])(
    'readyTimeoutMs: an invalid value (%s) falls back to the 30 s default instead of failing at once',
    async (v) => {
      const port = await freePort();
      const root = await makeProject({ processes: [{ name: 'slow', port, code: slowApp(1200) }] });
      await start({ rootDir: root, trust: true, readyTimeoutMs: v });
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    },
  );
});

describe('AbortSignal', () => {
  it('abort: a signal that is already aborted -> AtlasError aborted, nothing created, nothing started', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const root = await makeProject({ processes: [{ name: 'a', port, code: markerApp(join(markers, 'ran')) }] });
    const workRoot = await tmp('atlas-work-');
    const ac = new AbortController();
    ac.abort();
    const e = await err(startApp({ rootDir: root, trust: true, workRoot, signal: ac.signal }));
    expect(e.code).toBe('aborted');
    await new Promise((r) => setTimeout(r, 800));
    expect(await readdir(markers)).toEqual([]);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('abort: during the wait for ready -> rejects fast with aborted, the process is killed, the copy is removed', async () => {
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const pidFile = join(markers, 'pid');
    const root = await makeProject({ processes: [{ name: 'idle', port, code: markerApp(pidFile, NEVER_LISTENS) }] });
    const workRoot = await tmp('atlas-work-');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1200);
    const t0 = Date.now();
    const e = await err(startApp({ rootDir: root, trust: true, workRoot, signal: ac.signal, readyTimeoutMs: 60_000 }));
    expect(e.code).toBe('aborted');
    expect(Date.now() - t0).toBeLessThan(15_000);
    const pid = await readPid(pidFile);
    expect(pid, 'the process had started before the abort').toBeDefined();
    expect(await waitFor(() => (isAlive(pid as number) ? undefined : true), 5000)).toBe(true);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('abort: during the wait for the SECOND process -> the first one is stopped too', async () => {
    const [a, b] = [await freePort(), await freePort()];
    const markers = await tmp('atlas-marker-');
    const root = await makeProject({
      processes: [
        { name: 'one', port: a, cwd: 'one', code: markerApp(join(markers, 'one')) },
        { name: 'two', port: b, cwd: 'two', code: NEVER_LISTENS },
      ],
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const e = await err(startApp({ rootDir: root, trust: true, signal: ac.signal, readyTimeoutMs: 60_000 }));
    expect(e.code).toBe('aborted');
    expect(await (await import('./helpers.ts')).accepts(a)).toBe(false);
  });

  it('abort: a signal that fires AFTER startApp returned does nothing to the running app (stop() is the way to end it)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const ac = new AbortController();
    await start({ rootDir: root, trust: true, signal: ac.signal });
    ac.abort();
    await new Promise((r) => setTimeout(r, 500));
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The choices the coder made where the spec was silent (02-build.md "Choices where the spec is silent").
// Each one is pinned by one test, so a later change has to be on purpose. See 03-tests.md for which need a spec line.
describe('silent-spec items pinned (S1-S8)', () => {
  it('S1: a work folder that cannot be used -> AtlasError workroot.unsafe with ONE step name in args and no raw path', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const notAFolder = join(await tmp(), 'a-file');
    await writeFile(notAFolder, 'x');
    const e = await err(startApp({ rootDir: root, trust: true, workRoot: notAFolder }));
    expect(e.code).toBe('workroot.unsafe');
    expect(e.args).toHaveLength(1);
    expect(typeof e.args[0]).toBe('string');
    expect(JSON.stringify({ m: e.message, a: e.args })).not.toContain(notAFolder);
  });

  it('S2: no node_modules in the project -> the mirror is skipped and an app with no dependencies runs', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    expect(await exists(join(root, 'node_modules'))).toBe(false);
    const app = await start({ rootDir: root, trust: true });
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    expect(await exists(join(app.copyDir, 'node_modules'))).toBe(false);
  });

  it('S3: a bin is looked up only in <root>/node_modules (a bin only in <cwd>/node_modules is app.unsupported [script])', async () => {
    const { planStart } = await import('../src/index.ts');
    const port = await freePort();
    const files = (where: string): Record<string, string> => ({
      [`${where}/mytool/package.json`]: JSON.stringify({ name: 'mytool', bin: 'cli.js' }),
      [`${where}/mytool/cli.js`]: '//',
    });
    const inSub = await makeProject({ processes: [{ name: 'a', port, cwd: 'sub', script: 'mytool' }], files: files('sub/node_modules') });
    expect(await planStart(inSub)).toEqual({ code: 'app.unsupported', severity: 'error', args: ['start'] });
    const inRoot = await makeProject({ processes: [{ name: 'a', port, cwd: 'sub', script: 'mytool' }], files: files('node_modules') });
    expect(await planStart(inRoot)).toMatchObject({ processes: [{ entry: 'node_modules/mytool/cli.js' }] });
  });

  it('S4 (A-M3-5): `steps` is not in the run.json schema in M3; the schema is strict, so any `steps` key -> app.unsupported [run.json]', async () => {
    const { planStart } = await import('../src/index.ts');
    const port = await freePort();
    const none = await makeProject({ processes: [{ name: 'a', port }] });
    expect(await planStart(none)).toMatchObject({ source: 'run.json' });
    for (const steps of [[{ from: 'a', to: 'b', label: 'click' }], [{ click: 'button#send' }], []]) {
      const root = await makeProject({ processes: [{ name: 'a', port }], runJson: { steps } });
      expect(await planStart(root)).toEqual({ code: 'app.unsupported', severity: 'error', args: ['run.json'] });
    }
  });

  it('S5: app.portBusy carries the port as a NUMBER in args; a workRoot INSIDE the project is ignored silently (the copy goes to the temp folder)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const blocker = await occupy(port);
    const e = await err(startApp({ rootDir: root, trust: true }));
    expect(e.args).toEqual([port]);
    expect(typeof e.args[0]).toBe('number');
    blocker.close();
    await new Promise((r) => setTimeout(r, 200));
    const inside = join(root, 'wk');
    await (await import('node:fs/promises')).mkdir(inside);
    const app = await start({ rootDir: root, trust: true, workRoot: inside });
    expect(app.copyDir.startsWith(inside)).toBe(false);
    expect(app.copyDir.startsWith(root)).toBe(false);
    expect(await readdir(inside)).toEqual([]);
  });

  it('S6: when the leader process exits on its own, the rest of its group goes too (POSIX)', async (ctx) => {
    if (IS_WINDOWS) {
      const why = 'Windows: no process groups; a leader that exits leaves orphans (A-13, documented gap)';
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const port = await freePort();
    const markers = await tmp('atlas-marker-');
    const pidFile = join(markers, 'kid');
    const code = `
      const { spawn } = require('node:child_process');
      const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${abs(pidFile)}, String(kid.pid));
      process.exit(0);`;
    const root = await makeProject({ processes: [{ name: 'leader', port, code }] });
    const e = await err(startApp({ rootDir: root, trust: true, readyTimeoutMs: 5000 }));
    expect(e.args.slice(0, 2)).toEqual(['leader', 'exit']);
    const kid = await readPid(pidFile);
    expect(kid).toBeDefined();
    expect(await waitFor(() => (isAlive(kid as number) ? undefined : true), 5000), 'the grandchild must be dead').toBe(true);
  });

  it('S7 (A-M3-3): the app runs with NODE_ENV=development and no CI, even if the caller passes NODE_ENV=test / CI=true', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    await start({ rootDir: root, trust: true, env: { NODE_ENV: 'test', CI: 'true' } });
    const env = (await (await fetch(`http://127.0.0.1:${port}/env`)).json()) as Record<string, string>;
    expect(env['NODE_ENV']).toBe('development');
    expect('CI' in env).toBe(false);
  });

  it('S8: an abort throws AtlasError with the code "aborted" (the spec lists only trust.required, app.unsupported, app.portBusy, app.startFailed)', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'a', port }] });
    const ac = new AbortController();
    ac.abort();
    const e = await err(startApp({ rootDir: root, trust: true, signal: ac.signal }));
    expect(e.code).toBe('aborted');
    expect(e.args).toEqual([]);
  });
});
