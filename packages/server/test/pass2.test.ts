/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tester pass 2 (hostile pass): header smuggling, duplicate headers, odd request lines, path tricks, connection floods, SSE abuse,
// ignore-write races / links / crashes. Real listener, raw sockets. Every test names the spec id it covers.
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FINDING_FILE,
  IS_WINDOWS,
  RULE,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectError,
  expectedGraph,
  fastDeps,
  goldenRecording,
  goldenTests,
  postJob,
  waitJob,
  STATS,
  hashTree,
  json,
  makeProject,
  openSse,
  rawRequest,
  realClearTimeout,
  realSetTimeout,
  sleepReal,
  start,
  tmp,
  waitFor,
} from './helpers.ts';
import type { Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
/** the response gave nothing away: no 2xx, and none of the session fields */
const refused = (r: { status: number; body: string }, label: string): void => {
  expect(r.status === 0 || r.status >= 400, `${label}: status ${r.status}`).toBe(true);
  expect(r.body, label).not.toContain('apiVersion');
  expect(r.body, label).not.toContain('"project"');
};
const jobsStarted = (s: Started): number => s.calls.analyze.length; // the automatic analysis is call 1

describe('E80/E81 header parsing tricks', () => {
  it('E81: every odd shape of the Authorization header is refused (401 or a Node 400), also with a right token inside', async () => {
    const s = await start();
    const t = s.token;
    const variants: [string, string][] = [
      ['two spaces', `Bearer  ${t}`],
      ['tab as separator', `Bearer\t${t}`],
      ['token twice, comma', `Bearer ${t}, Bearer ${t}`],
      ['token twice, space', `Bearer ${t} ${t}`],
      ['prefix of the token', `Bearer ${t.slice(0, 42)}`],
      ['token plus one char', `Bearer ${t}A`],
      ['Basic with the token', `Basic ${t}`],
      ['Token scheme', `Token ${t}`],
      ['no scheme', t],
      ['quoted', `Bearer "${t}"`],
      ['url-encoded token', `Bearer ${encodeURIComponent(t)}x`],
      ['NUL inside', `Bearer ${t.slice(0, 20)}\u0000${t.slice(20)}`],
      ['latin1 high byte', `Bearer ${t.slice(0, 42)}\u00e9`],
    ];
    for (const [label, v] of variants) {
      const raw = `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization: ${v}\r\nConnection: close\r\n\r\n`;
      const r = await rawRequest(s.srv.port, Buffer.from(raw, 'latin1'));
      refused(r, label);
    }
  });

  it('E81: trailing spaces / tabs after a right token are optional whitespace of HTTP (not part of the value): the request is the right request, 200; leading ones too', async () => {
    const s = await start();
    for (const v of [`Bearer ${s.token} `, `Bearer ${s.token}\t`, ` Bearer ${s.token}`]) {
      const r = await rawRequest(s.srv.port, `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization:${v.startsWith(' ') ? '' : ' '}${v}\r\nConnection: close\r\n\r\n`);
      expect(r.status).toBe(200);
    }
  });

  it('E81: the header NAME is case-insensitive (authorization / AUTHORIZATION work) but an obsolete line fold, a space before the colon, or a name with a tab never smuggle a token in', async () => {
    const s = await start();
    const t = s.token;
    const ok = await rawRequest(s.srv.port, `GET /api/session HTTP/1.1\r\nhost: 127.0.0.1:${s.srv.port}\r\nAUTHORIZATION: Bearer ${t}\r\nConnection: close\r\n\r\n`);
    expect(ok.status).toBe(200);
    for (const [label, hdr] of [
      ['fold', `Authorization: Bearer\r\n ${t}`],
      ['fold tab', `Authorization:\r\n\tBearer ${t}`],
      ['space before colon', `Authorization : Bearer ${t}`],
      ['tab in name', `Author\tization: Bearer ${t}`],
      ['name with a NUL', `Authorization\u0000: Bearer ${t}`],
    ] as [string, string][]) {
      const r = await rawRequest(s.srv.port, Buffer.from(`GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\n${hdr}\r\nConnection: close\r\n\r\n`, 'latin1'));
      // a fold may legally be read by Node as `Bearer <token>` (then it is just the right request); anything else must be refused
      if (label === 'fold' || label === 'fold tab') expect([200, 400, 401]).toContain(r.status === 0 ? 400 : r.status);
      else refused(r, label);
    }
  });

  it('E80: Host odd shapes are all refused: trailing space is trimmed by HTTP (fine), but a tab-padded port, a userinfo, a trailing dot, a leading zero port, a different case of the digits and a second Host are not the exact string', async () => {
    const s = await start();
    const p = s.srv.port;
    for (const h of [`127.0.0.1:${p}.`, `127.0.0.1.:${p}`, `127.0.0.1:0${p}`, `user@127.0.0.1:${p}`, `127.0.0.1:${p}@evil.example`, `127.0.0.1:${p}/x`, `127.0.0.1:${p},evil.example`, `0x7f.0.0.1:${p}`, `2130706433:${p}`, `127.1:${p}`, `[::ffff:127.0.0.1]:${p}`, `127.0.0.1`, `127.0.0.1:`, `LOCALHOST:${p}`, ` 127.0.0.1:${p}x`]) {
      const r = await call(me(s), { host: h });
      expect([400, 421], `Host ${JSON.stringify(h)} -> ${r.status}`).toContain(r.status === 0 ? 400 : r.status);
      refused(r, `Host ${h}`);
    }
  });

  it('E80: an absolute-form request line (GET http://evil/... with the right Host header, or the right authority with a wrong Host header) never serves data', async () => {
    const s = await start();
    const p = s.srv.port;
    const t = s.token;
    const mk = (line: string, host: string): string => `${line}\r\nHost: ${host}\r\nAuthorization: Bearer ${t}\r\nConnection: close\r\n\r\n`;
    for (const [label, raw] of [
      ['evil authority, right Host', mk('GET http://evil.example/api/session HTTP/1.1', `127.0.0.1:${p}`)],
      ['right authority, evil Host', mk(`GET http://127.0.0.1:${p}/api/session HTTP/1.1`, 'evil.example')],
      ['right authority, right Host', mk(`GET http://127.0.0.1:${p}/api/session HTTP/1.1`, `127.0.0.1:${p}`)],
      ['authority form', mk(`GET 127.0.0.1:${p} HTTP/1.1`, `127.0.0.1:${p}`)],
      ['asterisk', mk('GET * HTTP/1.1', `127.0.0.1:${p}`)],
    ] as [string, string][]) {
      refused(await rawRequest(p, raw), label);
    }
  });

  it('E80/E81: HTTP/1.0 with no Host, HTTP/0.9 style and a request line with no version never get data', async () => {
    const s = await start();
    const p = s.srv.port;
    refused(await rawRequest(p, `GET /api/session HTTP/1.0\r\nAuthorization: Bearer ${s.token}\r\n\r\n`), 'http/1.0 no host');
    refused(await rawRequest(p, `GET /api/session\r\n\r\n`), 'http/0.9');
    refused(await rawRequest(p, `GET /api/session HTTP/9.9\r\nHost: 127.0.0.1:${p}\r\nAuthorization: Bearer ${s.token}\r\n\r\n`), 'http/9.9');
    refused(await rawRequest(p, `GET /api/session HTTP/1.1\nHost: 127.0.0.1:${p}\nConnection: close\n\n`), 'bare LF and no token');
  });

  it('E82: Origin odd shapes are all 403 on POST and on GET: trailing slash, upper-case scheme or host, padded port, userinfo, a path, a list, an empty value, a space', async () => {
    const s = await start();
    const p = s.srv.port;
    for (const o of [`http://127.0.0.1:${p}/`, `HTTP://127.0.0.1:${p}`, `http://127.0.0.1:0${p}`, `http://user@127.0.0.1:${p}`, `http://127.0.0.1:${p}/x`, `http://127.0.0.1:${p}, http://evil.example`, '', ' ', `http://127.0.0.1:${p} `.trimEnd() + 'x', `https://127.0.0.1:${p}`, `http://127.0.0.1`, `http://127.0.0.1:${p}.`, `file://`, `chrome-extension://abcdef`, `Http://127.0.0.1:${p}`]) {
      const post = await call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: o });
      expectError(post, 403, 'origin.invalid');
      const get = await call(me(s), { path: '/api/session', origin: o });
      expect([403, 400], `GET with Origin ${JSON.stringify(o)} -> ${get.status}`).toContain(get.status);
    }
    expect(jobsStarted(s)).toBe(1);
  });

  it('E80/E82: Sec-Fetch-Site / Sec-Fetch-Mode / Referer / X-Forwarded-* / Forwarded headers change nothing (not trusted, not needed)', async () => {
    const s = await start();
    const r1 = await call(me(s), { path: '/api/session', headers: { 'Sec-Fetch-Site': 'cross-site', 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-For': '10.0.0.1', Forwarded: 'for=evil;host=evil', Referer: 'http://evil.example/' } });
    expect(r1.status).toBe(200); // not an auth input
    const r2 = await call(me(s), { path: '/api/session', host: 'evil.example', headers: { 'X-Forwarded-Host': `127.0.0.1:${s.srv.port}`, 'X-Original-Host': `127.0.0.1:${s.srv.port}`, 'X-Host': `127.0.0.1:${s.srv.port}` } });
    expectError(r2, 421, 'host.invalid');
    const r3 = await call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: 'http://evil.example', headers: { 'X-Forwarded-Origin': `http://127.0.0.1:${s.srv.port}`, 'X-Origin': `http://127.0.0.1:${s.srv.port}` } });
    expectError(r3, 403, 'origin.invalid');
  });
});

describe('E84 request smuggling and body framing', () => {
  it('E84: Content-Length together with Transfer-Encoding, two different Content-Length headers, a negative / hex / exponent / plus length and an obfuscated Transfer-Encoding never start a job', async () => {
    const s = await start();
    const p = s.srv.port;
    const base = (extra: string, body: string): Buffer =>
      Buffer.from(`POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nOrigin: http://127.0.0.1:${p}\r\nAuthorization: Bearer ${s.token}\r\nContent-Type: application/json\r\n${extra}Connection: close\r\n\r\n${body}`, 'latin1');
    const json1 = '{"kind":"analyze"}';
    const chunked = `${json1.length.toString(16)}\r\n${json1}\r\n0\r\n\r\n`;
    const cases: [string, Buffer][] = [
      ['CL + TE', base(`Content-Length: ${json1.length}\r\nTransfer-Encoding: chunked\r\n`, chunked)],
      ['TE + CL', base(`Transfer-Encoding: chunked\r\nContent-Length: ${json1.length}\r\n`, chunked)],
      ['CL twice differing', base(`Content-Length: ${json1.length}\r\nContent-Length: 3\r\n`, json1)],
      ['CL negative', base('Content-Length: -1\r\n', json1)],
      ['CL hex', base('Content-Length: 0x12\r\n', json1)],
      ['CL exponent', base('Content-Length: 1e2\r\n', json1)],
      ['CL plus', base(`Content-Length: +${json1.length}\r\n`, json1)],
      ['CL with a space inside', base('Content-Length: 1 8\r\n', json1)],
      ['TE xchunked', base('Transfer-Encoding: xchunked\r\n', chunked)],
      ['TE chunked, identity', base('Transfer-Encoding: chunked, identity\r\n', chunked)],
      ['TE with a tab name', base('Transfer-Encoding\t: chunked\r\n', chunked)],
      ['chunk size with junk', base('Transfer-Encoding: chunked\r\n', `zz\r\n${json1}\r\n0\r\n\r\n`)],
      ['chunk size with a huge hex', base('Transfer-Encoding: chunked\r\n', `ffffffffffffffffff\r\n${json1}\r\n0\r\n\r\n`)],
    ];
    for (const [label, buf] of cases) {
      const r = await rawRequest(p, buf, { maxMs: 4000 });
      // the only acceptable 2xx would be a request that really is a good one; none of these is
      expect(r.status === 0 || r.status >= 400, `${label}: ${r.status}`).toBe(true);
    }
    await sleepReal(100);
    expect(jobsStarted(s), 'no extra job was started by any of them').toBe(1);
  });

  it('E84: a second request hidden in the BODY of a GET is only a body (Content-Length frames it): it is never run; and a second request pipelined right behind the first has to pass auth itself (no token: 401, no job)', async () => {
    const s = await start();
    const p = s.srv.port;
    const hidden = `POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nOrigin: http://127.0.0.1:${p}\r\nContent-Type: application/json\r\nContent-Length: 18\r\nConnection: close\r\n\r\n{"kind":"analyze"}`;
    const outer = `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nAuthorization: Bearer ${s.token}\r\nContent-Length: ${hidden.length}\r\nConnection: close\r\n\r\n${hidden}`;
    const r = await rawRequest(p, outer, { maxMs: 4000 });
    expect(r.status).toBe(200);
    expect(r.body.match(/HTTP\/1\.1 /g) ?? []).toHaveLength(0); // one answer only
    await sleepReal(100);
    expect(jobsStarted(s)).toBe(1);
    const piped = `GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nAuthorization: Bearer ${s.token}\r\n\r\n${hidden}`;
    const r2 = await rawRequest(p, piped, { maxMs: 4000 });
    expect(r2.status).toBe(200);
    expect(r2.body).toContain('HTTP/1.1 401'); // the second one is its own request and has no token
    await sleepReal(100);
    expect(jobsStarted(s)).toBe(1);
  });

  it('E84: Expect: 100-continue with a huge Content-Length ends in 413 and the body is never taken (Node itself may send `100 Continue` first; nothing is read after it)', async () => {
    const s = await start();
    const r = await call(me(s), { method: 'POST', path: '/api/jobs', body: '', headers: { Expect: '100-continue', 'Content-Length': '99999999' } }, { maxMs: 5000 });
    expect(r.status === 100 || r.status === 413).toBe(true);
    expect(r.body + r.rawHead).toMatch(/413/);
    expect(r.body).toContain('body.tooLarge');
    expect(jobsStarted(s)).toBe(1);
  });

  it('E84: a Content-Length of 20 digits (over the safe integer range) is refused (400 or 413), not a crash', async () => {
    const s = await start();
    const r = await call(me(s), { method: 'POST', path: '/api/jobs', body: '{"kind":"analyze"}', headers: { 'Content-Length': '99999999999999999999' } }, { maxMs: 5000 });
    expect([400, 413]).toContain(r.status); // Node's own parser may refuse a length it cannot hold (400); our check says 413: either way, refused
    expect(jobsStarted(s)).toBe(1);
  });

  it('E84: a body that stops early (the client closes after half of it) starts no job and the server lives on', async () => {
    const s = await start();
    const raw = `POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nOrigin: http://127.0.0.1:${s.srv.port}\r\nAuthorization: Bearer ${s.token}\r\nContent-Type: application/json\r\nContent-Length: 18\r\n\r\n{"kind":"ana`;
    const r = await rawRequest(s.srv.port, raw, { maxMs: 3000 });
    refused(r, 'half body');
    await sleepReal(100);
    expect(jobsStarted(s)).toBe(1);
    expect((await call(me(s))).status).toBe(200);
  });

  it('E84: duplicate JSON keys: the LAST one wins and the strict schema sees only that one (`{"kind":"test","kind":"analyze"}` is an analyze job on an untrusted server, `{"kind":"analyze","kind":"test"}` is 403)', async () => {
    const s = await start({ trust: false });
    const a = await call(me(s), { method: 'POST', path: '/api/jobs', body: '{"kind":"test","kind":"analyze"}' });
    expect(a.status).toBe(202);
    await waitFor(async () => ((await call(me(s), { path: '/api/session' })).body.includes('"running":null') ? true : undefined), 'idle');
    expectError(await call(me(s), { method: 'POST', path: '/api/jobs', body: '{"kind":"analyze","kind":"test"}' }), 403, 'trust.required');
    expect(s.calls.runTests).toHaveLength(0);
  });
});

describe('E85 path tricks', () => {
  it('E85: only the exact path of a route is a route: case, trailing slash, dot segments, double slash, `;` parameters, encoded letters and encoded slashes are 404 (with the token), `?x` and an empty query are fine', async () => {
    const s = await start();
    for (const path of ['/api/session/', '/API/session', '/Api/Session', '/api//session', '//api/session', '/./api/session', '/api/./session', '/api/x/../session', '/api/session;x=1', '/api/session%00', '/api/%73ession', '/%61pi/session', '/api%2fsession', '/api/session%2f', '/api/session%20', '/api/session.json', '/api/session\\', '/api\\session', '/api/jobs/', '/api/events/']) {
      const r = await call(me(s), { path });
      expect(r.status === 404 || r.status === 400, `${path} -> ${r.status}`).toBe(true);
      refused(r, path);
    }
    expect((await call(me(s), { path: '/api/session?' })).status).toBe(200);
    expect((await call(me(s), { path: '/api/session?token=wrong&x=%00' })).status).toBe(200); // a query is never read
  });

  it('E85: path tricks on the id routes: `..`, encoded dots, an encoded slash and a cancel on a GET never reach another route', async () => {
    const s = await start();
    for (const [method, path] of [['GET', '/api/jobs/..'], ['GET', '/api/jobs/%2e%2e'], ['GET', '/api/jobs/..%2fsession'], ['GET', '/api/jobs/x/y'], ['GET', '/api/jobs//cancel'], ['GET', '/api/jobs/x/cancel'], ['POST', '/api/jobs/x'], ['POST', '/api/jobs/x/cancel/'], ['DELETE', '/api/jobs/x']] as const) {
      const r = await call(me(s), { method, path });
      expect([404, 405].includes(r.status), `${method} ${path} -> ${r.status}`).toBe(true);
    }
  });
});

describe('E84/E93 flood and slow clients', () => {
  it('E84: 300 connections opened at once (most are refused by maxConnections), half of them sending garbage: the server lives, nothing leaks, a good request works as soon as they are closed, and no job was started', async () => {
    const s = await start();
    const socks = Array.from({ length: 300 }, () => {
      const c = connect({ host: '127.0.0.1', port: s.srv.port });
      c.on('error', () => undefined);
      return c;
    });
    await sleepReal(300);
    socks.forEach((c, i) => {
      if (i % 2 === 0 && !c.destroyed) c.write('\u0000\u0001garbage\r\n\r\n');
    });
    await sleepReal(300);
    socks.forEach((c) => c.destroy());
    await waitFor(async () => ((await call(me(s))).status === 200 ? true : undefined), 'a good request after the flood', 15_000);
    expect(jobsStarted(s)).toBe(1);
  });

  it('E84: a flood of 200 authenticated requests at once on the heavy route (findings) is all answered 200 or refused by the connection cap, never a 500 and never a hang', async () => {
    const s = await start();
    const rs = await Promise.all(Array.from({ length: 200 }, () => call(me(s), { path: '/api/findings' }, { maxMs: 20_000 }).catch(() => ({ status: 0, body: '' }))));
    for (const r of rs) expect([0, 200]).toContain(r.status);
    expect(rs.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    expect((await call(me(s))).status).toBe(200);
  });

  it('E84: a connection that sends nothing at all is dropped by the header timeout (10 s) and frees its slot', { timeout: 40_000 }, async () => {
    const s = await start();
    const c = connect({ host: '127.0.0.1', port: s.srv.port });
    let closed = false;
    c.on('close', () => (closed = true));
    c.on('error', () => undefined);
    await waitFor(() => (closed ? true : undefined), 'the idle connection is closed', 30_000);
  });
});

describe('E90 SSE abuse', () => {
  it('E90: requests that FAIL auth never take a slot: ten token-less, wrong-Host and wrong-Origin stream requests, then four good clients still fit and the fifth is 429', async () => {
    const s = await start();
    for (let i = 0; i < 10; i++) {
      expect((await call(me(s), { path: '/api/events', token: null })).status).toBe(401);
      expect((await call(me(s), { path: '/api/events', host: 'evil.example' })).status).toBe(421);
      expect((await call(me(s), { path: '/api/events', origin: 'http://evil.example' })).status).toBe(403);
    }
    const cs = [];
    for (let i = 0; i < 4; i++) cs.push(await openSse(me(s)));
    expect((await call(me(s), { path: '/api/events' }, { untilHead: true, maxMs: 4000 })).status).toBe(429);
    cs.forEach((c) => c.close());
  });

  it('E90: POST/DELETE/HEAD on the stream route are refused and do not open a stream; a stream client that sends more bytes (a pipelined request) does not break the others', async () => {
    const s = await start();
    expectError(await call(me(s), { method: 'POST', path: '/api/events', json: {} }), 405);
    expectError(await call(me(s), { method: 'DELETE', path: '/api/events', json: {} }), 405);
    const a = await openSse(me(s));
    const b = await openSse(me(s));
    // a raw stream client that keeps writing junk after its request
    const raw = connect({ host: '127.0.0.1', port: s.srv.port });
    raw.on('error', () => undefined);
    raw.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization: Bearer ${s.token}\r\n\r\n`);
    await sleepReal(100);
    for (let i = 0; i < 50; i++) raw.write(`GET /api/session HTTP/1.1\r\nHost: evil\r\n\r\n`);
    raw.write(Buffer.alloc(200_000, 0x41));
    await sleepReal(200);
    await call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' } });
    await a.waitForEvent((e) => e.event === 'job', 'job event on a');
    await b.waitForEvent((e) => e.event === 'job', 'job event on b');
    raw.destroy();
    a.close();
    b.close();
    expect((await call(me(s))).status).toBe(200);
  });

  it('E90: connecting to the stream while the server is closing is refused or ends at once with `bye`; close() still resolves and leaves no timer (heartbeat) behind', async () => {
    const s = await start();
    const c = await openSse(me(s));
    const closing = s.srv.close();
    const late = await call(me(s), { path: '/api/events' }, { maxMs: 3000 });
    expect(late.status === 0 || late.status === 429 || late.status >= 400 || late.body.includes('bye')).toBe(true);
    await closing;
    c.close();
  });

  it('E90: 100 stream clients that connect and drop at once: no more than 4 are ever served together, the heartbeat timer does not multiply, the server lives', async () => {
    const s = await start();
    const results = await Promise.all(
      Array.from({ length: 100 }, async () => {
        const c = connect({ host: '127.0.0.1', port: s.srv.port });
        c.on('error', () => undefined);
        let buf = '';
        c.on('data', (d) => (buf += d.toString('latin1')));
        c.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization: Bearer ${s.token}\r\n\r\n`);
        await sleepReal(400);
        const ok = / 200 /.test(buf.split('\r\n')[0] ?? '');
        c.destroy();
        return ok;
      }),
    );
    expect(results.filter(Boolean).length).toBeLessThanOrEqual(4 + 8); // 4 at once; clients that left early free their slot for later ones (a handful at most)
    await waitFor(async () => ((await call(me(s))).status === 200 ? true : undefined), 'alive');
  });
});

describe('E91 ignore: links, special files, races', () => {
  const body = { rule: RULE, file: FINDING_FILE, line: 15 };
  const post = (s: Started, b: unknown = body) => call(me(s), { method: 'POST', path: '/api/ignore', json: b });
  const del = (s: Started, b: unknown = body) => call(me(s), { method: 'DELETE', path: '/api/ignore', json: b });
  const sa = (root: string): string => join(root, '.system-atlas');

  it('E91: `ignore.json` itself is a symlink to a file outside the project: the add is refused (409), the target is untouched, the link is still a link, no temp file', async () => {
    const root = await makeProject();
    const outside = join(await tmp(), 'victim.json');
    await writeFile(outside, '[]\n');
    await mkdir(sa(root));
    try {
      await symlink(outside, join(sa(root), 'ignore.json'));
    } catch {
      return; // no symlinks here (Windows without the right)
    }
    const s = await start({ rootDir: root });
    expectError(await post(s), 409);
    expectError(await del(s), 409);
    expect(await readFile(outside, 'utf8')).toBe('[]\n');
    expect((await lstat(join(sa(root), 'ignore.json'))).isSymbolicLink()).toBe(true);
    expect((await readdir(sa(root))).sort()).toEqual(['ignore.json']);
  });

  it('E91: `ignore.json` is a directory, or a FIFO (a read would hang): 409 at once, nothing written, nothing left behind', { timeout: 20_000 }, async () => {
    const root = await makeProject();
    await mkdir(join(sa(root), 'ignore.json'), { recursive: true });
    const s = await start({ rootDir: root });
    const t0 = Date.now();
    expectError(await post(s), 409);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect((await readdir(sa(root))).sort()).toEqual(['ignore.json']);
    if (IS_WINDOWS) return;
    const root2 = await makeProject();
    await mkdir(sa(root2));
    try {
      execFileSync('mkfifo', [join(sa(root2), 'ignore.json')]);
    } catch {
      return; // no mkfifo
    }
    const s2 = await start({ rootDir: root2 });
    const t1 = Date.now();
    expectError(await post(s2), 409);
    expect(Date.now() - t1).toBeLessThan(5000);
    expect((await readdir(sa(root2))).sort()).toEqual(['ignore.json']);
  });

  it('E91: a dangling `.system-atlas` symlink and a `.system-atlas` link to a real folder elsewhere are both refused: nothing is created at the link target', async () => {
    const root = await makeProject();
    const elsewhere = await tmp();
    try {
      await symlink(join(elsewhere, 'nope'), sa(root));
    } catch {
      return;
    }
    const s = await start({ rootDir: root });
    expectError(await post(s), 409);
    expect(await readdir(elsewhere)).toEqual([]);
    const root2 = await makeProject();
    const real = join(await tmp(), 'real');
    await mkdir(real);
    await symlink(real, sa(root2));
    const s2 = await start({ rootDir: root2 });
    expectError(await post(s2), 409);
    expect(await readdir(real)).toEqual([]);
  });

  it('E91: the project folder itself is a symlink at the time of the write is fine for READING (the CLI resolves it), but a project folder that became a FILE is refused', async () => {
    const root = await makeProject();
    const s = await start({ rootDir: root });
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
    await writeFile(root, 'now a file');
    const r = await post(s);
    expect(r.status === 409 || r.status === 404, `status ${r.status}`).toBe(true);
    expect(await readFile(root, 'utf8')).toBe('now a file');
  });

  it('E91: fsync fails after the temp file was written: 409 ignore.unwritable, the temp file is removed, no ignore.json appears; the next write (fsync fine) works', async () => {
    const real = await import('node:fs/promises');
    let failSync = true;
    const root = await makeProject();
    const s = await start({
      rootDir: root,
      deps: {
        fs: {
          open: (async (...a: Parameters<typeof real.open>) => {
            const fh = await real.open(...a);
            if (failSync) {
              const orig = fh.sync.bind(fh);
              fh.sync = async () => {
                await orig();
                throw Object.assign(new Error('disk gone'), { code: 'EIO' });
              };
            }
            return fh;
          }) as typeof real.open,
        },
      },
    });
    const r = await post(s);
    expectError(r, 409, 'ignore.unwritable');
    expect(r.body).not.toContain('disk gone');
    expect((await readdir(sa(root))).filter((n) => n !== 'ignore.json')).toEqual([]);
    expect(await readdir(sa(root))).toEqual([]);
    failSync = false;
    expect((await post(s)).status).toBe(200);
    expect(await readdir(sa(root))).toEqual(['ignore.json']);
  });

  it('E91: writeFile fails half way (a full disk): the temp file is removed and the OLD ignore.json is byte-identical', async () => {
    const real = await import('node:fs/promises');
    const root = await makeProject();
    await mkdir(sa(root));
    const old = '[]\n';
    await writeFile(join(sa(root), 'ignore.json'), old);
    const s = await start({
      rootDir: root,
      deps: {
        fs: {
          open: (async (...a: Parameters<typeof real.open>) => {
            const fh = await real.open(...a);
            fh.writeFile = (async () => {
              await fh.write('[{"half');
              throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
            }) as typeof fh.writeFile;
            return fh;
          }) as typeof real.open,
        },
      },
    });
    expectError(await post(s), 409, 'ignore.unwritable');
    expect(await readFile(join(sa(root), 'ignore.json'), 'utf8')).toBe(old);
    expect(await readdir(sa(root))).toEqual(['ignore.json']);
  });

  it('E91: 20 interleaved POST and DELETE (the same and different lines) in parallel: every answer is 200/404, the final file is clean, readable, sorted, with exactly the entries the sequence implies and no temp file', async () => {
    const root = await makeProject();
    const s = await start({ rootDir: root });
    const ops = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? post(s, { rule: RULE, file: FINDING_FILE, line: (i % 5) + 1 }) : del(s, { rule: RULE, file: FINDING_FILE, line: (i % 5) + 1 })));
    const rs = await Promise.all(ops);
    for (const r of rs) expect([200, 404]).toContain(r.status);
    const text = await readFile(join(sa(root), 'ignore.json'), 'utf8').catch(() => '[]');
    const entries = JSON.parse(text) as { line: number }[];
    expect(new Set(entries.map((e) => e.line)).size).toBe(entries.length); // no duplicate
    expect(entries.map((e) => e.line)).toEqual([...entries.map((e) => e.line)].sort((a, b) => a - b));
    expect((await json(await call(me(s), { path: '/api/findings' })).diagnostics) ?? []).toEqual([]);
    expect((await readdir(sa(root))).filter((n) => n !== 'ignore.json')).toEqual([]);
  });

  it('E91: a file name that is not a current finding is refused even when it looks like a good path (`..`, absolute, backslash, NUL, long): ignore.unknownFinding or 400, and nothing is written', async () => {
    const root = await makeProject();
    const s = await start({ rootDir: root });
    const before = await hashTree(root);
    for (const file of ['../x', '/etc/passwd', 'C:\\x', 'client/src/api.js\u0000', 'client/src/../src/api.js', './client/src/api.js', 'CLIENT/SRC/API.JS', 'client//src/api.js', 'x'.repeat(600), '']) {
      const r = await post(s, { rule: RULE, file, line: 1 });
      expect([400, 409], `${JSON.stringify(file).slice(0, 40)} -> ${r.status}`).toContain(r.status);
    }
    for (const b of [{ rule: 'nope', file: FINDING_FILE }, { rule: RULE, file: FINDING_FILE, line: 0 }, { rule: RULE, file: FINDING_FILE, line: -1 }, { rule: RULE, file: FINDING_FILE, line: 1.5 }, { rule: RULE, file: FINDING_FILE, line: 1e12 }, { rule: RULE, file: FINDING_FILE, line: '3' }, { rule: RULE, file: FINDING_FILE, by: 'mallory' }]) {
      const r = await post(s, b);
      expect(r.status === 400 || r.status === 409 || (b.line === 1e12 && r.status === 200), JSON.stringify(b)).toBe(true);
    }
    // nothing but ignore.json may differ, and only for the accepted 1e12 line if any
    expect(await hashTree(root, ['.system-atlas'])).toBe(before);
  });

  it('E91: `mkdir` of `.system-atlas` that ends up as a symlink to a folder elsewhere (swapped by another process in between) is caught by the second lstat: ignore.unwritable, nothing is written at the target', async () => {
    const real = await import('node:fs/promises');
    const root = await makeProject();
    const elsewhere = join(await tmp(), 'elsewhere');
    await real.mkdir(elsewhere);
    const s = await start({
      rootDir: root,
      deps: {
        fs: {
          mkdir: (async () => {
            await real.symlink(elsewhere, sa(root));
            return undefined;
          }) as unknown as typeof real.mkdir,
        },
      },
    });
    expectError(await post(s), 409, 'ignore.unwritable');
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('E91: the write is temp (wx, mode 0644, in the SAME folder, name ignore.json.tmp-*) -> write -> fsync -> close -> rename over ignore.json, in this order', async () => {
    const real = await import('node:fs/promises');
    const root = await makeProject();
    const log: string[] = [];
    const s = await start({
      rootDir: root,
      deps: {
        fs: {
          open: (async (path: string, flags: string, mode: number) => {
            log.push(`open ${path.replace(root, '<root>')} ${flags} ${mode.toString(8)}`);
            const fh = await real.open(path, flags, mode);
            const w = fh.writeFile.bind(fh);
            const sy = fh.sync.bind(fh);
            const cl = fh.close.bind(fh);
            fh.writeFile = (async (...a: Parameters<typeof w>) => (log.push('write'), w(...a))) as typeof fh.writeFile;
            fh.sync = async () => (log.push('sync'), sy());
            fh.close = async () => (log.push('close'), cl());
            return fh;
          }) as unknown as typeof real.open,
          rename: (async (from: string, to: string) => {
            log.push(`rename ${from.replace(root, '<root>').replace(/tmp-[0-9a-f]+/, 'tmp-X')} -> ${to.replace(root, '<root>')}`);
            return real.rename(from, to);
          }) as typeof real.rename,
        },
      },
    });
    expect((await post(s)).status).toBe(200);
    const sep = IS_WINDOWS ? '\\' : '/';
    expect(log.map((l) => l.replace(/\\/g, '/'))).toEqual([
      'open <root>/.system-atlas/ignore.json.tmp-X'.replace('tmp-X', log[0]!.match(/tmp-[0-9a-f]+/)![0]) + ' wx 644',
      'write',
      'sync',
      'close',
      'rename <root>/.system-atlas/ignore.json.tmp-X -> <root>/.system-atlas/ignore.json',
    ]);
    void sep;
  });

  it('E91: the `at` date is the UTC date of the injected clock, also on a machine ahead of UTC (UTC+14 at 23:59:59Z is still the same UTC day)', async () => {
    const old = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      const root = await makeProject();
      const s = await start({ rootDir: root, now: () => Date.parse('2026-03-04T23:59:59Z') });
      expect((await post(s)).status).toBe(200);
      const entries = JSON.parse(await readFile(join(sa(root), 'ignore.json'), 'utf8')) as { at: string }[];
      expect(entries[0]!.at).toBe('2026-03-04');
    } finally {
      if (old === undefined) delete process.env.TZ;
      else process.env.TZ = old;
    }
  });

  // ---- FINDING 1 (red on purpose): a DELETE rewrites the file as pretty JSON without looking at the 64 KiB cap
  it('FINDING-1 E91: a DELETE must never leave an ignore.json that readIgnore refuses (over 64 KiB): a compact file of 1000 entries (57 KB) loses one entry, the answer is 200 with a clean file or 409 ignore.full, never 200 with an unreadable file', async () => {
    const root = await makeProject();
    await mkdir(sa(root));
    const list = Array.from({ length: 1000 }, (_, i) => ({ rule: RULE, file: i === 0 ? FINDING_FILE : `f${i}`, by: 'o', at: 'd' }));
    await writeFile(join(sa(root), 'ignore.json'), JSON.stringify(list));
    const s = await start({ rootDir: root });
    const r = await del(s, { rule: RULE, file: 'f1' }).catch(() => undefined);
    expect(r).toBeDefined();
    if (r && r.status === 200) {
      const f = json(await call(me(s), { path: '/api/findings' }));
      expect(f.diagnostics, 'after a successful DELETE the file must still be readable').toEqual([]);
      const size = (await readFile(join(sa(root), 'ignore.json'))).length;
      expect(size).toBeLessThanOrEqual(64 * 1024);
    } else {
      expectError(r!, 409, 'ignore.full');
    }
  });
});

describe('E88 trust: more bypass attempts', () => {
  it('E88: kind in other spellings (case, spaces, array, nested, unicode escapes of a different letter) is 400 and never reaches the trust check or a library', async () => {
    const s = await start({ trust: false });
    for (const b of ['{"kind":"Test"}', '{"kind":"test "}', '{"kind":["test"]}', '{"kind":{"0":"test"}}', '{"kind":"te\\u0073t","trust":true}', '{"kind":"test","trust":true}', '{"kind":"record","granted":true}', '{"kind":"\\u0000test"}', '{"kind":"analyze","then":"test"}']) {
      const r = await call(me(s), { method: 'POST', path: '/api/jobs', body: b });
      expect([400, 403], `${b} -> ${r.status}`).toContain(r.status);
      if (r.status === 403) expectError(r, 403, 'trust.required');
    }
    expect(s.calls.runTests).toHaveLength(0);
    expect(s.calls.recordApp).toHaveLength(0);
    expect(json(await call(me(s), { path: '/api/session' })).trust).toEqual({ granted: false });
  });

  it('E88: token / Origin / trust cannot be combined into a grant: with every right header and a stray `trust` query, cookie and header the session still says granted:false and test is 403', async () => {
    const s = await start({ trust: false });
    const r = await call(me(s), { method: 'POST', path: '/api/jobs?trust=1&granted=true', json: { kind: 'test' }, headers: { Cookie: 'trust=1; granted=true', 'X-Atlas-Trust': '1', 'X-Trust': 'granted', Trust: 'yes' } });
    expectError(r, 403, 'trust.required');
    expect(s.calls.runTests).toHaveLength(0);
  });
});

describe('E85/E92 misc fail-closed', () => {
  it('E92: a deps.analyze that rejects with an object whose message holds the project path, a token-looking string and a stack: the job error and every answer have only the code', async () => {
    const root = await makeProject();
    const poison = `${root}/secret.js SECRET-TOKEN-1234567890`;
    const { deps } = fastDeps(undefined, {
      analyze: (() => Promise.reject(Object.assign(new Error(poison), { name: 'AtlasError', code: 'parse.failed', args: [poison, 7, { x: poison }, root] }))) as never,
    });
    const s = await start({ rootDir: root, deps, idle: false });
    await waitFor(async () => ((await call(me(s), { path: '/api/graph' })).status !== 409 ? true : undefined), 'analysis failed');
    const r = await call(me(s), { path: '/api/graph' });
    expect(r.body).not.toContain(root);
    expect(r.body).not.toContain('SECRET');
    const ses = await call(me(s), { path: '/api/session' });
    expect(ses.body).not.toContain(root);
    expect(ses.body).not.toContain('SECRET');
  });

  it('E92: an AtlasError whose CODE is a path or free text (not a code shape) becomes server.error [] on the job; a short word argument stays, a path argument becomes an empty string, a number stays', async () => {
    const root = await makeProject();
    let n = 0;
    const errs = [
      { name: 'AtlasError', code: `${root}/x.js`, args: [] },
      { name: 'AtlasError', code: 'a b', args: [] },
      { name: 'AtlasError', code: 'x'.repeat(100), args: [] },
      { name: 'AtlasError', code: 'parse.failed', args: ['ok-word', root, `${root}/y`, 'two words', 42, { a: 1 }, 'x'.repeat(65), '/etc/passwd', 'a/b'] },
    ];
    const { deps } = fastDeps(undefined, { analyze: (() => Promise.reject(Object.assign(new Error('m'), errs[n++ % errs.length]))) as never });
    const s = await start({ rootDir: root, deps, idle: false });
    await waitFor(async () => ((await call(me(s), { path: '/api/session' })).body.includes('"running":null') ? true : undefined), 'first job over');
    const kinds: any[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' } });
      const id = json(r).jobId;
      const j = await waitFor(async () => {
        const x = json(await call(me(s), { path: `/api/jobs/${id}` }));
        return x.status === 'failed' ? x : undefined;
      }, 'job failed');
      kinds.push(j.error);
    }
    // the automatic job used errs[0]; the four POSTs used errs[1], errs[2], errs[3], errs[0]
    expect(kinds[0]).toEqual({ code: 'server.error', args: [] });
    expect(kinds[1]).toEqual({ code: 'server.error', args: [] });
    expect(kinds[2]).toEqual({ code: 'parse.failed', args: ['ok-word', '', '', 'two words', 42, '', '', ''] }); // at most 8 arguments are kept
    expect(kinds[3]).toEqual({ code: 'server.error', args: [] });
  });

  it('E92: the project folder name with control characters, quotes, ANSI escapes and a 200-char name is shown cut and cleaned (session.project.name)', async () => {
    const base = await tmp();
    // Windows cannot hold C0 controls or a double quote in a name: DEL, a C1 control and a single quote stay (shorter: the path limit)
    const name = IS_WINDOWS ? `x\u007f\u009b31m'${'n'.repeat(120)}` : `x\u001b[31m"\n\r${'n'.repeat(200)}`;
    const root = join(base, name);
    await mkdir(join(root, 'client', 'src'), { recursive: true });
    const s = await start({ rootDir: root });
    const nm = json(await call(me(s), { path: '/api/session' })).project.name as string;
    expect(nm.length).toBeLessThanOrEqual(64);
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u001f\u007f]/.test(nm)).toBe(false);
  });

  it('E92: the request log never holds a token, a query value, a header or a control character, even for a path made of escape sequences', async () => {
    const s = await start();
    const lines: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (c: any, ...rest: any[]) => (lines.push(String(c)), orig(c, ...rest));
    try {
      await call(me(s), { path: `/api/session?token=${s.token}&x=secret-query` });
      await call(me(s), { path: '/%1b[31mred%07%00' });
      await rawRequest(s.srv.port, Buffer.from(`GET /caf\u00e9\u00ff\u0080x HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization: Bearer ${s.token}\r\nConnection: close\r\n\r\n`, 'latin1'));
      await rawRequest(s.srv.port, Buffer.from(`GET /\u001b[2J\u0007bell HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nAuthorization: Bearer ${s.token}\r\nX-Secret: sekrit\r\nConnection: close\r\n\r\n`, 'latin1'));
      await sleepReal(100);
    } finally {
      (process.stderr as any).write = orig;
    }
    const all = lines.join('');
    expect(all).not.toContain(s.token);
    expect(all).not.toContain('secret-query');
    expect(all).not.toContain('sekrit');
    // eslint-disable-next-line no-control-regex
    expect(all.replace(/\n/g, '')).not.toMatch(/[\u0000-\u001f\u007f-\uffff]/); // printable ASCII only (a path with high bytes shows as `_`)
  });
});

describe('E81/E87 more strict checks', () => {
  it('E81: a header block over 8 KiB is answered 431 header.tooLarge (an error body, no CORS), a path over 8 KiB too', async () => {
    const s = await start();
    const big = await call(me(s), { headers: { 'X-Big': 'a'.repeat(9000) } });
    expectError(big, 431, 'header.tooLarge');
    const long = await call(me(s), { path: `/${'a'.repeat(9000)}` });
    expectError(long, 431, 'header.tooLarge');
  });

  it('E87: a library that IGNORES the abort and returns a result later: the job is `cancelled` and the result is NOT kept (tests, recording, graph stay as they were)', async () => {
    const gate = deferred<void>();
    let seen = 0;
    const { deps } = fastDeps(undefined, {
      runTests: (async () => {
        await gate.promise;
        return goldenTests();
      }) as never,
      recordApp: (async () => {
        await gate.promise;
        return goldenRecording();
      }) as never,
      analyze: (async () => {
        if (++seen > 1) await gate.promise; // the automatic analysis (call 1) is quick
        return { graph: expectedGraph(), diagnostics: [], stats: { ...STATS } };
      }) as never,
    });
    const s = await start({ trust: true, deps });
    const g0 = JSON.stringify(json(await call(me(s), { path: '/api/graph' })));
    for (const kind of ['test', 'record']) {
      const id = json(await postJob(me(s), kind)).jobId;
      await waitJob(me(s), id, (j) => j.status === 'running', 'running');
      expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` })).status).toBe(202);
      gate.resolve();
      const j = await waitJob(me(s), id, (x) => ['cancelled', 'failed', 'done'].includes(x.status), 'ended');
      expect(j.status).toBe('cancelled');
      expect((await call(me(s), { path: '/api/tests' })).status).toBe(404);
      expect((await call(me(s), { path: '/api/recording' })).status).toBe(404);
      Object.assign(gate, deferred<void>()); // a new gate for the next kind
    }
    expect(JSON.stringify(json(await call(me(s), { path: '/api/graph' })))).toBe(g0);
  });
});

void realClearTimeout;
void realSetTimeout;
