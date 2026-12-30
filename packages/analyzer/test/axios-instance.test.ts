import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GraphSchema, SCHEMA_VERSION } from '@system-atlas/schema';
import { describe, expect, it } from 'vitest';
import { cacheKey, isFileFacts } from '../src/cache.ts';
import { emptyFacts } from '../src/facts.ts';
import { ANALYZER_VERSION } from '../src/index.ts';
import { parseFile } from '../src/parse.ts';
import { cleanupTmpAfterAll, codes, fixture, run, tmp, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

async function expectedBytes(name: string): Promise<string> {
  const raw = await readFile(join(fixture(name), 'expected-graph.json'), 'utf8');
  return JSON.stringify(GraphSchema.parse(JSON.parse(raw)));
}

const server = (routes: ReadonlyArray<readonly [string, string]>): string =>
  [
    "import express from 'express';",
    'const app = express();',
    ...routes.map(([verb, path]) => `app.${verb}('${path}', (_req, res) => res.json([]));`),
  ].join('\n');

describe('U02 Axios instance', () => {
  it('AC1: matches the complete axios-services graph, including its component caller and mounted route', async () => {
    const { graph, diagnostics } = await run(fixture('axios-services'));
    expect(JSON.stringify(GraphSchema.parse(graph))).toBe(await expectedBytes('axios-services'));
    expect(diagnostics).toEqual([]);
  });

  it('§5.2: resolves local, named and namespace instances and normalizes request paths', async () => {
    const root = await tmpApp({
      'client/src/shared.js': [
        "import http from 'axios';",
        "export let named = http.create({ baseURL: 'https://fixture.invalid/api/v2/?base=1#base' });",
        'export var namespaced = http.create({ baseURL: `/api/v3/` });',
      ].join('\n'),
      'client/src/ops.js': [
        "import ax from 'axios';",
        "import { named as api } from './shared.js';",
        "import * as clients from './shared.js';",
        'const local = ax.create();',
        "const empty = ax.create({ baseURL: '' });",
        "const root = ax.create({ baseURL: '/' });",
        "export const getItem = () => api.get('items/?q=1#x');",
        'export const addItem = () => clients.namespaced.post(`/items`);',
        "export const replaceItem = (id) => api.put('/items/' + id);",
        'export const deleteItem = (id) => clients.namespaced.delete(`items/${id}`);',
        "export const patchRoot = () => local.patch('root');",
        "export const headRoot = () => empty.head('/root?probe=1');",
        "export const optionsRoot = () => root.options('/root');",
      ].join('\n'),
      'server/index.js': server([
        ['get', '/api/v2/items'],
        ['post', '/api/v3/items'],
        ['put', '/api/v2/items/:id'],
        ['delete', '/api/v3/items/:id'],
        ['patch', '/root'],
        ['head', '/root'],
        ['options', '/root'],
      ]),
    });
    const { graph, diagnostics } = await run(root);
    const links = graph.flows.map(({ name, steps }) => [
      name,
      steps.find((step) => step.label === name)?.from,
    ]);
    expect(links).toEqual([
      ['GET /api/v2/items', 'client:client/src/ops.js#getItem'],
      ['POST /api/v3/items', 'client:client/src/ops.js#addItem'],
      ['PUT /api/v2/items/:id', 'client:client/src/ops.js#replaceItem'],
      ['DELETE /api/v3/items/:id', 'client:client/src/ops.js#deleteItem'],
      ['PATCH /root', 'client:client/src/ops.js#patchRoot'],
      ['HEAD /root', 'client:client/src/ops.js#headRoot'],
      ['OPTIONS /root', 'client:client/src/ops.js#optionsRoot'],
    ]);
    expect(diagnostics).toEqual([]);
  });

  it('AC2: warns for dynamic bases and dynamic or missing URLs, while an absolute URL bypasses the dynamic base', async () => {
    const file = 'client/src/ops.js';
    const root = await tmpApp({
      [file]: [
        "import axios from 'axios';",
        'const baseURL = import.meta.env.API_URL;',
        'const dynamic = axios.create({ baseURL });',
        'const invalid = axios.create({ baseURL: 42 });',
        "const fixed = axios.create({ baseURL: '/api' });",
        "export const relative = () => dynamic.get('items');",
        "export const numericBase = () => invalid.put('/items');",
        'export const dynamicUrl = (url) => fixed.post(url);',
        'export const missingUrl = () => fixed.head();',
        "export const absolute = () => dynamic.get('https://fixture.invalid/items/?q=1#x');",
      ].join('\n'),
      'server/index.js': server([['get', '/items']]),
    });
    const { graph, diagnostics } = await run(root);
    expect(diagnostics).toEqual([
      { code: 'fetch.dynamic', severity: 'warn', file, line: 6, args: ['GET'] },
      { code: 'fetch.dynamic', severity: 'warn', file, line: 7, args: ['PUT'] },
      { code: 'fetch.dynamic', severity: 'warn', file, line: 8, args: ['POST'] },
      { code: 'fetch.dynamic', severity: 'warn', file, line: 9, args: ['HEAD'] },
    ]);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
    expect(graph.flows[0]?.steps[0]?.from).toBe('client:client/src/ops.js#absolute');
  });

  it('AC3: ignores map.get and a similarly named factory from another package', async () => {
    const root = await tmpApp({
      'client/src/ops.js': [
        "import axios from './factory.js';",
        "const fake = axios.create({ baseURL: '/' });",
        'export const cache = { get: () => new Map() };',
        "const map = new Map([['/x', 'local']]);",
        "export const lookup = () => map.get('/x');",
        "export const fakeLookup = () => fake.get('/x');",
      ].join('\n'),
      'client/src/factory.js': 'export default { create: () => new Map() };',
      'server/index.js': server([['get', '/x']]),
    });
    const result = await run(root);
    expect(result.graph.nodes).toEqual([]);
    expect(result.graph.flows).toEqual([]);
    expect(codes(result)).toEqual(['fetch.none', 'graph.empty']);
  });

  it('§5.2: uses a fixed base only when later entries cannot override it', async () => {
    const file = 'client/src/ops.js';
    const root = await tmpApp({
      [file]: [
        "import axios from 'axios';",
        'const { defaults, key } = globalThis.settings;',
        "const spreadBefore = axios.create({ ...defaults, baseURL: '/before' });",
        "const spreadAfter = axios.create({ baseURL: '/after', ...defaults });",
        "const computedBefore = axios.create({ [key]: '/other', ['baseURL']: '/computed' });",
        "const computedAfter = axios.create({ baseURL: '/after', [key]: '/other' });",
        "export const a = () => spreadBefore.get('/items');",
        "export const b = () => spreadAfter.get('/items');",
        "export const c = () => computedBefore.get('/items');",
        "export const d = () => computedAfter.get('/items');",
      ].join('\n'),
      'server/index.js': server([['get', '/before/items'], ['get', '/computed/items'], ['get', '/after/items']]),
    });
    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /before/items', 'request:GET /computed/items']);
    expect(diagnostics).toEqual([
      { code: 'fetch.dynamic', severity: 'warn', file, line: 8, args: ['GET'] },
      { code: 'fetch.dynamic', severity: 'warn', file, line: 10, args: ['GET'] },
    ]);
  });

  it('§5.2: object-literal methods also link direct fetch and Axios calls', async () => {
    const root = await tmpApp({
      'client/src/ops.js': [
        "import http from 'axios';",
        'export const svc = {',
        "  read: async () => (await fetch('/items')).json(),",
        "  add() { return http.post('/items'); },",
        "  format() { return 'items'; },",
        '};',
      ].join('\n'),
      'server/index.js': server([
        ['get', '/items'],
        ['post', '/items'],
      ]),
    });
    const { graph, diagnostics } = await run(root);
    expect(
      graph.nodes.filter((node) => node.kind === 'client').map(({ title, meta }) => [title, meta]),
    ).toEqual([
      ['svc.read()', { parsesJson: true }],
      ['svc.add()', { parsesJson: false }],
    ]);
    expect(graph.flows.map((flow) => flow.id)).toEqual([
      'request:GET /items',
      'request:POST /items',
    ]);
    expect(diagnostics).toEqual([]);
  });

  it('§5.2: a function parameter that shadows an instance is ignored', async () => {
    const root = await tmpApp({
      'client/src/ops.js': [
        "import axios from 'axios';",
        'const api = axios.create();',
        "export const real = () => api.get('/real');",
        "export const lookup = (api = new Map()) => api.get('/local');",
      ].join('\n'),
      'server/index.js': server([
        ['get', '/real'],
        ['get', '/local'],
      ]),
    });
    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /real']);
    expect(graph.nodes.map((node) => node.id)).not.toContain('client:client/src/ops.js#lookup');
    expect(diagnostics).toEqual([]);
  });

  it('§5.2: local bindings can shadow named and namespace instances or the Axios import', async () => {
    const root = await tmpApp({
      'client/src/shared.js': [
        "import axios from 'axios';",
        'export const api = axios.create();',
      ].join('\n'),
      'client/src/ops.js': [
        "import http from 'axios';",
        "import { api as named } from './shared.js';",
        "import * as clients from './shared.js';",
        'export function load() {',
        '  {',
        '    const named = new Map();',
        "    named.get('/local-named');",
        '  }',
        "  named.get('/named');",
        "  clients.api.get('/namespace');",
        "  http.get('/direct');",
        '}',
        "export const lookupNamespace = (clients = { api: new Map() }) => clients.api.get('/local-ns');",
        "export const lookupDirect = (http = new Map()) => http.get('/local-direct');",
      ].join('\n'),
      'server/index.js': server([
        ['get', '/named'],
        ['get', '/namespace'],
        ['get', '/direct'],
        ['get', '/local-named'],
        ['get', '/local-ns'],
        ['get', '/local-direct'],
      ]),
    });
    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.name)).toEqual([
      'GET /named',
      'GET /namespace',
      'GET /direct',
    ]);
    expect(diagnostics).toEqual([]);
  });

  it('§5.2: static service method and function keys match their dot-access callers', async () => {
    const root = await tmpApp({
      'client/src/App.jsx': [
        "import { svc } from './ops.js';",
        'export function App() { svc.load(); svc.save(); return <main />; }',
      ].join('\n'),
      'client/src/ops.js': [
        "import axios from 'axios';",
        'const api = axios.create();',
        'export const svc = {',
        "  'load'() { return api.get('/items'); },",
        "  ['save']: () => api.post('/items'),",
        '};',
      ].join('\n'),
      'server/index.js': server([
        ['get', '/items'],
        ['post', '/items'],
      ]),
    });
    const { graph } = await run(root);
    expect(graph.nodes.map((node) => node.id)).toEqual([
      'client:client/src/App.jsx#App',
      'client:client/src/ops.js#svc.load',
      'client:client/src/ops.js#svc.save',
      'service:server/index.js#app',
      'route:GET /items',
      'route:POST /items',
    ]);
    expect(graph.flows.map((flow) => flow.steps[0])).toEqual([
      { from: 'client:client/src/App.jsx#App', to: 'client:client/src/ops.js#svc.load', label: 'call' },
      { from: 'client:client/src/App.jsx#App', to: 'client:client/src/ops.js#svc.save', label: 'call' },
    ]);
  });

  it('§5.2: absolute HTTP(S) URLs bypass the base even with an uppercase scheme', async () => {
    const root = await tmpApp({
      'client/src/ops.js': [
        "import axios from 'axios';",
        "const api = axios.create({ baseURL: '/api' });",
        "export const get = () => api.get('HTTPS://fixture.invalid/items');",
      ].join('\n'),
      'server/index.js': server([['get', '/items']]),
    });
    const { graph, diagnostics } = await run(root);
    expect(diagnostics).toEqual([]);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
  });

  it.each(['team-chat', 'todo-clean', 'broken-start', 'unsupported-stack'])(
    'AC4: %s graph bytes equal its canonical legacy snapshot',
    async (name) => {
      const { graph } = await run(fixture(name));
      expect(JSON.stringify(GraphSchema.parse(graph))).toBe(await expectedBytes(name));
    },
  );

  it('AC5: bypasses a v3 parse cache entry and reuses the fresh instance facts on a warm run', async () => {
    const api =
      "import axios from 'axios';\nconst client = axios.create();\nexport const send = () => client.post('/items');\n";
    const root = await tmpApp({
      'client/src/api.js': api,
      'server/index.js': server([['post', '/items']]),
    });
    const cacheDir = await tmp('atlas-u02-cache-');
    const key = (version: string): string =>
      createHash('sha256').update(api).update(`\0${version}\0${SCHEMA_VERSION}`).digest('hex') +
      '.json';
    const stale = JSON.stringify(emptyFacts());
    expect(isFileFacts(JSON.parse(stale))).toBe(true);
    await writeFile(join(cacheDir, key('3')), stale);

    // U03 will increment this again. The v3 entry must remain cold on later versions too.
    expect(Number(ANALYZER_VERSION)).toBeGreaterThanOrEqual(4);
    const cold = await run(root, { cacheDir });
    expect(cold.stats.cacheHits).toBe(0);
    expect(cold.graph.flows.map((flow) => flow.id)).toEqual(['request:POST /items']);
    expect(cold.diagnostics).toEqual([]);
    expect(await readdir(cacheDir)).toContain(key(ANALYZER_VERSION));
    expect(await readFile(join(cacheDir, key('3')), 'utf8')).toBe(stale);
    const warm = await run(root, { cacheDir });
    expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
    expect(warm.graph).toEqual(cold.graph);
    expect(warm.diagnostics).toEqual(cold.diagnostics);

    // The same payload masks the request when stored under the active key.
    await writeFile(join(cacheDir, key(ANALYZER_VERSION)), stale);
    const currentKey = await run(root, { cacheDir });
    expect(currentKey.stats.cacheHits).toBe(cold.stats.filesRead);
    expect(currentKey.graph.flows).toEqual([]);
    expect(codes(currentKey)).toEqual(['fetch.none', 'graph.empty']);
  });

  it.each(['function origins', 'CommonJS member facts'])(
    'AC5: reparses current-key entries from before %s were recorded',
    async (legacyField) => {
      const file = 'client/src/api.js';
      const api = "export const svc = { read() { return fetch('/items'); } };\n";
      const root = await tmpApp({ [file]: api, 'server/index.js': server([['get', '/items']]) });
      const cacheDir = await tmp('atlas-u02-cache-');
      const entry = join(cacheDir, `${cacheKey(Buffer.from(api))}.json`);
      const fresh = parseFile(api, file);
      expect(isFileFacts(fresh)).toBe(true);
      const { commonJsMembers, ...beforeMembers } = fresh;
      const { kind, ...legacyFn } = fresh.fns['svc.read']!;
      expect(commonJsMembers).toEqual({});
      expect(kind).toBe('object-literal-method');
      const legacy =
        legacyField === 'function origins' ? { ...fresh, fns: { 'svc.read': legacyFn } } : beforeMembers;
      expect(isFileFacts(legacy)).toBe(false);
      await writeFile(entry, JSON.stringify(legacy));

      const cold = await run(root, { cacheDir });
      expect(cold.stats.cacheHits).toBe(0);
      expect(cold.graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
      expect(cold.diagnostics).toEqual([]);
      expect(JSON.parse(await readFile(entry, 'utf8'))).toEqual(fresh);
      const warm = await run(root, { cacheDir });
      expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
      expect(warm.graph).toEqual(cold.graph);
    },
  );

  it('AC5: reparses draft v4 facts that retain an overwritten service method', async () => {
    const file = 'client/src/api.js';
    const original = "export const svc = { read() { return fetch('/items'); }";
    const api = `${original}, read: false };\n`;
    const root = await tmpApp({
      [file]: api,
      'server/index.js': server([['get', '/items']]),
    });
    const cacheDir = await tmp('atlas-u02-cache-');
    const { formatRevision, ...draft } = parseFile(`${original} };\n`, file);
    const legacy = { ...draft, objectLiteralMethodsChecked: true };
    expect(isFileFacts(legacy)).toBe(false);
    expect(isFileFacts({ ...legacy, formatRevision })).toBe(true);
    expect(draft.fns['svc.read']?.kind).toBe('object-literal-method');
    const entry = join(cacheDir, `${cacheKey(Buffer.from(api))}.json`);
    await writeFile(entry, JSON.stringify(legacy));

    const cold = await run(root, { cacheDir });
    expect(cold.stats.cacheHits).toBe(0);
    expect(cold.graph.nodes).toEqual([]);
    expect(cold.graph.flows).toEqual([]);
    expect(codes(cold)).toEqual(['fetch.none', 'graph.empty']);
    expect(JSON.parse(await readFile(entry, 'utf8'))).toEqual(parseFile(api, file));

    const warm = await run(root, { cacheDir });
    expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
    expect(warm.graph).toEqual(cold.graph);
    expect(warm.diagnostics).toEqual(cold.diagnostics);
  });

  it('AC5: invalidates revision 5 facts that retain a method overwritten by a literal spread', async () => {
    const file = 'client/src/api.js';
    const original = "export const svc = { read() { return fetch('/items'); }";
    const source = `${original}, ...{ read: false } };\n`;
    const root = await tmpApp({ [file]: source, 'server/index.js': server([['get', '/items']]) });
    const cacheDir = await tmp('atlas-u02-cache-');
    const entry = join(cacheDir, `${cacheKey(Buffer.from(source))}.json`);
    const stale = { ...parseFile(`${original} };\n`, file), formatRevision: 5 };
    expect(stale.fns['svc.read']?.kind).toBe('object-literal-method');
    expect(isFileFacts(stale)).toBe(false);
    await writeFile(entry, JSON.stringify(stale));

    const cold = await run(root, { cacheDir });
    expect(cold.stats.cacheHits).toBe(0);
    expect(cold.graph.nodes).toEqual([]);
    expect(cold.graph.flows).toEqual([]);
    expect(codes(cold)).toEqual(['fetch.none', 'graph.empty']);
    expect(JSON.parse(await readFile(entry, 'utf8'))).toEqual(parseFile(source, file));

    const warm = await run(root, { cacheDir });
    expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
    expect(warm.graph).toEqual(cold.graph);
    expect(warm.diagnostics).toEqual(cold.diagnostics);
  });

  it.each([1, 2, 4])('AC5: reparses service facts from revision %i stored under the active key', async (formatRevision) => {
    const file = 'client/src/service.cjs';
    const service =
      "const svc = { load() { return fetch('/original'); } };\n" +
      "const replacement = () => fetch('/replacement');\n" +
      'module.exports = svc;\n';
    const source = `${service}exports = module /* current */ . exports;\nexports.load = replacement;\n`;
    const caller = 'client/src/App.jsx';
    const root = await tmpApp({
      [caller]: "import svc from './service.cjs'; export function App() { svc.load(); return <main />; }",
      [file]: source,
      'server/index.js': server([['get', '/original'], ['get', '/replacement']]),
    });
    const cacheDir = await tmp('atlas-u02-cache-');
    const entry = join(cacheDir, `${cacheKey(Buffer.from(source))}.json`);
    const stale = { ...parseFile(service, file), formatRevision };
    expect(isFileFacts(stale)).toBe(false);
    await writeFile(entry, JSON.stringify(stale));

    const cold = await run(root, { cacheDir });
    expect(cold.stats.cacheHits).toBe(0);
    expect(cold.diagnostics).toEqual([]);
    const calls = (flowId: string) =>
      cold.graph.flows.find((flow) => flow.id === flowId)?.steps.filter((step) => step.label === 'call');
    expect(calls('request:GET /original')).toEqual([]);
    expect(calls('request:GET /replacement')).toEqual([
      { from: `client:${caller}#App`, to: `client:${file}#replacement`, label: 'call' },
    ]);
    expect(JSON.parse(await readFile(entry, 'utf8'))).toEqual(parseFile(source, file));

    const warm = await run(root, { cacheDir });
    expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
    expect(warm.graph).toEqual(cold.graph);
    expect(warm.diagnostics).toEqual(cold.diagnostics);
  });
});
