import { chromium } from 'playwright-core';
import type { Browser, BrowserContext, Page, Request } from 'playwright-core';
import { AtlasError, createRedactor, parentRedactable } from '@system-atlas/runner';
import type { Diagnostic } from '@system-atlas/schema';
import { atlasRoots } from './atlas-root.ts';

// The browser and its guard (M3.3-2). The browser only ever talks to http://127.0.0.1:<a port from run.json>.
// THE GUARD IS BEST-EFFORT, NOT A NETWORK SANDBOX (M3-1b, confirmed by the user). The real isolation is Docker (after M4).
// Layers: (1) no proxy, (2) Chromium cannot resolve any host but 127.0.0.1, (3) every FIRST request is checked in
// `context.route`, (4) EVERY request and redirect hop is paused by a CDP `Fetch.requestPaused` handler and checked against the
// allowlist, on the main page AND on every iframe and worker target below it (auto-attach, paused before they start),
// (5) WebSocket connections follow the same rule (`routeWebSocket` in pages; `WebSocket`, `WebSocketStream` and `WebTransport` are removed from workers).
// Plus: dialogs dismissed, popups closed (their requests refused), some page APIs removed (PAGE_APIS_REMOVED), downloads cancelled.
// What is NOT covered (see GUARD_NOT_COVERED; pinned in test/guard-probes.test.ts as KNOWN GAP): the worker removal can lose a race (or
// miss a worker started from a popup realm), WebRTC, WebTransport, Reporting/NEL delivery, speculation-rules prefetch/prerender,
// shared workers (only their constructor is removed). Nothing here claims otherwise.

export const VIEWPORT = { width: 1280, height: 800 } as const;
const MAX_ORIGINS = 100; // distinct blocked origins we keep (memory bound)

/** The origin of a URL for a message: scheme + host + port, never a path, query or user info. */
export function originOf(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') return `${u.protocol}//${u.host}`;
    return u.protocol; // data:, blob:, ftp:, file: ...
  } catch {
    return 'invalid:';
  }
}

/** Is this URL on one of the run's own origins (http://127.0.0.1:<port>, or ws:// to the same)? data:, blob: and about:blank are fine too. */
export function isAllowedUrl(url: string, ports: ReadonlySet<number>): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
  if (u.protocol === 'about:') return url === 'about:blank';
  if (u.protocol !== 'http:' && u.protocol !== 'ws:') return false;
  if (u.hostname !== '127.0.0.1') return false;
  return ports.has(u.port === '' ? 80 : Number(u.port));
}

export interface GuardedBrowser {
  context: BrowserContext;
  page: Page;
  /** false when the sandbox was switched off with ATLAS_NO_SANDBOX=1 */
  sandbox: boolean;
  /** info diagnostics for what the guard did: net.blocked (one per distinct origin) and popup.blocked */
  diagnostics(): Diagnostic[];
  close(): Promise<void>;
}

export interface LaunchOpts {
  ports: number[]; // the ports of run.json
  /** Extra headers for an ALLOWED request (the per-action traceparent). Return undefined for none. */
  decorate?: (request: Request) => Record<string, string> | undefined;
  env?: NodeJS.ProcessEnv; // default process.env (ATLAS_NO_SANDBOX, ATLAS_CHROMIUM_PATH)
}

/** Absolute paths (POSIX and Windows drive) out of a message; /dev, /proc and /sys stay. */
function cutPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:[\\/][^\s'"|]*/g, '<path>')
    .replace(/(^|[\s'"(=])(\/[^\s'"|)]*)/g, (_m, pre: string, path: string) => (/^\/(dev|proc|sys)\//.test(path) ? pre + path : `${pre}<path>`));
}

function hint(message: string): string {
  if (/Executable doesn't exist|executable doesn't exist/.test(message)) {
    return 'Chromium is not installed: run "pnpm --filter @system-atlas/recorder exec playwright-core install chromium" (or set ATLAS_CHROMIUM_PATH)';
  }
  const first = message.split('\n').find((l) => l.trim() !== '') ?? 'launch failed';
  return `Chromium did not start: ${cutPaths(first.replace(/\s+/g, ' ').trim()).slice(0, 160)}`; // F-2: no absolute path
}

const REASON_LINE = /sandbox|namespace|apparmor|gpu|shared memory|\/dev\/shm|shared librar|\.so\b|libnss|libgbm|libatk|cannot open|permission denied/i;
const MAX_EXCERPT = 300;

/**
 * A short excerpt of the Chromium stderr that Playwright puts in the launch error: only lines that name a likely reason
 * (sandbox, namespace, AppArmor, GPU, shared memory, missing libraries). Redacted, absolute paths cut, max 300 chars.
 * Empty string when nothing matches.
 */
export function launchFailureExcerpt(message: string): string {
  const redact = createRedactor({ copyDir: '', rootDir: '', env: undefined, parentEnv: parentRedactable(), atlasRoots: atlasRoots() });
  const lines = message
    .split('\n')
    .map((l) => l.replace(/^\s*\[pid=\d+\]\s*(\[(err|out)\])?\s*/, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '' && !l.startsWith('<launching>') && !l.startsWith('<') && REASON_LINE.test(l));
  const joined = lines.join(' | ');
  return cutPaths(redact.plain(joined)).slice(0, MAX_EXCERPT);
}

/** The page APIs the init script removes in every frame during a recording (A-M3-32c, A-M3-33). The app sees them as missing. */
export const PAGE_APIS_REMOVED: readonly string[] = ['SharedWorker', 'WebSocketStream', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport'];
/**
 * What the guard does NOT cover (A-M3-40). Each entry is the tag of a `KNOWN GAP` test in test/guard-probes.test.ts; a test keeps both lists equal.
 * Nothing in this list is a promise of coverage anywhere else.
 */
export const GUARD_NOT_COVERED: readonly string[] = [
  'speculation-prefetch',
  'worker-websocket', // the removal in a dedicated worker can lose a race; a worker started from a popup realm gets no removal at all (G-1)
  'reporting-delivery', // Reporting API / NEL / CSP report-to go through the network service; probes saw nothing only because delivery is slow (G-5)
  'webrtc-network',
  'webtransport-network',
  'navigation-bare-tcp',
  'shared-worker-hops',
];
/** `GUARD_NOT_COVERED` plus `custom-chromium` when `ATLAS_CHROMIUM_PATH` points at another browser build (G-5): that build is not the tested one. */
export function guardNotCovered(env: NodeJS.ProcessEnv = process.env): string[] {
  const custom = env['ATLAS_CHROMIUM_PATH'];
  return custom !== undefined && custom !== '' ? [...GUARD_NOT_COVERED, 'custom-chromium'] : [...GUARD_NOT_COVERED];
}
/** Removed from the global scope of every dedicated worker, best-effort, as the first message to a paused worker (A-M3-32c, G-2). A worker has no `routeWebSocket` mock. */
export const WORKER_APIS_REMOVED: readonly string[] = ['WebSocket', 'WebSocketStream', 'WebTransport'];

// `delete` leaves no property, so `'SharedWorker' in window` is false too (F-6). It runs in every frame, also a fresh about:blank / srcdoc realm.
const PAGE_INIT_SCRIPT = `(function () { var names = ${JSON.stringify(PAGE_APIS_REMOVED)}; for (var i = 0; i < names.length; i++) { try { delete window[names[i]]; } catch (e) {} } })();`;
// Worker: `WebTransport` is installed on the worker global AFTER our first evaluation (measured on Chromium 1243), so a plain `delete` finds nothing;
// a name that is not there yet gets a non-configurable getter that answers `undefined` (`typeof` is 'undefined'). Best-effort, same as the rest.
// A-M3-50: `'WebTransport' in self` is therefore TRUE while the value is `undefined` (feature detection with `in` then fails at `new`), and a
// polyfill that assigns `self.WebSocket = ...` is silently ignored (the setter does nothing). Part of `workerApisRemoved`; nothing is claimed beyond that.
const WORKER_EVAL = `(function () { var names = ${JSON.stringify(WORKER_APIS_REMOVED)}; for (var i = 0; i < names.length; i++) { try { delete self[names[i]]; } catch (e) {} if (!(names[i] in self)) { try { Object.defineProperty(self, names[i], { get: function () { return undefined; }, set: function () {}, configurable: false, enumerable: false }); } catch (e) {} } } return 'ok'; })()`;

/** The Chromium launch args (T-2: exported so a test can launch with them bare, without our route or CDP layers). */
export const LAUNCH_ARGS: readonly string[] = [
  // `--no-proxy-server` alone did not switch an env proxy off on Chromium 1243 (G-2): `--proxy-server=direct://` does.
  // `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` is a best-effort WebRTC mitigation (A-M3-33), no guarantee.
  '--no-proxy-server',
  '--proxy-server=direct://',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

/** The two things we use of a CDP session: Playwright's `CDPSession` and our `Tunnel` both have them. */
interface Wire {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (params: never) => void): unknown;
}

interface Attached {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string };
  waitingForDebugger: boolean;
}
interface RequestPaused {
  requestId: string;
  request: { url: string };
}

/**
 * A session to a child target that is reached through its parent with `Target.sendMessageToTarget` (flatten: false).
 * Why: Playwright's `CDPSession` can only talk to sessions Playwright itself created; the sessions of a flat auto-attach we
 * start have ids it does not know, so it drops their messages. A browser-level auto-attach must be flat, so only the page
 * level (and below) is reachable this way. Used for iframes of other processes and for workers.
 */
class Tunnel implements Wire {
  private lastId = 0;
  private readonly pending = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  private readonly handlers = new Map<string, ((p: never) => void)[]>();
  private readonly parent: Wire;
  private readonly sessionId: string;
  constructor(parent: Wire, sessionId: string) {
    this.parent = parent;
    this.sessionId = sessionId;
  }
  on(event: string, handler: (params: never) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = ++this.lastId;
    return new Promise((ok, no) => {
      this.pending.set(id, { ok, no });
      this.parent.send('Target.sendMessageToTarget', { sessionId: this.sessionId, message: JSON.stringify({ id, method, params }) }).catch((e: unknown) => {
        this.pending.delete(id);
        no(e as Error);
      });
    });
  }
  receive(text: string): void {
    let m: { id?: number; method?: string; params?: unknown; error?: { message?: string }; result?: unknown };
    try {
      m = JSON.parse(text) as typeof m;
    } catch {
      return; // not JSON: ignore (a request that never gets an answer is refused by the timeout of its caller or stays paused: closed)
    }
    if (typeof m.id === 'number') {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (p === undefined) return;
      if (m.error !== undefined) p.no(new Error(m.error.message ?? 'protocol error'));
      else p.ok(m.result);
    } else if (typeof m.method === 'string') {
      for (const h of this.handlers.get(m.method) ?? []) h((m.params ?? {}) as never);
    }
  }
  close(): void {
    for (const p of this.pending.values()) p.no(new Error('target closed'));
    this.pending.clear();
  }
}

const FETCH_ALL = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] };

/**
 * Pause EVERY request of this target before it is sent and check its URL against the allowlist (A-M3-32a). The first request of a
 * chain and every redirect hop get the same rule: no `redirectedRequestId`, `networkId` or request count is needed, so no cap
 * can be run out and no CORS-mode hop can look like a first request (R-3). An allowed request is continued as it is (the headers
 * of the traceparent are added by the route layer); any other is failed with `BlockedByClient` and counted.
 */
function guardRequests(wire: Wire, ports: ReadonlySet<number>, block: (url: string) => void): void {
  wire.on('Fetch.requestPaused', ((e: RequestPaused) => {
    let ok: boolean;
    try {
      ok = isAllowedUrl(e.request.url, ports);
    } catch {
      ok = false; // cannot decide = refuse
    }
    if (ok) {
      void wire.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => undefined);
      return;
    }
    block((e as Partial<RequestPaused>).request?.url ?? '');
    void wire.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
  }) as (p: never) => void);
}

const WORKER_TYPES = new Set(['worker', 'shared_worker', 'service_worker']);

/**
 * Guard every target below `wire` (a page session or a child tunnel): iframes of other processes (Origin-Agent-Cluster, COOP) and
 * dedicated workers (A-M3-32b, A-M3-32c). Chromium holds each child BEFORE it runs (`waitForDebuggerOnStart`); we switch on
 * `Fetch`, remove `WebSocket` and `WebSocketStream` in workers, attach to ITS children the same way, and only then let it run.
 * Fail closed: if any step throws the child is never resumed (and a close is asked for), so it never runs unguarded and no request leaves it.
 * A dedicated worker has no `Fetch` domain on some builds (its requests come through the page's session, which sees them): "method not found" is fine there.
 */
async function guardChildren(wire: Wire, ports: ReadonlySet<number>, block: (url: string) => void): Promise<void> {
  const kids = new Map<string, Tunnel>();
  wire.on('Target.receivedMessageFromTarget', ((e: { sessionId: string; message: string }) => {
    kids.get(e.sessionId)?.receive(e.message);
  }) as (p: never) => void);
  wire.on('Target.detachedFromTarget', ((e: { sessionId: string }) => {
    kids.get(e.sessionId)?.close();
    kids.delete(e.sessionId);
  }) as (p: never) => void);
  wire.on('Target.attachedToTarget', ((e: Attached) => {
    const t = new Tunnel(wire, e.sessionId);
    kids.set(e.sessionId, t);
    void (async () => {
      const isWorker = WORKER_TYPES.has(e.targetInfo.type);
      try {
        // Playwright's own session resumes a worker as soon as it attaches, so the removal is the FIRST message we send (a worker
        // that is faster than we are is the known weak spot of this guard: see the report; the probes run it many times).
        const removed = isWorker ? t.send('Runtime.evaluate', { expression: WORKER_EVAL }) : Promise.resolve(undefined);
        guardRequests(t, ports, block);
        const fetchOn = t.send('Fetch.enable', FETCH_ALL).catch((err: unknown) => {
          if (!isWorker || !/wasn't found|not found/i.test(String((err as Error).message))) throw err;
        });
        await removed;
        await fetchOn;
        try {
          await guardChildren(t, ports, block);
        } catch (err) {
          if (!isWorker || !/wasn't found|not found/i.test(String((err as Error).message))) throw err;
        }
        await t.send('Runtime.runIfWaitingForDebugger');
      } catch {
        // fail closed: never resume, ask for a close (best effort)
        await wire.send('Target.closeTarget', { targetId: e.targetInfo.targetId }).catch(() => undefined);
      }
    })();
  }) as (p: never) => void);
  await wire.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
}

/** Launch headless Chromium with a fresh, locked-down context. Throws AtlasError('browser.missing') when it cannot start or the guard cannot be set up. */
export function launchGuardedBrowser(opts: LaunchOpts): Promise<GuardedBrowser> {
  return launchGuarded(opts, true);
}

/**
 * Same as `launchGuardedBrowser`, with the CDP hop layer switchable. `cdpHops = false` is TEST ONLY (T-2: a test sees the route allowlist alone):
 * it is NOT in the package index and no option of `launchGuardedBrowser`, `observeApp` or `run.json` reaches it. Only `test-only.ts` re-exports it.
 */
export async function launchGuarded(opts: LaunchOpts, cdpHops: boolean): Promise<GuardedBrowser> {
  const env = opts.env ?? process.env;
  const sandbox = env['ATLAS_NO_SANDBOX'] !== '1';
  const ports = new Set(opts.ports);
  const executablePath = env['ATLAS_CHROMIUM_PATH'] !== undefined && env['ATLAS_CHROMIUM_PATH'] !== '' ? env['ATLAS_CHROMIUM_PATH'] : undefined;

  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: sandbox,
      ...(executablePath === undefined ? {} : { executablePath }),
      timeout: 30_000,
      args: [...LAUNCH_ARGS],
    });
  } catch (e) {
    const message = String((e as Error).message ?? e);
    const excerpt = launchFailureExcerpt(message);
    throw new AtlasError('browser.missing', 'browser.missing', excerpt === '' ? [hint(message)] : [hint(message), excerpt]);
  }

  const blocked = new Set<string>();
  let popups = 0;
  const block = (url: string): void => {
    if (blocked.size < MAX_ORIGINS) blocked.add(originOf(url));
  };

  try {
    let page: Page;
    let context: BrowserContext;
    try {
      context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { ...VIEWPORT },
        ignoreHTTPSErrors: false,
        javaScriptEnabled: true,
      });

      const main: { page?: Page } = {};
      await context.route(/.*/, async (route) => {
        const request = route.request();
        const url = request.url();
        // A popup is closed at once, but its first request must not be able to start a chain: refuse every request of any
        // page but the main one (a request whose page is not known yet is a popup too).
        let owner: Page | undefined;
        try {
          owner = request.frame().page();
        } catch {
          owner = undefined; // a page the client does not know yet = a popup that is still opening (fail closed)
        }
        if (main.page !== undefined && owner !== main.page) {
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        if (!isAllowedUrl(url, ports)) {
          block(url);
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
        const extra = opts.decorate?.(request);
        if (extra === undefined) await route.continue().catch(() => undefined);
        else await route.continue({ headers: { ...request.headers(), ...extra } }).catch(() => undefined);
      });

      await context.routeWebSocket(/.*/, (ws) => {
        if (isAllowedUrl(ws.url(), ports)) {
          ws.connectToServer();
          return;
        }
        block(ws.url());
        void ws.close().catch(() => undefined);
      });

      let sawMain = false;
      context.on('page', (p) => {
        if (!sawMain) {
          sawMain = true; // the first page is ours
        } else {
          popups++;
          void p.close().catch(() => undefined);
          return;
        }
        p.on('dialog', (d) => void d.dismiss().catch(() => undefined));
        p.on('download', (d) => void d.cancel().catch(() => undefined));
      });

      // These APIs open their own channels (own CDP target, or no HTTP at all): the guard cannot see them, so they do not exist for the page.
      await context.addInitScript(PAGE_INIT_SCRIPT);

      page = await context.newPage();
      main.page = page;
      if (cdpHops) {
        const session = (await context.newCDPSession(page)) as unknown as Wire;
        guardRequests(session, ports, block);
        await session.send('Fetch.enable', FETCH_ALL);
        await guardChildren(session, ports, block);
      }
    } catch (e) {
      if (e instanceof AtlasError) throw e;
      // F-3: a setup step failed (context, route, CDP): an AtlasError, not a raw Playwright error. Nothing is guarded, so nothing is returned.
      const first = String((e as Error).message ?? e).split('\n').find((l) => l.trim() !== '') ?? 'setup failed';
      throw new AtlasError('browser.missing', 'browser.missing', [`Chromium started but the guard could not be set up: ${cutPaths(first.replace(/\s+/g, ' ').trim()).slice(0, 160)}`]);
    }
    return {
      context,
      page,
      sandbox,
      diagnostics(): Diagnostic[] {
        const out: Diagnostic[] = [...blocked].map((o) => ({ code: 'net.blocked', severity: 'info', args: [o] }));
        if (popups > 0) out.push({ code: 'popup.blocked', severity: 'info', args: [popups] });
        return out;
      },
      async close(): Promise<void> {
        await context.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
      },
    };
  } catch (e) {
    await browser.close().catch(() => undefined);
    throw e;
  }
}
