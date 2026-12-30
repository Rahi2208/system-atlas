// M4.3a tests-first (tester): D-W3 and E120, the static handler of the local server.
// Two layers: `createStaticHandler` on real temp folders, and the REAL listener (raw node:net requests, so Host/Origin/method/path are
// sent exactly as written) with `deps.staticRoot` pointing at a fake `dist`.
// Pinned readings (the spec is silent, see 03-tests.md "M4.3a tests-first" F5..F9):
//  - `createStaticHandler({ root })` -> `{ get(urlPath), size, hasIndex, warnings }`; exact path match only (no decoding, no query, no normalising);
//  - a symlink (file or folder) inside `dist` is SKIPPED with a warning (start-up does not fail); a symlinked root counts as missing;
//  - more than 200 files = the whole `dist` is refused; a file over 4 MB is skipped; a type outside the table is skipped; dotfiles are skipped;
//  - `/index.html` is served like `/`; a wrong or any token on a static path is ignored (200); `HEAD` stays 405.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStaticHandler } from '../src/static.ts';
import {
  IS_WINDOWS,
  REPO,
  call,
  canaries,
  cleanupAfterAll,
  drainLog,
  expectClean,
  expectError,
  expectNoCors,
  header,
  json,
  linkProblem,
  rawRequest,
  start,
  tmp,
} from './helpers.ts';
import type { Resp } from './helpers.ts';

cleanupAfterAll();

// the exact CSP of the UI page (spec rule 2)
const UI_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const HASH = 'AbCd1234';
const JS = `/assets/app-${HASH}.js`;
const CSS = `/assets/app-${HASH}.css`;
const FONT = `/assets/font-${HASH}.woff2`;
const INDEX_HTML = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Atlas UI</title><link rel="stylesheet" href="${CSS}"><script type="module" src="${JS}"></script></head><body><div id="root"></div></body></html>\n`;
const SECRET = 'ATLAS-SECRET-CANARY-7731';
const DOTFILE = 'ATLAS-DOTFILE-CANARY-5521';
const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

interface Dist {
  parent: string;
  dist: string;
}
/** a fake `dist` with the usual shape, plus things that must never be served (a secret next to it, a dotfile, a `.map`, a `.txt`) */
async function makeDist(over: { files?: Record<string, string | Buffer | null>; skipIndex?: boolean } = {}): Promise<Dist> {
  const parent = await tmp('atlas-ui-');
  const dist = join(parent, 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(parent, 'secret.txt'), SECRET);
  const files: Record<string, string | Buffer | null> = {
    ...(over.skipIndex ? {} : { 'index.html': INDEX_HTML }),
    [JS.slice(1)]: 'console.log("ui");\n',
    [CSS.slice(1)]: 'body{margin:0}\n',
    [FONT.slice(1)]: 'wOF2-fake-font-bytes',
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    'manifest.json': '{"name":"x"}\n',
    'favicon.ico': 'ico-bytes',
    '.env': DOTFILE,
    'notes.txt': 'ATLAS-TXT-CANARY',
    [`${JS.slice(1)}.map`]: '{"version":3}',
    ...over.files,
  };
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) continue;
    await mkdir(join(dist, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(dist, ...rel.split('/')), body);
  }
  return { parent, dist };
}

const noCookieOrCors = (r: Resp): void => {
  expectNoCors(r);
  expect(r.headers['set-cookie'], 'Set-Cookie').toBeUndefined();
};
afterEach(() => {
  for (const r of drainLog()) noCookieOrCors(r);
});

function expectUiPage(r: Resp, body = INDEX_HTML): void {
  expect(r.status).toBe(200);
  expect(r.body).toBe(body);
  expect(header(r, 'content-type')).toBe('text/html; charset=utf-8');
  expect(header(r, 'content-length')).toBe(String(Buffer.byteLength(body)));
  expect(header(r, 'content-security-policy')).toBe(UI_CSP);
  expect(header(r, 'cache-control')).toBe('no-store');
  expect(header(r, 'x-content-type-options')).toBe('nosniff');
  expect(header(r, 'referrer-policy')).toBe('no-referrer');
  expect(header(r, 'cross-origin-resource-policy')).toBe('same-origin');
  expect(header(r, 'x-frame-options')).toBe('DENY');
  noCookieOrCors(r);
}

// ====================================================================================================================
describe('createStaticHandler: what goes into the allowlist (D-W3)', () => {
  it('E120 happy-path: index.html, hashed assets, font, svg, json, ico are served from memory with the fixed type table', async () => {
    const { dist } = await makeDist();
    const h = await createStaticHandler({ root: dist });
    expect(h.hasIndex).toBe(true);
    expect(h.get('/')?.bytes.toString()).toBe(INDEX_HTML);
    expect(h.get('/index.html')?.bytes.toString()).toBe(INDEX_HTML);
    expect(h.get(JS)?.type).toBe('text/javascript; charset=utf-8');
    expect(h.get(CSS)?.type).toBe('text/css; charset=utf-8');
    expect(h.get(FONT)?.type).toBe('font/woff2');
    expect(h.get('/favicon.svg')?.type).toBe('image/svg+xml');
    expect(h.get('/manifest.json')?.type).toBe('application/json; charset=utf-8');
    expect(h.get('/favicon.ico')?.type).toBe('image/x-icon');
    expect(h.get('/index.html')?.type).toBe('text/html; charset=utf-8');
    expect(h.get(JS)?.bytes.toString()).toBe('console.log("ui");\n');
    expect(h.size).toBe(7); // index.html, js, css, font, svg, json, ico
  });

  it('E120 only the fixed type table: .map, .txt, no extension and every dotfile stay out', async () => {
    const { dist } = await makeDist({ files: { LICENSE: 'x', '.htaccess': 'x', 'assets/.hidden.js': 'x', 'a.exe': 'x', 'b.woff': 'x', 'c.html.bak': 'x' } });
    const h = await createStaticHandler({ root: dist });
    for (const p of ['/notes.txt', `${JS}.map`, '/LICENSE', '/.env', '/.htaccess', '/assets/.hidden.js', '/a.exe', '/b.woff', '/c.html.bak']) expect(h.get(p), p).toBeUndefined();
    expect(h.size).toBe(7);
    expect(h.warnings.length).toBeGreaterThan(0);
  });

  it('E120 a folder name is never a file; lookups are exact (no decoding, no query, no dot segments, no case folding)', async () => {
    const { dist } = await makeDist();
    const h = await createStaticHandler({ root: dist });
    for (const p of ['/assets', '/assets/', '', '//', '/./', '/assets/../index.html', '/assets/./app-AbCd1234.js', '/%61ssets/app-AbCd1234.js', '/assets/app-AbCd1234.js?x=1', '/assets/app-AbCd1234.js#x', '/ASSETS/app-AbCd1234.js', '/assets/app-AbCd1234.JS', '/index.html/', '/INDEX.HTML', '/assets\\app-AbCd1234.js', `${JS}\0`, '../secret.txt', '/../secret.txt'])
      expect(h.get(p), JSON.stringify(p)).toBeUndefined();
  });

  it('E120 a symlink inside dist (to a file or to a folder) is refused: not served, a warning, start-up does not fail', async () => {
    const skip = await linkProblem();
    if (skip) return void console.warn(`SKIPPED: ${skip}`);
    const { dist, parent } = await makeDist();
    await symlink(join(parent, 'secret.txt'), join(dist, 'assets', 'link-AbCd1234.js'));
    await mkdir(join(parent, 'outside'));
    await writeFile(join(parent, 'outside', 'x.js'), 'OUTSIDE');
    await symlink(join(parent, 'outside'), join(dist, 'assets', 'linked'), 'junction');
    const h = await createStaticHandler({ root: dist });
    expect(h.get('/assets/link-AbCd1234.js')).toBeUndefined();
    expect(h.get('/assets/linked/x.js')).toBeUndefined();
    expect(h.get(JS)).toBeDefined();
    expect(h.warnings.length).toBeGreaterThan(0);
    expect(h.warnings.join('\n')).not.toContain(parent); // no machine path in a note
  });

  it('E120 index.html itself a symlink: no index, so the UI is not served', async () => {
    const skip = await linkProblem();
    if (skip) return void console.warn(`SKIPPED: ${skip}`);
    const { dist, parent } = await makeDist({ skipIndex: true });
    await writeFile(join(parent, 'real-index.html'), INDEX_HTML);
    await symlink(join(parent, 'real-index.html'), join(dist, 'index.html'));
    const h = await createStaticHandler({ root: dist });
    expect(h.hasIndex).toBe(false);
    expect(h.get('/')).toBeUndefined();
  });

  it('E120 the root itself is a symlink: treated as missing', async () => {
    const skip = await linkProblem();
    if (skip) return void console.warn(`SKIPPED: ${skip}`);
    const { dist, parent } = await makeDist();
    const via = join(parent, 'via');
    await symlink(dist, via, 'junction');
    const h = await createStaticHandler({ root: via });
    expect(h.hasIndex).toBe(false);
    expect(h.size).toBe(0);
  });

  it('E120 a file over 4 MB is skipped (exactly 4 MB is fine); the rest is still served', async () => {
    const { dist } = await makeDist({ files: { 'assets/big-AbCd1234.js': Buffer.alloc(4 * 1024 * 1024 + 1, 0x61), 'assets/edge-AbCd1234.js': Buffer.alloc(4 * 1024 * 1024, 0x61) } });
    const h = await createStaticHandler({ root: dist });
    expect(h.get('/assets/big-AbCd1234.js')).toBeUndefined();
    expect(h.get('/assets/edge-AbCd1234.js')?.bytes.length).toBe(4 * 1024 * 1024);
    expect(h.get('/')).toBeDefined();
    expect(h.warnings.length).toBeGreaterThan(0);
  });

  it('E120 more than 200 files: nothing is served at all (a half UI is worse than the status page)', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i++) files[`assets/f${i}-AbCd1234.js`] = `//${i}`; // + the 7 usual files = 207
    const { dist } = await makeDist({ files });
    const h = await createStaticHandler({ root: dist });
    expect(h.size).toBe(0);
    expect(h.hasIndex).toBe(false);
    expect(h.warnings.length).toBeGreaterThan(0);
  });

  it('E120 a FIFO (not a regular file) is never opened: no hang, not served', async () => {
    if (IS_WINDOWS) return void console.warn('SKIPPED: no mkfifo on Windows');
    const { dist } = await makeDist();
    try {
      execFileSync('mkfifo', [join(dist, 'assets', 'pipe-AbCd1234.js')]);
    } catch {
      return void console.warn('SKIPPED: mkfifo is not available');
    }
    const h = await createStaticHandler({ root: dist });
    expect(h.get('/assets/pipe-AbCd1234.js')).toBeUndefined();
    expect(h.get(JS)).toBeDefined();
  });

  it('E120 read once: changing or deleting a file after start-up changes nothing', async () => {
    const { dist } = await makeDist();
    const h = await createStaticHandler({ root: dist });
    await writeFile(join(dist, 'index.html'), 'CHANGED');
    await writeFile(join(dist, ...JS.slice(1).split('/')), 'CHANGED');
    expect(h.get('/')?.bytes.toString()).toBe(INDEX_HTML);
    expect(h.get(JS)?.bytes.toString()).toBe('console.log("ui");\n');
  });

  it('E120 missing root, empty root, a file instead of a folder: no throw, no index', async () => {
    const parent = await tmp('atlas-ui-');
    await writeFile(join(parent, 'afile'), 'x');
    await mkdir(join(parent, 'empty'));
    for (const root of [join(parent, 'nope'), join(parent, 'empty'), join(parent, 'afile')]) {
      const h = await createStaticHandler({ root });
      expect(h.hasIndex).toBe(false);
      expect(h.size).toBe(0);
      expect(h.get('/')).toBeUndefined();
    }
  });

  it('E120 etag: quoted, stable for the same bytes, different for different bytes; cache: hashed assets immutable, index.html no-store', async () => {
    const { dist } = await makeDist();
    const a = await createStaticHandler({ root: dist });
    const b = await createStaticHandler({ root: dist });
    const e = a.get(JS)?.etag ?? '';
    expect(e).toMatch(/^(W\/)?"[\x21\x23-\x7e]+"$/);
    expect(b.get(JS)?.etag).toBe(e);
    expect(a.get(CSS)?.etag).not.toBe(e);
    expect(a.get(JS)?.cache).toBe('public, max-age=31536000, immutable');
    expect(a.get(FONT)?.cache).toBe('public, max-age=31536000, immutable');
    expect(a.get('/')?.cache).toBe('no-store');
    expect(a.get('/index.html')?.cache).toBe('no-store');
  });
});

// ====================================================================================================================
describe('the real listener serves the UI (D-W3, rule 2)', () => {
  it('E120 happy-path: GET / with NO token is the built index.html (not the status page) with the exact CSP and the fixed headers', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const r = await call(s.srv, { path: '/', token: null });
    expectUiPage(r);
    expect(r.body).not.toContain('System Atlas is running');
    const r2 = await call(s.srv, { path: '/index.html', token: null });
    expectUiPage(r2);
    const r3 = await call(s.srv, { path: '/?anything=1', token: null });
    expectUiPage(r3);
  });

  it('E120 assets: no token, the exact bytes, the fixed type, nosniff, CORP, immutable cache, a CSP without unsafe-inline/unsafe-eval', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const want: [string, string, string][] = [
      [JS, 'text/javascript; charset=utf-8', 'console.log("ui");\n'],
      [CSS, 'text/css; charset=utf-8', 'body{margin:0}\n'],
      [FONT, 'font/woff2', 'wOF2-fake-font-bytes'],
      ['/favicon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>\n'],
    ];
    for (const [path, type, body] of want) {
      const r = await call(s.srv, { path, token: null });
      expect(r.status, path).toBe(200);
      expect(r.body, path).toBe(body);
      expect(header(r, 'content-type'), path).toBe(type);
      expect(header(r, 'content-length'), path).toBe(String(Buffer.byteLength(body)));
      expect(header(r, 'x-content-type-options'), path).toBe('nosniff');
      expect(header(r, 'cross-origin-resource-policy'), path).toBe('same-origin');
      expect(header(r, 'referrer-policy'), path).toBe('no-referrer');
      expect(header(r, 'x-frame-options'), path).toBe('DENY');
      const csp = header(r, 'content-security-policy') ?? '';
      expect(csp, path).toContain("default-src 'none'");
      expect(csp, path).not.toMatch(/unsafe-inline|unsafe-eval/);
      noCookieOrCors(r);
    }
    expect(header(await call(s.srv, { path: JS, token: null }), 'cache-control')).toBe('public, max-age=31536000, immutable');
    expect(header(await call(s.srv, { path: FONT, token: null }), 'cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('E120 a token on a static path (right, wrong or garbage) changes nothing: still 200, the token is not needed', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    expectUiPage(await call(s.srv, { path: '/' })); // the right token
    expectUiPage(await call(s.srv, { path: '/', token: 'x'.repeat(43) }));
    expectUiPage(await call(s.srv, { path: '/', headers: { Authorization: 'Basic abc' } }));
    expect((await call(s.srv, { path: JS, token: 'x'.repeat(43) })).status).toBe(200);
  });

  it('E120 the API still needs the token with a static root; the status page is gone from `/`', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    expectError(await call(s.srv, { path: '/api/session', token: null }), 401, 'auth.required');
    expectError(await call(s.srv, { path: '/api/graph', token: null }), 401, 'auth.required');
    expectError(await call(s.srv, { path: '/api/events', token: null }), 401, 'auth.required');
    expect((await call(s.srv, { path: '/api/session' })).status).toBe(200);
    expectError(await call(s.srv, { method: 'POST', path: '/api/jobs', token: null, json: { kind: 'analyze' } }), 401, 'auth.required');
  });

  it('E120 Host is checked BEFORE the static route: a rebinding Host gets 421 on `/`, `/index.html` and every asset', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const p = s.srv.port;
    for (const host of [`localhost:${p}`, `127.0.0.1:${p + 1}`, `evil.example:${p}`, `[::1]:${p}`, '127.0.0.1', `127.0.0.1:${p}.evil.example`, `LOCALHOST:${p}`]) {
      for (const path of ['/', '/index.html', JS, CSS, FONT]) {
        const r = await call(s.srv, { path, host, token: null });
        expectError(r, 421, 'host.invalid');
        expect(r.body).not.toContain('Atlas UI');
        expect(r.body).not.toContain('console.log');
      }
    }
  });

  it('E120 a GET with a foreign Origin is refused (403) even on a static path; the right Origin is fine', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    for (const origin of ['http://evil.example', 'null', `http://localhost:${s.srv.port}`, `http://127.0.0.1:${s.srv.port + 1}`]) {
      expectError(await call(s.srv, { path: '/', token: null, origin }), 403, 'origin.invalid');
      expectError(await call(s.srv, { path: JS, token: null, origin }), 403, 'origin.invalid');
    }
    expectUiPage(await call(s.srv, { path: '/', token: null, origin: `http://127.0.0.1:${s.srv.port}` }));
  });

  it('E120 path tricks: nothing outside the allowlist is ever served; without a token every miss is the same 401, with a token it is 404 not.found', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const cn = canaries(s.root, s.token, [SECRET, DOTFILE, 'ATLAS-TXT-CANARY', 'wOF2-fake', '"version":3']);
    cn.patterns = cn.patterns.filter((p) => String(p) !== String(/Error: /));
    const tricks = [
      '/assets/../secret.txt',
      '/../secret.txt',
      '/assets/%2e%2e/secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/..%2fsecret.txt',
      '/..%2fsecret.txt',
      '/assets/%2e%2e%2fsecret.txt',
      '/assets/%252e%252e/secret.txt',
      '//assets/app-AbCd1234.js',
      '/assets//app-AbCd1234.js',
      '/assets/./app-AbCd1234.js',
      '/assets/app-AbCd1234.js/',
      '/assets/app-AbCd1234.js/.',
      '/assets/app-AbCd1234.JS',
      '/ASSETS/app-AbCd1234.js',
      '/%61ssets/app-AbCd1234.js',
      '/assets/app-AbCd1234.js%00.png',
      '/assets/app-AbCd1234.js%2500',
      '/assets/app-AbCd1234.js;x=1',
      '/assets/app-AbCd1234.js%20',
      '/assets\\app-AbCd1234.js',
      '/assets/app-AbCd1234.js.map',
      '/assets/',
      '/assets',
      '/.env',
      '/%2eenv',
      '/notes.txt',
      '/index.htm',
      '/index.html/',
      '/INDEX.HTML',
      '/index.html%2f..%2fsecret.txt',
      '/favicon.ico/',
      '/dist/index.html',
      '/' + 'a'.repeat(4000),
    ];
    for (const path of tricks) {
      const noTok = await call(s.srv, { path, token: null });
      expectError(noTok, 401, 'auth.required');
      expect(noTok.headers['www-authenticate']).toEqual(['Bearer']);
      const tok = await call(s.srv, { path });
      expectError(tok, 404, 'not.found');
      expectClean(noTok.rawHead + '\n' + noTok.body + '\n' + tok.rawHead + '\n' + tok.body, cn, path);
    }
  });

  it('E120 a raw NUL byte or a control byte in the path never reaches a file: an error, never 200, no canary', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    for (const path of ['/assets/app\u0000.js', '/\u0000', '\\assets/app-AbCd1234.js', '/assets/\u0001', '/assets/app-AbCd1234.js\u007f']) {
      const r = await rawRequest(s.srv.port, Buffer.from(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${s.srv.port}\r\nConnection: close\r\n\r\n`, 'latin1'));
      expect(r.status === 200, JSON.stringify(path)).toBe(false);
      expect(r.body).not.toContain(SECRET);
      expect(r.body).not.toContain('console.log');
    }
  });

  it('E120 methods: HEAD stays 405, OPTIONS is 403 with no CORS header, PUT/PATCH 405, POST without Origin 403, POST with Origin and no token 401', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    for (const path of ['/', JS, FONT]) {
      const head = await call(s.srv, { method: 'HEAD', path, token: null });
      expect(head.status, `HEAD ${path}`).toBe(405);
      expect(head.body).toBe('');
      expectError(await call(s.srv, { method: 'OPTIONS', path, token: null, headers: { 'Access-Control-Request-Method': 'GET', Origin: 'http://evil.example' } }), 403, 'origin.invalid');
      for (const m of ['PUT', 'PATCH', 'TRACE']) expect((await call(s.srv, { method: m, path, token: null })).status, `${m} ${path}`).toBe(405);
      expectError(await call(s.srv, { method: 'POST', path, token: null, origin: null, json: {} }), 403, 'origin.invalid');
      expectError(await call(s.srv, { method: 'POST', path, token: null, json: {} }), 401, 'auth.required');
      const withTok = await call(s.srv, { method: 'POST', path, json: {} });
      expect([404, 405]).toContain(withTok.status);
      expect(withTok.body).not.toContain('Atlas UI');
      const del = await call(s.srv, { method: 'DELETE', path, json: {} });
      expect([404, 405]).toContain(del.status);
    }
    // an override header does not turn a POST into a GET
    const ov = await call(s.srv, { method: 'POST', path: '/', token: null, json: {}, headers: { 'X-HTTP-Method-Override': 'GET' } });
    expect(ov.status).not.toBe(200);
  });

  it('E120 ETag: when the server sends one, If-None-Match with it may answer 304 with no body; either way no 5xx and the same security headers (304 is OPTIONAL)', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const first = await call(s.srv, { path: JS, token: null });
    expect(first.status).toBe(200);
    const etag = header(first, 'etag');
    if (etag === undefined) return; // optional
    const second = await call(s.srv, { path: JS, token: null, headers: { 'If-None-Match': etag } });
    expect([200, 304]).toContain(second.status);
    if (second.status === 304) expect(second.body).toBe('');
    expect(header(second, 'x-content-type-options')).toBe('nosniff');
    const other = await call(s.srv, { path: JS, token: null, headers: { 'If-None-Match': '"nope"' } });
    expect(other.status).toBe(200);
  });

  it('E120 a static session never leaks a machine path, the token, a sentinel or the files that must stay out', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    drainLog();
    for (const path of ['/', JS, CSS, FONT, '/favicon.svg', '/.env', '/notes.txt', '/nope']) await call(s.srv, { path, token: null });
    await call(s.srv, { path: '/api/session' });
    const cn = canaries(s.root, s.token, [SECRET, DOTFILE, 'ATLAS-TXT-CANARY']);
    cn.patterns = cn.patterns.filter((p) => String(p) !== String(/Error: /));
    for (const r of drainLog()) {
      // the UI files themselves are fixed text with no path; the scan covers the head and the body of every answer
      expectClean(r.rawHead + '\n' + r.body, cn, `${r.status}`);
      noCookieOrCors(r);
    }
  });

  it('E120 several clients at once get the same bytes (the answer comes from memory, not from a file read per request)', async () => {
    const { dist } = await makeDist();
    const s = await start({ deps: { staticRoot: dist } });
    const rs = await Promise.all(Array.from({ length: 20 }, () => call(s.srv, { path: JS, token: null })));
    for (const r of rs) expect(sha(r.body)).toBe(sha('console.log("ui");\n'));
  });
});

// ====================================================================================================================
describe('no usable dist: the old status page (D-W3 fallback)', () => {
  const STATUS = 'System Atlas is running';

  async function statusPageCase(staticRoot: string): Promise<void> {
    const errs: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      errs.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const s = await start({ deps: { staticRoot } });
      const r = await call(s.srv, { path: '/', token: null });
      expect(r.status).toBe(200);
      expect(r.body).toContain(STATUS);
      expect(header(r, 'content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'");
      expect(header(r, 'cache-control')).toBe('no-store');
      // no asset is served either, and the API is untouched
      expectError(await call(s.srv, { path: JS, token: null }), 401, 'auth.required');
      expectError(await call(s.srv, { path: JS }), 404, 'not.found');
      expect(json(await call(s.srv, { path: '/api/session' })).apiVersion).toBe(1);
      // a hint on stderr (one line, no token): the user learns why the page is not the UI
      expect(errs.some((l) => /static|dist|UI/i.test(l) && !l.includes(s.token))).toBe(true);
      expect(errs.every((l) => !l.includes(s.token))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }

  it('E120 a missing dist folder: the server starts, `/` is the status page, a stderr hint', async () => {
    const parent = await tmp('atlas-ui-');
    await statusPageCase(join(parent, 'no-such-dist'));
  });

  it('E120 a dist without index.html: the status page, and its assets are NOT served', async () => {
    const { dist } = await makeDist({ skipIndex: true });
    await statusPageCase(dist);
  });

  it('E120 an empty dist: the status page', async () => {
    const parent = await tmp('atlas-ui-');
    await mkdir(join(parent, 'dist'));
    await statusPageCase(join(parent, 'dist'));
  });

  it('E120 default root is `packages/web/dist`: when it was built `/` serves its index.html, when not it is the status page', async () => {
    const built = join(REPO, 'packages', 'web', 'dist', 'index.html');
    const s = await start({ real: ['staticRoot'] }); // `real`: no staticRoot given, the server's own default is used
    const r = await call(s.srv, { path: '/', token: null });
    expect(r.status).toBe(200);
    if (existsSync(built)) {
      expect(r.body).toBe(readFileSync(built, 'utf8'));
      expect(header(r, 'content-security-policy')).toBe(UI_CSP);
    } else {
      expect(r.body).toContain(STATUS);
    }
  });
});
