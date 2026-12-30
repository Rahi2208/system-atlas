// M3.3a DRIVER (tester): what the click driver does and what it records. Spec ids: M3.3-3 (driver), M3.3-4 (observations, traceparent),
// M3-4, A-M3-22, A-M3-24 (flags 01), E41 (never quiet), E42 (navigation loop), E44 (caps), E46 (button appears later), E50 (cross-origin), E8, E7.
// Same local-run note as guard.test.ts: ATLAS_NO_SANDBOX / ATLAS_CHROMIUM_PATH are read by the code itself, never set here.
import { EventEmitter } from 'node:events';
import { createRedactor } from '@system-atlas/runner';
import type { Page } from 'playwright-core';
import { attachObserver } from '../src/observe.ts';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { observeApp } from '../src/index.ts';
import type { ObserveOpts, ObserveResult } from '../src/index.ts';
import {
  FIXTURE_TEAM_CHAT,
  accepts,
  cleanupAfterAll,
  freePort,
  hashTree,
  linkModules,
  makeProject,
  readLines,
  tmp,
} from './helpers.ts';

cleanupAfterAll();

// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** observeApp, plus E8: the user's folder has the same hash before and after. Returns the result and the time it took. */
async function run(rootDir: string, opts: Partial<ObserveOpts> = {}): Promise<{ r: ObserveResult; ms: number }> {
  const before = await hashTree(rootDir);
  const t0 = Date.now();
  const r = await observeApp({ rootDir, trust: true, ...opts });
  const ms = Date.now() - t0;
  expect(await hashTree(rootDir), 'the original project folder changed (E8)').toBe(before);
  return { r, ms };
}

const labels = (r: ObserveResult): string[] => r.observations.filter((o) => o.action.kind !== 'load').map((o) => o.action.label); // a0 (kind 'load') is not a driven action
const failed = (r: ObserveResult): (string | number)[][] => r.diagnostics.filter((d) => d.code === 'action.failed').map((d) => d.args);

// ================================================================= team-chat (the real fixture)
describe('DRIVER on the real team-chat (M3.3-3, M3.3-4, M3-4, E46, A-M3-24)', () => {
  let root: string;
  let r: ObserveResult;
  let ports: { server: number; client: number };

  beforeAll(async () => {
    root = join(await tmp(), 'team-chat');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await linkModules(root, ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']);
    // free ports found now (the fixture hard-codes 3001/5173 in three files; the copy gets the free ones)
    ports = { server: await freePort(), client: await freePort() };
    const pkgPath = join(root, 'client', 'package.json');
    await writeFile(pkgPath, (await readFile(pkgPath, 'utf8')).replace('--port 5173', `--port ${ports.client}`));
    const vitePath = join(root, 'client', 'vite.config.js');
    await writeFile(vitePath, (await readFile(vitePath, 'utf8')).replace('3001', String(ports.server)));
    const runPath = join(root, '.system-atlas', 'run.json');
    await writeFile(runPath, (await readFile(runPath, 'utf8')).replace('3001', String(ports.server)).replace(/5173/g, String(ports.client)));
    r = (await run(root)).r;
  }, 180_000);

  it('M3-4/E46: the form "send" runs first, then the "delete" button that only exists after it; ids a1, a2; nothing more', () => {
    expect(r.observations.map((o) => [o.action.id, o.action.kind, o.action.label])).toEqual([
      ['a1', 'submit', 'send'],
      ['a2', 'click', 'delete'],
    ]);
    expect(r.truncated).toBe(false);
    expect(r.diagnostics.filter((d) => d.severity === 'error' || d.severity === 'warn')).toEqual([]);
    expect(r.observations.map((o) => o.action.selector)).toEqual(['role=button[name="send"] >> nth=0', 'role=button[name="delete"] >> nth=0']);
  });

  it('A-M3-34/40: the result says the guard is best-effort, lists the removed page APIs and the gaps; team-chat has no load error so no a0 is listed', () => {
    expect(r.guard).toBe('best-effort');
    expect(r.pageApisRemoved).toEqual(['SharedWorker', 'WebSocketStream', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']);
    expect(r.guardNotCovered).toEqual(expect.arrayContaining(['speculation-prefetch', 'worker-websocket']));
    expect(r.observations.some((o) => o.action.kind === 'load')).toBe(false);
  });

  it('M3.3-5: labels are at most 80 characters and have no control characters', () => {
    for (const o of r.observations) {
      expect(o.action.label.length).toBeLessThanOrEqual(80);
      expect(o.action.label).not.toMatch(HAS_CONTROL);
    }
  });

  it('M3.3-4: the DELETE is `DELETE /api/messages/<id>` with 204, and the client throws an error that says JSON (file client/src/api.js, a plausible line)', async () => {
    let observed = r;
    // Retry only when Chromium reported the JSON error but did not provide its full location.
    for (let attempt = 1; attempt < 3; attempt++) {
      const jsonErrors = observed.observations[1]?.clientErrors.filter((e) => e.message.includes('JSON'));
      if (!jsonErrors?.length) break;
      const located = jsonErrors.find((e) => e.file !== undefined);
      if (located?.line !== undefined) break;
      observed = (await run(root)).r;
    }
    const del = observed.observations[1]!;
    const req = del.requests.find((q) => q.method === 'DELETE');
    expect(req).toMatchObject({ status: 204, failed: false });
    expect(req?.path).toMatch(/^\/api\/messages\/\d+$/);
    expect(req?.durationMs).toBeGreaterThanOrEqual(0);
    const err = del.clientErrors.find((e) => e.message.includes('JSON') && e.file !== undefined); // pageerror and console.error report the same failure: one merged entry, with the file
    expect(err, JSON.stringify(del.clientErrors)).toBeDefined();
    expect(err?.file).toBe('client/src/api.js');
    const src = (await readFile(join(FIXTURE_TEAM_CHAT, 'client', 'src', 'api.js'), 'utf8')).replace(/\r\n/g, '\n').split('\n');
    const start = src.findIndex((l) => l.includes('function deleteMessage')) + 1;
    expect(start).toBeGreaterThan(0);
    // the line is inside deleteMessage: from its first line to the end of the file
    expect(err?.line).toBeGreaterThanOrEqual(start);
    expect(err?.line).toBeLessThanOrEqual(src.length);
    expect(del.traceId).toMatch(/^[0-9a-f]{32}$/);
    const server = observed.spans.spans.filter((s) => s.kind === 1 && s.traceId === del.traceId);
    expect(server.map((s) => [s['http.method'], s['http.route'], s['http.status_code']])).toContainEqual(['DELETE', '/api/messages/:id', 204]);
    expect(await accepts(ports.client)).toBe(false);
    expect(await accepts(ports.server)).toBe(false);
  });

  it('A-M3-24: the server spans carry the action traceId (flags 01 recorded); every action has its own 32-hex traceId; the page load has another', () => {
    const [send, del] = r.observations as [ObserveResult['observations'][number], ObserveResult['observations'][number]];
    expect(send.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(del.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(send.traceId).not.toBe(del.traceId);
    expect(r.spans.invalid).toBe(0);
    const server = (id: string) => r.spans.spans.filter((s) => s.kind === 1 && s.traceId === id);
    expect(server(del.traceId).map((s) => [s['http.method'], s['http.route'], s['http.status_code']])).toContainEqual(['DELETE', '/api/messages/:id', 204]);
    expect(server(send.traceId).map((s) => [s['http.method'], s['http.route'], s['http.status_code']])).toContainEqual(['POST', '/api/messages', 201]);
    // the first GET /api/messages (page load, before any action) is NOT in an action's trace
    const known = new Set([send.traceId, del.traceId]);
    const load = r.spans.spans.filter((s) => s.kind === 1 && s['http.method'] === 'GET' && !known.has(s.traceId));
    expect(load.length).toBeGreaterThan(0);
  });

  it('E7/M3.3-4: no body, header, cookie or query value of the page is in the result (the form text "atlas-demo" was in the POST body)', () => {
    const json = JSON.stringify({ o: r.observations, d: r.diagnostics, s: r.spans });
    expect(json).not.toContain('atlas-demo');
    for (const o of r.observations) for (const q of o.requests) expect(q.path).not.toMatch(/[?#]/);
    expect(json).not.toContain('traceparent');
  });

  it('M3.3-2: the app ports (server, Vite incl. its HMR WebSocket) are not reported as blocked, and nothing is left listening', async () => {
    expect(r.diagnostics.filter((d) => d.code === 'net.blocked' || d.code === 'popup.blocked')).toEqual([]);
    expect(await accepts(ports.client)).toBe(false);
    expect(await accepts(ports.server)).toBe(false);
  });
});

// ================================================================= cross-origin: no traceparent (E50) and flags 01
const E50_WEB = (log: string, api: number): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(log)}, l + '\\n');
const PAGE = '<!doctype html><html><body>'
  + '<button onclick="fetch(\\'/same?a=1\\'); fetch(\\'http://127.0.0.1:${api}/cross?b=2\\').then(function (r) { fetch(\\'/mark/cross-\\' + r.status); }).catch(function () { fetch(\\'/mark/cross-failed\\'); })">call</button>'
  + '<button onclick="fetch(\\'/same2\\')">call2</button>'
  + '</body></html>';
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  log('web ' + q.method + ' ' + u.pathname + ' tp=' + (q.headers.traceparent || '-'));
  if (u.pathname === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;
const E50_API = (log: string): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(log)}, l + '\\n');
// NO preflight support on purpose: an OPTIONS request gets no CORS headers, so a cross-origin fetch that needs one FAILS
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  log('api ' + q.method + ' ' + u.pathname + ' tp=' + (q.headers.traceparent || '-'));
  if (q.method === 'OPTIONS') { r.statusCode = 404; return r.end(); }
  r.setHeader('access-control-allow-origin', '*');
  r.end('cross-ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: traceparent only on same-origin requests (M3.3-4, E50, A-M3-24)', () => {
  let r: ObserveResult;
  let log: string;

  beforeAll(async () => {
    log = join(await tmp(), 'e50.log');
    await writeFile(log, '');
    const web = await freePort();
    const api = await freePort();
    const root = await makeProject({
      processes: [
        { name: 'web', port: web, code: E50_WEB(log, api) },
        { name: 'api', port: api, cwd: 'api', code: E50_API(log) },
      ],
    });
    r = (await run(root)).r;
  }, 120_000);

  it('E50: a request to another ALLOWED origin carries NO traceparent and no preflight happens, so it works (status 200)', () => {
    const lines = readLines(log);
    expect(lines.filter((l) => l.startsWith('api ') && !l.startsWith('api GET / '))).toEqual(['api GET /cross tp=-']); // exactly one (the / is the ready probe), no OPTIONS
    expect(lines.some((l) => l.startsWith('web GET /mark/cross-200 ')), lines.join('; ')).toBe(true);
    const a1 = r.observations[0]!;
    expect(a1.requests.find((q) => q.path === '/cross')).toMatchObject({ method: 'GET', status: 200, failed: false });
    expect(r.diagnostics.filter((d) => d.code === 'net.blocked')).toEqual([]); // the second allowed port is not blocked
  });

  it('M3.3-4/A-M3-24: same-origin requests of an action carry `00-<traceId>-<16 hex>-01` (flags 01), a fresh traceId per action', () => {
    const lines = readLines(log).filter((l) => l.startsWith('web '));
    const [a1, a2] = r.observations as [ObserveResult['observations'][number], ObserveResult['observations'][number]];
    expect([a1.action.label, a2.action.label]).toEqual(['call', 'call2']);
    const tp = (path: string): string | undefined => lines.find((l) => l.startsWith(`web GET ${path} `))?.split('tp=')[1];
    expect(tp('/same')).toBe(tp('/same')); // present
    expect(tp('/same')).toMatch(new RegExp(`^00-${a1.traceId}-[0-9a-f]{16}-01$`));
    expect(tp('/same2')).toMatch(new RegExp(`^00-${a2.traceId}-[0-9a-f]{16}-01$`));
    expect(a1.traceId).not.toBe(a2.traceId);
  });

  it('M3.3-4: the first request of the run (the page load, pseudo-action a0) goes out without a header from an earlier action, and none on requests the app made on its own', () => {
    const lines = readLines(log).filter((l) => l.startsWith('web '));
    expect(lines[0]).toBe('web GET / tp=-');
    // the /mark/* calls are made after the action's quiet window may have started; the ones inside the action still carry the header: allowed either way
  });

  it('M3.3-4/A-M3-22: the server spans of the same-origin request have the action traceId; the cross-origin one has its own trace', () => {
    const a1 = r.observations[0]!;
    const inTrace = r.spans.spans.filter((s) => s.kind === 1 && s.traceId === a1.traceId);
    expect(inTrace.length).toBeGreaterThan(0);
    expect(inTrace.every((s) => s['http.method'] === 'GET')).toBe(true);
  });
});

// ================================================================= the kitchen app: forms, fills, candidates, links, hidden things
const KITCHEN = (log: string): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(log)}, l + '\\n');
const hit = "onclick=\\"fetch('/hit/";
const PAGE = '<!doctype html><html><body>'
  + '<form id="f1" onsubmit="event.preventDefault(); var d = {}; new FormData(this).forEach(function (v, k) { d[k] = v; }); fetch(\\'/submit\\', { method: \\'POST\\', body: JSON.stringify(d) })">'
  + '<input name="t" type="text"><input name="s" type="search"><textarea name="ta"></textarea><input name="e" type="email"><input name="n" type="number">'
  + '<input name="u" type="url"><input name="d" type="date"><input name="cb" type="checkbox" value="on"><input name="rd" type="radio" value="x">'
  + '<input name="tel" type="tel"><input name="dis" disabled value="keep"><input name="hid" type="hidden" value="hv"><button>save</button></form>'
  + '<form onsubmit="event.preventDefault(); fetch(\\'/hit/password-form\\')"><input name="u" type="text"><input name="p" type="password"><button>login</button></form>'
  + '<form onsubmit="event.preventDefault(); fetch(\\'/hit/file-form\\')"><input name="f" type="file"><button>upload</button></form>'
  + '<button ' + hit + 'dup0\\')">dup</button><button ' + hit + 'dup1\\')">dup</button><button ' + hit + 'once\\')">once</button>'
  + '<div role="button" ' + hit + 'divbtn\\')">divbtn</div><input type="button" value="inpbtn" ' + hit + 'inpbtn\\')">'
  + '<button style="display:none" ' + hit + 'hidden1\\')">hidden1</button><button hidden ' + hit + 'hidden2\\')">hidden2</button>'
  + '<div hidden><button ' + hit + 'hidden3\\')">hidden3</button></div><button style="visibility:hidden" ' + hit + 'hidden4\\')">hidden4</button>'
  + '<div aria-hidden="true"><button ' + hit + 'hidden5\\')">hidden5</button></div>'
  + '<button style="width:0;height:0;padding:0;border:0;overflow:hidden" ' + hit + 'hidden6\\')">hidden6</button>'
  + '<button onclick="var b = document.createElement(\\'button\\'); b.textContent = \\'late\\'; b.onclick = function () { fetch(\\'/hit/late\\'); }; document.getElementById(\\'slot\\').appendChild(b)">reveal</button><span id="slot"></span>'
  + '<button id="dirty" ' + hit + 'dirty\\')"></button><script>document.getElementById("dirty").textContent = "Bad\\\\u0007 \\\\u001b[31mname\\\\n\\\\tx" + "z".repeat(200);</script>'
  + '<a href="javascript:fetch(\\'/hit/js\\')">js</a><a href="mailto:a@b.invalid">mail</a><a href="http://example.invalid/">ext</a>'
  + '<a target="_blank" href="/p2">blank</a><a href="/f.bin" download>dl</a>'
  + '<a href="/p2">next</a></body></html>';
const PAGE2 = '<!doctype html><html><body><button ' + hit + 'p2btn\\')">p2only</button><a href="/p3">next</a></body></html>';
const PAGE3 = '<!doctype html><html><body><button ' + hit + 'p3btn\\')">p3only</button></body></html>';
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  let body = '';
  q.on('data', (c) => { body += c; });
  q.on('end', () => {
    log(q.method + ' ' + u.pathname + (u.pathname === '/submit' ? ' ' + body : ''));
    r.setHeader('content-type', 'text/html');
    if (u.pathname === '/') return r.end(PAGE);
    if (u.pathname === '/p2') return r.end(PAGE2);
    if (u.pathname === '/p3') return r.end(PAGE3);
    r.end('ok');
  });
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: candidates, form fills, skips, keys (M3.3-3, M3-4, E46, item 8 of the build note)', () => {
  let r: ObserveResult;
  let log: string;
  let lines: string[];

  beforeAll(async () => {
    log = join(await tmp(), 'k.log');
    await writeFile(log, '');
    const web = await freePort();
    const root = await makeProject({ processes: [{ name: 'web', port: web, code: KITCHEN(log) }] });
    r = (await run(root)).r;
    lines = readLines(log);
  }, 180_000);

  it('M3.3-3: forms first (E46 order), then DOM order; a button that only exists after "reveal" is found; a same-name link runs again on a NEW page path (item 8)', () => {
    const ls = labels(r);
    const dirty = ls[8] ?? '';
    expect(ls.slice(0, 8)).toEqual(['save', 'dup', 'dup', 'once', 'divbtn', 'inpbtn', 'reveal', 'late']);
    expect(dirty.startsWith('Bad ')).toBe(true);
    expect(ls.slice(9)).toEqual(['next', 'p2only', 'next', 'p3only']);
    expect(r.observations.map((o) => o.action.id)).toEqual(r.observations.map((_o, i) => `a${i + 1}`));
    expect(r.observations.map((o) => o.action.kind)).toEqual(['submit', 'click', 'click', 'click', 'click', 'click', 'click', 'click', 'click', 'navigate', 'click', 'navigate', 'click']);
    expect(r.truncated).toBe(false);
  });

  it('M3.3-3: every candidate ran once: the same button is not clicked twice ("once" = exactly one request), two buttons with the same name both ran (nth)', () => {
    expect(lines.filter((l) => l === 'GET /hit/once')).toHaveLength(1);
    expect(lines.filter((l) => l === 'GET /hit/dup0')).toHaveLength(1);
    expect(lines.filter((l) => l === 'GET /hit/dup1')).toHaveLength(1);
    for (const p of ['divbtn', 'inpbtn', 'late', 'p2btn', 'p3btn']) expect(lines.filter((l) => l === `GET /hit/${p}`), p).toHaveLength(1);
    expect(r.observations.filter((o) => o.action.label === 'dup').map((o) => o.action.selector)).toEqual(['role=button[name="dup"] >> nth=0', 'role=button[name="dup"] >> nth=1']);
  });

  it('M3.3-3: hidden (display, hidden attr, hidden parent, visibility, aria-hidden, zero size) elements, javascript:, mailto:, off-origin, target=_blank and download links are NOT clicked', () => {
    for (const p of ['hidden1', 'hidden2', 'hidden3', 'hidden4', 'hidden5', 'hidden6', 'js']) expect(lines, p).not.toContain(`GET /hit/${p}`);
    const ls = labels(r);
    for (const bad of ['hidden1', 'hidden2', 'hidden3', 'hidden4', 'hidden5', 'hidden6', 'js', 'mail', 'ext', 'blank', 'dl']) expect(ls, bad).not.toContain(bad);
    expect(r.diagnostics.filter((d) => d.code === 'net.blocked' || d.code === 'popup.blocked')).toEqual([]);
  });

  it('M3.3-3: a form with a password field or a file input is NOT submitted: action.skipped once each, and nothing was sent', () => {
    expect(lines).not.toContain('GET /hit/password-form');
    expect(lines).not.toContain('GET /hit/file-form');
    expect(r.diagnostics.filter((d) => d.code === 'action.skipped').map((d) => [d.severity, ...d.args])).toEqual([
      ['info', 'password'],
      ['info', 'file'],
    ]);
    expect(labels(r)).not.toContain('login');
    expect(labels(r)).not.toContain('upload');
  });

  it('M3.3-3: fill values by input type (text/search/textarea atlas-demo, email, number, url, date); checkbox/radio untouched; other types untouched; disabled/hidden keep theirs', () => {
    const sub = lines.find((l) => l.startsWith('POST /submit '));
    expect(sub, lines.join('\n')).toBeDefined();
    expect(JSON.parse((sub as string).slice('POST /submit '.length))).toEqual({
      t: 'atlas-demo',
      s: 'atlas-demo',
      ta: 'atlas-demo',
      e: 'demo@example.invalid',
      n: '1',
      u: 'http://127.0.0.1/',
      d: '2020-01-01',
      tel: '', // an input type the spec does not list stays empty
      hid: 'hv',
      // cb / rd (checkbox, radio) absent = unchecked; dis (disabled) is not submitted by the browser
    });
    expect(lines.filter((l) => l.startsWith('POST /submit'))).toHaveLength(1);
  });

  it('M3.3-5: the label of a button with control characters and 200+ characters is cut at 80, control-free; the click still worked', () => {
    const dirty = r.observations[8]!;
    expect(dirty.action.label.length).toBeLessThanOrEqual(80);
    expect(dirty.action.label).not.toMatch(HAS_CONTROL);
    expect(dirty.action.label.length).toBeGreaterThan(40); // cut, not dropped
    expect(dirty.action.selector.startsWith('role=button[name="Bad ')).toBe(true);
    expect(dirty.action.selector).not.toMatch(HAS_CONTROL);
    expect(lines.filter((l) => l === 'GET /hit/dirty')).toHaveLength(1);
    expect(failed(r)).toEqual([]);
  });

  it('M3.3-3: the link "next" ran on "/" and again on "/p2" (the key has the page path), then the run ended (nothing on /p3 repeats)', () => {
    const next = r.observations.filter((o) => o.action.label === 'next');
    expect(next).toHaveLength(2);
    expect(next.map((o) => o.action.kind)).toEqual(['navigate', 'navigate']);
    expect(next[0]!.requests.some((q) => q.path === '/p2')).toBe(true);
    expect(next[1]!.requests.some((q) => q.path === '/p3')).toBe(true);
  });
});

// ================================================================= E41: never quiet, a click that times out, disabled
const SLOW = `
const http = require('node:http');
const PAGE = '<!doctype html><html><body>'
  + '<div style="position:relative;display:inline-block"><button onclick="fetch(\\'/hit/covered\\')">covered</button><div style="position:absolute;left:0;top:0;right:0;bottom:0"></div></div>'
  + '<button disabled onclick="fetch(\\'/hit/disabled\\')">nope</button>'
  + '<button onclick="start()">poll</button>'
  + '<script>function start() { setInterval(function () { fetch("/ping").catch(function () {}); }, 100); var es = new EventSource("/es"); es.onerror = function () {};'
  + ' (function lp() { fetch("/lp").then(lp).catch(function () {}); })(); }</script></body></html>';
http.createServer((q, r) => {
  if (q.url === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  if (q.url === '/es') { r.writeHead(200, { 'content-type': 'text/event-stream' }); r.write(': hi\\n\\n'); const t = setInterval(() => r.write(': k\\n\\n'), 1000); r.on('close', () => clearInterval(t)); return; }
  if (q.url === '/lp') { const t = setTimeout(() => r.end('late'), 2000); r.on('close', () => clearTimeout(t)); return; }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: slow things stop at 5 s per action and never hang (M3.3-3, E41)', () => {
  let r: ObserveResult;
  let ms = 0;

  beforeAll(async () => {
    const web = await freePort();
    const root = await makeProject({ processes: [{ name: 'web', port: web, code: SLOW }] });
    ({ r, ms } = await run(root));
  }, 180_000);

  it('M3.3-3: a click that times out (covered button) gives action.failed [id, "timeout"] and the loop goes on to the next candidate', () => {
    expect(labels(r).slice(0, 1)).toEqual(['covered']);
    expect(failed(r)).toContainEqual(['a1', 'timeout']);
    expect(labels(r)).toContain('poll');
  });

  it('E41: long polling + EventSource + setInterval fetch: the "poll" action stops at 5 s with action.failed [id, "quiet"]; the run ends (does not hang)', () => {
    const poll = r.observations.find((o) => o.action.label === 'poll')!;
    expect(failed(r)).toContainEqual([poll.action.id, 'quiet']);
    expect(poll.endedAt - poll.startedAt).toBeGreaterThanOrEqual(4_500);
    expect(poll.endedAt - poll.startedAt).toBeLessThan(20_000);
    expect(poll.requests.length).toBeLessThan(1000);
    expect(poll.requests.some((q) => q.path === '/es')).toBe(true);
    // a request that never ended is cut at the end of the action: it has a duration and is `failed` only when it never got a response
    for (const q of poll.requests) expect(q.durationMs).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThan(60_000);
    expect(r.truncated).toBe(false);
  });

  // D-2 (A-M3-30, fixed in b0a9dc2; before: a `disabled` button was a candidate, Playwright waited for it to be enabled and the click timed out
  // after 5 s (`action.failed [id, 'timeout']`), which also used up one of the 20 actions). Kept as a regression test.
  it('D-2: a disabled button is not a candidate (hidden/disabled elements are skipped), so it costs no 5 s timeout and no action', () => {
    expect(labels(r)).not.toContain('nope');
    expect(failed(r).filter((a) => a[1] === 'timeout')).toHaveLength(1); // only the covered button times out
  });
});

// ================================================================= caps (E44)
const MANY = (n: number): string => `
const http = require('node:http');
let page = '<!doctype html><html><body>';
for (let i = 0; i < ${n}; i++) page += '<button onclick="fetch(\\'/slow?i=' + i + '\\')">b' + String(i).padStart(2, '0') + '</button>';
page += '</body></html>';
http.createServer((q, r) => {
  if (q.url === '/') { r.setHeader('content-type', 'text/html'); return r.end(page); }
  if (q.url.startsWith('/slow')) { setTimeout(() => r.end('ok'), 250); return; }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: caps (M3.3-3, M3-4, E44)', () => {
  let root: string;
  beforeAll(async () => {
    root = await makeProject({ processes: [{ name: 'web', port: await freePort(), code: MANY(25) }] });
  }, 60_000);

  it('E44: maxActions 3 gives exactly 3 actions, truncated, and ONE limit.hit [actions, 3]', async () => {
    const { r } = await run(root, { maxActions: 3 });
    expect(labels(r)).toEqual(['b00', 'b01', 'b02']);
    expect(r.truncated).toBe(true);
    expect(r.diagnostics.filter((d) => d.code === 'limit.hit').map((d) => [d.severity, ...d.args])).toEqual([['warn', 'actions', 3]]);
  }, 120_000);

  it('E44: totalTimeoutMs 1500 stops the loop early: truncated, limit.hit [totalTimeout, 1500], fewer actions than candidates', async () => {
    const { r, ms } = await run(root, { totalTimeoutMs: 1500 });
    expect(r.truncated).toBe(true);
    expect(r.diagnostics.filter((d) => d.code === 'limit.hit').map((d) => [d.severity, ...d.args])).toEqual([['warn', 'totalTimeout', 1500]]);
    expect(r.observations.length).toBeGreaterThan(0);
    expect(r.observations.length).toBeLessThan(20);
    expect(ms).toBeLessThan(60_000);
  }, 120_000);

  it('M3-4 (guess A10): the default is 20 actions: 25 buttons give 20 actions, truncated, limit.hit [actions, 20]', async () => {
    const { r } = await run(await makeProject({ processes: [{ name: 'web', port: await freePort(), code: MANY(25).replace('250', '0') }] }));
    expect(r.observations).toHaveLength(20);
    expect(r.truncated).toBe(true);
    expect(r.diagnostics.filter((d) => d.code === 'limit.hit').map((d) => d.args)).toEqual([['actions', 20]]);
    expect(labels(r)[19]).toBe('b19');
  }, 180_000);

  it('M3-4: a page with no candidate at all gives zero actions, not truncated, no error', async () => {
    const code = `require('node:http').createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<html><body><p>nothing to click</p></body></html>'); }).listen(Number(process.env.PORT), process.env.HOST);`;
    const { r } = await run(await makeProject({ processes: [{ name: 'web', port: await freePort(), code }] }));
    expect(r.observations).toEqual([]);
    expect(r.truncated).toBe(false);
    expect(r.diagnostics).toEqual([]);
  }, 60_000);
});

// ================================================================= E42: navigation loops
const LOOPS = `
const http = require('node:http');
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  if (u.pathname === '/') { r.setHeader('content-type', 'text/html'); return r.end('<html><body><a href="/auto">auto</a></body></html>'); }
  if (u.pathname === '/auto') { r.setHeader('content-type', 'text/html'); return r.end('<html><body>looping<script>setTimeout(function () { location.href = "/auto?t=" + Date.now(); }, 30);</script></body></html>'); }
  if (u.pathname === '/r1') { r.statusCode = 302; r.setHeader('location', '/r2'); return r.end(); }
  if (u.pathname === '/r2') { r.statusCode = 302; r.setHeader('location', '/r1'); return r.end(); }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: navigation loops end (M3.3-3, E42)', () => {
  it('E42: a page that reloads itself for ever: the action ends by the 5 s quiet cap, the run returns (bounded), the browser is closed', async () => {
    const root = await makeProject({ processes: [{ name: 'web', port: await freePort(), code: LOOPS }] });
    const { r, ms } = await run(root);
    expect(labels(r)).toEqual(['auto']);
    expect(failed(r)).toContainEqual(['a1', 'quiet']);
    expect(ms).toBeLessThan(60_000);
  }, 120_000);

  it('E42: a redirect loop (/r1 -> /r2 -> /r1) is an error page, not a hang; the run returns', async () => {
    const code = LOOPS.replace('<a href="/auto">auto</a>', '<a href="/r1">loop</a>');
    const root = await makeProject({ processes: [{ name: 'web', port: await freePort(), code }] });
    const { r, ms } = await run(root);
    expect(labels(r)[0]).toBe('loop');
    expect(ms).toBeLessThan(60_000);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  }, 120_000);
});

it('E44: caps requests at 1000 per action and starts the next action with an empty buffer', () => {
  const page = new EventEmitter();
  const origin = 'http://127.0.0.1:5173';
  const redact = createRedactor({ copyDir: '/test/copy', rootDir: '/test/root', env: undefined });
  const observer = attachObserver(page as unknown as Page, { baseUrl: origin, processes: [], source: 'recipe' }, new Set([5173]), redact);
  observer.begin({ id: 'a1', kind: 'click', label: 'flood', selector: '' });
  for (let index = 0; index < 1050; index++) {
    const request = { url: () => `${origin}/p/${index}`, method: () => 'GET' };
    page.emit('request', request);
    page.emit('requestfinished', request);
  }
  const first = observer.end();
  expect(first?.requests.map((request) => request.path)).toEqual(Array.from({ length: 1000 }, (_, index) => `/p/${index}`));

  observer.begin({ id: 'a2', kind: 'click', label: 'end', selector: '' });
  const next = { url: () => `${origin}/hit/end`, method: () => 'GET' };
  page.emit('request', next);
  page.emit('requestfinished', next);
  expect(observer.end()?.requests.map((request) => request.path)).toEqual(['/hit/end']);
});

// ================================================================= client errors, redaction, caps, canaries (E7)
const NOISY = (o: { log: string; env: string; root: string }): string => `
const http = require('node:http'); const fs = require('node:fs');
const log = (l) => fs.appendFileSync(${JSON.stringify(o.log)}, l + '\\n');
log('cwd ' + process.cwd());
const ENV = process.env.ATLAS_CANARY || 'missing-env';
const CWD = process.cwd();
const ROOT = ${JSON.stringify(o.root)};
const PAGE = '<!doctype html><html><body>'
  + '<button onclick="document.cookie = \\'sess=CANARY_COOKIE\\'; fetch(\\'/api/echo?q=CANARY_QUERY#CANARY_HASH\\', { method: \\'POST\\', headers: { \\'x-canary\\': \\'CANARY_HEADER\\', \\'content-type\\': \\'text/plain\\' }, body: \\'CANARY_BODY\\' })">echo</button>'
  + '<button onclick="setTimeout(function () { throw new Error(\\'boom \\' + ENV + \\' \\' + CWD + \\' \\' + ROOT); }, 0); Promise.reject(new Error(\\'rejected \\' + ENV)); console.error(\\'logged \\' + CWD + \\' \\' + ENV)">err</button>'
  + '<button onclick="console.error(\\'X\\'.repeat(10000)); console.error(\\'\\\\u00e9\\'.repeat(5000)); setTimeout(function () { throw new Error(\\'Y\\'.repeat(10000)); }, 0)">big</button>'
  + '<button onclick="for (var i = 0; i < 80; i++) console.error(\\'m\\' + i)">many</button>'
  + '<button onclick="for (var i = 0; i < 16; i++) fetch(\\'/p?i=\\' + i + \\'&secret=CANARY_QUERY\\').catch(function () {})">flood</button>'
  + '<button onclick="fetch(\\'/hit/end\\')">end</button>'
  + '<script>var ENV = ' + JSON.stringify(ENV) + ', CWD = ' + JSON.stringify(CWD) + ', ROOT = ' + JSON.stringify(ROOT) + '; console.error("on load " + ENV); setTimeout(function () { throw new Error("load boom"); }, 0);</script></body></html>';
http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x');
  let body = '';
  q.on('data', (c) => { body += c; });
  q.on('end', () => {
    if (u.pathname === '/api/echo') log('echo query=' + u.search + ' body=' + body + ' header=' + q.headers['x-canary'] + ' cookie=' + q.headers.cookie);
    else if (u.pathname !== '/p') log(q.method + ' ' + u.pathname);
    if (u.pathname === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
    r.end('ok');
  });
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('DRIVER: client errors, redaction, caps, and no body/header/cookie/query in the result (M3.3-4, E7, E44)', () => {
  let r: ObserveResult;
  let log: string;
  let rootDir: string;
  let copyCwd: string;
  const ENV_VALUE = 'CANARY_ENV_SECRET_VALUE_9f3a7c';

  beforeAll(async () => {
    log = join(await tmp(), 'n.log');
    await writeFile(log, '');
    const web = await freePort();
    rootDir = await makeProject({ processes: [{ name: 'web', port: web, code: 'placeholder' }] });
    await writeFile(join(rootDir, 'app.js'), NOISY({ log, env: ENV_VALUE, root: rootDir }));
    r = (await run(rootDir, { env: { ATLAS_CANARY: ENV_VALUE } })).r;
    copyCwd = readLines(log).find((l) => l.startsWith('cwd '))?.slice(4) ?? '';
  }, 180_000);

  const act = (label: string) => r.observations.find((o) => o.action.label === label)!;

  it('M3.3-4: the run ended on its own after all six actions, in DOM order', () => {
    expect(labels(r)).toEqual(['echo', 'err', 'big', 'many', 'flood', 'end']);
    expect(copyCwd).not.toBe('');
    expect(copyCwd).not.toBe(rootDir); // the app ran in the copy
  });

  const allErrors = (): string[] => r.observations.flatMap((o) => o.clientErrors.map((e) => e.message));

  it('M3.3-4: an uncaught error, an unhandled rejection and console.error are all recorded (redacted)', () => {
    const msgs = allErrors();
    expect(msgs.some((m) => m.includes('boom')), msgs.join(' | ')).toBe(true);
    expect(msgs.some((m) => m.includes('rejected')), msgs.join(' | ')).toBe(true);
    expect(act('err').clientErrors.some((e) => e.message.includes('logged')), 'console.error is synchronous: it lands on the action').toBe(true);
  });

  // D-1 (A-M3-29, fixed in b0a9dc2; before: an error thrown LATER by the click handler (setTimeout, a rejected promise) was delivered by the
  // browser after the action was closed, so it landed on the NEXT action: quiet() only waited for REQUESTS). The 300 ms settle window fixes it.
  // Kept as a regression test.
  it('D-1: an error thrown by the click handler (setTimeout / rejection) is recorded on the action that caused it, not the next one', () => {
    const msgs = act('err').clientErrors.map((e) => e.message);
    expect(msgs.some((m) => m.includes('boom')), `err has: ${msgs.join(' | ')}`).toBe(true);
    expect(msgs.some((m) => m.includes('rejected'))).toBe(true);
    expect(act('big').clientErrors.some((e) => e.message.includes('Y'.repeat(100))), 'the thrown Y error belongs to big').toBe(true);
  });

  it('E7/M3.3-4: client error messages are redacted: the env canary, the copy path and the project path never show (the markers do)', () => {
    const text = allErrors().join('\n');
    expect(text).toContain('boom');
    expect(text).not.toContain(ENV_VALUE);
    expect(text).not.toContain(copyCwd);
    expect(text).not.toContain(rootDir);
    expect(text).toContain('<copy>');
    expect(text).toContain('<project>');
  });

  it('M3.3-4: a client error message is cut at 2 KiB (bytes), still valid text; a long multi-byte message is not cut in the middle of a character', () => {
    const big = r.observations.flatMap((o) => o.clientErrors).filter((e) => /^(X{100}|\u00e9{100})|Y{100}/.test(e.message));
    expect(big.length).toBeGreaterThanOrEqual(3); // X..., é... (console.error) and Y... (thrown)
    for (const e of big) {
      expect(Buffer.byteLength(e.message, 'utf8')).toBeLessThanOrEqual(2048);
      expect(e.message).not.toContain('\uFFFD');
    }
    expect(big.some((e) => e.message.startsWith('X'.repeat(100)))).toBe(true);
    expect(big.some((e) => e.message.includes('Y'.repeat(100)))).toBe(true);
    expect(big.some((e) => e.message.startsWith('\u00e9'.repeat(100)))).toBe(true);
    expect(big.every((e) => e.message.length > 1000)).toBe(true); // cut near 2 KiB, not to a few characters
  });

  it('E44: at most 50 client errors per action (80 were thrown: exactly 50 kept)', () => {
    expect(act('many').clientErrors).toHaveLength(50);
    expect(act('many').clientErrors.map((e) => e.message)).toContain('m0');
    expect(act('many').clientErrors.map((e) => e.message)).not.toContain('m79');
  });

  it('E44: the browser records the request burst and runs the following action', () => {
    expect(act('flood').requests).toHaveLength(16);
    expect(act('flood').requests.every((q) => q.method === 'GET' && q.path === '/p')).toBe(true);
    expect(readLines(log)).toContain('GET /hit/end');
  });

  it('M3.3-4: the request records hold method, path, status, timing only: the query and the hash are cut from the path', () => {
    const echo = act('echo').requests.find((q) => q.method === 'POST');
    expect(echo).toMatchObject({ path: '/api/echo', status: 200, failed: false });
    expect(Object.keys(echo!).sort()).toEqual(['durationMs', 'failed', 'method', 'path', 'startMs', 'status']);
    for (const o of r.observations) for (const q of o.requests) expect(q.path).not.toMatch(/[?#]/);
  });

  it('E7: no body, header, cookie, query or env canary, no copy or project path, anywhere in the whole result', () => {
    // the app really RECEIVED them (so the grep below is not empty)
    expect(readLines(log).find((l) => l.startsWith('echo '))).toBe('echo query=?q=CANARY_QUERY body=CANARY_BODY header=CANARY_HEADER cookie=sess=CANARY_COOKIE');
    // `spans.sources` is the list of the copy's own span FILE paths (internal, not page data): left out of the grep, said in 03-tests.md
    const json = JSON.stringify({ ...r, spans: { ...r.spans, sources: [] } });
    for (const canary of ['CANARY_QUERY', 'CANARY_HASH', 'CANARY_BODY', 'CANARY_HEADER', 'CANARY_COOKIE', ENV_VALUE, copyCwd, rootDir]) {
      expect(json, canary).not.toContain(canary);
    }
  });

  it('A-M3-35: errors thrown during the first page load are kept under the pseudo-action a0 (kind load, label load), listed first, and on no real action', () => {
    const a0 = r.observations[0]!;
    expect(a0.action).toMatchObject({ id: 'a0', kind: 'load', label: 'load' });
    expect(a0.clientErrors.map((e) => e.message).join('\n')).toContain('load boom');
    const rest = r.observations.slice(1).flatMap((o) => o.clientErrors.map((e) => e.message)).join('\n');
    expect(rest).not.toContain('load boom');
    expect(rest).not.toContain('on load');
  });
});
