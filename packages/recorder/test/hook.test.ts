// The span hook with REAL apps (M3.2). Spec ids: happy-path, E7 (canaries), E45 (ESM + CJS), E41 (open request, SIGKILL),
// E44 (cap, see exporter.test.ts), E28 (nothing left), E8 (original unchanged), A-M3-10 (file URL --import),
// A-M3-13 (trace:false), A-M3-14 (no path fallback), A-M3-15 (hook.failed), "two traced processes".
// Every port is a free one from the OS. Waits are polls (the hook writes a span a moment after the response).
import { spawnSync } from 'node:child_process';
import { cp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readAllSpans, readSpans, startApp } from '../src/index.ts';
import type { RunningApp } from '../src/index.ts';
import type { Span } from '@system-atlas/schema';
import {
  HOOK_DIR,
  IS_WINDOWS,
  INFO_APP,
  RECORDER_MODULES,
  accepts,
  chainUp,
  cjsApp,
  cleanupAfterAll,
  freePort,
  getJson,
  hashTree,
  isAlive,
  linkModules,
  linkProblem,
  makeProject,
  psTable,
  teamChatProject,
  tmp,
  waitFor,
  onlyFile,
  waitSpans,
} from './helpers.ts';

cleanupAfterAll();
const running: RunningApp[] = [];
afterEach(async () => {
  while (running.length > 0) await running.pop()?.stop();
});
async function start(opts: Parameters<typeof startApp>[0]): Promise<RunningApp> {
  const app = await startApp(opts);
  running.push(app);
  return app;
}
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);
const HOOK_URL = pathToFileURL(join(HOOK_DIR, 'register.mjs')).href;

async function cjsProject(tags: string[] = ['x']): Promise<{ root: string; ports: number[] }> {
  const ports: number[] = [];
  for (let i = 0; i < tags.length; i++) ports.push(await freePort());
  const root = await makeProject({
    processes: tags.map((tag, i) => ({ name: `p${i}`, port: ports[i] as number, cwd: tags.length > 1 ? `p${i}` : '.', code: cjsApp(tag), readyPath: '/api/messages' })),
  });
  await linkModules(root, ['express', 'better-sqlite3']);
  return { root, ports };
}

/** the set of traffic used for the happy path and the canaries */
async function traffic(base: string): Promise<number> {
  expect((await fetch(`${base}/api/messages`)).status).toBe(200);
  const post = await fetch(`${base}/api/messages?secretq=CANARY_QUERY&token=CANARY_TOKEN`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer CANARY_AUTH',
      cookie: 'sid=CANARY_COOKIE',
      'user-agent': 'CANARY_UA/1.0',
      'x-api-key': 'CANARY_XHEADER',
      'x-forwarded-for': '203.0.113.99',
      referer: 'http://CANARY_REFERER.example/',
    },
    body: JSON.stringify({ author: 'CANARY_BODY_AUTHOR', text: 'CANARY_BODY_TEXT', t: 'CANARY_SQL_PARAM_VALUE' }),
  });
  expect(post.status).toBe(201);
  const { id } = (await post.json()) as { id: number };
  expect((await fetch(`${base}/api/messages/${id}`, { method: 'DELETE' })).status).toBe(204);
  expect((await fetch(`${base}/CANARY_UNROUTED_PATH/CANARY_ID_42?x=CANARY_Q2`)).status).toBe(404);
  return id;
}
const CANARY = /CANARY|secretq|Bearer|sid=|203\.0\.113|referer/i;

function checkMessageSpans(spans: Awaited<ReturnType<typeof readSpans>>['spans']): void {
  const http = spans.filter((s) => s.kind === 1);
  const triple = http.map((s) => [s['http.method'], s['http.route'], s['http.status_code']]);
  expect(triple).toEqual(
    expect.arrayContaining([
      ['GET', '/api/messages', 200],
      ['POST', '/api/messages', 201],
      ['DELETE', '/api/messages/:id', 204],
    ]),
  );
  // express spans (the request handler / router layers)
  expect(spans.some((s) => s.kind === 0 && s.name.startsWith('request handler') && s['http.route'] !== undefined)).toBe(true);
  // sqlite spans: system and SHAPE only
  const db = spans.filter((s) => s['db.system'] === 'sqlite');
  expect(db.length).toBeGreaterThan(0);
  for (const s of db) expect(s['db.statement'], 'a db span has a statement shape').toBeTypeOf('string');
  const stmts = db.map((s) => s['db.statement']);
  expect(stmts).toEqual(expect.arrayContaining([expect.stringMatching(/^INSERT INTO \w+ \(.+\) VALUES \(\?(, \?)*\)$/), expect.stringMatching(/^DELETE FROM \w+ WHERE id = \?$/)]));
  // request-time statements: following parentId reaches the http server span of the same trace
  const requestTime = db.filter((s) => /^(INSERT|DELETE|SELECT) /.test(s['db.statement'] ?? ''));
  expect(requestTime.length).toBeGreaterThanOrEqual(3);
  for (const s of requestTime) {
    const chain = chainUp(spans, s);
    const top = chain[chain.length - 1];
    expect(top?.kind, `db span "${s['db.statement']}" chain: ${chain.map((c) => c.name).join(' <- ')}`).toBe(1);
    expect(top?.traceId).toBe(s.traceId);
    expect(top?.parentId).toBeNull();
    // the db span is either a root, a child of the http span or a child of an express span: never a child of nothing known
    expect([1, 0]).toContain(chain[1]?.kind);
  }
  // each parent that exists is in the same trace
  const ids = new Map(spans.map((s) => [s.spanId, s]));
  for (const s of spans) if (s.parentId !== null && ids.has(s.parentId)) expect(ids.get(s.parentId)?.traceId).toBe(s.traceId);
}

describe('ESM team-chat (real fixture) through startApp', () => {
  it('happy-path + E45: GET/POST(201)/DELETE(204) give http, express and sqlite spans, parents reach the http span, argv uses a file URL', async () => {
    const { root, port } = await teamChatProject();
    const app = await start({ rootDir: root, trust: true });
    const base = `http://127.0.0.1:${port}`;
    await traffic(base);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 204) && x.spans.some((s) => s['http.status_code'] === 404));
    expect([r.invalid, r.hookError, r.limitHit]).toEqual([0, false, false]);
    expect(r.diagnostics).toEqual([]);
    checkMessageSpans(r.spans);
    // the spans file is in the COPY (inside the copy's own .atlas folder), never in the user's folder
    expect(app.spansFiles).toEqual({ server: join(app.copyDir, '.atlas', 'spans-0.jsonl') }); // only the traced process (the client is trace:false)
    expect(await exists(join(root, '.atlas'))).toBe(false);
    // the hook is passed as a file URL (A-M3-10): proven on the live process via its command line (POSIX; Windows has no ps)
    if (!IS_WINDOWS) {
      const mine = psTable().filter((p) => p.cmd.includes(app.copyDir));
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.some((p) => p.cmd.includes(`--import ${HOOK_URL}`)), mine.map((m) => m.cmd).join('\n')).toBe(true);
    }
  });

  it('E7: canaries in the POST body, query string, an unrouted path, Authorization, Cookie, User-Agent, an X- header and an SQL parameter never reach the spans file (raw bytes)', async () => {
    const { root, port } = await teamChatProject();
    const app = await start({ rootDir: root, trust: true });
    await traffic(`http://127.0.0.1:${port}`);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 404));
    expect(r.spans.length).toBeGreaterThan(5);
    const raw = (await readFile(onlyFile(app))).toString('latin1');
    expect(raw).not.toMatch(CANARY);
    // the 404 span exists, has a status and NO route (A-M3-14): the path is not written anywhere
    const nf = r.spans.find((s) => s.kind === 1 && s['http.status_code'] === 404);
    expect(nf).toBeDefined();
    expect(nf).not.toHaveProperty('http.route');
    // no key outside the whitelist in any raw line
    const allowed = new Set(['traceId', 'spanId', 'parentId', 'name', 'kind', 'startNs', 'durationMs', 'status', 'http.method', 'http.route', 'http.status_code', 'db.system', 'db.statement']);
    for (const line of raw.trim().split('\n')) for (const k of Object.keys(JSON.parse(line) as object)) expect(allowed.has(k), `key ${k}`).toBe(true);
  });

  it('E7: the span NAME does not carry the raw path of an unrouted request (name is "<METHOD>" only or a route)', async () => {
    const { root, port } = await teamChatProject();
    const app = await start({ rootDir: root, trust: true });
    await fetch(`http://127.0.0.1:${port}/CANARY_NAME_PATH/abc123`);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 404));
    expect(JSON.stringify(r.spans)).not.toContain('CANARY_NAME_PATH');
  });
});

describe('CommonJS app (E45)', () => {
  it('E45: the same spans for a CJS Express + better-sqlite3 app, canaries clean too', async () => {
    const { root, ports } = await cjsProject();
    const app = await start({ rootDir: root, trust: true });
    await traffic(`http://127.0.0.1:${ports[0]}`);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 204) && x.spans.some((s) => s['http.status_code'] === 404));
    expect([r.invalid, r.hookError]).toEqual([0, false]);
    checkMessageSpans(r.spans);
    expect((await readFile(onlyFile(app))).toString('latin1')).not.toMatch(CANARY);
  });

  it('E7: SQL with literals, numbers, comments and strings that contain -- or /* is written only as a shape (real sqlite span)', async () => {
    const { root, ports } = await cjsProject();
    const app = await start({ rootDir: root, trust: true });
    expect((await fetch(`http://127.0.0.1:${ports[0]}/sql`)).status).toBe(200);
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => (s['db.statement'] ?? '').startsWith('SELECT ?')));
    const stmt = r.spans.map((s) => s['db.statement']).find((s) => s?.startsWith('SELECT ?'));
    expect(stmt).toBeDefined();
    expect(stmt).not.toMatch(/CANARY|a--b|c\/\*d|77/);
    expect((await readFile(onlyFile(app), 'utf8'))).not.toMatch(/CANARY/);
  });
});

describe('trace flag and spans:false (A-M3-13, A-M3-10)', () => {
  it('A-M3-13: a process with trace:false is started WITHOUT --import and WITHOUT ATLAS_SPANS_FILE; the traced one gets both; the plain one writes no span', async () => {
    const [pa, pb] = [await freePort(), await freePort()];
    const root = await makeProject({
      processes: [
        { name: 'traced', port: pa, code: INFO_APP },
        { name: 'plain', port: pb, cwd: 'sub', code: cjsApp('plainroute'), trace: false, readyPath: '/api/messages' },
      ],
    });
    await linkModules(root, ['express', 'better-sqlite3']);
    const app = await start({ rootDir: root, trust: true });
    const a = await getJson<{ execArgv: string[]; spansEnv: string | null }>(`http://127.0.0.1:${pa}/`);
    expect(a.execArgv).toEqual(['--import', HOOK_URL]); // a file URL, built with pathToFileURL
    expect(a.spansEnv).toBe(app.spansFiles['traced']);
    for (let i = 0; i < 3; i++) expect(await (await fetch(`http://127.0.0.1:${pb}/plainroute`)).text()).toBe('plainroute');
    await fetch(`http://127.0.0.1:${pb}/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"t":"x"}' });
    const r = await waitSpans(onlyFile(app), (x) => x.spans.length >= 1);
    expect(r.spans.length).toBeGreaterThanOrEqual(1); // the traced process wrote (our request and the ready probe)
    await new Promise((ok) => setTimeout(ok, 500));
    const later = await readSpans(onlyFile(app));
    expect(later.invalid).toBe(0);
    expect(later.spans.some((s) => s['http.route'] === '/plainroute' || s['db.system'] === 'sqlite')).toBe(false);
  });

  it('A-M3-13: a trace:false process alone: no hook, no spans file, readSpans is empty', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'only', port, code: INFO_APP, trace: false }] });
    const app = await start({ rootDir: root, trust: true });
    const info = await getJson<{ execArgv: string[]; spansEnv: string | null }>(`http://127.0.0.1:${port}/`);
    expect(info).toMatchObject({ execArgv: [], spansEnv: null });
    expect(app.spansFiles).toEqual({}); // no traced process: no file name at all
    expect(await readAllSpans(app.spansFiles)).toMatchObject({ spans: [], invalid: 0, hookError: false, diagnostics: [] });
  });

  it('A-M3-13: the default (no trace key) is traced', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'd', port, code: INFO_APP }] });
    await start({ rootDir: root, trust: true });
    expect((await getJson<{ execArgv: string[] }>(`http://127.0.0.1:${port}/`)).execArgv).toEqual(['--import', HOOK_URL]);
  });

  it('E28: spans:false runs every process with no hook and no spans env', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'd', port, code: INFO_APP }] });
    const app = await start({ rootDir: root, trust: true, spans: false });
    expect(await getJson(`http://127.0.0.1:${port}/`)).toMatchObject({ execArgv: [], spansEnv: null });
    expect(app.spansFiles).toEqual({});
    expect((await readAllSpans(app.spansFiles)).spans).toEqual([]);
  });

  it('A-M3-13 (real fixture): with the real team-chat run.json the Vite client is not traced; all http server spans have a route', async () => {
    if ((await accepts(3001)) || (await accepts(5173))) return void console.warn('SKIP: 3001 or 5173 is busy on this machine (the real run.json uses fixed ports)');
    const root = join(await tmp(), 'team-chat');
    await cp(join(HOOK_DIR, '..', '..', '..', '..', 'fixtures', 'team-chat'), root, { recursive: true });
    await linkModules(root, ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']);
    const app = await start({ rootDir: root, trust: true });
    expect(app.plan.processes.map((p) => [p.name, p.trace])).toEqual([['server', true], ['client', false]]);
    await fetch('http://127.0.0.1:5173/'); // Vite itself
    await fetch('http://127.0.0.1:5173/src/main.jsx');
    expect((await fetch('http://127.0.0.1:5173/api/messages')).status).toBe(200); // through the Vite proxy to the server
    const r = await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s.kind === 1 && s['http.route'] === '/api/messages'));
    const server = r.spans.filter((s) => s.kind === 1);
    expect(server.length).toBeGreaterThan(0);
    for (const s of server) expect(s['http.route'], `a Vite span leaked in: ${s.name}`).toBe('/api/messages');
  });
});

describe('the hook can never stop the app (A-M3-15)', () => {
  /** copy the hook files to a folder where no node_modules exists above it, run a tiny app with it */
  async function copiedHook(): Promise<{ dir: string; hook: string; app: string; spans: string }> {
    const dir = await tmp('atlas-hookcopy-');
    const hookDir = join(dir, 'hook');
    await cp(HOOK_DIR, hookDir, { recursive: true });
    const app = join(dir, 'app.mjs');
    await writeFile(app, "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('./ran.txt', import.meta.url), 'app ran'); console.log('app ran');\n");
    return { dir, hook: pathToFileURL(join(hookDir, 'register.mjs')).href, app, spans: join(dir, 'out', 'spans.jsonl') };
  }
  const run = (c: { hook: string; app: string; spans: string }, env: Record<string, string> = { ATLAS_SPANS_FILE: c.spans }) =>
    spawnSync(process.execPath, ['--import', c.hook, c.app], { env: { ...process.env, ATLAS_SPANS_FILE: '', ...env }, encoding: 'utf8', timeout: 30_000 });

  it('A-M3-15: the hook where node_modules is missing: the APP STILL RUNS (exit 0) and readSpans says hook.failed', async () => {
    const c = await copiedHook();
    const res = run(c);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('app ran');
    expect(await readFile(join(c.dir, 'ran.txt'), 'utf8')).toBe('app ran');
    const r = await readSpans(c.spans);
    expect(r.hookError).toBe(true);
    expect(r.spans).toEqual([]);
    expect(r.diagnostics).toEqual([{ code: 'hook.failed', severity: 'warn', args: ['ERR_MODULE_NOT_FOUND'] }]);
  });

  it('A-M3-15: a broken import (syntax error in sqlite.mjs): the app runs, hook.failed with a short code and NO message text', async () => {
    const c = await copiedHook();
    await symlink(RECORDER_MODULES, join(c.dir, 'hook', 'node_modules'), 'junction'); // packages exist: only OUR file is broken
    await writeFile(join(c.dir, 'hook', 'sqlite.mjs'), "export const x = ;; CANARY_SYNTAX_TEXT\n");
    const res = run(c);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('app ran');
    const raw = await readFile(c.spans, 'utf8');
    expect(raw).not.toContain('CANARY');
    const r = await readSpans(c.spans);
    expect(r.hookError).toBe(true);
    expect(r.diagnostics[0]).toMatchObject({ code: 'hook.failed', severity: 'warn' });
    expect(r.diagnostics[0]?.args).toEqual(['SyntaxError']);
  });

  it('A-M3-15: a hook module that throws with a secret in the message (a path or token): only a short code is written', async () => {
    const c = await copiedHook();
    await symlink(RECORDER_MODULES, join(c.dir, 'hook', 'node_modules'), 'junction');
    await writeFile(join(c.dir, 'hook', 'sqlite.mjs'), "throw new Error('CANARY_ERR_MESSAGE /home/secret/path');\n");
    const res = run(c);
    expect(res.status, res.stderr).toBe(0);
    const raw = await readFile(c.spans, 'utf8');
    expect(raw).not.toMatch(/CANARY|secret|home/);
    expect(JSON.parse(raw.trim())).toEqual({ marker: 'hookError', code: 'Error' });
  });

  it('T-4 (fixed) (Low) A-M3-15: a broken exporter.mjs (it is a STATIC import of register.mjs, outside the try) still lets the app run', async () => {
    const c = await copiedHook();
    await writeFile(join(c.dir, 'hook', 'exporter.mjs'), 'export const x = ;;\n');
    const res = run(c);
    expect(res.status, res.stderr.slice(0, 200)).toBe(0);
    expect(res.stdout).toContain('app ran');
  });

  it('A-M3-15: a missing exporter.mjs: the app runs and the hookError marker is still written (by hand)', async () => {
    const c = await copiedHook();
    await rm(join(c.dir, 'hook', 'exporter.mjs'));
    const res = run(c);
    expect(res.status, res.stderr.slice(0, 200)).toBe(0);
    expect(res.stdout).toContain('app ran');
    expect(JSON.parse((await readFile(c.spans, 'utf8')).trim())).toMatchObject({ marker: 'hookError' });
  });

  it('A-M3-15: ATLAS_SPANS_FILE points somewhere that cannot be written (a path below a regular file): the app still runs, nothing thrown', async () => {
    const c = await copiedHook();
    const blocker = join(c.dir, 'blocker');
    await writeFile(blocker, 'x');
    const res = run(c, { ATLAS_SPANS_FILE: join(blocker, 'sub', 'spans.jsonl') });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('app ran');
  });

  it('A-M3-15: no ATLAS_SPANS_FILE at all (hook loaded by hand): the app runs and no file appears next to it', async () => {
    const c = await copiedHook();
    const res = run(c, { ATLAS_SPANS_FILE: '' });
    expect(res.status, res.stderr).toBe(0);
    expect(await exists(join(c.dir, 'out'))).toBe(false);
  });

  it('happy-path: the hook loaded where its packages exist (the repo) does NOT write a hookError for an app that listens nowhere (E: app listens nowhere)', async () => {
    const dir = await tmp('atlas-quiet-');
    const app = join(dir, 'app.mjs');
    await writeFile(app, "console.log('quiet app');\n");
    const spans = join(dir, 'spans.jsonl');
    const res = spawnSync(process.execPath, ['--import', HOOK_URL, app], { env: { ...process.env, ATLAS_SPANS_FILE: spans }, encoding: 'utf8', timeout: 30_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('quiet app');
    const r = await readSpans(spans);
    expect([r.hookError, r.invalid, r.spans.length]).toEqual([false, 0, 0]);
  });

  it('E2 + app listens nowhere through startApp: app.startFailed (notListening), no hang, copy removed, nothing left', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'idle', port, code: 'setInterval(() => {}, 1000);\n' }] });
    const before = await hashTree(root);
    const t0 = Date.now();
    const err = await startApp({ rootDir: root, trust: true, readyTimeoutMs: 2500 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'app.startFailed', args: ['idle', 'notListening', expect.any(String)] });
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(await hashTree(root)).toBe(before);
    if (!IS_WINDOWS) expect(psTable().filter((p) => p.cmd.includes(`${join('proj', 'app.js')}`) && p.cmd.includes('--import'))).toEqual([]);
    expect(await accepts(port)).toBe(false);
  });
});

describe('E41, SIGKILL and two processes', () => {
  it('E41 + SIGKILL: an open long request is lost (at most), every written line is still valid JSON, ended spans are on disk', async () => {
    const { root, ports } = await cjsProject();
    const app = await start({ rootDir: root, trust: true });
    const base = `http://127.0.0.1:${ports[0]}`;
    await traffic(base);
    const hang = request(`${base}/hang`, () => undefined);
    hang.on('error', () => undefined);
    hang.end();
    await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 404));
    const { pid } = await getJson<{ pid: number }>(`${base}/pid`);
    process.kill(pid, 'SIGKILL');
    expect(await waitFor(() => (isAlive(pid) ? undefined : true), 10_000), 'the app died').toBe(true);
    hang.destroy();
    const text = await readFile(onlyFile(app), 'utf8');
    const lines = text.split('\n').filter((l) => l !== '');
    for (const l of lines) expect(() => JSON.parse(l), `torn line: ${l.slice(0, 80)}`).not.toThrow();
    expect(text.endsWith('\n')).toBe(true);
    const r = await readSpans(onlyFile(app));
    expect(r.invalid).toBe(0);
    expect(r.spans.some((s) => s['http.status_code'] === 204)).toBe(true); // ended before the kill: kept
    expect(r.spans.some((s) => s.name === 'GET /hang' || s['http.route'] === '/hang')).toBe(false); // the open one: lost, as accepted
    expect(r.spans.every((s) => s.status === 'ok' || s['http.status_code'] !== undefined || s.kind !== 1)).toBe(true);
  });

  it('A-M3-17/19: two traced processes write to two different files; no line of one is in the other; readAllSpans merges them in startNs order', async () => {
    const { root, ports } = await cjsProject(['aaa', 'bbb']);
    const app = await start({ rootDir: root, trust: true });
    const N = 40;
    await Promise.all(
      [0, 1].flatMap((i) => Array.from({ length: N }, (_, k) => fetch(`http://127.0.0.1:${ports[i]}/${i === 0 ? 'aaa' : 'bbb'}?k=${k}`).then((r) => r.text()))),
    );
    expect(Object.keys(app.spansFiles).sort()).toEqual(['p0', 'p1']);
    const [fa, fb] = [app.spansFiles['p0'] as string, app.spansFiles['p1'] as string];
    expect(fa).not.toBe(fb);
    expect(fa).toBe(join(app.copyDir, '.atlas', 'spans-0.jsonl'));
    expect(fb).toBe(join(app.copyDir, '.atlas', 'spans-1.jsonl'));
    // A-M3-18: wait for a condition that is only true when ALL expected server spans are there (exactly N per route)
    const server = (x: { spans: Span[] }, route: string): Span[] => x.spans.filter((s) => s.kind === 1 && s['http.route'] === route);
    const r = await waitSpans(app.spansFiles, (x) => server(x, '/aaa').length >= N && server(x, '/bbb').length >= N);
    expect(r.invalid).toBe(0);
    expect(r.diagnostics).toEqual([]);
    expect(server(r, '/aaa')).toHaveLength(N);
    expect(server(r, '/bbb')).toHaveLength(N);
    // each file holds only its own process's spans
    const own = async (file: string): Promise<string[]> => {
      const text = await readFile(file, 'utf8');
      const lines = text.split('\n').filter((l) => l !== '');
      for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
      expect(text).not.toMatch(/k=\d/);
      return lines;
    };
    const [la, lb] = [await own(fa), await own(fb)];
    expect(la.some((l) => l.includes('"/bbb"'))).toBe(false);
    expect(lb.some((l) => l.includes('"/aaa"'))).toBe(false);
    expect(la.some((l) => l.includes('"/aaa"'))).toBe(true);
    expect(lb.some((l) => l.includes('"/bbb"'))).toBe(true);
    // readAllSpans: all lines of both files, sorted by startNs, each span tagged with its file
    expect(r.spans).toHaveLength(la.length + lb.length);
    expect(r.sources).toHaveLength(r.spans.length);
    for (let i = 1; i < r.spans.length; i++) expect((r.spans[i] as Span).startNs).toBeGreaterThanOrEqual((r.spans[i - 1] as Span).startNs);
    r.spans.forEach((s, i) => {
      if (s.kind === 1 && s['http.route'] === '/aaa') expect(r.sources[i]).toBe(fa);
      if (s.kind === 1 && s['http.route'] === '/bbb') expect(r.sources[i]).toBe(fb);
    });
  });

  it('A-M3-19: odd process names (CON, a:b, ..\\x, trailing dot) never reach a path: files are spans-<index>.jsonl', async () => {
    const names = ['CON', 'a:b', '../x', 'dot.'];
    const ports = await Promise.all(names.map(() => freePort()));
    const root = await makeProject({ processes: names.map((name, i) => ({ name, port: ports[i] as number, code: INFO_APP })) });
    const app = await start({ rootDir: root, trust: true });
    expect(Object.keys(app.spansFiles)).toEqual(names);
    names.forEach((n, i) => expect(app.spansFiles[n]).toBe(join(app.copyDir, '.atlas', `spans-${i}.jsonl`)));
    for (const port of ports) await fetch(`http://127.0.0.1:${port}/`);
    const r = await waitSpans(app.spansFiles, (x) => new Set(x.sources).size === names.length);
    expect(r.invalid).toBe(0);
  });

  // A-M3-22 / A-M3-23: extract-only propagation, and a fetch() made by the app (undici) gives a client span
  const PROPAGATION_APP = `
const http = require('node:http');
http.createServer(async (q, r) => {
  r.setHeader('content-type', 'application/json');
  if (q.url.startsWith('/hdr')) return r.end(JSON.stringify(q.headers));
  // /call: the app calls itself with fetch(); the answer is the headers its OWN outgoing request carried
  const res = await fetch('http://127.0.0.1:' + process.env.PORT + '/hdr?secret=CANARY_UQ', { headers: { 'x-secret': 'CANARY_UH' } });
  r.end(JSON.stringify({ outgoing: await res.json() }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;
  it('A-M3-22: an incoming traceparent is honored (same traceId, parent = the sent span id); the app\'s own outgoing fetch gets NO traceparent', async () => {
    const port = await freePort();
    const root = await makeProject({ processes: [{ name: 'prop', port, code: PROPAGATION_APP }] });
    const app = await start({ rootDir: root, trust: true });
    const traceId = 'ab'.repeat(16);
    const parent = 'cd'.repeat(8);
    const res = await fetch(`http://127.0.0.1:${port}/hdr`, { headers: { traceparent: `00-${traceId}-${parent}-01` } });
    expect(res.status).toBe(200);
    const call = await getJson<{ outgoing: Record<string, string> }>(`http://127.0.0.1:${port}/call`);
    expect(call.outgoing['traceparent']).toBeUndefined();
    expect(call.outgoing['tracestate']).toBeUndefined();
    expect(call.outgoing['baggage']).toBeUndefined();
    expect(call.outgoing['x-secret']).toBe('CANARY_UH'); // the app's own header is untouched
    const r = await waitSpans(app.spansFiles, (x) => x.spans.some((s) => s.traceId === traceId && s.kind === 1) && x.spans.some((s) => s.kind === 2));
    const mine = r.spans.find((s) => s.traceId === traceId && s.kind === 1);
    expect(mine?.parentId).toBe(parent);
    // A-M3-23 (a): the undici client span exists and holds no URL query, no header value
    const client = r.spans.filter((s) => s.kind === 2);
    expect(client.length).toBeGreaterThanOrEqual(1);
    const raw = await readFile(onlyFile(app), 'utf8');
    expect(raw).not.toMatch(/CANARY|secret=/);
    for (const s of r.spans) expect(s.name).not.toMatch(/CANARY|secret|\?/); // A-M3-23 (e): no raw URL or query in a span name
  });

  it('SIGKILL of the app: the tree dies, stop() still cleans up (copy removed, port refused)', async () => {
    const { root, ports } = await cjsProject();
    const app = await start({ rootDir: root, trust: true });
    const { pid } = await getJson<{ pid: number }>(`http://127.0.0.1:${ports[0]}/pid`);
    process.kill(pid, 'SIGKILL');
    expect(await waitFor(() => (isAlive(pid) ? undefined : true), 10_000)).toBe(true);
    await app.stop();
    expect(await exists(app.copyDir)).toBe(false);
    expect(await waitFor(async () => ((await accepts(ports[0] as number)) ? undefined : true), 10_000)).toBe(true);
  });
});

describe('the app can write to the spans file itself (untrusted file, E11)', () => {
  it('an app that writes garbage, __proto__ lines, a huge line and binary into ATLAS_SPANS_FILE: readSpans never throws, nothing polluted', async () => {
    const port = await freePort();
    const code = `
const fs = require('node:fs');
require('node:http').createServer((q, r) => {
  const f = process.env.ATLAS_SPANS_FILE;
  fs.appendFileSync(f, '{"__proto__":{"polluted":"CANARY_POL"}}\\n{"constructor":{"prototype":{"p2":1}}}\\n');
  fs.appendFileSync(f, 'x'.repeat(3 * 1024 * 1024) + '\\n');
  fs.appendFileSync(f, Buffer.from([0, 255, 254, 10, 1, 2, 3, 10]));
  fs.appendFileSync(f, '{"marker":"hookError","code":"APP_WROTE_THIS"}\\n');
  r.end('done');
}).listen(Number(process.env.PORT), process.env.HOST);
`;
    const root = await makeProject({ processes: [{ name: 'evil', port, code }] });
    const app = await start({ rootDir: root, trust: true });
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('done');
    const r = await readSpans(onlyFile(app));
    expect(Array.isArray(r.spans)).toBe(true);
    expect(r.invalid).toBeGreaterThanOrEqual(3);
    expect(r.hookError).toBe(true); // the app CAN fake the marker (documented: the marker is a warning only, never trusted for anything else)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(({} as Record<string, unknown>)['p2']).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('CANARY_POL');
  });

  it('an app that replaces the spans file with a link to a secret file: readSpans reads nothing and echoes nothing', async () => {
    const why = await linkProblem();
    if (why !== undefined) return void console.warn(`SKIP: ${why}`);
    const secretDir = await tmp('atlas-secret-');
    const secret = join(secretDir, 'secret.jsonl');
    await writeFile(secret, `${JSON.stringify({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentId: null, name: 'CANARY_SECRET_SPAN', kind: 1, startNs: 1, durationMs: 1, status: 'ok' })}\n`);
    const port = await freePort();
    const code = `
const fs = require('node:fs');
require('node:http').createServer((q, r) => {
  const f = process.env.ATLAS_SPANS_FILE;
  try { fs.rmSync(f, { force: true }); fs.symlinkSync(${JSON.stringify(secret)}, f, 'file'); r.end('linked'); } catch (e) { r.end('nolink'); }
}).listen(Number(process.env.PORT), process.env.HOST);
`;
    const root = await makeProject({ processes: [{ name: 'evil', port, code }] });
    const app = await start({ rootDir: root, trust: true });
    const said = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    if (said !== 'linked') return void console.warn('SKIP: the app could not make a link here');
    const r = await readSpans(onlyFile(app));
    expect(r.spans).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('CANARY_SECRET_SPAN');
  });
});

describe('E8, E28: the original is untouched, the copy is removed, nothing is left', () => {
  it('E8/E28: after real traffic and stop(): the original folder hash is identical, the copy is gone, no process of the run is left', async () => {
    const { root, port } = await teamChatProject();
    const before = await hashTree(root);
    const listing = (await readdir(root)).sort();
    const workRoot = await tmp('atlas-work-');
    const app = await start({ rootDir: root, trust: true, workRoot });
    await traffic(`http://127.0.0.1:${port}`);
    await waitSpans(onlyFile(app), (x) => x.spans.some((s) => s['http.status_code'] === 404));
    expect(await exists(onlyFile(app))).toBe(true);
    expect(await hashTree(root)).toBe(before); // while running too: chat.db and .atlas are in the copy only
    await app.stop();
    expect(await exists(app.copyDir)).toBe(false);
    expect(await readdir(workRoot)).toEqual([]);
    expect(await hashTree(root)).toBe(before);
    expect((await readdir(root)).sort()).toEqual(listing);
    // port release: poll, do not assume (Windows closes sockets a moment after the kill)
    expect(await waitFor(async () => ((await accepts(port)) ? undefined : true), 10_000), 'port refuses after stop').toBe(true);
    if (!IS_WINDOWS) {
      const left = psTable().filter((p) => p.cmd.includes(app.copyDir) || p.cmd.includes(workRoot));
      expect(left, left.map((l) => l.cmd).join('\n')).toEqual([]);
    }
  });
});
