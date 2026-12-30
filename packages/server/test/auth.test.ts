/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): the auth order Host -> method -> Origin -> Bearer token, against the REAL listener on 127.0.0.1.
// Raw `node:net` clients write the bytes by hand, because `fetch` would normalise Host, Origin and the method.
// Covers E80 (Host), E81 (token), E82 (Origin), E83 (methods, CORS), E85 (paths), E93 (loopback only), the response headers and the status page.
import { networkInterfaces } from 'node:os';
import { connect } from 'node:net';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FINDING_FILE,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  expectError,
  expectNoCors,
  expectSecurityHeaders,
  header,
  json,
  newToken,
  rawRequest,
  buildRequest,
  start,
  stop,
} from './helpers.ts';
import type { Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

let S: Started;
let port: number;
let token: string;
let booted: Promise<Started> | undefined;
// beforeEach (not beforeAll) on purpose: when the server cannot start, EVERY test fails with the reason instead of being skipped
beforeEach(async () => {
  booted ??= start({ trust: false });
  S = await booted;
  port = S.srv.port;
  token = S.srv.token;
}, 60_000);

const me = (): { port: number; token: string } => ({ port, token });
const autoCalls = (): number => S.calls.analyze.length;

describe('server identity (E93, token)', () => {
  it('E93 happy-path: url is http://127.0.0.1:<port> (never localhost, never 0.0.0.0), no token inside it; token is 43 base64url chars', () => {
    expect(S.srv.url).toBe(`http://127.0.0.1:${port}`);
    expect(port).toBeGreaterThan(0);
    expect(S.srv.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(S.srv.url).not.toContain(S.srv.token);
  });

  it('E81 token: a given opts.token is used as is; two servers without one get different random tokens', async () => {
    const t = newToken();
    const a = await start({ trust: false, token: t });
    const b = await start({ trust: false });
    const c = await start({ trust: false });
    expect(a.srv.token).toBe(t);
    expect(b.srv.token).not.toBe(c.srv.token);
    expect((await call(a.srv, { path: '/api/session' })).status).toBe(200);
    // the other server's token is not valid here
    expectError(await call({ port: a.srv.port, token: b.srv.token }), 401, 'auth.required');
    await stop(a.srv);
    await stop(b.srv);
    await stop(c.srv);
  });

  it('E93: the server listens on 127.0.0.1 only: another address of this machine and 127.0.0.2 refuse the connection', async (ctx) => {
    const tryConnect = (host: string): Promise<string> =>
      new Promise((ok) => {
        const s = connect({ host, port });
        s.once('connect', () => {
          s.destroy();
          ok('connected');
        });
        s.once('error', (e: NodeJS.ErrnoException) => ok(e.code ?? 'error'));
      });
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((i): i is NonNullable<typeof i> => !!i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    expect(await tryConnect('::1')).not.toBe('connected');
    if (process.platform === 'linux') expect(await tryConnect('127.0.0.2')).toBe('ECONNREFUSED'); // all of 127/8 is loopback on Linux, so this proves "bound to ONE address"
    if (others.length === 0) {
      console.warn('SKIP (partial): no non-loopback IPv4 address on this machine; the 127.0.0.2 / ::1 checks above still ran');
    } else {
      expect(await tryConnect(others[0]!)).toBe('ECONNREFUSED');
    }
    void ctx;
  });
});

describe('E80 Host header is checked FIRST', () => {
  const bad = (p: number): string[] => [
    `localhost:${p}`,
    `[::1]:${p}`,
    `evil.example:${p}`,
    `127.0.0.1`,
    `127.0.0.1:${p + 1}`,
    `127.0.0.1:0${p}`,
    `127.0.0.1.:${p}`,
    `127.0.0.1:${p}.evil.example`,
    `127.0.0.1:${p}@evil.example`,
    `evil.example#@127.0.0.1:${p}`,
    `127.0.0.1:${p},evil.example`,
    `127.1:${p}`,
    `0x7f.0.0.1:${p}`,
    `2130706433:${p}`,
    `LOCALHOST:${p}`,
    `127.0.0.1:${p}/`,
    `[::ffff:127.0.0.1]:${p}`,
  ];

  it('E80: every wrong Host is 421 host.invalid with NO detail, even with a right token and Origin', async () => {
    for (const h of bad(port)) {
      const r = await call(me(), { host: h });
      expectError(r, 421, 'host.invalid');
      expect(json(r).error.args, h).toEqual([]);
      expect(r.body).not.toContain('startedAt');
    }
  });

  it('E80 order: Host is judged before method, Origin and token (wrong Host + PUT, + bad Origin, + no token are all 421)', async () => {
    const h = `evil.example:${port}`;
    expectError(await call(me(), { host: h, method: 'PUT' }), 421, 'host.invalid');
    expectError(await call(me(), { host: h, method: 'OPTIONS' }), 421, 'host.invalid');
    expectError(await call(me(), { host: h, method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: 'http://evil.example' }), 421, 'host.invalid');
    expectError(await call(me(), { host: h, token: null }), 421, 'host.invalid');
    expectError(await call(me(), { host: h, token: 'wrong', path: '/nope' }), 421, 'host.invalid');
    expectError(await call(me(), { host: h, path: '/' }), 421, 'host.invalid'); // the status page needs the right Host too
  });

  it('E80: a missing, empty or doubled Host never reaches a route (Node itself may answer 400, the spec says 421: both are refusals)', async () => {
    const miss = await call(me(), { host: null });
    expect([400, 421]).toContain(miss.status);
    expect(miss.body).not.toContain('startedAt');
    const empty = await call(me(), { host: '' });
    expect([400, 421]).toContain(empty.status);
    const twice = await call(me(), { host: null, headers: { Host: [`127.0.0.1:${port}`, `evil.example:${port}`] } });
    expect([400, 421]).toContain(twice.status);
    expect(twice.body).not.toContain('startedAt');
  });

  it('E80 happy-path: the exact Host `127.0.0.1:<port>` passes', async () => {
    const r = await call(me(), { path: '/api/session' });
    expect(r.status).toBe(200);
  });
});

describe('E83 methods (second check) and no CORS anywhere', () => {
  it('E83: OPTIONS is 403 (no CORS headers, no Allow-* answer), also a full preflight', async () => {
    const plain = await call(me(), { method: 'OPTIONS', path: '/api/jobs' });
    expect(plain.status).toBe(403);
    expectSecurityHeaders(plain);
    const pre = await call(me(), {
      method: 'OPTIONS',
      path: '/api/jobs',
      origin: 'http://evil.example',
      headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    expect(pre.status).toBe(403);
    expectNoCors(pre);
    // a preflight with no token and no Origin is the same refusal (method is judged before token)
    const bare = await call(me(), { method: 'OPTIONS', token: null, origin: null });
    expect(bare.status).toBe(403);
  });

  it('E83: HEAD, PUT, PATCH, TRACE are 405 (also without a token or an Origin: the method is judged before both)', async () => {
    for (const method of ['HEAD', 'PUT', 'PATCH', 'TRACE']) {
      for (const extra of [{}, { token: null }, { origin: 'http://evil.example' }, { token: null, origin: null }]) {
        const r = await call(me(), { method, ...extra });
        expect(r.status, `${method} ${JSON.stringify(extra)}`).toBe(405);
        expectNoCors(r);
        if (method !== 'HEAD') expectSecurityHeaders(r);
      }
    }
  });

  it('E83: CONNECT, an unknown verb and an Upgrade request give no data and never a 2xx/101', async () => {
    const connectReq = await rawRequest(port, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
    expect(connectReq.status === 0 || [404, 405].includes(connectReq.status), `CONNECT got ${connectReq.status}`).toBe(true);
    const weird = await call(me(), { method: 'FOOBAR' });
    expect(weird.status === 0 || (weird.status >= 400 && weird.status < 500)).toBe(true);
    const up = await rawRequest(
      port,
      `GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(up.status).not.toBe(101);
    expect(up.status === 0 || up.status === 401 || up.status === 404 || up.status === 405).toBe(true);
  });

  it('E83: method override headers change nothing: `GET` + X-HTTP-Method-Override: DELETE is still a GET; `POST` + override is still a POST', async () => {
    const g = await call(me(), { path: '/api/findings', headers: { 'X-HTTP-Method-Override': 'DELETE', 'X-Method-Override': 'DELETE', 'X-HTTP-Method': 'DELETE' } });
    expect(g.status).toBe(200);
    // an override to PUT does not turn a GET into a 405
    expect((await call(me(), { path: '/api/session', headers: { 'X-HTTP-Method-Override': 'PUT' } })).status).toBe(200);
    // an override that tries to make a POST a GET (to skip the Origin rule) is still judged as a POST
    const p = await call(me(), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: null, headers: { 'X-HTTP-Method-Override': 'GET' } });
    expectError(p, 403);
  });

  it('E83: no response of this whole file carries an Access-Control-* header (checked after every test); an Origin that asks for CORS gets none on a 200 either', async () => {
    const r = await call(me(), { path: '/api/session', origin: `http://127.0.0.1:${port}` });
    expect(r.status).toBe(200);
    expectNoCors(r);
    expect(header(r, 'vary')?.toLowerCase() ?? '').not.toContain('origin');
  });
});

describe('E82 Origin (third check)', () => {
  const post = (origin: string | null, extra: Record<string, unknown> = {}): Promise<any> =>
    call(me(), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin, ...extra });
  const wrong = (p: number): (string | null)[] => [
    null,
    'null',
    '',
    `http://127.0.0.1:${p + 1}`,
    `http://127.0.0.1`,
    `http://localhost:${p}`,
    `http://[::1]:${p}`,
    'http://evil.example',
    `http://evil.example:${p}`,
    `http://127.0.0.1:${p}/`,
    `https://127.0.0.1:${p}`,
    `HTTP://127.0.0.1:${p}`,
    `http://127.0.0.1:${p}.evil.example`,
    `http://127.0.0.1:${p}@evil.example`,
    `http://127.0.0.1:${p} http://evil.example`,
    `file://`,
  ];

  it('E82: POST with a missing / null / other-port / localhost / evil / look-alike Origin is 403 and starts NO job', async () => {
    const before = autoCalls();
    for (const o of wrong(port)) {
      const r = await post(o);
      expect(r.status, `Origin ${String(o)}`).toBe(403);
      if (r.status === 403) expectError(r, 403, 'origin.invalid');
    }
    expect(autoCalls()).toBe(before);
  });

  it('E82: two Origin headers (one right, one evil) are refused', async () => {
    const r = await post(null, { headers: { Origin: [`http://127.0.0.1:${port}`, 'http://evil.example'] } });
    expect(r.status).toBe(403);
  });

  it('E82: DELETE needs the Origin too (403 comes before the route is even looked at)', async () => {
    expectError(await call(me(), { method: 'DELETE', path: '/api/ignore', json: { rule: 'no-json-on-204', file: FINDING_FILE }, origin: null }), 403, 'origin.invalid');
    expectError(await call(me(), { method: 'DELETE', path: '/api/ignore', json: {}, origin: 'http://evil.example' }), 403, 'origin.invalid');
    expectError(await call(me(), { method: 'POST', path: '/api/nowhere', json: {}, origin: null }), 403, 'origin.invalid');
  });

  it('E82: a GET with an Origin must have the right one; with no Origin a GET is fine', async () => {
    for (const o of ['null', 'http://evil.example', `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`]) {
      expectError(await call(me(), { path: '/api/session', origin: o }), 403, 'origin.invalid');
    }
    expect((await call(me(), { path: '/api/session', origin: null })).status).toBe(200);
    expect((await call(me(), { path: '/api/session', origin: `http://127.0.0.1:${port}` })).status).toBe(200);
  });

  it('E82 order: Origin is judged before the token (bad Origin + no token = 403; good Origin + no token = 401)', async () => {
    expectError(await post('http://evil.example', { token: null }), 403, 'origin.invalid');
    expectError(await post(null, { token: 'wrong' }), 403, 'origin.invalid');
    expectError(await post(`http://127.0.0.1:${port}`, { token: null }), 401, 'auth.required');
    expectError(await call(me(), { path: '/api/session', origin: 'http://evil.example', token: null }), 403, 'origin.invalid');
  });

  it('E82 happy-path: the right Origin on POST passes the checks (202 for an analyze job)', async () => {
    const r = await post(`http://127.0.0.1:${port}`);
    expect([202, 409]).toContain(r.status); // 409 job.busy only if the automatic analysis were still running
    if (r.status === 202) expect(typeof json(r).jobId).toBe('string');
  });
});

describe('E81 Bearer token (last check)', () => {
  const flip = (t: string): string => t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
  const variants = (t: string): [string, string | string[] | null][] => [
    ['missing', null],
    ['empty value', ''],
    ['scheme only', 'Bearer'],
    ['scheme and space only', 'Bearer '],
    ['wrong token', 'Bearer wrong'],
    ['one byte off', `Bearer ${flip(t)}`],
    ['right length, wrong content', `Bearer ${'x'.repeat(43)}`],
    ['token plus a byte', `Bearer ${t}x`],
    ['token minus a byte', `Bearer ${t.slice(0, -1)}`],
    ['no scheme', t],
    ['lowercase scheme', `bearer ${t}`],
    ['uppercase scheme', `BEARER ${t}`],
    ['Basic scheme', `Basic ${t}`],
    ['two spaces', `Bearer  ${t}`],
    ['tab', `Bearer\t${t}`],
    ['token quoted', `Bearer "${t}"`],
    ['a long garbage token', `Bearer ${'a'.repeat(4000)}`],
    ['two headers, wrong first', [`Bearer wrong`, `Bearer ${t}`]],
    ['two headers, right first', [`Bearer ${t}`, `Bearer wrong`]],
  ];

  it('E81: every bad Authorization is 401 auth.required with `WWW-Authenticate: Bearer`, and all the bodies are byte-identical (no clue which part was wrong)', async () => {
    const bodies = new Set<string>();
    for (const [name, v] of variants(token)) {
      const r = await call(me(), { token: null, headers: { Authorization: v } });
      expect(r.status, name).toBe(401);
      expect(header(r, 'www-authenticate'), name).toBe('Bearer');
      expect(json(r).error.code, name).toBe('auth.required');
      expectSecurityHeaders(r);
      bodies.add(r.body);
    }
    expect(bodies.size).toBe(1);
  });

  it('E81: the token in the query string or in a cookie is NOT accepted, on a data route or any other', async () => {
    for (const path of ['/api/session', '/api/graph', '/api/events', '/api/findings']) {
      for (const q of ['token', 'access_token', 't', 'key', 'authorization', 'bearer']) {
        const r = await call(me(), { token: null, path: `${path}?${q}=${token}` });
        expect(r.status, `${path}?${q}`).toBe(401);
      }
      for (const name of ['token', 'atlas_token', 't', 'session', 'Authorization']) {
        const r = await call(me(), { token: null, path, headers: { Cookie: `${name}=${token}` } });
        expect(r.status, `${path} cookie ${name}`).toBe(401);
      }
    }
    // a token in the URL FRAGMENT never reaches the server (a client cannot send it), so there is nothing to test; the right header still works with a query
    expect((await call(me(), { path: '/api/session?x=1' })).status).toBe(200);
  });

  it('E81: a 10 KiB header, or more than 8 KiB of small headers, is refused even with a right token (maxHeaderSize 8 KiB)', async () => {
    const big = await call(me(), { headers: { 'X-Pad': 'a'.repeat(10 * 1024) } });
    expect(big.status === 0 || big.status === 431 || big.status === 400, `status ${big.status}`).toBe(true);
    expect(big.body).not.toContain('startedAt');
    const many: Record<string, string> = {};
    for (let i = 0; i < 300; i++) many[`X-H${i}`] = 'v'.repeat(40);
    const m = await call(me(), { headers: many });
    expect(m.status === 0 || m.status === 431 || m.status === 400, `status ${m.status}`).toBe(true);
    // under the limit it still works
    const ok = await call(me(), { headers: { 'X-Pad': 'a'.repeat(3 * 1024) } });
    expect(ok.status).toBe(200);
  });

  it('E81 order: the token is judged LAST: a wrong method, Host or Origin hides the 401 (this is the order the spec fixes)', async () => {
    expect((await call(me(), { token: null, method: 'PUT' })).status).toBe(405);
    expect((await call(me(), { token: null, host: 'evil.example' })).status).toBe(421);
    expect((await call(me(), { token: null, method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(me(), { token: null })).status).toBe(401);
  });

  it('E81 happy-path: the right `Authorization: Bearer <token>` gets 200 JSON with apiVersion 1', async () => {
    const r = await call(me(), { path: '/api/session' });
    expect(r.status).toBe(200);
    expect(header(r, 'content-type')).toBe('application/json; charset=utf-8');
    expect(json(r).apiVersion).toBe(1);
    expectSecurityHeaders(r);
  });
});

describe('E85 paths (a 404 only AFTER auth passes)', () => {
  const unknown = ['/nope', '//', '/api//graph', '/api/graph/', '/api/%2e%2e/api/graph', '/api/./graph', '/api%2fgraph', '/API/graph', '/api/graph%2f', '/api', '/api/', '/index.html', '/api/jobs/x/y/z'];

  it('E85: an unknown path WITH the token is 404 (error body, no detail); a wrong-looking variant of a known route never reaches the route', async () => {
    for (const p of unknown) {
      const r = await call(me(), { path: p });
      expect(r.status, p).toBe(404);
      expectError(r, 404);
    }
  });

  it('E85: the same paths WITHOUT the token are 401 and byte-identical to each other (path probing learns nothing)', async () => {
    const seen = new Set<string>();
    for (const p of [...unknown, '/api/graph', '/api/session', '/api/jobs/abc', '/api/events']) {
      const r = await call(me(), { path: p, token: null });
      expect(r.status, p).toBe(401);
      seen.add(`${r.status} ${r.body}`);
    }
    expect(seen.size).toBe(1);
  });

  it('E85: NUL, bad percent-encoding, odd and very long ids never give a 500 and never leak: 404 (400 for bad encoding)', async () => {
    const odd = ['/api/jobs/%00', '/api/jobs/%', '/api/jobs/%E0%A4%A', '/api/jobs/..', '/api/jobs/%2e%2e', '/api/jobs/a%2Fb', '/api/jobs/%F0%9F%98%80', '/api/jobs/' + 'a'.repeat(5000), '/api/jobs/;id', '/api/jobs/a b'.replace(' ', '%20'), '/api/jobs/\u0001'.replace('\u0001', '%01')];
    for (const p of odd) {
      const r = await call(me(), { path: p });
      expect([400, 404], p.slice(0, 40)).toContain(r.status);
      expectError(r, r.status);
      const c = await call(me(), { method: 'POST', path: `${p}/cancel` });
      expect([400, 404], `cancel ${p.slice(0, 40)}`).toContain(c.status);
    }
    const nul = await rawRequest(port, `GET /api/graph\u0000 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
    expect(nul.status === 0 || [400, 404].includes(nul.status)).toBe(true);
  });

  it('E85: a path longer than the header cap (100 KiB) is refused before routing', async () => {
    const r = await call(me(), { path: '/' + 'a'.repeat(100 * 1024) });
    expect(r.status === 0 || r.status === 431 || r.status === 414 || r.status === 400).toBe(true);
  });

  it('E85: the exact unknown job id is 404, a known route with a query is still the route', async () => {
    expect((await call(me(), { path: '/api/jobs/does-not-exist' })).status).toBe(404);
    expect((await call(me(), { path: '/api/graph?a=1&b=2' })).status).toBe(200);
  });
});

describe('status page: the one route without a token', () => {
  it('GET / needs no token: 200 text/html, security headers plus style-src unsafe-inline, no script, no token, no path, no data', async () => {
    const r = await call(me(), { path: '/', token: null });
    expect(r.status).toBe(200);
    expect(header(r, 'content-type')).toMatch(/^text\/html/i);
    expectSecurityHeaders(r, { statusPage: true });
    expect(r.body).not.toContain(token);
    expect(r.body).not.toMatch(/<script/i);
    expect(r.body).not.toContain(S.root);
    expect(r.body.toLowerCase()).not.toContain('startedat');
    expect((await call(me(), { path: '/?x=1', token: null })).status).toBe(200);
    expect((await call(me(), { path: '/', token: 'wrong' })).status).toBe(200); // the token is not even looked at
  });

  it('GET / still obeys Host, method and Origin: wrong Host 421, POST / not 200, an evil Origin 403', async () => {
    expectError(await call(me(), { path: '/', token: null, host: 'evil.example' }), 421, 'host.invalid');
    expect((await call(me(), { path: '/', token: null, origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(me(), { path: '/', method: 'PUT', token: null })).status).toBe(405);
    expect((await call(me(), { path: '/', method: 'POST', token: null, json: {} })).status).not.toBe(200);
  });
});

describe('every response carries the fixed headers', () => {
  it('headers: 200, 401, 403, 404, 405, 421 all have no-store, nosniff, no-referrer, same-origin, CSP default-src none, X-Frame-Options DENY and no Access-Control-*', async () => {
    const rs = [
      await call(me(), { path: '/api/session' }),
      await call(me(), { path: '/api/session', token: null }),
      await call(me(), { method: 'OPTIONS' }),
      await call(me(), { path: '/nope' }),
      await call(me(), { method: 'PUT' }),
      await call(me(), { host: 'evil.example' }),
      await call(me(), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: null }),
      await call(me(), { path: '/api/recording' }),
    ];
    expect(rs.map((r) => r.status)).toEqual([200, 401, 403, 404, 405, 421, 403, 404]);
    for (const r of rs) expectSecurityHeaders(r);
  });

  it('headers: a raw request that Node itself rejects (garbage bytes) gets no data and no CORS headers', async () => {
    const r = await rawRequest(port, 'THIS IS NOT HTTP\r\n\r\n');
    expect(r.status === 0 || r.status === 400).toBe(true);
    expectNoCors(r);
    expect(buildRequest(me()).length).toBeGreaterThan(0);
  });
});
