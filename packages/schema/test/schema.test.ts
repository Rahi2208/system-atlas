import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DiagnosticSchema,
  FindingSchema,
  GraphSchema,
  NODE_KINDS,
  NodeSchema,
  SCHEMA_VERSION,
  clientId,
  routeId,
  serviceId,
  tableId,
} from '../src/index.ts';

const fixturesDir = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
const readExpected = (name: string): unknown =>
  JSON.parse(readFileSync(`${fixturesDir}${name}/expected-graph.json`, 'utf8'));

const sampleGraph = () => ({
  schemaVersion: 1,
  project: { name: 'demo', stack: { frontend: 'react', backend: 'express' } },
  nodes: [
    {
      id: 'client:client/src/api.js#getMessages',
      title: 'getMessages()',
      file: 'client/src/api.js:1',
      kind: 'client',
      tier: 0,
      order: 0,
      module: 'client',
      meta: { parsesJson: true },
    },
    {
      id: 'route:GET /api/messages',
      title: 'GET /api/messages',
      file: 'server/routes.js:6',
      kind: 'service',
      tier: 2,
      order: 0,
      meta: { statuses: [200] },
    },
  ],
  flows: [
    {
      id: 'request:GET /api/messages',
      kind: 'request',
      name: 'GET /api/messages',
      steps: [{ from: 'a', to: 'b', label: 'call', response: true }],
    },
  ],
});

// M4.1: the Finding shape changed (spec "Schema"): message is {code,args}, plus nodeId/routeNodeId/flowId/evidence/candidates/ignored.
const sampleFinding = () => ({
  id: 'no-json-on-204:client:client/src/api.js#deleteMessage:route:DELETE /api/messages/:id',
  rule: 'no-json-on-204',
  category: 'bug',
  severity: 'high',
  confidence: 'high',
  source: 'rec',
  file: 'client/src/api.js',
  line: 18,
  nodeId: 'client:client/src/api.js#deleteMessage',
  routeNodeId: 'route:DELETE /api/messages/:id',
  flowId: 'request:DELETE /api/messages/:id',
  link: 'trace',
  message: { code: 'rule.noJson204', args: ['DELETE /api/messages/:id', 'client/src/api.js:18'] },
  evidence: [{ kind: 'graph', ref: 'route:DELETE /api/messages/:id' }],
  fixable: true,
  candidates: [],
  ignored: false,
});

describe('M1.7 schema: valid sample passes', () => {
  it('schema: SCHEMA_VERSION is 1', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });

  it('schema: valid Graph sample passes', () => {
    expect(GraphSchema.safeParse(sampleGraph()).success).toBe(true);
  });

  it('schema: valid Finding and Diagnostic samples pass', () => {
    expect(FindingSchema.safeParse(sampleFinding()).success).toBe(true);
    expect(
      DiagnosticSchema.safeParse({ code: 'parse.failed', severity: 'error', file: 'a.js', line: 3, args: ['TS1005'] }).success,
    ).toBe(true);
    expect(DiagnosticSchema.safeParse({ code: 'graph.empty', severity: 'warn', args: [] }).success).toBe(true);
  });

  it('schema: every NodeKind from the spec is accepted, a made-up kind is not', () => {
    expect([...NODE_KINDS]).toEqual([
      'client', 'mobile', 'gateway', 'service', 'worker', 'queue', 'db', 'cache', 'storage', 'search', 'external',
    ]);
    const node = sampleGraph().nodes[0];
    for (const kind of NODE_KINDS) expect(NodeSchema.safeParse({ ...node, kind }).success).toBe(true);
    expect(NodeSchema.safeParse({ ...node, kind: 'lambda' }).success).toBe(false);
  });

  it('schema: all four expected-graph.json files are valid Graphs (M1.4, M1.5)', () => {
    for (const name of ['team-chat', 'todo-clean', 'broken-start', 'unsupported-stack']) {
      const parsed = GraphSchema.safeParse(readExpected(name));
      expect(parsed.success, name).toBe(true);
    }
  });
});

describe('M1.7 schema: each invalid field fails', () => {
  const graphBreakers: Array<[string, (g: ReturnType<typeof sampleGraph>) => void]> = [
    ['schemaVersion wrong number', (g) => ((g as { schemaVersion: number }).schemaVersion = 2)],
    ['schemaVersion missing', (g) => delete (g as { schemaVersion?: number }).schemaVersion],
    ['project missing', (g) => delete (g as { project?: unknown }).project],
    ['project.name not a string', (g) => ((g.project as { name: unknown }).name = 5)],
    ['project.stack.frontend = vue', (g) => ((g.project.stack as { frontend: string }).frontend = 'vue')],
    ['project.stack.backend = fastify', (g) => ((g.project.stack as { backend: string }).backend = 'fastify')],
    ['project.stack.backend missing', (g) => delete (g.project.stack as { backend?: string }).backend],
    ['nodes not an array', (g) => ((g as { nodes: unknown }).nodes = {})],
    ['node.id number', (g) => ((g.nodes[0] as { id: unknown }).id = 1)],
    ['node.title missing', (g) => delete (g.nodes[0] as { title?: string }).title],
    ['node.file missing', (g) => delete (g.nodes[0] as { file?: string }).file],
    ['node.kind unknown', (g) => ((g.nodes[0] as { kind: string }).kind = 'nope')],
    ['node.tier negative', (g) => (g.nodes[0]!.tier = -1)],
    ['node.tier fraction', (g) => (g.nodes[0]!.tier = 1.5)],
    ['node.tier string', (g) => ((g.nodes[0] as { tier: unknown }).tier = '0')],
    ['node.order negative', (g) => (g.nodes[0]!.order = -1)],
    ['node.order missing', (g) => delete (g.nodes[0] as { order?: number }).order],
    ['node.module number', (g) => ((g.nodes[0] as { module: unknown }).module = 3)],
    ['node.meta.statuses not numbers', (g) => ((g.nodes[1]!.meta as { statuses: unknown }).statuses = ['200'])],
    ['node.meta.statuses fraction', (g) => ((g.nodes[1]!.meta as { statuses: unknown }).statuses = [200.5])],
    ['node.meta.parsesJson string', (g) => ((g.nodes[0]!.meta as { parsesJson: unknown }).parsesJson = 'yes')],
    ['flows not an array', (g) => ((g as { flows: unknown }).flows = null)],
    ['flow.kind unknown', (g) => ((g.flows[0] as { kind: string }).kind = 'event')],
    ['flow.id missing', (g) => delete (g.flows[0] as { id?: string }).id],
    ['flow.name number', (g) => ((g.flows[0] as { name: unknown }).name = 1)],
    ['flow.steps missing', (g) => delete (g.flows[0] as { steps?: unknown }).steps],
    ['step.from missing', (g) => delete (g.flows[0]!.steps[0] as { from?: string }).from],
    ['step.to number', (g) => ((g.flows[0]!.steps[0] as { to: unknown }).to = 4)],
    ['step.label missing', (g) => delete (g.flows[0]!.steps[0] as { label?: string }).label],
    ['step.response string', (g) => ((g.flows[0]!.steps[0] as { response: unknown }).response = 'true')],
  ];
  for (const [name, mutate] of graphBreakers) {
    it(`schema: Graph invalid when ${name}`, () => {
      const g = sampleGraph();
      mutate(g);
      expect(GraphSchema.safeParse(g).success).toBe(false);
    });
  }

  const findingBreakers: Array<[string, (f: Record<string, unknown>) => void]> = [
    ['category unknown', (f) => (f.category = 'security')],
    ['severity unknown', (f) => (f.severity = 'critical')],
    ['confidence unknown', (f) => (f.confidence = 'certain')],
    ['source unknown', (f) => (f.source = 'ai')],
    ['line fraction', (f) => (f.line = 1.5)],
    ['fixable string', (f) => (f.fixable = 'yes')],
    ['message.args holds an object', (f) => (f.message = { code: 'x', args: [{}] })],
    ['message missing', (f) => delete f.message],
  ];
  for (const [name, mutate] of findingBreakers) {
    it(`schema: Finding invalid when ${name}`, () => {
      const f: Record<string, unknown> = sampleFinding();
      mutate(f);
      expect(FindingSchema.safeParse(f).success).toBe(false);
    });
  }

  it('schema: Finding accepts all three categories (S5 seam)', () => {
    for (const category of ['bug', 'reliability', 'architecture']) {
      expect(FindingSchema.safeParse({ ...sampleFinding(), category }).success).toBe(true);
    }
  });

  it('schema: Diagnostic invalid severity / args / missing code', () => {
    expect(DiagnosticSchema.safeParse({ code: 'x', severity: 'fatal', args: [] }).success).toBe(false);
    expect(DiagnosticSchema.safeParse({ code: 'x', severity: 'info', args: [true] }).success).toBe(false);
    expect(DiagnosticSchema.safeParse({ severity: 'info', args: [] }).success).toBe(false);
    expect(DiagnosticSchema.safeParse({ code: 'x', severity: 'info' }).success).toBe(false);
  });
});

describe('M1.7 schema: .strict() rejects extra fields', () => {
  it('schema: extra field at root, project, stack, node, meta, flow, step', () => {
    const cases: Array<(g: ReturnType<typeof sampleGraph>) => void> = [
      (g) => ((g as Record<string, unknown>).extra = 1),
      (g) => ((g.project as Record<string, unknown>).extra = 1),
      (g) => ((g.project.stack as Record<string, unknown>).extra = 1),
      (g) => ((g.nodes[0] as Record<string, unknown>).extra = 1),
      (g) => ((g.nodes[0]!.meta as Record<string, unknown>).extra = 1),
      (g) => ((g.flows[0] as Record<string, unknown>).extra = 1),
      (g) => ((g.flows[0]!.steps[0] as Record<string, unknown>).extra = 1),
    ];
    for (const [i, mutate] of cases.entries()) {
      const g = sampleGraph();
      mutate(g);
      expect(GraphSchema.safeParse(g).success, `case ${i}`).toBe(false);
    }
  });

  it('schema: extra field on Finding and Diagnostic', () => {
    expect(FindingSchema.safeParse({ ...sampleFinding(), extra: 1 }).success).toBe(false);
    expect(DiagnosticSchema.safeParse({ code: 'x', severity: 'info', args: [], extra: 1 }).success).toBe(false);
  });
});

describe('M1.7 schema: JSON round trip', () => {
  it('schema: parse -> stringify -> parse equals the input (sample)', () => {
    const input = sampleGraph();
    const parsed = GraphSchema.parse(input);
    expect(parsed).toEqual(input);
    const again = GraphSchema.parse(JSON.parse(JSON.stringify(parsed)));
    expect(again).toEqual(input);
  });

  it('schema: round trip keeps the team-chat expected graph unchanged', () => {
    const raw = readExpected('team-chat');
    expect(GraphSchema.parse(JSON.parse(JSON.stringify(GraphSchema.parse(raw))))).toEqual(raw);
  });
});

describe('M1.2 id scheme helpers', () => {
  it('schema: ids follow the spec format', () => {
    expect(clientId('client/src/MessageList.jsx', 'MessageList')).toBe('client:client/src/MessageList.jsx#MessageList');
    expect(serviceId('server/index.js')).toBe('service:server/index.js#app');
    expect(routeId('DELETE', '/api/messages/:id')).toBe('route:DELETE /api/messages/:id');
    expect(tableId('messages')).toBe('db:sqlite#messages');
  });
});
