/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: the SSE client (`src/api/sse.ts`): E104 (and E102/E103/E118 where they touch the stream), rules 4 and 6.
// A hand-made `fetch` whose body the test writes, a fake clock for the heartbeat watchdog and the backoff. No timers are real.
// Pinned readings (03-tests.md F17..F23): `down` after 25 s without ANY valid event (24 s is still live, 25.5 s is down); backoff is exactly
// 1, 2, 4, 8, 15, 15 ... s (no jitter) and goes back to 1 s after a `hello`; 401 = `onProblem({auth.required,401})` once and never retried;
// 429 = `onProblem({sse.full,429})` once and a retry every 15 s; a line or an unfinished frame over 1 MiB drops the connection;
// the handle also has `stats().ignored` (bad JSON or a failed schema; unknown event names are NOT counted).
import { describe, expect, it, vi } from 'vitest';
import { openEvents, streamingSupported } from '../src/api/sse.ts';
import type { ConnState, EventsOptions, SseEvent } from '../src/api/sse.ts';
import { FakeClock, HELLO, beat, fakeStreamFetch, flush, frame, jobFrame, newToken, spyConsole } from './helpers.ts';
import type { StreamCtl } from './helpers.ts';

const TOKEN = newToken();
const enc = new TextEncoder();

function setup(over: Partial<EventsOptions> = {}) {
  const clock = new FakeClock();
  const net = fakeStreamFetch();
  const events: SseEvent[] = [];
  const states: ConnState[] = [];
  const problems: { code: string; status: number }[] = [];
  const handle = openEvents({
    token: TOKEN,
    fetch: net.fetch,
    onEvent: (e) => events.push(e),
    onState: (s) => states.push(s),
    onProblem: (p) => problems.push(p),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...over,
  });
  return { clock, net, events, states, problems, handle };
}
type Ctx = ReturnType<typeof setup>;

/** answer the n-th request with a 200 stream and a hello */
async function goLive(c: Ctx, n = 0): Promise<StreamCtl> {
  await flush();
  const ctl = c.net.calls[n]!.reply(200);
  ctl.send(HELLO);
  await flush();
  return ctl;
}
const last = <T>(a: T[]): T | undefined => a[a.length - 1];
const jobEvents = (c: Ctx): any[] => c.events.filter((e) => e.event === 'job').map((e) => e.data);

describe('the request (rule 4)', () => {
  it('E104 happy-path: GET /api/events with `Authorization: Bearer <token>` only there, credentials omit, an abort signal; connecting -> live on hello; events arrive parsed and in order', async () => {
    const c = setup();
    await flush();
    expect(c.net.calls).toHaveLength(1);
    const call = c.net.calls[0]!;
    expect(call.url).toBe('/api/events');
    expect(call.url).not.toContain(TOKEN);
    expect(call.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.get('accept')).toMatch(/text\/event-stream/);
    expect(call.credentials).toBe('omit');
    expect(call.signal).toBeInstanceOf(AbortSignal);
    expect(c.states).toEqual(['connecting']);
    const ctl = call.reply(200);
    ctl.send(HELLO + jobFrame({ status: 'running', step: 'read' }) + beat(7) + jobFrame({ status: 'done', step: null }));
    await flush();
    expect(last(c.states)).toBe('live');
    expect(c.events).toEqual([
      { event: 'hello', data: { apiVersion: 1 } },
      { event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'running', step: 'read' } },
      { event: 'heartbeat', data: { t: 7 } },
      { event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'done', step: null } },
    ]);
    expect(c.handle.stats().ignored).toBe(0);
  });

  it('E104 `base` goes in front of the path', async () => {
    const c = setup({ base: 'http://127.0.0.1:4321' });
    await flush();
    expect(c.net.calls[0]?.url).toBe('http://127.0.0.1:4321/api/events');
  });

  it('rule 4 nothing is logged, in any branch (failures, bad frames, a 401), and the token is in no url', async () => {
    const con = spyConsole(vi);
    try {
      const c = setup();
      await flush();
      c.net.calls[0]!.fail();
      await flush();
      await c.clock.advance(1000);
      const ctl = c.net.calls[1]!.reply(200);
      ctl.send('event: job\ndata: {oops}\n\n' + `event: x\ndata: ${TOKEN}\n\n`);
      await flush();
      ctl.error();
      await flush();
      await c.clock.advance(2000);
      c.net.calls[2]!.reply(401, '{"error":{"code":"auth.required","args":[]}}');
      await flush();
      expect(con.texts().filter((t) => t.includes(TOKEN))).toEqual([]);
      expect(con.calls()).toBe(0);
      for (const call of c.net.calls) expect(call.url).not.toContain(TOKEN);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('the frame parser (E104)', () => {
  it('E104 a frame split at EVERY byte boundary is still exactly one event', async () => {
    const bytes = enc.encode(jobFrame({ step: 'link' }));
    for (let k = 1; k < bytes.length; k++) {
      const c = setup();
      await flush();
      const ctl = c.net.calls[0]!.reply(200);
      ctl.send(bytes.slice(0, k));
      await flush(2);
      ctl.send(bytes.slice(k));
      await flush(2);
      expect(jobEvents(c), `split at ${k}`).toEqual([{ jobId: 'j1', kind: 'analyze', status: 'running', step: 'link' }]);
      c.handle.close();
    }
  });

  it('E104 a multi-byte character cut in the middle of its bytes comes out whole', async () => {
    const step = 'langkah-é日本-✓'; // 2, 3 and 3 byte characters, 14 chars
    const bytes = enc.encode(jobFrame({ step }));
    for (const ch of ['é', '日', '✓']) {
      const at = Buffer.from(bytes).indexOf(ch) + 1; // one byte INTO the character
      const c = setup();
      await flush();
      const ctl = c.net.calls[0]!.reply(200);
      ctl.send(bytes.slice(0, at));
      await flush(2);
      ctl.send(bytes.slice(at));
      await flush(2);
      expect(jobEvents(c)[0]?.step, ch).toBe(step);
      c.handle.close();
    }
  });

  it('E104 CRLF line ends, lone CR line ends, and a CR at the end of one chunk with its LF at the start of the next are all one frame', async () => {
    const variants: string[][] = [
      ['event: heartbeat\r\ndata: {"t":5}\r\n\r\n'],
      ['event: heartbeat\rdata: {"t":5}\r\r'],
      ['event: heartbeat\r', '\ndata: {"t":5}\r', '\n\r', '\n'],
      ['event: heartbeat\n', 'data: {"t":5}\n', '\n'],
    ];
    for (const chunks of variants) {
      const c = setup();
      await flush();
      const ctl = c.net.calls[0]!.reply(200);
      for (const ch of chunks) {
        ctl.send(ch);
        await flush(2);
      }
      expect(c.events, JSON.stringify(chunks)).toEqual([{ event: 'heartbeat', data: { t: 5 } }]);
      c.handle.close();
    }
  });

  it('E104 many frames in one chunk, and one frame arriving as many tiny chunks', async () => {
    const c = setup();
    const ctl = await goLive(c);
    ctl.send(beat(1) + beat(2) + beat(3));
    await flush();
    expect(c.events.filter((e) => e.event === 'heartbeat').map((e) => (e.data as any).t)).toEqual([1, 2, 3]);
    for (const ch of beat(4)) ctl.send(ch);
    await flush();
    expect(c.events.filter((e) => e.event === 'heartbeat').map((e) => (e.data as any).t)).toEqual([1, 2, 3, 4]);
  });

  it('E104 an unknown event name is ignored: no onEvent, nothing counted, the stream carries on', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const before = c.events.length;
    ctl.send(frame('weird', { a: 1 }) + frame('weird', 'not json at all') + 'data: {"t":1}\n\n' + frame('Job', { x: 1 }) + frame('', {}) + beat(9));
    await flush();
    expect(c.events.slice(before)).toEqual([{ event: 'heartbeat', data: { t: 9 } }]);
    expect(c.handle.stats().ignored).toBe(0);
    expect(last(c.states)).toBe('live');
  });

  it('E104 SSE housekeeping lines are ignored: comments, id, retry, unknown fields; `data:` with and without the space after the colon', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const before = c.events.length;
    ctl.send(': keep-alive\n\nid: 7\nretry: 10\nfoo: bar\nevent: heartbeat\ndata:{"t":11}\n\n' + 'event: heartbeat\ndata: {"t":12}\n\n');
    await flush();
    expect(c.events.slice(before).map((e) => (e.data as any).t)).toEqual([11, 12]);
    expect(c.handle.stats().ignored).toBe(0);
  });

  it('E104 `retry:` from the server does not change our backoff', async () => {
    const c = setup();
    const ctl = await goLive(c);
    ctl.send('retry: 1\n\n');
    ctl.error();
    await flush();
    await c.clock.advance(999);
    expect(c.net.calls).toHaveLength(1);
    await c.clock.advance(1);
    expect(c.net.calls).toHaveLength(2);
  });

  it('E104 data that fails its schema (or is not JSON) is dropped and COUNTED, and the next good frame still works', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const before = c.events.length;
    const bad = [
      'event: job\ndata: {not json}\n\n',
      'event: job\ndata: {"jobId":"j","kind":"nope","status":"running","step":null}\n\n',
      'event: job\ndata: {"jobId":"j","kind":"analyze","status":"running","step":null,"extra":1}\n\n',
      'event: job\ndata: {"jobId":"","kind":"analyze","status":"running","step":null}\n\n',
      'event: job\ndata: {"jobId":"j","kind":"analyze","status":"running","step":42}\n\n',
      'event: heartbeat\ndata: {"t":"x"}\n\n',
      'event: hello\ndata: {"apiVersion":2}\n\n',
      'event: job\ndata: null\n\n',
      'event: job\ndata: []\n\n',
      'event: job\ndata: "str"\n\n',
      'event: bye\ndata: {"x":1}\n\n',
    ];
    ctl.send(bad.join(''));
    await flush();
    expect(c.events.length).toBe(before);
    expect(c.handle.stats().ignored).toBe(bad.length);
    ctl.send(jobFrame({ jobId: 'good' }));
    await flush();
    expect(jobEvents(c).map((j) => j.jobId)).toEqual(['good']);
    expect(last(c.states)).toBe('live');
  });

  it('E104 a frame with an event line but no data does not become an event and does not crash', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const before = c.events.length;
    ctl.send('event: job\n\nevent: heartbeat\n\n' + beat(3));
    await flush();
    expect(c.events.slice(before)).toEqual([{ event: 'heartbeat', data: { t: 3 } }]);
  });

  it('E104 `bye` arrives as an event; the stream ending after it is `down` and a reconnect is planned (1 s)', async () => {
    const c = setup();
    const ctl = await goLive(c);
    ctl.send(frame('bye', {}));
    ctl.end();
    await flush();
    expect(c.events.some((e) => e.event === 'bye')).toBe(true);
    expect(last(c.states)).toBe('down');
    await c.clock.advance(1000);
    expect(c.net.calls).toHaveLength(2);
  });

  it('E104 a frame that is not finished when the stream ends is thrown away (never delivered half-way)', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const before = c.events.length;
    ctl.send('event: heartbeat\ndata: {"t":1}\n'); // no blank line
    ctl.end();
    await flush();
    expect(c.events.length).toBe(before);
    expect(last(c.states)).toBe('down');
  });

  it('E104 a handler that throws does not stop the stream or leave a rejection behind', async () => {
    let n = 0;
    const c = setup({
      onEvent: (e) => {
        n++;
        if (e.event === 'heartbeat') throw new Error('handler bug');
      },
    });
    const ctl = await goLive(c);
    ctl.send(beat(1) + jobFrame({ jobId: 'after' }));
    await flush();
    expect(n).toBe(3); // hello, heartbeat (threw), job
    expect(last(c.states)).toBe('live');
  });

  it('E104 an enormous line, or an enormous unfinished frame (over 1 MiB), drops the connection: no unbounded buffer', async () => {
    for (const piece of ['a'.repeat(64 * 1024), 'data: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'.repeat(1500)]) {
      const c = setup();
      const ctl = await goLive(c);
      for (let i = 0; i < 20 && last(c.states) === 'live'; i++) {
        ctl.send(piece);
        await flush(2);
      }
      expect(last(c.states)).toBe('down');
      expect(c.net.calls[0]?.signal?.aborted).toBe(true);
      expect(c.clock.pending).toBe(1); // the reconnect timer
      c.handle.close();
    }
  });
});

describe('the heartbeat watchdog (E104)', () => {
  it('E104 no event for 24 s is still live; at 25.5 s it is `down`, the connection is aborted and a reconnect is planned', async () => {
    const c = setup();
    await goLive(c);
    await c.clock.advance(24_000);
    expect(last(c.states)).toBe('live');
    expect(c.net.calls[0]?.signal?.aborted).toBe(false);
    await c.clock.advance(1_500); // 25.5 s: the watchdog fired at 25 s, the 1 s wait before the next try is not over
    expect(last(c.states)).toBe('down');
    expect(c.net.calls[0]?.signal?.aborted).toBe(true);
    await c.clock.advance(1_000); // 26.5 s: the next try started
    expect(c.net.calls).toHaveLength(2);
    expect(last(c.states)).toBe('connecting');
  });

  it('E104 a heartbeat restarts the 25 s clock (20 s + 24 s is live, 20 s + 26 s is down)', async () => {
    const c = setup();
    const ctl = await goLive(c);
    await c.clock.advance(20_000);
    ctl.send(beat(1));
    await flush();
    await c.clock.advance(24_000);
    expect(last(c.states)).toBe('live');
    await c.clock.advance(1_500);
    expect(last(c.states)).toBe('down');
  });

  it('E104 a job event is also a sign of life; a dropped (bad) frame is not', async () => {
    const c = setup();
    const ctl = await goLive(c);
    await c.clock.advance(20_000);
    ctl.send(jobFrame({ status: 'running', step: 'read' }));
    await flush();
    await c.clock.advance(24_000);
    expect(last(c.states)).toBe('live');
    ctl.send('event: heartbeat\ndata: {"t":"bad"}\n\n' + frame('weird', {}));
    await flush();
    await c.clock.advance(1_500);
    expect(last(c.states)).toBe('down');
  });

  it('E104 after a watchdog timeout the next connection works like the first (live again on hello, the clock runs again)', async () => {
    const c = setup();
    await goLive(c);
    await c.clock.advance(25_500);
    await c.clock.advance(1_000);
    const ctl2 = c.net.calls[1]!.reply(200);
    ctl2.send(HELLO);
    await flush();
    expect(last(c.states)).toBe('live');
    await c.clock.advance(25_500);
    expect(last(c.states)).toBe('down');
  });
});

describe('reconnect with backoff (E103, E104)', () => {
  it('E103 network failures: the waits are exactly 1, 2, 4, 8, 15, 15 s (never earlier, never a hammering loop); the state goes down -> connecting each time', async () => {
    const c = setup();
    await flush();
    const delays = [1000, 2000, 4000, 8000, 15000, 15000, 15000];
    for (let i = 0; i < delays.length; i++) {
      c.net.calls[i]!.fail();
      await flush();
      expect(last(c.states), `after failure ${i}`).toBe('down');
      await c.clock.advance(delays[i]! - 1);
      expect(c.net.calls, `before ${delays[i]} ms`).toHaveLength(i + 1);
      await c.clock.advance(1);
      expect(c.net.calls, `at ${delays[i]} ms`).toHaveLength(i + 2);
      expect(last(c.states)).toBe('connecting');
    }
    expect(c.problems).toEqual([]); // plain network trouble is not a "problem" for the user to read
  });

  it('E103 a 500 or 503 answer is treated like a network failure (down, same backoff)', async () => {
    const c = setup();
    await flush();
    c.net.calls[0]!.reply(500, '{"error":{"code":"server.error","args":[]}}');
    await flush();
    expect(last(c.states)).toBe('down');
    await c.clock.advance(999);
    expect(c.net.calls).toHaveLength(1);
    await c.clock.advance(1);
    c.net.calls[1]!.reply(503, 'busy');
    await flush();
    await c.clock.advance(1999);
    expect(c.net.calls).toHaveLength(2);
    await c.clock.advance(1);
    expect(c.net.calls).toHaveLength(3);
  });

  it('E103 a stream that ends or errors after being live is `down` and comes back after 1 s (the backoff restarts after a good connection)', async () => {
    const c = setup();
    await flush();
    c.net.calls[0]!.fail();
    await flush();
    await c.clock.advance(1000);
    c.net.calls[1]!.fail();
    await flush();
    await c.clock.advance(2000); // third attempt, after the 2 s wait
    expect(c.net.calls).toHaveLength(3);
    const ctl = c.net.calls[2]!.reply(200);
    ctl.send(HELLO);
    await flush();
    expect(last(c.states)).toBe('live');
    ctl.error();
    await flush();
    expect(last(c.states)).toBe('down');
    await c.clock.advance(999);
    expect(c.net.calls).toHaveLength(3);
    await c.clock.advance(1);
    expect(c.net.calls).toHaveLength(4);
    c.net.calls[3]!.fail();
    await flush();
    await c.clock.advance(1999); // the failure after that one is again 2 s (1 s then 2 s)
    expect(c.net.calls).toHaveLength(4);
  });

  it('E104 states over a whole life: connecting, live, down, connecting, live', async () => {
    const c = setup();
    const ctl = await goLive(c);
    ctl.end();
    await flush();
    await c.clock.advance(1000);
    await goLive(c, 1);
    expect(c.states).toEqual(['connecting', 'live', 'down', 'connecting', 'live']);
  });

  it('E102 a reconnect that gets 401 (the server restarted with a new token): onProblem(auth.required) ONCE, state down, and never another request', async () => {
    const c = setup();
    const ctl = await goLive(c);
    ctl.end();
    await flush();
    await c.clock.advance(1000);
    c.net.calls[1]!.reply(401, '{"error":{"code":"auth.required","args":[]}}');
    await flush();
    expect(c.problems).toEqual([{ code: 'auth.required', status: 401 }]);
    expect(last(c.states)).toBe('down');
    await c.clock.advance(10 * 60_000);
    expect(c.net.calls).toHaveLength(2);
    expect(c.clock.pending).toBe(0);
    expect(c.problems).toHaveLength(1);
  });

  it('E102 a 401 on the very first request is the same (and an HTML or empty 401 body too)', async () => {
    for (const body of ['', '<html>no</html>']) {
      const c = setup();
      await flush();
      c.net.calls[0]!.reply(401, body);
      await flush();
      expect(c.problems).toEqual([{ code: 'auth.required', status: 401 }]);
      await c.clock.advance(60_000);
      expect(c.net.calls).toHaveLength(1);
    }
  });

  it('E104 the 5th client gets 429: onProblem(sse.full) once, down, then ONE retry every 15 s (no hammering), and still reported once', async () => {
    const c = setup();
    await flush();
    c.net.calls[0]!.reply(429, '{"error":{"code":"sse.full","args":[]}}');
    await flush();
    expect(c.problems).toEqual([{ code: 'sse.full', status: 429 }]);
    expect(last(c.states)).toBe('down');
    await c.clock.advance(14_999);
    expect(c.net.calls).toHaveLength(1);
    await c.clock.advance(1);
    expect(c.net.calls).toHaveLength(2);
    c.net.calls[1]!.reply(429, '{"error":{"code":"sse.full","args":[]}}');
    await flush();
    expect(c.problems).toHaveLength(1);
    await c.clock.advance(14_999);
    expect(c.net.calls).toHaveLength(2);
    await c.clock.advance(1);
    expect(c.net.calls).toHaveLength(3);
    const ctl = c.net.calls[2]!.reply(200); // a slot is free now
    ctl.send(HELLO);
    await flush();
    expect(last(c.states)).toBe('live');
  });
});

describe('close()', () => {
  it('E104 close() aborts the request, stops the clock and the timers, and no callback runs afterwards', async () => {
    const c = setup();
    const ctl = await goLive(c);
    const seenStates = c.states.length;
    const seenEvents = c.events.length;
    c.handle.close();
    expect(c.net.calls[0]?.signal?.aborted).toBe(true);
    expect(c.clock.pending).toBe(0);
    ctl.send(beat(1));
    await flush();
    await c.clock.advance(120_000);
    expect(c.states.length).toBe(seenStates);
    expect(c.events.length).toBe(seenEvents);
    expect(c.net.calls).toHaveLength(1);
  });

  it('E104 close() while waiting to reconnect cancels the wait', async () => {
    const c = setup();
    await flush();
    c.net.calls[0]!.fail();
    await flush();
    expect(c.clock.pending).toBeGreaterThan(0);
    c.handle.close();
    expect(c.clock.pending).toBe(0);
    await c.clock.advance(60_000);
    expect(c.net.calls).toHaveLength(1);
  });

  it('E104 close() before the answer arrives: the late answer is ignored and the stream is not read', async () => {
    const c = setup();
    await flush();
    const call = c.net.calls[0]!;
    c.handle.close();
    expect(call.signal?.aborted).toBe(true);
    const states = c.states.length;
    call.reply(200).send(HELLO);
    await flush();
    expect(c.states.length).toBe(states);
    expect(c.events).toEqual([]);
  });

  it('E104 close() twice is fine', () => {
    const c = setup();
    c.handle.close();
    expect(() => c.handle.close()).not.toThrow();
  });
});

describe('E118: can this browser stream?', () => {
  it('E118 `streamingSupported` is true only when fetch, ReadableStream and TextDecoder all exist', () => {
    const all = { fetch: () => 1, ReadableStream: class {}, TextDecoder: class {} };
    expect(streamingSupported(all)).toBe(true);
    expect(streamingSupported({ ...all, fetch: undefined })).toBe(false);
    expect(streamingSupported({ ...all, ReadableStream: undefined })).toBe(false);
    expect(streamingSupported({ ...all, TextDecoder: undefined })).toBe(false);
    expect(streamingSupported({ fetch: 'no', ReadableStream: 1, TextDecoder: 1 } as any)).toBe(false); // existing is not enough: it must be a function
    expect(streamingSupported({})).toBe(false);
  });

  it('E118 the default environment is the real one (Node 22 has all three)', () => {
    expect(streamingSupported()).toBe(true);
  });
});
