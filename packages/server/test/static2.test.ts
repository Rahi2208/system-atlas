// M4.3a tester PASS 2: the static handler and its server wiring, hostile. Every test was written for a mutant of `static.ts` / `app.ts` /
// `http.ts` that survived the first pass (03-tests.md "M4.3a tester pass 2") or for an abuse case the first pass did not try.
// FINDING-P2-5 is RED ON PURPOSE (a real gap).
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createStaticHandler } from '../src/static.ts';
import { call, cleanupAfterAll, expectError, header, linkProblem, rawRequest, start, tmp } from './helpers.ts';

cleanupAfterAll();
const INDEX = '<!doctype html><html><head><meta charset="utf-8"><title>x</title></head><body><div id="root"></div></body></html>\n';
const SECRET = 'P2-SECRET-CANARY-0042';

async function dist(extra: Record<string, string | Buffer> = {}): Promise<{ parent: string; dist: string }> {
  const parent = await tmp('atlas-ui2-');
  const d = join(parent, 'dist');
  await mkdir(join(d, 'assets'), { recursive: true });
  await writeFile(join(parent, 'secret.txt'), SECRET);
  await writeFile(join(d, 'index.html'), INDEX);
  await writeFile(join(d, 'assets', 'app-AbCd1234.js'), 'console.log(1);\n');
  for (const [rel, body] of Object.entries(extra)) {
    await mkdir(join(d, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(d, ...rel.split('/')), body);
  }
  return { parent, dist: d };
}

describe('P2 limits are exact (mutants V16 and the boundaries of V7/V8)', () => {
  it('P2-V16 a file 8 folders deep is served, one 9 folders deep is not (the walk has a depth cap)', async () => {
    const d8 = Array.from({ length: 8 }, (_, i) => `d${i}`).join('/');
    const d9 = `${d8}/d8`;
    const { dist: root } = await dist({ [`${d8}/ok.js`]: 'ok', [`${d9}/deep.js`]: 'deep' });
    const h = await createStaticHandler({ root });
    expect(h.get(`/${d8}/ok.js`)).toBeDefined();
    expect(h.get(`/${d9}/deep.js`)).toBeUndefined();
  });

  it('P2-V7 exactly 200 files are served, 201 serve nothing (not even index.html)', async () => {
    const files = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`assets/f${i}-AbCd1234.js`, 'x']));
    const a = await dist(files(198)); // + index.html + app-AbCd1234.js = 200
    const h200 = await createStaticHandler({ root: a.dist });
    expect(h200.size).toBe(200);
    expect(h200.hasIndex).toBe(true);
    const b = await dist(files(199)); // 201
    const h201 = await createStaticHandler({ root: b.dist });
    expect(h201.size).toBe(0);
    expect(h201.hasIndex).toBe(false);
  });

  it('P2-V8 a file of exactly 4 MiB is served, one byte more is skipped (the rest of the UI still is)', async () => {
    const MB4 = 4 * 1024 * 1024;
    const { dist: root } = await dist({ 'assets/exact-AbCd1234.js': Buffer.alloc(MB4, 97), 'assets/over-AbCd1234.js': Buffer.alloc(MB4 + 1, 97) });
    const h = await createStaticHandler({ root });
    expect(h.get('/assets/exact-AbCd1234.js')?.bytes.length).toBe(MB4);
    expect(h.get('/assets/over-AbCd1234.js')).toBeUndefined();
    expect(h.hasIndex).toBe(true);
  });
});

describe('P2 the real server, hostile paths with and without a token (nothing outside the allowlist is ever served)', () => {
  it('P2-TRAV traversal, encodings, absolute-form targets, backslashes, NUL, dots, case, trailing slash: never a 200 with the secret; static misses are 401 without a token (the same body for all), 404 with one', async () => {
    const { dist: root } = await dist();
    const s = await start({ deps: { staticRoot: root } });
    const paths = [
      '/../secret.txt', '/assets/../../secret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt',
      '/..%5csecret.txt', '/assets\\..\\..\\secret.txt', '/assets/app-AbCd1234.js%00.txt', '/assets/app-AbCd1234.js\u0000', '/assets//app-AbCd1234.js', '//assets/app-AbCd1234.js',
      '/assets/./app-AbCd1234.js', '/assets/app-AbCd1234.js/', '/assets/app-AbCd1234.js.', '/Assets/app-AbCd1234.js', '/assets/APP-ABCD1234.JS', '/index.html%20', '/index.htm', '/%2findex.html',
      `http://127.0.0.1:${s.srv.port}/assets/app-AbCd1234.js`, `http://evil.example/assets/app-AbCd1234.js`, '/assets', '/assets/', '/.git/config', '/.env', '/package.json', '/src/main.tsx', '/node_modules/react/index.js',
    ];
    const bodies = new Set<string>();
    for (const p of paths) {
      const noTok = await call(s.srv, { path: p, token: null });
      expect(noTok.body, p).not.toContain(SECRET);
      expect([401, 400, 404, 421, 0], `${p} without a token`).toContain(noTok.status);
      if (noTok.status === 401) bodies.add(noTok.body);
      const tok = await call(s.srv, { path: p });
      expect(tok.body, p).not.toContain(SECRET);
      expect(tok.status === 200 ? header(tok, 'content-type') : 'n/a', `${p} with a token is not a file`).not.toMatch(/javascript|html|woff|svg/);
    }
    expect(bodies.size, 'every probe gets the byte-identical 401').toBeLessThanOrEqual(1);
    // the allowlisted ones are 200 without a token, with the UI CSP
    expect((await call(s.srv, { path: '/assets/app-AbCd1234.js', token: null })).status).toBe(200);
    expect((await call(s.srv, { path: '/', token: null })).status).toBe(200);
  });

  it('P2-TRAV query and fragment on a static path never change what is served; a token (right, wrong, garbage) on a static path is ignored (same 200, no token echoed)', async () => {
    const { dist: root } = await dist();
    const s = await start({ deps: { staticRoot: root } });
    const plain = await call(s.srv, { path: '/assets/app-AbCd1234.js', token: null });
    for (const [path, tokenv] of [['/assets/app-AbCd1234.js?t=' + s.token, null], ['/assets/app-AbCd1234.js?../../secret.txt', null], ['/assets/app-AbCd1234.js', s.token], ['/assets/app-AbCd1234.js', 'wrong'], ['/assets/app-AbCd1234.js', 'x'.repeat(5000)]] as const) {
      const r = await call(s.srv, { path, token: tokenv });
      expect(r.status, path).toBe(200);
      expect(r.body).toBe(plain.body);
      expect(r.rawHead).not.toContain(s.token);
    }
  });

  it('P2-HDR static answers: GET only (HEAD 405, POST/PUT/DELETE/OPTIONS refused), Range and Accept-Encoding are ignored (a full 200 body), If-None-Match is exact (`*`, weak and list forms get 200), Host/Origin are checked first', async () => {
    const { dist: root } = await dist();
    const s = await start({ deps: { staticRoot: root } });
    const js = '/assets/app-AbCd1234.js';
    const full = await call(s.srv, { path: js, token: null });
    const etag = header(full, 'etag')!;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    expect((await call(s.srv, { method: 'HEAD', path: js, token: null })).status).toBe(405);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) expect((await call(s.srv, { method: m, path: js, token: null, json: {} })).status, m).not.toBe(200);
    expect((await call(s.srv, { method: 'OPTIONS', path: js, token: null })).status).not.toBe(200);
    const ranged = await call(s.srv, { path: js, token: null, headers: { Range: 'bytes=0-3', 'Accept-Encoding': 'gzip, br' } });
    expect(ranged.status).toBe(200);
    expect(ranged.body).toBe(full.body);
    expect(header(ranged, 'content-encoding')).toBeUndefined();
    expect((await call(s.srv, { path: js, token: null, headers: { 'If-None-Match': etag } })).status).toBe(304);
    for (const inm of ['*', `W/${etag}`, `"nope", ${etag}`, etag.slice(1, -1), '']) expect((await call(s.srv, { path: js, token: null, headers: { 'If-None-Match': inm } })).status, inm).toBe(200);
    expectError(await call(s.srv, { path: js, token: null, host: 'evil.example' }), 421);
    expect((await call(s.srv, { path: js, token: null, origin: 'http://evil.example' })).status).toBe(403);
    const r304 = await call(s.srv, { path: js, token: null, headers: { 'If-None-Match': etag } });
    expect(r304.body).toBe('');
    expect(header(r304, 'content-security-policy')).toContain("default-src 'none'");
    expect(header(r304, 'x-content-type-options')).toBe('nosniff');
  });

  it('P2-HDR the cache rules: index.html and `/` are no-store; only files under /assets/ are immutable; favicon and a root-level js are no-store', async () => {
    const { dist: root } = await dist({ 'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>', 'sw.js': 'x' });
    const s = await start({ deps: { staticRoot: root } });
    for (const p of ['/', '/index.html', '/favicon.svg', '/sw.js']) expect(header(await call(s.srv, { path: p, token: null }), 'cache-control'), p).toBe('no-store');
    expect(header(await call(s.srv, { path: '/assets/app-AbCd1234.js', token: null }), 'cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('P2-LINK a dist that is a symlink to a real dist is not used (status page), and a file symlinked from inside to the secret next to dist is never served', async () => {
    const skip = await linkProblem();
    if (skip) return void console.warn(`SKIPPED: ${skip}`);
    const { dist: root, parent } = await dist();
    const via = join(parent, 'via-link');
    await symlink(root, via, 'junction');
    const h = await createStaticHandler({ root: via });
    expect(h.hasIndex).toBe(false);
    await symlink(join(parent, 'secret.txt'), join(root, 'assets', 'leak-AbCd1234.js'));
    const s = await start({ deps: { staticRoot: root } });
    const r = await call(s.srv, { path: '/assets/leak-AbCd1234.js', token: null });
    expect(r.body).not.toContain(SECRET);
    expect(r.status).toBe(401);
  });
});

describe('P2 findings: red on purpose', () => {
  it('FINDING-P2-5 a symlink or an oversized file skipped inside dist is told on stderr (A-M4.3a-5: "skipped with a stderr warning"), as one short line with no machine path and no token', async () => {
    const skip = await linkProblem();
    if (skip) return void console.warn(`SKIPPED: ${skip}`);
    const { dist: root, parent } = await dist();
    await symlink(join(parent, 'secret.txt'), join(root, 'assets', 'leak-AbCd1234.js'));
    const errs: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array) => {
      errs.push(String(c));
      return true;
    }) as typeof process.stderr.write);
    try {
      const s = await start({ deps: { staticRoot: root } });
      expect(errs.some((l) => /skipped|symlink|link/i.test(l)), `stderr said: ${JSON.stringify(errs)}`).toBe(true);
      expect(errs.every((l) => !l.includes(parent) && !l.includes(s.token))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

void rawRequest;
