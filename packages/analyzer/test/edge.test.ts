import { describe, expect, it } from 'vitest';
import type { Graph } from '@system-atlas/schema';
import { GraphSchema } from '@system-atlas/schema';
import { analyze, detectStack } from '../src/index.ts';
import { cleanupTmpAfterAll, clientPkg, codes, run, serverPkg, tmp, tmpApp, writeTree } from './helpers.ts';

cleanupTmpAfterAll();

const ids = (g: Graph): string[] => g.nodes.map((n) => n.id);
const routeIds = (g: Graph): string[] => ids(g).filter((i) => i.startsWith('route:'));
const edges = (g: Graph, kind: 'render' | 'request'): string[] =>
  g.flows.filter((f) => f.kind === kind).flatMap((f) => f.steps.map((s) => `${s.from} -> ${s.to}`));

/** minimal client: one component that calls the given api functions */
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

describe('E14 dynamic route path', () => {
  it('E14: router.get(PREFIX + x) gives route.dynamic, no crash, other routes still found', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
const PREFIX = process.env.PREFIX;
app.get(PREFIX + '/x', (req, res) => res.json([]));
app.get(\`/\${PREFIX}/y\`, (req, res) => res.json([]));
app.get('/ok', (req, res) => res.json([]));
module.exports = app;
`,
      ...clientFiles(`export async function getOk() { const r = await fetch('/ok'); return r.json(); }\n`, ['getOk']),
    });
    const r = await run(root);
    // `PREFIX + '/x'` (concatenation with a variable) is the spec's example: route.dynamic, on line 4
    const dyn = r.diagnostics.filter((d) => d.code === 'route.dynamic');
    expect(dyn.length).toBeGreaterThanOrEqual(1);
    expect(dyn.every((d) => d.file === 'server/index.js')).toBe(true);
    expect(dyn.map((d) => d.line)).toContain(4);
    // `/${PREFIX}/y`: M1.3 only defines template -> :param for client URLs; for routes the spec is silent (Spec gap).
    // We only require that it is not silently dropped: either route.dynamic or a node.
    const tpl = dyn.some((d) => d.line === 5) || routeIds(r.graph).some((i) => i.includes('/y'));
    expect(tpl).toBe(true);
    expect(routeIds(r.graph)).toContain('route:GET /ok');
    expect(routeIds(r.graph).some((i) => /PREFIX|undefined|\$\{/.test(i))).toBe(false);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  });
});

describe('E15 dynamic fetch URL', () => {
  it('E15: URLs from env/config give fetch.dynamic (one per call); static call still matches', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
app.get('/static', (req, res) => res.json([]));
module.exports = app;
`,
      ...clientFiles(
        `const BASE_URL = process.env.API_URL;
export async function a() { const r = await fetch(process.env.API_URL + '/x'); return r.json(); }
export async function b() { const r = await fetch(BASE_URL); return r.json(); }
export async function c(base) { const r = await fetch(\`\${base}/y\`); return r.json(); }
export async function d() { const r = await fetch('/static'); return r.json(); }
`,
        ['a', 'b', 'c', 'd'],
      ),
    });
    const r = await run(root);
    expect(r.diagnostics.filter((d) => d.code === 'fetch.dynamic')).toHaveLength(3);
    expect(r.diagnostics.filter((d) => d.code === 'fetch.dynamic').every((d) => d.file === 'client/src/api.js')).toBe(true);
    expect(edges(r.graph, 'request').some((e) => e.endsWith('-> route:GET /static') || e.includes('route:GET /static'))).toBe(true);
    expect(ids(r.graph)).toContain('client:client/src/api.js#d');
  });
});

describe('E16 mounts', () => {
  const server = {
    'server/index.js': `import express from 'express';
import api from './api.js';
import { makeRouter } from './make.js';
const app = express();
app.use('/api', api);
app.use('/dyn', makeRouter());
export default app;
`,
    'server/api.js': `import { Router } from 'express';
import books from './books.js';
const router = Router();
router.use('/v1', books);
router.get('/health', (req, res) => res.json({ ok: true }));
export default router;
`,
    'server/books.js': `import { Router } from 'express';
const router = Router();
router.get('/:id', (req, res) => res.json({}));
router.post('/', (req, res) => res.status(201).json({}));
export default router;
`,
    'server/make.js': `import { Router } from 'express';
export function makeRouter() {
  const r = Router();
  r.get('/hidden', (req, res) => res.json({}));
  return r;
}
`,
  };

  it('E16: router in another file + nested mounts are resolved to full paths', async () => {
    const root = await tmpApp({
      ...server,
      ...clientFiles(
        "export async function getBook(id) { const r = await fetch(`/api/v1/${id}`); return r.json(); }\nexport async function health() { const r = await fetch('/api/health'); return r.json(); }\n",
        ['getBook', 'health'],
      ),
    });
    const r = await run(root);
    expect(routeIds(r.graph).sort()).toEqual(['route:GET /api/health', 'route:GET /api/v1/:id', 'route:POST /api/v1']);
    // client call with a template param matches the :id route
    expect(edges(r.graph, 'request')).toContain('client:client/src/api.js#getBook -> service:server/index.js#app');
    expect(r.graph.flows.some((f) => f.kind === 'request' && f.steps.some((s) => s.to === 'route:GET /api/v1/:id'))).toBe(true);
    expect(codes(r)).not.toContain('route.unreachable');
  });

  it('E16: mount through a function is NOT resolved and leaves a diagnostic (no node for /dyn/hidden)', async () => {
    const root = await tmpApp({ ...server, ...clientFiles("export async function health() { const r = await fetch('/api/health'); return r.json(); }\n", ['health']) });
    const r = await run(root);
    expect(routeIds(r.graph).some((i) => i.includes('hidden'))).toBe(false);
    const diag = r.diagnostics.filter((d) => (d.code === 'route.dynamic' || d.code === 'route.unreachable') && d.file?.startsWith('server/'));
    expect(diag.length).toBeGreaterThan(0);
  });
});

describe('E24 same path, different methods', () => {
  it('E24: GET/POST/PUT/DELETE on one path are 4 separate route nodes', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
app.get('/items', (req, res) => res.json([]));
app.post('/items', (req, res) => res.sendStatus(201));
app.put('/items', (req, res) => res.json({}));
app.delete('/items', (req, res) => res.sendStatus(204));
module.exports = app;
`,
      ...clientFiles(
        `export async function list() { const r = await fetch('/items'); return r.json(); }
export async function create() { const r = await fetch('/items', { method: 'POST' }); return r.json(); }
export async function update() { const r = await fetch('/items', { method: 'PUT' }); return r.json(); }
export async function remove() { await fetch('/items', { method: 'DELETE' }); }
`,
        ['list', 'create', 'update', 'remove'],
      ),
    });
    const r = await run(root);
    expect(routeIds(r.graph).sort()).toEqual(['route:DELETE /items', 'route:GET /items', 'route:POST /items', 'route:PUT /items']);
    const reqFlows = r.graph.flows.filter((f) => f.kind === 'request');
    expect(reqFlows).toHaveLength(4);
    // the fn -> route mapping goes by METHOD, not just by path
    const target = (fn: string): string[] =>
      reqFlows.flatMap((f) => f.steps.filter((s) => s.to.startsWith('route:') && f.steps.some((x) => x.from.endsWith(`#${fn}`))).map((s) => s.to));
    expect(target('create')).toEqual(['route:POST /items']);
    expect(target('remove')).toEqual(['route:DELETE /items']);
    expect(r.graph.nodes.find((n) => n.id === 'route:DELETE /items')?.meta?.statuses).toEqual([204]);
  });
});

describe('E25 aliases and renamed defaults', () => {
  it('E25: default import under another name, named import with `as`, `export { X as default }` are all linked', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
app.get('/all', (req, res) => res.json([]));
module.exports = app;
`,
      'client/src/api.js': `export async function getAll() { const r = await fetch('/all'); return r.json(); }\n`,
      'client/src/Foo.jsx': `import React from 'react';
import { getAll } from './api.js';
export default function Foo() {
  getAll();
  return <div />;
}
`,
      'client/src/List.jsx': `import React from 'react';
import { getAll as fetchAll } from './api.js';
export function List() {
  fetchAll();
  return <ul />;
}
`,
      'client/src/Bar.jsx': `import React from 'react';
import { getAll } from './api.js';
function Inner() {
  getAll();
  return <p />;
}
export { Inner as default };
`,
      'client/src/App.jsx': `import React from 'react';
import Renamed from './Foo.jsx';
import { List as L } from './List.jsx';
import Other from './Bar.jsx';
export default function App() {
  return (
    <div>
      <Renamed />
      <L />
      <Other />
    </div>
  );
}
`,
    });
    const r = await run(root);
    const render = edges(r.graph, 'render');
    expect(render).toContain('client:client/src/App.jsx#App -> client:client/src/Foo.jsx#Foo');
    expect(render).toContain('client:client/src/App.jsx#App -> client:client/src/List.jsx#List');
    expect(render.some((e) => e.startsWith('client:client/src/App.jsx#App -> client:client/src/Bar.jsx#'))).toBe(true);
    // the aliased function import (`getAll as fetchAll`) still reaches the route
    const reqFrom = edges(r.graph, 'request');
    expect(reqFrom).toContain('client:client/src/List.jsx#List -> client:client/src/api.js#getAll');
    expect(reqFrom).toContain('client:client/src/Foo.jsx#Foo -> client:client/src/api.js#getAll');
    expect(routeIds(r.graph)).toEqual(['route:GET /all']);
    expect(codes(r)).not.toContain('fetch.unmatched');
  });
});

describe('E18 file kinds, ESM and CommonJS', () => {
  it('E18: CommonJS server (require / module.exports) + .ts api + .tsx component', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const routes = require('./routes');
const app = express();
app.use('/api/items', routes);
module.exports = app;
`,
      'server/routes.js': `const { Router } = require('express');
const router = Router();
router.get('/', (req, res) => res.json([]));
router.delete('/:id', (req, res) => res.sendStatus(204));
module.exports = router;
`,
      'client/src/api.ts': `export interface Item { id: number }
export async function getItems(): Promise<Item[]> {
  const res = await fetch('/api/items');
  return (await res.json()) as Item[];
}
export async function removeItem(id: number): Promise<void> {
  await fetch(\`/api/items/\${id}\`, { method: 'DELETE' });
}
`,
      'client/src/App.tsx': `import React from 'react';
import { getItems, removeItem } from './api';
export default function App(): JSX.Element {
  void getItems();
  void removeItem(1);
  return <main />;
}
`,
    });
    const r = await run(root);
    expect(routeIds(r.graph).sort()).toEqual(['route:DELETE /api/items/:id', 'route:GET /api/items']);
    expect(ids(r.graph)).toContain('client:client/src/App.tsx#App');
    expect(ids(r.graph)).toContain('client:client/src/api.ts#getItems');
    expect(r.graph.nodes.find((n) => n.id === 'client:client/src/api.ts#getItems')?.meta?.parsesJson).toBe(true);
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(2);
    expect(r.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('E18: TypeScript ESM server (.ts) is read', async () => {
    const root = await tmpApp({
      'server/index.ts': `import express from 'express';
import routes from './routes.ts';
const app = express();
app.use('/api/t', routes);
export default app;
`,
      'server/routes.ts': `import { Router, type Request, type Response } from 'express';
const router = Router();
router.get('/', (_req: Request, res: Response) => { res.json([]); });
export default router;
`,
      ...clientFiles("export async function t() { const r = await fetch('/api/t'); return r.json(); }\n", ['t']),
    });
    const r = await run(root);
    expect(routeIds(r.graph)).toEqual(['route:GET /api/t']);
    expect(r.graph.nodes.some((n) => n.id === 'service:server/index.ts#app')).toBe(true);
  });

  it('E18: .mjs server and .cjs router are read', async () => {
    const root = await tmpApp({
      'server/index.mjs': `import express from 'express';
import { createRequire } from 'node:module';
import routes from './routes.cjs';
const app = express();
app.use('/api/m', routes);
export default app;
`,
      'server/routes.cjs': `const { Router } = require('express');
const router = Router();
router.get('/', (req, res) => res.json([]));
module.exports = router;
`,
      ...clientFiles("export async function m() { const r = await fetch('/api/m'); return r.json(); }\n", ['m']),
    });
    const r = await run(root);
    expect(routeIds(r.graph)).toEqual(['route:GET /api/m']);
  });

  it('E18: axios.<verb> calls (also split over several lines) are network calls', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const app = express();
app.get('/ax', (req, res) => res.json([]));
app.post('/ax', (req, res) => res.status(201).json({}));
module.exports = app;
`,
      ...clientFiles(
        `import axios from 'axios';
export async function g() {
  const res = await axios.get('/ax');
  return res.data;
}
export async function p(body) {
  const res = await axios
    .post(
      '/ax',
      body,
    );
  return res.data;
}
`,
        ['g', 'p'],
      ),
    });
    const r = await run(root);
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(2);
    expect(codes(r)).not.toContain('fetch.unmatched');
  });
});

describe('E4 monorepo / layouts', () => {
  const serverIndex = `const express = require('express');
const app = express();
app.get('/api/ping', (req, res) => res.json({ ok: true }));
module.exports = app;
`;
  const api = "export async function ping() { const r = await fetch('/api/ping'); return r.json(); }\n";
  const comp = (path: string): string => `import React from 'react';\nimport { ping } from '${path}';\nexport default function App() { ping(); return <main />; }\n`;

  it('E4: one package.json with both react and express', async () => {
    const root = await tmp('atlas-one-');
    await writeTree(root, {
      'package.json': JSON.stringify({ name: 'single', dependencies: { react: '1', express: '4' } }),
      'src/api.js': api,
      'src/App.jsx': comp('./api.js'),
      'server.js': serverIndex,
    });
    expect(await detectStack(root)).toMatchObject({ supported: true, frontend: 'react', backend: 'express' });
    const r = await run(root);
    expect(r.graph.project.name).toBe('single');
    expect(routeIds(r.graph)).toEqual(['route:GET /api/ping']);
    expect(r.graph.flows.some((f) => f.kind === 'request')).toBe(true);
  });

  it('E4: pnpm workspace apps/web + apps/api, root package.json without deps', async () => {
    const root = await tmp('atlas-ws-');
    await writeTree(root, {
      'package.json': JSON.stringify({ name: 'ws-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
      'apps/web/package.json': clientPkg,
      'apps/web/src/api.js': api,
      'apps/web/src/App.jsx': comp('./api.js'),
      'apps/api/package.json': serverPkg,
      'apps/api/index.js': serverIndex,
    });
    const s = await detectStack(root);
    expect(s).toMatchObject({ supported: true, frontend: 'react', backend: 'express' });
    expect(s.clientDirs).toEqual(['apps/web']);
    expect(s.serverDirs).toEqual(['apps/api']);
    const r = await run(root);
    expect(routeIds(r.graph)).toEqual(['route:GET /api/ping']);
    const mod = Object.fromEntries(r.graph.nodes.map((n) => [n.id, n.module]));
    expect(mod['client:apps/web/src/App.jsx#App']).toBe('web');
    expect(mod['service:apps/api/index.js#app']).toBe('api');
  });

  it('E4: packageManager is detected from the lock file', async () => {
    const root = await tmp('atlas-pm-');
    await writeTree(root, { 'package.json': JSON.stringify({ name: 'x' }), 'pnpm-lock.yaml': '', 'client/package.json': clientPkg, 'server/package.json': serverPkg });
    expect((await detectStack(root)).packageManager).toBe('pnpm');
    const root2 = await tmp('atlas-pm-');
    await writeTree(root2, { 'package.json': JSON.stringify({ name: 'x' }), 'yarn.lock': '' });
    expect((await detectStack(root2)).packageManager).toBe('yarn');
  });

  it('E4: package.json deeper than depth 3 is not used; node_modules is never searched', async () => {
    const root = await tmp('atlas-deep-');
    await writeTree(root, {
      'a/b/c/d/package.json': clientPkg,
      'node_modules/pkg/package.json': JSON.stringify({ dependencies: { react: '1', express: '4' } }),
    });
    const s = await detectStack(root);
    expect(s.supported).toBe(false);
  });
});

describe('E17 unsupported stacks', () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ['Next.js', { 'package.json': JSON.stringify({ dependencies: { next: '14', react: '18', express: '4' } }) }, 'stack.nextjs'],
    ['Next.js in a sub package', { 'web/package.json': JSON.stringify({ dependencies: { next: '14', react: '18' } }), 'api/package.json': serverPkg }, 'stack.nextjs'],
    ['Vue only', { 'package.json': JSON.stringify({ dependencies: { vue: '3' } }) }, 'stack.unsupported'],
    ['Fastify only', { 'package.json': JSON.stringify({ dependencies: { fastify: '5' } }) }, 'stack.unsupported'],
    ['Koa only', { 'package.json': JSON.stringify({ dependencies: { koa: '2' } }) }, 'stack.unsupported'],
    ['Nest only', { 'package.json': JSON.stringify({ dependencies: { '@nestjs/core': '10' } }) }, 'stack.unsupported'],
    ['Vue client + Express server', { 'client/package.json': JSON.stringify({ dependencies: { vue: '3' } }), 'server/package.json': serverPkg }, 'stack.unsupported'],
    ['React client + Fastify server', { 'client/package.json': clientPkg, 'server/package.json': JSON.stringify({ dependencies: { fastify: '5' } }) }, 'stack.unsupported'],
    ['React only (no server)', { 'package.json': JSON.stringify({ dependencies: { react: '18' } }) }, 'stack.unsupported'],
  ];
  for (const [name, files, code] of cases) {
    it(`E17: ${name} -> ${code}, empty graph, graph.empty`, async () => {
      const root = await tmp('atlas-unsup-');
      await writeTree(root, { ...files, 'src/index.js': "fetch('/x');\n" });
      const s = await detectStack(root);
      expect(s.supported).toBe(false);
      expect(s.reasons.map((x) => x.code)).toContain(code);
      const r = await run(root);
      expect(r.graph.nodes).toEqual([]);
      expect(r.graph.flows).toEqual([]);
      expect(codes(r)).toContain(code);
      expect(codes(r)).toContain('graph.empty');
    });
  }

  it('E17: folder with no package.json -> stack.noPackageJson + graph.empty', async () => {
    const root = await tmp('atlas-nopkg-');
    await writeTree(root, { 'index.js': 'console.log(1);\n' });
    const r = await run(root);
    expect(r.graph.nodes).toEqual([]);
    expect(codes(r)).toContain('stack.noPackageJson');
    expect(codes(r)).toContain('graph.empty');
  });

  it('E17: unsupported stack never reads source files (filesRead 0)', async () => {
    const root = await tmp('atlas-unsup-');
    await writeTree(root, { 'package.json': JSON.stringify({ dependencies: { vue: '3' } }), 'src/a.js': 'export const a = 1;\n' });
    expect((await run(root)).stats.filesRead).toBe(0);
  });
});

describe('E22 syntax errors', () => {
  it('E22: a broken file gives parse.failed (error), contributes ZERO facts, the rest is analyzed', async () => {
    const root = await tmpApp({
      'server/index.js': `import express from 'express';
import good from './good.js';
import bad from './bad.js';
const app = express();
app.use('/good', good);
app.use('/bad', bad);
export default app;
`,
      'server/good.js': `import { Router } from 'express';
const router = Router();
router.get('/', (req, res) => res.json([]));
export default router;
`,
      // a valid route BEFORE the error: the whole file must still give no facts
      'server/bad.js': `import { Router } from 'express';
const router = Router();
router.get('/before', (req, res) => res.json([]));
router.get('/after', (req, res) => {
export default router;
`,
      'client/src/Broken.jsx': `import React from 'react';
import { listGood } from './api.js';
export default function Broken() { listGood(); return <div>; }
`,
      ...clientFiles(
        "export async function listGood() { const r = await fetch('/good'); return r.json(); }\nexport async function listBad() { const r = await fetch('/bad/before'); return r.json(); }\n",
        ['listGood', 'listBad'],
      ),
    });
    const r = await run(root);
    const failed = r.diagnostics.filter((d) => d.code === 'parse.failed');
    expect(failed.map((d) => d.file).sort()).toEqual(['client/src/Broken.jsx', 'server/bad.js']);
    expect(failed.every((d) => d.severity === 'error')).toBe(true);
    expect(routeIds(r.graph)).toEqual(['route:GET /good']);
    expect(ids(r.graph).some((i) => i.includes('Broken'))).toBe(false);
    expect(codes(r)).toContain('fetch.unmatched'); // listBad has no route
  });

  it('E22: an empty file and a file with only a BOM do not crash', async () => {
    const root = await tmpApp({ 'client/src/empty.js': '', 'client/src/bom.js': '﻿export const a = 1;\n' });
    const r = await run(root);
    expect(codes(r)).not.toContain('parse.failed');
  });
});

describe('E23 zero routes / zero network calls', () => {
  it('E23: React + Express packages with no routes and no network calls -> graph.empty, nodes [], no crash', async () => {
    const root = await tmpApp({
      'client/src/App.jsx': "import React from 'react';\nexport default function App() { return <main />; }\n",
      'server/index.js': "const express = require('express');\nconst app = express();\nmodule.exports = app;\n",
    });
    const r = await run(root);
    expect(r.graph.nodes).toEqual([]);
    expect(r.graph.flows).toEqual([]);
    expect(codes(r)).toContain('graph.empty');
  });

  it('E23: no source files at all in a supported stack -> graph.empty, no crash', async () => {
    const root = await tmpApp({});
    const r = await run(root);
    expect(r.graph.nodes).toEqual([]);
    expect(codes(r)).toContain('graph.empty');
  });

  it('E23: zero network calls but the server has routes -> graph.empty appears exactly when nodes is empty (spec contradiction, see Spec gaps)', async () => {
    const root = await tmpApp({
      'client/src/App.jsx': "import React from 'react';\nexport default function App() { return <main />; }\n",
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/a', (req, res) => res.json([]));\nmodule.exports = app;\n",
    });
    const r = await run(root);
    expect(codes(r).includes('graph.empty')).toBe(r.graph.nodes.length === 0);
    expect(GraphSchema.safeParse(r.graph).success).toBe(true);
  });

  it('E23 vs M1.5: zero routes but network calls keep the client nodes (broken-start rule)', async () => {
    const root = await tmpApp({
      ...clientFiles("export async function a() { const r = await fetch('/nothing'); return r.json(); }\n", ['a']),
      'server/index.js': "const express = require('express');\nconst app = express();\nmodule.exports = app;\n",
    });
    const r = await run(root);
    // the Express app node is kept (M1.4 step 5 keeps "the Express app"), no route nodes, no request flows
    expect(ids(r.graph)).toEqual(['client:client/src/App.jsx#App', 'client:client/src/api.js#a', 'service:server/index.js#app']);
    expect(routeIds(r.graph)).toEqual([]);
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toEqual([]);
    expect(codes(r)).toContain('fetch.unmatched');
  });
});

describe('M1.2.3 db tables (raw SQL) and db.unknown', () => {
  it('M1.3: raw SQL verbs + table names create db nodes and flow labels', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const db = require('./db');
const app = express();
app.get('/u', (req, res) => res.json(db.prepare('select * from users').all()));
app.put('/u', (req, res) => { db.prepare('UPDATE users SET name = ?').run('x'); res.sendStatus(200); });
app.delete('/o', (req, res) => { db.exec('DELETE FROM orders WHERE 1'); res.sendStatus(204); });
module.exports = app;
`,
      'server/db.js': "module.exports = {};\n",
      ...clientFiles(
        `export async function u() { const r = await fetch('/u'); return r.json(); }
export async function uu() { const r = await fetch('/u', { method: 'PUT' }); return r.json(); }
export async function o() { await fetch('/o', { method: 'DELETE' }); }
`,
        ['u', 'uu', 'o'],
      ),
    });
    const r = await run(root);
    expect(ids(r.graph).filter((i) => i.startsWith('db:')).sort()).toEqual(['db:sqlite#orders', 'db:sqlite#users']);
    const labels = r.graph.flows.flatMap((f) => f.steps.filter((s) => s.to.startsWith('db:')).map((s) => `${s.from} ${s.label} ${s.to}`));
    expect(labels).toContain('route:GET /u SELECT db:sqlite#users');
    expect(labels).toContain('route:PUT /u UPDATE db:sqlite#users');
    expect(labels).toContain('route:DELETE /o DELETE db:sqlite#orders');
    expect(r.graph.nodes.find((n) => n.id === 'db:sqlite#users')).toMatchObject({ kind: 'db', tier: 4, file: 'sqlite', module: 'data' });
  });

  it('M1.3: knex / prisma import gives no table nodes and db.unknown (info) per importing file', async () => {
    const root = await tmpApp({
      'server/index.js': `const express = require('express');
const knex = require('knex');
const app = express();
app.get('/k', async (req, res) => res.json(await knex('books').select()));
module.exports = app;
`,
      'server/other.js': "import { PrismaClient } from '@prisma/client';\nexport const p = new PrismaClient();\n",
      ...clientFiles("export async function k() { const r = await fetch('/k'); return r.json(); }\n", ['k']),
    });
    const r = await run(root);
    expect(ids(r.graph).some((i) => i.startsWith('db:'))).toBe(false);
    const dbu = r.diagnostics.filter((d) => d.code === 'db.unknown');
    expect(dbu.map((d) => d.file).sort()).toEqual(['server/index.js', 'server/other.js']);
    expect(dbu.every((d) => d.severity === 'info')).toBe(true);
  });
});

describe('M1.3 matching rules', () => {
  it('M1.3: absolute URL is matched by its path only (origin ignored)', async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/books/reset', (req, res) => res.json({}));\nmodule.exports = app;\n",
      ...clientFiles("export async function reset() { const r = await fetch('http://localhost:4001/books/reset'); return r.json(); }\n", ['reset']),
    });
    const r = await run(root);
    expect(codes(r)).not.toContain('fetch.unmatched');
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(1);
  });

  it('M1.3: handler imported from a controller file (one hop) is followed so statuses are read', async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst c = require('./controller');\nconst app = express();\napp.delete('/x/:id', c.remove);\nmodule.exports = app;\n",
      'server/controller.js': "exports.remove = (req, res) => { res.sendStatus(204); };\n",
      ...clientFiles("export async function remove() { await fetch('/x/1', { method: 'DELETE' }); }\n", ['remove']),
    });
    const r = await run(root);
    expect(r.graph.nodes.find((n) => n.id === 'route:DELETE /x/:id')?.meta?.statuses).toEqual([204]);
  });

  it('M1.3: a client call with no matching route keeps its client nodes and gets fetch.unmatched, no request flow', async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/real', (req, res) => res.json({}));\nmodule.exports = app;\n",
      ...clientFiles("export async function ghost() { const r = await fetch('/ghost'); return r.json(); }\n", ['ghost']),
    });
    const r = await run(root);
    expect(codes(r)).toContain('fetch.unmatched');
    expect(ids(r.graph)).toContain('client:client/src/api.js#ghost');
    expect(r.graph.flows.filter((f) => f.kind === 'request')).toEqual([]);
  });

  it('M1.3: tsconfig paths alias is used to resolve imports', async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/al', (req, res) => res.json({}));\nmodule.exports = app;\n",
      'client/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] } } }),
      'client/src/lib/api.ts': "export async function al() { const r = await fetch('/al'); return r.json(); }\n",
      'client/src/App.tsx': "import React from 'react';\nimport { al } from '@lib/api';\nexport default function App() { void al(); return <main />; }\n",
    });
    const r = await run(root);
    expect(edges(r.graph, 'request')).toContain('client:client/src/App.tsx#App -> client:client/src/lib/api.ts#al');
  });

  it('M1.3: nodesOmitted counts components that do not lead to a network call', async () => {
    const root = await tmpApp({
      'server/index.js': "const express = require('express');\nconst app = express();\napp.get('/a', (req, res) => res.json({}));\nmodule.exports = app;\n",
      ...clientFiles("export async function a() { const r = await fetch('/a'); return r.json(); }\n", ['a']),
      'client/src/Footer.jsx': "import React from 'react';\nexport default function Footer() { return <footer />; }\n",
    });
    const r = await run(root);
    expect(ids(r.graph).some((i) => i.includes('Footer'))).toBe(false);
    expect(r.stats.nodesOmitted).toBeGreaterThanOrEqual(1);
  });
});

describe('M1.3 public API shape', () => {
  it('M1.3: analyze returns graph, sorted diagnostics (severity, file, line, code) and stats', async () => {
    const root = await tmpApp({
      'client/src/a.js': "export async function a() { await fetch(process.env.X); await fetch('/zz'); }\n",
      'client/src/App.jsx': "import React from 'react';\nimport { a } from './a.js';\nexport default function App() { a(); return <i />; }\n",
      'server/index.js': "const express = require('express');\nconst app = express();\nmodule.exports = app;\nconst oops = (;\n",
    });
    const res = await analyze({ rootDir: root, cacheDir: await tmp('atlas-cache-') });
    const rank = { error: 0, warn: 1, info: 2 } as const;
    const keys = res.diagnostics.map((d) => [rank[d.severity], d.file ?? '', d.line ?? 0, d.code] as const);
    const sorted = [...keys].sort((x, y) => x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0) || x[2] - y[2] || (x[3] < y[3] ? -1 : x[3] > y[3] ? 1 : 0));
    expect(keys).toEqual(sorted);
    expect(res.diagnostics.length).toBeGreaterThan(1);
    for (const d of res.diagnostics) {
      expect(Array.isArray(d.args)).toBe(true);
      expect(['info', 'warn', 'error']).toContain(d.severity);
    }
  });
});
