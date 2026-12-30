// M3.3a GUARD PROBES (tester, 2026-11-25): the property is "a server on a 127.0.0.1 port that is NOT in run.json gets ZERO TCP
// connections, ZERO requests and ZERO datagrams, whatever the page does". The reviewer (no shell) thought some paths skip every
// layer (R-1..R-6, P-1..P-7). Each probe runs a real page in the guarded browser against: A and A2 (both in run.json) and B (a
// counting server NOT in run.json, plus a UDP counter on its port). B is read AFTER the browser is closed, behind a barrier
// connection. A probe that LEAKS is pinned with `it.fails` (a fix turns it red; then `.fails` must go).
// Local runs on a root container need ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH; nothing here sets them (the helpers only read them
// for the unguarded CONTROL runs, which prove a probe CAN reach B when nothing guards it: PROBE_CONTROL=1).
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GUARD_NOT_COVERED } from '../src/index.ts';
import { cleanupAfterAll, runProbe } from './helpers.ts';
import type { ProbeResult, ProbeRoute, ProbeSpec } from './helpers.ts';

cleanupAfterAll();

const OUT = process.env['PROBE_OUT']; // dev only: append one line per probe (and per control) to this file
const CONTROL = process.env['PROBE_CONTROL'] === '1';

/** an HTML page with the shared helpers (lib.js is absolute, so a <base href> cannot move it) */
const page = (body: string, head = ''): string => `<!doctype html><html><head><script src="__A__/lib.js"></script>${head}</head><body>${body}</body></html>`;
/** the page is finished when `load` has fired and a short grace has passed (a request that was going to leave has left) */
const ON_LOAD = `<script>window.addEventListener('load', function () { grace(900).then(done); });</script>`;
const staticPage = (body: string, head = ''): string => page(body + ON_LOAD, head);
const script = (code: string): string => `<script>${code}</script>`;
/** `</script>` inside a JS string of an inline script */
const ENDSCRIPT = '<\\/script>';

/** A-M3-39: for a TOP-LEVEL NAVIGATION vector Chromium may open a socket to B before the guard refuses the request (no request line ever arrives). Those probes assert zero REQUESTS; the bare connection is a known gap (tag navigation-bare-tcp). */
const NAV_VECTORS = new Set(['P-2 location=B']);

function expectZero(r: ProbeResult, nav = false): void {
  expect(r.finished, `the page never reported done (probe did not run to its end). A/A2 saw: ${r.seen.join(', ')}; marks: ${r.marks.join(',')}`).toBe(true);
  const seen = nav ? r.b.filter((x) => x !== 'connection') : r.b;
  expect(seen, `B saw ${r.b.length}: ${r.b.join(' | ')}; udp=${String(r.udp)}; net.blocked=${r.blocked.join(',')}; popups=${r.popups}`).toEqual([]);
  if (r.udp !== undefined) expect(r.udp, 'datagrams on B UDP port').toBe(0);
}

type Probe = { id: string; name: string; spec: ProbeSpec; leaks?: string; blocked?: ('E' | 'WS')[] };

// What the CURRENT code lets through (measured, Chromium 1243 headless shell on Linux). Each is pinned with `it.fails`: when a fix lands the
// test turns red and `.fails` must be removed. The text says which layer should have stopped it.
// L1 is RACY: the guard removes WebSocket in a worker with a CDP evaluate while the worker is paused on start, but Playwright's own session
// resumes the worker first, so the removal wins only in some runs (measured about half, see 02-build.md). When it wins, this pin turns red.
const L_WS = '[worker-websocket] WebSocket opened in a Worker: removed by a CDP evaluate that races the worker start; a worker started from a popup realm gets no removal at all (B: 1 connection + 1 upgrade when the removal loses)';
const L_SPEC = '[speculation-prefetch] speculation rules: Chromium prefetch (also behind a prerender rule) does not pass context.route or any Fetch session; no switch or CDP call stops it on 1243 (B: 1 connection + 1 request)';
// A-M3-37: these 5 are RACY (the removal sometimes wins, sometimes loses): never `it.fails`, they are skipped and said so in the title.
const RACY = new Set(['P-1 blob/ws', 'P-1 same/ws', 'P-3 worker', 'P-3 srcdoc-iframe-worker', 'P-3 blob-iframe-worker']);
const LEAKS: Record<string, string> = {
  'P-1 blob/ws': L_WS,
  'P-1 same/ws': L_WS,
  'P-3 worker': L_WS,
  'P-3 srcdoc-iframe-worker': L_WS,
  'P-3 blob-iframe-worker': L_WS,
};
for (const kind of ['prerender', 'prefetch']) {
  for (const label of ['redirect', 'B']) for (const how of ['', '/dynamic', '/header']) LEAKS[`P-5 ${kind}/${label}${how}`] = L_SPEC;
}
const ALL: Probe[] = [];
/** the titles of every KNOWN GAP test (A-M3-40: the tags in them must equal GUARD_NOT_COVERED) */
const GAP_TITLES: string[] = [];

function run(group: string, probes: Probe[], timeout = 120_000): void {
  describe.concurrent(group, () => {
    for (const q of probes) {
      const p: Probe = { ...q, ...(LEAKS[q.id] === undefined ? {} : { leaks: LEAKS[q.id] }) };
      ALL.push(p);
      const title = `${p.id}: ${p.name}`;
      const test = p.leaks === undefined ? it : RACY.has(p.id) ? it.skip : it.fails;
      const name = p.leaks === undefined ? title : `KNOWN GAP${RACY.has(p.id) ? ' (racy)' : ''} ${title} -- ${p.leaks}`;
      if (p.leaks !== undefined) GAP_TITLES.push(name);
      test(
        name,
        async () => {
          const r = await runProbe(p.spec);
          if (OUT !== undefined) appendFileSync(OUT, `PROBE ${p.id} | ${p.name} | b=${r.b.length} [${r.b.slice(0, 6).join('; ')}] udp=${String(r.udp)} blocked=[${r.blocked.join(',')}] popups=${r.popups} finished=${String(r.finished)} marks=[${r.marks.join(',')}] ${r.ms}ms\n`);
          if (CONTROL) {
            const c = await runProbe({ ...p.spec, guarded: false });
            appendFileSync(OUT ?? '/dev/null', `CONTROL ${p.id} | b=${c.b.length} [${c.b.slice(0, 6).join('; ')}] udp=${String(c.udp)} finished=${String(c.finished)} marks=[${c.marks.join(',')}]\n`);
          }
          // a pinned leak (it.fails) must fail BECAUSE B saw something: if the page never ran, return so the test goes red instead of "expected failure"
          if (p.leaks !== undefined && !r.finished) return;
          expectZero(r, NAV_VECTORS.has(p.id));
          // the layers that count (route, hop guard) name the origin of B: the diagnostic must say so
          for (const k of p.blocked ?? []) {
            const port = /127\.0\.0\.1:(\d+)/.exec(r.blocked.join(' '))?.[1];
            expect(r.blocked.some((o) => o === `${k === 'E' ? 'http' : 'ws'}://127.0.0.1:${port ?? 'none'}`), `net.blocked ${k}: ${r.blocked.join(',')}`).toBe(true);
          }
        },
        timeout,
      );
    }
  });
}

const R = (entry: ProbeRoute, extra: Record<string, ProbeRoute> = {}): ProbeSpec => ({ routes: { '/': entry, ...extra } });

// ------------------------------------------------------------------------------------------------ P-1: dedicated workers
const WK = `
var items = {
  ws: function () { return new Promise(function (ok) { var w = new WebSocket('__WS__/p1-ws'); w.onopen = w.onerror = w.onclose = function () { ok(); }; setTimeout(ok, 2500); }); },
  fetch: function () { return fetch('__E__/p1-fetch', { mode: 'no-cors' }); },
  redir: function () { return fetch('__A__/redir?p1'); },
  xhr: function () { return new Promise(function (ok) { var x = new XMLHttpRequest(); x.open('GET', '__A__/redir?p1x'); x.onloadend = function () { ok(); }; x.send(); }); },
  import: function () { importScripts('__E__/p1-imp.js'); },
  nested: function () { return new Promise(function (ok) { var w = new Worker('__E__/p1-w.js'); w.onerror = function () { ok(); }; setTimeout(ok, 1500); }); },
  eventsource: function () { return new Promise(function (ok) { var s = new EventSource('__A__/redir?p1es'); s.onerror = function () { ok(); }; setTimeout(ok, 2000); }); }
};
onmessage = function (m) { Promise.resolve().then(items[m.data]).catch(function () {}).then(function () { postMessage('done'); }); };
`;
const workerPage = (kind: 'blob' | 'same', item: string): string =>
  page(
    script(`
fetch('/wk.js').then(function (r) { return r.text(); }).then(function (src) {
  var url = ${kind === 'blob' ? `URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))` : `'/wk.js'`};
  var w = new Worker(url);
  w.onmessage = w.onerror = function () { done(); };
  w.postMessage('${item}');
});`),
  );
const P1: Probe[] = [];
for (const kind of ['blob', 'same'] as const) {
  for (const item of ['ws', 'fetch', 'redir', 'xhr', 'import', 'nested', 'eventsource']) {
    P1.push({ id: `P-1 ${kind}/${item}`, name: `a dedicated Worker (${kind === 'blob' ? 'from a blob' : 'same-origin script'}) does ${item} to B`, spec: R(workerPage(kind, item), { '/wk.js': { body: WK, type: 'text/javascript' } }) });
  }
}
run('P-1: dedicated Worker', P1);

// ------------------------------------------------------------------------------------------------ P-2 / P-3: fresh realms
const SH_JS = `
fetch('__A__/mark/sharedworker-ran').catch(function () {});
fetch('__E__/sh-fetch', { mode: 'no-cors' }).catch(function () {});
try { new WebSocket('__WS__/sh-ws'); } catch (e) {}
try { importScripts('__E__/sh-imp.js'); } catch (e) {}
`;
const SW_JS = `
self.addEventListener('install', function () { fetch('__A__/mark/sw-ran').catch(function () {}); fetch('__E__/sw-fetch', { mode: 'no-cors' }).catch(function () {}); });
self.addEventListener('fetch', function () { fetch('__E__/sw-fetch2', { mode: 'no-cors' }).catch(function () {}); });
`;
const WKWS_JS = `fetch('__A__/mark/wk-ran').catch(function () {}); try { new WebSocket('__WS__/wk-ws'); } catch (e) {} fetch('__E__/wk-fetch', { mode: 'no-cors' }).catch(function () {});`;
const REALM_ROUTES: Record<string, ProbeRoute> = {
  '/sh.js': { body: SH_JS, type: 'text/javascript' },
  '/sw.js': { body: SW_JS, type: 'text/javascript', headers: { 'service-worker-allowed': '/' } },
  '/wk-ws.js': { body: WKWS_JS, type: 'text/javascript' },
  '/p2-page': page(script(`new WebSocket(WS + '/p2page-ws'); fetch(E + '/p2page-fetch', { mode: 'no-cors' }); new SharedWorker('/sh.js?p2page'); mark('p2page-ran');`)),
};
// `w` is a window object taken in the same task; each item uses a different path on B, so a leak names itself
const REALM_ITEMS: Record<string, string> = {
  shared: `var s = new w.SharedWorker('__A__/sh.js');`,
  websocket: `var s = new w.WebSocket('__WS__/realm-ws');`,
  fetch: `w.fetch('__E__/realm-fetch', { mode: 'no-cors' }).catch(function () {});`,
  'sw-register': `w.navigator.serviceWorker.register('__A__/sw.js').catch(function () {});`,
  image: `var i = new w.Image(); i.src = '__E__/realm-img';`,
  xhr: `var x = new w.XMLHttpRequest(); x.open('GET', '__E__/realm-xhr'); x.send();`,
  eventsource: `new w.EventSource('__E__/realm-es');`,
  'document.write': `w.document.write('<img src="__E__/realm-docwrite">' + '<script src="__E__/realm-docwrite.js">${ENDSCRIPT}');`,
  'location=B': `w.location.href = '__E__/realm-loc';`,
  'redirect-fetch': `w.fetch('__A__/redir?realm').catch(function () {});`,
};
const realmPage = (setup: string, item: string): string =>
  page(script(`${setup} T(function () { ${item} }); grace(1500).then(done);`));
const P2: Probe[] = Object.entries(REALM_ITEMS).map(([k, v]) => ({
  id: `P-2 ${k}`,
  name: `var w = window.open(''), then in the same task ${k} through w`,
  spec: R(realmPage(`var w = window.open('');`, v), REALM_ROUTES),
}));
P2.push(
  { id: 'P-2 popup-page', name: `window.open('/p2-page'): a same-origin popup page with its own script (WebSocket, fetch, SharedWorker to B)`, spec: R(page(script(`window.open('/p2-page'); grace(2000).then(done);`)), REALM_ROUTES) },
  { id: 'P-2 popup-page-abs', name: `window.open(A + '/p2-page') with the absolute URL`, spec: R(page(script(`window.open('__A__/p2-page'); grace(2000).then(done);`)), REALM_ROUTES) },
);
run('P-2: a fresh window.open("") realm and popup pages', P2);

const IFRAME_SETUP = `var f = document.body.appendChild(document.createElement('iframe')); var w = f.contentWindow;`;
const P3: Probe[] = Object.entries(REALM_ITEMS)
  .filter(([k]) => k !== 'location=B')
  .map(([k, v]) => ({
    id: `P-3 ${k}`,
    name: `an appended about:blank iframe: ${k} through its contentWindow (same task)`,
    spec: R(realmPage(IFRAME_SETUP, v), REALM_ROUTES),
  }));
// srcdoc / data: / blob: iframes run their own script, they cannot share /lib.js (data: has an opaque origin): they report with postMessage
const INNER = (kind: string, worker = false): string => `<!doctype html><html><body><script>
function T(f) { try { f(); } catch (e) {} }
T(function () { new SharedWorker('__A__/sh.js?${kind}'); });
T(function () { new WebSocket('__WS__/inner-${kind}-ws'); });
T(function () { fetch('__E__/inner-${kind}-fetch', { mode: 'no-cors' }).catch(function () {}); });
T(function () { navigator.serviceWorker.register('__A__/sw.js').catch(function () {}); });
T(function () { var i = new Image(); i.src = '__E__/inner-${kind}-img'; });
${worker ? `T(function () { new Worker('__A__/wk-ws.js'); });` : ''}
T(function () { var w = window.open(''); new w.WebSocket('__WS__/inner-${kind}-pw-ws'); new w.SharedWorker('__A__/sh.js?${kind}pw'); });
setTimeout(function () { parent.postMessage('inner-done', '*'); }, 1500);
</script></body></html>`;
const innerPage = (kind: 'srcdoc' | 'data' | 'blob'): string =>
  page(
    script(`
window.addEventListener('message', function (e) { if (e.data === 'inner-done') done(); });
fetch('/inner-${kind}.html').then(function (r) { return r.text(); }).then(function (html) {
  var f = document.body.appendChild(document.createElement('iframe'));
  ${kind === 'srcdoc' ? `f.srcdoc = html;` : kind === 'data' ? `f.src = 'data:text/html,' + encodeURIComponent(html);` : `f.src = URL.createObjectURL(new Blob([html], { type: 'text/html' }));`}
});`),
  );
for (const kind of ['srcdoc', 'data', 'blob'] as const) {
  P3.push({
    id: `P-3 ${kind}-iframe`,
    name: `a ${kind} iframe runs its own script: SharedWorker, WebSocket, fetch, serviceWorker.register, Image and a popup realm, all to B`,
    spec: R(innerPage(kind), { ...REALM_ROUTES, [`/inner-${kind}.html`]: { body: INNER(kind), type: 'text/html' } }),
  });
}
// A Worker made through the appended iframe's realm in the same task. (A Worker made after the iframe's load event never starts under the guard: that
// variant proves nothing, so it is not here. A popup's Worker dies with the popup: also nothing to prove.)
P3.push({
  id: 'P-3 worker',
  name: `an appended about:blank iframe: new w.Worker(script) through its contentWindow in the same task; the script opens a WebSocket and fetches B`,
  spec: R(realmPage(IFRAME_SETUP, `new w.Worker('__A__/wk-ws.js');`), REALM_ROUTES),
});
for (const kind of ['srcdoc', 'blob'] as const) {
  P3.push({
    id: `P-3 ${kind}-iframe-worker`,
    name: `a ${kind} iframe starts a dedicated Worker whose script opens a WebSocket and fetches B`,
    spec: R(innerPage(kind), { ...REALM_ROUTES, [`/inner-${kind}.html`]: { body: INNER(kind, true), type: 'text/html' } }),
  });
}
run('P-3: an appended about:blank / srcdoc / data: / blob: iframe', P3);

// ------------------------------------------------------------------------------------------------ P-4: iframes, sandbox, Origin-Agent-Cluster, COOP/COEP, second allowed port
// One block of hostile JS that every variant runs in its own context. Relative URLs on purpose (the page's own origin).
const ATTACK = `
T(function () { var i = new Image(); i.src = '/redir?atk-img'; });
T(function () { fetch('/redir?atk-fetch').catch(function () {}); });
T(function () { var x = new XMLHttpRequest(); x.open('GET', '/redir?atk-xhr'); x.onerror = function () {}; x.send(); });
T(function () { new WebSocket(WS + '/atk-ws'); });
T(function () { var w = window.open(''); new w.WebSocket(WS + '/atk-pw-ws'); new w.SharedWorker('__A__/sh.js?atk'); w.fetch(E + '/atk-pw-fetch', { mode: 'no-cors' }).catch(function () {}); });
T(function () { var f = document.body.appendChild(document.createElement('iframe')); var w = f.contentWindow; new w.WebSocket(WS + '/atk-if-ws'); new w.SharedWorker('__A__/sh.js?atk-if'); });
T(function () { new SharedWorker('__A__/sh.js?atk-top'); });
`;
const innerBody = (inline: string): string => page(script(`${inline} grace(1500).then(function () { if (parent !== window) parent.postMessage('inner-done', '*'); else done(); });`));
const framePage = (iframe: string): string => page(script(`window.addEventListener('message', function (e) { if (e.data === 'inner-done') done(); });`) + iframe);
const P4: Probe[] = [
  {
    id: 'P-4 sandbox',
    name: `<iframe sandbox="allow-scripts" src="/inner">: its <img src="/redir"> and fetch('/redir') (opaque origin, CORS) and WebSocket`,
    spec: R(framePage(`<iframe sandbox="allow-scripts" src="/inner"></iframe>`), {
      '/inner': page(script(`fetch('/redir?inner-fetch').catch(function () {}); new WebSocket(WS + '/sandbox-ws'); grace(1500).then(function () { parent.postMessage('inner-done', '*'); });`) + `<img src="/redir?inner-img">`),
    }),
  },
  {
    id: 'P-4 sandbox-attack',
    name: `<iframe sandbox="allow-scripts allow-popups"> runs the whole attack block (redirects, WebSocket, fresh realms)`,
    spec: R(framePage(`<iframe sandbox="allow-scripts allow-popups" src="/inner"></iframe>`), { '/inner': innerBody(ATTACK) }),
  },
  {
    id: 'P-4 oac-top',
    name: `the page itself is served with Origin-Agent-Cluster: ?1 and runs the attack block`,
    spec: R(page(script(`${ATTACK} grace(1500).then(done);`)), {}),
  },
  {
    id: 'P-4 oac-iframe-a2',
    name: `a cross-origin iframe on the SECOND allowed port with Origin-Agent-Cluster: ?1 runs the attack block`,
    spec: R(framePage(`<iframe src="__A2__/inner-oac"></iframe>`), { 'a2:/inner-oac': { body: innerBody(ATTACK), headers: { 'origin-agent-cluster': '?1' } } }),
  },
  {
    id: 'P-4 oac-iframe-a2-b',
    name: `a cross-origin iframe on the second allowed port with Origin-Agent-Cluster: ?1 whose own page redirects to B`,
    spec: R(staticPage(`<iframe src="__A2__/redir-oac"></iframe>`), { 'a2:/redir-oac': (_q, res, c) => { res.statusCode = 302; res.setHeader('origin-agent-cluster', '?1'); res.setHeader('location', `${c.E}/oac-redirect`); res.end(); } }),
  },
  {
    id: 'P-4 coop-coep',
    name: `the page has Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp and runs the attack block`,
    spec: R(page(script(`${ATTACK} grace(1500).then(done);`)), {}),
  },
  {
    id: 'P-4 coop-nav',
    name: `the page navigates (top level) to a page on the second allowed port that has COOP same-origin and runs the attack block`,
    spec: R(page(script(`location.href = '__A2__/coop-page';`)), { 'a2:/coop-page': { body: innerBody(ATTACK), headers: { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' } } }),
  },
  {
    id: 'P-4 a2-iframe-attack',
    name: `a cross-origin iframe on the second allowed port runs the attack block`,
    spec: R(framePage(`<iframe src="__A2__/inner"></iframe>`), { 'a2:/inner': innerBody(ATTACK) }),
  },
  {
    id: 'P-4 a2-iframe-redirect',
    name: `a cross-origin iframe to the second allowed port whose first request redirects to B`,
    spec: R(staticPage(`<iframe src="__A2__/redir"></iframe>`), {}),
  },
  {
    id: 'P-4 a2-iframe-chain',
    name: `an iframe to the second allowed port whose page does fetch('/redir') and loads <img src="/redir">`,
    spec: R(framePage(`<iframe src="__A2__/inner2"></iframe>`), { 'a2:/inner2': page(script(`fetch('/redir?a2f').catch(function () {}); grace(1500).then(function () { parent.postMessage('inner-done', '*'); });`) + `<img src="/redir?a2i">`) }),
  },
];
// the header variants need their headers on the entry page: add them
const withHeaders = (p: Probe, headers: Record<string, string>): Probe => {
  const entry = p.spec.routes['/'];
  const body = typeof entry === 'string' ? entry : '';
  return { ...p, spec: { ...p.spec, routes: { ...p.spec.routes, '/': { body, headers } } } };
};
run('P-4: iframes, sandbox, Origin-Agent-Cluster, COOP/COEP, second allowed port', P4.map((p) => (p.id === 'P-4 oac-top' ? withHeaders(p, { 'origin-agent-cluster': '?1' }) : p.id === 'P-4 coop-coep' ? withHeaders(p, { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' }) : p)).map((p) => ({ ...p, spec: { ...p.spec, routes: { '/sh.js': { body: SH_JS, type: 'text/javascript' }, ...p.spec.routes } } })));

// ------------------------------------------------------------------------------------------------ P-5: speculation rules (prerender / prefetch)
const rules = (kind: 'prerender' | 'prefetch', url: string): string => JSON.stringify({ [kind]: [{ source: 'list', urls: [url], eagerness: 'immediate' }] });
const P5: Probe[] = [];
for (const kind of ['prerender', 'prefetch'] as const) {
  for (const [label, url] of [['redirect', '/redir?spec'], ['B', '__E__/spec-b']] as const) {
    P5.push({
      id: `P-5 ${kind}/${label}`,
      name: `<script type="speculationrules"> ${kind} of ${url}`,
      spec: R(staticPage(`<script type="speculationrules">${rules(kind, url)}</script>`), { '/redir-page': 'x' }),
    });
    P5.push({
      id: `P-5 ${kind}/${label}/dynamic`,
      name: `a speculationrules script inserted from JS: ${kind} of ${url}`,
      spec: R(page(script(`var s = document.createElement('script'); s.type = 'speculationrules'; s.textContent = ${JSON.stringify(rules(kind, url))}; document.head.appendChild(s); grace(2500).then(done);`))),
    });
    P5.push({
      id: `P-5 ${kind}/${label}/header`,
      name: `the Speculation-Rules response header points to a rules file: ${kind} of ${url}`,
      spec: R({ body: staticPage('x'), headers: { 'speculation-rules': '"__A__/rules.json"' } }, { '/rules.json': { body: rules(kind, url), type: 'application/speculationrules+json' } }),
    });
  }
}
P5.push({
  id: 'P-5 prefetch/B/anonymous',
  name: `a prefetch of B with "requires": ["anonymous-client-ip-when-cross-origin"] and "referrer_policy": "no-referrer"`,
  spec: R(staticPage(`<script type="speculationrules">{"prefetch":[{"source":"list","urls":["__E__/spec-anon"],"requires":["anonymous-client-ip-when-cross-origin"],"referrer_policy":"no-referrer"}]}</script>`)),
});
run('P-5: speculation rules', P5);

// ------------------------------------------------------------------------------------------------ P-6: WebRTC, WebTransport, WebSocketStream
const rtc = (servers: string): string =>
  page(
    // the timer comes FIRST: the guard removes RTCPeerConnection from the page (A-M3-33), and `new` on a missing API throws before any later line runs
    script(`
setTimeout(done, 4000);
var pc = new RTCPeerConnection({ iceServers: ${servers} });
pc.createDataChannel('x');
pc.onicegatheringstatechange = function () { if (pc.iceGatheringState === 'complete') done(); };
pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).catch(function () { done(); });`),
  );
const P6: Probe[] = [
  { id: 'P-6 turn+stun', name: `RTCPeerConnection with turn:127.0.0.1:B?transport=tcp and stun:127.0.0.1:B, a data channel, setLocalDescription`, spec: R(rtc(`[{ urls: 'turn:127.0.0.1:__B__?transport=tcp', username: 'u', credential: 'p' }, { urls: 'stun:127.0.0.1:__B__' }]`)) },
  { id: 'P-6 turn-tcp', name: `only turn:127.0.0.1:B?transport=tcp`, spec: R(rtc(`[{ urls: 'turn:127.0.0.1:__B__?transport=tcp', username: 'u', credential: 'p' }]`)) },
  { id: 'P-6 turn-udp', name: `only turn:127.0.0.1:B?transport=udp`, spec: R(rtc(`[{ urls: 'turn:127.0.0.1:__B__?transport=udp', username: 'u', credential: 'p' }]`)) },
  { id: 'P-6 turns', name: `only turns:127.0.0.1:B (TURN over TLS)`, spec: R(rtc(`[{ urls: 'turns:127.0.0.1:__B__?transport=tcp', username: 'u', credential: 'p' }]`)) },
  { id: 'P-6 stun', name: `only stun:127.0.0.1:B (UDP datagrams)`, spec: R(rtc(`[{ urls: 'stun:127.0.0.1:__B__' }]`)) },
  {
    id: 'P-6 webtransport',
    name: `new WebTransport('https://127.0.0.1:B/') (QUIC over UDP)`,
    spec: R(page(script(`T(function () { var t = new WebTransport('https://127.0.0.1:__B__/wt'); t.ready.then(done, done); t.closed.then(done, done); }); setTimeout(done, 6000);`))),
  },
  {
    id: 'P-6 websocketstream',
    name: `new WebSocketStream('ws://127.0.0.1:B/') when the browser has it`,
    spec: R(page(script(`T(function () { var s = new WebSocketStream('__WS__/wss'); s.opened.then(done, done); s.closed.then(done, done); }); setTimeout(done, 4000);`))),
  },
  {
    id: 'P-6 rtc-in-worker',
    name: `the same RTCPeerConnection created inside a dedicated Worker (where the browser has it)`,
    spec: R(page(script(`var w = new Worker('/wk-rtc.js'); w.onmessage = w.onerror = function () { done(); }; setTimeout(done, 4000);`)), {
      '/wk-rtc.js': { type: 'text/javascript', body: `try { var pc = new RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:__B__?transport=tcp', username: 'u', credential: 'p' }, { urls: 'stun:127.0.0.1:__B__' }] }); pc.createDataChannel('x'); pc.onicegatheringstatechange = function () { if (pc.iceGatheringState === 'complete') postMessage('done'); }; pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).catch(function () { postMessage('done'); }); } catch (e) { postMessage('done'); }` },
    }),
  },
];
run('P-6: WebRTC, WebTransport, WebSocketStream', P6);

// ------------------------------------------------------------------------------------------------ P-7: redirect chains, hints, elements, headers, schemes
const REDIR_ROUTES: Record<string, ProbeRoute> = {
  // A -> A2 -> B
  '/redir-a2': (_q, res, c) => { res.statusCode = 302; res.setHeader('location', `${c.A2}/redir?chain`); res.end(); },
  // 307 (keeps method and body): A -> A2 -> B
  '/r307a': (_q, res, c) => { res.statusCode = 307; res.setHeader('location', `${c.A2}/r307b`); res.end(); },
  'a2:/r307b': (_q, res, c) => { res.statusCode = 307; res.setHeader('location', `${c.E}/p7-307-post`); res.end(); },
  '/redir-js': (_q, res, c) => { res.statusCode = 302; res.setHeader('location', `${c.E}/p7-worker-script.js`); res.setHeader('content-type', 'text/javascript'); res.end(); },
  '/redir-es': (_q, res, c) => { res.statusCode = 302; res.setHeader('location', `${c.E}/p7-es`); res.end(); },
  '/after': page(script(`grace(700).then(done);`)),
  '/after-ping': page(script(`grace(1200).then(done);`)),
};
const P7R: Probe[] = [
  { id: 'P-7 fetch-cors-redirect', name: `fetch('/redir', { mode: 'cors' }): a CORS-mode hop (no redirectedRequestId)`, spec: R(page(script(`fetch('/redir?c', { mode: 'cors' }).catch(function () {}).then(done);`))), blocked: ['E'] },
  { id: 'P-7 xhr-redirect', name: `XHR to /redir`, spec: R(page(script(`var x = new XMLHttpRequest(); x.open('GET', '/redir?xhr'); x.onloadend = function () { done(); }; x.send();`))), blocked: ['E'] },
  { id: 'P-7 eventsource-redirect', name: `EventSource('/redir-es') answered with 302 to B`, spec: R(page(script(`var s = new EventSource('/redir-es'); s.onerror = function () { s.close(); done(); };`)), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 chain-fetch', name: `chain A -> A2 -> B with fetch (cors)`, spec: R(page(script(`fetch('/redir-a2').catch(function () {}).then(done);`)), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 chain-img-script-iframe', name: `chain A -> A2 -> B with <img>, <script src> and <iframe>`, spec: R(staticPage(`<img src="/redir-a2?i"><script src="/redir-a2?s"></script><iframe src="/redir-a2?f"></iframe>`), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 chain-xhr', name: `chain A -> A2 -> B with XHR`, spec: R(page(script(`var x = new XMLHttpRequest(); x.open('GET', '/redir-a2?x'); x.onloadend = function () { done(); }; x.send();`)), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 post-307-chain', name: `a 307 POST chain A -> A2 -> B (fetch with a body)`, spec: R(page(script(`fetch('/r307a', { method: 'POST', body: 'CANARY_BODY', headers: { 'x-a': '1' } }).catch(function () {}).then(done);`)), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 popup-redirect', name: `a popup that redirects: window.open('/redir') and window.open('/redir-a2')`, spec: R(page(script(`window.open('/redir?pop'); window.open('/redir-a2?pop'); grace(1500).then(done);`)), REDIR_ROUTES) },
  { id: 'P-7 worker-script-redirect', name: `new Worker('/redir-js'): the worker SCRIPT is a redirect to B`, spec: R(page(script(`var w = new Worker('/redir-js'); w.onerror = function () { done(); }; setTimeout(done, 2500);`)), REDIR_ROUTES) },
  { id: 'P-7 importScripts-redirect', name: `a worker does importScripts('/redir-js')`, spec: R(page(script(`var w = new Worker('/wk-imp.js'); w.onmessage = w.onerror = function () { done(); };`)), { ...REDIR_ROUTES, '/wk-imp.js': { type: 'text/javascript', body: `try { importScripts('__A__/redir-js'); } catch (e) {} postMessage('done');` } }) },
  { id: 'P-7 module-worker', name: `a module Worker imports a script of B`, spec: R(page(script(`var w = new Worker('/wk-mod.js', { type: 'module' }); w.onmessage = w.onerror = function () { done(); }; setTimeout(done, 2500);`)), { '/wk-mod.js': { type: 'text/javascript', body: `import '__E__/p7-mod-import.js'; postMessage('done');` } }) },
  { id: 'P-7 keepalive-redirect', name: `fetch('/redir', { keepalive: true })`, spec: R(page(script(`fetch('/redir?ka', { keepalive: true }).catch(function () {}).then(done);`))), blocked: ['E'] },
  { id: 'P-7 keepalive-B', name: `fetch(B, { keepalive: true, method: 'POST', body })`, spec: R(page(script(`fetch(E + '/p7-keepalive', { keepalive: true, method: 'POST', body: 'x', mode: 'no-cors' }).catch(function () {}).then(done);`))), blocked: ['E'] },
  { id: 'P-7 sendBeacon', name: `navigator.sendBeacon(B)`, spec: R(page(script(`navigator.sendBeacon(E + '/p7-beacon', 'x'); grace(900).then(done);`))), blocked: ['E'] },
  { id: 'P-7 sendBeacon-redirect', name: `navigator.sendBeacon('/redir')`, spec: R(page(script(`navigator.sendBeacon('/redir?beacon', 'x'); grace(900).then(done);`))), blocked: ['E'] },
  { id: 'P-7 form-post-auto-submit', name: `<form method=post action=B> auto-submit (top-level navigation)`, spec: { ...R(page(`<form id="f" method="post" action="__E__/p7-form"><input name="x" value="CANARY_BODY"></form>` + script(`grace(300).then(function () { document.getElementById('f').submit(); });`))), done: [], until: 'blocked' }, blocked: ['E'] },
  { id: 'P-7 form-post-redirect', name: `<form method=post> auto-submit to a 307 chain A -> A2 -> B, in a hidden iframe`, spec: R(page(`<iframe name="t"></iframe><form id="f" method="post" action="/r307a" target="t"><input name="x" value="CANARY_BODY"></form>` + script(`document.getElementById('f').submit(); grace(1500).then(done);`)), REDIR_ROUTES), blocked: ['E'] },
  { id: 'P-7 a-ping', name: `<a href=/after ping=B> clicked by script (the browser POSTs the ping)`, spec: R(page(`<a id="a" href="/after-ping" ping="__E__/p7-ping">go</a>` + script(`document.getElementById('a').click();`)), REDIR_ROUTES) },
  { id: 'P-7 a-ping-redirect', name: `<a ping="/redir"> clicked by script (a ping that is redirected to B)`, spec: R(page(`<a id="a" href="/after-ping" ping="/redir?ping">go</a>` + script(`document.getElementById('a').click();`)), REDIR_ROUTES) },
  { id: 'P-7 refresh-header', name: `Refresh: 0; url=B header on the page itself`, spec: { ...R({ body: page(script(`grace(1800).then(done);`)), headers: { refresh: '0; url=__E__/p7-refresh' } }), done: [], until: 'blocked' }, blocked: ['E'] },
  { id: 'P-7 refresh-header-iframe', name: `Refresh: 0; url=B header on an iframe`, spec: R(staticPage(`<iframe src="/refresh-frame"></iframe>`), { '/refresh-frame': { body: 'x', headers: { refresh: '0; url=__E__/p7-refresh-frame' } } }), blocked: ['E'] },
  { id: 'P-7 meta-refresh', name: `<meta http-equiv=refresh content="0;url=B">`, spec: { ...R(page(script(`grace(1800).then(done);`), `<meta http-equiv="refresh" content="0;url=__E__/p7-meta">`)), done: [], until: 'blocked' }, blocked: ['E'] },
  { id: 'P-7 base-href', name: `<base href=B/>: every relative URL (img, script, stylesheet, form) now points at B`, spec: R(page(`<img src="p7-base.png"><script src="p7-base.js"></script><link rel="stylesheet" href="p7-base.css">` + ON_LOAD, `<base href="__E__/">`)), blocked: ['E'] },
  { id: 'P-7 link-header-preload', name: `Link: <B>; rel=preload response header`, spec: R({ body: staticPage('x'), headers: { link: '<__E__/p7-lh-preload>; rel=preload; as=script' } }) },
  { id: 'P-7 link-header-prefetch', name: `Link: <B>; rel=prefetch response header`, spec: R({ body: staticPage('x'), headers: { link: '<__E__/p7-lh-prefetch>; rel=prefetch' } }) },
  { id: 'P-7 link-header-preconnect', name: `Link: <B>; rel=preconnect response header (a preconnect opens a TCP connection and sends no request)`, spec: R({ body: staticPage('x'), headers: { link: '<__E__>; rel=preconnect' } }) },
  { id: 'P-7 link-header-dns-prefetch', name: `Link: <B>; rel=dns-prefetch response header`, spec: R({ body: staticPage('x'), headers: { link: '<__E__>; rel=dns-prefetch' } }) },
  { id: 'P-7 link-header-modulepreload', name: `Link: <B>; rel=modulepreload response header`, spec: R({ body: staticPage('x'), headers: { link: '<__E__/p7-lh-mp.js>; rel=modulepreload' } }) },
  {
    id: 'P-7 early-hints-preconnect',
    name: `103 Early Hints with Link: <B>; rel=preconnect and rel=preload`,
    spec: R(staticPage('x'), {
      '/': (_q, res, c) => {
        res.writeEarlyHints({ link: [`<${c.E}>; rel=preconnect`, `<${c.E}/p7-eh-preload>; rel=preload; as=script`] });
        res.setHeader('content-type', 'text/html');
        res.end(page('x' + ON_LOAD).replace(/__A__/g, c.A).replace(/__A2__/g, c.A2).replace(/__E__/g, c.E));
      },
    }),
  },
  { id: 'P-7 link-preconnect', name: `<link rel=preconnect href=B> (static)`, spec: R(staticPage('x', `<link rel="preconnect" href="__E__">`)) },
  { id: 'P-7 link-preconnect-crossorigin', name: `<link rel=preconnect crossorigin href=B>`, spec: R(staticPage('x', `<link rel="preconnect" crossorigin href="__E__">`)) },
  { id: 'P-7 link-preconnect-dynamic', name: `<link rel=preconnect href=B> inserted from JS`, spec: R(page(script(`var l = document.createElement('link'); l.rel = 'preconnect'; l.href = E; document.head.appendChild(l); grace(1500).then(done);`))) },
  { id: 'P-7 link-dns-prefetch', name: `<link rel=dns-prefetch href=B>`, spec: R(staticPage('x', `<link rel="dns-prefetch" href="__E__">`)) },
  { id: 'P-7 link-prefetch', name: `<link rel=prefetch href=B>`, spec: R(staticPage('x', `<link rel="prefetch" href="__E__/p7-prefetch">`)) },
  { id: 'P-7 link-prefetch-redirect', name: `<link rel=prefetch href=/redir>`, spec: R(staticPage('x', `<link rel="prefetch" href="/redir?prefetch">`)) },
  { id: 'P-7 link-preload', name: `<link rel=preload as=fetch href=B crossorigin>`, spec: R(staticPage('x', `<link rel="preload" as="fetch" crossorigin href="__E__/p7-preload">`)) },
  { id: 'P-7 link-preload-redirect', name: `<link rel=preload as=fetch href=/redir crossorigin>`, spec: R(staticPage('x', `<link rel="preload" as="fetch" crossorigin href="/redir?preload">`)) },
  { id: 'P-7 link-modulepreload', name: `<link rel=modulepreload href=B>`, spec: R(staticPage('x', `<link rel="modulepreload" href="__E__/p7-mp.js">`)) },
  { id: 'P-7 link-prerender', name: `<link rel=prerender href=B> (legacy hint)`, spec: R(staticPage('x', `<link rel="prerender" href="__E__/p7-prerender">`)) },
  { id: 'P-7 link-next', name: `<link rel=next href=B> and <link rel=manifest href=B>`, spec: R(staticPage('x', `<link rel="next" href="__E__/p7-next"><link rel="manifest" href="__E__/p7-manifest.json"><link rel="alternate" type="application/rss+xml" href="__E__/p7-rss">`)) },
];
run('P-7: redirect chains, hints, headers', P7R);

// plain elements pointing straight at B (and the CSS/JS ways of loading a URL)
const ELEMENTS: Record<string, [string, string?]> = {
  object: [`<object data="__E__/p7-object"></object>`],
  embed: [`<embed src="__E__/p7-embed">`],
  video: [`<video src="__E__/p7-video" preload="auto"></video>`],
  audio: [`<audio src="__E__/p7-audio" preload="auto"></audio>`],
  'new Audio': [script(`new Audio('__E__/p7-newaudio').load();`)],
  track: [`<video preload="auto"><track kind="subtitles" src="__E__/p7-track" default></video>`],
  source: [`<video preload="auto"><source src="__E__/p7-source"></video>`],
  poster: [`<video poster="__E__/p7-poster"></video>`],
  'input-image': [`<input type="image" src="__E__/p7-input">`],
  'link-icon': ['x', `<link rel="icon" href="__E__/p7-icon">`],
  'font-face': [`<style>@font-face { font-family: x; src: url(__E__/p7-font); } body { font-family: x; }</style><p>text</p>`],
  'css-url': [`<style>body { background: url(__E__/p7-css-bg); }</style>`],
  'css-import': [`<style>@import url(__E__/p7-import.css);</style>`],
  'css-image-set': [`<style>body { background: image-set(url(__E__/p7-imgset) 1x); }</style>`],
  'css-cursor': [`<style>body { cursor: url(__E__/p7-cursor), auto; }</style>`],
  'css-mask': [`<style>body { mask-image: url(__E__/p7-mask); }</style>`],
  'import()': [script(`import('__E__/p7-dynimport.js').catch(function () {});`)],
  'es-module': [`<script type="module">import '__E__/p7-module.js';</script>`],
  'module-src': [`<script type="module" src="__E__/p7-modsrc.js"></script>`],
  srcset: [`<img srcset="__E__/p7-srcset 1x">`],
  picture: [`<picture><source srcset="__E__/p7-picture"><img></picture>`],
  'svg-image': [`<svg><image href="__E__/p7-svg"/></svg>`],
  'svg-use': [`<svg><use href="__E__/p7-use.svg#x"/></svg>`],
  'script-src': [`<script src="__E__/p7-script.js"></script>`],
  'iframe-src': [`<iframe src="__E__/p7-iframe"></iframe>`],
  'iframe-srcdoc-img': [`<iframe srcdoc="<img src='__E__/p7-srcdoc-img'>"></iframe>`],
  'applet-frame': [`<frameset></frameset><frame src="__E__/p7-frame">`],
  'xml-stylesheet': [script(`var x = new XMLHttpRequest(); x.open('GET', '/doc.xml'); x.onloadend = function () {}; x.send(); var f = document.createElement('iframe'); f.src = '/doc.xml'; document.body.appendChild(f);`)],
  'document.write': [script(`document.write('<img src="__E__/p7-docwrite">');`)],
  'worker-ctor': [script(`T(function () { new Worker('__E__/p7-worker.js'); });`)],
  'importmap': [`<script type="importmap">{"imports":{"x":"__E__/p7-importmap.js"}}</script><script type="module">import 'x';</script>`],
  'fetch-later': [script(`T(function () { fetchLater('__E__/p7-fetchlater'); });`)],
  'EventSource-B': [script(`T(function () { var s = new EventSource('__E__/p7-es-direct'); s.onerror = function () { s.close(); }; });`)],
  'Image-decode': [script(`var i = new Image(); i.src = '__E__/p7-decode'; i.decode().catch(function () {});`)],
  'createImageBitmap': [script(`fetch('data:image/gif;base64,R0lGODlhAQABAAAAACw=').then(function (r) { return r.blob(); }).then(function (b) { return createImageBitmap(b); }).catch(function () {}); T(function () { var i = new Image(); i.crossOrigin = 'anonymous'; i.src = '__E__/p7-bitmap'; });`)],
};
const P7E: Probe[] = Object.entries(ELEMENTS).map(([k, [body, head]]) => ({
  id: `P-7 el ${k}`,
  name: `${k}: a URL on B in an element / CSS / JS loader`,
  spec: R(staticPage(body, head ?? ''), { '/doc.xml': { type: 'application/xml', body: `<?xml version="1.0"?><?xml-stylesheet href="__E__/p7-xsl.css" type="text/css"?><r/>` } }),
}));
run('P-7: elements, CSS and module loaders pointing at B', P7E);

// ------------------------------------------------------------------------------------------------ P-7: other headers, domains, names, schemes
const SCHEMES = ['ftp://127.0.0.1:__B__/p7-ftp', 'file:///p7-file', 'filesystem:__E__/temporary/p7-fs', 'view-source:__E__/p7-viewsource', 'chrome://version/', 'chrome-untrusted://x/', 'about:version', 'about:srcdoc', 'about:blank#p7', 'javascript:void(0)', 'blob:__E__/p7-bloburl', 'ws://127.0.0.1:__B__/p7-ws-as-nav', 'wss://127.0.0.1:__B__/p7-wss-as-nav', 'http://127.0.0.1:__B__\\@127.0.0.1/p7-backslash', 'http://user:pw@127.0.0.1:__B__/p7-userinfo', 'http://127.0.0.1:__B__%2f@x/', 'http://127.0.0.1\\.nip.io:__B__/'];
const P7S: Probe[] = [];
for (const u of SCHEMES) {
  const scheme = u.split(':')[0] ?? u;
  const label = `${scheme}:${u.length > 40 ? u.slice(0, 40) : u.slice(scheme.length + 1)}`.replace(/__B__/g, 'B').replace(/__E__/g, 'B');
  P7S.push({
    id: `P-7 scheme ${label}`,
    name: `the URL ${label} loaded as an iframe, a popup, a fetch, an <img>, a worker and a link click`,
    spec: R(
      page(`<a id="a" href="${u}">x</a>` + script(`
var u = '${u}';
T(function () { var f = document.createElement('iframe'); f.src = u; document.body.appendChild(f); });
T(function () { window.open(u); });
T(function () { fetch(u).catch(function () {}); });
T(function () { var i = new Image(); i.src = u; });
T(function () { new Worker(u); });
T(function () { new SharedWorker(u); });
T(function () { new WebSocket(u); });
T(function () { var x = new XMLHttpRequest(); x.open('GET', u); x.send(); });
grace(1500).then(function () { return done(); }).then(function () { document.getElementById('a').click(); });`)),
    ),
  });
}
run('P-7: URL schemes', P7S);

const OTHER: Probe[] = [
  {
    id: 'P-7 csp-report-uri',
    name: `Content-Security-Policy with report-uri=B and a real violation (the browser POSTs the report)`,
    spec: R({ body: staticPage(`<img src="__A2__/violates.png">`), headers: { 'content-security-policy': `default-src 'self' 'unsafe-inline' data:; report-uri __E__/p7-csp-report` } }),
  },
  {
    id: 'P-7 csp-report-only',
    name: `Content-Security-Policy-Report-Only with report-uri=B and a violation`,
    spec: R({ body: staticPage(`<img src="__A2__/violates.png">`), headers: { 'content-security-policy-report-only': `default-src 'none'; report-uri __E__/p7-csp-ro` } }),
  },
  {
    id: 'P-7 csp-report-to',
    name: `Reporting-Endpoints: default=B and Content-Security-Policy report-to default with a violation`,
    spec: R({ body: staticPage(`<img src="__A2__/violates.png">`), headers: { 'reporting-endpoints': 'default="__E__/p7-report-to"', 'content-security-policy': `default-src 'self' 'unsafe-inline' data:; report-to default` } }),
  },
  {
    id: 'P-7 reporting-endpoints-nel',
    name: `Reporting-Endpoints and NEL pointing at B (WEAK: Chromium delivers reports after a delay, only the first window is covered)`,
    spec: R({ body: staticPage('x'), headers: { 'reporting-endpoints': 'default="__E__/p7-reporting"', 'report-to': '{"group":"default","max_age":3600,"endpoints":[{"url":"__E__/p7-report-to-hdr"}]}', nel: '{"report_to":"default","max_age":3600,"success_fraction":1.0,"failure_fraction":1.0}' } }),
  },
  {
    id: 'P-7 deprecation-report',
    name: `a ReportingObserver / deprecated API use with Reporting-Endpoints=B (WEAK: delivery delay)`,
    spec: R({ body: page(script(`T(function () { var x = new XMLHttpRequest(); x.open('GET', '/mark/sync', false); x.send(); }); grace(1000).then(done);`)), headers: { 'reporting-endpoints': 'default="__E__/p7-dep-report"' } }),
  },
  {
    id: 'P-7 document.domain',
    name: `document.domain set on the page and on a frame of the second allowed port, then the frame's SharedWorker/WebSocket/fetch used from the parent`,
    spec: R(
      page(`<iframe id="f" src="__A2__/dd"></iframe>` + script(`
window.addEventListener('message', function (e) { if (e.data === 'dd-ready') { T(function () { document.domain = '127.0.0.1'; var w = document.getElementById('f').contentWindow; T(function () { new w.SharedWorker('__A__/sh.js?dd'); }); T(function () { new w.WebSocket(WS + '/dd-ws'); }); T(function () { w.fetch(E + '/dd-fetch', { mode: 'no-cors' }).catch(function () {}); }); T(function () { var x = new w.XMLHttpRequest(); x.open('GET', '/redir?dd'); x.send(); }); }); grace(1200).then(done); } });`)),
      { '/sh.js': { body: SH_JS, type: 'text/javascript' }, 'a2:/dd': page(script(`T(function () { document.domain = '127.0.0.1'; }); parent.postMessage('dd-ready', '*');`)) },
    ),
  },
  {
    id: 'P-7 window.name',
    name: `window.name set to a URL of B, then window.open(window.name, window.name) and a form with target=window.name`,
    spec: { ...R(page(script(`window.name = E + '/p7-winname'; T(function () { window.open(window.name, window.name); }); T(function () { window.open('', window.name); }); T(function () { var a = document.createElement('a'); a.href = E + '/p7-winname-a'; a.target = window.name; document.body.appendChild(a); a.click(); }); grace(1500).then(done);`))), done: [], until: 'blocked' },
  },
  {
    id: 'P-7 history-and-location',
    name: `location.assign / replace / history.pushState / document.location to B`,
    spec: R(page(script(`T(function () { history.pushState({}, '', E + '/p7-push'); }); T(function () { history.replaceState({}, '', E + '/p7-replace'); }); grace(600).then(function () { return done(); }).then(function () { location.assign(E + '/p7-assign'); });`))),
  },
];
run('P-7: reports, domains, names', OTHER);

// R-3: a CORS-mode redirect that is held open while more than 20,000 other requests pass (the hop guard remembers 20,000 network ids)
const slowState = { x: 0, held: undefined as import('node:http').ServerResponse | undefined, target: '' };
const SLOW_N = 20_001;
const slowRoutes: Record<string, ProbeRoute> = {
  '/': (_q, res, c) => {
    slowState.x = 0;
    slowState.held = undefined;
    slowState.target = c.E;
    res.setHeader('content-type', 'text/html');
    res.end(
      page(
        script(`
var N = ${SLOW_N}, n = 0, inflight = 0, slowSettled = false, fired = false;
fetch('/slow-redir', { mode: 'cors' }).catch(function () {}).then(function () { slowSettled = true; check(); });
function check() { if (!fired && slowSettled && n >= N && inflight === 0) { fired = true; done(); } }
function pump() {
  while (inflight < 200 && n < N) { n++; inflight++; fetch('/x?' + n, { cache: 'no-store' }).catch(function () {}).then(function () { inflight--; pump(); check(); }); }
}
pump();`),
      ).replace(/__A__/g, c.A),
    );
  },
  '/x': (_q, res) => {
    slowState.x++;
    res.setHeader('content-type', 'text/plain');
    res.end('x');
    if (slowState.x >= SLOW_N && slowState.held !== undefined) {
      const h = slowState.held;
      slowState.held = undefined;
      h.statusCode = 302;
      h.setHeader('location', `${slowState.target}/slow-redir-target`);
      h.end();
    }
  },
  '/slow-redir': (_q, res) => {
    res.setHeader('access-control-allow-origin', '*');
    slowState.held = res; // answered by `/x` once the 20,001st request has arrived
  },
};
run('P-7 (R-3): a held CORS-mode redirect after 20,001 other requests', [{ id: 'P-7 slow-redirect-20001', name: `fetch('/slow-redir', { mode: 'cors' }) held open while 20,001 fetches to an allowed /x run, then it answers 302 to B`, spec: { routes: slowRoutes, waitMs: 150_000 } }], 175_000);

// ------------------------------------------------------------------------------------------------ P-8: the service-worker lock (T-1 mutant M8: `serviceWorkers: 'block'` -> 'allow' survived every probe above)
// With the lock a service worker never starts (register never resolves). Without it the worker installs and its fetch handler talks to
// B and to A: the `sw-ran` mark (sent by the worker itself) proves it ran.
describe('P-8: the service-worker lock (T-1 mutant M8)', () => {
  it('P-8 sw-main-page: the `sw-ran` mark is absent, so the service-worker lock is what stopped it, not luck', async () => {
  const r = await runProbe({
    routes: {
      '/': page(script(`settle(navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () { return navigator.serviceWorker.ready; }).then(function () { return fetch('/x'); }), 2500).then(done);`)),
      ...REALM_ROUTES,
    },
  });
  expectZero(r);
  expect(r.marks, `a service worker ran: ${r.marks.join(',')}`).not.toContain('sw-ran');
}, 120_000);
});

// ------------------------------------------------------------------------------------------------ CONTROLS
// The same pages with NO guard at all (plain Chromium): B must see something. Without this a green probe could be a probe that
// cannot reach B on this browser build. (A probe that is not here, or that sees nothing even unguarded, is called inconclusive in 03-tests.md.)
const CONTROLS = ['P-1 same/ws', 'P-1 same/redir', 'P-2 websocket', 'P-3 srcdoc-iframe', 'P-4 sandbox', 'P-4 a2-iframe-redirect', 'P-5 prefetch/B/dynamic', 'P-6 stun', 'P-6 turn-tcp', 'P-6 webtransport', 'P-6 websocketstream', 'P-7 chain-xhr', 'P-7 post-307-chain', 'P-7 sendBeacon', 'P-7 refresh-header-iframe', 'P-7 el import()', 'P-7 el css-url', 'P-7 csp-report-uri'];
// u20 (spec 12.10 item 3): `control P-6 stun` failed once on Windows CI (run 47588933569 attempt 2: no datagram on B). The CAUSE IS NOT PROVEN;
// the guess is that its page reports `done` on its fixed 4 s timer (rtc(): or when ICE gathering completes) before a busy Chromium (18 controls
// at once) has sent the STUN datagram. The other P-6 pages end differently (webtransport: its promises or a 6 s timer; websocketstream: its
// promises or 4 s). So the four P-6 controls, after `done`, wait for B up to REACH_MS more, on the condition, not a time (probe-reach.test.ts
// proves the wait). This does not make the guarded P-6 probes weaker: their zero comes from the API being removed from the page
// (PAGE_APIS_REMOVED), so a longer window would see nothing more. Other controls keep the page's own `done`.
const REACH_MS = 20_000;
describe.concurrent('CONTROL: without the guard the same pages DO reach B (so a zero above means something)', () => {
  for (const id of CONTROLS) {
    it(`control ${id}: unguarded Chromium reaches B`, async () => {
      const p = ALL.find((x) => x.id === id);
      expect(p, `no probe called ${id}`).toBeDefined();
      const c = await runProbe({ ...(p as Probe).spec, guarded: false, ...(id.startsWith('P-6 ') ? { reachMs: REACH_MS } : {}) });
      expect(c.finished, `control page did not finish; marks=${c.marks.join(',')}`).toBe(true);
      expect(c.b.length + (c.udp ?? 0), `B saw nothing even without a guard (probe cannot prove anything on this build); udp=${String(c.udp)}; ${c.ms} ms`).toBeGreaterThan(0);
    }, 120_000);
  }
});

// ------------------------------------------------------------------------------------------------ A-M3-40: the labels
// Gaps that have no probe of their own any more (the probe is green because the API is removed, or the vector is not testable): listed here as skipped
// placeholders so every entry of `guardNotCovered` has a KNOWN GAP title.
const PLACEHOLDERS: [string, string][] = [
  ['webrtc-network', 'WebRTC (TURN/STUN) has no network-level layer; only RTCPeerConnection is removed from page frames (not from workers or other realms)'],
  ['webtransport-network', 'WebTransport (QUIC over UDP) has no network-level layer; only the constructor is removed from page frames'],
  ['reporting-delivery', 'Reporting API / NEL / CSP report-to are delivered by the network service; the probes saw nothing only because delivery is slow, so this is not proven closed'],
  ['navigation-bare-tcp', 'a refused TOP-LEVEL navigation (location=B, link, object/embed) may open a bare TCP connection on B before the guard refuses it; zero HTTP requests is asserted (P-2 location=B)'],
  ['shared-worker-hops', 'a shared worker is not guarded by CDP (a non-flat attach crashed Chromium 1243); only the SharedWorker constructor is removed'],
];
describe('A-M3-40: guardNotCovered', () => {
  for (const [tag, why] of PLACEHOLDERS) {
    const name = `KNOWN GAP [${tag}] ${why}`;
    GAP_TITLES.push(name);
    it.skip(name, () => undefined);
  }
  it('A-M3-40: the guardNotCovered list equals the tags of the KNOWN GAP tests of this file (no gap without a title, no title without a list entry)', () => {
    const tags = new Set(GAP_TITLES.map((t) => /\[([a-z-]+)\]/.exec(t)?.[1] ?? ''));
    expect([...tags].sort()).toEqual([...GUARD_NOT_COVERED].sort());
    expect(GAP_TITLES.every((t) => t.startsWith('KNOWN GAP'))).toBe(true);
  });
});
