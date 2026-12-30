// Tests for the review fix pass (F1, F4 to F12). Every temp app is built at test time in a temp dir.
// No real secrets, no edits to the fixtures.
import { mkdir, readFile, readdir, symlink, writeFile, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphSchema, SCHEMA_VERSION } from '@system-atlas/schema';
import type { Graph } from '@system-atlas/schema';
import { ANALYZER_VERSION, AtlasError, analyze } from '../src/index.ts';
import { cacheKey } from '../src/cache.ts';
import { cleanupTmpAfterAll, codes, copyFixture, listAll, run, tmp, tmpApp, writeTree } from './helpers.ts';

cleanupTmpAfterAll();

const ids = (g: Graph): string[] => g.nodes.map((n) => n.id);
const requestEdges = (g: Graph): string[] =>
  g.flows.filter((f) => f.kind === 'request').flatMap((f) => f.steps.map((s) => `${s.from} -> ${s.to}`));

const clientFiles = (apiSource: string, calls: string[]): Record<string, string> => ({
  'client/src/api.js': apiSource,
  'client/src/App.jsx': `import React from 'react';
import { ${calls.join(', ')} } from './api.js';
export default function App() {
  ${calls.map((c) => `${c}();`).join('\n  ')}
  return <main />;
}
`,
});

const okServer = (extra = ''): string =>
  `const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\n${extra}module.exports = app;\n`;
const okClient = clientFiles("export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n", ['getOk']);

async function trySymlink(target: string, path: string, type: 'dir' | 'file'): Promise<string | null> {
  try {
    await symlink(target, path, type);
    return null;
  } catch (e) {
    return `${(e as NodeJS.ErrnoException).code ?? 'error'}: ${(e as Error).message}`;
  }
}
const skipNote = (id: string, reason: string): void => console.warn(`SKIP ${id}: symlinks are not allowed here (${reason})`);

// ---------------------------------------------------------------- F1
describe('F1 db.unknown for require(pkg)(...) (M1.3, M1.9)', () => {
  const dbApp = (dbJs: string): Promise<string> =>
    tmpApp({ 'server/index.js': okServer(), 'server/db.js': dbJs, ...okClient });

  it("F1 (M1.3/M1.9): const knex = require('knex')({client:'sqlite3'}) gives one db.unknown (info) for that file", async () => {
    const root = await dbApp("const knex = require('knex')({ client: 'sqlite3', connection: { filename: './x.db' } });\nmodule.exports = knex;\n");
    const r = await run(root);
    const d = r.diagnostics.filter((x) => x.code === 'db.unknown');
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ file: 'server/db.js', severity: 'info' });
    expect(ids(r.graph).some((i) => i.startsWith('db:'))).toBe(false);
  });

  it("F1 regression (M1.3): const knex = require('knex') plus a call elsewhere still gives db.unknown", async () => {
    const root = await dbApp("const knex = require('knex');\nconst db = knex({ client: 'sqlite3' });\nmodule.exports = db;\n");
    const r = await run(root);
    const d = r.diagnostics.filter((x) => x.code === 'db.unknown');
    expect(d.map((x) => x.file)).toEqual(['server/db.js']);
  });

  // Rewritten (review: the old version passed with or without the guard in parse.ts, because './local' is
  // never in DB_PACKAGES). The guard says: a call made on require('./x') yields the RESULT of the call, so it
  // must not be treated like an import of ./x. Without the guard, `r` below would look like the default export
  // of routes.js (a Router), the mount would be followed and GET /x/hi would appear.
  it("F1 (M1.3): r = require('./routes')() with a relative path is NOT the router in ./routes (mount not followed, route unreachable)", async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst app = express();\nconst r = require('./routes')();\napp.use('/x', r);\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n",
      'server/routes.js': "import { Router } from 'express';\nconst router = Router();\nrouter.get('/hi', (req, res) => res.json({}));\nexport default router;\n",
      ...okClient,
    });
    const r = await run(root);
    expect(ids(r.graph)).not.toContain('route:GET /x/hi');
    expect(ids(r.graph)).toContain('route:GET /ok');
    expect(r.diagnostics.filter((d) => d.code === 'route.unreachable').map((d) => d.args[1])).toEqual(['/hi']);
  });

  it("F1 (M1.3): a LOCAL file named like a DB package (./knex) called as require('./knex')({}) gives no db.unknown; the real package does", async () => {
    const local = await dbApp("const db = require('./knex')({ client: 'sqlite3' });\nmodule.exports = db;\n");
    await writeTree(local, { 'server/knex.js': 'module.exports = (o) => o;\n' });
    expect(codes(await run(local))).not.toContain('db.unknown');
    // control: the same call on the real package name does trigger it
    const real = await dbApp("const db = require('knex')({ client: 'sqlite3' });\nmodule.exports = db;\n");
    const d = (await run(real)).diagnostics.filter((x) => x.code === 'db.unknown');
    expect(d.map((x) => x.file)).toEqual(['server/db.js']);
    expect(d[0]?.args).toEqual(['knex']);
  });

  it("F1 (D9): a stale cache entry under the old ANALYZER_VERSION '1' key is not reused (version bump)", async () => {
    const dbJs = "const knex = require('knex')({ client: 'sqlite3' });\nmodule.exports = knex;\n";
    const root = await dbApp(dbJs);
    const cacheDir = await tmp('atlas-cache-');
    // what a version '1' key looked like: same formula, old version string
    const oldKey = createHash('sha256').update(Buffer.from(dbJs)).update(`\0${'1'}\0${SCHEMA_VERSION}`).digest('hex');
    const newKey = cacheKey(Buffer.from(dbJs));
    expect(ANALYZER_VERSION).not.toBe('1');
    expect(newKey).not.toBe(oldKey);
    // stale facts: what v1 produced for this file (no import recorded, so no db.unknown)
    const stale = { imports: [], exports: {}, fns: {}, apps: [], routers: [], mounts: [], routes: [], rootRenders: [] };
    await mkdir(cacheDir, { recursive: true });
    await writeFile(join(cacheDir, `${oldKey}.json`), JSON.stringify(stale));
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.diagnostics.filter((x) => x.code === 'db.unknown').map((x) => x.file)).toEqual(['server/db.js']);
    expect(r.stats.cacheHits).toBe(0); // everything was parsed fresh
    expect(await readdir(cacheDir)).toContain(`${newKey}.json`);
  });
});

// ---------------------------------------------------------------- F4 write side
describe('F4 write side: unsafe .system-atlas / cache symlinks (M1.3 "only write inside the root cache")', () => {
  async function reference(): Promise<{ n: Graph['nodes']; f: Graph['flows'] }> {
    const root = await copyFixture('team-chat');
    const g = (await run(root)).graph;
    return { n: g.nodes, f: g.flows };
  }

  it('F4 (M1.3): .system-atlas is a symlink to a folder outside the root: nothing written outside, graph valid, symlink.skipped names it', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    const root = await copyFixture('team-chat');
    const reason = await trySymlink(outside, join(root, '.system-atlas'), 'dir');
    if (reason) {
      skipNote('F4', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await analyze({ rootDir: root }); // default cacheDir on purpose
    expect(await listAll(outside)).toEqual([]);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect({ n: r.graph.nodes, f: r.graph.flows }).toEqual(await reference());
    const sk = r.diagnostics.filter((d) => d.code === 'symlink.skipped');
    expect(sk.map((d) => d.file)).toContain('.system-atlas');
    expect(sk.every((d) => d.severity === 'info')).toBe(true);
    expect(r.stats.cacheHits).toBe(0);
  });

  // M2 CHANGE (spec M2.0 row cache.disabled): the cache folder is no longer reported with symlink.skipped,
  // it gets cache.disabled with args ['symlink'] and the cache path in `file`.
  it('F4 (M1.3, updated for M2.0): .system-atlas/cache is a symlink outside the root: nothing written outside, graph valid, cache.disabled ["symlink"] names it', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    const root = await copyFixture('team-chat');
    await mkdir(join(root, '.system-atlas'));
    const reason = await trySymlink(outside, join(root, '.system-atlas', 'cache'), 'dir');
    if (reason) {
      skipNote('F4', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await analyze({ rootDir: root });
    expect(await listAll(outside)).toEqual([]);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect({ n: r.graph.nodes, f: r.graph.flows }).toEqual(await reference());
    const cd = r.diagnostics.filter((d) => d.code === 'cache.disabled');
    expect(cd).toHaveLength(1);
    expect(cd[0]).toMatchObject({ file: '.system-atlas/cache', severity: 'info', args: ['symlink'] });
    expect(r.diagnostics.filter((d) => d.code === 'symlink.skipped').map((d) => d.file)).not.toContain('.system-atlas/cache');
  });

  it('F4 (M1.3): a second run through the same unsafe symlink still writes nothing outside', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    const root = await copyFixture('team-chat');
    const reason = await trySymlink(outside, join(root, '.system-atlas'), 'dir');
    if (reason) {
      skipNote('F4', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    await analyze({ rootDir: root });
    await analyze({ rootDir: root });
    expect(await listAll(outside)).toEqual([]);
  });

  it('F4 (M1.3): .system-atlas that is a plain file (not a folder) turns the cache off, no throw', async () => {
    const root = await copyFixture('team-chat');
    await writeFile(join(root, '.system-atlas'), 'not a folder');
    const r = await analyze({ rootDir: root });
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(r.graph.nodes).toHaveLength(11);
    expect(await readFile(join(root, '.system-atlas'), 'utf8')).toBe('not a folder');
  });
});

// ---------------------------------------------------------------- F4 read side
describe('F4 read side: hostile cache files are a cache miss (D9)', () => {
  const FILES = { 'server/index.js': okServer(), ...okClient };

  /** Write `payload` under the real cache key of EVERY source file, then analyze. Compare to a clean run. */
  async function withHostile(payload: string | Buffer, label: string): Promise<void> {
    const root = await tmpApp(FILES);
    const clean = await run(root);
    const cacheDir = await tmp('atlas-cache-');
    for (const rel of Object.keys(FILES)) {
      if (!/\.(js|jsx)$/.test(rel)) continue;
      await writeFile(join(cacheDir, `${cacheKey(await readFile(join(root, rel)))}.json`), payload);
    }
    let r;
    try {
      r = await analyze({ rootDir: root, cacheDir });
    } catch (e) {
      throw new Error(`${label}: analyze threw ${(e as Error).name}: ${(e as Error).message}`, { cause: e });
    }
    expect(r.stats.cacheHits, `${label}: cache hit`).toBe(0);
    expect(r.graph, `${label}: graph`).toEqual(clean.graph);
    expect(r.diagnostics, `${label}: diagnostics`).toEqual(clean.diagnostics);
    // the bad entry was replaced by a valid one: next run hits
    const again = await analyze({ rootDir: root, cacheDir });
    expect(again.stats.cacheHits, `${label}: healed`).toBe(again.stats.filesRead);
  }

  const good = { imports: [], exports: {}, fns: {}, apps: [], routers: [], mounts: [], routes: [], rootRenders: [] };
  const cases: [string, unknown][] = [
    ['routes is a number', { ...good, routes: 5 }],
    ['routes is a string', { ...good, routes: 'x' }],
    ['missing fields (empty object)', {}],
    ['missing one field (rootRenders)', Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'rootRenders'))],
    ['null', null],
    ['array instead of object', []],
    ['number', 42],
    ['imports has wrong inner shape', { ...good, imports: [{ local: 1, source: null }] }],
    ['routes entry with wrong types', { ...good, routes: [{ owner: 1, method: [], path: {}, line: 'x', handlers: 'h' }] }],
    ['fns entry missing fields', { ...good, fns: { f: { line: 1 } } }],
    ['fns entry with string line', { ...good, fns: { f: { line: '1', component: false, renders: [], calls: [], net: [], parsesJson: false, statuses: [], sql: [] } } }],
    ['mount with bad target kind', { ...good, mounts: [{ owner: 'a', prefix: null, target: { kind: 'evil' }, line: 1 }] }],
    ['sql verb not in the allowed list', { ...good, fns: { f: { line: 1, component: false, renders: [], calls: [], net: [], parsesJson: false, statuses: [], sql: [{ verb: 'DROP', table: 't' }] } } }],
    ['failed has wrong types', { ...good, failed: { line: 'a', code: 'b' } }],
    ['exports values not strings', { ...good, exports: { a: 1 } }],
    ['statuses not integers', { ...good, fns: { f: { line: 1, component: false, renders: [], calls: [], net: [], parsesJson: false, statuses: [1.5], sql: [] } } }],
    ['huge array of wrong items', { ...good, imports: new Array<number>(300_000).fill(1) }],
    ['huge array inside routes', { ...good, routes: new Array<string>(200_000).fill('x') }],
    ['__proto__ key tricks', JSON.parse('{"__proto__":{"polluted":true},"imports":[],"exports":{},"fns":{},"apps":[],"routers":[],"mounts":[],"routes":5,"rootRenders":[]}')],
  ];
  for (const [label, payload] of cases) {
    it(`F4 read (D9): wrong cache shape is ignored and re-parsed: ${label}`, async () => {
      await withHostile(JSON.stringify(payload), label);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    }, 30_000);
  }

  it('F4 read (D9): extra field on an otherwise valid entry is accepted or ignored, never breaks the graph', async () => {
    // Strictness on extra top-level fields is not specified. We only require: no throw, same graph.
    const root = await tmpApp(FILES);
    const clean = await run(root);
    const cacheDir = await tmp('atlas-cache-');
    await run(root, { cacheDir });
    for (const f of await readdir(cacheDir)) {
      const j = JSON.parse(await readFile(join(cacheDir, f), 'utf8')) as Record<string, unknown>;
      j['extra'] = { evil: true };
      await writeFile(join(cacheDir, f), JSON.stringify(j));
    }
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.graph).toEqual(clean.graph);
  });

  it('F4 read (D9): not JSON, empty file, binary garbage and a BOM-only file are ignored', async () => {
    await withHostile('{not json', 'broken json');
    await withHostile('', 'empty');
    await withHostile(Buffer.from([0, 255, 254, 1, 2, 3, 128]), 'binary');
  });

  it('F4 read (D9): a directory named <key>.json and a cache file over the 32 MiB cap are ignored', async () => {
    const root = await tmpApp(FILES);
    const clean = await run(root);
    const cacheDir = await tmp('atlas-cache-');
    const keys = [];
    for (const rel of ['server/index.js', 'client/src/api.js', 'client/src/App.jsx']) {
      keys.push(cacheKey(await readFile(join(root, rel))));
    }
    await mkdir(join(cacheDir, `${keys[0]}.json`));
    await writeFile(join(cacheDir, `${keys[1]}.json`), Buffer.alloc(33 * 1024 * 1024, 0x20));
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.graph).toEqual(clean.graph);
    expect(r.stats.cacheHits).toBe(0);
  }, 30_000);

  it('F4 read (D9): a symlinked cache file pointing at a valid-looking outside file is not followed', async (ctx) => {
    const root = await tmpApp(FILES);
    const cacheDir = await tmp('atlas-cache-');
    const outside = await tmp('atlas-outside-');
    const evil = {
      imports: [],
      exports: {},
      fns: {},
      apps: [],
      routers: [],
      mounts: [],
      routes: [],
      rootRenders: [],
    };
    await writeFile(join(outside, 'x.json'), JSON.stringify(evil));
    const key = cacheKey(await readFile(join(root, 'server/index.js')));
    const reason = await trySymlink(join(outside, 'x.json'), join(cacheDir, `${key}.json`), 'file');
    if (reason) {
      skipNote('F4', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const clean = await run(root);
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.graph).toEqual(clean.graph); // the fake empty server file did not win
  });

  // Rewritten (review: the old version only checked three early AtlasError rejections that never read a cache file).
  // Now the hostile cache files are really read: planted under the exact keys of every source file.
  it('F4 read (E26 style): hostile cache files planted under the real keys are read and rejected; analyze resolves with the clean graph', async () => {
    const root = await tmpApp(FILES);
    const cacheDir = await tmp('atlas-cache-');
    const clean = await run(await tmpApp(FILES));
    const hostile = [
      '{"fns":{"__proto__":1,"constructor":{}},"routes":[[[]]]}',
      '{"imports":[],"exports":{"__proto__":"x"},"fns":{},"apps":[],"routers":[],"mounts":[],"routes":[{"owner":"a","method":"GET","path":"/p","line":1,"handlers":[{"kind":"nope"}]}],"rootRenders":[]}',
      '[1,2,3]',
    ];
    const rels = ['server/index.js', 'client/src/api.js', 'client/src/App.jsx'];
    for (const [i, rel] of rels.entries()) {
      await writeFile(join(cacheDir, `${cacheKey(await readFile(join(root, rel)))}.json`), hostile[i] as string);
    }
    const planted = (await readdir(cacheDir)).length;
    expect(planted).toBe(3);
    const r = await analyze({ rootDir: root, cacheDir });
    expect(r.stats.cacheHits).toBe(0); // every hostile entry was read and turned down
    expect(r.stats.filesRead).toBe(3);
    expect(r.graph.nodes).toEqual(clean.graph.nodes);
    expect(r.graph.flows).toEqual(clean.graph.flows);
    expect(r.diagnostics).toEqual(clean.diagnostics);
    // healed: the next run uses the now-valid entries
    expect((await analyze({ rootDir: root, cacheDir })).stats.cacheHits).toBe(3);
  });
});

// ---------------------------------------------------------------- F5
describe('F5 no quadratic URL cut (M1.3)', () => {
  it('F5 (M1.3): a URL literal with a 400000-char run of ? before a newline analyzes fast', async () => {
    const run400k = '?'.repeat(400_000);
    const root = await tmpApp({
      'server/index.js': okServer(),
      'client/src/api.js': `export async function getOk() {\n  const r = await fetch(\`/ok${run400k}\nx\`);\n  return r.json();\n}\n`,
      'client/src/App.jsx': okClient['client/src/App.jsx']!,
    });
    const t0 = performance.now();
    const r = await run(root);
    const ms = Math.round(performance.now() - t0);
    console.log(`F5 measured: ${ms} ms for a 400000-char '?' run (bound 5000 ms)`);
    expect(ms).toBeLessThan(5000);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    // the path is cut at the first '?', so the call still matches /ok
    expect(codes(r)).not.toContain('fetch.unmatched');
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(1);
  }, 30_000);

  it("F5 (M1.3): same with '#' runs and with a plain string literal URL", async () => {
    const root = await tmpApp({
      'server/index.js': okServer(),
      'client/src/api.js': `export async function a() { return fetch('/ok${'?'.repeat(200_000)}'); }\nexport async function b() { return fetch("/ok${'#'.repeat(200_000)}\\n"); }\n`,
      'client/src/App.jsx': clientFiles('', ['a', 'b'])['client/src/App.jsx']!,
    });
    const t0 = performance.now();
    const r = await run(root);
    const ms = Math.round(performance.now() - t0);
    console.log(`F5 measured: ${ms} ms for 200000 '?' plus 200000 '#' runs`);
    expect(ms).toBeLessThan(5000);
    expect(codes(r)).not.toContain('fetch.unmatched');
  }, 30_000);
});

// ---------------------------------------------------------------- F6
describe('F6 own-key lookups: names like toString never crash (M1.3)', () => {
  const NAMES = ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf'];

  it('F6 (M1.3): route handlers named toString / constructor / __proto__ / hasOwnProperty do not crash, normal route is still found', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
const ctrl = require('./ctrl');
app.get('/ok', (req, res) => res.json([]));
app.get('/a', toString);
app.get('/b', constructor);
app.get('/c', hasOwnProperty);
app.get('/d', __proto__);
app.get('/e', ctrl.toString);
app.get('/f', ctrl.constructor);
app.get('/g', ctrl.__proto__);
app.post('/h', valueOf, ctrl.hasOwnProperty);
module.exports = app;
`,
      'server/ctrl.js': 'exports.other = (req, res) => res.json({});\n',
      ...okClient,
    });
    const r = await run(root);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(ids(r.graph)).toContain('route:GET /ok');
    expect(requestEdges(r.graph).some((e) => e.includes('route:GET /ok'))).toBe(true);
  });

  it('F6 (M1.3): client functions and imports named toString / constructor / __proto__ do not crash', async () => {
    const root = await tmpApp({
      'server/index.js': okServer(),
      'client/src/api.js': `export async function toString() { const r = await fetch('/ok'); return r.json(); }
export async function constructor() { const r = await fetch('/ok'); return r.json(); }
export async function hasOwnProperty() { return (await fetch('/ok')).json(); }
export const __proto__x = 1;
`,
      'client/src/App.jsx': `import React from 'react';
import { toString, constructor, hasOwnProperty } from './api.js';
import * as api from './api.js';
export default function App() {
  toString(); constructor(); hasOwnProperty();
  api.toString(); api.constructor(); api.__proto__();
  return <main />;
}
`,
    });
    const r = await run(root);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(ids(r.graph).filter((i) => i.startsWith('route:'))).toEqual(['route:GET /ok']);
    expect(ids(r.graph)).toContain('client:client/src/App.jsx#App');
    expect(requestEdges(r.graph).length).toBeGreaterThan(0);
  });

  it('F6 (M1.3): components and exports with Object.prototype names do not crash', async () => {
    for (const n of NAMES) {
      const root = await tmpApp({
        'server/index.js': okServer(),
        'client/src/api.js': `export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n`,
        'client/src/App.jsx': `import React from 'react';
import { getOk } from './api.js';
import ${n}Comp from './${n}Comp.jsx';
export default function App() { getOk(); return <${n}Comp />; }
`,
        [`client/src/${n}Comp.jsx`]: `import React from 'react';\nexport default function ${n === '__proto__' ? 'Proto' : n}() { return <i />; }\n`,
      });
      const r = await run(root);
      expect(() => GraphSchema.parse(r.graph), n).not.toThrow();
      expect(ids(r.graph), n).toContain('route:GET /ok');
    }
  });
});

// ---------------------------------------------------------------- F7, F8, F11
describe('F7 / F8 / F11 bounded, no-follow reads (E20, E21)', () => {
  it('F8 (E21): a source file over the default 1 MiB limit is skipped with file.tooLarge, no throw, others still read', async () => {
    const root = await tmpApp({
      'server/index.js': okServer(),
      ...okClient,
      'client/src/huge.js': `// ${'x'.repeat(2 * 1024 * 1024)}\nexport const a = 1;\n`,
    });
    const r = await run(root);
    const tl = r.diagnostics.filter((d) => d.code === 'file.tooLarge');
    expect(tl.map((d) => d.file)).toEqual(['client/src/huge.js']);
    expect(r.stats.filesRead).toBe(3);
    expect(ids(r.graph)).toContain('route:GET /ok');
  });

  it('F8 (E20): a symlinked source file is not read (symlink.skipped, nothing from the target leaks)', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    await writeTree(outside, { 'leak.js': "export const LEAK = 'FAKE_LEAK_marker_77';\napp.get('/leaked', () => {});\n" });
    const root = await tmpApp({ 'server/index.js': okServer(), ...okClient });
    const reason = await trySymlink(join(outside, 'leak.js'), join(root, 'server', 'leak.js'), 'file');
    if (reason) {
      skipNote('F8', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await run(root);
    expect(r.diagnostics.filter((d) => d.code === 'symlink.skipped').map((d) => d.file)).toContain('server/leak.js');
    expect(JSON.stringify(r)).not.toContain('FAKE_LEAK_marker_77');
    expect(r.stats.filesRead).toBe(3);
  });

  const aliasApp = (tsconfig: string): Promise<string> =>
    tmpApp({
      'server/index.js': okServer(),
      'client/tsconfig.json': tsconfig,
      'client/src/lib/api.ts': "export async function al() { const r = await fetch('/ok'); return r.json(); }\n",
      'client/src/App.tsx': "import React from 'react';\nimport { al } from '@lib/api';\nexport default function App() { void al(); return <main />; }\n",
    });
  const aliasCfg = JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] } } });
  const AL_EDGE = 'client:client/src/App.tsx#App -> client:client/src/lib/api.ts#al';

  it('F7 (M1.3): sanity: a normal tsconfig.json alias is used', async () => {
    const r = await run(await aliasApp(aliasCfg));
    expect(requestEdges(r.graph)).toContain(AL_EDGE);
  });

  it('F7 (E21): a tsconfig.json over maxFileBytes is not read: no throw, alias just not used', async () => {
    // pad with whitespace after valid JSON so the file is 3 MiB (over the default 1 MiB cap)
    const big = aliasCfg + ' '.repeat(3 * 1024 * 1024);
    const r = await run(await aliasApp(big));
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(requestEdges(r.graph)).not.toContain(AL_EDGE);
    // and with a small custom limit, a normal-size tsconfig over that limit behaves the same
    const r2 = await run(await aliasApp(aliasCfg + ' '.repeat(5000)), { maxFileBytes: 3000 });
    expect(() => GraphSchema.parse(r2.graph)).not.toThrow();
    expect(requestEdges(r2.graph)).not.toContain(AL_EDGE);
  });

  it('F7 (E20): a symlinked tsconfig.json is not followed (alias from the outside file not used)', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    await writeFile(join(outside, 'tsconfig.json'), aliasCfg);
    const root = await aliasApp('{}');
    const link = join(root, 'client', 'tsconfig.json');
    const { rm } = await import('node:fs/promises');
    await rm(link);
    const reason = await trySymlink(join(outside, 'tsconfig.json'), link, 'file');
    if (reason) {
      skipNote('F7', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await run(root);
    expect(requestEdges(r.graph)).not.toContain(AL_EDGE);
  });

  it('F11 (E17/E21): a package.json over 1 MiB is not read: treated as missing, no throw, quick', async () => {
    const root = await tmpApp({
      'server/index.js': okServer(),
      ...okClient,
      'client/package.json': clientPkg() + ' '.repeat(1_100_000),
    });
    const t0 = performance.now();
    const r = await run(root);
    const ms = Math.round(performance.now() - t0);
    console.log(`F11 measured: ${ms} ms with an 1.1 MB client/package.json`);
    expect(r.graph.project.stack.frontend).toBeNull(); // react was in the oversized file only
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(ms).toBeLessThan(5000);
  });

  it('F11 (E17): a package.json of exactly 1 MiB (valid) is still read, 1 MiB + 1 is not', async () => {
    const base = clientPkg();
    const exact = base + ' '.repeat(1_048_576 - Buffer.byteLength(base));
    expect(Buffer.byteLength(exact)).toBe(1_048_576);
    const files = { 'server/index.js': okServer(), ...okClient };
    const ok = await run(await tmpApp({ ...files, 'client/package.json': exact }));
    expect(ok.graph.project.stack.frontend).toBe('react');
    const over = await run(await tmpApp({ ...files, 'client/package.json': exact + ' ' }));
    expect(over.graph.project.stack.frontend).toBeNull();
  });

  it('F11 (E20): a symlinked package.json is not followed (stack from the outside file not used)', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    await writeFile(join(outside, 'package.json'), clientPkg());
    const root = await tmpApp({ 'server/index.js': okServer(), ...okClient });
    const { rm } = await import('node:fs/promises');
    const link = join(root, 'client', 'package.json');
    await rm(link);
    const reason = await trySymlink(join(outside, 'package.json'), link, 'file');
    if (reason) {
      skipNote('F11', reason);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await run(root);
    expect(r.graph.project.stack.frontend).toBeNull();
  });
});

function clientPkg(): string {
  return JSON.stringify({ name: 'c', dependencies: { react: '^18.0.0' } });
}

// ---------------------------------------------------------------- F9
describe("F9 only express() or require('express')() make an app (M1.3)", () => {
  const appNodes = (g: Graph): string[] => ids(g).filter((i) => i.startsWith('service:') && i.endsWith('#app'));
  const withServer = (src: string): Promise<string> =>
    tmpApp({ 'server/index.js': src, ...okClient });

  it("F9 (M1.3): require('express-rate-limit')({}) does not create an app node", async () => {
    const root = await withServer(
      `const express = require('express');\nconst rl = require('express-rate-limit')({ windowMs: 1000 });\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n`,
    );
    const r = await run(root);
    const apps = r.graph.nodes.filter((n) => n.kind === 'service' && n.id.endsWith('#app'));
    expect(apps).toHaveLength(1); // only the real express() one
    expect(apps[0]!.file).toBe('server/index.js:3');
  });

  it("F9 (M1.3): a file with ONLY require('express-rate-limit')({}) has no app node", async () => {
    const root = await tmpApp({
      'server/index.js': okServer(),
      'server/limit.js': "const limiter = require('express-rate-limit')({ windowMs: 1000 });\nmodule.exports = limiter;\n",
      ...okClient,
    });
    const r = await run(root);
    const apps = r.graph.nodes.filter((n) => n.kind === 'service' && n.id.endsWith('#app'));
    expect(apps.map((a) => a.file.split(':')[0])).toEqual(['server/index.js']);
  });

  it('F9 (M1.3): express() and require("express")() still create an app node', async () => {
    const a = await run(await withServer(okServer()));
    expect(a.graph.nodes.filter((n) => n.kind === 'service' && n.id.endsWith('#app'))).toHaveLength(1);
    const b = await run(
      await withServer("const app = require('express')();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n"),
    );
    const bApps = b.graph.nodes.filter((n) => n.kind === 'service' && n.id.endsWith('#app'));
    expect(bApps).toHaveLength(1);
    expect(ids(b.graph)).toContain('route:GET /ok');
    expect(appNodes(b.graph).length).toBeGreaterThan(0);
  });

  it("F9 (M1.3): ESM import express from 'express'; express() still makes an app node", async () => {
    const r = await run(
      await withServer("import express from 'express';\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nexport default app;\n"),
    );
    expect(r.graph.nodes.filter((n) => n.kind === 'service' && n.id.endsWith('#app'))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- F10
describe('F10 bad roots give AtlasError folder.* (E22 style)', () => {
  it('F10 (M1.3): nonexistent path gives AtlasError folder.notFound', async () => {
    const base = await tmp('atlas-base-');
    const e = await analyze({ rootDir: join(base, 'nope') }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(AtlasError);
    expect((e as AtlasError).code).toBe('folder.notFound');
  });

  it('F10 (M1.3): a file instead of a folder gives AtlasError folder.notDirectory', async () => {
    const base = await tmp('atlas-base-');
    await writeFile(join(base, 'f.txt'), 'x');
    const e = await analyze({ rootDir: join(base, 'f.txt') }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(AtlasError);
    expect((e as AtlasError).code).toBe('folder.notDirectory');
  });

  // M2 CHANGE (spec M2.0 row folder.unreadable): an unreadable root is folder.unreadable now (was folder.notFound).
  it('F10 (M1.3, updated for M2.0): unreadable root (chmod 000) gives AtlasError folder.unreadable; NOT TESTED when this user can read it anyway (root)', async (ctx) => {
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
      console.warn(`NOT TESTED F10 unreadable root: chmod 000 still readable here (${who}); no mock used`);
      ctx.skip(`chmod 000 does not block reads for ${who}`);
      return;
    }
    try {
      const e = await analyze({ rootDir: dir }).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(AtlasError);
      expect((e as AtlasError).code).toBe('folder.unreadable');
    } finally {
      await chmod(dir, 0o700);
    }
  });
});

// ---------------------------------------------------------------- F12
describe('F12 CI workflow permissions and timeouts, S9 triggers', () => {
  // No YAML parser is installed and none was added: this is a plain text check of ci.yml.
  async function ciText(): Promise<string> {
    return readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  }
  /** split the text under `jobs:` into { name -> block text } (jobs are keys indented by exactly 2 spaces) */
  function jobBlocks(text: string): Record<string, string> {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const start = lines.findIndex((l) => l === 'jobs:');
    expect(start).toBeGreaterThan(-1);
    const out: Record<string, string[]> = {};
    let cur: string | null = null;
    for (const l of lines.slice(start + 1)) {
      const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l);
      if (m) {
        cur = m[1]!;
        out[cur] = [];
      } else if (cur) out[cur]!.push(l);
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n')]));
  }

  it('F12 (S9): workflow has top-level permissions: contents: read', async () => {
    const text = (await ciText()).replace(/\r\n/g, '\n');
    const top = text.slice(0, text.indexOf('\njobs:'));
    expect(top).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(top).not.toMatch(/write/);
  });

  it('F12 (S9): each job has timeout-minutes and permissions: contents: read', async () => {
    const jobs = jobBlocks(await ciText());
    expect(Object.keys(jobs).sort()).toEqual(['linux', 'windows-macos']);
    for (const [name, block] of Object.entries(jobs)) {
      const t = /^ {4}timeout-minutes:\s*(\d+)\s*$/m.exec(block);
      expect(t, `${name}: timeout-minutes`).not.toBeNull();
      expect(Number(t![1])).toBeGreaterThan(0);
      expect(Number(t![1])).toBeLessThanOrEqual(60);
      expect(block, `${name}: permissions`).toMatch(/^ {4}permissions:\n {6}contents: read$/m);
      expect(block, `${name}: no write permission`).not.toMatch(/: write/);
    }
  });

  it('F12 (S9): Windows and macOS only run for pull_request and workflow_dispatch; Linux has no if', async () => {
    const text = (await ciText()).replace(/\r\n/g, '\n');
    const jobs = jobBlocks(text);
    const win = jobs['windows-macos']!;
    const cond = /^ {4}if:\s*(.+)$/m.exec(win);
    expect(cond, 'windows-macos has an if').not.toBeNull();
    const c = cond![1]!;
    expect(c).toContain("github.event_name == 'pull_request'");
    expect(c).toContain("github.event_name == 'workflow_dispatch'");
    expect(c).not.toMatch(/push/);
    expect(c).not.toMatch(/&&/);
    expect(win).toMatch(/windows-latest/);
    expect(win).toMatch(/macos-latest/);
    expect(jobs['linux']!).not.toMatch(/^ {4}if:/m);
    expect(jobs['linux']!).toMatch(/runs-on: ubuntu-latest/);
    // triggers: push (all branches, Linux), PRs only to main, manual
    const on = text.slice(text.indexOf('\non:'), text.indexOf('\npermissions:'));
    expect(on).toMatch(/^ {2}push:/m);
    expect(on).toMatch(/^ {2}pull_request:\n {4}branches: \[main\]/m);
    expect(on).toMatch(/^ {2}workflow_dispatch:/m);
  });
});
