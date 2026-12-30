import { SseHeartbeatSchema, SseHelloSchema, SseJobEventSchema } from './schema.ts';

export type ConnState = 'connecting' | 'live' | 'down';

/** only events that passed their strict schema reach the app (`hello`, `job`, `heartbeat`, `bye`) */
export type SseEvent =
  | { event: 'hello'; data: { apiVersion: 1 } }
  | { event: 'job'; data: { jobId: string; kind: 'analyze' | 'test' | 'record' | 'fix'; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; step: string | null } }
  | { event: 'heartbeat'; data: { t: number } }
  | { event: 'bye'; data: Record<string, never> };

export interface EventsOptions {
  token: string;
  fetch?: typeof fetch;
  base?: string;
  onEvent(e: SseEvent): void;
  onState(s: ConnState): void;
  /** a problem that will not fix itself by retrying fast: 401 `auth.required` (never retried) or 429 `sse.full` (retried every 15 s, reported once) */
  onProblem?(p: { code: string; status: number }): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}
export interface EventsHandle {
  close(): void;
  /** data that was dropped: bad JSON or a failed schema. (unknown event names are not counted) */
  stats(): { ignored: number };
}

const WATCHDOG_MS = 25_000; // two missed heartbeats (10 s each) plus slack
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const; // capped, no jitter
const FULL_RETRY_MS = 15_000;
const MAX_BUFFER = 1024 * 1024; // one line or one unfinished frame

/**
 * `fetch` streaming plus a hand-written `event:` / `data:` parser (an `EventSource` cannot send the Authorization header).
 * Reconnects with a capped backoff; no heartbeat for 25 s means `down`. Nothing is logged, the token is only in the header.
 */
export function openEvents(opts: EventsOptions): EventsHandle {
  const setTimer = (fn: () => void, ms: number): unknown => (opts.setTimer ? opts.setTimer(fn, ms) : globalThis.setTimeout(fn, ms));
  const clearTimer = (h: unknown): void => {
    if (opts.clearTimer) opts.clearTimer(h);
    else globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  };

  let closed = false;
  let ignored = 0;
  let state: ConnState | null = null;
  let attempt = 0;
  let reportedFull = false;
  let watchdog: unknown;
  let retryTimer: unknown;
  let current: { abort: AbortController; dead: boolean } | null = null;

  const setState = (s: ConnState): void => {
    if (closed || state === s) return;
    state = s;
    opts.onState(s);
  };
  const stopWatchdog = (): void => {
    if (watchdog !== undefined) clearTimer(watchdog);
    watchdog = undefined;
  };
  const problem = (code: string, status: number): void => {
    try {
      opts.onProblem?.({ code, status });
    } catch {
      /* a handler bug must not stop the stream */
    }
  };

  /** the connection `c` is over: down, and (unless told otherwise) the next try is planned */
  function end(c: { abort: AbortController; dead: boolean }, retryIn: number | null): void {
    if (c.dead) return;
    c.dead = true;
    c.abort.abort();
    stopWatchdog();
    if (closed) return;
    setState('down');
    if (retryIn !== null) retryTimer = setTimer(connect, retryIn);
  }
  const backoff = (): number => BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]!;

  function kick(c: { abort: AbortController; dead: boolean }): void {
    stopWatchdog();
    watchdog = setTimer(() => end(c, backoff()), WATCHDOG_MS);
  }

  function deliver(c: { abort: AbortController; dead: boolean }, name: string, data: string): void {
    let ok: SseEvent | null = null;
    let known = true;
    let value: unknown;
    let parsed = true;
    try {
      value = JSON.parse(data);
    } catch {
      parsed = false;
    }
    if (name === 'hello') {
      const r = parsed ? SseHelloSchema.safeParse(value) : undefined;
      if (r?.success) ok = { event: 'hello', data: { apiVersion: 1 } };
    } else if (name === 'job') {
      const r = parsed ? SseJobEventSchema.safeParse(value) : undefined;
      if (r?.success) ok = { event: 'job', data: r.data };
    } else if (name === 'heartbeat') {
      const r = parsed ? SseHeartbeatSchema.safeParse(value) : undefined;
      if (r?.success) ok = { event: 'heartbeat', data: r.data };
    } else if (name === 'bye') {
      if (parsed && typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) ok = { event: 'bye', data: {} };
    } else {
      known = false;
    }
    if (!known) return;
    if (ok === null) {
      ignored++;
      return;
    }
    if (c.dead || closed) return;
    kick(c);
    if (ok.event === 'hello') {
      attempt = 0;
      reportedFull = false;
      setState('live');
    }
    try {
      opts.onEvent(ok);
    } catch {
      /* a handler bug must not stop the stream */
    }
  }

  async function read(c: { abort: AbortController; dead: boolean }, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let line = '';
    let skipLf = false;
    let name = '';
    let data: string[] = [];
    let frameBytes = 0;
    const dispatch = (): void => {
      if (data.length > 0) deliver(c, name, data.join('\n'));
      name = '';
      data = [];
      frameBytes = 0;
    };
    const onLine = (l: string): boolean => {
      if (l === '') {
        dispatch();
        return true;
      }
      frameBytes += l.length;
      if (frameBytes > MAX_BUFFER) return false;
      if (l.startsWith(':')) return true;
      const i = l.indexOf(':');
      const field = i < 0 ? l : l.slice(0, i);
      let value = i < 0 ? '' : l.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') name = value;
      else if (field === 'data') data.push(value);
      return true; // id, retry and unknown fields are ignored
    };
    for (;;) {
      const r = await reader.read();
      if (c.dead || closed) return;
      if (r.done) break;
      const text = decoder.decode(r.value, { stream: true });
      for (let k = 0; k < text.length; k++) {
        const ch = text[k]!;
        if (skipLf) {
          skipLf = false;
          if (ch === '\n') continue;
        }
        if (ch === '\n' || ch === '\r') {
          if (ch === '\r') skipLf = true;
          const l = line;
          line = '';
          if (!onLine(l)) return void end(c, backoff());
          if (c.dead) return;
        } else {
          line += ch;
          if (line.length > MAX_BUFFER) return void end(c, backoff());
        }
      }
    }
    // an unfinished frame is thrown away, never delivered half-way
    end(c, backoff());
  }

  async function connect(): Promise<void> {
    retryTimer = undefined;
    if (closed) return;
    const c = { abort: new AbortController(), dead: false };
    current = c;
    setState('connecting');
    let res: Response;
    try {
      const f = opts.fetch ?? globalThis.fetch;
      res = await f(`${opts.base ?? ''}/api/events`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${opts.token}`, Accept: 'text/event-stream' },
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: c.abort.signal,
      });
    } catch {
      return end(c, backoff());
    }
    if (c.dead || closed) return;
    if (res.status === 401) {
      problem('auth.required', 401);
      return end(c, null);
    }
    if (res.status === 429) {
      if (!reportedFull) {
        reportedFull = true;
        problem('sse.full', 429);
      }
      return end(c, FULL_RETRY_MS);
    }
    if (!res.ok || res.body === null) return end(c, backoff());
    kick(c);
    try {
      await read(c, res.body);
    } catch {
      end(c, backoff());
    }
  }

  void connect();

  return {
    close(): void {
      if (closed) return;
      closed = true;
      stopWatchdog();
      if (retryTimer !== undefined) clearTimer(retryTimer);
      retryTimer = undefined;
      if (current) {
        current.dead = true;
        current.abort.abort();
      }
    },
    stats: () => ({ ignored }),
  };
}

/** E118: the browser can stream a `fetch` body (`fetch`, `ReadableStream`, `TextDecoder` all exist) */
export function streamingSupported(env?: { fetch?: unknown; ReadableStream?: unknown; TextDecoder?: unknown }): boolean {
  const e = env ?? globalThis;
  return typeof e.fetch === 'function' && typeof e.ReadableStream === 'function' && typeof e.TextDecoder === 'function';
}
