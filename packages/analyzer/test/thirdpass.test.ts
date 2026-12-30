// Tests for the third fix pass (R1, R2, R3, mount depth) and the two flagged test rewrites' companions.
// Every app is built at test time in a temp dir. Nothing here depends on POSIX paths; symlink tests
// skip with a printed reason where the OS refuses symlinks.
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';
import { analyze } from '../src/index.ts';
import { cacheKey } from '../src/cache.ts';
import { cleanupTmpAfterAll, codes, listAll, run, tmp, tmpApp, writeTree } from './helpers.ts';

cleanupTmpAfterAll();

const okServer = `const express = require('express');\nconst app = express();\napp.get('/ok', (req, res) => res.json([]));\nmodule.exports = app;\n`;
const okClient = {
  'client/src/api.js': "export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n",
  'client/src/App.jsx': `import React from 'react';\nimport { getOk } from './api.js';\nexport default function App() {\n  getOk();\n  return <main />;\n}\n`,
};
const BASE = { 'server/index.js': okServer, ...okClient };

async function trySymlink(target: string, path: string): Promise<string | null> {
  try {
    await symlink(target, path, 'file');
    return null;
  } catch (e) {
    return `${(e as NodeJS.ErrnoException).code ?? 'error'}: ${(e as Error).message}`;
  }
}

// ---------------------------------------------------------------- R1
describe('R1 cache tmp file is never written through a planted symlink (M1.3, M1.8 #5)', () => {
  it('R1 (M1.3): planted <key>.<pid>.tmp and <key>.json symlinks inside a REAL .system-atlas/cache: outside files unchanged, nothing written outside, graph valid', async (ctx) => {
    const root = await tmpApp(BASE);
    const outside = await tmp('atlas-outside-');
    const cacheDir = join(root, '.system-atlas', 'cache'); // the default location, real folders
    await mkdir(cacheDir, { recursive: true });

    const rels = ['server/index.js', 'client/src/api.js', 'client/src/App.jsx'];
    const victims: Record<string, string> = {};
    for (const [i, rel] of rels.entries()) {
      const key = cacheKey(await readFile(join(root, ...rel.split('/'))));
      const tmpVictim = `victim-tmp-${i}.txt`;
      const jsonVictim = `victim-json-${i}.txt`;
      victims[tmpVictim] = `DO NOT TOUCH tmp ${i}\n`;
      victims[jsonVictim] = `DO NOT TOUCH json ${i}\n`;
      await writeFile(join(outside, tmpVictim), victims[tmpVictim]);
      await writeFile(join(outside, jsonVictim), victims[jsonVictim]);
      const r1 = await trySymlink(join(outside, tmpVictim), join(cacheDir, `${key}.${process.pid}.tmp`));
      const r2 = r1 ?? (await trySymlink(join(outside, jsonVictim), join(cacheDir, `${key}.json`)));
      if (r1 ?? r2) {
        console.warn(`SKIP R1: symlinks are not allowed here (${r1 ?? r2})`);
        ctx.skip(`symlinks not allowed on this machine: ${r1 ?? r2}`);
        return;
      }
    }
    const before = await listAll(outside);

    const clean = await run(await tmpApp(BASE));
    const r = await analyze({ rootDir: root }); // default cacheDir on purpose

    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(r.graph.nodes).toEqual(clean.graph.nodes);
    expect(r.graph.flows).toEqual(clean.graph.flows);
    // outside files: same names, same bytes
    expect(await listAll(outside)).toEqual(before);
    for (const [name, text] of Object.entries(victims)) {
      expect(await readFile(join(outside, name), 'utf8')).toBe(text);
    }
    // nothing was written next to the root either (only .system-atlas was added below it)
    const top = (await readdir(root)).sort();
    expect(top).toEqual(['.system-atlas', 'client', 'server']);
  });

  it('R1 (M1.3): after a normal run no .tmp file is left, and no tmp name is pid-based', async () => {
    const root = await tmpApp(BASE);
    const cacheDir = await tmp('atlas-cache-');
    await analyze({ rootDir: root, cacheDir });
    const names = await readdir(cacheDir);
    expect(names.length).toBe(3);
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(names.every((n) => /^[0-9a-f]{64}\.json$/.test(n))).toBe(true);
    expect(names.some((n) => n.includes(`.${process.pid}.`))).toBe(false);
    // second run (all hits) leaves nothing either
    await analyze({ rootDir: root, cacheDir });
    expect((await readdir(cacheDir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('R1 (M1.3): a changed file writes a new entry and leaves no .tmp behind', async () => {
    const root = await tmpApp(BASE);
    const cacheDir = await tmp('atlas-cache-');
    await analyze({ rootDir: root, cacheDir });
    await writeTree(root, { 'server/extra.js': 'module.exports = 1;\n' });
    await analyze({ rootDir: root, cacheDir });
    const names = await readdir(cacheDir);
    expect(names.length).toBe(4);
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

// ---------------------------------------------------------------- R2
describe('R2 a file the parser cannot handle never throws out of analyze (M1.3, E22)', () => {
  const sum = (n: number): string => `const x = ${Array.from({ length: n }, () => '1').join('+')};\nmodule.exports = x;\n`;

  it('R2 (M1.3/E22): 3000-term 1+1+... file gives parse.failed (error), rest of the project analyzes, file is NOT cached', async () => {
    const root = await tmpApp({ ...BASE, 'server/deep.js': sum(3000) });
    const cacheDir = await tmp('atlas-cache-');
    const r1 = await analyze({ rootDir: root, cacheDir });
    const pf = r1.diagnostics.filter((d) => d.code === 'parse.failed');
    expect(pf).toHaveLength(1);
    expect(pf[0]).toMatchObject({ file: 'server/deep.js', severity: 'error' });
    expect(() => GraphSchema.parse(r1.graph)).not.toThrow();
    // the rest still works: the /ok route and the client call
    expect(r1.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
    expect(r1.graph.flows.some((f) => f.kind === 'request')).toBe(true);
    // 4 source files read, 3 cached; the failed one is not
    expect(r1.stats.filesRead).toBe(4);
    expect((await readdir(cacheDir)).length).toBe(3);
    // second run: reported again, still not cached, others are hits
    const r2 = await analyze({ rootDir: root, cacheDir });
    expect(r2.diagnostics.filter((d) => d.code === 'parse.failed').map((d) => d.file)).toEqual(['server/deep.js']);
    expect(r2.stats.cacheHits).toBe(3);
    expect((await readdir(cacheDir)).length).toBe(3);
    expect(r2.graph).toEqual(r1.graph);
  }, 60_000);

  it('R2 (M1.3/E22): very deep nested array, call chain and parens: analyze does not throw, rest of project analyzes', async () => {
    const N = 4000;
    const arr = `${'['.repeat(N)}${']'.repeat(N)}`;
    const calls = `${'f('.repeat(N)}1${')'.repeat(N)}`;
    const par = `${'('.repeat(N)}1${')'.repeat(N)}`;
    const root = await tmpApp({
      ...BASE,
      'server/deep-arr.js': `const a = ${arr};\nmodule.exports = a;\n`,
      'server/deep-call.js': `const f = (x) => x;\nconst c = ${calls};\nmodule.exports = c;\n`,
      'server/deep-par.js': `const p = ${par};\nmodule.exports = p;\n`,
    });
    const r = await run(root);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
    // these files either parse or give parse.failed; both are fine, a throw is not
    for (const d of r.diagnostics.filter((x) => x.code === 'parse.failed')) expect(d.severity).toBe('error');
  }, 60_000);
});

// ---------------------------------------------------------------- mount depth
describe('mount depth cap: a hostile chain of routers never throws (M1.3, review R2)', () => {
  function chain(n: number): Record<string, string> {
    const files: Record<string, string> = {
      'server/index.js': `import express from 'express';\nimport r0 from './r0.js';\nconst app = express();\napp.use('/a', r0);\nexport default app;\n`,
    };
    for (let i = 0; i < n; i++) {
      const next = i + 1 < n ? `import next from './r${i + 1}.js';\n` : '';
      files[`server/r${i}.js`] =
        `import { Router } from 'express';\n${next}const router = Router();\n${i + 1 < n ? "router.use('/a', next);\n" : ''}router.get('/h${i}', (req, res) => res.json({}));\nexport default router;\n`;
    }
    return files;
  }
  const unreachableArgs = (r: Awaited<ReturnType<typeof run>>): string[] =>
    r.diagnostics.filter((d) => d.code === 'route.unreachable').map((d) => String(d.args[1]));

  it('mount depth (M1.3): chain of 150 routers: no throw, deep routes are route.unreachable, shallow routes resolve', async () => {
    const root = await tmpApp({ ...chain(150), ...okClient });
    const r = await run(root);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
    const un = unreachableArgs(r);
    expect(un).toContain('/h149');
    expect(un).toContain('/h120');
    expect(un).not.toContain('/h0');
    expect(un).not.toContain('/h10');
    const routeIds = r.graph.nodes.filter((n) => n.id.startsWith('route:')).map((n) => n.id);
    expect(routeIds).toContain('route:GET /a/h0');
    expect(routeIds).toContain(`route:GET ${'/a'.repeat(11)}/h10`);
    // every route is either reached or reported: nothing silently lost
    expect(routeIds.length + un.length).toBe(150);
    // the cap is documented as 100 in link.ts; the cut must sit between 50 and 110
    expect(un.length).toBeGreaterThan(40);
    expect(un.length).toBeLessThan(100);
  }, 120_000);

  it('mount depth (E16): chain of 20 routers still resolves fully, no route.unreachable', async () => {
    const root = await tmpApp({ ...chain(20), ...okClient });
    const r = await run(root);
    expect(codes(r)).not.toContain('route.unreachable');
    const routeIds = r.graph.nodes.filter((n) => n.id.startsWith('route:')).map((n) => n.id);
    expect(routeIds).toContain(`route:GET ${'/a'.repeat(20)}/h19`);
    expect(routeIds.filter((i) => i !== 'route:GET /ok')).toHaveLength(20);
  });
});

// ---------------------------------------------------------------- R3
describe('R3 maxFileBytes that is not a safe non-negative integer falls back to the default 1 MiB (02-build.md)', () => {
  const DEFAULT = 1024 * 1024;
  const big = `// ${'x'.repeat(DEFAULT + 100)}\nmodule.exports = 1;\n`; // just over the default

  for (const [label, value] of [
    ['NaN', Number.NaN],
    ['-1', -1],
    ['1.5', 1.5],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
  ] as const) {
    it(`R3 (M1.3): maxFileBytes ${label}: no throw, normal files read, default limit applies (big file is file.tooLarge with limit 1048576)`, async () => {
      const root = await tmpApp({ ...BASE, 'server/big.js': big });
      const r = await run(root, { maxFileBytes: value });
      expect(() => GraphSchema.parse(r.graph)).not.toThrow();
      expect(r.stats.filesRead).toBe(3);
      expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
      const tl = r.diagnostics.filter((d) => d.code === 'file.tooLarge');
      expect(tl).toHaveLength(1);
      expect(tl[0]).toMatchObject({ file: 'server/big.js' });
      expect(tl[0]?.args[1]).toBe(DEFAULT);
      expect((await stat(join(root, 'server/big.js'))).size).toBeGreaterThan(DEFAULT);
    });
  }

  // M2 CHANGE (spec M2.0 + R-c, row option.invalid): zero is invalid now, so the default 1 MiB limit is used
  // and option.invalid ['maxFileBytes', 0] says so. (M1 treated 0 as a real limit.)
  it('R3 (M1.3, updated for M2.0): maxFileBytes 0 is invalid: option.invalid ["maxFileBytes", 0] and the default limit is used (files are read)', async () => {
    const root = await tmpApp({ ...BASE, 'server/big.js': big });
    const r = await run(root, { maxFileBytes: 0 });
    const o = r.diagnostics.filter((d) => d.code === 'option.invalid');
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ severity: 'info', args: ['maxFileBytes', 0] });
    expect(r.stats.filesRead).toBe(3);
    expect(r.diagnostics.filter((d) => d.code === 'file.tooLarge').map((d) => d.args[1])).toEqual([DEFAULT]);
    expect(r.graph.nodes.some((n) => n.id === 'route:GET /ok')).toBe(true);
    expect(() => GraphSchema.parse(r.graph)).not.toThrow();
  });

  it('R3 (M1.3): a normal small maxFileBytes (e.g. 5000) still reads small files', async () => {
    const root = await tmpApp(BASE);
    const r = await run(root, { maxFileBytes: 5000 });
    expect(r.stats.filesRead).toBe(3);
    expect(codes(r)).not.toContain('file.tooLarge');
  });
});
