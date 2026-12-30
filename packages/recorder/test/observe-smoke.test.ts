// M3.3a smoke checks (coder). Only proves the pieces run end to end; the full suite is the tester's job.
// Local runs on a root container need ATLAS_NO_SANDBOX=1 (Chromium cannot start its sandbox as root) and, when the installed
// browser revision is not the one Playwright 1.65.1 wants, ATLAS_CHROMIUM_PATH. CI sets neither.
import { cp, mkdir, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { observeApp } from '../src/index.ts';
import { FIXTURE_TEAM_CHAT, RECORDER_MODULES, accepts, cleanupAfterAll, freePort, makeProject, tmp, waitFor } from './helpers.ts';

cleanupAfterAll();
const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

describe('observeApp smoke', () => {
  it('team-chat: "send" (form) runs first, then "delete"; DELETE is 204, the client throws JSON, the server spans carry the trace', async () => {
    const root = join(await tmp(), 'team-chat');
    await cp(FIXTURE_TEAM_CHAT, root, { recursive: true });
    await mkdir(join(root, 'node_modules'));
    for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) {
      await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
    }
    let r = await observeApp({ rootDir: root, trust: true });
    // Chromium sometimes reports the rejection without a stack. Keep checking the original location requirement.
    for (let attempt = 1; attempt < 3; attempt++) {
      const error = r.observations[1]?.clientErrors.find((e) => e.message.includes('JSON'));
      if (error === undefined || (error.file !== undefined && error.line !== undefined)) break;
      r = await observeApp({ rootDir: root, trust: true });
    }
    expect(r.observations.map((o) => [o.action.id, o.action.kind, o.action.label])).toEqual([
      ['a1', 'submit', 'send'],
      ['a2', 'click', 'delete'],
    ]);
    const del = r.observations[1]!;
    const hit = del.requests.find((q) => q.method === 'DELETE');
    expect(hit).toMatchObject({ status: 204, failed: false });
    expect(hit?.path).toMatch(/^\/api\/messages\/\d+$/);
    expect(del.clientErrors.some((e) => e.message.includes('JSON'))).toBe(true);
    expect(del.clientErrors.find((e) => e.message.includes('JSON'))?.file).toBe('client/src/api.js');
    expect(del.clientErrors.find((e) => e.message.includes('JSON'))?.line).toBeGreaterThan(0);
    expect(del.traceId).toMatch(/^[0-9a-f]{32}$/);
    const server = r.spans.spans.filter((s) => s.kind === 1 && s.traceId === del.traceId);
    expect(server.map((s) => [s['http.method'], s['http.status_code']])).toContainEqual(['DELETE', 204]);
    expect(r.observations[0]!.traceId).not.toBe(del.traceId);
    expect(r.truncated).toBe(false);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(await accepts(5173)).toBe(false);
    expect(await accepts(3001)).toBe(false);
  });

  it('captures the exact project file and line of a synchronous click error in one observation', async () => {
    const web = await freePort();
    const page = '<!doctype html><button>throw</button><script src="/src/click.js"></script>';
    const code = `
const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
createServer((q, r) => {
  if (q.url === '/src/click.js') {
    r.setHeader('content-type', 'text/javascript');
    return r.end(readFileSync('src/click.js'));
  }
  r.setHeader('content-type', 'text/html');
  r.end(${JSON.stringify(page)});
}).listen(Number(process.env.PORT), process.env.HOST);
`;
    const root = await makeProject({
      processes: [{ name: 'web', port: web, code }],
      files: {
        'src/click.js': [
          "document.querySelector('button').addEventListener('click', () => {",
          "  throw new Error('u12 synchronous click');",
          '});',
        ].join('\n'),
      },
    });
    const r = await observeApp({ rootDir: root, trust: true });
    const click = r.observations.find((o) => o.action.kind === 'click' && o.action.label === 'throw');
    const error = click?.clientErrors.find((e) => e.message.includes('u12 synchronous click'));
    expect(error).toMatchObject({ file: 'src/click.js', line: 2 });
    expect(await accepts(web)).toBe(false);
  });

  it('hostile page: nothing reaches a second local server or example.invalid; one net.blocked per origin', async () => {
    const p2 = await freePort();
    let hits = 0;
    const second = createServer((_q, res) => {
      hits++;
      res.end('x');
    });
    second.on('upgrade', (_q, sock) => {
      hits++;
      sock.destroy();
    });
    second.on('connection', () => hits++);
    await new Promise<void>((ok) => second.listen(p2, '127.0.0.1', ok));
    servers.push(second);
    const web = await freePort();
    const evil = `http://127.0.0.1:${p2}`;
    const page = `<!doctype html><html><body>
<img src="${evil}/img"><img src="http://example.invalid/img">
<a href="${evil}/link">second</a><a href="http://example.invalid/">invalid</a><a href="/other">other</a>
<button onclick="window.open('${evil}/popup'); alert('hi')">popup</button>
<button onclick="fetch('${evil}/fetch',{mode:'no-cors'}).catch(()=>{}); fetch('http://example.invalid/f',{mode:'no-cors'}).catch(()=>{}); try{new WebSocket('ws://127.0.0.1:${p2}/ws')}catch(e){}; location.hash='x'">net</button>
<script>fetch('${evil}/early',{mode:'no-cors'}).catch(()=>{}); try{new WebSocket('ws://127.0.0.1:${p2}/ws0')}catch(e){}</script>
</body></html>`;
    const code = `
require('node:http').createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(${JSON.stringify(page)}); }).listen(Number(process.env.PORT), process.env.HOST);
`;
    const root = await makeProject({ processes: [{ name: 'web', port: web, code }] });
    const r = await observeApp({ rootDir: root, trust: true });
    await waitFor(() => (hits === 0 ? true : undefined), 500, 100); // nothing to wait for: it must stay 0
    expect(hits).toBe(0);
    const blocked = r.diagnostics.filter((d) => d.code === 'net.blocked').map((d) => String(d.args[0])).sort();
    expect(blocked).toEqual([evil, 'http://example.invalid', `ws://127.0.0.1:${p2}`].sort());
    expect(r.diagnostics.some((d) => d.code === 'popup.blocked')).toBe(true);
    expect(r.observations.map((o) => o.action.label)).toEqual(expect.arrayContaining(['popup', 'net']));
    expect(await accepts(web)).toBe(false);
  });
});
