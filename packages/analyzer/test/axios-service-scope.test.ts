import { describe, expect, it } from 'vitest';
import { cleanupTmpAfterAll, run, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

const server = [
  "import express from 'express';",
  'const app = express();',
  "app.get('/items', (_req, res) => res.json([]));",
  "app.get('/inline', (_req, res) => res.json([]));",
  "app.get('/embedded', (_req, res) => res.json([]));",
].join('\n');

describe('U02 service scope', () => {
  it.each(['local', 'imported'])('resolves %s services through the actual receiver binding', async (scope) => {
    const service = [
      "import axios from 'axios';",
      'const api = axios.create();',
      "export const svc = { load() { return api.get('/items'); } };",
    ].join('\n');
    const appFile = 'client/src/App.jsx';
    const serviceFile = scope === 'local' ? appFile : 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        scope === 'local' ? service : "import { svc } from './service.js';",
        'export function Real() { svc.load(); return <main />; }',
        'export function ParameterShadow(svc) { svc.load(); return <main />; }',
        'export function BlockShadow() {',
        '  { const svc = { load() {} }; svc.load(); }',
        '  return <main />;',
        '}',
      ].join('\n'),
      ...(scope === 'imported' ? { [serviceFile]: service } : {}),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const serviceId = `client:${serviceFile}#svc.load`;
    expect(graph.nodes).toContainEqual(expect.objectContaining({ id: serviceId, title: 'svc.load()' }));
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
    expect(graph.flows[0]?.steps.filter((step) => step.label === 'call')).toEqual([
      { from: `client:${appFile}#Real`, to: serviceId, label: 'call' },
    ]);
    expect(diagnostics).toEqual([]);
  });

  it('attributes default-imported service calls to the object method when a named export shares its name', async () => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        "import svc from './service.js';",
        'export function App() { svc.load(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        "import axios from 'axios';",
        'const api = axios.create();',
        "const svc = { load() { return api.get('/items'); } };",
        'export default svc;',
        "export function load() { return api.get('/inline'); }",
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const callsByFlow = Object.fromEntries(
      graph.flows.map((flow) => [flow.id, flow.steps.filter((step) => step.label === 'call')]),
    );
    expect(callsByFlow).toEqual({
      'request:GET /inline': [],
      'request:GET /items': [{ from: `client:${appFile}#App`, to: `client:${serviceFile}#svc.load`, label: 'call' }],
    });
    expect(diagnostics).toEqual([]);
  });

  it('keeps the legacy client scope for CommonJS member assignments', async () => {
    const root = await tmpApp({
      'client/src/App.jsx': [
        "const api = require('./service.js');",
        'export function App() { api.read(); api.inline(); api.embedded(); return <main />; }',
      ].join('\n'),
      'client/src/service.js': [
        "const read = () => fetch('/items');",
        "module.exports = { read, embedded: () => fetch('/embedded') };",
        "module.exports.inline = () => fetch('/inline');",
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    expect(graph.nodes.filter((node) => node.kind === 'client').map((node) => node.id)).toEqual([
      'client:client/src/App.jsx#App',
      'client:client/src/service.js#read',
    ]);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
    expect(graph.flows[0]?.steps[0]).toEqual({
      from: 'client:client/src/App.jsx#App',
      to: 'client:client/src/service.js#read',
      label: 'call',
    });
    expect(diagnostics).toEqual([]);
  });

  it('keeps named and namespace callers when the default object has no such member', async () => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        "import svc, { load } from './service.js';",
        "import * as services from './service.js';",
        "const required = require('./service.js');",
        'export function DefaultCaller() { svc.load(); return <main />; }',
        'export function NamedCaller() { load(); return <main />; }',
        'export function NamespaceCaller() { services.load(); return <main />; }',
        'export function RequireCaller() { required.load(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        'const svc = {};',
        'export { svc as default };',
        "export function load() { return fetch('/items'); }",
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /items']);
    expect(graph.flows[0]?.steps.filter((step) => step.label === 'call')).toEqual(
      ['NamedCaller', 'NamespaceCaller', 'RequireCaller'].map((caller) => ({
        from: `client:${appFile}#${caller}`,
        to: `client:${serviceFile}#load`,
        label: 'call',
      })),
    );
    expect(diagnostics).toEqual([]);
  });

  it('resolves CommonJS members through a default import', async () => {
    const root = await tmpApp({
      'client/src/App.jsx': [
        "import svc from './service.cjs';",
        'export function App() { svc.read(); svc.write(); return <main />; }',
      ].join('\n'),
      'client/src/service.cjs': [
        "const read = () => fetch('/items');",
        "const write = () => fetch('/inline');",
        'module.exports = { read };',
        'module.exports.write = write;',
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => [flow.id, flow.steps[0]])).toEqual(
      [
        ['/items', 'read'],
        ['/inline', 'write'],
      ].map(([path, fn]) => [
        `request:GET ${path}`,
        { from: 'client:client/src/App.jsx#App', to: `client:client/src/service.cjs#${fn}`, label: 'call' },
      ]),
    );
    expect(diagnostics).toEqual([]);
  });

  it.each([
    {
      order: 'member before replacement',
      assignments: ['module.exports.load = load;', 'module.exports = svc;'],
      path: '/items',
      fn: 'svc.load',
    },
    {
      order: 'member after replacement',
      assignments: ['module.exports = svc;', 'module.exports.load = load;'],
      path: '/inline',
      fn: 'load',
    },
    {
      order: 'detached exports alias after replacement',
      assignments: ['module.exports = svc;', 'exports.load = load;'],
      path: '/items',
      fn: 'svc.load',
    },
    {
      order: 'exports alias reattached to the replacement',
      assignments: ['module.exports = svc;', 'exports = module.exports;', 'exports.load = load;'],
      path: '/inline',
      fn: 'load',
    },
    {
      order: 'whitespace and a comment on the reattachment target',
      assignments: ['module.exports = svc;', 'exports = module /* current */ . exports;', 'exports.load = load;'],
      path: '/inline',
      fn: 'load',
    },
    {
      order: 'whitespace and a comment on the replacement target',
      assignments: ['module.exports.load = load;', 'module /* replace */ . exports = svc;'],
      path: '/items',
      fn: 'svc.load',
    },
    {
      order: 'whitespace and comments on a direct member assignment',
      assignments: ['module.exports = svc;', 'module /* current */ . exports /* member */ . load = load;'],
      path: '/inline',
      fn: 'load',
    },
    {
      order: 'whitespace and a comment on an alias member assignment',
      assignments: ['module.exports = svc;', 'exports = module.exports;', 'exports /* alias */ . load = load;'],
      path: '/inline',
      fn: 'load',
    },
    {
      order: 'exports alias reassigned to another value after reattachment',
      assignments: ['module.exports = svc;', 'exports = module.exports;', 'exports = {};', 'exports.load = load;'],
      path: '/items',
      fn: 'svc.load',
    },
    {
      order: 'a resolvable last property in an object literal',
      assignments: ["module.exports = { ['load']: null, 'load': load };"],
      path: '/inline',
      fn: 'load',
    },
  ])('resolves the active CommonJS member with $order', async ({ assignments, path, fn }) => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.cjs';
    const root = await tmpApp({
      [appFile]: [
        "import svc from './service.cjs';",
        'export function App() { svc.load(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        "const svc = { load() { return fetch('/items'); } };",
        "const load = () => fetch('/inline');",
        ...assignments,
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const calls = graph.flows.flatMap((flow) => flow.steps
      .filter((step) => step.label === 'call')
      .map((step) => [flow.id, step]));
    expect(calls).toEqual([
      [`request:GET ${path}`, { from: `client:${appFile}#App`, to: `client:${serviceFile}#${fn}`, label: 'call' }],
    ]);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    {
      overwrite: 'a direct member assignment',
      assignments: ['module.exports = svc;', 'module.exports.load = null;'],
    },
    {
      overwrite: 'an active alias member assignment',
      assignments: ['module.exports = svc;', 'exports = module.exports;', 'exports.load = false;'],
    },
    {
      overwrite: 'a direct assignment with a literal member key',
      assignments: ['module.exports = svc;', "module.exports['load'] = null;"],
    },
    {
      overwrite: 'an active alias assignment with a literal member key',
      assignments: ['module.exports = svc;', 'exports = module.exports;', "exports['load'] = false;"],
    },
    {
      overwrite: 'a later assignment to an explicitly exported member',
      assignments: ['module.exports = svc;', 'module.exports.load = load;', 'module.exports.load = {};'],
    },
    {
      overwrite: 'the last static property in an object literal',
      assignments: ["module.exports = { load, ['load']: null };"],
    },
    {
      overwrite: 'an assignment to the default member of an exported function',
      assignments: ['module.exports = load;', 'module.exports.default = null;'],
      member: 'default',
    },
  ])('drops CommonJS caller edges after $overwrite overwrites the member', async ({ assignments, member = 'load' }) => {
    const root = await tmpApp({
      'client/src/App.jsx': [
        "import svc from './service.cjs';",
        "const required = require('./service.cjs');",
        `export function DefaultCaller() { svc.${member}(); return <main />; }`,
        `export function RequireCaller() { required.${member}(); return <main />; }`,
      ].join('\n'),
      'client/src/service.cjs': [
        "const svc = { load() { return fetch('/items'); } };",
        "const load = () => fetch('/inline');",
        ...assignments,
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.id).sort()).toEqual(['request:GET /inline', 'request:GET /items']);
    expect(graph.flows.flatMap((flow) => flow.steps.filter((step) => step.label === 'call'))).toEqual([]);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    { state: 'missing', assignment: '', memberCallers: [] },
    { state: 'overwritten with null', assignment: 'module.exports.default = null;', memberCallers: [] },
    { state: 'explicit', assignment: "module.exports['default'] = replacement;", memberCallers: ['Dot', 'Bracket'] },
  ])('distinguishes the main export from the default member when it is $state', async ({ assignment, memberCallers }) => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.cjs';
    const root = await tmpApp({
      [appFile]: [
        "import esm from './service.cjs';",
        "const bare = require('./service.cjs');",
        "const dot = require('./service.cjs').default;",
        "const bracket = require('./service.cjs')['default'];",
        'export function Esm() { esm(); return <main />; }',
        'export function Bare() { bare(); return <main />; }',
        'export function Dot() { dot(); return <main />; }',
        'export function Bracket() { bracket(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        "const read = () => fetch('/items');",
        "const replacement = () => fetch('/inline');",
        'module.exports = read;',
        assignment,
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const calls = Object.fromEntries(
      graph.flows.map((flow) => [flow.id, flow.steps.filter((step) => step.label === 'call')]),
    );
    const edge = (caller: string, callee: string) => ({
      from: `client:${appFile}#${caller}`,
      to: `client:${serviceFile}#${callee}`,
      label: 'call',
    });
    expect(calls).toEqual({
      'request:GET /items': [edge('Esm', 'read'), edge('Bare', 'read')],
      'request:GET /inline': memberCallers.map((caller) => edge(caller, 'replacement')),
    });
    expect(diagnostics).toEqual([]);
  });

  it('uses only the last definition of each static object property', async () => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        "import { svc } from './service.js';",
        'export function Overwritten() { svc.load(); return <main />; }',
        'export function Retained() { svc.save(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        'export const svc = {',
        "  load() { return fetch('/items'); },",
        "  'load': false,",
        "  save: () => fetch('/inline'),",
        "  ['save']() { return fetch('/embedded'); },",
        '};',
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const serviceId = `client:${serviceFile}#svc.save`;
    expect(graph.nodes.filter((node) => node.kind === 'client').map((node) => node.id)).toEqual([
      `client:${appFile}#Retained`,
      serviceId,
    ]);
    expect(graph.flows.map((flow) => flow.id)).toEqual(['request:GET /embedded']);
    expect(graph.flows[0]?.steps.filter((step) => step.label === 'call')).toEqual([
      { from: `client:${appFile}#Retained`, to: serviceId, label: 'call' },
    ]);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    "...{ load: false, list: () => api.get('/inline') }",
    "...({ ...{ ['load']: false }, ...{ list() { return api.get('/inline'); } } })",
  ])('uses the effective service methods after a static spread (%s)', async (spread) => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        "import { svc } from './service.js';",
        'export function Overwritten() { svc.load(); return <main />; }',
        'export function FromSpread() { svc.list(); return <main />; }',
        'export function AfterSpread() { svc.save(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        "import axios from 'axios';",
        'const api = axios.create();',
        'export const svc = {',
        "  load() { return api.get('/items'); },",
        `  ${spread},`,
        "  ...{ save() { return api.get('/items'); } },",
        "  save() { return api.get('/embedded'); },",
        '};',
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const listId = `client:${serviceFile}#svc.list`;
    const saveId = `client:${serviceFile}#svc.save`;
    expect(graph.nodes.filter((node) => node.kind === 'client').map((node) => node.id)).toEqual([
      `client:${appFile}#FromSpread`,
      `client:${appFile}#AfterSpread`,
      listId,
      saveId,
    ]);
    expect(graph.flows.map((flow) => [flow.id, flow.steps.filter((step) => step.label === 'call')])).toEqual([
      ['request:GET /inline', [{ from: `client:${appFile}#FromSpread`, to: listId, label: 'call' }]],
      ['request:GET /embedded', [{ from: `client:${appFile}#AfterSpread`, to: saveId, label: 'call' }]],
    ]);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    ['__proto__: null', true],
    ["'__proto__': null", true],
    ["...{ __proto__: null }", true],
    ["['__proto__']: false", false],
  ])('resolves own service methods with %s', async (property, retained) => {
    const appFile = 'client/src/App.jsx';
    const serviceFile = 'client/src/service.js';
    const root = await tmpApp({
      [appFile]: [
        "import { svc } from './service.js';",
        'export function Caller() { svc.__proto__(); return <main />; }',
      ].join('\n'),
      [serviceFile]: [
        "import axios from 'axios';",
        'const api = axios.create();',
        'export const svc = {',
        "  __proto__() { return api.get('/items'); },",
        `  ${property},`,
        '};',
      ].join('\n'),
      'server/index.js': server,
    });

    const { graph, diagnostics } = await run(root);
    const callerId = `client:${appFile}#Caller`;
    const serviceId = `client:${serviceFile}#svc.__proto__`;
    expect(graph.nodes.filter((node) => node.kind === 'client').map((node) => node.id))
      .toEqual(retained ? [callerId, serviceId] : []);
    expect(graph.flows.map((flow) => [flow.id, flow.steps.filter((step) => step.label === 'call')]))
      .toEqual(retained ? [['request:GET /items', [{ from: callerId, to: serviceId, label: 'call' }]]] : []);
    expect(diagnostics).toEqual(retained ? [] : [
      { code: 'fetch.none', severity: 'warn', args: [3, 1] },
      { code: 'graph.empty', severity: 'info', args: [] },
    ]);
  });

  it('normalizes uppercase HTTP schemes for Axios instance bases and calls only', async () => {
    const file = 'client/src/service.js';
    const root = await tmpApp({
      [file]: [
        "import axios from 'axios';",
        "const api = axios.create({ baseURL: 'HTTPS://fixture.invalid/embedded?base=1' });",
        "export const getRelative = () => api.get('items');",
        "export const getAbsolute = () => api.get('HTTP://fixture.invalid/inline');",
        "export const getWithFetch = () => fetch('HTTPS://fixture.invalid/inline');",
        "export const getWithAxios = () => axios.get('HTTP://fixture.invalid/inline');",
      ].join('\n'),
      'server/index.js': `${server}\napp.get('/embedded/items', (_req, res) => res.json([]));`,
    });

    const { graph, diagnostics } = await run(root);
    expect(graph.flows.map((flow) => flow.id).sort()).toEqual(['request:GET /embedded/items', 'request:GET /inline']);
    expect(diagnostics).toEqual([
      { code: 'fetch.dynamic', severity: 'warn', file, line: 5, args: ['GET'] },
      { code: 'fetch.dynamic', severity: 'warn', file, line: 6, args: ['GET'] },
    ]);
  });
});
