// Second fix pass: A-11 (R10 fix, same graph as before) and A-12 (match-work budget of 10,000,000 comparisons).
// Expected values come from the spec text (A-11, A-12, M1.4 matching rules, M2.0 limit.hit), never from analyzer output.
// The hand-written graph in the first describe is written from the M1.4 rules and the source lines below.
import { describe, expect, it } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';
import type { Diagnostic, Flow, Graph } from '@system-atlas/schema';
import type { AnalyzeResult } from '../src/index.ts';
import { cleanupTmpAfterAll, fixture, run, tmp, tmpApp as app } from './helpers.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

cleanupTmpAfterAll();

const MiB = 1024 * 1024;
const limitHits = (ds: Diagnostic[]): Diagnostic[] => ds.filter((d) => d.code === 'limit.hit');
const rssMiB = (): number => Math.round(process.memoryUsage().rss / MiB);

// ------------------------------------------------------------------------------------------------ A-11 (R10)
describe('A-11 R10: same graph as before for a small handler-with-tables app (hand-written expected graph)', () => {
  // server/index.js, line numbers matter (M1.4: `file` is "path:LINE"):
  //  1 const express = require('express');
  //  2 const app = express();
  //  3 const db = require('./db');
  //  4 function h(req, res) {
  //  5   db.prepare('SELECT id FROM users').all();          <- the same SELECT twice: ONE step (dedup by verb + table)
  //  6   db.prepare('SELECT id FROM users').all();
  //  7   res.status(201).json([]);
  //  8 }
  //  9 app.get('/a', h);                                     <- two routes share the handler h
  // 10 app.get('/b', h);
  // 11 app.post('/c', (req, res) => {                        <- an inline handler (no memo) with its own SQL and status
  // 12   db.prepare('DELETE FROM users WHERE id = 1').run();
  // 13   res.sendStatus(204);
  // 14 });
  // 15 module.exports = app;
  const server = [
    "const express = require('express');",
    'const app = express();',
    "const db = require('./db');",
    'function h(req, res) {',
    "  db.prepare('SELECT id FROM users').all();",
    "  db.prepare('SELECT id FROM users').all();",
    '  res.status(201).json([]);',
    '}',
    "app.get('/a', h);",
    "app.get('/b', h);",
    "app.post('/c', (req, res) => {",
    "  db.prepare('DELETE FROM users WHERE id = 1').run();",
    '  res.sendStatus(204);',
    '});',
    'module.exports = app;',
    '',
  ].join('\n');
  const api = [
    'export async function getA() {', // 1
    "  const res = await fetch('/a');",
    '  return res.json();',
    '}',
    '',
    'export async function getB() {', // 6
    "  const res = await fetch('/b');",
    '  return res.json();',
    '}',
    '',
    'export async function addC() {', // 11
    "  const res = await fetch('/c', { method: 'POST' });",
    '  return res.json();',
    '}',
    '',
  ].join('\n');
  const appJsx = [
    "import React from 'react';",
    "import { getA, getB, addC } from './api.js';",
    'export default function App() {', // 3
    '  getA();',
    '  getB();',
    '  addC();',
    '  return <main />;',
    '}',
    '',
  ].join('\n');

  const node = (id: string, title: string, file: string, kind: string, tier: number, order: number, module: string, meta?: object) => ({
    id,
    title,
    file,
    kind,
    tier,
    order,
    module,
    ...(meta ? { meta } : {}),
  });
  // M1.4: order inside a tier = ascending by (file path, line); 'client/src/App.jsx' < 'client/src/api.js' (upper case first).
  const expectedNodes = [
    node('client:client/src/App.jsx#App', 'App', 'client/src/App.jsx:3', 'client', 0, 0, 'client'),
    node('client:client/src/api.js#getA', 'getA()', 'client/src/api.js:1', 'client', 0, 1, 'client', { parsesJson: true }),
    node('client:client/src/api.js#getB', 'getB()', 'client/src/api.js:6', 'client', 0, 2, 'client', { parsesJson: true }),
    node('client:client/src/api.js#addC', 'addC()', 'client/src/api.js:11', 'client', 0, 3, 'client', { parsesJson: true }),
    node('service:server/index.js#app', 'Express app', 'server/index.js:2', 'service', 2, 0, 'server'),
    node('route:GET /a', 'GET /a', 'server/index.js:9', 'service', 2, 1, 'server', { statuses: [201] }),
    node('route:GET /b', 'GET /b', 'server/index.js:10', 'service', 2, 2, 'server', { statuses: [201] }),
    node('route:POST /c', 'POST /c', 'server/index.js:11', 'service', 2, 3, 'server', { statuses: [204] }),
    node('db:sqlite#users', 'users', 'sqlite', 'db', 4, 0, 'data'),
  ];
  const request = (fn: string, method: string, path: string, verb: string): object => ({
    kind: 'request',
    steps: [
      { from: 'client:client/src/App.jsx#App', to: `client:client/src/api.js#${fn}`, label: 'call' },
      { from: `client:client/src/api.js#${fn}`, to: 'service:server/index.js#app', label: `${method} ${path}` },
      { from: 'service:server/index.js#app', to: `route:${method} ${path}`, label: 'route' },
      { from: `route:${method} ${path}`, to: 'db:sqlite#users', label: verb },
    ],
  });
  const expectedFlows = [request('getA', 'GET', '/a', 'SELECT'), request('getB', 'GET', '/b', 'SELECT'), request('addC', 'POST', '/c', 'DELETE')];

  it('happy-path A-11: nodes, flows and diagnostics equal the hand-written graph (shared handler, duplicate SELECT, inline handler, one table)', async () => {
    const root = await app({ 'server/index.js': server, 'server/db.js': 'module.exports = {};\n', 'client/src/api.js': api, 'client/src/App.jsx': appJsx });
    const r = await run(root);
    expect(r.graph.nodes).toEqual(expectedNodes);
    // flow `id` and `name` are not defined by M1.4 (known spec gap), so compare kind + steps, sorted
    const view = (f: object): string => {
      const x = f as { kind: string; steps: unknown };
      return JSON.stringify({ kind: x.kind, steps: x.steps });
    };
    expect(r.graph.flows.map(view).sort()).toEqual(expectedFlows.map(view).sort());
    expect(r.graph.project.stack).toEqual({ frontend: 'react', backend: 'express' });
    expect(r.diagnostics).toEqual([]);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  }, 60_000);
});

describe('A-11 R10: reviewer shape 5,000 tables x 20,000 routes of ONE handler (regression, generous bound)', () => {
  it('R10 reviewer shape: 5,000 tables x 20,000 routes finishes under 30 s (coder measured 3.7 s and 333 MiB in a separate process; before the fix: not finished after 600 s), no limit.hit, memory under 900 MiB', async () => {
    const K = 5_000;
    const N = 20_000;
    const lines = ["const express = require('express');", 'const app = express();', 'const db = require("./db");', 'function h(req, res) {'];
    for (let i = 0; i < K; i++) lines.push(`  db.all('SELECT * FROM t${i}');`);
    lines.push('  res.json([]);', '}');
    for (let i = 0; i < N; i++) lines.push(`app.get('/a${i}', h);`);
    lines.push('module.exports = app;');
    const text = lines.join('\n') + '\n';
    expect(Buffer.byteLength(text)).toBeLessThan(MiB);
    const clientFiles = {
      'client/src/api.js': "export async function get() { const r = await fetch('/a0'); return r.json(); }\n",
      'client/src/App.jsx': "import React from 'react';\nimport { get } from './api.js';\nexport default function App() {\n  get();\n  return <main />;\n}\n",
    };
    const root = await app({ 'server/index.js': text, 'server/db.js': 'module.exports = {};\n', ...clientFiles });
    const t0 = Date.now();
    const r = await run(root);
    const elapsed = Date.now() - t0;
    const rss = rssMiB();
    console.warn(`R10 reviewer shape (5,000 x 20,000): ${elapsed} ms, rss ${rss} MiB, nodes ${r.graph.nodes.length}`);
    expect(elapsed).toBeLessThan(30_000);
    expect(rss).toBeLessThan(900);
    // nothing is cut: 20,000 routes + 5,000 tables + the app + App + get = 25,003 nodes (derived from the keep rules of M1.3 step 5)
    expect(r.graph.nodes.filter((n) => n.id.startsWith('route:'))).toHaveLength(N);
    expect(r.graph.nodes.filter((n) => n.id.startsWith('db:'))).toHaveLength(K);
    expect(r.graph.nodes).toHaveLength(N + K + 3);
    expect(limitHits(r.diagnostics)).toEqual([]);
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(1);
    // the one flow ends in the K tables of the shared handler: one step per table
    const flow = r.graph.flows.find((f) => f.kind === 'request') as Flow;
    expect(flow.steps.filter((s) => s.to.startsWith('db:'))).toHaveLength(K);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  }, 120_000);
});

// ------------------------------------------------------------------------------------------------ A-12
const BUDGET = 10_000_000;

/** server: `routes` routes `/api/r<N>` in one file; client: one function per call, `fetch('/api/r<i>')`, 3 lines each (fn i starts at line 3i+1). */
function budgetFiles(routes: number, calls: number, dynamicTail: boolean): Record<string, string> {
  const server = ["const express = require('express');", 'const app = express();', 'const f = (q, s) => s.json({});'];
  for (let i = 0; i < routes; i++) server.push(`app.get('/api/r${i}', f);`);
  server.push('module.exports = app;');
  const api: string[] = [];
  for (let i = 0; i < calls; i++) api.push(`export async function c${i}() {`, `  return fetch('/api/r${i % routes}');`, '}');
  if (dynamicTail) api.push('export async function zdyn(u) {', '  return fetch(u);', '}'); // after every other call in (file, line) order
  return { 'server/index.js': server.join('\n') + '\n', 'client/src/api.js': api.join('\n') + '\n' };
}

/** fn id -> route id. One request flow exists per matched ROUTE (M1.3 step 5) and lists every matched caller:
 *  the steps into the app name the client functions, the step with label `route` names the route. */
function flowMap(g: Graph): Map<string, string> {
  const out = new Map<string, string>();
  const appId = 'service:server/index.js#app';
  for (const f of g.flows) {
    if (f.kind !== 'request') continue;
    const route = f.steps.find((s) => s.label === 'route')?.to;
    if (!route) continue;
    for (const st of f.steps) if (st.to === appId) out.set(st.from, route);
  }
  return out;
}
const fnId = (i: number): string => `client:client/src/api.js#c${i}`;

describe('A-12 match budget: a shape over 10,000,000 comparisons (20,000 routes x 2,000 calls = 40,000,000 wanted; every route is a candidate of every call, so the count does not depend on how candidates are chosen)', () => {
  let r1: AnalyzeResult;
  let r2: AnalyzeResult;
  let elapsed1 = 0;
  let elapsed2 = 0;
  let cacheDir = '';
  const prepare = (async () => {
    const root = await app(budgetFiles(20_000, 2_000, true));
    cacheDir = await tmp('atlas-cache-');
    let t = Date.now();
    r1 = await run(root, { cacheDir });
    elapsed1 = Date.now() - t;
    t = Date.now();
    r2 = await run(root, { cacheDir }); // second run: warm cache (facts cached; link always recomputed)
    elapsed2 = Date.now() - t;
    console.warn(`A-12 budget shape: run 1 ${elapsed1} ms (cold), run 2 ${elapsed2} ms (warm cache), flows ${r1.graph.flows.length}, rss ${rssMiB()} MiB`);
  })();

  it('exactly ONE limit.hit with args ["matchWork", 10000000], severity warn, no file/line', async () => {
    await prepare;
    const hits = limitHits(r1.diagnostics);
    expect(hits).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['matchWork', BUDGET] }]);
  }, 180_000);

  it('the cut calls get NO fetch.unmatched (not one, not tens of thousands): 0 of them for 1,500 cut calls', async () => {
    await prepare;
    expect(r1.diagnostics.filter((d) => d.code === 'fetch.unmatched')).toEqual([]);
    expect(r1.diagnostics.length).toBeLessThan(5); // limit.hit + fetch.dynamic, nothing like 1,500 extras
  }, 180_000);

  it('exactly 500 calls were examined: 500 flows (10,000,000 / 20,000 routes per call), and the other 1,500 calls have no flow', async () => {
    await prepare;
    const m = flowMap(r1.graph);
    expect(m.size).toBe(500);
    expect(r1.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(500);
  }, 180_000);

  it('(assumes the call order is file, then line, like every other order in the spec) the examined calls are the FIRST 500: c0..c499 matched to their routes, c500 and later not matched', async () => {
    await prepare;
    const m = flowMap(r1.graph);
    for (let i = 0; i < 500; i++) expect(m.get(fnId(i)), `c${i}`).toBe(`route:GET /api/r${i}`);
    for (const i of [500, 501, 1000, 1999]) expect(m.has(fnId(i)), `c${i} must not have a flow`).toBe(false);
  }, 180_000);

  it('the client nodes of the cut calls are kept (as for any unmatched call): c500, c1999 and zdyn are nodes', async () => {
    await prepare;
    const ids = new Set(r1.graph.nodes.map((n) => n.id));
    for (const id of [fnId(0), fnId(499), fnId(500), fnId(1999), 'client:client/src/api.js#zdyn']) expect(ids.has(id), id).toBe(true);
    expect(r1.graph.nodes.filter((n) => n.id.startsWith('client:client/src/api.js#c'))).toHaveLength(2_000);
    expect(GraphSchema.safeParse(r1.graph).success).toBe(true);
  }, 180_000);

  it('fetch.dynamic is still reported for a dynamic call that comes AFTER the cut (spec A-12 is silent; derived from M1 "dynamic fetch URL -> fetch.dynamic", which does not depend on matching)', async () => {
    await prepare;
    const dyn = r1.diagnostics.filter((d) => d.code === 'fetch.dynamic');
    expect(dyn).toHaveLength(1);
    expect(dyn[0]?.file).toBe('client/src/api.js');
    expect(dyn[0]?.line).toBe(3 * 2_000 + 2); // the `fetch(u)` line of zdyn
    expect(dyn[0]?.severity).toBe('warn');
  }, 180_000);

  it('deterministic: graph and diagnostics are byte-identical across two runs (cold, then warm cache)', async () => {
    await prepare;
    expect(JSON.stringify(r2.graph)).toBe(JSON.stringify(r1.graph));
    expect(JSON.stringify(r2.diagnostics)).toBe(JSON.stringify(r1.diagnostics));
  }, 180_000);

  it('bounded time: both runs finish under 60 s (coder measured about 6 s for the cold run in a separate process; before the budget this shape class took minutes)', async () => {
    await prepare;
    expect(elapsed1).toBeLessThan(60_000);
    expect(elapsed2).toBeLessThan(60_000);
  }, 180_000);
});

describe('A-12 boundary: the cut happens only when something is dropped', () => {
  it('exactly 10,000,000 comparisons (20,000 routes x 500 calls) -> no limit.hit, 500 flows, no unmatched', async () => {
    const r = await run(await app(budgetFiles(20_000, 500, false)));
    expect(limitHits(r.diagnostics)).toEqual([]);
    expect(flowMap(r.graph).size).toBe(500);
    expect(r.diagnostics.filter((d) => d.code === 'fetch.unmatched')).toEqual([]);
  }, 180_000);

  it('10,020,000 comparisons wanted (20,000 routes x 501 calls) -> the 501st call is cut: ONE limit.hit, 500 flows, c500 has no flow and no fetch.unmatched', async () => {
    const r = await run(await app(budgetFiles(20_000, 501, false)));
    expect(limitHits(r.diagnostics)).toEqual([{ code: 'limit.hit', severity: 'warn', args: ['matchWork', BUDGET] }]);
    const m = flowMap(r.graph);
    expect(m.size).toBe(500);
    expect(m.has(fnId(500))).toBe(false);
    expect(r.diagnostics.filter((d) => d.code === 'fetch.unmatched')).toEqual([]);
  }, 180_000);
});

describe('A-12 under the budget (500 routes x 2,000 calls = 1,000,000 comparisons): no limit.hit, every call matched as the M1 rules say', () => {
  const ROUTES = 500;
  const CALLS = 2_000;
  function shapeFiles(routeFor: (n: number) => string, callFor: (i: number) => { decl: string; url: string }): Record<string, string> {
    const server = ["const express = require('express');", 'const app = express();', 'const f = (q, s) => s.json({});'];
    for (let n = 0; n < ROUTES; n++) server.push(`app.get('${routeFor(n)}', f);`);
    server.push('module.exports = app;');
    const api: string[] = [];
    for (let i = 0; i < CALLS; i++) {
      const c = callFor(i);
      api.push(`export async function c${i}(${c.decl}) {`, `  return fetch(${c.url});`, '}');
    }
    return { 'server/index.js': server.join('\n') + '\n', 'client/src/api.js': api.join('\n') + '\n' };
  }
  const cases: Array<[string, Record<string, string>, (n: number) => string]> = [
    ['plain first segment: routes /api/rN, calls fetch("/api/rM")', shapeFiles((n) => `/api/r${n}`, (i) => ({ decl: '', url: `'/api/r${i % ROUTES}'` })), (n) => `route:GET /api/r${n}`],
    // M1 matching rule: a :param segment matches any segment
    ['dynamic ROUTE first segment: routes /:p/rN, calls fetch("/a/rM")', shapeFiles((n) => `/:p/r${n}`, (i) => ({ decl: '', url: `'/a/r${i % ROUTES}'` })), (n) => `route:GET /:p/r${n}`],
    ['dynamic CALL first segment: routes /a/rN, calls fetch(`/${base}/rM`)', shapeFiles((n) => `/a/r${n}`, (i) => ({ decl: 'base', url: `\`/\${base}/r${i % ROUTES}\`` })), (n) => `route:GET /a/r${n}`],
  ];
  for (const [label, files, routeId] of cases) {
    it(`${label}: no limit.hit, no fetch.unmatched, 500 flows (one per route), each of the 2,000 calls listed under its route`, async () => {
      const t0 = Date.now();
      const r = await run(await app(files));
      const ms = Date.now() - t0;
      console.warn(`A-12 under budget "${label}": ${ms} ms`);
      expect(limitHits(r.diagnostics)).toEqual([]);
      expect(r.diagnostics.filter((d) => d.code === 'fetch.unmatched' || d.code === 'fetch.dynamic')).toEqual([]);
      const m = flowMap(r.graph);
      expect(m.size).toBe(CALLS);
      expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(ROUTES); // one flow per matched route, 4 callers each
      for (let i = 0; i < CALLS; i++) expect(m.get(fnId(i)), `c${i}`).toBe(routeId(i % ROUTES));
      expect(ms).toBeLessThan(60_000);
    }, 180_000);
  }

  it('the 4 fixtures: no limit.hit at all and the graph still equals expected-graph.json (nodes, and flows as kind + steps)', async () => {
    for (const name of ['team-chat', 'todo-clean', 'broken-start']) {
      const dir = await tmp(`atlas-fx-${name}-`);
      const { cp } = await import('node:fs/promises');
      await cp(fixture(name), dir, { recursive: true, filter: (s) => !s.includes('.system-atlas') && !s.includes('node_modules') });
      const r = await run(dir);
      expect(limitHits(r.diagnostics), name).toEqual([]);
      const expected = GraphSchema.parse(JSON.parse(readFileSync(join(fixture(name), 'expected-graph.json'), 'utf8')));
      expect(r.graph.nodes, name).toEqual(expected.nodes);
      const view = (f: Flow): string => JSON.stringify(f.kind === 'render' ? { id: f.id, kind: f.kind, steps: f.steps } : { kind: f.kind, steps: f.steps });
      expect(r.graph.flows.map(view).sort(), name).toEqual(expected.flows.map(view).sort());
    }
    const ux = await run(fixture('unsupported-stack'));
    expect(limitHits(ux.diagnostics)).toEqual([]);
  }, 120_000);
});
