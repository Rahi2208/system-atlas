// M3.3b JOIN + HEALTH (tester): hand-made observations + spans + the REAL team-chat graph, no browser, no app. Fast.
// Spec ids: M3.3-6, M3.3b SPEC (flow selection, steps, durations, client errors, health), A-M3-41 (a client error does not change a step status),
// A-M3-42 (several spans, lost db span, error without a request, a0), E7 (hostile input).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, RecordedFlow, RecordedStep, Span } from '@system-atlas/schema';
import { computeHealth, joinRecording } from '../src/index.ts';
import type { ActionObservation, ObservedRequest } from '../src/index.ts';
import { FIXTURE_TEAM_CHAT } from './helpers.ts';

// ---------------------------------------------------------------- builders
const G: Graph = GraphSchema.parse(JSON.parse(readFileSync(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8').replace(/\r\n/g, '\n')));
const hex = (n: number, len: number): string => n.toString(16).padStart(len, '0');
let counter = 0;
const sid = (): string => hex(++counter, 16);
const TRACE = hex(0xa1, 32);
const TRACE2 = hex(0xa2, 32);
const MS = 1_000_000; // ns per ms
const T0 = 1_700_000_000_000; // epoch ms of the action start

const span = (o: Partial<Span> = {}): Span => ({ traceId: TRACE, spanId: sid(), parentId: null, name: 'n', kind: 0, startNs: T0 * MS + 10 * MS, durationMs: 1, status: 'ok', ...o });
const server = (method: string, route: string, o: Partial<Span> = {}): Span => span({ kind: 1, 'http.method': method, 'http.route': route, 'http.status_code': 200, durationMs: 7, ...o });
const dbSpan = (parent: Span | string | null, statement: string, ms: number, o: Partial<Span> = {}): Span =>
  span({ parentId: parent === null ? null : typeof parent === 'string' ? parent : parent.spanId, 'db.system': 'sqlite', 'db.statement': statement, durationMs: ms, traceId: typeof parent === 'object' && parent !== null ? parent.traceId : TRACE, ...o });
const req = (method: string, path: string, o: Partial<ObservedRequest> = {}): ObservedRequest => ({ method, path, status: 200, startMs: 1, durationMs: 11, failed: false, ...o });
const obs = (o: Partial<ActionObservation> = {}): ActionObservation => ({
  action: { id: 'a1', kind: 'click', label: 'go', selector: 'role=button[name="go"] >> nth=0' },
  traceId: TRACE,
  startedAt: T0,
  endedAt: T0 + 1000,
  requests: [],
  clientErrors: [],
  ...o,
});
const stepKey = (s: RecordedStep): string => `${s.from} -> ${s.to} [${s.label}]`;
const graphFlow = (id: string) => G.flows.find((f) => f.id === id)!;
const DEL = 'request:DELETE /api/messages/:id';
const POST = 'request:POST /api/messages';
const GET = 'request:GET /api/messages';
/** a complete happy trace for one graph request flow: http span, an express layer, the db span(s) */
function happy(method: string, route: string, statement: string, o: { status?: number; httpMs?: number; dbMs?: number; trace?: string } = {}): Span[] {
  const http = server(method, route, { 'http.status_code': o.status ?? 200, durationMs: o.httpMs ?? 7, traceId: o.trace ?? TRACE });
  const layer = span({ parentId: http.spanId, traceId: http.traceId, name: 'express' });
  return [http, layer, dbSpan(layer, statement, o.dbMs ?? 2)];
}
const flowsOf = (spans: Span[], over: Partial<ActionObservation> = {}): ReturnType<typeof joinRecording> =>
  joinRecording({ graph: G, observations: [obs({ requests: [req('DELETE', '/api/messages/5')], ...over })], spans });

// ---------------------------------------------------------------- flow selection
describe('JOIN: flow selection by traceId (M3.3-6, M3.3b SPEC)', () => {
  const cases: [string, string, string, string, string][] = [
    ['GET', '/api/messages', 'SELECT id FROM messages', GET, '/api/messages'],
    ['POST', '/api/messages', 'INSERT INTO messages', POST, '/api/messages'],
    ['DELETE', '/api/messages/:id', 'DELETE FROM messages WHERE id = ?', DEL, '/api/messages/9'],
  ];
  for (const [method, route, sql, flowId, path] of cases) {
    it(`M3.3-6 happy-path: ${method} ${route} -> ${flowId}; the steps are the graph flow's own (from, to, label, order); every step has link trace`, () => {
      const r = joinRecording({ graph: G, observations: [obs({ requests: [req(method, path)] })], spans: happy(method, route, sql) });
      expect(r.flows).toHaveLength(1);
      expect(r.flows[0]?.flowId).toBe(flowId);
      expect(r.flows[0]?.actionId).toBe('a1');
      expect(r.flows[0]?.steps.map((s) => [s.from, s.to, s.label])).toEqual(graphFlow(flowId).steps.map((s) => [s.from, s.to, s.label]));
      expect(r.flows[0]?.steps.every((s) => s.link === 'trace')).toBe(true);
      expect(r.diagnostics).toEqual([]);
    });
  }

  it('M3.3-6 E1: the flow comes from method + route of the server span, NOT from the browser request path (a request to /api/messages with a DELETE span gives the DELETE flow)', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('GET', '/api/messages')] })], spans: happy('DELETE', '/api/messages/:id', 'DELETE FROM messages') });
    expect(r.flows.map((f) => f.flowId)).toEqual([DEL]);
  });

  it('M3.3-6 E2: same route, another method: GET /api/messages/:id is not a graph flow -> span.unmapped, no wrong flow', () => {
    const r = joinRecording({ graph: G, observations: [obs()], spans: [server('GET', '/api/messages/:id')] });
    expect(r.flows.every((f) => f.flowId === null)).toBe(true);
    expect(r.diagnostics).toEqual([{ code: 'span.unmapped', severity: 'info', args: ['a1', 'GET', '/api/messages/:id'] }]);
  });

  it('M3.3-6 E3: method case matters for the key (a lower-case span method is not the graph flow)', () => {
    const r = joinRecording({ graph: G, observations: [obs()], spans: [server('delete', '/api/messages/:id')] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['span.unmapped']);
  });

  it('M3.3-6 E4: an unknown route is span.unmapped (info, args [actionId, method, route]), once per method+route, never a guessed flow', () => {
    const odd = server('POST', '/nope');
    const r = joinRecording({ graph: G, observations: [obs()], spans: [odd, { ...odd, spanId: sid() }, server('POST', '/nope', { spanId: sid() })] });
    expect(r.flows.filter((f) => f.flowId !== null)).toEqual([]);
    expect(r.diagnostics).toEqual([{ code: 'span.unmapped', severity: 'info', args: ['a1', 'POST', '/nope'] }]);
  });

  // A-M3-43: an unknown route gives NO RecordedFlow (no flowId null entry), only ONE span.unmapped.
  it('M3.3-6 E4 (A-M3-43): an unknown route gives no flow at all (no null flowId) and exactly one span.unmapped', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('POST', '/nope')] })], spans: [server('POST', '/nope')] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([{ code: 'span.unmapped', severity: 'info', args: ['a1', 'POST', '/nope'] }]);
  });

  it('M3.3-6 E5: a known route and an unknown one in the same action: the known one is a flow, the unknown one only a diagnostic', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('DELETE', '/api/messages/1')] })], spans: [...happy('DELETE', '/api/messages/:id', 'DELETE FROM x'), server('GET', '/health', { startNs: T0 * MS + 20 * MS })] });
    expect(r.flows.map((f) => f.flowId)).toEqual([DEL]);
    expect(r.diagnostics.map((d) => d.args)).toEqual([['a1', 'GET', '/health']]);
  });

  it('M3.3-6 E6: server spans of ANOTHER trace are ignored when this action has its own spans (no link time fallback, no unmapped)', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('DELETE', '/api/messages/5')] })], spans: [...happy('DELETE', '/api/messages/:id', 'DELETE x'), server('POST', '/api/messages', { traceId: TRACE2 })] });
    expect(r.flows.map((f) => f.flowId)).toEqual([DEL]);
    expect(r.diagnostics).toEqual([]);
  });

  it('M3.3-6 E7: a span that is not a server span (kind 0/2, or no http.route, or no http.method) never selects a flow', () => {
    const spans = [server('DELETE', '/api/messages/:id', { kind: 2 }), server('DELETE', '/api/messages/:id', { kind: 0 }), span({ kind: 1, 'http.method': 'DELETE' }), span({ kind: 1, 'http.route': '/api/messages/:id' })];
    const r = joinRecording({ graph: G, observations: [obs()], spans });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });

  it('M3.3-6 E8: several server spans of ONE flow in one action give ONE flow, durations of the first span (input sorted by start, as readAllSpans gives it)', () => {
    const a = happy('DELETE', '/api/messages/:id', 'DELETE x', { httpMs: 7, dbMs: 2 });
    const b = happy('DELETE', '/api/messages/:id', 'DELETE x', { httpMs: 99, dbMs: 50 }).map((s) => ({ ...s, startNs: s.startNs + 500 * MS }));
    const r = flowsOf([...a, ...b]);
    expect(r.flows).toHaveLength(1);
    expect(r.flows[0]?.steps.map((s) => s.durationMs)).toEqual([0, 11, 7, 2]);
  });

  // "The first span (by start) gives the durations": joinRecording sorts a copy of its input by startNs (A-M3-49c), so it holds for an unsorted array too.
  it('M3.3-6 E8b (A-M3-49c): the FIRST span by start wins even when the input array is not sorted, and the input array is not changed', () => {
    const a = happy('DELETE', '/api/messages/:id', 'DELETE x', { httpMs: 7, dbMs: 2 });
    const b = happy('DELETE', '/api/messages/:id', 'DELETE x', { httpMs: 99, dbMs: 50 }).map((s) => ({ ...s, startNs: s.startNs + 500 * MS }));
    const input = [...b, ...a];
    const r = flowsOf(input);
    expect(r.flows[0]?.steps.map((s) => s.durationMs)).toEqual([0, 11, 7, 2]);
    expect(input).toEqual([...b, ...a]);
  });

  it('M3.3-6 E9: two DIFFERENT flows in one action: two RecordedFlows with the same actionId, ordered by span start', () => {
    const post = happy('POST', '/api/messages', 'INSERT x', { httpMs: 4 });
    const get = happy('GET', '/api/messages', 'SELECT x', { httpMs: 3 }).map((s) => ({ ...s, startNs: s.startNs + 100 * MS }));
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('POST', '/api/messages'), req('GET', '/api/messages')] })], spans: [...post, ...get] });
    expect(r.flows.map((f) => [f.actionId, f.flowId])).toEqual([['a1', POST], ['a1', GET]]);
    expect(r.flows[0]?.steps[2]?.durationMs).toBe(4);
    expect(r.flows[1]?.steps[2]?.durationMs).toBe(3);
  });

  it('M3.3-6 E10: the db spans of one flow are not summed into the other flow of the same trace (each db span sits below its own http span)', () => {
    const post = happy('POST', '/api/messages', 'INSERT x', { dbMs: 5 });
    const get = happy('GET', '/api/messages', 'SELECT x', { dbMs: 9 }).map((s) => ({ ...s, startNs: s.startNs + 100 * MS }));
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('POST', '/api/messages'), req('GET', '/api/messages')] })], spans: [...post, ...get] });
    expect(r.flows[0]?.steps[3]?.durationMs).toBe(5);
    expect(r.flows[1]?.steps[3]?.durationMs).toBe(9);
  });

  it('M3.3-6 E11: an action with no request and no span has no flow and no diagnostic (a pure UI click)', () => {
    const r = joinRecording({ graph: G, observations: [obs()], spans: [] });
    expect(r.actions.map((a) => a.id)).toEqual(['a1']);
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });

  it('M3.3-6 E12: requests but no server span at all (a static asset, or an untraced process): no flow, no diagnostic, no guess', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [req('GET', '/logo.png')] })], spans: [] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });

  it('M3.3-6 E13: an action whose request has no matching browser request keeps the flow; the client step is 0 ms with no httpStatus (nothing invented)', () => {
    const r = joinRecording({ graph: G, observations: [obs({ requests: [] })], spans: happy('DELETE', '/api/messages/:id', 'DELETE x') });
    expect(r.flows[0]?.steps[1]).toMatchObject({ durationMs: 0, status: 'ok' });
    expect(r.flows[0]?.steps[1]?.httpStatus).toBeUndefined();
    expect(r.flows[0]?.steps[2]?.httpStatus).toBe(200);
  });

  it('M3.3-6 E14: several observations: each action gets only the spans of its own traceId', () => {
    const t2 = hex(0xb2, 32);
    const r = joinRecording({
      graph: G,
      observations: [obs({ action: { id: 'a1', kind: 'submit', label: 's', selector: '' }, requests: [req('POST', '/api/messages')] }), obs({ action: { id: 'a2', kind: 'click', label: 'd', selector: '' }, traceId: t2, requests: [req('DELETE', '/api/messages/1')] })],
      spans: [...happy('POST', '/api/messages', 'INSERT x'), ...happy('DELETE', '/api/messages/:id', 'DELETE x', { trace: t2 })],
    });
    expect(r.flows.map((f) => [f.actionId, f.flowId])).toEqual([['a1', POST], ['a2', DEL]]);
    expect(r.actions.map((a) => a.id)).toEqual(['a1', 'a2']);
  });
});

// ---------------------------------------------------------------- the time fallback
describe('JOIN: link time only when NO span carries the traceId and EXACTLY ONE candidate is in the window (M3.3-4, M3.3b SPEC)', () => {
  const win = { startedAt: T0, endedAt: T0 + 1000, requests: [req('POST', '/api/messages')] };
  const other = (n: number, o: Partial<Span> = {}): Span => server('POST', '/api/messages', { traceId: hex(0xc00 + n, 32), ...o });

  it('M3.3-4 E1: one candidate in the window -> link time on every step of the flow', () => {
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: happy('POST', '/api/messages', 'INSERT x', { trace: hex(0xc01, 32) }) });
    expect(r.flows.map((f) => f.flowId)).toEqual([POST]);
    expect(r.flows[0]?.steps.every((s) => s.link === 'time')).toBe(true);
    expect(r.flows[0]?.steps[3]?.durationMs).toBe(2);
  });
  it('M3.3-4 E2: two candidates -> no flow, span.unmapped for them (NO guess)', () => {
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: [other(1), other(2, { startNs: T0 * MS + 20 * MS })] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics.every((d) => d.code === 'span.unmapped')).toBe(true);
    expect(r.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(r.diagnostics[0]?.args).toEqual(['a1', 'POST', '/api/messages']);
  });
  it('M3.3-4 E3: zero candidates -> nothing (no flow, no diagnostic)', () => {
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: [] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });
  it('M3.3-4 E4: a candidate OUTSIDE the window (before startedAt, after endedAt) is not a candidate', () => {
    const before = other(1, { startNs: (T0 - 1) * MS });
    const after = other(2, { startNs: (T0 + 1001) * MS });
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: [before, after] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });
  it('M3.3-4 E5: the window edges are inclusive (a span starting exactly at startedAt or endedAt counts)', () => {
    for (const at of [T0, T0 + 1000]) {
      const r = joinRecording({ graph: G, observations: [obs(win)], spans: [other(1, { startNs: at * MS })] });
      expect(r.flows.map((f) => f.flowId), `at ${at - T0}`).toEqual([POST]);
    }
  });
  it('M3.3-4 E6: method + route must match a request the page made: a candidate for another route is no candidate (and one that matches is still alone)', () => {
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: [other(1), server('DELETE', '/api/messages/:id', { traceId: hex(0xc09, 32) })] });
    expect(r.flows.map((f) => f.flowId)).toEqual([POST]);
  });
  it('M3.3-4 E7: when ANY span carries the action traceId there is NO time fallback (an unrelated span in the window is not used)', () => {
    const own = span({ name: 'only a child span' }); // carries the traceId, is not a server span
    const r = joinRecording({ graph: G, observations: [obs(win)], spans: [own, other(1)] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });
  it('M3.3-4 E8: a span owned by ANOTHER action trace is not a candidate for this action', () => {
    const t2 = hex(0xb2, 32);
    const r = joinRecording({
      graph: G,
      observations: [obs(win), obs({ action: { id: 'a2', kind: 'click', label: 'x', selector: '' }, traceId: t2, requests: [], startedAt: T0 + 2000, endedAt: T0 + 3000 })],
      spans: [server('POST', '/api/messages', { traceId: t2 })],
    });
    expect(r.flows.map((f) => [f.actionId, f.steps[0]?.link])).toEqual([['a2', 'trace']]); // a2 owns it by trace; a1 gets nothing
  });
  it('M3.3-4 E9: no browser request at all -> no time fallback, even with a span in the window', () => {
    const r = joinRecording({ graph: G, observations: [obs({ ...win, requests: [] })], spans: [other(1)] });
    expect(r.flows).toEqual([]);
    expect(r.diagnostics).toEqual([]);
  });
  it('M3.3-4 E10: the route pattern matches the concrete path (:id), not a prefix or another depth', () => {
    const delSpan = server('DELETE', '/api/messages/:id', { traceId: hex(0xc07, 32) });
    const yes = joinRecording({ graph: G, observations: [obs({ ...win, requests: [req('DELETE', '/api/messages/12')] })], spans: [delSpan] });
    expect(yes.flows.map((f) => f.flowId)).toEqual([DEL]);
    for (const path of ['/api/messages', '/api/messages/12/extra', '/api/messages/']) {
      const no = joinRecording({ graph: G, observations: [obs({ ...win, requests: [req('DELETE', path)] })], spans: [delSpan] });
      expect(no.flows, path).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------- durations and status
describe('JOIN: durations and status per step (M3.3-6)', () => {
  it('M3.3-6 happy-path: call = 0; client->app = browser duration + httpStatus; app->route = the http span duration + status; route->db = the db sum', () => {
    const r = flowsOf(happy('DELETE', '/api/messages/:id', 'DELETE FROM messages WHERE id = ?', { status: 204, httpMs: 6.4, dbMs: 2.25 }), { requests: [req('DELETE', '/api/messages/5', { status: 204, durationMs: 12.5 })] });
    expect(r.flows[0]?.steps.map((s) => [s.label, s.durationMs, s.status, s.httpStatus])).toEqual([
      ['call', 0, 'ok', undefined],
      ['DELETE /api/messages/:id', 12.5, 'ok', 204],
      ['route', 6.4, 'ok', 204],
      ['DELETE', 2.25, 'ok', undefined],
    ]);
  });

  it('M3.3-6 D1: the durations come from the right span: the http span, not its child; the db sum, not the http time', () => {
    const http = server('DELETE', '/api/messages/:id', { durationMs: 40 });
    const layer = span({ parentId: http.spanId, durationMs: 30 });
    const db = dbSpan(layer, 'DELETE FROM t', 3);
    const r = flowsOf([http, layer, db]);
    expect(r.flows[0]?.steps.map((s) => s.durationMs)).toEqual([0, 11, 40, 3]);
  });

  describe('the db sum follows parentId up to the http span', () => {
    const base = (): { http: Span; layer: Span } => {
      const http = server('DELETE', '/api/messages/:id');
      return { http, layer: span({ parentId: http.spanId }) };
    };
    const dbStep = (spans: Span[]): number | undefined => flowsOf(spans).flows[0]?.steps[3]?.durationMs;

    it('M3.3-6 E1: a db span directly below the http span is summed; several are added', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(http, 'DELETE FROM t', 2), dbSpan(http, 'DELETE FROM t', 3.5)])).toBe(5.5);
    });
    it('M3.3-6 E2: a db span below an express span (child of the http span) is summed', () => {
      const { http, layer } = base();
      expect(dbStep([http, layer, dbSpan(layer, 'DELETE FROM t', 4)])).toBe(4);
    });
    it('M3.3-6 E3: a deep chain (30 spans between the db and the http span) is summed', () => {
      const { http } = base();
      const chain: Span[] = [http];
      for (let i = 0; i < 30; i++) chain.push(span({ parentId: chain[chain.length - 1]!.spanId }));
      expect(dbStep([...chain, dbSpan(chain[chain.length - 1]!, 'DELETE FROM t', 6)])).toBe(6);
    });
    it('M3.3-6 E4: a cycle in parentId (x -> y -> x) does not hang and is not summed', () => {
      const { http } = base();
      const x = span({ spanId: 'aa'.repeat(8) });
      const y = span({ spanId: 'bb'.repeat(8), parentId: x.spanId });
      x.parentId = y.spanId;
      const t0 = Date.now();
      expect(dbStep([http, x, y, dbSpan(y, 'DELETE FROM t', 9)])).toBe(0);
      expect(Date.now() - t0).toBeLessThan(2000);
    });
    it('M3.3-6 E5: a self-parent (span.parentId === span.spanId) does not hang and is not summed', () => {
      const { http } = base();
      const me = dbSpan(null, 'DELETE FROM t', 9);
      me.parentId = me.spanId;
      expect(dbStep([http, me])).toBe(0);
    });
    it('M3.3-6 E6: a missing parent (the chain ends at an id that is not in the trace) is not summed, no crash, no span.unmapped (A-M3-42)', () => {
      const { http } = base();
      const r = flowsOf([http, dbSpan('9'.repeat(16), 'DELETE FROM t', 8)]);
      expect(r.flows[0]?.steps[3]?.durationMs).toBe(0);
      expect(r.diagnostics).toEqual([]);
    });
    it('M3.3-6 E7: a db span with no parent at all (a root db span) is not summed', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(null, 'DELETE FROM t', 8)])).toBe(0);
    });
    it('M3.3-6 E8: a db span of ANOTHER trace whose parentId is this http span id is not summed', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(http.spanId, 'DELETE FROM t', 8, { traceId: TRACE2 })])).toBe(0);
    });
    it('M3.3-6 E9: a db span in the same trace whose chain reaches ANOTHER http span (not this flow) is not summed', () => {
      const { http } = base();
      const otherHttp = server('GET', '/api/messages', { startNs: http.startNs + 5 * MS });
      expect(dbStep([http, otherHttp, dbSpan(otherHttp, 'DELETE FROM t', 8)])).toBe(0);
    });
    it('M3.3-6 E10: a verb mismatch (SELECT under a DELETE step) is not summed: 0 ms, status ok, no unmapped', () => {
      const { http } = base();
      const r = flowsOf([http, dbSpan(http, 'SELECT 1', 8), dbSpan(http, 'INSERT INTO t', 5)]);
      expect(r.flows[0]?.steps[3]).toMatchObject({ durationMs: 0, status: 'ok' });
      expect(r.diagnostics).toEqual([]);
    });
    it('M3.3-6 E11: the verb check ignores case and leading space; only the matching verbs add up', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(http, '  delete FROM t', 2), dbSpan(http, 'DELETE FROM t', 3), dbSpan(http, 'SELECT 1', 100)])).toBe(5);
    });
    it('M3.3-6 E12: a db span without a statement, or with an empty one, adds nothing', () => {
      const { http } = base();
      const noStmt = dbSpan(http, 'x', 50);
      delete noStmt['db.statement'];
      expect(dbStep([http, noStmt, dbSpan(http, '', 7)])).toBe(0);
    });
    it('M3.3-6 E13: a span without db.system is not a db span even when its statement says DELETE', () => {
      const { http } = base();
      const notDb = dbSpan(http, 'DELETE FROM t', 50);
      delete notDb['db.system'];
      expect(dbStep([http, notDb])).toBe(0);
    });
    it('M3.3-6 E14: a db span that starts before or after the http span still counts (the sum is by parent, not by time)', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(http, 'DELETE FROM t', 2, { startNs: http.startNs - 50 * MS })])).toBe(2);
    });
    it('M3.3-6 E15: durations are kept at 3 decimals (0.1 + 0.2 does not print 0.30000000000000004)', () => {
      const { http } = base();
      expect(dbStep([http, dbSpan(http, 'DELETE x', 0.1), dbSpan(http, 'DELETE x', 0.2)])).toBe(0.3);
    });
    it('M3.3-6 E16: INSERT for a POST: the label INSERT matches INSERT statements only', () => {
      const r = joinRecording({ graph: G, observations: [obs({ requests: [req('POST', '/api/messages')] })], spans: happy('POST', '/api/messages', 'INSERT INTO messages (author, text) VALUES (?, ?)', { dbMs: 1.5 }) });
      expect(r.flows[0]?.steps[3]).toMatchObject({ label: 'INSERT', durationMs: 1.5, status: 'ok' });
    });
  });

  describe('step status: error only for a failed or >= 500 request, a >= 500 or error server span, an error db span (A-M3-41)', () => {
    const okSpans = (): Span[] => happy('DELETE', '/api/messages/:id', 'DELETE x', { status: 204 });
    const statuses = (spans: Span[], reqs: ObservedRequest[]): string[] => flowsOf(spans, { requests: reqs }).flows[0]!.steps.map((s) => s.status);
    it('M3.3-6 S1: all ok for a 204', () => {
      expect(statuses(okSpans(), [req('DELETE', '/api/messages/1', { status: 204 })])).toEqual(['ok', 'ok', 'ok', 'ok']);
    });
    it('M3.3-6 S2: a failed browser request (no response) -> the client step is error, with no httpStatus', () => {
      const r = flowsOf(okSpans(), { requests: [req('DELETE', '/api/messages/1', { status: null, failed: true })] });
      expect(r.flows[0]?.steps[1]).toMatchObject({ status: 'error' });
      expect(r.flows[0]?.steps[1]?.httpStatus).toBeUndefined();
    });
    it('M3.3-6 S3: browser status 500 and 503 and 599 -> error; 499 and 404 -> ok', () => {
      for (const code of [500, 503, 599]) expect(statuses(okSpans(), [req('DELETE', '/api/messages/1', { status: code })])[1], String(code)).toBe('error');
      for (const code of [404, 499, 304]) expect(statuses(okSpans(), [req('DELETE', '/api/messages/1', { status: code })])[1], String(code)).toBe('ok');
    });
    it('M3.3-6 S4: a server span with http.status_code >= 500 -> the route step is error; the db step stays ok', () => {
      const s = happy('DELETE', '/api/messages/:id', 'DELETE x', { status: 500 });
      expect(statuses(s, [req('DELETE', '/api/messages/1')])).toEqual(['ok', 'ok', 'error', 'ok']);
    });
    it('M3.3-6 S5: a server span with status error (even with a 200) -> the route step is error', () => {
      const s = happy('DELETE', '/api/messages/:id', 'DELETE x');
      s[0]!.status = 'error';
      expect(statuses(s, [req('DELETE', '/api/messages/1')])).toEqual(['ok', 'ok', 'error', 'ok']);
    });
    it('M3.3-6 S6: a db span with status error -> the db step is error, the others stay ok', () => {
      const s = happy('DELETE', '/api/messages/:id', 'DELETE x');
      s[2]!.status = 'error';
      expect(statuses(s, [req('DELETE', '/api/messages/1')])).toEqual(['ok', 'ok', 'ok', 'error']);
    });
    it('M3.3-6 S7: a db span with status error whose verb does NOT match the step does not turn the step error', () => {
      const s = happy('DELETE', '/api/messages/:id', 'SELECT x');
      s[2]!.status = 'error';
      expect(statuses(s, [req('DELETE', '/api/messages/1')])).toEqual(['ok', 'ok', 'ok', 'ok']);
    });
    it('A-M3-41 S8: a client error placed on deleteMessage does NOT change any step status (the DELETE exit proof)', () => {
      const r = flowsOf(okSpans(), { requests: [req('DELETE', '/api/messages/1', { status: 204 })], clientErrors: [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18 }] });
      expect(r.flows[0]?.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
      expect(r.flows[0]?.clientErrors).toEqual([{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18, nodeId: 'client:client/src/api.js#deleteMessage' }]);
      const h = Object.fromEntries(computeHealth(G, r.flows).map((x) => [x.nodeId, x.status]));
      expect(h['client:client/src/api.js#deleteMessage']).toBe('error');
      for (const [id, st] of Object.entries(h)) if (id !== 'client:client/src/api.js#deleteMessage') expect(['ok', 'unseen'], id).toContain(st);
      expect(h['service:server/index.js#app']).toBe('ok');
      expect(h['client:client/src/MessageList.jsx#MessageList']).toBe('ok');
    });
  });
});

// ---------------------------------------------------------------- client errors
describe('JOIN: client error placement (M3.3-6, A-M3-42)', () => {
  const place = (file: string | undefined, line: number | undefined, more: Partial<ActionObservation> = {}) =>
    joinRecording({ graph: G, observations: [obs({ clientErrors: [{ message: 'e', ...(file === undefined ? {} : { file }), ...(line === undefined ? {} : { line }) }], ...more })], spans: [] });
  const nodeOf = (r: ReturnType<typeof joinRecording>): string | undefined => r.flows.flatMap((f) => f.clientErrors)[0]?.nodeId;
  const API = 'client/src/api.js'; // getMessages 1, sendMessage 6, deleteMessage 15

  it('M3.3-6 E1: file + largest start line <= the error line (table over api.js: 1, 5 -> getMessages; 6, 14 -> sendMessage; 15, 18, 100000 -> deleteMessage)', () => {
    const want: [number, string][] = [[1, 'getMessages'], [5, 'getMessages'], [6, 'sendMessage'], [14, 'sendMessage'], [15, 'deleteMessage'], [18, 'deleteMessage'], [100_000, 'deleteMessage'], [Number.MAX_SAFE_INTEGER, 'deleteMessage']];
    for (const [line, fn] of want) expect(nodeOf(place(API, line)), `line ${line}`).toBe(`client:client/src/api.js#${fn}`);
  });
  it('M3.3-6 E2: components too: MessageList.jsx line 4 -> MessageList, line 3 (before the first function) -> no node', () => {
    expect(nodeOf(place('client/src/MessageList.jsx', 4))).toBe('client:client/src/MessageList.jsx#MessageList');
    expect(nodeOf(place('client/src/MessageList.jsx', 20))).toBe('client:client/src/MessageList.jsx#MessageList');
    expect(nodeOf(place('client/src/MessageList.jsx', 3))).toBeUndefined();
  });
  it('M3.3-6 E3: an error before the first function (api.js line 0; line 1 is the first function) is kept without nodeId, with client.error (warn, [actionId, file])', () => {
    const r = place(API, 0);
    expect(nodeOf(r)).toBeUndefined();
    expect(r.diagnostics).toEqual([{ code: 'client.error', severity: 'warn', args: ['a1', API] }]);
    expect(r.flows[0]).toMatchObject({ flowId: null, steps: [], clientErrors: [{ message: 'e', file: API }] }); // A-M3-49a: line 0 is not a positive integer, so the line is left out (the error stays)
  });
  it('M3.3-6 E4: a file that is not in the graph is kept (message, file, line) with no nodeId and a client.error warn', () => {
    const r = place('client/src/ghost.js', 3);
    expect(r.flows[0]?.clientErrors).toEqual([{ message: 'e', file: 'client/src/ghost.js', line: 3 }]);
    expect(r.diagnostics).toEqual([{ code: 'client.error', severity: 'warn', args: ['a1', 'client/src/ghost.js'] }]);
  });
  it('M3.3-6 E5: odd paths do not match a node (Windows backslashes, leading ./ or /, upper case, a :line suffix, a trailing slash, a URL, ..): kept without nodeId + client.error', () => {
    for (const f of ['client\\src\\api.js', './client/src/api.js', '/client/src/api.js', 'CLIENT/SRC/API.JS', 'client/src/api.js:15', 'client/src/api.js/', 'http://127.0.0.1:5173/src/api.js', '../client/src/api.js', 'C:\\x\\client\\src\\api.js', 'api.js']) {
      const r = place(f, 18);
      expect(nodeOf(r), f).toBeUndefined();
      expect(r.diagnostics.map((d) => [d.code, d.args[1]]), f).toEqual([['client.error', f]]);
    }
  });
  it('M3.3-6 E6: a missing line or a missing file: kept, no nodeId (a missing file is reported as "unknown")', () => {
    const noLine = place(API, undefined);
    expect(noLine.flows[0]?.clientErrors).toEqual([{ message: 'e', file: API }]);
    expect(noLine.diagnostics.map((d) => d.code)).toEqual(['client.error']);
    const noFile = place(undefined, 5);
    expect(noFile.flows[0]?.clientErrors).toEqual([{ message: 'e', line: 5 }]);
    expect(noFile.diagnostics).toEqual([{ code: 'client.error', severity: 'warn', args: ['a1', 'unknown'] }]);
    const none = place(undefined, undefined);
    expect(none.flows[0]?.clientErrors).toEqual([{ message: 'e' }]);
  });
  it('M3.3-6 E7: a negative line matches nothing', () => {
    expect(nodeOf(place(API, -5))).toBeUndefined();
  });
  it('M3.3-6 E8: an error with a node goes on the recorded flow that touches that node; else on the first flow of the action; else on a flowId null flow', () => {
    const spans = [...happy('POST', '/api/messages', 'INSERT x'), ...happy('GET', '/api/messages', 'SELECT x').map((s) => ({ ...s, startNs: s.startNs + 100 * MS }))];
    const both = { requests: [req('POST', '/api/messages'), req('GET', '/api/messages')] };
    const onGet = joinRecording({ graph: G, observations: [obs({ ...both, clientErrors: [{ message: 'g', file: API, line: 2 }] })], spans });
    expect(onGet.flows.map((f) => [f.flowId, f.clientErrors.length])).toEqual([[POST, 0], [GET, 1]]);
    const unplaced = joinRecording({ graph: G, observations: [obs({ ...both, clientErrors: [{ message: 'g', file: 'nope.js', line: 2 }] })], spans });
    expect(unplaced.flows.map((f) => [f.flowId, f.clientErrors.length])).toEqual([[POST, 1], [GET, 0]]);
    const noFlow = place(API, 2);
    expect(noFlow.flows.map((f) => [f.flowId, f.steps.length, f.clientErrors.length])).toEqual([[null, 0, 1]]);
  });
  it('A-M3-42 E9: an action with client errors but no request has a flowId null flow with no steps and the errors; one flow for all errors', () => {
    const r = joinRecording({ graph: G, observations: [obs({ clientErrors: [{ message: 'one', file: API, line: 2 }, { message: 'two', file: API, line: 7 }] })], spans: [] });
    expect(r.flows).toHaveLength(1);
    expect(r.flows[0]).toMatchObject({ actionId: 'a1', flowId: null, steps: [] });
    expect(r.flows[0]?.clientErrors.map((e) => e.nodeId)).toEqual(['client:client/src/api.js#getMessages', 'client:client/src/api.js#sendMessage']);
  });
  it('A-M3-42 E10: a0 (kind load) is listed with its errors and flowId null; it never gets steps even when a span carries its traceId', () => {
    const a0 = obs({ action: { id: 'a0', kind: 'load', label: 'load', selector: '' }, traceId: TRACE, clientErrors: [{ message: 'early', file: 'client/src/App.jsx', line: 6 }] });
    const r = joinRecording({ graph: G, observations: [a0], spans: happy('GET', '/api/messages', 'SELECT x') });
    expect(r.actions).toEqual([{ id: 'a0', kind: 'load', label: 'load', selector: '' }]);
    expect(r.flows).toEqual([{ actionId: 'a0', flowId: null, steps: [], clientErrors: [{ message: 'early', file: 'client/src/App.jsx', line: 6, nodeId: 'client:client/src/App.jsx#App' }] }]);
  });
  it('A-M3-42 E11: no a0 in the observations -> no a0 anywhere (a0 appears only when observe lists it)', () => {
    const r = joinRecording({ graph: G, observations: [obs()], spans: [] });
    expect(r.actions.map((a) => a.id)).not.toContain('a0');
    expect(r.flows.map((f) => f.actionId)).not.toContain('a0');
  });
  it('M3.3-6 E12: a graph with no client nodes: every error is kept without nodeId + client.error', () => {
    const noClient: Graph = { ...G, nodes: G.nodes.filter((n) => n.kind !== 'client'), flows: [] };
    const r = joinRecording({ graph: noClient, observations: [obs({ clientErrors: [{ message: 'e', file: API, line: 18 }] })], spans: [] });
    expect(r.flows[0]?.clientErrors[0]?.nodeId).toBeUndefined();
    expect(r.diagnostics.map((d) => d.code)).toEqual(['client.error']);
  });
  it('M3.3-6 E13: two nodes of the SAME file and the same start line are not both chosen (the first wins), no crash', () => {
    const twin: Graph = { ...G, nodes: [...G.nodes, { ...G.nodes.find((n) => n.id.endsWith('#deleteMessage'))!, id: 'client:client/src/api.js#deleteMessage2' }] };
    const r = joinRecording({ graph: twin, observations: [obs({ clientErrors: [{ message: 'e', file: API, line: 18 }] })], spans: [] });
    expect(r.flows[0]?.clientErrors).toHaveLength(1);
    expect(r.flows[0]?.clientErrors[0]?.nodeId).toBe('client:client/src/api.js#deleteMessage');
  });
});

// ---------------------------------------------------------------- the load kind and other action kinds
describe('JOIN: action kinds and labels', () => {
  it('M3.3-5 E1: kinds click, submit, navigate, load are carried as they are; control characters of label and selector become spaces; label cut to 80', () => {
    const kinds = ['click', 'submit', 'navigate', 'load'] as const;
    const r = joinRecording({ graph: G, observations: kinds.map((k, i) => obs({ action: { id: `a${i}`, kind: k, label: `l\u0000a\nb${'x'.repeat(200)}`, selector: `s\u0007${'y'.repeat(500)}` } })), spans: [] });
    expect(r.actions.map((a) => a.kind)).toEqual([...kinds]);
    for (const a of r.actions) {
      expect(a.label).toHaveLength(80);
      expect(a.label.startsWith('l a b')).toBe(true);
      expect(a.selector).toHaveLength(300);
      expect(a.selector.startsWith('s ')).toBe(true);
    }
  });
  it('M3.3-6 E2: a load observation with a request and a matching span still gets no steps (the page load is not an action of a flow)', () => {
    const r = joinRecording({ graph: G, observations: [obs({ action: { id: 'a0', kind: 'load', label: 'load', selector: '' }, requests: [req('GET', '/api/messages')] })], spans: happy('GET', '/api/messages', 'SELECT x') });
    expect(r.flows).toEqual([]);
  });
});

// ---------------------------------------------------------------- health
describe('HEALTH: every node, p95, hits, error / slow / ok / unseen (B9, A13, M3.3b SPEC)', () => {
  const st = (from: string, to: string, ms: number, status: 'ok' | 'error' = 'ok'): RecordedStep => ({ from, to, label: 'x', durationMs: ms, status, link: 'trace' });
  const flow = (steps: RecordedStep[], clientErrors: RecordedFlow['clientErrors'] = []): RecordedFlow => ({ actionId: 'a1', flowId: 'request:GET /api/messages', steps, clientErrors });
  const APP = 'service:server/index.js#app';
  const ROUTE = 'route:GET /api/messages';
  const by = (flows: RecordedFlow[]) => Object.fromEntries(computeHealth(G, flows).map((h) => [h.nodeId, h]));

  it('M3.3b happy-path: one entry for EVERY graph node in graph order; nothing recorded -> all unseen with hits 0 and no p95Ms', () => {
    const h = computeHealth(G, []);
    expect(h.map((x) => x.nodeId)).toEqual(G.nodes.map((n) => n.id));
    expect(G.nodes.length).toBeGreaterThanOrEqual(11);
    for (const x of h) expect(x).toEqual({ nodeId: x.nodeId, status: 'unseen', hits: 0 });
    expect('p95Ms' in h[0]!).toBe(false);
  });
  it('M3.3b E1: a node that no step touches is unseen even when others are seen', () => {
    const h = by([flow([st(APP, ROUTE, 5)])]);
    expect(h[APP]).toMatchObject({ status: 'ok', hits: 1, p95Ms: 5 });
    expect(h['route:POST /api/messages']).toEqual({ nodeId: 'route:POST /api/messages', status: 'unseen', hits: 0 });
  });
  it('M3.3b E2: hits count steps that touch the node by from OR to, once per step (a step from a to a counts once)', () => {
    const h = by([flow([st(APP, ROUTE, 1), st('client:client/src/api.js#getMessages', APP, 2), st(APP, APP, 3)])]);
    expect(h[APP]?.hits).toBe(3);
    expect(h[ROUTE]?.hits).toBe(1);
  });
  it('M3.3b E3: hits add up across flows and actions', () => {
    const h = by([flow([st(APP, ROUTE, 1)]), flow([st(APP, ROUTE, 2)]), { ...flow([st(APP, ROUTE, 3)]), actionId: 'a2' }]);
    expect(h[ROUTE]?.hits).toBe(3);
  });
  it('M3.3b E4: client errors count as hits on their node (a node with only an error: hits 1, status error, p95Ms 0); an error with no nodeId or an unknown nodeId adds nothing', () => {
    const NODE = 'client:client/src/api.js#sendMessage';
    const h = by([flow([], [{ message: 'a', nodeId: NODE }, { message: 'b', nodeId: NODE }, { message: 'c' }, { message: 'd', nodeId: 'client:ghost#x' }])]);
    expect(h[NODE]).toEqual({ nodeId: NODE, status: 'error', hits: 2, p95Ms: 0 });
    expect(h['client:ghost#x']).toBeUndefined();
    expect(computeHealth(G, [flow([], [{ message: 'c' }])]).every((x) => x.status === 'unseen')).toBe(true);
  });
  it('M3.3b E5: a client error on a node that is also on steps: hits = steps + errors, status error, p95 from the steps only', () => {
    const NODE = 'client:client/src/api.js#getMessages';
    const h = by([flow([st(NODE, APP, 40)], [{ message: 'a', nodeId: NODE }])]);
    expect(h[NODE]).toEqual({ nodeId: NODE, status: 'error', hits: 2, p95Ms: 40 });
  });
  it('M3.3b E6: a step with status error makes BOTH its nodes error (from and to); the others stay ok', () => {
    const h = by([flow([st(APP, ROUTE, 5, 'error'), st('route:GET /api/messages', 'db:sqlite#messages', 5)])]);
    expect(h[APP]?.status).toBe('error');
    expect(h[ROUTE]?.status).toBe('error'); // touched by an error step
    expect(h['db:sqlite#messages']?.status).toBe('ok');
  });
  it('M3.3b E7: slow = p95 > 1000 ms; exactly 1000 is ok, 1000.001 is slow', () => {
    expect(by([flow([st(APP, ROUTE, 1000)])])[APP]?.status).toBe('ok');
    expect(by([flow([st(APP, ROUTE, 1000.001)])])[APP]?.status).toBe('slow');
    expect(by([flow([st(APP, ROUTE, 999.999)])])[APP]?.status).toBe('ok');
  });
  it('M3.3b E8: error wins over slow (a slow error step is error); a slow node with a client error is error', () => {
    expect(by([flow([st(APP, ROUTE, 5000, 'error')])])[APP]?.status).toBe('error');
    const NODE = 'client:client/src/api.js#getMessages';
    expect(by([flow([st(NODE, APP, 5000)], [{ message: 'a', nodeId: NODE }])])[NODE]?.status).toBe('error');
  });
  it('M3.3b E9: p95 of ONE sample is that sample; of TWO samples it is the larger (nearest rank)', () => {
    expect(by([flow([st(APP, ROUTE, 7)])])[APP]?.p95Ms).toBe(7);
    expect(by([flow([st(APP, ROUTE, 3), st(APP, ROUTE, 9)])])[APP]?.p95Ms).toBe(9);
    expect(by([flow([st(APP, ROUTE, 9), st(APP, ROUTE, 3)])])[APP]?.p95Ms).toBe(9); // order does not matter
  });
  it('M3.3b E10: p95 of 20 samples is the 19th (nearest rank): 19 x 10 ms and one 5000 ms is NOT slow; 18 x 10 ms and two 5000 ms IS slow', () => {
    const mk = (fast: number, slow: number): RecordedStep[] => [...Array(fast).fill(0).map(() => st(APP, ROUTE, 10)), ...Array(slow).fill(0).map(() => st(APP, ROUTE, 5000))];
    expect(by([flow(mk(19, 1))])[APP]).toMatchObject({ status: 'ok', hits: 20, p95Ms: 10 });
    expect(by([flow(mk(18, 2))])[APP]).toMatchObject({ status: 'slow', hits: 20, p95Ms: 5000 });
  });
  it('M3.3b E11: p95 of 21 samples is the 20th (ceil(19.95)); 1..100 gives 95', () => {
    const mk = (n: number): RecordedStep[] => Array.from({ length: n }, (_, i) => st(APP, ROUTE, i + 1));
    expect(by([flow(mk(21))])[APP]?.p95Ms).toBe(20);
    expect(by([flow(mk(100))])[APP]?.p95Ms).toBe(95);
    expect(by([flow(mk(20))])[APP]?.p95Ms).toBe(19);
  });
  it('M3.3b E12: durations used for p95 are those of the steps that touch the node, from either side (a node as `to` of a slow step is slow, its neighbour as well)', () => {
    const h = by([flow([st(APP, ROUTE, 2000)])]);
    expect(h[APP]?.status).toBe('slow');
    expect(h[ROUTE]?.status).toBe('slow');
  });
  it('M3.3b E13: the call step (0 ms) counts as a hit on the component and on the client function', () => {
    const C = 'client:client/src/MessageList.jsx#MessageList';
    const h = by([flow([st(C, 'client:client/src/api.js#getMessages', 0)])]);
    expect(h[C]).toMatchObject({ status: 'ok', hits: 1, p95Ms: 0 });
  });
  it('M3.3b E14: a step that mentions a node that is not in the graph is ignored (no entry, no crash)', () => {
    const h = computeHealth(G, [flow([st('ghost:a', 'ghost:b', 5)])]);
    expect(h.every((x) => x.status === 'unseen')).toBe(true);
    expect(h).toHaveLength(G.nodes.length);
  });
  it('M3.3b E15: p95Ms is present exactly when hits > 0, and every entry passes the schema', () => {
    const h = computeHealth(G, [flow([st(APP, ROUTE, 2.123456)])]);
    for (const x of h) expect(x.p95Ms === undefined).toBe(x.hits === 0);
    expect(h.find((x) => x.nodeId === APP)?.p95Ms).toBe(2.123); // rounded to 3 decimals
    expect(RuntimeRecordingSchema.shape.health.safeParse(h).success).toBe(true);
  });
  it('M3.3b E16 (the M3 DELETE proof end to end on the real graph): deleteMessage error; DELETE route ok; table ok; GET and POST flow nodes unseen', () => {
    const r = flowsOf(happy('DELETE', '/api/messages/:id', 'DELETE x', { status: 204 }), {
      requests: [req('DELETE', '/api/messages/1', { status: 204 })],
      clientErrors: [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18 }],
    });
    const h = by(r.flows);
    expect(h['client:client/src/api.js#deleteMessage']).toMatchObject({ status: 'error', hits: 3 });
    expect(h['route:DELETE /api/messages/:id']?.status).toBe('ok');
    expect(h['db:sqlite#messages']?.status).toBe('ok');
    expect(h['route:POST /api/messages']?.status).toBe('unseen');
    expect(h['client:client/src/api.js#sendMessage']?.status).toBe('unseen');
  });
});

// ---------------------------------------------------------------- hostile input (E7)
describe('HOSTILE input through join + health + schema (E7)', () => {
  const walkStrings = (v: unknown, out: string[] = []): string[] => {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) walkStrings(x, out);
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walkStrings(x, out);
    return out;
  };
  const recording = (r: ReturnType<typeof joinRecording>, graph: Graph = G) =>
    RuntimeRecordingSchema.parse({
      schemaVersion: 1, isolation: 'none', cpuEnforced: false, memoryEnforced: false, networkBlocked: 'best-effort', guard: 'best-effort',
      guardNotCovered: [], pageApisRemoved: [], workerApisRemoved: [], browserSandbox: true,
      actions: r.actions, flows: r.flows, health: computeHealth(graph, r.flows), truncated: false, diagnostics: r.diagnostics,
    });

  it('E7 hostile 1: control characters, bidi marks, a 100 KiB message and a 100 KiB label still give a recording that passes the schema, with no control character and every cut', () => {
    const bidi = '\u202e\u2066\u200f';
    const big = `${bidi}\u0000\u001b[31m${'A'.repeat(100 * 1024)}`;
    const hostile = obs({
      action: { id: `a${'9'.repeat(40)}\n`, kind: 'click', label: big, selector: big },
      requests: [req('DELETE', '/api/messages/1')],
      clientErrors: [{ message: big, file: `client/src/${big}`, line: 3 }, { message: '\u0085\u2028', file: 'client/src/api.js', line: 18 }],
    });
    const r = joinRecording({ graph: G, observations: [hostile], spans: [...happy('DELETE', '/api/messages/:id', 'DELETE x'), server('PO\u0000ST', `/r\n${'x'.repeat(5000)}`)] });
    const rec = recording(r);
    const strings = walkStrings(rec);
    for (const s of strings) {
      expect(/\p{Cc}/u.test(s)).toBe(false);
      expect(s.length).toBeLessThanOrEqual(2048);
    }
    expect(JSON.stringify(rec).length).toBeLessThan(40 * 1024);
    expect(rec.actions[0]?.label).toHaveLength(80);
    expect(rec.flows.flatMap((f) => f.clientErrors).every((e) => e.message.length <= 2048)).toBe(true);
  });

  it('E7 hostile 2: extra fields on the spans (a sources path, an http.url with a query, a header, a body) are never copied into the recording', () => {
    const http = server('DELETE', '/api/messages/:id') as Span & Record<string, unknown>;
    http['http.url'] = 'http://127.0.0.1:3001/api/messages/1?token=CANARY_URLTOKEN';
    http['http.target'] = '/api/messages/1?x=CANARY_TARGET';
    http['http.request.header.cookie'] = 'sid=CANARY_COOKIE';
    http['sources'] = ['/tmp/atlas-copy-CANARY/spans.jsonl'];
    http['body'] = 'CANARY_BODY';
    const db = dbSpan(http, 'DELETE FROM messages WHERE id = 42 AND x = CANARY_SQL', 3) as Span & Record<string, unknown>;
    db['db.params'] = ['CANARY_PARAM'];
    const r = flowsOf([http, db]);
    const json = JSON.stringify(recording(r));
    expect(json).not.toContain('CANARY');
    expect(json).not.toContain('sources');
    expect(json).not.toContain('/tmp/');
  });

  it('E7 hostile 3: a graph flow with 10,000 steps joins and summarises fast and passes the schema (a flow is the graph\'s own: nothing is dropped, nothing explodes)', () => {
    const nodes = G.nodes;
    const steps = Array.from({ length: 10_000 }, (_, i) => ({ from: nodes[i % nodes.length]!.id, to: nodes[(i + 1) % nodes.length]!.id, label: i === 1 ? 'GET /api/messages' : 'x' }));
    const big: Graph = { ...G, flows: [{ id: GET, kind: 'request', name: 'big', steps }] };
    const t0 = Date.now();
    const r = joinRecording({ graph: big, observations: [obs({ requests: [req('GET', '/api/messages')] })], spans: happy('GET', '/api/messages', 'SELECT x') });
    expect(r.flows[0]?.steps).toHaveLength(10_000);
    const rec = recording(r, big);
    expect(rec.health).toHaveLength(G.nodes.length);
    expect(Date.now() - t0, 'ms for 10k steps').toBeLessThan(5000);
  });

  it('E7 hostile 4: 20,000 spans (a trace storm, most of them db spans in a long parent chain) do not blow up the join (bounded time)', () => {
    const http = server('DELETE', '/api/messages/:id');
    const spans: Span[] = [http];
    let parent = http.spanId;
    for (let i = 0; i < 20_000; i++) {
      const s = i % 2 === 0 ? span({ parentId: parent }) : dbSpan(parent, 'DELETE x', 1);
      spans.push(s);
      if (i % 2 === 0) parent = s.spanId;
    }
    const t0 = Date.now();
    const r = flowsOf(spans);
    expect(r.flows).toHaveLength(1);
    expect(Date.now() - t0, 'ms for 20k spans').toBeLessThan(10_000);
    expect(r.flows[0]?.steps[3]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('E7 hostile 5: bidi / zero-width characters in labels are NOT control characters for the schema (Cf, not Cc): documented, they pass through unchanged', () => {
    const r = joinRecording({ graph: G, observations: [obs({ action: { id: 'a1', kind: 'click', label: 'ok\u202eevil', selector: '' } })], spans: [] });
    expect(recording(r).actions[0]?.label).toBe('ok\u202eevil');
  });
});

// keep `stepKey` used (readable failure output for step lists)
describe('JOIN helper sanity', () => {
  it('stepKey prints a step', () => {
    expect(stepKey({ from: 'a', to: 'b', label: 'c', durationMs: 0, status: 'ok', link: 'trace' })).toBe('a -> b [c]');
  });
});
