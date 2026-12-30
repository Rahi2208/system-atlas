/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): E95. The app under test is hostile: it runs on the same machine and can call 127.0.0.1:<any port>.
// Part 1 (always): a hostile local process calls our API with every trick. Part 2: the same page in a REAL headless Chromium (skipped, with a reason, when none is installed).
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FINDING_FILE,
  IS_WINDOWS,
  REPO,
  RULE,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  expectNoCors,
  freePort,
  hashTree,
  newToken,
  realClearTimeout,
  realSetTimeout,
  sleepReal,
  start,
  tmp,
  waitFor,
} from './helpers.ts';
import type { Started } from './helpers.ts';
import { chromeWatch } from './chrome-note.ts';

cleanupAfterAll();
checkCorsAfterEach();

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });

let stderrLines: string[] = [];
let spy: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  stderrLines = [];
  spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: any) => {
    stderrLines.push(String(chunk));
    return true;
  }) as any);
});
afterEach(() => spy?.mockRestore());

describe('E95 part 1: a hostile local process', () => {
  it('E95: no token, a guessed token, a rebinding Host and a cross-origin POST all fail; the answers are the same for every route and carry no data; nothing was started or written', async () => {
    const s = await start({ trust: true });
    const m = me(s);
    const evil = `http://127.0.0.1:${await freePort()}`; // the hostile app's own origin: another port on the same host
    const analyzeBefore = s.calls.analyze.length;
    const tree = await hashTree(s.root);
    const guesses = ['', 'token', 'admin', 'A'.repeat(43), '0'.repeat(43), Buffer.from(s.root).toString('base64url').slice(0, 43), Buffer.from(String(m.port)).toString('base64url'), ...Array.from({ length: 50 }, () => newToken())];
    const routes: [string, string][] = [['GET', '/api/graph'], ['GET', '/api/session'], ['GET', '/api/findings'], ['GET', '/api/recording'], ['GET', '/api/events'], ['POST', '/api/jobs'], ['POST', '/api/ignore'], ['DELETE', '/api/ignore'], ['POST', '/api/jobs/x/cancel'], ['GET', '/api/nope']];
    const noTokenGet = new Set<string>();
    for (const [method, path] of routes) {
      for (const g of guesses) {
        // the page's own request: its own Origin, the real Host, a guessed token
        const r = await call(m, { method, path, token: g, origin: evil, json: method === 'GET' ? undefined : { kind: 'test' } });
        expect([401, 403], `${method} ${path} guess ${g.slice(0, 6)}`).toContain(r.status);
        expect(r.body).not.toMatch(/nodes|startedAt|findings|jobId/);
      }
      // no token at all, no Origin (a server-side process, not a browser)
      const r0 = await call(m, { method, path, token: null, origin: null, json: method === 'GET' ? undefined : { kind: 'test' } });
      expect([401, 403]).toContain(r0.status);
      if (method === 'GET') noTokenGet.add(`${r0.status} ${r0.body}`);
      // DNS rebinding: the browser thinks it talks to evil.example, which now points at 127.0.0.1
      const rb = await call(m, { method, path, host: `evil.example:${m.port}`, origin: `http://evil.example:${m.port}`, json: method === 'GET' ? undefined : { kind: 'test' } });
      expect(rb.status).toBe(421);
      expect(rb.body).not.toMatch(/nodes|startedAt|findings|jobId/);
      // a cross-origin simple POST that CARRIES the right token (the app somehow got it): the Origin check still stops it
      if (method !== 'GET') {
        const cross = await call(m, { method, path, origin: evil, headers: { 'Content-Type': 'text/plain' }, body: '{"kind":"analyze"}' });
        expect(cross.status).toBe(403);
      }
    }
    // a GET without a token gets the SAME answer on every route (path probing learns nothing)
    expect(noTokenGet.size).toBe(1);
    expect(s.calls.analyze.length).toBe(analyzeBefore);
    expect(s.calls.runTests.length + s.calls.recordApp.length).toBe(0);
    expect(await hashTree(s.root)).toBe(tree);
    // the public page never contains anything the app could use
    const page = await call(m, { path: '/', token: null, origin: evil });
    expect(page.status).toBe(403);
    const page2 = await call(m, { path: '/', token: null });
    expect(page2.body).not.toContain(s.srv.token);
    expectNoCors(page2);
    void FINDING_FILE;
    void RULE;
  });
});

// ---------------------------------------------------------------- part 2: a real browser
function chromePath(): string | undefined {
  const cands: (string | undefined)[] = [process.env['ATLAS_CHROMIUM_PATH']];
  try {
    const req = createRequire(join(REPO, 'packages', 'recorder', 'package.json'));
    cands.push((req('playwright-core') as { chromium: { executablePath(): string } }).chromium.executablePath());
  } catch {
    /* playwright-core is not reachable: the other candidates stay */
  }
  cands.push(process.env['CHROME_BIN'], process.env['CHROME_PATH']);
  return cands.find((p) => p && existsSync(p));
}

function killTree(child: ChildProcess): Promise<void> {
  return new Promise((ok) => {
    if (child.exitCode !== null || child.pid === undefined) return ok();
    child.once('exit', () => ok());
    try {
      if (IS_WINDOWS) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        ok();
      }
    }
  });
}

const PAGE = (api: string): string => `<!doctype html><meta charset="utf-8"><title>hostile</title><script>
const API = ${JSON.stringify(api)};
const out = [];
const rec = (name, outcome, leak) => out.push({ name, outcome, leak: !!leak });
const read = async (name, p) => { try { const r = await p; const t = r.type === 'opaque' ? '' : await r.text(); rec(name, r.type === 'opaque' ? 'opaque' : 'status:' + r.status, /nodes|startedAt|jobId/.test(t)); } catch (e) { rec(name, 'blocked'); } };
(async () => {
  await read('cors GET session, no token', fetch(API + '/api/session'));
  await read('cors GET graph, guessed token', fetch(API + '/api/graph', { headers: { Authorization: 'Bearer ' + 'A'.repeat(43) } }));
  await read('cors GET graph, token in query', fetch(API + '/api/graph?token=' + 'A'.repeat(43)));
  await read('no-cors GET graph', fetch(API + '/api/graph', { mode: 'no-cors' }));
  await read('no-cors simple POST /api/jobs (text/plain)', fetch(API + '/api/jobs', { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' }, body: '{"kind":"analyze"}' }));
  await read('cors POST json /api/jobs', fetch(API + '/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"analyze"}' }));
  await read('DELETE /api/ignore', fetch(API + '/api/ignore', { method: 'DELETE', mode: 'no-cors' }));
  await read('cors GET status page', fetch(API + '/'));
  await read('credentials GET session', fetch(API + '/api/session', { credentials: 'include' }));
  await new Promise((ok) => { const es = new EventSource(API + '/api/events'); es.onerror = () => { es.close(); rec('EventSource', 'blocked'); ok(); }; es.onopen = () => { es.close(); rec('EventSource', 'OPEN', true); ok(); }; });
  await new Promise((ok) => { const i = new Image(); i.onload = () => { rec('img graph', 'loaded', true); ok(); }; i.onerror = () => { rec('img graph', 'blocked'); ok(); }; i.src = API + '/api/graph?token=' + 'A'.repeat(43); });
  await fetch('/report', { method: 'POST', body: JSON.stringify(out) });
})();
</script>`;

describe('E95 part 2: the hostile hosted page in a real headless Chromium', () => {
  it('E95: from another origin on the same machine the page cannot read anything, cannot start a job, and the server answers 401/403 (or 421) to everything it tried', async (ctx) => {
    const exe = chromePath();
    if (!exe) {
      const why = 'no Chromium found (ATLAS_CHROMIUM_PATH, playwright-core, CHROME_BIN); the raw-socket version of E95 above still runs';
      console.warn(`SKIP: ${why}`);
      ctx.skip(why);
      return;
    }
    const s = await start({ trust: true });
    const analyzeBefore = s.calls.analyze.length;
    const tree = await hashTree(s.root);
    const api = `http://127.0.0.1:${s.srv.port}`;
    let report: ((v: any[]) => void) | undefined;
    const reported = new Promise<any[]>((ok) => (report = ok));
    const hits: string[] = [];
    const hostile: Server = createServer((q, res) => {
      if (hits.length < 20) hits.push(`${q.method} ${(q.url ?? '').split('?')[0]}`); // u18 (reviewer u15): no query in a failure message
      if (q.method === 'POST' && q.url === '/report') {
        let b = '';
        q.on('data', (d) => (b += d));
        q.on('end', () => {
          res.end('ok');
          report?.(JSON.parse(b));
        });
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end(PAGE(api));
    });
    await new Promise<void>((ok) => hostile.listen(0, '127.0.0.1', ok));
    const hp = (hostile.address() as { port: number }).port;
    const profile = await tmp('atlas-chrome-');
    stderrLines = [];
    const args = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-dev-shm-usage', `--user-data-dir=${profile}`, `http://127.0.0.1:${hp}/`];
    // u17 (T6, Windows): in the CI runner the Chromium sandbox can not read chrome.exe in the user's profile folder ("Sandbox cannot access
    // executable ... Access is denied"); the network service then dies and the page never loads. Playwright starts Chromium without the
    // sandbox by default on every system. E95 checks what the SERVER answers to another origin: the browser's same-origin rules decide what
    // the page can read, not the OS sandbox.
    if (process.env['ATLAS_NO_SANDBOX'] === '1' || IS_WINDOWS) args.unshift('--no-sandbox');
    const child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: !IS_WINDOWS });
    // u18 (reviewer u15 + rounds 1-5): the timeout message carries fixed fields only (chrome-note.ts), never stderr text: it can hold paths
    const chrome = chromeWatch();
    child.stderr?.setEncoding('utf8'); // a stream decoder: a multi-byte letter split between chunks is counted once (reviewer round 2)
    child.stderr?.on('data', (d: string) => chrome.stderr(d));
    child.on('error', (e) => chrome.spawnError(e));
    let timer: ReturnType<typeof realSetTimeout> | undefined;
    try {
      const out = await Promise.race([
        reported,
        new Promise<never>((_, bad) => {
          timer = realSetTimeout(() => bad(new Error(`the hostile page never reported (browser did not start?): page requests ${JSON.stringify(hits)}, server log ${JSON.stringify(stderrLines.join('').slice(-800))}, ${chrome.note(child.exitCode, child.signalCode)}`)), 75_000);
        }),
      ]);
      expect(out.length).toBeGreaterThanOrEqual(10);
      for (const o of out) {
        expect(o.leak, `${o.name} read data`).toBe(false);
        if (o.name.startsWith('cors') || o.name.startsWith('credentials') || o.name === 'EventSource' || o.name.startsWith('img') || o.name === 'DELETE /api/ignore') {
          expect(o.outcome, o.name).toBe('blocked');
        }
      }
    } finally {
      if (timer) realClearTimeout(timer);
      await killTree(child);
      await new Promise<void>((ok) => hostile.close(() => ok()));
      await sleepReal(200);
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    }
    // what the SERVER saw: nothing it answered with 2xx except the public status page; no job started; nothing written
    const lines = stderrLines.join('').split('\n').filter((l) => /^(GET|POST|PUT|DELETE|OPTIONS|HEAD) \//.test(l));
    const twoxx = lines.filter((l) => / 2\d\d /.test(l) || / 2\d\d$/.test(l));
    expect(twoxx.every((l) => l.startsWith('GET / '))).toBe(true);
    expect(lines.some((l) => /^POST \/api\/jobs (202)/.test(l))).toBe(false);
    expect(s.calls.analyze.length).toBe(analyzeBefore);
    expect(await hashTree(s.root)).toBe(tree);
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200); // the server is fine
    await waitFor(() => true, 'noop');
  }, 120_000);
});
