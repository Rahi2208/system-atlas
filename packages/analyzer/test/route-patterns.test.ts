import { expect, it } from 'vitest';
import { cleanupTmpAfterAll, run, tmp, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

const serverFile = 'server/index.js';
const expressApp = "import express from 'express';\nconst app = express();\n";

it('links top-level Express route chains with the statement line and each method’s handlers', async () => {
  const root = await tmpApp({
    'client/src/api.js': "export const read = () => fetch('/api/items');",
    [serverFile]: expressApp + [
      'const router = express.Router();',
      "app.use('/api', router);",
      "router.route('/items')",
      '  .get((_req, res) => res.status(200).json([]))',
      '  .post((_req, res) => res.status(201).json({}));',
    ].join('\n'),
  });

  const { graph, diagnostics } = await run(root);
  expect(graph.nodes.filter((node) => node.id.startsWith('route:')).map(({ id, file, meta }) => ({
    id, file, meta,
  }))).toEqual([
    { id: 'route:GET /api/items', file: 'server/index.js:5', meta: { statuses: [200] } },
    { id: 'route:POST /api/items', file: 'server/index.js:5', meta: { statuses: [201] } },
  ]);
  expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /api/items']);
  expect(diagnostics).toEqual([]);
});

it('matches ALL alongside verb-specific routes using path score and source order', async () => {
  const root = await tmpApp({
    'client/src/api.js': [
      "export const exact = () => fetch('/items/fixed');",
      "export const tied = () => fetch('/ties/fixed');",
      "export const chain = () => fetch('/chain');",
      "export const dynamic = (id) => fetch(`/${id}/dynamic`);",
    ].join('\n'),
    [serverFile]: expressApp + [
      'const handler = (_req, res) => res.json([]);',
      "app.get('/items/:id', handler);",
      "app.all('/items/fixed', handler);",
      "app.all('/ties/fixed', handler);",
      "app.get('/ties/fixed', handler);",
      "app.route('/chain').all(handler);",
      "app.all('/first/dynamic', handler);",
    ].join('\n'),
  });

  const { graph, diagnostics } = await run(root);
  expect(graph.nodes).toContainEqual(expect.objectContaining({
    id: 'route:ALL /items/fixed', title: 'ALL /items/fixed',
  }));
  expect(graph.flows.map((flow) => flow.id)).toEqual([
    'request:ALL /items/fixed',
    'request:ALL /ties/fixed',
    'request:ALL /chain',
    'request:ALL /first/dynamic',
  ]);
  expect(diagnostics).toEqual([]);
});

it('warns once per server line for nested routes and skips Axios, parameter defaults and client files', async () => {
  const root = await tmpApp({
    'client/src/api.js': "export function setup(x) { x.get('/client-only', handler); }",
    [serverFile]: expressApp + [
      "import http from 'axios';",
      "const cjsHttp = require('axios');",
      'const handler = (_req, res) => res.json([]);',
      "function setup(value = app.get('/default', handler)) {",
      "  app.get('/inside', handler); app.post('/same-line', handler);",
      "  http.get('/remote', {}); cjsHttp.get('/remote', {});",
      "  app.get('/no-handler');",
      "  app.all(`/any`, handler);",
      '}',
      "const setupArrow = () => app.put('/arrow', handler);",
      "const setupObject = { install() { app.patch('/method', handler); } };",
    ].join('\n'),
  });

  const cacheDir = await tmp();
  const { graph, diagnostics, stats } = await run(root, { cacheDir });
  expect(diagnostics.filter((diagnostic) => diagnostic.code === 'route.unfollowed')).toEqual(
    [[7, 'GET', '/inside'], [10, 'ALL', '/any'], [12, 'PUT', '/arrow'], [13, 'PATCH', '/method']]
      .map(([line, method, path]) => ({
        code: 'route.unfollowed', severity: 'warn', file: serverFile, line, args: [method, path],
      })),
  );
  expect(graph.nodes.some((node) => node.id.startsWith('route:'))).toBe(false);
  expect(stats.nodesOmitted).toBe(0);
  const cached = await run(root, { cacheDir });
  expect(cached.stats.cacheHits).toBe(stats.filesRead);
  expect(cached.diagnostics).toEqual(diagnostics);
});
