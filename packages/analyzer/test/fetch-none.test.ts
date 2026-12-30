import { expect, it } from 'vitest';
import { cleanupTmpAfterAll, run, tmp, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

const app = "import express from 'express';\nconst app = express();";
const handler = '(_req, res) => res.json([])';

it('counts server route facts and distinct client files importing Axios', async () => {
  const root = await tmpApp({
    'server/index.js': [
      app,
      "import axios from 'axios';",
      `app.route('/items').get(${handler}).post(${handler});`,
      `app.all('/other', ${handler});`,
      `function install() { app.get('/nested', ${handler}); }`,
    ].join('\n'),
    'client/src/api.js': "import axios, { Axios } from 'axios'; export const list = () => axios({ url: '/items' });",
    'client/src/raw.js': "const http = require('axios'); export const load = () => http({ url: '/other' });",
    'client/src/not-server.js': app + `\napp.get('/client-only', ${handler});`,
  });

  const { graph, diagnostics } = await run(root);
  expect(graph.nodes).toEqual([]);
  expect(graph.flows).toEqual([]);
  expect(diagnostics).toContainEqual({ code: 'fetch.none', severity: 'warn', args: [3, 2] });
  expect(diagnostics).toContainEqual({ code: 'graph.empty', severity: 'info', args: [] });
});

it.each([
  ['server route only', `\napp.get('/items', ${handler});`, '', [1, 0]],
  ['client Axios only', '', "import axios from 'axios';", [0, 1]],
  ['Axios imported without bindings', '', "import 'axios';", [0, 1]],
  ['Axios imported with an empty import list', '', "import {} from 'axios';", [0, 1]],
  ['Axios imported as types only', '', "import type { Axios } from 'axios';", null],
  ['Axios imported on the server only', "\nimport 'axios';", '', null],
  ['neither', '', '', null],
])('handles an empty supported graph with %s', async (_name, server, client, counts) => {
  const root = await tmpApp({ 'server/index.js': app + server, 'client/src/api.ts': client });
  const cacheDir = await tmp();
  const { diagnostics, stats } = await run(root, { cacheDir });
  expect(diagnostics).toEqual([
    ...(counts ? [{ code: 'fetch.none', severity: 'warn', args: counts }] : []),
    { code: 'graph.empty', severity: 'info', args: [] },
  ]);
  const warm = await run(root, { cacheDir });
  expect(warm.stats.cacheHits).toBe(stats.filesRead);
  expect(warm.diagnostics).toEqual(diagnostics);
});

it('keeps dynamic client requests distinct from an absence of network calls', async () => {
  const root = await tmpApp({
    'server/index.js': app + `\napp.get('/items', ${handler});`,
    'client/src/api.js': "import axios from 'axios'; export const load = (url) => axios.get(url);",
  });

  const { diagnostics } = await run(root);
  expect(diagnostics).toEqual([
    { code: 'fetch.dynamic', severity: 'warn', file: 'client/src/api.js', line: 1, args: ['GET'] },
  ]);
});
