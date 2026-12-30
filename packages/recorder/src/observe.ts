import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { ConsoleMessage, Page, Request } from 'playwright-core';
import { AtlasError, createRedactor, parentRedactable } from '@system-atlas/runner';
import type { Redactor } from '@system-atlas/runner';
import type { Diagnostic } from '@system-atlas/schema';
import { atlasRoots } from './atlas-root.ts';
import { PAGE_APIS_REMOVED, WORKER_APIS_REMOVED, guardNotCovered, isAllowedUrl, launchGuardedBrowser } from './browser.ts';
import { drive } from './drive.ts';
import type { StartPlan } from './plan.ts';
import { readAllSpans } from './spans.ts';
import type { AllSpansResult } from './spans.ts';
import { startApp } from './start.ts';
import type { StartOpts } from './start.ts';

// What the page did during one action (M3.3-4): its requests and its client errors, plus the W3C trace header that
// links the requests to the server spans. Nothing here keeps a body, a header, a cookie or a query value.

export interface RecordedAction {
  id: string; // 'a1', 'a2' ...
  kind: 'click' | 'submit' | 'navigate' | 'load'; // 'load' = the pseudo-action a0: the first page load (only listed when it had client errors)
  label: string; // accessible name or text, control characters stripped, max 80
  selector: string; // role=<role>[name="<label>"] >> nth=<n> ('' for a0)
}
export interface ObservedRequest {
  method: string;
  path: string; // pathname only: the query and the hash are cut
  status: number | null; // null = no response
  startMs: number; // since the action began
  durationMs: number;
  failed: boolean; // true = no response (network error, aborted, or still open when the action ended)
}
export interface ClientError {
  message: string; // redacted, max 2 KiB
  file?: string; // project-relative, only when the stack points to an allowed origin
  line?: number;
}
export interface ActionObservation {
  action: RecordedAction;
  traceId: string; // 32 hex
  startedAt: number; // epoch ms
  endedAt: number;
  requests: ObservedRequest[];
  clientErrors: ClientError[];
}

const MAX_REQUESTS = 1000; // per action (memory bound)
const MAX_CLIENT_ERRORS = 50;
const MAX_PATH_BYTES = 512;
const FRAME = /(https?:\/\/[^\s()]+?):(\d+):(\d+)/;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>`)\]]+/gi;

/** R-7: Chromium's own messages quote full URLs; the query and the hash may hold a value, so they are cut. */
export function stripUrlQueries(text: string): string {
  return text.replace(URL_IN_TEXT, (u) => u.replace(/[?#].*$/s, ''));
}

/**
 * A-M3-47 (RV-1): V8's `JSON.parse` / `res.json()` errors QUOTE the input they failed on (`Unexpected token 'N', "Not found" is not valid JSON`),
 * so a response body would land in the recording. The quoted input is cut out; the position, line and column stay. Forms (after the cut):
 *   `Unexpected token '?', "<cut>" is not valid JSON`   (short input, `..."ctx"...` context forms, and `"x" is not valid JSON` without a token)
 *   `Unexpected token '?' in JSON at position N`        (older V8)
 *   `JSON Parse error: Unexpected identifier '?'`       (Safari)
 * `Unexpected end of JSON input`, `... in JSON at position N (line L column C)`, `Unexpected non-whitespace character after JSON at position N`
 * and the `JSON.parse: ...` lines of Firefox quote nothing and stay as they are.
 * Only the first MAX_SCAN characters are looked at (the message is cut to 2 KiB later anyway), so the regexes below cost at most a few
 * million steps; none of them nests an unbounded quantifier inside another. A quote that never closes is cut to the end of the text.
 * Best-effort: text the APP writes itself (`console.error(body)`) is not touched (A-M3-48).
 */
const MAX_SCAN = 8192;
const JSON_CUTS: readonly (readonly [RegExp, string])[] = [
  [/Unexpected token '[^]{1,2}?',/g, "Unexpected token '?',"],
  [/(^|[\s:])(?:\.\.\.)?"[^]*"(?:\.\.\.)? is not valid JSON/g, '$1"<cut>" is not valid JSON'],
  [/(Unexpected token '\?', )(?:\.\.\.)?"(?![^]*is not valid JSON)[^]*$/, '$1"<cut>" is not valid JSON'],
  [/Unexpected token [^]{1,2}? in JSON at position/g, "Unexpected token '?' in JSON at position"],
  [/(JSON Parse error: (?:Unexpected identifier|Unrecognized token|Unexpected token)) (?:"[^"]*"|'[^']*')/g, "$1 '?'"],
];
export function cutJsonQuotes(text: string): string {
  let out = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  if (!out.includes('JSON') && !out.includes('Unexpected token')) return out; // cheap exit: every form above names one of these
  for (const [re, to] of JSON_CUTS) out = out.replace(re, to);
  return out;
}

/** O-1: the console line Chromium writes for a request WE refused. It is not an error of the app. */
const OWN_BLOCK = /ERR_BLOCKED_BY_CLIENT/;
const normalize = (m: string): string => m.replace(/^Uncaught\s+/, '').replace(/\s+/g, ' ').trim();

/**
 * The "same failure" rule: equal after `normalize`, or one holds the other when the shorter one has at least 8 characters.
 * Used to merge `pageerror` + `console.error` here, and (u12) to pair an error of a retry with one of the first recording.
 */
export function sameMessage(a: string, b: string): boolean {
  const x = normalize(a);
  const y = normalize(b);
  return x === y || (Math.min(x.length, y.length) >= 8 && (y.includes(x) || x.includes(y)));
}

/** `traceparent: 00-<trace>-<span>-01`. The flags MUST be 01 (sampled): with `00` the server records nothing (A-M3-24). */
export function makeTraceparent(): { traceId: string; spanId: string; header: string } {
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  return { traceId, spanId, header: `00-${traceId}-${spanId}-01` };
}

interface Rec {
  req: ObservedRequest;
  t0: number; // performance.now() at the start
  open: boolean;
}
interface Current {
  action: RecordedAction;
  traceId: string;
  header: string;
  startedAt: number;
  t0: number;
  records: Rec[];
  errors: ClientError[];
}

export interface Observer {
  /** Extra headers for an allowed request: the current action's traceparent, only for the SAME origin as baseUrl. */
  decorate(request: Request): Record<string, string> | undefined;
  begin(action: RecordedAction): void;
  end(): ActionObservation | undefined;
  /** Wait until no request to an allowed origin has been in flight for `quietMs`; false after `maxMs`. */
  quiet(quietMs: number, maxMs: number): Promise<boolean>;
}

export function attachObserver(page: Page, plan: StartPlan, ports: ReadonlySet<number>, redact: Redactor): Observer {
  const baseOrigin = new URL(plan.baseUrl).origin;
  const cwdByPort = new Map(plan.processes.map((p) => [p.port, p.cwd]));
  let current: Current | undefined;
  let last: Current | undefined; // an error that comes late still belongs to the last action
  let inFlight = 0;
  let lastActivity = performance.now();
  const records = new Map<Request, Rec>();

  const touch = (): void => {
    lastActivity = performance.now();
  };

  page.on('request', (r) => {
    if (!isAllowedUrl(r.url(), ports)) return;
    inFlight++;
    touch();
    if (current === undefined || current.records.length >= MAX_REQUESTS) return;
    let path = '/';
    try {
      path = redact(new URL(r.url()).pathname, MAX_PATH_BYTES);
    } catch {
      /* keep '/' */
    }
    const t0 = performance.now();
    const rec: Rec = { t0, open: true, req: { method: r.method(), path, status: null, startMs: Math.round(t0 - current.t0), durationMs: 0, failed: false } };
    current.records.push(rec);
    records.set(r, rec);
  });
  page.on('response', (res) => {
    const rec = records.get(res.request());
    if (rec !== undefined) rec.req.status = res.status();
  });
  const done = (r: Request, failed: boolean): void => {
    if (!isAllowedUrl(r.url(), ports)) return;
    inFlight = Math.max(0, inFlight - 1);
    touch();
    const rec = records.get(r);
    if (rec === undefined) return;
    records.delete(r);
    rec.open = false;
    rec.req.durationMs = Math.max(0, Math.round(performance.now() - rec.t0));
    rec.req.failed = failed || rec.req.status === null;
  };
  page.on('requestfinished', (r) => done(r, false));
  page.on('requestfailed', (r) => done(r, true));

  /** `http://127.0.0.1:5173/src/api.js?t=1:5:10` -> { file: 'client/src/api.js', line: 5 } (only for an allowed origin) */
  const locate = (url: string, line: number): { file?: string; line?: number } => {
    if (!isAllowedUrl(url, ports)) return {};
    try {
      const u = new URL(url);
      const cwd = cwdByPort.get(u.port === '' ? 80 : Number(u.port));
      if (cwd === undefined) return {};
      const path = decodeURIComponent(u.pathname);
      if (path.includes('\\') || path.split('/').includes('..') || path.includes('\0')) return {};
      const file = posix.join(cwd, path.replace(/^\/+/, ''));
      if (file === '' || file === '.') return {};
      return { file: redact(file, MAX_PATH_BYTES), line };
    } catch {
      return {};
    }
  };
  const addError = (raw: string, where: { file?: string; line?: number }): void => {
    if (OWN_BLOCK.test(raw)) return; // O-1: our own block is not an app error and must not fill the cap
    const target = current ?? last;
    if (target === undefined) return;
    const message = redact(stripUrlQueries(cutJsonQuotes(raw))); // A-M3-47: the cut comes first, so dedupe and the 2 KiB cap see the cut text
    // the same failure can arrive through `pageerror` and `console.error`: keep ONE entry, with the file if either channel had one
    const same = target.errors.find((e) => sameMessage(message, e.message));
    if (same !== undefined) {
      if (same.file === undefined && where.file !== undefined) {
        same.file = where.file;
        if (where.line !== undefined) same.line = where.line;
      }
      return;
    }
    if (target.errors.length >= MAX_CLIENT_ERRORS) return;
    target.errors.push({ message, ...where });
  };
  page.on('pageerror', (err) => {
    const name = err.name !== '' && err.name !== 'Error' && !err.message.startsWith(err.name) ? `${err.name}: ` : '';
    let where: { file?: string; line?: number } = {};
    for (const frameLine of (err.stack ?? '').split('\n')) {
      const m = FRAME.exec(frameLine);
      if (m === null) continue;
      const found = locate(m[1] as string, Number(m[2]));
      if (found.file !== undefined) {
        where = found;
        break;
      }
    }
    addError(`${name}${err.message}`, where);
  });
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    const loc = msg.location(); // lineNumber is 0-based in Playwright; stack lines are 1-based (RV-3)
    addError(msg.text(), loc.url === '' ? {} : locate(loc.url, loc.lineNumber + 1));
  });

  return {
    decorate(request) {
      if (current === undefined) return undefined;
      try {
        if (new URL(request.url()).origin !== baseOrigin) return undefined; // never cross-origin (E50: CORS preflight)
      } catch {
        return undefined;
      }
      return { traceparent: current.header };
    },
    begin(action) {
      const t = makeTraceparent();
      current = { action, traceId: t.traceId, header: t.header, startedAt: Date.now(), t0: performance.now(), records: [], errors: [] };
    },
    end() {
      const c = current;
      if (c === undefined) return undefined;
      current = undefined;
      last = c;
      const now = performance.now();
      for (const rec of c.records) {
        if (rec.open) {
          rec.req.durationMs = Math.max(0, Math.round(now - rec.t0));
          rec.req.failed = rec.req.status === null;
        }
      }
      return {
        action: c.action,
        traceId: c.traceId,
        startedAt: c.startedAt,
        endedAt: Date.now(),
        requests: c.records.map((r) => ({ ...r.req })),
        clientErrors: c.errors,
      };
    },
    async quiet(quietMs, maxMs) {
      const until = performance.now() + maxMs;
      for (;;) {
        const now = performance.now();
        if (inFlight === 0 && now - lastActivity >= quietMs) return true;
        if (now >= until) return false;
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}

export interface ObserveOpts extends StartOpts {
  maxActions?: number; // default 20 (A10)
  totalTimeoutMs?: number; // default 60,000 (A10)
  headless?: true; // the only mode in M3
}
export interface ObserveResult {
  plan: StartPlan;
  observations: ActionObservation[];
  diagnostics: Diagnostic[];
  truncated: boolean;
  /** false when the Chromium sandbox was switched off with ATLAS_NO_SANDBOX=1 (said in the recording, M3.3b) */
  browserSandbox: boolean;
  /** A-M3-34: the browser guard is best-effort, not a network sandbox (see browser.ts for what it does not cover). */
  guard: 'best-effort';
  /** A-M3-33: the page APIs the init script removes in every frame during the recording (the app sees them as missing). */
  pageApisRemoved: string[];
  /** G-3: the APIs removed in dedicated workers, best-effort (the removal can lose a race: see `guardNotCovered`). */
  workerApisRemoved: string[];
  /** A-M3-40: what the guard does not cover (tags of the KNOWN GAP tests). */
  guardNotCovered: string[];
  /**
   * The server spans of every traced process, read with readAllSpans BEFORE the app is stopped (stop() removes the copy,
   * and the spans files with it). M3.3b joins them with the observations by `traceId`. The spec was silent on this.
   */
  spans: AllSpansResult;
}

const GOTO_TIMEOUT_MS = 30_000;

/** Read the spans until two reads in a row (100 ms apart) give the same count and no torn line, at most 2 s. */
async function settledSpans(files: Record<string, string>): Promise<AllSpansResult> {
  let r = await readAllSpans(files);
  for (let i = 0; i < 20; i++) {
    await new Promise((ok) => setTimeout(ok, 100));
    const again = await readAllSpans(files);
    const stable = again.spans.length === r.spans.length && again.invalid === 0;
    r = again;
    if (stable) break;
  }
  return r;
}

/**
 * Start the app, let a browser click through it, and give back what happened per action (M3.3).
 * The app and the browser are ALWAYS stopped in `finally`. Throws AtlasError: the ones of startApp, `browser.missing`, `aborted`.
 */
export async function observeApp(opts: ObserveOpts): Promise<ObserveResult> {
  const app = await startApp(opts);
  let guarded: Awaited<ReturnType<typeof launchGuardedBrowser>> | undefined;
  try {
    const ports = new Set(app.plan.processes.map((p) => p.port));
    const redact = createRedactor({ copyDir: app.copyDir, rootDir: opts.rootDir, env: opts.env, parentEnv: parentRedactable(), atlasRoots: atlasRoots() });
    // the observer needs the page, the page needs the guard, the guard needs the observer's headers: a late binding closes the loop
    const late: { observer?: Observer } = {};
    guarded = await launchGuardedBrowser({ ports: [...ports], decorate: (r) => late.observer?.decorate(r) });
    const observer = attachObserver(guarded.page, app.plan, ports, redact);
    late.observer = observer;
    if (opts.signal?.aborted) throw new AtlasError('aborted');
    // errors during the first page load belong to the pseudo-action a0 (kind 'load'); it is listed only when it has errors
    observer.begin({ id: 'a0', kind: 'load', label: 'load', selector: '' });
    await guarded.page.goto(app.plan.baseUrl, { waitUntil: 'load', timeout: GOTO_TIMEOUT_MS });
    await observer.quiet(300, 5000);
    const load = observer.end();
    const result = await drive({
      page: guarded.page,
      observer,
      allowedOrigins: [...ports].map((p) => `http://127.0.0.1:${p}`),
      redact,
      maxActions: opts.maxActions,
      totalTimeoutMs: opts.totalTimeoutMs,
      signal: opts.signal,
    });
    return {
      plan: app.plan,
      // a0's error list is shared with `load`: an error that arrives late (before a1 starts) lands there too
      observations: load !== undefined && load.clientErrors.length > 0 ? [load, ...result.observations] : result.observations,
      diagnostics: [...result.diagnostics, ...guarded.diagnostics()],
      truncated: result.truncated,
      browserSandbox: guarded.sandbox,
      guard: 'best-effort',
      pageApisRemoved: [...PAGE_APIS_REMOVED],
      workerApisRemoved: [...WORKER_APIS_REMOVED],
      guardNotCovered: guardNotCovered(),
      spans: await settledSpans(app.spansFiles),
    };
  } finally {
    await guarded?.close();
    await app.stop();
  }
}
