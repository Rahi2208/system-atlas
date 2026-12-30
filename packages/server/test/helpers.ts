/* eslint-disable @typescript-eslint/no-explicit-any */
// Test helpers for packages/server (tester, M4.2, tests-first). Nothing here is production code.
// Raw HTTP is written by hand over `node:net` on purpose: `fetch` would fix Host, Origin and the method for us.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect } from 'node:net';
import type { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, expect } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema, TestRunSchema } from '@system-atlas/schema';
import type { Graph, RuntimeRecording, TestRun } from '@system-atlas/schema';
import { createAtlasServer } from '../src/index.ts';
import type { AtlasServer, AtlasServerOptions, Deps } from '../src/index.ts';

export const IS_WINDOWS = process.platform === 'win32';
export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
export const FIXTURES = join(REPO, 'fixtures');
export const RECORDER_MODULES = join(REPO, 'packages', 'recorder', 'node_modules');

// timers captured BEFORE a test installs fake ones: the guards below must keep working under fake timers
export const realSetTimeout = globalThis.setTimeout;
export const realClearTimeout = globalThis.clearTimeout;
export const sleepReal = (ms: number): Promise<void> => new Promise((ok) => realSetTimeout(ok, ms));
const tick = (): Promise<void> => new Promise((ok) => setImmediate(ok));

// ---------------------------------------------------------------- temp folders
const made: string[] = [];
export async function tmp(prefix = 'atlas-srv-t-'): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}
/** os.tmpdir() reads TMPDIR on POSIX and TEMP / TMP on Windows: point all of them at `dir`; returns the undo */
export function pointTmpAt(dir: string): () => void {
  const old = ['TMPDIR', 'TEMP', 'TMP'].map((k) => [k, process.env[k]] as const);
  for (const [k] of old) process.env[k] = dir;
  return () => {
    for (const [k, v] of old) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}
export function cleanupAfterAll(): void {
  afterAll(async () => {
    for (const d of made.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  });
}

export async function linkProblem(): Promise<string | undefined> {
  const d = await tmp('atlas-link-');
  try {
    await mkdir(join(d, 'a'));
    await symlink(join(d, 'a'), join(d, 'b'), 'junction');
    return undefined;
  } catch (e) {
    return `this machine cannot make directory links (${(e as NodeJS.ErrnoException).code ?? 'error'})`;
  }
}

export function freePort(): Promise<number> {
  return new Promise((ok, bad) => {
    const s = createNetServer();
    s.once('error', bad);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
}

/** sha256 over every file (relative posix path + bytes) and link target below `root`; `skip` is a list of relative posix paths left out */
export async function hashTree(root: string, skip: string[] = []): Promise<string> {
  const h = createHash('sha256');
  const walk = async (rel: string): Promise<void> => {
    const abs = rel === '' ? root : join(root, ...rel.split('/'));
    const names = (await readdir(abs)).sort();
    for (const n of names) {
      const r = rel === '' ? n : `${rel}/${n}`;
      if (skip.includes(r)) continue;
      const st = await lstat(join(root, ...r.split('/')));
      if (st.isSymbolicLink()) h.update(`L ${r} -> ${await readlink(join(root, ...r.split('/')))}\n`);
      else if (st.isDirectory()) {
        h.update(`D ${r}\n`);
        await walk(r);
      } else h.update(`F ${r}\n`).update(await readFile(join(root, ...r.split('/'))));
    }
  };
  await walk('');
  return h.digest('hex');
}

// ---------------------------------------------------------------- fixture data (fresh copies every call)
const readJson = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8').replace(/\r\n/g, '\n'));
export const expectedGraph = (): Graph => GraphSchema.parse(readJson(join(FIXTURES, 'team-chat', 'expected-graph.json')));
export const goldenRecording = (): RuntimeRecording => RuntimeRecordingSchema.parse(readJson(join(FIXTURES, 'team-chat', 'expected-recording.json')));
/**
 * A valid `TestRun` built from the expectations of `fixtures/team-chat/expected-tests.json` (that file is an EXPECTATION, not a TestRun: it has
 * `_comment`, `fixture`, string attempts, no `schemaVersion`/`limits`/`durationMs`). Fresh object on every call.
 */
export const goldenTests = (): TestRun => {
  const exp = readJson(join(FIXTURES, 'team-chat', 'expected-tests.json')) as {
    runner: 'vitest' | 'jest';
    exitCode: number;
    totals: TestRun['totals'];
    files: TestRun['files'];
    tests: { id: string; file: string; fullName: string; ancestors: string[]; title: string; status: TestRun['tests'][number]['status']; attempts: ('passed' | 'failed')[] }[];
  };
  return TestRunSchema.parse({
    schemaVersion: expectedGraph().schemaVersion,
    runner: exp.runner,
    isolation: 'none',
    limits: { timeoutMs: 120_000, maxOutputBytes: 1_048_576, cpuEnforced: false, memoryEnforced: false },
    exitCode: exp.exitCode,
    timedOut: false,
    truncated: false,
    durationMs: 1234,
    totals: exp.totals,
    files: exp.files,
    tests: exp.tests.map((t) => ({ ...t, attempts: t.attempts.map((status, i) => ({ n: i + 1, status, durationMs: 5 })) })),
    diagnostics: [],
  });
};
export const FINDING_FILE = 'client/src/api.js';
export const RULE = 'no-json-on-204';
export const NODE_ID = 'client:client/src/api.js#deleteMessage';
export const FLOW_ID = 'request:DELETE /api/messages/:id';

// ---------------------------------------------------------------- raw HTTP over node:net
export interface Resp {
  status: number;
  statusText: string;
  headers: Record<string, string[]>;
  body: string;
  rawHead: string;
  closedWithoutResponse: boolean;
}
const LOG: Resp[] = [];
/** every response any helper saw since the last `drainLog()`; the canary and CORS checks run over it */
export const drainLog = (): Resp[] => LOG.splice(0);
export const header = (r: Resp, name: string): string | undefined => r.headers[name.toLowerCase()]?.join(', ');

function dechunk(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let i = 0;
  for (;;) {
    const eol = buf.indexOf('\r\n', i);
    if (eol < 0) break;
    const size = parseInt(buf.subarray(i, eol).toString('latin1').split(';')[0] ?? '', 16);
    if (!Number.isFinite(size) || size === 0) break;
    out.push(buf.subarray(eol + 2, eol + 2 + size));
    i = eol + 2 + size + 2;
  }
  return Buffer.concat(out);
}

export function parseResponse(raw: Buffer): Resp {
  const sep = raw.indexOf('\r\n\r\n');
  if (sep < 0) return { status: 0, statusText: '', headers: {}, body: '', rawHead: raw.toString('latin1'), closedWithoutResponse: true };
  const head = raw.subarray(0, sep).toString('latin1');
  const lines = head.split('\r\n');
  const m = /^HTTP\/1\.[01] (\d{3}) ?(.*)$/.exec(lines[0] ?? '');
  const headers: Record<string, string[]> = {};
  for (const l of lines.slice(1)) {
    const c = l.indexOf(':');
    if (c < 0) continue;
    (headers[l.slice(0, c).trim().toLowerCase()] ??= []).push(l.slice(c + 1).trim());
  }
  let body = raw.subarray(sep + 4);
  if ((headers['transfer-encoding'] ?? []).join(',').toLowerCase().includes('chunked')) body = dechunk(body);
  return { status: m ? Number(m[1]) : 0, statusText: m?.[2] ?? '', headers, body: body.toString('utf8'), rawHead: head, closedWithoutResponse: !m };
}

export interface RawOpts {
  /** pieces written one after the other, each after the previous one was handed to the socket (Buffer = bytes as they are) */
  pieces?: (string | Buffer)[];
  /** do not end the socket after writing; the caller wants to see whether the SERVER closes it */
  keepOpen?: boolean;
  /** hard stop so a hang fails instead of freezing the run */
  maxMs?: number;
  /** resolve as soon as the full response head is in (for a server that never closes) */
  untilHead?: boolean;
}

/** Write exact bytes to 127.0.0.1:<port>; resolves with whatever came back when the server closes the socket (or `maxMs`). Socket errors are not failures: the response so far counts. */
export function rawRequest(port: number, input: string | Buffer | (string | Buffer)[], o: RawOpts = {}): Promise<Resp> {
  const pieces = Array.isArray(input) ? input : [input];
  return new Promise((ok) => {
    const chunks: Buffer[] = [];
    const s = connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      realClearTimeout(guard);
      s.destroy();
      const r = parseResponse(Buffer.concat(chunks));
      LOG.push(r);
      ok(r);
    };
    const guard = realSetTimeout(finish, o.maxMs ?? 20_000);
    s.on('data', (d: Buffer) => {
      chunks.push(d);
      if (o.untilHead && Buffer.concat(chunks).includes('\r\n\r\n')) finish();
    });
    s.on('error', () => undefined);
    s.on('close', finish);
    s.on('connect', () => {
      void (async () => {
        for (const p of pieces) {
          if (done) return;
          await new Promise<void>((w) => s.write(p, () => w()));
          await tick();
        }
        if (!o.keepOpen && !done) s.end();
      })();
    });
  });
}

export interface Call {
  method?: string;
  path?: string;
  /** replaces the default Host (`127.0.0.1:<port>`); `null` = no Host header at all */
  host?: string | null;
  /** extra/overriding headers; a value of `null` removes a default header; an array makes the header appear several times */
  headers?: Record<string, string | string[] | null>;
  token?: string | null;
  /** a JSON body (stringified), or a ready string/Buffer sent as is */
  json?: unknown;
  body?: string | Buffer;
  origin?: string | null;
}

/** Build one HTTP/1.1 request by hand. Defaults describe a GOOD request: right Host, Bearer token, right Origin on POST/DELETE. */
export function buildRequest(srv: { port: number; token: string }, c: Call = {}): Buffer {
  const method = c.method ?? 'GET';
  const path = c.path ?? '/api/session';
  const body = c.json !== undefined ? Buffer.from(JSON.stringify(c.json)) : typeof c.body === 'string' ? Buffer.from(c.body) : c.body;
  const h: [string, string][] = [];
  const set = (k: string, v: string | string[] | null | undefined): void => {
    if (v === null || v === undefined) return;
    for (const x of Array.isArray(v) ? v : [v]) h.push([k, x]);
  };
  if (c.host !== null) set('Host', c.host ?? `127.0.0.1:${srv.port}`);
  const token = c.token === undefined ? srv.token : c.token;
  if (token !== null) set('Authorization', `Bearer ${token}`);
  const origin = c.origin === undefined ? (method === 'GET' ? null : `http://127.0.0.1:${srv.port}`) : c.origin;
  if (origin !== null) set('Origin', origin);
  if (body !== undefined && !(c.headers && 'Content-Type' in c.headers)) set('Content-Type', 'application/json');
  if (body !== undefined && !(c.headers && ('Transfer-Encoding' in c.headers || 'Content-Length' in c.headers))) set('Content-Length', String(body.length));
  set('Connection', 'close');
  for (const [k, v] of Object.entries(c.headers ?? {})) {
    const i = h.findIndex(([n]) => n.toLowerCase() === k.toLowerCase());
    if (v === null) {
      if (i >= 0) h.splice(i, 1);
      continue;
    }
    if (i >= 0) h.splice(i, 1);
    set(k, v);
  }
  const head = `${method} ${path} HTTP/1.1\r\n${h.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
  return body ? Buffer.concat([Buffer.from(head, 'latin1'), body]) : Buffer.from(head, 'latin1');
}

export async function call(srv: { port: number; token: string }, c: Call = {}, o: RawOpts = {}): Promise<Resp> {
  return rawRequest(srv.port, buildRequest(srv, c), o);
}

export function json(r: Resp): any {
  try {
    return JSON.parse(r.body);
  } catch {
    throw new Error(`response body is not JSON (status ${r.status})`);
  }
}

// ---------------------------------------------------------------- shared expectations
/** `Access-Control-*` must not exist on ANY response (spec: server section) */
export function expectNoCors(r: Resp): void {
  const bad = Object.keys(r.headers).filter((k) => k.startsWith('access-control-'));
  expect(bad, 'Access-Control-* headers').toEqual([]);
}
/** the headers the spec puts on everything the server's own code sends */
export function expectSecurityHeaders(r: Resp, opts: { statusPage?: boolean } = {}): void {
  expect(header(r, 'cache-control')).toBe('no-store');
  expect(header(r, 'x-content-type-options')).toBe('nosniff');
  expect(header(r, 'referrer-policy')).toBe('no-referrer');
  expect(header(r, 'cross-origin-resource-policy')).toBe('same-origin');
  expect(header(r, 'x-frame-options')).toBe('DENY');
  const csp = header(r, 'content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  if (opts.statusPage) expect(csp).toContain("style-src 'unsafe-inline'");
  else expect(csp).not.toContain('unsafe-inline');
  expectNoCors(r);
}
/** the error body of the spec: exactly `{ error: { code, args } }` */
export function expectError(r: Resp, status: number, code?: string): void {
  expect(r.status).toBe(status);
  expect(header(r, 'content-type')).toMatch(/^application\/json; charset=utf-8$/i);
  const b = json(r);
  expect(Object.keys(b)).toEqual(['error']);
  expect(Object.keys(b.error).sort()).toEqual(['args', 'code']);
  expect(typeof b.error.code).toBe('string');
  expect(Array.isArray(b.error.args)).toBe(true);
  if (code !== undefined) expect(b.error.code).toBe(code);
  expectSecurityHeaders(r);
}

/** register: after every test no response seen may carry an Access-Control-* header */
export function checkCorsAfterEach(): void {
  afterEach(() => {
    for (const r of drainLog()) expectNoCors(r);
  });
}

// ---------------------------------------------------------------- waiting on conditions (no sleeps)
export async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await tick();
    await sleepReal(5);
  }
}

// ---------------------------------------------------------------- SSE client (node:http, so the body arrives de-chunked)
export interface SseEvent {
  event: string;
  data: string;
  lines: string[];
}
export interface SseClient {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** the body when the status was not 200 */
  body: string;
  events: SseEvent[];
  raw: () => string;
  waitForEvent: (pred: (e: SseEvent) => boolean, what: string, ms?: number) => Promise<SseEvent>;
  closed: Promise<void>;
  isClosed: () => boolean;
  localPort: () => number | undefined;
  close: () => void;
}

export function openSse(srv: { port: number; token: string }, o: { token?: string | null; pause?: boolean } = {}): Promise<SseClient> {
  return new Promise((ok, bad) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${srv.port}`, Accept: 'text/event-stream' };
    const token = o.token === undefined ? srv.token : o.token;
    if (token !== null) headers['Authorization'] = `Bearer ${token}`;
    const req = httpRequest({ host: '127.0.0.1', port: srv.port, path: '/api/events', method: 'GET', headers, agent: false }, (res) => {
      let raw = '';
      const events: SseEvent[] = [];
      let closed = false;
      const waiters: (() => void)[] = [];
      const closedP = new Promise<void>((done) => {
        const end = (): void => {
          closed = true;
          waiters.splice(0).forEach((w) => w());
          done();
        };
        res.on('end', end);
        res.on('close', end);
        res.on('error', end);
      });
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (d: string) => {
        raw += d;
        if (res.statusCode !== 200) body += d;
        const text = raw.replace(/\r\n/g, '\n');
        const frames = text.split('\n\n');
        frames.pop(); // the last piece is not finished yet
        events.length = 0;
        for (const f of frames) {
          if (f.trim() === '' || f.split('\n').every((l) => l.startsWith(':'))) continue;
          const lines = f.split('\n');
          const ev = lines.find((l) => l.startsWith('event:'))?.slice(6).trim() ?? '';
          const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
          events.push({ event: ev, data, lines });
        }
        waiters.splice(0).forEach((w) => w());
      });
      if (o.pause) res.pause();
      const localPort = res.socket?.localPort;
      const client: SseClient = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        get body() {
          return body;
        },
        events,
        raw: () => raw,
        waitForEvent: (pred, what, ms = 15_000) =>
          new Promise<SseEvent>((found, nope) => {
            const t = realSetTimeout(() => nope(new Error(`timed out waiting for SSE event: ${what}`)), ms);
            const look = (): void => {
              const e = events.find(pred);
              if (e) {
                realClearTimeout(t);
                found(e);
              } else if (closed) {
                realClearTimeout(t);
                nope(new Error(`SSE stream closed while waiting for: ${what}`));
              } else waiters.push(look);
            };
            look();
          }),
        closed: closedP,
        isClosed: () => closed,
        localPort: () => localPort,
        close: () => {
          req.destroy();
          res.destroy();
        },
      };
      allSse.push(client);
      ok(client);
    });
    req.on('error', bad);
    req.end();
  });
}
const allSse: SseClient[] = [];
afterAll(() => {
  for (const c of allSse.splice(0)) c.close();
});

export const parseData = (e: SseEvent): any => JSON.parse(e.data);

// ---------------------------------------------------------------- fake libraries
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

export const STATS = { filesRead: 3, cacheHits: 0, nodesOmitted: 0, ms: 1 };

export interface Calls {
  analyze: { rootDir: string; cacheDir?: string; signal?: AbortSignal }[];
  runTests: { rootDir: string; trust: boolean; signal?: AbortSignal }[];
  recordApp: { rootDir: string; trust: boolean; signal?: AbortSignal }[];
}

/** fast fakes: the golden graph / recording / test run come straight back; every call is written down */
export function fastDeps(calls: Calls = { analyze: [], runTests: [], recordApp: [] }, extra: Partial<Deps> = {}): { deps: Partial<Deps>; calls: Calls } {
  const deps: Partial<Deps> = {
    analyze: ((o: Calls['analyze'][number]) => {
      calls.analyze.push(o);
      return Promise.resolve({ graph: expectedGraph(), diagnostics: [], stats: { ...STATS } });
    }) as unknown as Deps['analyze'],
    runTests: ((o: Calls['runTests'][number]) => {
      calls.runTests.push(o);
      return Promise.resolve(goldenTests());
    }) as unknown as Deps['runTests'],
    recordApp: ((o: Calls['recordApp'][number]) => {
      calls.recordApp.push(o);
      return Promise.resolve(goldenRecording());
    }) as unknown as Deps['recordApp'],
    ...extra,
  };
  return { deps, calls };
}

// ---------------------------------------------------------------- server lifecycle
const started: AtlasServer[] = [];
afterAll(async () => {
  for (const s of started.splice(0)) await s.close().catch(() => undefined);
});

/** a small project folder (any content: the libraries are fakes) with a .gitignore and a source file */
export async function makeProject(extra: Record<string, string> = {}): Promise<string> {
  const root = join(await tmp(), 'proj');
  await mkdir(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{ "name": "proj" }\n');
  await writeFile(join(root, '.gitignore'), 'node_modules\n');
  await writeFile(join(root, 'client', 'src', 'api.js'), '// source\n');
  for (const [rel, text] of Object.entries(extra)) {
    await mkdir(join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(root, ...rel.split('/')), text);
  }
  return root;
}

export const newToken = (): string => randomBytes(32).toString('base64url');

export interface Started {
  srv: AtlasServer;
  root: string;
  calls: Calls;
  token: string;
}
/** start a real listener on a free port with the fast fakes; waits until the automatic analysis is over */
export async function start(o: Partial<AtlasServerOptions> & { deps?: Partial<Deps>; idle?: boolean; real?: (keyof Deps)[] } = {}): Promise<Started> {
  const root = o.rootDir ?? (await makeProject());
  // M4.2 behaviour stays pinned: by default the UI folder is an EMPTY folder (so `/` is the status page and `/index.html` an unknown path),
  // whatever `packages/web/dist` holds after a build. static.test.ts pins the UI default with `real: ['staticRoot']`.
  const { deps, calls } = fastDeps(undefined, { staticRoot: await tmp('atlas-nodist-'), ...o.deps });
  for (const k of o.real ?? []) delete deps[k]; // this library is the REAL one (the key is absent, so the server's default is used)
  const { idle: _i, real: _r, ...serverOpts } = o;
  void _i;
  void _r;
  const srv = await createAtlasServer({ trust: false, ...serverOpts, rootDir: root, deps });
  started.push(srv);
  const s: Started = { srv, root, calls, token: srv.token };
  if (o.idle !== false) await idle(srv);
  return s;
}
export async function idle(srv: { port: number; token: string }): Promise<void> {
  await waitFor(async () => {
    const r = await call(srv, { path: '/api/session' });
    return r.status === 200 && json(r).jobs.running === null ? true : undefined;
  }, 'no job running');
}
export async function stop(s: AtlasServer): Promise<void> {
  const i = started.indexOf(s);
  if (i >= 0) started.splice(i, 1);
  await s.close();
}

export async function getJob(srv: { port: number; token: string }, id: string): Promise<any> {
  const r = await call(srv, { path: `/api/jobs/${encodeURIComponent(id)}` });
  expect(r.status).toBe(200);
  return json(r);
}
export async function postJob(srv: { port: number; token: string }, kind: string): Promise<Resp> {
  return call(srv, { method: 'POST', path: '/api/jobs', json: { kind } });
}
export async function waitJob(srv: { port: number; token: string }, id: string, pred: (j: any) => boolean, what: string, ms = 15_000): Promise<any> {
  return waitFor(async () => {
    const j = await getJob(srv, id);
    return pred(j) ? j : undefined;
  }, what, ms);
}
export const finished = (j: { status: string }): boolean => ['done', 'failed', 'cancelled'].includes(j.status);

/** the body of a data route with `apiVersion` taken away, or the value under `key` when the server wraps it (the spec does not pin the shape: see 03-tests.md) */
export function unwrap(body: any, key: string): any {
  if (body && typeof body === 'object' && body[key] && typeof body[key] === 'object' && !Array.isArray(body[key])) return body[key];
  const { apiVersion: _a, diagnostics: _d, stats: _s, ...rest } = body ?? {};
  void _a;
  void _d;
  void _s;
  return rest;
}

// ---------------------------------------------------------------- canary scan (E92)
export interface Canaries {
  /** strings that must never appear in a response */
  strings: string[];
  /** patterns that must never match */
  patterns: RegExp[];
}
const sentinels = ['<copy>', '<project>', '<atlas>'];
export function canaries(root: string, token: string, extra: string[] = []): Canaries {
  const seen = new Set<string>();
  const add = (s: string): void => {
    if (s.length >= 4) seen.add(s);
  };
  for (const p of [root, tmpdir(), homedir(), process.cwd(), REPO, join(root, '..')]) {
    add(p);
    add(p.replace(/\\/g, '/'));
    add(p.replace(/\//g, '\\'));
    add(encodeURI(p));
    add(JSON.stringify(p).slice(1, -1)); // as a JSON string
  }
  add(token);
  for (const s of sentinels) add(s);
  for (const s of extra) add(s);
  return { strings: [...seen], patterns: [/^\s+at .+\(.+\)$/m, /^\s+at \S+:\d+:\d+$/m, /node:internal/, /\.[cm]?[jt]s:\d+:\d+/, /\bnode_modules\b/, /Error: /] };
}
export function expectClean(text: string, c: Canaries, where: string): void {
  for (const s of c.strings) expect(text.includes(s), `${where}: contains a forbidden string (${s.length} chars)`).toBe(false);
  for (const p of c.patterns) expect(p.test(text), `${where}: matches ${String(p)}`).toBe(false);
}

export type { Socket };
