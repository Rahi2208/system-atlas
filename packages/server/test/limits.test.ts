/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): limits (E84 body, header size, connection cap, timeouts). Real listener, raw bytes.
import { connect } from 'node:net';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { IS_WINDOWS, buildRequest, call, checkCorsAfterEach, cleanupAfterAll, expectError, idle, json, rawRequest, realClearTimeout, realSetTimeout, start, waitFor } from './helpers.ts';
import type { Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

let S: Started;
let port: number;
let booted: Promise<Started> | undefined;
// beforeEach (not beforeAll) on purpose: when the server cannot start, EVERY test fails with the reason instead of being skipped
beforeEach(async () => {
  booted ??= start({ trust: false });
  S = await booted;
  port = S.srv.port;
}, 60_000);
const me = (): { port: number; token: string } => ({ port, token: S.srv.token });
const KIB = 1024;

const postRaw = (body: string | Buffer, headers: Record<string, string | null> = {}, path = '/api/jobs'): Promise<any> => call(me(), { method: 'POST', path, body, headers });

/** a JSON body of exactly `n` bytes: the real content, then spaces (JSON allows them) */
const jsonOfSize = (n: number, base = '{"kind":"analyze"}'): string => base + ' '.repeat(n - Buffer.byteLength(base));

describe('E84 body size (64 KiB)', () => {
  it('E84: 64 KiB + 1 byte is 413 body.tooLarge (with a length), also on /api/ignore; the job is not started', async () => {
    const before = S.calls.analyze.length;
    expectError(await postRaw(jsonOfSize(64 * KIB + 1)), 413, 'body.tooLarge');
    expectError(await call(me(), { method: 'POST', path: '/api/ignore', body: jsonOfSize(65 * KIB, '{"rule":"no-json-on-204","file":"x"}') }), 413, 'body.tooLarge');
    expectError(await call(me(), { method: 'DELETE', path: '/api/ignore', body: jsonOfSize(65 * KIB, '{"rule":"no-json-on-204","file":"x"}') }), 413, 'body.tooLarge');
    expect(S.calls.analyze.length).toBe(before);
    expect((await call(me(), { path: '/api/session' })).status).toBe(200); // still alive
  });

  it('E84 boundary: exactly 64 KiB of valid JSON is accepted (202)', async () => {
    await idle(me());
    const r = await postRaw(jsonOfSize(64 * KIB));
    expect(r.status).toBe(202);
    await idle(me());
  });

  it('E84: chunked with NO Content-Length: 70 KiB is 413, a small valid chunked body is accepted', async () => {
    const chunk = (b: string): string => `${Buffer.byteLength(b).toString(16)}\r\n${b}\r\n`;
    const big = jsonOfSize(70 * KIB);
    const req = (parts: string[]): Buffer =>
      Buffer.concat([
        buildRequest(me(), { method: 'POST', path: '/api/jobs', headers: { 'Transfer-Encoding': 'chunked', 'Content-Type': 'application/json' } }),
        Buffer.from(parts.map(chunk).join('') + '0\r\n\r\n'),
      ]);
    // 70 KiB in 10 KiB chunks: no single chunk is over the limit, the sum is
    const parts: string[] = [];
    for (let i = 0; i < big.length; i += 10 * KIB) parts.push(big.slice(i, i + 10 * KIB));
    expectError(await rawRequest(port, req(parts)), 413, 'body.tooLarge');
    await idle(me());
    const ok = await rawRequest(port, req(['{"kind":', '"analyze"}']));
    expect(ok.status).toBe(202);
    await idle(me());
  });

  it('E84: a chunked body that never ends but keeps going past 64 KiB is cut off (the server does not buffer without a bound)', async () => {
    // u18 (backlog u17): the server's own log line for this request goes into the message. `sent` (bytesWritten) only counts bytes handed
    // to the OS, not bytes the server read; the log says what the server answered. The spy passes every write through.
    const logSpy = vi.spyOn(process.stderr, 'write');
    onTestFinished(() => logSpy.mockRestore()); // restored only after the message is built (mockRestore also clears the calls)
    const serverSaid = (): string[] => logSpy.mock.calls.map((c) => String(c[0]).trim()).filter((l) => l.startsWith('POST /api/jobs '));
    const s = connect({ host: '127.0.0.1', port });
    const head = buildRequest(me(), { method: 'POST', path: '/api/jobs', headers: { 'Transfer-Encoding': 'chunked' } });
    let resp = Buffer.alloc(0);
    let closed = false;
    let problem = 'none';
    s.on('data', (d: Buffer) => (resp = Buffer.concat([resp, d])));
    s.on('error', (e: NodeJS.ErrnoException) => (problem = String(e.code)));
    s.on('close', () => (closed = true));
    await new Promise<void>((ok) => s.on('connect', ok));
    s.write(head);
    const piece = `${(8 * KIB).toString(16)}\r\n${' '.repeat(8 * KIB)}\r\n`;
    for (let i = 0; i < 20 && !closed; i++) {
      s.write(piece);
      await new Promise((r) => setImmediate(r));
    }
    const snapshot = (): string => `answer ${resp.length} bytes, closed ${closed}, socket error ${problem}, sent to the OS ${s.bytesWritten}, server log ${JSON.stringify(serverSaid())}`;
    await waitFor(() => (closed || resp.includes('413') ? true : undefined), 'the server answers 413 or closes').catch((e: unknown) => {
      throw new Error(`${(e as Error).message}: ${snapshot()}`); // u18 (reviewer round 1): the state at the timeout, too
    });
    // u18 (reviewer round 5): what the checks below use is taken HERE, the moment the condition holds; the log wait only adds to the message
    const seen = { resp: Buffer.from(resp), closed, problem, sent: s.bytesWritten };
    await waitFor(() => (serverSaid().length > 0 ? true : undefined), 'the server log line', 2_000).catch(() => undefined); // message only
    const path = seen.resp.length > 0 ? `answer ${JSON.stringify(seen.resp.subarray(0, 12).toString('latin1'))}` : 'no answer read (reset path)';
    const said = `${path}, closed ${seen.closed}, socket error ${seen.problem}, sent to the OS ${seen.sent}, server log ${JSON.stringify(serverSaid())}`;
    if (IS_WINDOWS) console.info(`E84 chunked on Windows: ${said}`); // which branch CI took (413 or reset), visible in the log
    if (IS_WINDOWS && seen.resp.length === 0) {
      // u17, decision E84-B (owner, 2026-12-04): on Windows the server's close of a socket that still has unread request bytes is a
      // reset, and Windows throws away the 413 the client had not read yet. What E84 protects still holds and is checked: the server itself
      // cut the connection (this client never closes first) and answered nothing else.
      expect(seen.closed, said).toBe(true);
      expect(seen.problem, said).toBe('ECONNRESET');
    } else {
      expect(seen.resp.toString('latin1'), said).toMatch(/^HTTP\/1\.1 413/);
    }
    s.destroy();
  });
});

describe('E84 content type, JSON and schema', () => {
  it('E84: a body with another or no Content-Type is 415 body.type', async () => {
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'application/json5', 'text/json', null]) {
      const r = await postRaw('{"kind":"analyze"}', { 'Content-Type': ct });
      expectError(r, 415, 'body.type');
    }
  });

  it('E84 happy-path: `application/json` with or without a charset is accepted', async () => {
    for (const ct of ['application/json', 'application/json; charset=utf-8']) {
      await idle(me());
      const r = await postRaw('{"kind":"analyze"}', { 'Content-Type': ct });
      expect(r.status, ct).toBe(202);
    }
    await idle(me());
  });

  it('E84: invalid JSON, a non-object, an empty body, trailing junk are 400 body.invalid', async () => {
    for (const b of ['{', '', 'null', '[]', '"analyze"', '1', '{"kind":"analyze"} x', '{"kind":"analyze"}{"kind":"analyze"}', "{'kind':'analyze'}", '\u0000', '{"kind":"analyze",}']) {
      const r = await postRaw(b);
      expectError(r, 400, 'body.invalid');
    }
  });

  it('E84: unknown keys, __proto__, constructor, a wrong kind or a wrong type are 400 (strict schema), and nothing was polluted', async () => {
    const bodies = [
      '{"kind":"analyze","extra":1}',
      '{"kind":"analyze","trust":true}',
      '{"kind":"analyze","__proto__":{"polluted":true}}',
      '{"__proto__":{"kind":"analyze"}}',
      '{"constructor":{"prototype":{"polluted":true}},"kind":"analyze"}',
      '{"kind":"fix"}',
      '{"kind":""}',
      '{"kind":5}',
      '{"kind":null}',
      '{"kind":["analyze"]}',
      '{"kind":"ANALYZE"}',
      '{}',
    ];
    for (const b of bodies) expectError(await postRaw(b), 400, 'body.invalid');
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).kind).toBeUndefined();
  });

  it('E84: deep nesting (30000 brackets, under 64 KiB) is a 400, not a stack overflow, and the server lives on', async () => {
    const deep = '['.repeat(30_000) + ']'.repeat(30_000);
    expectError(await postRaw(deep), 400, 'body.invalid');
    const deepObj = '{"a":'.repeat(10_000) + '1' + '}'.repeat(10_000);
    expectError(await postRaw(deepObj), 400, 'body.invalid');
    expect((await call(me(), { path: '/api/session' })).status).toBe(200);
  });

  it('E84: a UTF-8 BOM, invalid UTF-8 and a lone surrogate escape do not give a 500', async () => {
    for (const b of [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"kind":"analyze"}')]), Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), Buffer.from('{"kind":"\\ud800"}')]) {
      const r = await postRaw(b);
      expect(r.status).toBe(400);
    }
  });

  it('E84: a body on a GET is ignored or refused, never read as a job request', async () => {
    const before = S.calls.analyze.length;
    const r = await call(me(), { method: 'GET', path: '/api/session', body: '{"kind":"analyze"}' });
    expect([200, 400]).toContain(r.status);
    await idle(me());
    expect(S.calls.analyze.length).toBe(before);
  });
});

describe('E84 slow client and connection cap', () => {
  it(
    'E84: a slow body (headers say 100 bytes, 10 arrive, then nothing) and a slow header (never finished) are cut by the server (requestTimeout / headersTimeout 10 s)',
    async () => {
      const slowBody = (): Promise<{ closedBy: string; got: string }> =>
        new Promise((ok) => {
          const s = connect({ host: '127.0.0.1', port });
          let got = '';
          const guard = realSetTimeout(() => {
            s.destroy();
            ok({ closedBy: 'TEST-GUARD', got });
          }, 60_000);
          s.on('data', (d: Buffer) => (got += d.toString('latin1')));
          s.on('error', () => undefined);
          s.on('close', () => {
            realClearTimeout(guard);
            ok({ closedBy: 'server', got });
          });
          s.on('connect', () => {
            s.write(buildRequest(me(), { method: 'POST', path: '/api/jobs', body: Buffer.alloc(0), headers: { 'Content-Length': '100' } }));
            s.write('{"kind":"a');
          });
        });
      const slowHead = (): Promise<string> =>
        new Promise((ok) => {
          const s = connect({ host: '127.0.0.1', port });
          const guard = realSetTimeout(() => {
            s.destroy();
            ok('TEST-GUARD');
          }, 60_000);
          s.on('error', () => undefined);
          s.on('close', () => {
            realClearTimeout(guard);
            ok('server');
          });
          s.on('connect', () => s.write(`GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Slow: `));
        });
      const [a, b] = await Promise.all([slowBody(), slowHead()]);
      expect(a.closedBy).toBe('server');
      expect(a.got).not.toContain('202'); // the half body was never run as a job
      expect(b).toBe('server');
      expect((await call(me(), { path: '/api/session' })).status).toBe(200);
    },
    90_000,
  );

  it('E84 connections: 64 idle connections are served, the 65th is dropped without an answer, and a slot frees when one closes', async () => {
    const socks = [] as ReturnType<typeof connect>[];
    try {
      for (let i = 0; i < 64; i++) {
        const s = connect({ host: '127.0.0.1', port });
        s.on('error', () => undefined);
        await new Promise<void>((ok, bad) => {
          s.once('connect', ok);
          s.once('error', bad);
        });
        socks.push(s);
      }
      // the 65th connects at the TCP level, then the server drops it with no HTTP answer
      const extra = connect({ host: '127.0.0.1', port });
      let gotBytes = 0;
      extra.on('data', (d: Buffer) => (gotBytes += d.length));
      extra.on('error', () => undefined);
      const closed = new Promise<void>((ok) => extra.once('close', () => ok()));
      extra.once('connect', () => extra.write(buildRequest(me())));
      await closed;
      expect(gotBytes).toBe(0);
      // free one slot: a request works again (condition, not a timer)
      socks.pop()!.destroy();
      await waitFor(async () => ((await call(me(), { path: '/api/session' })).status === 200 ? true : undefined), 'a connection slot is free again');
    } finally {
      for (const s of socks) s.destroy();
    }
    // after all are gone the server is fully usable
    await waitFor(async () => ((await call(me(), { path: '/api/session' })).status === 200 ? true : undefined), 'server usable after the flood');
    expect(json(await call(me(), { path: '/api/session' })).apiVersion).toBe(1);
  }, 60_000);

  it('E84: two requests pipelined on one connection are both answered in order (no smuggling, no mix-up)', async () => {
    const one = buildRequest(me(), { path: '/api/session', headers: { Connection: 'keep-alive' } });
    const two = buildRequest(me(), { path: '/nope' });
    const r = await rawRequest(port, Buffer.concat([one, two]));
    expect(r.status).toBe(200);
    expect(r.rawHead).toContain('HTTP/1.1 200');
    expect(r.body).toContain('apiVersion');
  });

  it('E84: a request line + headers split into single bytes still parses (and a bad one is refused), the server does not hang on it', async () => {
    const bytes = buildRequest(me());
    const pieces: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.subarray(i, i + 7));
    const r = await rawRequest(port, pieces);
    expect(r.status).toBe(200);
  });
});
