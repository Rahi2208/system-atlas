/* eslint-disable @typescript-eslint/no-explicit-any */
// Helpers of the browser tests (tester, M4.3a tests-first): real headless Chromium through the recorder's `playwright-core`, a REAL
// production build of the UI in a temp folder, and a small FAKE API server (static files + JSON + SSE) for the cases a real server cannot make
// (hostile strings, 1000 findings, a 401 on demand, a server that goes away and comes back).
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH (as in the recorder tests); CI sets neither.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { viteBuild } from '../vite-build.ts';
import { REPO, WEB, deferred, finding, findingsResponse, goldenGraphResponse, session } from '../helpers.ts';

export { REPO, WEB, deferred, finding, findingsResponse, goldenGraphResponse, session };

// the exact CSP of the UI page (spec rule 2): the fake server sends it too, so a violation shows up as a console error in the page
export const UI_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// ---------------------------------------------------------------- waiting on conditions (no sleeps)
export async function until<T>(fn: () => Promise<T | undefined | false | null> | T | undefined | false | null, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let lastError: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false && v !== null) return v;
    } catch (e) {
      lastError = e;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}${lastError ? ` (last error: ${String((lastError as Error).message ?? lastError).slice(0, 200)})` : ''}`);
    await new Promise((ok) => setTimeout(ok, 25));
  }
}

// ---------------------------------------------------------------- the production build (once per test file)
let built: Promise<string> | undefined;
let builtWork = '';
/** `vite build` into a temp folder; a missing input is the "not implemented" red of every browser test */
export function buildDist(): Promise<string> {
  built ??= (async () => {
    for (const need of ['index.html', 'src/main.tsx']) {
      if (!existsSync(join(WEB, ...need.split('/')))) throw new Error(`not implemented: packages/web/${need} is missing (the input of the production build)`);
    }
    builtWork = await mkdtemp(join(tmpdir(), 'atlas-web-e2e-'));
    const out = join(builtWork, 'dist');
    await viteBuild(out);
    return out;
  })();
  return built;
}
export async function cleanBuild(): Promise<void> {
  if (builtWork) await rm(builtWork, { recursive: true, force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------- the browser (recorder's playwright-core)
const requireFromRecorder = createRequire(join(REPO, 'packages', 'recorder', 'package.json'));
export async function launchBrowser(): Promise<any> {
  const { chromium } = requireFromRecorder('playwright-core');
  const exe = process.env['ATLAS_CHROMIUM_PATH'];
  return chromium.launch({
    headless: true,
    chromiumSandbox: process.env['ATLAS_NO_SANDBOX'] !== '1',
    ...(exe ? { executablePath: exe } : {}),
    timeout: 30_000,
  });
}

export interface PageLog {
  requests: any[];
  console: { type: string; text: string; url: string }[];
  pageErrors: string[];
  dialogs: string[];
  /** headers of every request (async in Playwright), for the Authorization checks */
  headers(): Promise<{ url: string; method: string; headers: Record<string, string> }[]>;
}
export interface UiOpts {
  locale?: string;
  viewport?: { width: number; height: number };
  colorScheme?: 'light' | 'dark';
  reducedMotion?: 'reduce' | 'no-preference';
  /** a script run in every page before the app (a feature removed, an observer installed) */
  init?: string;
  clock?: boolean;
}
/** a fresh context + page with logging of requests, console, page errors and dialogs */
export async function newUiPage(browser: any, o: UiOpts = {}): Promise<{ page: any; context: any; log: PageLog }> {
  const context = await browser.newContext({
    locale: o.locale ?? 'id-ID',
    viewport: o.viewport ?? { width: 1280, height: 900 },
    colorScheme: o.colorScheme ?? 'light',
    reducedMotion: o.reducedMotion ?? 'no-preference',
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const page = await context.newPage();
  const log: PageLog = {
    requests: [],
    console: [],
    pageErrors: [],
    dialogs: [],
    headers: async () => Promise.all(log.requests.map(async (r) => ({ url: r.url(), method: r.method(), headers: await r.allHeaders().catch(() => ({})) }))),
  };
  context.on('request', (r: any) => log.requests.push(r));
  page.on('console', (m: any) => log.console.push({ type: m.type(), text: m.text(), url: m.location()?.url ?? '' }));
  page.on('pageerror', (e: any) => log.pageErrors.push(String(e?.message ?? e)));
  page.on('dialog', (d: any) => {
    log.dialogs.push(d.message());
    void d.dismiss();
  });
  if (o.init) await page.addInitScript(o.init);
  if (o.clock) await page.clock.install();
  return { page, context, log };
}

/**
 * Console errors and warnings of the page. Chromium itself prints "Failed to load resource: the server responded with a status of N" for EVERY
 * non-2xx answer of a fetch, which no app code can prevent: so such a line is only accepted when its `N /path` is in `allow` (an answer the test
 * provoked on purpose, or the 409 `not.ready` of the first analysis). Everything else (a thrown error, a CSP violation, a React warning) is a problem.
 */
export const RECORDING_404 = '404 /api/recording';
/** M4.3c u22 r2 (spec 5.2a): the page asks for the test result once at load; before any test run the server answers 404 `not.ready` and Chromium prints that as one console line */
export const TESTS_404 = '404 /api/tests';
export function consoleProblems(log: PageLog, allow: string[] = []): { type: string; text: string; url: string }[] {
  // M4.3b E154: the map asks for `recording` once after the first graph; before any recording the server answers 404 `not.ready` and Chromium prints that as one console line
  allow = [RECORDING_404, TESTS_404, ...allow];
  return log.console.filter((c) => {
    if (c.type !== 'error' && c.type !== 'warning') return false;
    const m = /^Failed to load resource: the server responded with a status of (\d+)/.exec(c.text);
    if (!m) return true;
    const path = ((): string => {
      try {
        return new URL(c.url).pathname;
      } catch {
        return c.url;
      }
    })();
    return !allow.includes(`${m[1]} ${path}`);
  });
}

export const tid = (page: any, id: string): any => page.getByTestId(id);
export const count = (page: any, id: string): Promise<number> => tid(page, id).count();
export const text = async (page: any, id: string): Promise<string> => (await tid(page, id).first().textContent()) ?? '';

// ---------------------------------------------------------------- the fake API server
export interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
export interface FakeRequest {
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
}
type Handler = (req: FakeRequest) => Reply | Promise<Reply>;

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff2: 'font/woff2',
  svg: 'image/svg+xml',
  json: 'application/json; charset=utf-8',
  ico: 'image/x-icon',
};
const err = (status: number, code: string, args: (string | number)[] = []): Reply => ({ status, body: { error: { code, args } } });
export { err as errorReply };

export class FakeApi {
  readonly token: string;
  port = 0;
  requests: FakeRequest[] = [];
  /** the data routes; replace an entry to change what the page sees next */
  replies: Record<string, Reply> = {};
  /** custom handlers by `METHOD path` (win over `replies`) */
  handlers = new Map<string, Handler>();
  private server: Server | undefined;
  private sockets = new Set<Socket>();
  private streams = new Set<ServerResponse>();
  private files = new Map<string, { bytes: Buffer; type: string }>();
  /** answer the SSE route with this instead of a stream */
  eventsReply: Reply | undefined;

  constructor(token: string, private readonly dist: string) {
    this.token = token;
    this.reset();
  }

  reset(): void {
    this.replies = {
      'GET /api/session': { status: 200, body: session() },
      'GET /api/graph': { status: 200, body: { ...goldenGraphResponse(), analysisRevision: 1 } },
      'GET /api/findings': { status: 200, body: { ...findingsResponse([finding(1)]), analysisRevision: 1 } },
      'GET /api/recording': err(404, 'not.ready'),
      'GET /api/tests': err(404, 'not.ready'),
      'GET /api/fixes': { status: 200, body: { apiVersion: 1, fixes: [] } }, // M4.4b tests-first (tester edit, logged): the new route, so the old tests see no 404 console line
      'POST /api/jobs': { status: 202, body: { apiVersion: 1, jobId: 'j-new' } },
      'GET /api/jobs/j-new': { status: 200, body: { apiVersion: 1, id: 'j-new', kind: 'analyze', status: 'running', step: 'read', startedAt: 1, diagnostics: [] } },
      'POST /api/jobs/j-new/cancel': { status: 202, body: { apiVersion: 1, jobId: 'j-new' } },
    };
    this.handlers.clear();
    this.eventsReply = undefined;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  /** the address the user is told to open */
  url(token = this.token): string {
    return `${this.origin}/#t=${token}`;
  }
  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }

  async start(port = 0): Promise<void> {
    this.files.clear();
    const walk = (dir: string): void => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else this.files.set(`/${relative(this.dist, p).split(sep).join('/')}`, { bytes: readFileSync(p), type: TYPES[n.split('.').pop() ?? ''] ?? 'application/octet-stream' });
      }
    };
    walk(this.dist);
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((ok, bad) => {
      this.server!.once('error', bad);
      this.server!.listen(port, '127.0.0.1', () => ok());
    });
    this.port = (this.server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    for (const r of this.streams) r.destroy();
    this.streams.clear();
    for (const s of this.sockets) s.destroy();
    const srv = this.server;
    this.server = undefined;
    if (srv) await new Promise<void>((ok) => srv.close(() => ok()));
  }

  /** write one SSE frame to every open stream */
  push(event: string, data: unknown): void {
    for (const r of this.streams) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  job(over: Record<string, unknown> = {}): void {
    this.push('job', { jobId: 'j-new', kind: 'analyze', status: 'running', step: 'read', ...over });
  }
  /** end every open stream (a server restart), keep listening */
  dropStreams(): void {
    for (const r of this.streams) r.destroy();
    this.streams.clear();
  }
  get streamCount(): number {
    return this.streams.size;
  }

  private send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': UI_CSP, ...extra });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0]!;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    if (!path.startsWith('/api/')) {
      const f = this.files.get(path === '/' ? '/index.html' : path);
      if (method === 'GET' && f) this.send(res, 200, f.type, f.bytes);
      else this.send(res, 404, 'text/plain', 'not found');
      return;
    }
    const auth = req.headers['authorization'];
    this.requests.push({ method, path, auth, body });
    if (auth !== `Bearer ${this.token}`) return void this.sendReply(res, err(401, 'auth.required'), { 'WWW-Authenticate': 'Bearer' });
    if (method === 'GET' && path === '/api/events') {
      if (this.eventsReply) return void this.sendReply(res, this.eventsReply);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      res.write(`event: hello\ndata: {"apiVersion":1}\n\n`);
      this.streams.add(res);
      res.on('close', () => this.streams.delete(res));
      return;
    }
    const key = `${method} ${path}`;
    const h = this.handlers.get(key);
    const reply = h ? await h({ method, path, auth, body }) : (this.replies[key] ?? err(404, 'not.found'));
    this.sendReply(res, reply);
  }

  private sendReply(res: ServerResponse, r: Reply, extra: Record<string, string> = {}): void {
    if (res.destroyed) return;
    this.send(res, r.status, 'application/json; charset=utf-8', typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { ...r.headers, ...extra });
  }
}

export async function makeFake(token: string): Promise<{ fake: FakeApi; dist: string }> {
  const dist = await buildDist();
  const fake = new FakeApi(token, dist);
  await fake.start();
  return { fake, dist };
}

// ---------------------------------------------------------------- small in-page helpers
/** an initScript that records every `data-step` value `[data-testid=job-progress]` ever had, in order */
export const STEP_RECORDER = `
(() => {
  window.__steps = [];
  const seen = () => { const el = document.querySelector('[data-testid="job-progress"]'); const s = el && el.getAttribute('data-step'); if (s && window.__steps[window.__steps.length - 1] !== s) window.__steps.push(s); };
  new MutationObserver(seen).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-step'] });
})();`;

/** the contrast ratio (WCAG) of an element's text colour against its effective background, any CSS colour syntax (a canvas does the conversion) */
export const CONTRAST_FN = `(el) => {
  const px = (css) => { const c = document.createElement('canvas'); c.width = c.height = 1; const x = c.getContext('2d'); x.clearRect(0, 0, 1, 1); x.fillStyle = '#000'; x.fillStyle = css; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (top, bottom) => { const a = top[3] + bottom[3] * (1 - top[3]); return a === 0 ? [255, 255, 255, 0] : [0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat([a]); };
  let bg = [255, 255, 255, 1]; const chain = []; for (let n = el; n; n = n.parentElement) chain.push(n);
  for (const n of chain.reverse()) bg = over(px(getComputedStyle(n).backgroundColor), bg);
  const fg = over(px(getComputedStyle(el).color), bg);
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const a = lum(fg), b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}`;

/** A-M4.3b-10: the real ratio of one element; throws on undefined/NaN/Infinity so a broken helper can never pass a contrast test vacuously. */
export async function contrastOf(el: any, what = 'element'): Promise<number> {
  // a STRING given to evaluate() is run as an expression and comes back undefined (the A-M4.3b-10 bug); turn the source into a real function first
  const fn = new Function(`return (${CONTRAST_FN});`)() as (e: unknown) => number;
  const r: unknown = await el.evaluate(fn);
  if (typeof r !== 'number' || !Number.isFinite(r) || r < 1 || r > 21.0001) throw new Error(`contrast of ${what} is not a real ratio in [1, 21]: ${String(r)}`);
  return r;
}

// ---------------------------------------------------------------- the panels (u21)
/** open a side panel through its edge tab (nothing happens when it is already open); waits until it is visible. The old tests call this before they touch the Jobs card (`work`) or the findings / fixes (`result`). */
export async function openPanel(page: any, which: 'work' | 'result'): Promise<void> {
  const panel = tid(page, `panel-${which}`);
  if ((await panel.getAttribute('data-open')) !== 'true') await tid(page, `edge-${which}`).click();
  await panel.waitFor({ state: 'visible', timeout: 10_000 });
  // only an animation that was cancelled (AbortError) is forgiven, any other error is thrown; the panel is checked open afterwards
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a: any) => a.effect.getComputedTiming().iterations !== Infinity).map((a: any) => a.finished.catch((e: any) => { if (e?.name !== 'AbortError') throw e; })))); // the slide-in is over
  if ((await panel.getAttribute('data-open')) !== 'true') throw new Error(`openPanel(${which}): the panel is not open after the animation`);
}
/** close a side panel through its "<- Peta" button (nothing happens when it is already closed); waits until it is hidden */
export async function closePanel(page: any, which: 'work' | 'result'): Promise<void> {
  const panel = tid(page, `panel-${which}`);
  if ((await panel.getAttribute('data-open')) === 'true') await tid(page, `panel-${which}-back`).click();
  await panel.waitFor({ state: 'hidden', timeout: 10_000 });
}
/** open the Results panel and pick one of its tabs (`changes` only exists once there is a fix card to show) */
export async function openResultTab(page: any, tab: 'findings' | 'tests' | 'changes'): Promise<void> {
  await openPanel(page, 'result');
  const button = tid(page, `result-tab-${tab}`);
  await button.waitFor({ state: 'visible', timeout: 10_000 });
  if ((await button.getAttribute('aria-selected')) !== 'true') await button.click();
  await tid(page, `result-tabpanel-${tab}`).waitFor({ state: 'visible', timeout: 10_000 });
}

export const mkdirp = (p: string): Promise<string | undefined> => mkdir(p, { recursive: true });
