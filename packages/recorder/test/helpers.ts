// Test helpers for packages/recorder (tester, M3.1). Nothing here is production code.
// Test projects are small throwaway folders built from the spec (run.json + package.json + a JS file per process).
// Every port comes from `freePort()`, so tests do not fight over 3001/5173 or over each other.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import type { Server } from 'node:net';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';

export const IS_WINDOWS = process.platform === 'win32';

// ---------------------------------------------------------------- temp dirs
const made: string[] = [];
const servers: Server[] = [];

export async function tmp(prefix = 'atlas-rec-t-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export function cleanupAfterAll(): void {
  afterAll(async () => {
    for (const s of servers) s.close();
    for (const d of made) await rm(d, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  });
}

// ---------------------------------------------------------------- ports
/** A port that is free right now on 127.0.0.1 (ask the OS, close, hand it out). */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen({ port: 0, host: '127.0.0.1' }, () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => done(port));
    });
  });
}

/** Hold a port on 127.0.0.1 (the "busy" side of E9). Call `.close()` to release. */
export function occupy(port: number): Promise<Server> {
  return new Promise((done, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen({ port, host: '127.0.0.1' }, () => {
      servers.push(srv);
      done(srv);
    });
  });
}

/** Does something accept a TCP connection on this port? (false = refused) */
export function accepts(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    sock.once('connect', () => {
      sock.destroy();
      done(true);
    });
    sock.once('error', () => done(false));
  });
}

// ---------------------------------------------------------------- code snippets for the apps under test
/** A CommonJS HTTP server. `/env` answers with the child's whole env as JSON. */
export const HTTP_APP = `
const http = require('node:http');
http.createServer((q, r) => {
  if (q.url === '/env') { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(process.env)); return; }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

// ---------------------------------------------------------------- project builder
export interface ProcSpec {
  name: string;
  port: number;
  /** folder of the process, relative, posix. Default '.' */
  cwd?: string;
  /** JS source of the entry file. Default HTTP_APP */
  code?: string;
  /** file name of the entry in the cwd. Default 'app.js' */
  file?: string;
  /** script TEXT in package.json. Default `node <file>` */
  script?: string;
  readyPath?: string;
  trace?: boolean;
}

export interface ProjectSpec {
  processes: ProcSpec[];
  /** extra files (relative posix path -> text) */
  files?: Record<string, string>;
  /** extra top-level keys of run.json */
  runJson?: Record<string, unknown>;
}

export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
}

/** Build a project; returns its root (a real path). */
export async function makeProject(spec: ProjectSpec): Promise<string> {
  const root = join(await tmp(), 'proj');
  await mkdir(root, { recursive: true });
  const byCwd = new Map<string, Record<string, string>>();
  const procs = spec.processes.map((p) => {
    const cwd = p.cwd ?? '.';
    const file = p.file ?? 'app.js';
    const dir = cwd === '.' ? '' : `${cwd}/`;
    return { p, cwd, file, dir };
  });
  const files: Record<string, string> = {};
  for (const { p, cwd, file, dir } of procs) {
    files[`${dir}${file}`] = p.code ?? HTTP_APP;
    const scripts = byCwd.get(cwd) ?? {};
    scripts['start'] = p.script ?? `node ${file}`;
    byCwd.set(cwd, scripts);
  }
  for (const [cwd, scripts] of byCwd) {
    files[`${cwd === '.' ? '' : `${cwd}/`}package.json`] = JSON.stringify({ name: 'x', private: true, scripts });
  }
  files['.system-atlas/run.json'] = JSON.stringify({
    version: 1,
    processes: procs.map(({ p, cwd }) => ({
      name: p.name,
      cwd,
      script: 'start',
      port: p.port,
      ...(p.readyPath !== undefined ? { readyPath: p.readyPath } : {}),
      ...(p.trace !== undefined ? { trace: p.trace } : {}),
    })),
    baseUrl: `http://127.0.0.1:${spec.processes[0]?.port ?? 1}`,
    ...(spec.runJson ?? {}),
  });
  await writeFiles(root, { ...files, ...(spec.files ?? {}) });
  return root;
}

/** Can this machine make links? (Windows may need rights.) Returns a reason when not. */
export async function linkProblem(): Promise<string | undefined> {
  const dir = await tmp('atlas-link-');
  try {
    await mkdir(join(dir, 'a'));
    await symlink(join(dir, 'a'), join(dir, 'l'), 'junction');
    return undefined;
  } catch (e) {
    return `this machine cannot make links here (${(e as NodeJS.ErrnoException).code ?? 'error'})`;
  }
}

// ---------------------------------------------------------------- hashing the user's folder (E8)
/** Hash of a whole tree WITHOUT following links: names, kinds, file bytes, link targets. */
export async function hashTree(root: string): Promise<string> {
  const h = createHash('sha256');
  const walk = async (dir: string, rel: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const n of names) {
      const abs = join(dir, n);
      const r = rel === '' ? n : `${rel}/${n}`;
      const st = await lstat(abs);
      if (st.isSymbolicLink()) h.update(`L ${r} -> ${await readlink(abs)}\n`);
      else if (st.isDirectory()) {
        h.update(`D ${r}\n`);
        await walk(abs, r);
      } else h.update(`F ${r} ${st.size} ${createHash('sha256').update(await readFile(abs)).digest('hex')}\n`);
    }
  };
  await walk(root, '');
  return h.digest('hex');
}

// ---------------------------------------------------------------- processes
export function isAlive(pid: number): boolean {
  if (IS_WINDOWS) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    // a zombie counts as gone (PID 1 in a container may not reap); read the state with ps
    const out = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out !== '' && !out.startsWith('Z');
  } catch {
    return false; // ps exits 1 when the pid does not exist
  }
}

export async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 10_000, step = 100): Promise<T | undefined> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() >= until) return undefined;
    await new Promise((r) => setTimeout(r, step));
  }
}

export async function readPid(file: string): Promise<number | undefined> {
  try {
    const n = Number((await readFile(file, 'utf8')).trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** `[pid, ppid, pgid, command]` for every process (POSIX only). */
export function psTable(): { pid: number; ppid: number; pgid: number; cmd: string }[] {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const rows: { pid: number; ppid: number; pgid: number; cmd: string }[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), cmd: m[4] ?? '' });
  }
  return rows;
}

/** A JS source that spawns a long-sleeping grandchild (same group), writes both pids to `pidFile` (absolute), then serves HTTP. */
export function treeApp(pidFile: string): string {
  return `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + kid.pid + '\\n');
${HTTP_APP}
`;
}

export async function readPids(file: string): Promise<number[]> {
  const text = await readFile(file, 'utf8');
  return text.split('\n').map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

// ---------------------------------------------------------------- M3.2 helpers (tester): spans, team-chat, CJS app
import { cp, symlink as symlinkFs } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { readAllSpans } from '../src/index.ts';
import type { AllSpansResult } from '../src/index.ts';
import type { Span } from '@system-atlas/schema';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const FIXTURE_TEAM_CHAT = join(HERE, '..', '..', '..', 'fixtures', 'team-chat');
export const RECORDER_MODULES = join(HERE, '..', 'node_modules');
export const HOOK_DIR = join(HERE, '..', 'src', 'hook');

/** Link packages of the recorder's own node_modules into `<root>/node_modules` (the "no install" mirror trick of M2). */
export async function linkModules(root: string, names: string[]): Promise<void> {
  await mkdir(join(root, 'node_modules'), { recursive: true });
  for (const name of names) await symlinkFs(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
}

/** The real team-chat fixture (ESM) in a temp folder; ONE process (the server) on a free port, hook on. */
export async function teamChatProject(): Promise<{ root: string; port: number }> {
  const root = join(await tmp(), 'team-chat');
  await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
  await linkModules(root, ['express', 'better-sqlite3']);
  const port = await freePort();
  await writeFile(
    join(root, '.system-atlas', 'run.json'),
    JSON.stringify({
      version: 1,
      processes: [{ name: 'server', cwd: 'server', script: 'start', port, readyPath: '/api/messages' }],
      baseUrl: `http://127.0.0.1:${port}`,
    }),
  );
  return { root, port };
}

/** A CommonJS Express + better-sqlite3 app (E45). `tag` makes the route names of two processes differ (`/<tag>`). */
export const cjsApp = (tag = 'x'): string => `
const express = require('express');
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec('CREATE TABLE m (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT)');
const app = express();
app.use(express.json());
app.get('/api/messages', (q, r) => r.json(db.prepare('SELECT id, t FROM m ORDER BY id').all()));
app.post('/api/messages', (q, r) => {
  const i = db.prepare('INSERT INTO m (t) VALUES (?)').run(String(q.body.t));
  r.status(201).json({ id: Number(i.lastInsertRowid) });
});
app.delete('/api/messages/:id', (q, r) => { db.prepare('DELETE FROM m WHERE id = ?').run(Number(q.params.id)); r.sendStatus(204); });
app.get('/${tag}', (q, r) => r.send('${tag}'));
app.get('/hang', () => {});
app.get('/pid', (q, r) => r.json({ pid: process.pid }));
app.get('/sql', (q, r) => {
  const rows = db.prepare("SELECT 'a--b' AS x, 'CANARY_AFTER_DASH' AS y, 77 AS n -- CANARY_COMMENT\\n WHERE 'c/*d' = ? /* CANARY_BLOCK */").all('CANARY_SQL_PARAM');
  r.json(rows);
});
app.listen(Number(process.env.PORT), process.env.HOST);
`;

/** CommonJS app that reports how it was started. */
export const INFO_APP = `
require('node:http').createServer((q, r) => {
  r.setHeader('content-type', 'application/json');
  r.end(JSON.stringify({ execArgv: process.execArgv, spansEnv: process.env.ATLAS_SPANS_FILE ?? null, pid: process.pid }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;

export async function getJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  return (await res.json()) as T;
}

export type SpansFiles = string | string[] | Record<string, string>;
const listOf = (f: SpansFiles): string[] => (typeof f === 'string' ? [f] : Array.isArray(f) ? f : Object.values(f));

/** The one spans file of an app with exactly one traced process. */
export function onlyFile(app: { spansFiles: Record<string, string> }): string {
  const all = Object.values(app.spansFiles);
  if (all.length !== 1) throw new Error(`expected one traced process, got ${all.length}`);
  return all[0] as string;
}

/**
 * Re-read the spans file(s) until `pred` is true AND the read is clean (no invalid line: while the app still writes, a
 * half-written LAST line looks invalid) AND the next read, 100 ms later, is the same (same span count). The hook writes
 * a span a moment after the response, so one read that passes `pred` can still be before the last spans (A-M3-18).
 * After `ms` the last read is returned as it is, so a real failure still shows.
 */
export async function waitSpans(files: SpansFiles, pred: (r: AllSpansResult) => boolean, ms = 20_000): Promise<AllSpansResult> {
  const list = listOf(files);
  const until = Date.now() + ms;
  let r = await readAllSpans(list);
  for (;;) {
    if (pred(r) && r.invalid === 0) {
      await new Promise((ok) => setTimeout(ok, 100));
      const again = await readAllSpans(list);
      if (pred(again) && again.invalid === 0 && again.spans.length === r.spans.length) return again;
      r = again;
    } else {
      if (Date.now() >= until) return r;
      await new Promise((ok) => setTimeout(ok, 50));
      r = await readAllSpans(list);
    }
    if (Date.now() >= until) return r;
  }
}

/** Follow `parentId` up from a span. Returns the chain (the span first). Stops at a root or a missing parent. */
export function chainUp(spans: Span[], start: Span): Span[] {
  const byId = new Map(spans.map((s) => [`${s.traceId}/${s.spanId}`, s]));
  const chain = [start];
  let cur = start;
  for (let i = 0; i < 50 && cur.parentId !== null; i++) {
    const next = byId.get(`${cur.traceId}/${cur.parentId}`);
    if (next === undefined) break;
    chain.push(next);
    cur = next;
  }
  return chain;
}

export const goodSpan = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  parentId: null,
  name: 'GET /x',
  kind: 1,
  startNs: 1700000000000000000,
  durationMs: 1.5,
  status: 'ok',
  'http.method': 'GET',
  'http.route': '/x',
  'http.status_code': 200,
  ...over,
});

// ---------------------------------------------------------------- M3.3a helpers (tester): hostile servers, env, browser processes
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { readFileSync } from 'node:fs';

export interface Counting {
  port: number;
  /** TCP connections + HTTP requests + upgrades, all added up (any one of them is a breach) */
  hits(): number;
  /** what was seen, for the failure message (request line / event name) */
  log: string[];
  close(): Promise<void>;
}

/** A "second server" that is NOT in run.json. Counts every TCP connection, HTTP request and upgrade. It answers 200 so a leak is loud. */
export async function countingServer(): Promise<Counting> {
  const port = await freePort();
  const log: string[] = [];
  let n = 0;
  const srv = createHttpServer((q, res) => {
    n++;
    log.push(`request ${q.method} ${q.url}`);
    res.setHeader('access-control-allow-origin', '*');
    res.end('x');
  });
  srv.on('upgrade', (q, sock) => {
    n++;
    log.push(`upgrade ${q.url}`);
    sock.destroy();
  });
  srv.on('connection', () => {
    n++;
    log.push('connection');
  });
  await new Promise<void>((ok, fail) => {
    srv.once('error', fail);
    srv.listen(port, '127.0.0.1', ok);
  });
  servers.push(srv);
  return { port, hits: () => n, log, close: () => new Promise((ok) => srv.close(() => ok())) };
}

/** A fake HTTP proxy: a raw TCP server that counts connections and drops them. */
export async function countingProxy(): Promise<Counting> {
  const port = await freePort();
  const log: string[] = [];
  let n = 0;
  const srv = createNetServer((sock) => {
    n++;
    log.push('connection');
    sock.on('error', () => undefined);
    // what the client asks for tells which request went to the proxy (CONNECT host:443, GET http://host/...)
    sock.once('data', (d) => {
      log.push(`first line: ${d.toString('latin1').split('\n')[0]?.slice(0, 80) ?? ''}`);
      sock.destroy();
    });
    setTimeout(() => sock.destroy(), 2000).unref();
  });
  await new Promise<void>((ok, fail) => {
    srv.once('error', fail);
    srv.listen(port, '127.0.0.1', ok);
  });
  servers.push(srv);
  return { port, hits: () => n, log, close: () => new Promise((ok) => srv.close(() => ok())) };
}

/** Set env vars (undefined = delete) for the time of `fn`, then put every one back as it was. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const before: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) before[k] = process.env[k];
  const apply = (src: Record<string, string | undefined>): void => {
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(before);
  }
}

/** pids of browser processes (Chromium, Chrome, headless shell) on this machine. POSIX only (uses `ps`). */
export function browserPids(): number[] {
  return psTable()
    .filter((p) => /chrom(e|ium)|headless[-_]shell/i.test(p.cmd.split(' --')[0] ?? ''))
    .map((p) => p.pid);
}

/** pids whose command line contains `needle` (a unique temp folder name of one run). POSIX only. */
export function pidsWithCmd(needle: string): number[] {
  return psTable()
    .filter((p) => p.cmd.includes(needle) && p.pid !== process.pid)
    .map((p) => p.pid);
}

export function readLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '');
  } catch {
    return [];
  }
}

/** Is the file/dir tree below `dir` (max depth) holding a file whose name or content contains `needle`? (download must not land) */
export async function findOnDisk(dir: string, needle: string, depth = 3, skip: string[] = ['node_modules', '.git']): Promise<string[]> {
  const found: string[] = [];
  const walk = async (d: string, left: number): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(d);
    } catch {
      return;
    }
    for (const n of names) {
      if (skip.includes(n)) continue;
      const abs = join(d, n);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (n.includes(needle)) found.push(abs);
      if (st.isDirectory() && left > 0) await walk(abs, left - 1);
      else if (st.isFile() && st.size < 1_000_000) {
        try {
          if ((await readFile(abs)).includes(needle)) found.push(abs);
        } catch {
          /* unreadable: ignore */
        }
      }
    }
  };
  await walk(dir, depth);
  return found;
}

/**
 * Watch (every 100 ms) which browser processes are descendants of THIS test process, so "nothing of this run is left" is not
 * confused by a browser of another test run on the same machine. `stop()` gives every pid seen. POSIX only (uses `ps`).
 */
export function trackBrowsers(): { stop(): number[] } {
  const seen = new Set<number>();
  const sample = (): void => {
    let rows: ReturnType<typeof psTable>;
    try {
      rows = psTable();
    } catch {
      return;
    }
    const kids = new Map<number, number[]>();
    for (const p of rows) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
    const mine = new Set<number>();
    const walk = (pid: number): void => {
      for (const k of kids.get(pid) ?? []) {
        if (!mine.has(k)) {
          mine.add(k);
          walk(k);
        }
      }
    };
    walk(process.pid);
    for (const p of rows) if (mine.has(p.pid) && /chrom(e|ium)|headless[-_]shell/i.test(p.cmd.split(' --')[0] ?? '')) seen.add(p.pid);
  };
  sample();
  const timer = setInterval(sample, 100);
  timer.unref();
  return {
    stop(): number[] {
      clearInterval(timer);
      sample();
      return [...seen];
    },
  };
}

// ---------------------------------------------------------------- M3.3a guard probes (tester): one page, three servers, B counts everything
import { createSocket } from 'node:dgram';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { chromium } from 'playwright-core';
import { launchGuardedBrowser } from '../src/test-only.ts';

/** UDP socket on 127.0.0.1:<port> that counts datagrams (STUN / QUIC to the second server). `undefined` when the port is taken for UDP. */
export interface UdpCount {
  /** datagrams seen, WITHOUT the one barrier datagram of `settle()` */
  count(): number;
  /** send one datagram of our own and wait until the socket has seen it: everything sent before it has been counted */
  settle(): Promise<void>;
  close(): Promise<void>;
}

export async function udpCounter(port: number): Promise<UdpCount | undefined> {
  const sock = createSocket('udp4');
  let n = 0;
  let barriers = 0;
  sock.on('message', (m) => {
    if (m.toString('latin1') === 'ATLAS-BARRIER') barriers++;
    else n++;
  });
  try {
    await new Promise<void>((ok, fail) => {
      sock.once('error', fail);
      sock.bind(port, '127.0.0.1', () => ok());
    });
  } catch {
    sock.close();
    return undefined;
  }
  sock.on('error', () => undefined);
  return {
    count: () => n,
    async settle() {
      const want = barriers + 1;
      const out = createSocket('udp4');
      await new Promise<void>((ok) => out.send('ATLAS-BARRIER', port, '127.0.0.1', () => ok()));
      out.close();
      await waitFor(() => (barriers >= want ? true : undefined), 5_000, 10);
    },
    close: () => new Promise((ok) => sock.close(() => ok())),
  };
}

export interface ProbeCtx {
  /** the page's own origins, `http://127.0.0.1:<port>`; A and A2 are both in run.json */
  A: string;
  A2: string;
  /** the second server (NOT in run.json): origin, ws origin and port */
  E: string;
  WS: string;
  B: number;
  /** which of the two allowed servers answers right now (`A` or `A2`) */
  self: string;
  pathname: string;
  search: string;
}

export type ProbeRoute =
  | string
  | { body: string; type?: string; status?: number; headers?: Record<string, string | string[]> }
  | ((q: IncomingMessage, res: ServerResponse, c: ProbeCtx) => void);

export interface ProbeSpec {
  /** pathname -> answer. `a2:/x` is used on the second allowed server only. Strings get __A__ __A2__ __E__ __WS__ __B__ replaced. */
  routes: Record<string, ProbeRoute>;
  entry?: string;
  /** false = plain Chromium without any guard (a control: proves the probe CAN reach B) */
  guarded?: boolean;
  /** marks (`/mark/<name>` on A or A2) that must all be seen before the page is judged finished. Default ['done'] */
  done?: string[];
  /** give the page this long to finish (ms) */
  waitMs?: number;
  /**
   * For a page that is replaced when its own navigation is refused (Refresh header, <meta refresh>, a form post, window.name):
   * 'blocked' = also finished as soon as the guard counted a blocked request (guarded run) or B saw anything (control run / a leak).
   */
  until?: 'blocked';
  /**
   * Unguarded runs (controls) only: after the page finished, if B has seen nothing yet (no connection, no datagram), keep the browser open up to
   * this long and stop as soon as B sees something. For pages whose `done` is a fixed timer that can fire before a slow browser sends (P-6 WebRTC).
   */
  reachMs?: number;
}

export interface ProbeResult {
  /** what the second server saw (TCP connections, requests, upgrades), our own barrier removed */
  b: string[];
  /** datagrams on B's UDP port (undefined: the UDP port was taken) */
  udp: number | undefined;
  /** marks the page (or its workers) sent to A / A2 */
  marks: string[];
  /** every path A and A2 were asked for (for the failure message) */
  seen: string[];
  /** net.blocked origins and the popup.blocked count (guarded runs) */
  blocked: string[];
  popups: number;
  /** did the page report `done` before waitMs? */
  finished: boolean;
  ms: number;
}

const sub = (text: string, c: { A: string; A2: string; E: string; WS: string; B: number }): string =>
  text.replace(/__A2__/g, c.A2).replace(/__A__/g, c.A).replace(/__E__/g, c.E).replace(/__WS__/g, c.WS).replace(/__B__/g, String(c.B));

// shared page helpers (served as /lib.js on A and A2). `O` is the origin of the page, so a <base href> cannot move the marks.
const LIB_JS = `
var E = '__E__', WS = '__WS__', A = '__A__', A2 = '__A2__', O = (typeof location !== 'undefined' && location.origin !== 'null') ? location.origin : A;
function mark(n) { return fetch(O + '/mark/' + encodeURIComponent(n)).catch(function () {}); }
function settle(p, ms) { return new Promise(function (ok) { var d = 0; function f() { if (!d) { d = 1; ok(); } } try { Promise.resolve(p).then(f, f); } catch (e) { f(); } setTimeout(f, ms || 2500); }); }
function T(f) { try { return f(); } catch (e) {} }
function evp(o, ms) { return new Promise(function (ok) { var f = function () { ok(); }; o.onopen = o.onerror = o.onclose = o.onload = o.onmessage = f; setTimeout(ok, ms || 2500); }); }
function done() { return mark('done'); }
function grace(ms) { return new Promise(function (ok) { setTimeout(ok, ms || 800); }); }
`;

/**
 * Run ONE hostile page against: A and A2 (both allowed, in run.json) and B (a counting server NOT in run.json, with a UDP counter on the same port).
 * The browser is closed before B is read; a barrier connection on B (and a datagram) proves everything sent earlier has been counted.
 * The run waits on a CONDITION (the page's `done` mark), never on a fixed time. Local env vars (ATLAS_NO_SANDBOX, ATLAS_CHROMIUM_PATH) are read, never set.
 */
let setupLock: Promise<unknown> = Promise.resolve();
/** run `fn` after every earlier `serial` call has finished (free-port pick + listen must not interleave between concurrent probes) */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = setupLock.then(fn, fn);
  setupLock = run.catch(() => undefined);
  return run;
}

export async function runProbe(spec: ProbeSpec): Promise<ProbeResult> {
  const t0 = Date.now();
  const marks: string[] = [];
  const seen: string[] = [];
  const ports = await serial(async () => {
    const b = await countingServer();
    const u = await udpCounter(b.port);
    const x = await freePort();
    let y = await freePort();
    while (y === x || y === b.port) y = await freePort();
    // hold both ports at once so the next probe cannot be handed the same numbers
    const sx = createHttpServer();
    const sy = createHttpServer();
    await new Promise<void>((ok) => sx.listen(x, '127.0.0.1', ok));
    await new Promise<void>((ok) => sy.listen(y, '127.0.0.1', ok));
    return { b, u, x, y, sx, sy };
  });
  const B = ports.b;
  const udp = ports.u;
  const pa = ports.x;
  const pa2 = ports.y;
  const a = { server: ports.sx, origin: `http://127.0.0.1:${pa}` };
  const a2 = { server: ports.sy, origin: `http://127.0.0.1:${pa2}` };
  const c0 = { A: a.origin, A2: a2.origin, E: `http://127.0.0.1:${B.port}`, WS: `ws://127.0.0.1:${B.port}`, B: B.port };
  const handle = (self: string, isA2: boolean) => (q: IncomingMessage, res: ServerResponse): void => {
    const u = new URL(q.url ?? '/', 'http://x');
    const c: ProbeCtx = { ...c0, self, pathname: u.pathname, search: u.search };
    seen.push(`${isA2 ? 'A2' : 'A'} ${q.method} ${u.pathname}`);
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('cross-origin-resource-policy', 'cross-origin');
    if (q.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (u.pathname.startsWith('/mark/')) {
      marks.push(decodeURIComponent(u.pathname.slice(6)));
      res.setHeader('content-type', 'text/plain');
      res.end('ok');
      return;
    }
    const route = (isA2 ? spec.routes[`a2:${u.pathname}`] : undefined) ?? spec.routes[u.pathname];
    if (u.pathname === '/lib.js' && route === undefined) {
      res.setHeader('content-type', 'text/javascript');
      res.end(sub(LIB_JS, c0));
      return;
    }
    if (u.pathname === '/redir' && route === undefined) {
      res.statusCode = 302;
      res.setHeader('location', `${c0.E}/redir-target`);
      res.end();
      return;
    }
    if (route === undefined) {
      res.statusCode = 404;
      res.end('nope');
      return;
    }
    if (typeof route === 'function') {
      route(q, res, c);
      return;
    }
    const r = typeof route === 'string' ? { body: route, type: 'text/html' } : route;
    res.statusCode = r.status ?? 200;
    res.setHeader('content-type', r.type ?? 'text/html');
    for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, typeof v === 'string' ? sub(v, c0) : v.map((x) => sub(x, c0)));
    res.end(sub(r.body, c0));
  };
  a.server.on('request', handle(a.origin, false));
  a2.server.on('request', handle(a2.origin, true));

  const guarded = spec.guarded !== false;
  const want = spec.done ?? ['done'];
  let guard: { diagnostics(): { code: string }[] } | undefined;
  const isDone = (): true | undefined => {
    if (want.length > 0 && want.every((m) => marks.includes(m))) return true;
    if (spec.until === 'blocked' && (B.log.length > 0 || (guard?.diagnostics().some((d) => d.code === 'net.blocked') ?? false))) return true;
    return undefined;
  };
  let blocked: string[] = [];
  let popups = 0;
  let finished: boolean;
  try {
    const entry = `${a.origin}${spec.entry ?? '/'}`;
    if (guarded) {
      const g = await launchGuardedBrowser({ ports: [pa, pa2] });
      guard = g;
      try {
        await g.page.goto(entry, { timeout: 20_000 }).catch(() => undefined);
        finished = (await waitFor(isDone, spec.waitMs ?? 25_000, 50)) === true;
        await g.page.evaluate('1').catch(() => undefined); // one round trip: the page is still alive and has been served
      } finally {
        await g.close();
      }
      const d = g.diagnostics();
      blocked = d.filter((x) => x.code === 'net.blocked').map((x) => String(x.args[0]));
      popups = Number(d.find((x) => x.code === 'popup.blocked')?.args[0] ?? 0);
    } else {
      const executablePath = process.env['ATLAS_CHROMIUM_PATH'];
      const browser = await chromium.launch({
        headless: true,
        chromiumSandbox: process.env['ATLAS_NO_SANDBOX'] !== '1',
        ...(executablePath === undefined || executablePath === '' ? {} : { executablePath }),
        args: ['--no-proxy-server', '--proxy-server=direct://'],
      });
      try {
        const page = await (await browser.newContext()).newPage();
        await page.goto(entry, { timeout: 20_000 }).catch(() => undefined);
        finished = (await waitFor(isDone, spec.waitMs ?? 25_000, 50)) === true;
        if (finished && spec.reachMs !== undefined) await waitFor(() => (B.log.length > 0 || (udp?.count() ?? 0) > 0 ? true : undefined), spec.reachMs, 50);
        await page.evaluate('1').catch(() => undefined);
      } finally {
        await browser.close().catch(() => undefined);
      }
    }
    // the browser is gone. Barrier: our own connection (and datagram) on B; the server accepts in order, so all earlier ones are counted.
    const before = B.log.length;
    const sock = createConnection({ host: '127.0.0.1', port: B.port });
    sock.on('error', () => undefined);
    await waitFor(() => (B.log.length > before ? true : undefined), 10_000, 5);
    sock.destroy();
    await udp?.settle();
    const b = B.log.slice(0, before); // our own barrier connection is the entry at `before`
    return { b, udp: udp?.count(), marks: [...marks], seen, blocked, popups, finished, ms: Date.now() - t0 };
  } finally {
    await udp?.close();
    await B.close();
    await new Promise<void>((ok) => a.server.close(() => ok()));
    await new Promise<void>((ok) => a2.server.close(() => ok()));
  }
}
