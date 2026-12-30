// M2.0 analyzer carry-over (tester run 2). Spec rows: R8, R9, E23, severity rule, limit.hit, option.invalid,
// cache.disabled, silent misses, ANALYZER_VERSION. Expected values come from the spec table
// (01-spec.md, section M2.0), not from analyzer output. file.unreadable / folder.unreadable fault
// injection and cache.disabled outsideRoot are in m2-faults.test.ts (they need a mocked fs).
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DIAGNOSTIC_CODES, DIAGNOSTIC_SEVERITY, GraphSchema, SCHEMA_VERSION } from '@system-atlas/schema';
import type { Diagnostic, Graph } from '@system-atlas/schema';
import { ANALYZER_VERSION, AtlasError, analyze } from '../src/index.ts';
import { cleanupTmpAfterAll, codes, copyFixture, fixture, run, tmp, tmpApp as app, writeTree } from './helpers.ts';
import { cacheKey, isFileFacts } from '../src/cache.ts';
import { emptyFacts } from '../src/facts.ts';

cleanupTmpAfterAll();

const ids = (g: Graph): string[] => g.nodes.map((n) => n.id);
const limitHits = (ds: Diagnostic[]): Diagnostic[] => ds.filter((d) => d.code === 'limit.hit');

const clientCall = (url: string): Record<string, string> => ({
  'client/src/api.js': `export async function get() { const r = await fetch('${url}'); return r.json(); }\n`,
  'client/src/App.jsx': `import React from 'react';\nimport { get } from './api.js';\nexport default function App() {\n  get();\n  return <main />;\n}\n`,
});
const okServer = `const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n`;

async function trySymlink(target: string, path: string, type: 'dir' | 'file'): Promise<string | null> {
  try {
    await symlink(target, path, type);
    return null;
  } catch (e) {
    return `${(e as NodeJS.ErrnoException).code ?? 'error'}: ${(e as Error).message}`;
  }
}

// Time limit used for the "few seconds" repros. The coder measured about 2.5 s; CI machines are slower,
// so the gate is 20 s. The pre-M2 analyzer needs minutes (parse alone 98 s), so the gate still catches it.
const FEW_SECONDS = 20_000;

// ---------------------------------------------------------------- ANALYZER_VERSION
describe('M2.0 ANALYZER_VERSION and cache invalidation', () => {
  it('M2.0 version: ANALYZER_VERSION is exactly the string "5"', () => {
    expect(ANALYZER_VERSION).toBe('5');
  });

  it('M2.0 version: facts stored under the old version "2" key are not reused (cacheHits 0, fresh result)', async () => {
    const dbJs = "module.exports = require('knex')({ client: 'sqlite3' });\n";
    const root = await app({ 'server/index.js': okServer, 'server/db.js': dbJs, ...clientCall('/ok') });
    const cacheDir = await tmp('atlas-cache-');
    const key = (v: string): string => createHash('sha256').update(Buffer.from(dbJs)).update(`\0${v}\0${SCHEMA_VERSION}`).digest('hex');
    const currentKey = key(ANALYZER_VERSION);
    expect(cacheKey(Buffer.from(dbJs))).toBe(currentKey);
    expect(key('2')).not.toBe(currentKey);
    // Valid facts for the current format with the db.js import missing.
    const stale = emptyFacts();
    expect(isFileFacts(stale)).toBe(true);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, `${key('2')}.json`), JSON.stringify(stale));
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.stats.cacheHits).toBe(0);
    expect(r.diagnostics.filter((d) => d.code === 'db.unknown').map((d) => d.file)).toEqual(['server/db.js']);
    expect(await readdir(cacheDir)).toContain(`${currentKey}.json`);
  });
});

// ---------------------------------------------------------------- severity rule
// The rule and the list come from the spec table (M2.0 "Severity rule") and M2.1 "New diagnostic codes".
const SPEC_SEVERITY: Record<string, 'error' | 'warn' | 'info'> = {
  'parse.failed': 'error',
  'stack.unsupported': 'error',
  'stack.nextjs': 'error',
  'stack.noPackageJson': 'error',
  'fetch.dynamic': 'warn',
  'fetch.unmatched': 'warn',
  'fetch.none': 'warn',
  'route.dynamic': 'warn',
  'route.unfollowed': 'warn',
  'route.unreachable': 'warn',
  'file.tooLarge': 'warn',
  'file.unreadable': 'warn',
  'limit.maxFiles': 'warn',
  'limit.hit': 'warn',
  'symlink.skipped': 'info',
  'db.unknown': 'info',
  'graph.empty': 'info',
  'cache.disabled': 'info',
  'option.invalid': 'info',
  // M2.1 runner codes
  'runner.unsupported': 'error',
  'deps.missing': 'error',
  'copy.tooLarge': 'error',
  'mirror.failed': 'error',
  'run.timeout': 'error',
  'run.reportMissing': 'error',
  'file.error': 'error',
  // u01 (F-1): a hook threw, or the exit code is not 0 with no failing test
  'file.failed': 'error',
  'file.flaky': 'warn',
  'rerun.skipped': 'warn',
  'run.exitNonZero': 'error',
  'rerun.extraFile': 'error',
  // A-1 (round 5, 2026-11-20): the work folder could not be made safely; the run did not start
  'workroot.unsafe': 'error',
  // M3.1 recorder codes
  'app.unsupported': 'error',
  'app.portBusy': 'error',
  'app.startFailed': 'error',
  // M3.3a recorder codes
  'browser.missing': 'error',
  // M3.3b fix pass
  'recording.invalid': 'error',
  'action.failed': 'warn',
  'client.error': 'warn',
  'net.blocked': 'info',
  'popup.blocked': 'info',
  'action.skipped': 'info',
  'source.changed': 'warn',
  'tests.none': 'info',
  'env.refused': 'info',
  'span.invalid': 'info',
  'span.unmapped': 'info', // M3.3b recorder code
  'hook.failed': 'warn',
  // M4.1 findings engine codes
  'finding.suppressed': 'info',
  'ignore.invalid': 'warn',
  'ignore.unreadable': 'warn',
};

describe('M2.0 severity rule: every code has the severity the rule gives', () => {
  it('M2.0 severity: DIAGNOSTIC_SEVERITY (schema package) equals the spec table, code for code, no extra and no missing code', () => {
    expect(DIAGNOSTIC_SEVERITY).toEqual(SPEC_SEVERITY);
    expect([...DIAGNOSTIC_CODES].sort()).toEqual(Object.keys(SPEC_SEVERITY).sort());
  });

  it('M2.0 severity: the three buckets follow the rule (error = could not analyze, warn = partial, info = nothing lost)', () => {
    const by = (s: string): string[] => Object.entries(DIAGNOSTIC_SEVERITY).filter(([, v]) => v === s).map(([k]) => k).sort();
    expect(by('error')).toEqual(
      ['parse.failed', 'stack.unsupported', 'stack.nextjs', 'stack.noPackageJson', 'runner.unsupported', 'deps.missing', 'copy.tooLarge', 'mirror.failed', 'run.timeout', 'run.reportMissing', 'file.error', 'workroot.unsafe', 'file.failed', 'run.exitNonZero', 'rerun.extraFile', 'app.unsupported', 'app.portBusy', 'app.startFailed', 'browser.missing', 'recording.invalid'].sort(),
    );
    expect(by('warn')).toEqual(
      ['fetch.dynamic', 'fetch.unmatched', 'fetch.none', 'route.dynamic', 'route.unfollowed', 'route.unreachable', 'file.tooLarge', 'file.unreadable', 'limit.maxFiles', 'limit.hit', 'source.changed', 'file.flaky', 'rerun.skipped', 'hook.failed', 'action.failed', 'client.error', 'ignore.invalid', 'ignore.unreadable'].sort(),
    );
    expect(by('info')).toEqual(['symlink.skipped', 'db.unknown', 'graph.empty', 'cache.disabled', 'option.invalid', 'tests.none', 'env.refused', 'span.invalid', 'span.unmapped', 'net.blocked', 'popup.blocked', 'action.skipped', 'finding.suppressed'].sort());
  });

  it('M2.0 severity: every diagnostic the analyzer really emits (many scenarios) has the severity of the rule', async () => {
    const seen = new Map<string, Set<string>>();
    const note = (ds: Diagnostic[]): void => {
      for (const d of ds) {
        if (!seen.has(d.code)) seen.set(d.code, new Set());
        seen.get(d.code)?.add(d.severity);
      }
    };
    // scenario list: broken-start fixture (parse.failed, route.unreachable, fetch.unmatched)
    note((await run(fixture('broken-start'))).diagnostics);
    note((await run(fixture('unsupported-stack'))).diagnostics); // stack.unsupported, graph.empty
    const nextRoot = await tmp('atlas-next-');
    await writeTree(nextRoot, { 'package.json': JSON.stringify({ dependencies: { next: '14', react: '18' } }) });
    note((await run(nextRoot)).diagnostics); // stack.nextjs
    const nopkg = await tmp('atlas-nopkg-');
    await writeTree(nopkg, { 'index.js': 'x\n' });
    note((await run(nopkg)).diagnostics); // stack.noPackageJson
    note(
      (
        await run(
          await app({
            'server/index.js': `const express = require('express');\nconst app = express();\nconst P = process.env.P;\napp.get(P + '/x', (req, res) => res.json({}));\napp.get('/ok', (req, res) => res.json({}));\nmodule.exports = app;\n`,
            'client/src/api.js': `export async function a(u) { const r = await fetch(u); return r.json(); }\nexport async function b() { const r = await fetch('/ok'); return r.json(); }\n`,
            'client/src/App.jsx': `import React from 'react';\nimport { a, b } from './api.js';\nexport default function App() {\n  a('/x');\n  b();\n  return <main />;\n}\n`,
          }),
        )
      ).diagnostics,
    ); // route.dynamic, fetch.dynamic
    const big = await app({ 'server/index.js': okServer, 'server/big.js': `// ${'x'.repeat(2000)}\n`, ...clientCall('/ok') });
    note((await run(big, { maxFileBytes: 1000 })).diagnostics); // file.tooLarge
    note((await run(big, { maxFiles: 1 })).diagnostics); // limit.maxFiles
    note((await run(big, { maxFiles: 0, maxFileBytes: Number.NaN })).diagnostics); // option.invalid
    note((await run(await app({ 'server/index.js': okServer, 'server/db.js': "module.exports = require('knex')({});\n", ...clientCall('/ok') }))).diagnostics); // db.unknown
    // limit.hit via a 105-router chain (mountDepth)
    note((await run(await app(chain(105)))).diagnostics);
    // cache.disabled + symlink.skipped
    const plain = await copyFixture('team-chat');
    await writeFile(join(plain, '.system-atlas'), 'file');
    note((await analyze({ rootDir: plain })).diagnostics); // cache.disabled notDirectory
    const outside = await tmp('atlas-outside-');
    const linked = await copyFixture('team-chat');
    if ((await trySymlink(outside, join(linked, 'link'), 'dir')) === null) note((await run(linked)).diagnostics); // symlink.skipped

    for (const [code, sev] of seen) {
      expect([...sev], `code ${code}`).toEqual([SPEC_SEVERITY[code]]);
    }
    // non-vacuous: these codes really were produced by the scenarios
    for (const must of ['parse.failed', 'stack.unsupported', 'stack.nextjs', 'stack.noPackageJson', 'route.dynamic', 'fetch.dynamic', 'fetch.unmatched', 'route.unreachable', 'file.tooLarge', 'limit.maxFiles', 'limit.hit', 'db.unknown', 'graph.empty', 'cache.disabled', 'option.invalid']) {
      expect(seen.has(must), `scenario produced ${must}`).toBe(true);
    }
    console.warn(`severity scenarios saw codes: ${[...seen.keys()].sort().join(', ')}`);
  }, 60_000);

  it('M2.0 severity (R-c): limit.hit is warn and option.invalid is info; graph.empty is info; route.dynamic is warn', () => {
    expect(DIAGNOSTIC_SEVERITY['limit.hit']).toBe('warn');
    expect(DIAGNOSTIC_SEVERITY['option.invalid']).toBe('info');
    expect(DIAGNOSTIC_SEVERITY['graph.empty']).toBe('info');
    expect(DIAGNOSTIC_SEVERITY['route.dynamic']).toBe('warn');
  });
});

// ---------------------------------------------------------------- E23
describe('E23 (M2.0): graph is empty only when the stack is unsupported OR no client network call was found; graph.empty exactly then', () => {
  const routesServer = `const express = require('express');\nconst app = express();\napp.get('/a', (req, res) => res.json([]));\nmodule.exports = app;\n`;
  const noCalls = { 'client/src/App.jsx': "import React from 'react';\nexport default function App() { return <main />; }\n" };

  it('E23 combo 1: supported stack + client network call -> NOT empty, no graph.empty', async () => {
    const r = await run(await app({ 'server/index.js': routesServer, ...clientCall('/a') }));
    expect(r.graph.nodes.length).toBeGreaterThan(0);
    expect(codes(r)).not.toContain('graph.empty');
  });

  it('E23 combo 2: supported stack + NO client network call (server has routes) -> empty graph and graph.empty', async () => {
    const r = await run(await app({ 'server/index.js': routesServer, ...noCalls }));
    expect(r.graph.nodes).toEqual([]);
    expect(r.graph.flows).toEqual([]);
    expect(codes(r).filter((c) => c === 'graph.empty')).toHaveLength(1);
  });

  it('E23 combo 3: unsupported stack + client network call -> empty graph, stack.unsupported and graph.empty', async () => {
    const root = await tmp('atlas-e23-');
    await writeTree(root, { 'package.json': JSON.stringify({ dependencies: { vue: '3', fastify: '5' } }), 'src/api.js': "export async function a() { return fetch('/a'); }\n" });
    const r = await run(root);
    expect(r.graph.nodes).toEqual([]);
    expect(codes(r)).toContain('stack.unsupported');
    expect(codes(r).filter((c) => c === 'graph.empty')).toHaveLength(1);
  });

  it('E23 combo 4: unsupported stack + no network call -> empty graph, stack.unsupported and graph.empty', async () => {
    const root = await tmp('atlas-e23-');
    await writeTree(root, { 'package.json': JSON.stringify({ dependencies: { vue: '3', fastify: '5' } }), 'src/x.js': 'export const x = 1;\n' });
    const r = await run(root);
    expect(r.graph.nodes).toEqual([]);
    expect(codes(r)).toContain('stack.unsupported');
    expect(codes(r).filter((c) => c === 'graph.empty')).toHaveLength(1);
  });

  it('E23 (M1.5 rule kept): supported stack + client calls but zero routes -> not empty, no graph.empty', async () => {
    const r = await run(await app({ 'server/index.js': "const express = require('express');\nconst app = express();\nmodule.exports = app;\n", ...clientCall('/nothing') }));
    expect(r.graph.nodes.length).toBeGreaterThan(0);
    expect(codes(r)).not.toContain('graph.empty');
  });
});

// ---------------------------------------------------------------- R8 + R9 + limit.hit
const MiB = 1024 * 1024;

function bigRouterFiles(routes: number, mounts: number): Record<string, string> {
  const lines = ["const express = require('express');", 'const r = express.Router();', 'const f = (q, s) => s.json({});'];
  for (let i = 0; i < routes; i++) lines.push(`r.get('/${i}', f);`);
  lines.push('module.exports = r;');
  const idx = ["const express = require('express');", 'const app = express();', "const r = require('./r');"];
  for (let i = 0; i < mounts; i++) idx.push(`app.use('/m${i}', r);`);
  idx.push('module.exports = app;');
  return { 'server/r.js': lines.join('\n') + '\n', 'server/index.js': idx.join('\n') + '\n', ...clientCall('/m0/0') };
}

/** n routers in a chain, each mounts the next once; the last has GET /hi */
function chain(n: number): Record<string, string> {
  const files: Record<string, string> = {
    'server/index.js': `const express = require('express');\nconst app = express();\napp.use('/x', require('./r0'));\nmodule.exports = app;\n`,
    ...clientCall('/x/y/hi'),
  };
  for (let i = 0; i < n; i++) {
    const body = i + 1 < n ? `router.use('/y', require('./r${i + 1}'));\n` : `router.get('/hi', (req, res) => res.json({}));\n`;
    files[`server/r${i}.js`] = `const express = require('express');\nconst router = express.Router();\n${body}module.exports = router;\n`;
  }
  return files;
}

describe('R8 (M2.0): the mount/route budget counts work', () => {
  it('R8 repro: one router with 40,000 routes mounted 9,999 times finishes in a few seconds with bounded memory', async () => {
    const files = bigRouterFiles(40_000, 9_999);
    expect(Buffer.byteLength(files['server/r.js'] as string)).toBeLessThan(MiB); // under the default maxFileBytes
    expect(Buffer.byteLength(files['server/index.js'] as string)).toBeLessThan(MiB);
    const root = await app(files);
    const rssBefore = process.memoryUsage().rss;
    const t0 = Date.now();
    const r = await run(root);
    const elapsed = Date.now() - t0;
    const rssAfter = process.memoryUsage().rss;
    console.warn(`R8 repro: ${elapsed} ms, nodes ${r.graph.nodes.length}, rss ${Math.round(rssBefore / MiB)} -> ${Math.round(rssAfter / MiB)} MiB, limit.hit ${JSON.stringify(limitHits(r.diagnostics).map((d) => d.args))}`);
    expect(elapsed).toBeLessThan(FEW_SECONDS);
    expect(rssAfter - rssBefore).toBeLessThan(1024 * MiB); // bounded: the unbounded version is gigabytes
    expect(r.graph.nodes.length).toBeLessThan(200_000);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
    // something WAS cut, so it must be said; one diagnostic per limit name, none twice
    const hits = limitHits(r.diagnostics);
    expect(hits.length).toBeGreaterThan(0);
    const names = hits.map((d) => d.args[0]);
    expect(new Set(names).size).toBe(names.length);
    for (const d of hits) expect(['mountDepth', 'mountVisits', 'routes']).toContain(d.args[0]);
    // the first mount is within every budget: its route is there
    expect(ids(r.graph)).toContain('route:GET /m0/0');
  }, 90_000);

  it('R8: the same repro twice gives the same bytes (a budget must not make the output depend on timing)', async () => {
    const root = await app(bigRouterFiles(25_000, 400));
    const a = await run(root);
    const b = await run(root);
    expect(JSON.stringify(b.graph)).toBe(JSON.stringify(a.graph));
    expect(JSON.stringify(b.diagnostics)).toBe(JSON.stringify(a.diagnostics));
  }, 90_000);

  it('R8: dynamic-path routes also count toward the route cap (21,000 route.dynamic candidates give limit.hit routes, at most 20,000 reported)', async () => {
    const lines = ["const express = require('express');", 'const r = express.Router();', 'const P = process.env.P;', 'const f = (q, s) => s.json({});'];
    for (let i = 0; i < 21_000; i++) lines.push(`r.get(P + '/${i}', f);`);
    lines.push('module.exports = r;');
    const root = await app({
      'server/r.js': lines.join('\n') + '\n',
      'server/index.js': "const express = require('express');\nconst app = express();\napp.use('/api', require('./r'));\nmodule.exports = app;\n",
      ...clientCall('/api/x'),
    });
    const r = await run(root);
    const routes = limitHits(r.diagnostics).filter((d) => d.args[0] === 'routes');
    expect(routes).toHaveLength(1);
    expect(routes[0]?.args).toEqual(['routes', 20000]);
    expect(r.diagnostics.filter((d) => d.code === 'route.dynamic').length).toBeLessThanOrEqual(20_000);
  }, 90_000);
});

describe('R10 (review 04-review.md, A-7): ONE handler that touches many distinct SQL tables, used by many routes (link.ts handlerInfo)', () => {
  // The reviewer suspected `handlerInfo` (link.ts:233-248, called per new route at :305) of K^2/2 compares per route and K
  // SqlFact references kept per route. The tester reproduced it (2026-11-20): this test is RED on purpose until link.ts is fixed
  // (memo handlerInfo per handler list, dedup with a Set). Measured on this box (Node 22, 4 cores):
  //   K tables / N routes      time
  //   100 / 1,000              0.7 s
  //   500 / 5,000              4.5 s
  //   1,000 / 6,000            20 s
  //   1,200 / 8,000            35 s   <- this test
  //   2,000 / 10,000           105 s
  //   5,000 / 20,000 (reviewer's shape)   NOT finished after 600 s (killed), RSS still growing (436 MiB at 230 s)
  // After the fix this shape needs about as long as parsing 210 KB (about 1 s). The gate is 15 s.
  it('R10 repro: 1,200 tables x 8,000 routes of one handler finishes in a few seconds (RED until link.ts is fixed)', async () => {
    const K = 1_200;
    const N = 8_000;
    const lines = ["const express = require('express');", 'const app = express();', 'const db = require("./db");', 'function h(req, res) {'];
    for (let i = 0; i < K; i++) lines.push(`  db.all('SELECT * FROM t${i}');`);
    lines.push('  res.json([]);', '}');
    for (let i = 0; i < N; i++) lines.push(`app.get('/a${i}', h);`);
    lines.push('module.exports = app;');
    const text = lines.join('\n') + '\n';
    expect(Buffer.byteLength(text)).toBeLessThan(MiB);
    const root = await app({ 'server/index.js': text, 'server/db.js': 'module.exports = {};\n', ...clientCall('/a0') });
    const t0 = Date.now();
    const r = await run(root);
    const elapsed = Date.now() - t0;
    console.warn(`R10 repro: ${elapsed} ms, nodes ${r.graph.nodes.length}, rss ${Math.round(process.memoryUsage().rss / MiB)} MiB`);
    expect(elapsed).toBeLessThan(15_000);
    // the work is not cut, so the result is complete: N routes, K tables
    expect(ids(r.graph).filter((i) => i.startsWith('route:'))).toHaveLength(N);
    expect(limitHits(r.diagnostics)).toEqual([]);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  }, 120_000);
});

describe('R9 (M2.0): route lookup and flow dedup are not quadratic', () => {
  it('R9 repro: 20,000 routes x 70,000 client calls finishes in a few seconds and every call is matched', async () => {
    const routeLines = ["const express = require('express');", 'const app = express();', 'const f = (q, s) => s.json({});'];
    for (let i = 0; i < 20_000; i++) routeLines.push(`app.get('/r${i}', f);`);
    routeLines.push('module.exports = app;');
    const files: Record<string, string> = { 'server/index.js': routeLines.join('\n') + '\n' };
    const FILES = 10;
    const PER = 7_000; // 70,000 calls in total, spread over files so each one stays below maxFileBytes
    let n = 0;
    for (let f = 0; f < FILES; f++) {
      const body: string[] = [`export async function g${f}() {`];
      for (let i = 0; i < PER; i++) body.push(`  fetch('/r${n++ % 20_000}');`);
      body.push('}');
      files[`client/src/api${f}.js`] = body.join('\n') + '\n';
      expect(Buffer.byteLength(files[`client/src/api${f}.js`] as string)).toBeLessThan(MiB);
    }
    files['client/src/App.jsx'] =
      `import React from 'react';\n${Array.from({ length: FILES }, (_, f) => `import { g${f} } from './api${f}.js';`).join('\n')}\nexport default function App() {\n${Array.from({ length: FILES }, (_, f) => `  g${f}();`).join('\n')}\n  return <main />;\n}\n`;
    expect(n).toBe(70_000);
    const root = await app(files);
    const t0 = Date.now();
    const r = await run(root);
    const elapsed = Date.now() - t0;
    console.warn(`R9 repro: ${elapsed} ms, nodes ${r.graph.nodes.length}, flows ${r.graph.flows.length}`);
    expect(elapsed).toBeLessThan(FEW_SECONDS);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
    expect(r.stats.filesRead).toBe(12);
    // exactly 20,000 routes: nothing is dropped, so no limit.hit; every call has a route, so none is unmatched
    expect(limitHits(r.diagnostics)).toEqual([]);
    expect(codes(r)).not.toContain('fetch.unmatched');
    expect(ids(r.graph)).toContain('route:GET /r0');
    expect(ids(r.graph)).toContain('route:GET /r19999');
    expect(ids(r.graph).filter((i) => i.startsWith('route:'))).toHaveLength(20_000);
  }, 90_000);

  it('R9 (parse): a 70,000-line client file parses in seconds (the coder found the quadratic line-number code)', async () => {
    const lines = ['export async function big() {'];
    for (let i = 0; i < 70_000; i++) lines.push("fetch('/x');");
    lines.push('}');
    const text = lines.join('\n') + '\n';
    expect(Buffer.byteLength(text)).toBeLessThan(MiB);
    const root = await app({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/x', (q, s) => s.json({}));\nmodule.exports = app;\n",
      'client/src/api.js': text,
      'client/src/App.jsx': "import React from 'react';\nimport { big } from './api.js';\nexport default function App() {\n  big();\n  return <main />;\n}\n",
    });
    const t0 = Date.now();
    const r = await run(root);
    const elapsed = Date.now() - t0;
    console.warn(`70,000-line parse: ${elapsed} ms`);
    expect(elapsed).toBeLessThan(FEW_SECONDS);
    expect(codes(r)).not.toContain('file.tooLarge');
    expect(codes(r)).not.toContain('parse.failed');
    expect(ids(r.graph)).toContain('route:GET /x');
  }, 90_000);

  it('R9 (line numbers): the new line table gives the same line numbers as counting newlines (file:line in the graph)', async () => {
    // fetch is on line 3 of api.js, CRLF and LF mixed, so a wrong table would shift the number
    const root = await app({
      'server/index.js': okServer,
      'client/src/api.js': "// one\r\n// two\nexport async function get() { const r = await fetch('/ok'); return r.json(); }\n",
      'client/src/App.jsx': "import React from 'react';\nimport { get } from './api.js';\nexport default function App() {\n  get();\n  return <main />;\n}\n",
    });
    const r = await run(root);
    const n = r.graph.nodes.find((x) => x.id === 'client:client/src/api.js#get');
    expect(n?.file).toBe('client/src/api.js:3');
  });
});

describe('limit.hit (M2.0): args [limitName, limitValue], one per name per run, only when something was dropped', () => {
  it('limit.hit mountDepth: a chain of 105 routers gives ["mountDepth", 100] once', async () => {
    const r = await run(await app(chain(105)));
    const h = limitHits(r.diagnostics).filter((d) => d.args[0] === 'mountDepth');
    expect(h).toHaveLength(1);
    expect(h[0]?.args).toEqual(['mountDepth', 100]);
    expect(h[0]?.severity).toBe('warn');
  });

  it('limit.hit mountDepth: a chain of 50 routers (inside the depth) gives no limit.hit and the deep route is found', async () => {
    const r = await run(await app(chain(50)));
    expect(limitHits(r.diagnostics)).toEqual([]);
    expect(ids(r.graph).some((i) => i.startsWith('route:GET /x/y/'))).toBe(true);
  });

  it('limit.hit mountVisits: one router with one route mounted 10,100 times gives ["mountVisits", 10000] once', async () => {
    const r = await run(await app(bigRouterFiles(1, 10_100)));
    const h = limitHits(r.diagnostics).filter((d) => d.args[0] === 'mountVisits');
    expect(h).toHaveLength(1);
    expect(h[0]?.args).toEqual(['mountVisits', 10000]);
  }, 60_000);

  it('limit.hit routes: 20,001 routes in one router gives ["routes", 20000] once', async () => {
    const r = await run(await app(bigRouterFiles(20_001, 1)));
    const h = limitHits(r.diagnostics).filter((d) => d.args[0] === 'routes');
    expect(h).toHaveLength(1);
    expect(h[0]?.args).toEqual(['routes', 20000]);
  }, 60_000);

  it('limit.hit: exactly 20,000 routes drops nothing, so no limit.hit', async () => {
    const r = await run(await app(bigRouterFiles(20_000, 1)));
    expect(limitHits(r.diagnostics)).toEqual([]);
  }, 60_000);

  it('limit.hit: no duplicate diagnostic per name even when the cut happens many times (R8 shape, 3 runs of different size)', async () => {
    for (const [routes, mounts] of [[30_000, 50], [5, 12_000], [25_000, 12_000]] as const) {
      const r = await run(await app(bigRouterFiles(routes, mounts)));
      const names = limitHits(r.diagnostics).map((d) => String(d.args[0]));
      expect(new Set(names).size, `${routes} routes x ${mounts} mounts: ${names.join(',')}`).toBe(names.length);
    }
  }, 120_000);

  it('limit.hit: a normal project (team-chat fixture) has none; limit.maxFiles stays its own code', async () => {
    const r = await run(fixture('team-chat'));
    expect(limitHits(r.diagnostics)).toEqual([]);
    const small = await run(fixture('team-chat'), { maxFiles: 2 });
    expect(codes(small)).toContain('limit.maxFiles');
    expect(limitHits(small.diagnostics)).toEqual([]);
  });
});

// ---------------------------------------------------------------- option.invalid
describe('option.invalid (M2.0): NaN, non-integer, zero or negative maxFiles / maxFileBytes: default used, args [optionName, value]', () => {
  const baseFiles = { 'server/index.js': okServer, ...clientCall('/ok') };
  const DEFAULT = 1_048_576;

  for (const [label, value] of [
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
  ] as const) {
    it(`option.invalid maxFileBytes ${label}: one info diagnostic [maxFileBytes, value], default 1 MiB limit used`, async () => {
      const root = await app({ ...baseFiles, 'server/big.js': `// ${'x'.repeat(DEFAULT + 10)}\nmodule.exports = 1;\n` });
      const r = await run(root, { maxFileBytes: value });
      const o = r.diagnostics.filter((d) => d.code === 'option.invalid');
      expect(o).toHaveLength(1);
      expect(o[0]?.severity).toBe('info');
      expect(o[0]?.args[0]).toBe('maxFileBytes');
      expect(String(o[0]?.args[1])).toBe(String(value));
      // the default really applies: normal files are read, only the 1 MiB+ file is too large, limit 1048576
      expect(r.stats.filesRead).toBe(3);
      const tl = r.diagnostics.filter((d) => d.code === 'file.tooLarge');
      expect(tl.map((d) => d.file)).toEqual(['server/big.js']);
      expect(tl[0]?.args[1]).toBe(DEFAULT);
      expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
    });

    it(`option.invalid maxFiles ${label}: one info diagnostic [maxFiles, value], default 5000 used (no limit.maxFiles for 3 files)`, async () => {
      const r = await run(await app(baseFiles), { maxFiles: value });
      const o = r.diagnostics.filter((d) => d.code === 'option.invalid');
      expect(o).toHaveLength(1);
      expect(o[0]?.args[0]).toBe('maxFiles');
      expect(String(o[0]?.args[1])).toBe(String(value));
      expect(codes(r)).not.toContain('limit.maxFiles');
      expect(r.stats.filesRead).toBe(3);
    });
  }

  it('option.invalid: both options bad -> two diagnostics, one per option', async () => {
    const r = await run(await app(baseFiles), { maxFiles: 0, maxFileBytes: 0 });
    expect(r.diagnostics.filter((d) => d.code === 'option.invalid').map((d) => d.args[0]).sort()).toEqual(['maxFileBytes', 'maxFiles']);
  });

  it('option.invalid: valid values (1, 5000, default undefined) give none', async () => {
    const root = await app(baseFiles);
    expect(codes(await run(root))).not.toContain('option.invalid');
    expect(codes(await run(root, { maxFiles: 5000, maxFileBytes: 5000 }))).not.toContain('option.invalid');
    // maxFiles 1 is valid (it stops with limit.maxFiles, as in M1)
    const one = await run(root, { maxFiles: 1 });
    expect(codes(one)).not.toContain('option.invalid');
    expect(codes(one)).toContain('limit.maxFiles');
  });
});

// ---------------------------------------------------------------- cache.disabled
describe('cache.disabled (M2.0): args [reason], reason is symlink | notDirectory | outsideRoot; replaces symlink.skipped for cache folders', () => {
  it('cache.disabled symlink: .system-atlas/cache is a symlink outside the root -> cache.disabled ["symlink"] (info), file names the cache path, nothing written outside', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    const root = await copyFixture('team-chat');
    await mkdir(join(root, '.system-atlas'));
    const why = await trySymlink(outside, join(root, '.system-atlas', 'cache'), 'dir');
    if (why) {
      console.warn(`SKIP cache.disabled symlink: symlinks not allowed here (${why})`);
      ctx.skip(`symlinks not allowed: ${why}`);
      return;
    }
    const r = await analyze({ rootDir: root });
    const d = r.diagnostics.filter((x) => x.code === 'cache.disabled');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'info', file: '.system-atlas/cache', args: ['symlink'] });
    // the code no longer reuses symlink.skipped for the cache folder
    expect(r.diagnostics.filter((x) => x.code === 'symlink.skipped').map((x) => x.file)).not.toContain('.system-atlas/cache');
    expect(await readdir(outside)).toEqual([]);
    expect(r.stats.cacheHits).toBe(0);
  });

  it('cache.disabled symlink: .system-atlas itself is a symlink -> cache.disabled ["symlink"] with file ".system-atlas"', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    const root = await copyFixture('team-chat');
    const why = await trySymlink(outside, join(root, '.system-atlas'), 'dir');
    if (why) {
      console.warn(`SKIP cache.disabled symlink: symlinks not allowed here (${why})`);
      ctx.skip(`symlinks not allowed: ${why}`);
      return;
    }
    const r = await analyze({ rootDir: root });
    const d = r.diagnostics.filter((x) => x.code === 'cache.disabled');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'info', file: '.system-atlas', args: ['symlink'] });
    expect(await readdir(outside)).toEqual([]);
  });

  it('cache.disabled notDirectory: .system-atlas is a plain file -> ["notDirectory"], the file is untouched', async () => {
    const root = await copyFixture('team-chat');
    await writeFile(join(root, '.system-atlas'), 'not a folder');
    const r = await analyze({ rootDir: root });
    const d = r.diagnostics.filter((x) => x.code === 'cache.disabled');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'info', file: '.system-atlas', args: ['notDirectory'] });
    expect(await readFile(join(root, '.system-atlas'), 'utf8')).toBe('not a folder');
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  });

  it('cache.disabled notDirectory: .system-atlas/cache is a plain file -> ["notDirectory"] with file ".system-atlas/cache"', async () => {
    const root = await copyFixture('team-chat');
    await mkdir(join(root, '.system-atlas'));
    await writeFile(join(root, '.system-atlas', 'cache'), 'not a folder');
    const r = await analyze({ rootDir: root });
    const d = r.diagnostics.filter((x) => x.code === 'cache.disabled');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'info', file: '.system-atlas/cache', args: ['notDirectory'] });
  });

  it('cache.disabled: a normal default cache and a caller cacheDir give none (cacheHits show the cache works)', async () => {
    const root = await copyFixture('team-chat');
    const a = await analyze({ rootDir: root });
    const b = await analyze({ rootDir: root });
    expect(codes(a)).not.toContain('cache.disabled');
    expect(b.stats.cacheHits).toBe(b.stats.filesRead);
    const c = await run(root); // explicit cacheDir outside
    expect(codes(c)).not.toContain('cache.disabled');
  });
  // reason "outsideRoot": see m2-faults.test.ts (a real folder cannot be outside the root without being a symlink: fault injection)
});

// ---------------------------------------------------------------- folder.unreadable (real fs; fault injection is in m2-faults)
describe('folder.unreadable (M2.0)', () => {
  it('folder.unreadable: chmod 000 root -> AtlasError folder.unreadable (NOT folder.notFound); NOT TESTED when this user can read it anyway (root), like F10', async (ctx) => {
    const base = await tmp('atlas-base-');
    const dir = join(base, 'locked');
    await mkdir(dir);
    await chmod(dir, 0o000);
    let readable = true;
    try {
      await readdir(dir);
    } catch {
      readable = false;
    }
    if (readable) {
      await chmod(dir, 0o700);
      const who = typeof process.getuid === 'function' ? `uid ${process.getuid()}` : process.platform;
      console.warn(`NOT TESTED folder.unreadable (real chmod 000): still readable here (${who}). The fault-injection test in m2-faults.test.ts covers the code path only.`);
      ctx.skip(`chmod 000 does not block reads for ${who}`);
      return;
    }
    try {
      const e = await analyze({ rootDir: dir }).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(AtlasError);
      expect((e as AtlasError).code).toBe('folder.unreadable');
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it('folder.notFound stays for a missing path, folder.notDirectory for a file', async () => {
    const base = await tmp('atlas-base-');
    const a = await analyze({ rootDir: join(base, 'nope') }).then(() => null, (x: unknown) => x);
    expect((a as AtlasError).code).toBe('folder.notFound');
    await writeFile(join(base, 'f.txt'), 'x');
    const b = await analyze({ rootDir: join(base, 'f.txt') }).then(() => null, (x: unknown) => x);
    expect((b as AtlasError).code).toBe('folder.notDirectory');
  });
});

// ---------------------------------------------------------------- silent misses
describe('Silent-miss patterns (M2.0): inline require("express").Router(), express under another import name, module.exports = require("knex")(...)', () => {
  it("silent miss 1: const router = require('express').Router() is a router: its route is found and the mount is followed", async () => {
    const root = await app({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.use('/api', require('./routes'));\nmodule.exports = app;\n",
      'server/routes.js': "const router = require('express').Router();\nrouter.get('/hi', (req, res) => res.json({}));\nmodule.exports = router;\n",
      ...clientCall('/api/hi'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /api/hi');
    expect(codes(r)).not.toContain('route.unreachable');
    expect(codes(r)).not.toContain('fetch.unmatched');
  });

  it("silent miss 1b: an app made inline as require('express')() keeps working too (control)", async () => {
    const root = await app({
      'server/index.js': "const app = require('express')();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n",
      ...clientCall('/ok'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /ok');
  });

  it("silent miss 2: import e from 'express'; const app = e(); app.get(...) is an app", async () => {
    const root = await app({
      'server/index.js': "import e from 'express';\nconst app = e();\napp.get('/ok', (req, res) => res.json([]));\nexport default app;\n",
      ...clientCall('/ok'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /ok');
    expect(r.graph.nodes.some((n) => n.id.startsWith('service:server/index.js'))).toBe(true);
  });

  it("silent miss 2: import e from 'express'; const router = e.Router() is a router and its mount is followed", async () => {
    const root = await app({
      'server/index.js': "import e from 'express';\nimport routes from './routes.js';\nconst app = e();\napp.use('/api', routes);\nexport default app;\n",
      'server/routes.js': "import e from 'express';\nconst router = e.Router();\nrouter.get('/hi', (req, res) => res.json({}));\nexport default router;\n",
      ...clientCall('/api/hi'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /api/hi');
    expect(codes(r)).not.toContain('route.unreachable');
  });

  it("silent miss 2: express under another name in CommonJS (const x = require('express'); x(); x.Router()) works", async () => {
    const root = await app({
      'server/index.js': "const x = require('express');\nconst app = x();\nconst r = x.Router();\nr.get('/hi', (q, s) => s.json({}));\napp.use('/api', r);\nmodule.exports = app;\n",
      ...clientCall('/api/hi'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /api/hi');
  });

  it("silent miss 2 (control): e.static(...) is not a route or a mount, no crash", async () => {
    const root = await app({
      'server/index.js': "import e from 'express';\nconst app = e();\napp.use(e.static('public'));\napp.get('/ok', (req, res) => res.json([]));\nexport default app;\n",
      ...clientCall('/ok'),
    });
    const r = await run(root);
    expect(ids(r.graph)).toContain('route:GET /ok');
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  });

  it("silent miss 3: module.exports = require('knex')({...}) gives db.unknown (info) for that file", async () => {
    const root = await app({
      'server/index.js': okServer,
      'server/db.js': "module.exports = require('knex')({ client: 'sqlite3', connection: { filename: './x.db' } });\n",
      ...clientCall('/ok'),
    });
    const r = await run(root);
    const d = r.diagnostics.filter((x) => x.code === 'db.unknown');
    expect(d.map((x) => x.file)).toEqual(['server/db.js']);
    expect(d[0]?.severity).toBe('info');
    expect(ids(r.graph).some((i) => i.startsWith('db:'))).toBe(false);
  });

  it('silent miss: the old R7 repro is still bounded (r7.test.ts runs in the same suite); quick control with a 24-router fan-out', async () => {
    const files: Record<string, string> = {
      'server/index.js': `const express = require('express');\nconst app = express();\napp.use('/x', require('./r0'));\nmodule.exports = app;\n`,
      ...clientCall('/x/a/a/a/hi'),
    };
    for (let i = 0; i < 24; i++) {
      const body = i + 1 < 24 ? `const next = require('./r${i + 1}');\nrouter.use('/a', next);\nrouter.use('/b', next);\n` : `router.get('/hi', (req, res) => res.json({}));\n`;
      files[`server/r${i}.js`] = `const express = require('express');\nconst router = express.Router();\n${body}module.exports = router;\n`;
    }
    const t0 = Date.now();
    const r = await run(await app(files));
    expect(Date.now() - t0).toBeLessThan(FEW_SECONDS);
    expect(r.graph.nodes.length).toBeLessThan(200_000);
  }, 60_000);
});
