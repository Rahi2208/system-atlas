/* eslint-disable @typescript-eslint/no-explicit-any */
// Test helpers for packages/web (tester, M4.3a tests-first). Plain Vitest in Node: every browser thing is a small fake written here.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FindingsResponseSchema, GraphResponseSchema, SessionResponseSchema } from '@system-atlas/schema';

export const WEB = fileURLToPath(new URL('../', import.meta.url));
export const REPO = fileURLToPath(new URL('../../../', import.meta.url));

export const realSetImmediate = globalThis.setImmediate;
/** let every pending promise / stream read run (no timers involved) */
export async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((ok) => realSetImmediate(ok));
}

export const newToken = (): string => randomBytes(32).toString('base64url');

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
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

// ---------------------------------------------------------------- fake clock (the code under test gets `now`, `setTimer`, `clearTimer`)
export class FakeClock {
  t = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now = (): number => this.t;
  setTimer = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  };
  clearTimer = (h: unknown): void => {
    this.timers.delete(h as number);
  };
  get pending(): number {
    return this.timers.size;
  }
  /** the delays (ms from now) of every timer still waiting, sorted */
  get delays(): number[] {
    return [...this.timers.values()].map((x) => x.at - this.t).sort((a, b) => a - b);
  }
  /** move time forward, firing due timers in order; promises get a turn after every timer */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      let best: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= target && (best === undefined || e[1].at < best[1].at)) best = e;
      if (!best) break;
      this.timers.delete(best[0]);
      this.t = Math.max(this.t, best[1].at);
      best[1].fn();
      await flush();
    }
    this.t = target;
    await flush();
  }
}

// ---------------------------------------------------------------- fake Storage (sessionStorage / localStorage)
export class FakeStorage implements Storage {
  private m = new Map<string, string>();
  sets: [string, string][] = [];
  removes: string[] = [];
  /** make a method throw (Safari private mode, a full quota, a blocked cookie setting) */
  throwOn: { get?: boolean; set?: boolean; remove?: boolean } = {};
  get length(): number {
    return this.m.size;
  }
  clear(): void {
    this.m.clear();
  }
  getItem(k: string): string | null {
    if (this.throwOn.get) throw new DOMException('denied', 'SecurityError');
    return this.m.get(k) ?? null;
  }
  key(i: number): string | null {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string): void {
    if (this.throwOn.remove) throw new DOMException('denied', 'SecurityError');
    this.removes.push(k);
    this.m.delete(k);
  }
  setItem(k: string, v: string): void {
    if (this.throwOn.set) throw new DOMException('quota', 'QuotaExceededError');
    this.sets.push([k, v]);
    this.m.set(k, v);
  }
  /** every stored value, for "the token is stored exactly here" checks */
  values(): string[] {
    return [...this.m.values()];
  }
  [name: string]: unknown;
}

export interface FakeLocation {
  hash: string;
  pathname: string;
  search: string;
}
export function fakeLoc(hash: string, pathname = '/', search = ''): Location {
  return { hash, pathname, search, href: `http://127.0.0.1:1234${pathname}${search}${hash}` } as unknown as Location;
}
export class FakeHistory {
  calls: { state: unknown; title: string; url: string | URL | null | undefined }[] = [];
  throws = false;
  replaceState(state: unknown, title: string, url?: string | URL | null): void {
    if (this.throws) throw new DOMException('denied', 'SecurityError');
    this.calls.push({ state, title, url });
  }
}
export const asHistory = (h: FakeHistory): History => h as unknown as History;

// ---------------------------------------------------------------- console spy (nothing in the UI may log, and never the token)
export function spyConsole(vi: any): { texts(): string[]; calls(): number } {
  const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  return {
    texts: () => spies.flatMap((s: any) => s.mock.calls.map((c: unknown[]) => c.map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? String(x))).join(' '))),
    calls: () => spies.reduce((n: number, s: any) => n + s.mock.calls.length, 0),
  };
}

// ---------------------------------------------------------------- valid API data (built through the REAL strict schemas, so a fixture can never drift)
export const session = (over: Record<string, unknown> = {}): ReturnType<typeof SessionResponseSchema.parse> =>
  SessionResponseSchema.parse({ apiVersion: 1, startedAt: 1_700_000_000_000, project: { name: 'demo' }, trust: { granted: true }, isolation: 'none', jobs: { running: null }, ...over });

export const runningJob = (over: Record<string, unknown> = {}): any => ({ id: 'j1', kind: 'analyze', status: 'running', step: 'read', startedAt: 1_700_000_000_000, diagnostics: [], ...over });

export function finding(i = 1, over: Record<string, unknown> = {}): any {
  return {
    id: `no-json-on-204:client/src/f${i}.js:${i}`,
    rule: 'no-json-on-204',
    category: 'bug',
    severity: 'med',
    confidence: 'med',
    source: 'code',
    file: `client/src/f${i}.js`,
    line: i,
    nodeId: `client:client/src/f${i}.js#fn${i}`,
    routeNodeId: `route:DELETE /api/things/:id${i}`,
    flowId: `request:DELETE /api/things/:id${i}`,
    message: { code: 'rule.noJson204', args: [`DELETE /api/things/:id${i}`, `client/src/f${i}.js:${i}`] },
    evidence: [{ kind: 'graph', ref: `client:client/src/f${i}.js#fn${i}` }],
    fixable: true,
    candidates: [
      { id: 'guard-status', message: { code: 'fix.guard204', args: [`fn${i}`, `client/src/f${i}.js:${i}`] }, target: { file: `client/src/f${i}.js`, line: i, nodeId: `client:client/src/f${i}.js#fn${i}` } },
    ],
    ignored: false,
    ...over,
  };
}
export function findingsResponse(list: any[] = [finding(1)], over: Record<string, unknown> = {}): ReturnType<typeof FindingsResponseSchema.parse> {
  const nodes: Record<string, unknown> = {};
  const flows: Record<string, unknown> = {};
  for (const f of list) {
    nodes[f.nodeId] = { title: `fn${f.line}()`, kind: 'client', file: f.file };
    nodes[f.routeNodeId] = { title: String(f.routeNodeId).replace(/^route:/, ''), kind: 'gateway', file: 'server/src/routes.js' };
    flows[f.flowId] = { name: String(f.flowId).replace(/^request:/, '') };
  }
  return FindingsResponseSchema.parse({ apiVersion: 1, findings: list, nodes, flows, diagnostics: [], ...over });
}
export function goldenGraphResponse(): ReturnType<typeof GraphResponseSchema.parse> {
  const graph = JSON.parse(readFileSync(join(REPO, 'fixtures', 'team-chat', 'expected-graph.json'), 'utf8').replace(/\r\n/g, '\n'));
  return GraphResponseSchema.parse({ apiVersion: 1, graph, diagnostics: [], stats: { filesRead: 3, cacheHits: 0, nodesOmitted: 0, ms: 1 } });
}

// ---------------------------------------------------------------- fake fetch
export interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
  credentials: RequestCredentials | undefined;
  mode: RequestMode | undefined;
  cache: RequestCache | undefined;
  referrerPolicy: ReferrerPolicy | undefined;
  signal: AbortSignal | null | undefined;
  /** `this` of the call: a real browser `fetch` throws "Illegal invocation" when it is not `undefined`/window */
  self: unknown;
}
export type Handler = (seen: Seen) => Response | Promise<Response>;
export function fakeFetch(handler: Handler): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const s: Seen = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      credentials: init?.credentials,
      mode: init?.mode,
      cache: init?.cache,
      referrerPolicy: init?.referrerPolicy,
      signal: init?.signal,
      self: this,
    };
    seen.push(s);
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return handler(s);
  };
  return { fetch: f as typeof fetch, seen };
}
export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

// ---------------------------------------------------------------- fake SSE server (a fetch whose body the test writes by hand)
export interface StreamCtl {
  send(chunk: string | Uint8Array): void;
  end(): void;
  error(e?: unknown): void;
  readonly aborted: boolean;
}
export interface PendingCall {
  url: string;
  headers: Headers;
  credentials: RequestCredentials | undefined;
  signal: AbortSignal | undefined;
  /** answer with a streaming 200 (or another status with a plain text body) */
  reply(status?: number, body?: string): StreamCtl;
  /** the network failed */
  fail(e?: unknown): void;
}
export function fakeStreamFetch(): { fetch: typeof fetch; calls: PendingCall[] } {
  const calls: PendingCall[] = [];
  const f = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const call: PendingCall = {
        url,
        headers: new Headers(init?.headers),
        credentials: init?.credentials,
        signal,
        reply(status = 200, body = '') {
          let controller!: ReadableStreamDefaultController<Uint8Array>;
          const enc = new TextEncoder();
          let closed = false;
          if (status !== 200) {
            resolve(new Response(body, { status, headers: { 'Content-Type': 'application/json' } }));
            return { send() {}, end() {}, error() {}, aborted: false };
          }
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              controller = c;
            },
          });
          signal?.addEventListener('abort', () => {
            closed = true;
            try {
              controller.error(new DOMException('aborted', 'AbortError'));
            } catch {
              /* already closed */
            }
          });
          resolve(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));
          return {
            send(chunk) {
              if (closed) return;
              controller.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk);
            },
            end() {
              if (closed) return;
              closed = true;
              controller.close();
            },
            error(e) {
              if (closed) return;
              closed = true;
              controller.error(e ?? new TypeError('network error'));
            },
            get aborted() {
              return signal?.aborted ?? false;
            },
          };
        },
        fail(e) {
          reject(e ?? new TypeError('Failed to fetch'));
        },
      };
      calls.push(call);
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
  return { fetch: f, calls };
}

/** one SSE frame the way the server writes it */
export const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
export const HELLO = frame('hello', { apiVersion: 1 });
export const jobFrame = (over: Record<string, unknown> = {}): string => frame('job', { jobId: 'j1', kind: 'analyze', status: 'running', step: 'read', ...over });
export const beat = (t = 1): string => frame('heartbeat', { t });
