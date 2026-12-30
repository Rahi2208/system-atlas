// M3.3b Step 0 (T-2, T-3): each guard layer on its own, now that the every-URL CDP hop check hides the others.
// Nothing here is a promise of full coverage: the guard is best-effort (M3-1b).
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { LAUNCH_ARGS, WORKER_APIS_REMOVED, guardNotCovered } from '../src/index.ts';
import { launchGuardedBrowser, launchWithoutCdpHops } from '../src/test-only.ts';
import { cleanupAfterAll, countingProxy, countingServer, freePort, withEnv } from './helpers.ts';

cleanupAfterAll();

const PROXY_VARS = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY'];
const noProxyEnv = Object.fromEntries(PROXY_VARS.map((k) => [k, undefined])) as Record<string, undefined>;
const chromiumPath = process.env['ATLAS_CHROMIUM_PATH'] !== undefined && process.env['ATLAS_CHROMIUM_PATH'] !== '' ? process.env['ATLAS_CHROMIUM_PATH'] : undefined;

/** a tiny allowed app: `/` is an empty page, `/w.js` a worker that waits 500 ms and posts what it sees */
async function appServer(): Promise<{ port: number; close(): Promise<void> }> {
  const port = await freePort();
  const srv = createServer((q, res) => {
    if (q.url === '/w.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(`setTimeout(function () { postMessage([typeof WebSocket, typeof WebSocketStream, typeof WebTransport].join(',')); }, 500);`);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<html><body>ok</body></html>');
  });
  await new Promise<void>((ok) => srv.listen(port, '127.0.0.1', ok));
  return { port, close: () => new Promise<void>((ok) => srv.close(() => ok())) };
}

describe('T-2: the launch args and the route allowlist, each on its own (M3.3-2)', () => {
  it('T-2a: a BARE launch with LAUNCH_ARGS (no route, no CDP): host names do not resolve, B sees nothing, an env proxy sees nothing', async () => {
    const second = await countingServer();
    const proxy = await countingProxy();
    const px = `http://127.0.0.1:${proxy.port}`;
    try {
      const results = await withEnv({ ...noProxyEnv, http_proxy: px, HTTP_PROXY: px, https_proxy: px, HTTPS_PROXY: px }, async () => {
        const browser = await chromium.launch({
          headless: true,
          chromiumSandbox: process.env['ATLAS_NO_SANDBOX'] !== '1',
          ...(chromiumPath === undefined ? {} : { executablePath: chromiumPath }),
          args: [...LAUNCH_ARGS],
        });
        try {
          const page = await browser.newPage();
          return (await page.evaluate(`(async () => {
            const urls = ['http://example.invalid/a', 'http://localhost:${second.port}/b', 'https://example.invalid/c'];
            const out = await Promise.allSettled(urls.map((u) => fetch(u, { mode: 'no-cors' })));
            return out.map((o) => o.status);
          })()`)) as string[];
        } finally {
          await browser.close();
        }
      });
      expect(results).toEqual(['rejected', 'rejected', 'rejected']); // every request has finished (an error)
      expect(second.log, `B saw: ${second.log.join(' | ')}`).toEqual([]);
      expect(proxy.log, `proxy saw: ${proxy.log.join(' | ')}`).toEqual([]);
    } finally {
      await second.close();
      await proxy.close();
    }
  }, 120_000);

  it('T-2b: the route allowlist alone (CDP hop layer off, test-only option): an unrouted first request to B is refused and counted', async () => {
    const app = await appServer();
    const second = await countingServer();
    const g = await launchWithoutCdpHops({ ports: [app.port] });
    try {
      await g.page.goto(`http://127.0.0.1:${app.port}/`);
      const st = await g.page.evaluate(`Promise.allSettled([fetch('http://127.0.0.1:${second.port}/first', { mode: 'no-cors' })]).then((o) => o[0].status)`);
      expect(st).toBe('rejected');
      expect(g.diagnostics().filter((d) => d.code === 'net.blocked').map((d) => d.args)).toEqual([[`http://127.0.0.1:${second.port}`]]);
      expect(second.log, `B saw: ${second.log.join(' | ')}`).toEqual([]);
    } finally {
      await g.close();
      await app.close();
      await second.close();
    }
  }, 120_000);
});

describe('T-3: the worker removal (G-2, G-3), deterministic', () => {
  it('T-3: a dedicated worker that waits 500 ms sees no WebSocket, WebSocketStream or WebTransport; the list is reported', async () => {
    const app = await appServer();
    const g = await launchGuardedBrowser({ ports: [app.port] });
    try {
      await g.page.goto(`http://127.0.0.1:${app.port}/`);
      const seen = await g.page.evaluate(`new Promise((ok) => { const w = new Worker('/w.js'); w.onmessage = (m) => ok(m.data); w.onerror = () => ok('error'); })`);
      expect(seen).toBe('undefined,undefined,undefined');
      expect([...WORKER_APIS_REMOVED]).toEqual(['WebSocket', 'WebSocketStream', 'WebTransport']);
    } finally {
      await g.close();
      await app.close();
    }
  }, 120_000);
});

describe('G-5: the labels', () => {
  it('guardNotCovered lists reporting-delivery, and custom-chromium only when ATLAS_CHROMIUM_PATH is set', () => {
    expect(guardNotCovered({})).toContain('reporting-delivery');
    expect(guardNotCovered({})).not.toContain('custom-chromium');
    expect(guardNotCovered({ ATLAS_CHROMIUM_PATH: '/x/chrome' })).toContain('custom-chromium');
    expect(guardNotCovered({ ATLAS_CHROMIUM_PATH: '' })).not.toContain('custom-chromium');
  });
});
