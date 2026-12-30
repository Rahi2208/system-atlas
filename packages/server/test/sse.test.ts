/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): SSE (E90). hello / job / heartbeat / bye, one `event:` and one single-line `data:` per frame, 4 clients, a slow client is dropped.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import type { Deps } from '../src/index.ts';
import {
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectError,
  expectSecurityHeaders,
  expectedGraph,
  finished,
  goldenRecording,
  goldenTests,
  header,
  json,
  openSse,
  parseData,
  postJob,
  start,
  stop,
  waitFor,
  waitJob,
  STATS,
} from './helpers.ts';
import type { Deferred, SseClient, SseEvent, Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();
afterEach(() => {
  vi.useRealTimers();
});

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
const jobEvents = (c: SseClient, id: string): any[] => c.events.filter((e) => e.event === 'job').map(parseData).filter((d) => d.jobId === id);

/** fakes: `held` keeps a library call open until released; `boom` makes the next test call throw with that error */
function fakes(): { deps: Partial<Deps>; held: Partial<Record<'runTests' | 'recordApp', Deferred<void>>>; boom: { error?: unknown } } {
  const held: Partial<Record<'runTests' | 'recordApp', Deferred<void>>> = {};
  const boom: { error?: unknown } = {};
  const wrap = (name: 'runTests' | 'recordApp', result: () => unknown) => (o: any) => {
    if (boom.error !== undefined && name === 'runTests') return Promise.reject(boom.error);
    const h = held[name];
    if (!h) return Promise.resolve(result());
    return new Promise((ok, bad) => {
      o.signal?.addEventListener('abort', () => bad(new AtlasError('aborted')), { once: true });
      void h.promise.then(() => ok(result()));
    });
  };
  return {
    held,
    boom,
    deps: {
      analyze: (() => Promise.resolve({ graph: expectedGraph(), diagnostics: [], stats: { ...STATS } })) as unknown as Deps['analyze'],
      runTests: wrap('runTests', goldenTests) as unknown as Deps['runTests'],
      recordApp: wrap('recordApp', goldenRecording) as unknown as Deps['recordApp'],
    },
  };
}

describe('E90 the stream and its frames', () => {
  it('E90 happy-path: 200 text/event-stream with the fixed headers, the first event is `hello` with { apiVersion: 1 } and nothing else', async () => {
    const s = await start({ trust: true });
    const c = await openSse(me(s));
    expect(c.status).toBe(200);
    expect(String(c.headers['content-type'])).toMatch(/^text\/event-stream/);
    expect(String(c.headers['cache-control'])).toBe('no-store');
    expect(c.headers['x-content-type-options']).toBe('nosniff');
    expect(String(c.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(Object.keys(c.headers).filter((k) => k.startsWith('access-control-'))).toEqual([]);
    const hello = await c.waitForEvent((e) => e.event === 'hello', 'hello');
    expect(parseData(hello)).toEqual({ apiVersion: 1 });
    expect(c.events[0]!.event).toBe('hello'); // hello comes first
    expect(c.events.filter((e) => e.event === 'hello')).toHaveLength(1);
  });

  it('E90: the stream needs Host, Origin (when present) and the token: wrong Host 421, bad Origin 403, no token 401; never a 200 stream', async () => {
    const s = await start({ trust: true });
    const m = me(s);
    expectError(await call(m, { path: '/api/events', token: null }), 401, 'auth.required');
    expectError(await call(m, { path: '/api/events', host: 'evil.example' }), 421, 'host.invalid');
    expectError(await call(m, { path: '/api/events', origin: 'http://evil.example' }), 403, 'origin.invalid');
    expectError(await call(m, { path: `/api/events?token=${m.token}`, token: null }), 401, 'auth.required');
    expect((await call(m, { method: 'POST', path: '/api/events', json: {} })).status).not.toBe(200);
    const bad = await openSse(m, { token: 'wrong' });
    expect(bad.status).toBe(401);
  });

  it('E90 job events: every change of a test job is sent as { jobId, kind, status, step } (only those keys): running with step `tests`, then done', async () => {
    const f = fakes();
    const s = await start({ trust: true, deps: f.deps });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    f.held.runTests = deferred<void>();
    const id = (json(await postJob(me(s), 'test')) as any).jobId;
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id && parseData(e).status === 'running', 'running event');
    f.held.runTests.resolve();
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id && parseData(e).status === 'done', 'done event');
    const ev = jobEvents(c, id);
    for (const d of ev) {
      expect(Object.keys(d).sort()).toEqual(['jobId', 'kind', 'status', 'step']);
      expect(d.kind).toBe('test');
    }
    expect(ev.some((d) => d.status === 'running' && d.step === 'tests')).toBe(true);
    expect(['queued', 'running']).toContain(ev[0].status);
    expect(ev[ev.length - 1].status).toBe('done');
    // no event after the end of the job for the same id
    expect(ev.filter((d) => d.status === 'done')).toHaveLength(1);
  });

  it('E90 job events: a record job shows its steps `record` then `link`; an analyze job only uses detect, read, link (in this order)', async () => {
    const f = fakes();
    const s = await start({ trust: true, deps: f.deps });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    const rid = (json(await postJob(me(s), 'record')) as any).jobId;
    await waitJob(me(s), rid, finished, 'record done');
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === rid && parseData(e).status === 'done', 'record done event');
    const steps = jobEvents(c, rid).map((d) => d.step).filter((x) => x !== null);
    const uniq = steps.filter((x, i) => steps.indexOf(x) === i);
    expect(uniq.indexOf('record')).toBeGreaterThanOrEqual(0);
    expect(uniq.indexOf('link')).toBeGreaterThan(uniq.indexOf('record'));
    const aid = (json(await postJob(me(s), 'analyze')) as any).jobId;
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === aid && parseData(e).status === 'done', 'analyze done event');
    const a = jobEvents(c, aid).map((d) => d.step).filter((x) => x !== null);
    const order = ['detect', 'read', 'link'];
    for (const x of a) expect(order).toContain(x);
    const idx = a.map((x) => order.indexOf(x));
    expect([...idx].sort((p, q) => p - q)).toEqual(idx); // never goes back
  });

  it('E90: a cancelled job sends a `cancelled` event; a failed job sends `failed` with codes only (no error text on the stream)', async () => {
    const f = fakes();
    const s = await start({ trust: true, deps: f.deps });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    f.held.runTests = deferred<void>();
    const id = (json(await postJob(me(s), 'test')) as any).jobId;
    await waitFor(async () => ((await call(me(s), { path: `/api/jobs/${id}` })).body.includes('"running"') ? true : undefined), 'running');
    expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` })).status).toBe(202);
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id && parseData(e).status === 'cancelled', 'cancelled event');
    f.held.runTests = undefined;
    f.boom.error = new RangeError('LEAK_CANARY /home/x/secret.txt\nsecond line\r\nthird\u2028fourth');
    const id2 = (json(await postJob(me(s), 'test')) as any).jobId;
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id2 && parseData(e).status === 'failed', 'failed event');
    expect(c.raw()).not.toContain('LEAK_CANARY');
    expect(c.raw()).not.toContain('secret.txt');
  });

  it('E90 frames: every frame is ONE `event:` line and ONE `data:` line of single-line JSON; only the events hello, job, heartbeat, bye exist; no newline can get into data', async () => {
    const f = fakes();
    f.boom.error = new Error('line1\nevent: bye\ndata: {"x":1}\n\nevent: hello');
    const s = await start({ trust: true, deps: f.deps });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    await postJob(me(s), 'test'); // fails with the hostile text above
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).status === 'failed', 'failed event');
    f.boom.error = undefined;
    const ok = (json(await postJob(me(s), 'analyze')) as any).jobId;
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === ok && parseData(e).status === 'done', 'next job done');
    await stop(s.srv);
    await c.closed;
    for (const e of c.events as SseEvent[]) {
      expect(e.lines.filter((l) => l.startsWith('event:'))).toHaveLength(1);
      expect(e.lines.filter((l) => l.startsWith('data:'))).toHaveLength(1);
      expect(e.lines.filter((l) => !l.startsWith('event:') && !l.startsWith('data:') && !l.startsWith(':') && !l.startsWith('id:') && !l.startsWith('retry:'))).toEqual([]);
      expect(['hello', 'job', 'heartbeat', 'bye']).toContain(e.event);
      expect(() => JSON.parse(e.data)).not.toThrow();
      expect(e.data).not.toMatch(/[\r\n\u2028\u2029]/);
    }
    // exactly the events that were asked for: the hostile text did not make a second `bye`/`hello`
    expect(c.events.filter((e) => e.event === 'hello')).toHaveLength(1);
    expect(c.events.filter((e) => e.event === 'bye')).toHaveLength(1);
    expect(c.raw()).not.toContain('line1');
  });
});

describe('E90 heartbeat and bye (fake timers)', () => {
  it('E90: a heartbeat { t } every 10 s (none at 9.999 s), t comes from the injected clock; shutdown sends `bye`, ends the stream and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let clock = 1_700_000_000_000;
    const s = await start({ trust: true, now: () => clock });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    const beats = (): SseEvent[] => c.events.filter((e) => e.event === 'heartbeat');
    expect(beats()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(9_999);
    await call(me(s), { path: '/api/session' }); // a round trip: anything the server wanted to send by now has been sent
    expect(beats()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await c.waitForEvent((e) => e.event === 'heartbeat', 'first heartbeat');
    expect(parseData(beats()[0]!)).toEqual({ t: 1_700_000_000_000 });
    clock = 1_700_000_010_000;
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => (beats().length >= 2 ? true : undefined), 'second heartbeat');
    expect(parseData(beats()[1]!)).toEqual({ t: 1_700_000_010_000 });
    expect(beats()).toHaveLength(2);
    await stop(s.srv);
    await c.closed;
    const bye = c.events.filter((e) => e.event === 'bye');
    expect(bye).toHaveLength(1);
    expect(c.events[c.events.length - 1]!.event).toBe('bye'); // nothing after bye
    expect(vi.getTimerCount()).toBe(0); // heartbeat interval, job waits, timeouts: all cleared
  });

  it('E90 no leak: clients that disconnect free their slot and their heartbeat; many open/close rounds, then 4 clients still fit and the server closes at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const s = await start({ trust: true });
    for (let round = 0; round < 5; round++) {
      const cs = await Promise.all([0, 1, 2, 3].map(() => openSse(me(s))));
      expect(cs.map((c) => c.status)).toEqual([200, 200, 200, 200]);
      for (const c of cs) await c.waitForEvent((e) => e.event === 'hello', 'hello');
      for (const c of cs) c.close();
      await Promise.all(cs.map((c) => c.closed));
      // the server notices the closed sockets by itself: a new client of the next round is accepted (the loop above proves the slots came back)
    }
    const last = await Promise.all([0, 1, 2, 3].map(() => waitFor(async () => {
      const c = await openSse(me(s));
      if (c.status === 200) return c;
      c.close();
      return undefined;
    }, 'a slot is free')));
    expect(last).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => (last.every((c) => c.events.some((e) => e.event === 'heartbeat')) ? true : undefined), 'every live client got a heartbeat');
    await stop(s.srv);
    expect(vi.getTimerCount()).toBe(0);
  }, 60_000);
});

describe('E90 client cap and slow clients', () => {
  it('E90: at most 4 SSE clients: the fifth gets 429 (an error body, no stream); after one leaves, a new client is accepted; all four get the same job events', async () => {
    const s = await start({ trust: true });
    const cs = await Promise.all([0, 1, 2, 3].map(() => openSse(me(s))));
    expect(cs.map((c) => c.status)).toEqual([200, 200, 200, 200]);
    const fifth = await openSse(me(s));
    expect(fifth.status).toBe(429);
    await fifth.closed;
    const b = JSON.parse(fifth.body);
    expect(Object.keys(b)).toEqual(['error']);
    expect(typeof b.error.code).toBe('string');
    expect(Array.isArray(b.error.args)).toBe(true);
    expect(fifth.raw()).not.toContain('event:');
    const id = (json(await postJob(me(s), 'analyze')) as any).jobId;
    for (const c of cs) await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === id && parseData(e).status === 'done', 'done event on every client');
    cs[0]!.close();
    await cs[0]!.closed;
    const again = await waitFor(async () => {
      const c = await openSse(me(s));
      if (c.status === 200) return c;
      c.close();
      return undefined;
    }, 'slot freed after a disconnect');
    expect(again.status).toBe(200);
    // the 4 clients cap is per server, not per token or per address: another server has its own
    const other = await start({ trust: true });
    expect((await openSse(me(other))).status).toBe(200);
  });

  it('E90 slow client (needs the `deps.bufferedBytes` seam, see 03-tests.md): a client whose buffer is MORE than 256 KiB is dropped, 256 KiB exactly is kept, the others go on, and the slot is freed', async () => {
    let slowPort = -1;
    let slowBytes = 0;
    const f = fakes();
    const s = await start({
      trust: true,
      deps: { ...f.deps, bufferedBytes: (socket) => (socket.remotePort === slowPort ? slowBytes : 0) },
    });
    const fast = await openSse(me(s));
    const slow = await openSse(me(s));
    await fast.waitForEvent((e) => e.event === 'hello', 'hello');
    await slow.waitForEvent((e) => e.event === 'hello', 'hello');
    slowPort = slow.localPort()!;
    expect(slowPort).toBeGreaterThan(0);

    slowBytes = 256 * 1024; // exactly the cap: not MORE than it
    const j1 = (json(await postJob(me(s), 'analyze')) as any).jobId;
    await slow.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === j1 && parseData(e).status === 'done', 'slow client still served at exactly 256 KiB');
    expect(slow.isClosed()).toBe(false);

    slowBytes = 256 * 1024 + 1;
    const j2 = (json(await postJob(me(s), 'analyze')) as any).jobId;
    await fast.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === j2 && parseData(e).status === 'done', 'fast client keeps getting events');
    await slow.closed; // dropped by the server
    expect(slow.isClosed()).toBe(true);
    expect(fast.isClosed()).toBe(false);
    // slot freed: 3 more clients fit next to the fast one, the 5th is 429
    const more = await Promise.all([0, 1, 2].map(() => openSse(me(s))));
    expect(more.map((c) => c.status)).toEqual([200, 200, 200]);
    expect((await openSse(me(s))).status).toBe(429);
    void header;
    void expectSecurityHeaders;
  });
});
