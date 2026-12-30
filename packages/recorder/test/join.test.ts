// M3.3b join and health on small hand-made inputs (coder, no browser). The full suite is the tester's job.
import { describe, expect, it } from 'vitest';
import { RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, Span } from '@system-atlas/schema';
import { computeHealth, joinRecording } from '../src/index.ts';
import type { ActionObservation } from '../src/index.ts';

const graph: Graph = {
  schemaVersion: 1,
  project: { name: 't', stack: { frontend: 'react', backend: 'express' } },
  nodes: [
    { id: 'client:c/api.js#a', title: 'a', file: 'c/api.js:1', kind: 'client', tier: 0, order: 0 },
    { id: 'client:c/api.js#b', title: 'b', file: 'c/api.js:10', kind: 'client', tier: 0, order: 1 },
    { id: 'service:s/i.js#app', title: 'app', file: 's/i.js:1', kind: 'service', tier: 2, order: 0 },
    { id: 'route:GET /x', title: 'r', file: 's/r.js:1', kind: 'service', tier: 2, order: 1 },
    { id: 'db:sqlite#t', title: 't', file: 'sqlite', kind: 'db', tier: 4, order: 0 },
  ],
  flows: [
    {
      id: 'request:GET /x',
      kind: 'request',
      name: 'x',
      steps: [
        { from: 'client:c/api.js#a', to: 'service:s/i.js#app', label: 'GET /x' },
        { from: 'service:s/i.js#app', to: 'route:GET /x', label: 'route' },
        { from: 'route:GET /x', to: 'db:sqlite#t', label: 'SELECT' },
      ],
    },
  ],
};
const T = 'a'.repeat(32);
const span = (o: Partial<Span> & { spanId: string }): Span => ({ traceId: T, parentId: null, name: 'n', kind: 0, startNs: 1_000_000_000, durationMs: 1, status: 'ok', ...o });
const http = span({ spanId: '1'.repeat(16), kind: 1, 'http.method': 'GET', 'http.route': '/x', 'http.status_code': 200, durationMs: 5 });
const mid = span({ spanId: '2'.repeat(16), parentId: http.spanId });
const db1 = span({ spanId: '3'.repeat(16), parentId: mid.spanId, 'db.system': 'sqlite', 'db.statement': 'SELECT a FROM t', durationMs: 2 });
const db2 = span({ spanId: '4'.repeat(16), parentId: http.spanId, 'db.system': 'sqlite', 'db.statement': 'select b FROM t', durationMs: 3 });
const dbOther = span({ spanId: '5'.repeat(16), parentId: http.spanId, 'db.system': 'sqlite', 'db.statement': 'INSERT INTO t', durationMs: 50 });
const dbLost = span({ spanId: '6'.repeat(16), parentId: '9'.repeat(16), 'db.system': 'sqlite', 'db.statement': 'SELECT 1', durationMs: 70 });
const obs = (over: Partial<ActionObservation> = {}): ActionObservation => ({
  action: { id: 'a1', kind: 'click', label: 'go', selector: 'role=button[name="go"] >> nth=0' },
  traceId: T,
  startedAt: 0,
  endedAt: 5000,
  requests: [{ method: 'GET', path: '/x', status: 200, startMs: 1, durationMs: 9, failed: false }],
  clientErrors: [],
  ...over,
});

describe('joinRecording / computeHealth', () => {
  it('trace link: the steps are the graph flow own steps; the db sum follows parentId and equals the verb; a lost db span and another verb are left out', () => {
    const r = joinRecording({ graph, observations: [obs()], spans: [http, mid, db1, db2, dbOther, dbLost] });
    expect(r.flows).toHaveLength(1);
    expect(r.flows[0]?.steps.map((s) => [s.from, s.to, s.label, s.durationMs, s.status, s.httpStatus, s.link])).toEqual([
      ['client:c/api.js#a', 'service:s/i.js#app', 'GET /x', 9, 'ok', 200, 'trace'],
      ['service:s/i.js#app', 'route:GET /x', 'route', 5, 'ok', 200, 'trace'],
      ['route:GET /x', 'db:sqlite#t', 'SELECT', 5, 'ok', undefined, 'trace'],
    ]);
    expect(r.diagnostics).toEqual([]);
  });

  it('a route that the graph does not have is span.unmapped (info), once; a failed 5xx request makes the step error; time link needs exactly one candidate', () => {
    const odd = span({ spanId: '7'.repeat(16), kind: 1, 'http.method': 'POST', 'http.route': '/nope' });
    const r = joinRecording({ graph, observations: [obs()], spans: [http, odd, odd] });
    expect(r.diagnostics).toEqual([{ code: 'span.unmapped', severity: 'info', args: ['a1', 'POST', '/nope'] }]);
    const bad = joinRecording({ graph, observations: [obs({ requests: [{ method: 'GET', path: '/x', status: 502, startMs: 0, durationMs: 4, failed: false }] })], spans: [http] });
    expect(bad.flows[0]?.steps[0]?.status).toBe('error');
    // no span carries the trace: one candidate in the window = link time; two = nothing is guessed
    const t = 'b'.repeat(32);
    const w1 = span({ ...http, traceId: t, spanId: 'c'.repeat(16), startNs: 1_000_000 });
    const w2 = span({ ...http, traceId: 'd'.repeat(32), spanId: 'e'.repeat(16), startNs: 2_000_000 });
    const one = joinRecording({ graph, observations: [obs()], spans: [w1] });
    expect(one.flows[0]?.steps.every((s) => s.link === 'time')).toBe(true);
    const two = joinRecording({ graph, observations: [obs()], spans: [w1, w2] });
    expect(two.flows).toEqual([]);
    expect(two.diagnostics).toEqual([{ code: 'span.unmapped', severity: 'info', args: ['a1', 'GET', '/x'] }]);
  });

  it('a client error goes to the node with the largest start line <= the line; no match keeps the message and emits client.error; health: error, slow, unseen', () => {
    const errs = [
      { message: 'boom', file: 'c/api.js', line: 12 },
      { message: 'lost', file: 'c/other.js', line: 3 },
    ];
    const r = joinRecording({ graph, observations: [obs({ clientErrors: errs })], spans: [http] });
    expect(r.flows[0]?.clientErrors).toEqual([
      { message: 'boom', file: 'c/api.js', line: 12, nodeId: 'client:c/api.js#b' },
      { message: 'lost', file: 'c/other.js', line: 3 },
    ]);
    expect(r.diagnostics).toEqual([{ code: 'client.error', severity: 'warn', args: ['a1', 'c/other.js'] }]);
    const h = Object.fromEntries(computeHealth(graph, r.flows).map((x) => [x.nodeId, x]));
    expect(h['client:c/api.js#b']).toMatchObject({ status: 'error', hits: 1 });
    expect(h['client:c/api.js#a']?.status).toBe('ok');
    expect(h['db:sqlite#t']).toMatchObject({ status: 'ok', hits: 1 });
    const slow = computeHealth(graph, [{ actionId: 'a1', flowId: 'request:GET /x', clientErrors: [], steps: [{ from: 'client:c/api.js#a', to: 'service:s/i.js#app', label: 'x', durationMs: 1500, status: 'ok', link: 'trace' }] }]);
    expect(slow.find((x) => x.nodeId === 'service:s/i.js#app')).toMatchObject({ status: 'slow', p95Ms: 1500 });
    expect(slow.find((x) => x.nodeId === 'route:GET /x')).toEqual({ nodeId: 'route:GET /x', status: 'unseen', hits: 0 });
  });

  it('the schema is strict: an extra key (spans.sources) or a control character is refused', () => {
    const ok = {
      schemaVersion: 1, isolation: 'none', cpuEnforced: false, memoryEnforced: false, networkBlocked: 'best-effort', guard: 'best-effort',
      guardNotCovered: [], pageApisRemoved: [], workerApisRemoved: [], browserSandbox: true, actions: [], flows: [], health: [], truncated: false, diagnostics: [],
    };
    expect(RuntimeRecordingSchema.safeParse(ok).success).toBe(true);
    expect(RuntimeRecordingSchema.safeParse({ ...ok, sources: ['/tmp/x'] }).success).toBe(false);
    expect(RuntimeRecordingSchema.safeParse({ ...ok, actions: [{ id: 'a1', kind: 'click', label: 'bad\u0007', selector: '' }] }).success).toBe(false);
  });
});
