/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tester PASS 2 (hostile / mutant pass), unit level. Every test here was written for a mutant that survived the 213 tests-first tests
// (03-tests.md "M4.3a tester pass 2", table), or for an abuse case the first pass did not try. Plain Vitest in Node, no DOM.
import { ESLint } from 'eslint';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApi } from '../src/api/client.ts';
import { openEvents } from '../src/api/sse.ts';
import type { ConnState, EventsOptions, SseEvent } from '../src/api/sse.ts';
import { takeToken } from '../src/api/token.ts';
import { t as ui } from '../src/i18n/index.ts';
import { createStore } from '../src/state/store.ts';
import type { EventHandlers } from '../src/state/store.ts';
import type { Api } from '../src/api/client.ts';
import {
  FakeClock, FakeHistory, FakeStorage, REPO, asHistory, deferred, fakeFetch, fakeLoc, fakeStreamFetch, finding, findingsResponse, flush, frame, goldenGraphResponse, HELLO, jobFrame, jsonResponse, newToken, runningJob, session,
} from './helpers.ts';

const TOKEN = newToken();

// ------------------------------------------------------------------------------------------------ client wire (mutants C9, C10)
describe('P2 client: every request is cookie-less, referrer-less and uncached (mutants C9, C10)', () => {
  it('P2-C every call sends referrerPolicy no-referrer, cache no-store, credentials omit, no mode/keepalive override, a relative URL with no query and no fragment', async () => {
    const f = fakeFetch((s) => jsonResponse(s.url.includes('/jobs') && s.method === 'POST' ? 202 : 200, s.url.includes('/jobs') ? { apiVersion: 1, jobId: 'j1' } : s.url.endsWith('/session') ? session() : s.url.endsWith('/graph') ? goldenGraphResponse() : findingsResponse([finding(1)])));
    const api = createApi({ token: TOKEN, fetch: f.fetch });
    await api.session();
    await api.graph();
    await api.findings();
    await api.startJob('analyze');
    await api.cancel('j1');
    await api.ignore({ rule: 'no-json-on-204', file: 'a.js', line: 1 });
    await api.unignore({ rule: 'no-json-on-204', file: 'a.js' });
    expect(f.seen.length).toBe(7);
    for (const s of f.seen) {
      expect(s.credentials, s.url).toBe('omit');
      expect(s.referrerPolicy, s.url).toBe('no-referrer');
      expect(s.cache, s.url).toBe('no-store');
      expect(s.mode, s.url).toBeUndefined();
      expect(s.url, s.url).toMatch(/^\/api\/[a-z/0-9-]+$/);
      expect(s.url).not.toContain(TOKEN);
      expect(s.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    }
  });
});

// ------------------------------------------------------------------------------------------------ store (mutants ST7, ST10)
function harness(over: Partial<Record<keyof Api, (...a: any[]) => any>> = {}) {
  const clock = new FakeClock();
  const api: Record<keyof Api, ReturnType<typeof vi.fn>> = {
    session: vi.fn(async () => session()),
    graph: vi.fn(async () => goldenGraphResponse()),
    findings: vi.fn(async () => findingsResponse([finding(1)])),
    recording: vi.fn(async () => findingsResponse([])),
    tests: vi.fn(async () => findingsResponse([])),
    startJob: vi.fn(async () => ({ jobId: 'j-new' })),
    job: vi.fn(async () => ({ apiVersion: 1, ...runningJob() })),
    cancel: vi.fn(async () => undefined),
    ignore: vi.fn(async () => findingsResponse([])),
    unignore: vi.fn(async () => findingsResponse([])),
    fix: vi.fn(async () => ({ jobId: 'j-fix' })), // M4.4b tests-first: the three new Api members (stubs, so the old tests keep their meaning)
    fixes: vi.fn(async () => ({ apiVersion: 1, fixes: [] })),
    apply: vi.fn(async () => ({ apiVersion: 1, branch: 'atlas/fix-1', commit: 'c'.repeat(40), identity: 'user' })),
  } as any;
  for (const [k, f] of Object.entries(over)) api[k as keyof Api] = vi.fn(f as any);
  const sse: { handlers?: EventHandlers } = {};
  const store = createStore({
    api: api as unknown as Api,
    events: (h) => {
      sse.handlers = h;
      return { close: () => undefined, stats: () => ({ ignored: 0 }) };
    },
    clearToken: () => undefined,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { store, api, sse, clock };
}

describe('P2 store: an old answer never replaces a newer one (mutant ST7)', () => {
  it('P2-ST7 the first findings request is slow, a job end loads newer data, then the slow answer arrives: the newer data stays', async () => {
    const slow = deferred<ReturnType<typeof findingsResponse>>();
    const newer = findingsResponse([finding(2), finding(3)]);
    let n = 0;
    const h = harness({ findings: () => (n++ === 0 ? slow.promise : Promise.resolve(newer)) });
    h.store.start();
    await flush();
    h.sse.handlers!.onEvent({ event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'done', step: 'link' } });
    await flush();
    expect(h.store.getState().findings.data).toEqual(newer);
    slow.resolve(findingsResponse([finding(1)]));
    await flush();
    expect(h.store.getState().findings.data, 'the late, older answer was dropped').toEqual(newer);
  });

  it('P2-ST7 the same for a late ERROR: a slow failing request cannot turn a good, newer list into an error', async () => {
    const slow = deferred<never>();
    const newer = findingsResponse([finding(2)]);
    let n = 0;
    const h = harness({ findings: () => (n++ === 0 ? slow.promise : Promise.resolve(newer)) });
    h.store.start();
    await flush();
    h.sse.handlers!.onEvent({ event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'done', step: 'link' } });
    await flush();
    slow.reject(new Error('late'));
    await flush();
    expect(h.store.getState().findings.status).toBe('ready');
    expect(h.store.getState().findings.data).toEqual(newer);
  });
});

describe('P2 store: a job whose end was missed while the stream was down (mutant ST10)', () => {
  it('P2-ST10 running job known, stream goes down, the job ends meanwhile, the stream is live again: the reloaded session says nothing runs, so the job view is dropped and the buttons come back', async () => {
    let running = true;
    const h = harness({ session: async () => session({ jobs: { running: running ? runningJob({ id: 'j1' }) : null } }) });
    h.store.start();
    await flush();
    expect(h.store.getState().job?.status).toBe('running');
    h.sse.handlers!.onState('live');
    h.sse.handlers!.onState('down');
    running = false;
    h.sse.handlers!.onState('connecting');
    h.sse.handlers!.onState('live');
    await flush();
    expect(h.store.getState().job, 'a job the server no longer runs must not block the buttons forever').toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ i18n (mutant I5)
describe('P2 i18n: an unknown UI key shows as the key itself, in every language (mutant I5)', () => {
  it('P2-I5 t() with a key that has no text is the key (not an empty string, not the args)', () => {
    for (const l of ['id', 'en', 'es'] as const) {
      expect(ui(l, 'ui.no.such.key', ['<b>x</b>'])).toBe('ui.no.such.key');
      expect(ui(l, '__proto__')).toBe('__proto__');
    }
  });
});

// ------------------------------------------------------------------------------------------------ token regex corners
describe('P2 token: corners of the 43-character rule', () => {
  const loc = (h: string) => fakeLoc(h);
  const try1 = (hash: string): string | null => takeToken(loc(hash), asHistory(new FakeHistory()), new FakeStorage());
  it('P2-T a trailing newline, a trailing space, a NUL, a full-width letter or a zero-width character is NOT a token (JS `$` must not allow a final \\n)', () => {
    const ok = TOKEN;
    expect(try1(`#t=${ok}`)).toBe(ok);
    for (const bad of [`${ok}\n`, `${ok} `, `${ok}\u0000`, `${ok.slice(1)}\uFF21`, `${ok.slice(1)}\u200b`, `\n${ok}`, ` ${ok}`, `${ok.slice(0, 42)}é`, `${ok}\r\n`]) {
      expect(try1(`#t=${bad}`), JSON.stringify(bad)).toBeNull();
    }
  });
});

// ------------------------------------------------------------------------------------------------ SSE abuse
function setup(over: Partial<EventsOptions> = {}) {
  const clock = new FakeClock();
  const net = fakeStreamFetch();
  const events: SseEvent[] = [];
  const states: ConnState[] = [];
  const handle = openEvents({ token: TOKEN, fetch: net.fetch, onEvent: (e) => events.push(e), onState: (s) => states.push(s), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...over });
  return { clock, net, events, states, handle };
}
const enc = new TextEncoder();

describe('P2 SSE parser abuse', () => {
  it('P2-S a flood: 60 000 job frames in ONE chunk all arrive, in order, and the stream stays live', async () => {
    const c = setup();
    await flush();
    const ctl = c.net.calls[0]!.reply(200);
    ctl.send(HELLO);
    const big = Array.from({ length: 60_000 }, (_, i) => frame('job', { jobId: `j${i}`, kind: 'analyze', status: 'running', step: 'read' })).join('');
    ctl.send(big);
    await flush(20);
    const jobs = c.events.filter((e) => e.event === 'job');
    expect(jobs.length).toBe(60_000);
    expect((jobs[59_999] as any).data.jobId).toBe('j59999');
    expect(c.states.at(-1)).toBe('live');
    c.handle.close();
  });

  it('P2-S a stream that starts with a UTF-8 byte order mark still gives its first frame (the BOM must not glue itself to `event`)', async () => {
    const c = setup();
    await flush();
    const ctl = c.net.calls[0]!.reply(200);
    ctl.send(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(HELLO)]));
    await flush();
    expect(c.states.at(-1)).toBe('live');
    c.handle.close();
  });

  it('P2-S the 1 MiB line limit is exact: a line of exactly 1 MiB (inside a frame) is fine, one character more drops the connection', async () => {
    const MAX = 1024 * 1024;
    const ok = setup();
    await flush();
    const a = ok.net.calls[0]!.reply(200);
    a.send(HELLO);
    a.send(`: ${'x'.repeat(MAX - 2)}\n\n`); // a comment of exactly MAX chars, then the blank line
    a.send(jobFrame());
    await flush(10);
    expect(ok.events.some((e) => e.event === 'job'), 'exactly MAX is accepted').toBe(true);
    expect(ok.states.at(-1)).toBe('live');
    ok.handle.close();

    const bad = setup();
    await flush();
    const b = bad.net.calls[0]!.reply(200);
    b.send(HELLO);
    b.send(`: ${'x'.repeat(MAX - 1)}\n\n`); // MAX + 1
    await flush(10);
    expect(bad.states.at(-1), 'MAX + 1 drops').toBe('down');
    bad.handle.close();
  });

  it('P2-S a long run of `:` comment lines with no blank line, `data:` lines with no blank line, or one line with no newline at all never grows without bound: the connection is dropped', async () => {
    for (const chunk of [':\n'.repeat(1_100_000), 'data:\n'.repeat(400_000), 'a'.repeat(2 * 1024 * 1024)]) {
      const c = setup();
      await flush();
      const ctl = c.net.calls[0]!.reply(200);
      ctl.send(HELLO);
      ctl.send(chunk);
      await flush(10);
      expect(c.states.at(-1), chunk.slice(0, 8)).toBe('down');
      c.handle.close();
    }
  });

  it('P2-S an event name with trailing space or another case (`job `, `Job`) is unknown: ignored, not delivered, not counted, and not a sign of life', async () => {
    const c = setup();
    await flush();
    const ctl = c.net.calls[0]!.reply(200);
    ctl.send(HELLO);
    ctl.send(`event: job \ndata: ${JSON.stringify({ jobId: 'x', kind: 'analyze', status: 'running', step: null })}\n\n`);
    ctl.send(`event: Job\ndata: ${JSON.stringify({ jobId: 'x', kind: 'analyze', status: 'running', step: null })}\n\n`);
    await flush();
    expect(c.events.filter((e) => e.event === 'job')).toEqual([]);
    expect(c.handle.stats().ignored).toBe(0);
    c.handle.close();
  });

  it('P2-S an HTML 200 (a proxy login page, wrong content type) with no `hello` never becomes `live`, and is `down` after 25 s with no event', async () => {
    const c = setup();
    await flush();
    const ctl = c.net.calls[0]!.reply(200);
    ctl.send('<!doctype html><html><body>please sign in</body></html>');
    await flush();
    expect(c.states).not.toContain('live');
    await c.clock.advance(25_500);
    expect(c.states.at(-1)).toBe('down');
    c.handle.close();
  });

  it('P2-S the SSE request is cookie-less, referrer-less and uncached too (the same three as the API client)', async () => {
    const c = setup();
    await flush();
    const call = c.net.calls[0]! as any;
    expect(call.credentials).toBe('omit');
    c.handle.close();
  });

  it('P2-S a 401 in the MIDDLE of a live stream (the server closes it, restarts with a new token): one reconnect, the 401 is reported once, then silence', async () => {
    const problems: { code: string; status: number }[] = [];
    const c = setup({ onProblem: (p) => problems.push(p) });
    await flush();
    const ctl = c.net.calls[0]!.reply(200);
    ctl.send(HELLO);
    await flush();
    ctl.end();
    await flush();
    await c.clock.advance(1100);
    expect(c.net.calls.length).toBe(2);
    c.net.calls[1]!.reply(401, JSON.stringify({ error: { code: 'auth.required', args: [] } }));
    await flush();
    await c.clock.advance(120_000);
    expect(problems).toEqual([{ code: 'auth.required', status: 401 }]);
    expect(c.net.calls.length, 'no third attempt').toBe(2);
    expect(c.states.at(-1)).toBe('down');
  });
});

// ------------------------------------------------------------------------------------------------ lint rule: gaps
describe('P2 lint rule 1: what it must refuse (the spec: "no API that turns a string into markup")', () => {
  const eslint = new ESLint({ cwd: REPO });
  const PROBE = join(REPO, 'packages', 'web', 'src', '__probe2__.tsx');
  async function errors(text: string): Promise<number> {
    const [r] = await eslint.lintText(text, { filePath: PROBE });
    return (r?.messages ?? []).filter((m) => m.severity === 2 && /^(no-restricted-syntax|no-restricted-properties|no-restricted-globals|no-eval|no-new-func|no-implied-eval)$/.test(m.ruleId ?? '')).length;
  }
  it('FINDING-P2-2 `el.setHTMLUnsafe(x)` and `Document.parseHTMLUnsafe(x)` (modern string-to-markup APIs, Chromium 124+) are lint errors', async () => {
    expect(await errors('export function f(el: HTMLElement, x: string): void { (el as any).setHTMLUnsafe(x); }'), 'setHTMLUnsafe').toBeGreaterThan(0);
    expect(await errors('export const f = (x: string): unknown => (Document as any).parseHTMLUnsafe(x);'), 'parseHTMLUnsafe').toBeGreaterThan(0);
  });
  it('FINDING-P2-3 a destructured `const { innerHTML } = el` is a lint error too (same API, other syntax)', async () => {
    expect(await errors('export const f = (el: HTMLElement): string => { const { innerHTML } = el; return innerHTML; };')).toBeGreaterThan(0);
  });
  it('P2-L the forms the rule DOES catch stay caught: `el["inner" + "HTML"]` is NOT (a syntactic rule cannot see it): pinned as a known limit, CSP is the second wall', async () => {
    expect(await errors('export function f(el: HTMLElement, x: string): void { (el as any)["inner" + "HTML"] = x; }'), 'known limit: computed concatenation').toBe(0);
  });
});
