// M4.1 tests-first (tester): the rule `no-json-on-204`, from the M4.1 SPEC. RED ON PURPOSE until the engine exists.
// Spec ids: exit criterion 2 (the exact team-chat result), "The rule" bullets, E61, E66, E68, E70, ignore matching (B5), sort order.
// Linux only for now (CI is unavailable); nothing here uses a path, a port or a browser: pure functions, milliseconds.
import { describe, expect, it } from 'vitest';
import { FindingsResultSchema } from '@system-atlas/schema';
import type { Finding, RuntimeRecording } from '@system-atlas/schema';
import { findFindings } from '../src/index.ts';
import { APP, FLOW, NODE, ROUTE, appStep, clone, copingRecording, deleteFlow, golden, graphOf, handGraph, handRecording, setHealth } from './helpers.ts';

const run = (recording?: RuntimeRecording, ignore?: unknown[]) =>
  findFindings({ graph: graphOf('team-chat'), ...(recording ? { recording } : {}), ...(ignore ? { ignore: ignore as never } : {}) });
const only = (r: { findings: unknown[] }): Finding => {
  expect(r.findings).toHaveLength(1);
  return r.findings[0] as Finding;
};
const ID = `no-json-on-204:${NODE}:${ROUTE}`;
const graphRefs = [{ kind: 'graph', ref: ROUTE }, { kind: 'graph', ref: NODE }];
const sortRefs = (e: { kind: string; ref: string }[]) => [...e].sort((a, b) => (a.kind + a.ref).localeCompare(b.kind + b.ref));

describe('exit criterion 2: team-chat + the golden recording gives exactly ONE finding, with ALL fields', () => {
  it('exit2 happy-path: rule, source rec, severity high, confidence high, file, line 18, node, route, flow, fixable, ignored false, category bug, id', () => {
    const f = only(run(golden()));
    expect(f).toMatchObject({
      id: ID,
      rule: 'no-json-on-204',
      category: 'bug',
      source: 'rec',
      severity: 'high',
      confidence: 'high',
      file: 'client/src/api.js',
      line: 18,
      nodeId: NODE,
      routeNodeId: ROUTE,
      flowId: FLOW,
      fixable: true,
      ignored: false,
    });
  });

  it('exit2 message: code rule.noJson204, args [<METHOD> <route>, <file>:<line>] (a code and args, never a sentence)', () => {
    expect(only(run(golden())).message).toEqual({ code: 'rule.noJson204', args: ['DELETE /api/messages/:id', 'client/src/api.js:18'] });
  });

  it('exit2 candidates: [guard-status, drop-json] in this order; each target = the finding file/line/nodeId; message code + args [function name, file:line]', () => {
    const f = only(run(golden()));
    const target = { file: 'client/src/api.js', line: 18, nodeId: NODE };
    expect(f.candidates).toEqual([
      { id: 'guard-status', message: { code: 'fix.guard204', args: ['deleteMessage', 'client/src/api.js:18'] }, target },
      { id: 'drop-json', message: { code: 'fix.dropJson', args: ['deleteMessage', 'client/src/api.js:18'] }, target },
    ]);
  });

  it('exit2 evidence: graph refs (route node id, client node id) + recording refs (flow id, action id a2); refs are ids, nothing else', () => {
    const f = only(run(golden()));
    expect(f.evidence).toHaveLength(4);
    expect(sortRefs(f.evidence)).toEqual(sortRefs([...graphRefs, { kind: 'recording', ref: FLOW }, { kind: 'recording', ref: 'a2' }]));
  });

  it('exit2 link: the recorded step is link trace, so the finding says link trace', () => {
    expect(only(run(golden())).link).toBe('trace');
  });

  it('exit2 clean run: no diagnostic of ours (no suppression, no warning) and the whole result passes FindingsResultSchema, schemaVersion 1', () => {
    const r = run(golden());
    expect(r.diagnostics).toEqual([]);
    expect(r.schemaVersion).toBe(1);
    expect(FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it('exit2 no recording: one finding, source code, med/med, line 15 (the function start), graph evidence only, no link, same id', () => {
    const f = only(run());
    expect(f).toMatchObject({ id: ID, rule: 'no-json-on-204', source: 'code', severity: 'med', confidence: 'med', file: 'client/src/api.js', line: 15, nodeId: NODE, routeNodeId: ROUTE, flowId: FLOW, fixable: true, ignored: false, category: 'bug' });
    expect(f.link).toBeUndefined();
    expect(f.evidence).toEqual(expect.arrayContaining(graphRefs));
    expect(f.evidence).toHaveLength(2);
    expect(f.evidence.every((e) => e.kind === 'graph')).toBe(true);
    expect(f.message).toEqual({ code: 'rule.noJson204', args: ['DELETE /api/messages/:id', 'client/src/api.js:15'] });
    expect(f.candidates.map((c) => [c.id, c.target.line, c.message.args])).toEqual([['guard-status', 15, ['deleteMessage', 'client/src/api.js:15']], ['drop-json', 15, ['deleteMessage', 'client/src/api.js:15']]]);
    expect(run().diagnostics).toEqual([]);
  });

  it('exit2 the app copes (204, no JSON client error, node health ok): ZERO findings and ONE finding.suppressed (info, args [rule, nodeId])', () => {
    const r = run(copingRecording());
    expect(r.findings).toEqual([]);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', NODE] });
  });

  it('exit2 copes also when the node health is still error but no JSON error is on the node (the error list decides, spec "NO JSON client error on the node")', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    const r = run(rec);
    expect(r.findings).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });

  it('exit2 a client error that is NOT about JSON (TypeError) on the node: the 204 flow was exercised and the app copes -> suppressed, no finding', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: 'TypeError: x is not a function', file: 'client/src/api.js', line: 18, nodeId: NODE }];
    const r = run(rec);
    expect(r.findings).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });

  it('exit2 "JSON" is case-sensitive: a message with only lowercase "json" is not a JSON error', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: "Failed to execute 'json' on 'Response'", file: 'client/src/api.js', line: 18, nodeId: NODE }];
    const r = run(rec);
    expect(r.findings).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });

  it('exit2 a JSON error on ANOTHER node does not count for this node (it is about getMessages, not deleteMessage): suppressed', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 3, nodeId: 'client:client/src/api.js#getMessages' }];
    const r = run(rec);
    expect(r.findings).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });

  it('exit2 the recording did not exercise the flow (only the POST and GET flows): the static guess stays, source code med/med, no suppression', () => {
    const rec = golden();
    rec.flows = rec.flows.filter((f) => f.flowId !== FLOW);
    const f = only(run(rec));
    expect(f).toMatchObject({ source: 'code', severity: 'med', confidence: 'med', line: 15 });
    expect(run(rec).diagnostics).toEqual([]);
  });

  it('exit2 a recorded flow that is not a clean 204 (client->app httpStatus 500): treated as not exercised, the static guess with confidence LOW (med severity, line 15)', () => {
    const rec = golden();
    appStep(deleteFlow(rec)).httpStatus = 500;
    const r = run(rec);
    expect(only(r)).toMatchObject({ source: 'code', severity: 'med', confidence: 'low', line: 15 });
    expect(r.diagnostics.map((d) => d.code)).not.toContain('finding.suppressed');
  });

  it('exit2 a recorded step with status error (client->app step, httpStatus still 204): not a 204 case -> static guess, confidence low', () => {
    const rec = golden();
    appStep(deleteFlow(rec)).status = 'error';
    expect(only(run(rec))).toMatchObject({ source: 'code', severity: 'med', confidence: 'low', line: 15 });
  });

  it('exit2 a recorded step with status error on ANOTHER step of the flow (the table step): "a step with status error" -> static guess, confidence low', () => {
    const rec = golden();
    const steps = deleteFlow(rec).steps;
    (steps[steps.length - 1] as { status: string }).status = 'error';
    expect(only(run(rec))).toMatchObject({ source: 'code', severity: 'med', confidence: 'low' });
  });

  it('exit2 a recorded client->app step with NO httpStatus (!= 204): not a 204 case -> static guess, confidence low', () => {
    const rec = golden();
    delete (appStep(deleteFlow(rec)) as { httpStatus?: number }).httpStatus;
    expect(only(run(rec))).toMatchObject({ source: 'code', confidence: 'low' });
  });

  it('exit2 link time: the recorded step is link time -> source rec, severity high, confidence MED', () => {
    const rec = golden();
    appStep(deleteFlow(rec)).link = 'time';
    const f = only(run(rec));
    expect(f).toMatchObject({ source: 'rec', severity: 'high', confidence: 'med', line: 18, link: 'time' });
  });
});

describe('exit criterion 2: ignore entries (B5 matching: rule and file equal; line absent or equal)', () => {
  const base = { rule: 'no-json-on-204', file: 'client/src/api.js', by: 'dev', at: '2026-11-26' };
  it('exit2 ignore happy-path: an entry for rule + file (no line) -> the finding stays in the list with ignored true', () => {
    const f = only(run(golden(), [base]));
    expect(f.ignored).toBe(true);
    expect(f.id).toBe(ID);
  });
  it('exit2 ignore with the right line (18, the rec line) -> ignored true', () => {
    expect(only(run(golden(), [{ ...base, line: 18 }])).ignored).toBe(true);
  });
  it('exit2 ignore with the WRONG line (15 while the finding is on 18) -> ignored false', () => {
    expect(only(run(golden(), [{ ...base, line: 15 }])).ignored).toBe(false);
  });
  it('exit2 ignore matches the code finding by ITS line: line 15 matches without a recording, line 18 does not', () => {
    expect(only(run(undefined, [{ ...base, line: 15 }])).ignored).toBe(true);
    expect(only(run(undefined, [{ ...base, line: 18 }])).ignored).toBe(false);
  });
  it('exit2 ignore needs the same rule and the same file: other rule, other file, other case, a leading ./ -> not ignored', () => {
    for (const e of [{ ...base, rule: 'other-rule' }, { ...base, file: 'client/src/other.js' }, { ...base, file: 'Client/src/api.js' }, { ...base, file: './client/src/api.js' }, { ...base, file: 'client/src/api.js ' }]) {
      expect(only(run(golden(), [e])).ignored, JSON.stringify(e)).toBe(false);
    }
  });
  it('exit2 ignore: several entries, one of them matches -> ignored true; an empty list -> false', () => {
    expect(only(run(golden(), [{ ...base, file: 'x.js' }, { ...base, line: 99 }, base])).ignored).toBe(true);
    expect(only(run(golden(), [])).ignored).toBe(false);
  });
  it('E65 an ignore entry for a finding that no longer exists is kept silently: same findings, no diagnostic, no throw', () => {
    const plain = run(golden());
    const withOld = run(golden(), [{ ...base, file: 'gone/file.js', line: 3 }, { ...base, rule: 'old-rule' }]);
    expect(withOld).toEqual(plain);
  });
  it('E65 an ignore entry also does nothing for a suppressed finding (zero findings stay zero, one finding.suppressed)', () => {
    const r = run(copingRecording(), [base]);
    expect(r.findings).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });
});

describe('E61 one client function used by two 204 routes: two findings (one per pair)', () => {
  const graph = () => handGraph([{ fn: 'removeAny', line: 10, path: '/api/a/:id' }, { fn: 'removeAny', line: 10, path: '/api/b/:id' }]);
  it('E61 happy-path: two findings, ids no-json-on-204:<node>:<route>, each with its own route and flow, same file and line, sorted by id', () => {
    const r = findFindings({ graph: graph() });
    const n = 'client:client/src/api.js#removeAny';
    expect(r.findings.map((f) => [f.id, f.routeNodeId, f.flowId, f.nodeId, f.file, f.line])).toEqual([
      [`no-json-on-204:${n}:route:DELETE /api/a/:id`, 'route:DELETE /api/a/:id', 'request:DELETE /api/a/:id', n, 'client/src/api.js', 10],
      [`no-json-on-204:${n}:route:DELETE /api/b/:id`, 'route:DELETE /api/b/:id', 'request:DELETE /api/b/:id', n, 'client/src/api.js', 10],
    ]);
    expect(new Set(r.findings.map((f) => f.id)).size).toBe(2);
    expect(r.findings.map((f) => f.message.args[0])).toEqual(['DELETE /api/a/:id', 'DELETE /api/b/:id']);
  });
  it('E61 with a recording that proves only ONE of the two routes: one rec/high and one code/med, rec first (severity sort)', () => {
    const g = graph();
    const rec = handRecording([{ flowId: 'request:DELETE /api/b/:id', fnId: 'client:client/src/api.js#removeAny', httpStatus: 204, errors: [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 12, nodeId: 'client:client/src/api.js#removeAny' }] }]);
    const r = findFindings({ graph: g, recording: rec });
    expect(r.findings.map((f) => [f.routeNodeId, f.source, f.severity, f.confidence, f.line])).toEqual([
      ['route:DELETE /api/b/:id', 'rec', 'high', 'high', 12],
      ['route:DELETE /api/a/:id', 'code', 'med', 'med', 10],
    ]);
  });
});

describe('the rule needs ALL of: route statuses contain 204, the client function parsesJson === true', () => {
  it('rule: no parsesJson (undefined or false) -> no finding, and no diagnostic', () => {
    for (const parsesJson of [false]) expect(findFindings({ graph: handGraph([{ fn: 'f', path: '/x', parsesJson }]) })).toEqual({ schemaVersion: 1, findings: [], diagnostics: [] });
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    delete g.nodes.find((n) => n.id.startsWith('client:'))!.meta;
    expect(findFindings({ graph: g }).findings).toEqual([]);
  });
  it('A1 rule: only 204 is covered: statuses [200], [205], [304], [], [201, 404] and a missing meta give no finding', () => {
    for (const statuses of [[200], [205], [304], [], [201, 404]]) expect(findFindings({ graph: handGraph([{ fn: 'f', path: '/x', statuses }]) }).findings, JSON.stringify(statuses)).toEqual([]);
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    delete g.nodes.find((n) => n.id.startsWith('route:'))!.meta;
    expect(findFindings({ graph: g }).findings).toEqual([]);
  });
  it('rule: 204 among other statuses ([200, 204]) still counts', () => {
    expect(findFindings({ graph: handGraph([{ fn: 'f', path: '/x', statuses: [200, 204] }]) }).findings).toHaveLength(1);
  });
  it('rule: a flow of kind render is not a request flow: no finding', () => {
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    g.flows[0]!.kind = 'render';
    expect(findFindings({ graph: g }).findings).toEqual([]);
  });
});

describe('E66 the client error line is smaller than the function start line, or missing: fall back to the node file:line', () => {
  const withError = (e: { line?: number; file?: string }) => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: 'Unexpected end of JSON input', nodeId: NODE, ...e }];
    return only(run(rec));
  };
  it('E66 line 3 (< 15): the finding is still rec/high but file:line is the node start, client/src/api.js:15', () => {
    expect(withError({ file: 'client/src/api.js', line: 3 })).toMatchObject({ source: 'rec', severity: 'high', confidence: 'high', file: 'client/src/api.js', line: 15 });
  });
  it('E66 line 0 (allowed by the recording schema): fallback 15', () => {
    expect(withError({ file: 'client/src/api.js', line: 0 }).line).toBe(15);
  });
  it('E66 line missing (file given): fallback 15; file and line both missing: fallback client/src/api.js:15', () => {
    expect(withError({ file: 'client/src/api.js' })).toMatchObject({ file: 'client/src/api.js', line: 15 });
    expect(withError({})).toMatchObject({ file: 'client/src/api.js', line: 15 });
  });
  it('E66 boundary: a line equal to the function start (15) is kept; one after it (16) too', () => {
    expect(withError({ file: 'client/src/api.js', line: 15 }).line).toBe(15);
    expect(withError({ file: 'client/src/api.js', line: 16 }).line).toBe(16);
  });
  it('E66 the targets and the message follow the fallback line', () => {
    const f = withError({ file: 'client/src/api.js', line: 3 });
    expect(f.message.args[1]).toBe('client/src/api.js:15');
    expect(f.candidates.every((c) => c.target.line === 15 && c.target.file === 'client/src/api.js')).toBe(true);
  });
});

describe('E68 more than one JSON client error on the node: the first by recording order', () => {
  it('E68 two JSON errors in the same flow: the first one (line 20) wins, not the lowest line and not the last', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [
      { message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 20, nodeId: NODE },
      { message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18, nodeId: NODE },
    ];
    const f = only(run(rec));
    expect(f.line).toBe(20);
  });
  it('E68 a non-JSON error first, then JSON errors: the first JSON error counts', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [
      { message: 'TypeError: boom', file: 'client/src/api.js', line: 16, nodeId: NODE },
      { message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 19, nodeId: NODE },
      { message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 17, nodeId: NODE },
    ];
    expect(only(run(rec)).line).toBe(19);
  });
  it('E68 still ONE finding (not one per error)', () => {
    const rec = golden();
    const e = { message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18, nodeId: NODE };
    deleteFlow(rec).clientErrors = [e, { ...e }, { ...e, line: 19 }];
    expect(run(rec).findings).toHaveLength(1);
  });
});

describe('E70 recording present but truncated: still used', () => {
  it('E70 truncated true with the DELETE flow present: still rec/high, line 18, no extra diagnostic', () => {
    const rec = golden();
    rec.truncated = true;
    const r = run(rec);
    expect(only(r)).toMatchObject({ source: 'rec', severity: 'high', confidence: 'high', line: 18 });
    expect(r.diagnostics).toEqual([]);
  });
  it('E70 truncated true and the DELETE flow missing: just "did not exercise" -> code/med/med, line 15, no throw', () => {
    const rec = golden();
    rec.truncated = true;
    rec.flows = [];
    rec.actions = [];
    expect(only(run(rec))).toMatchObject({ source: 'code', severity: 'med', confidence: 'med', line: 15 });
  });
  it('E70 truncated true with a coping flow: suppressed as usual', () => {
    const rec = copingRecording();
    rec.truncated = true;
    expect(run(rec).diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });
});

describe('E63 a recording from another project (flow ids and node ids not in the graph)', () => {
  it('E63 flows and nodes the graph does not have are ignored without a throw: the static guess is all we get (code/med/med), no diagnostic', () => {
    const rec = handRecording([
      { flowId: 'request:DELETE /api/other/:id', fnId: 'client:web/x.js#other', httpStatus: 204, errors: [{ message: 'Unexpected end of JSON input', file: 'web/x.js', line: 3, nodeId: 'client:web/x.js#other' }] },
      { flowId: null, fnId: 'client:web/y.js#y', httpStatus: 200 },
    ]);
    rec.health = [{ nodeId: 'client:web/x.js#other', status: 'error', hits: 1, p95Ms: 5 }];
    const r = run(rec);
    expect(only(r)).toMatchObject({ source: 'code', severity: 'med', confidence: 'med', line: 15 });
    expect(r.diagnostics).toEqual([]);
  });
  it('E63 the golden recording against a graph from another project (todo-clean): zero findings, no throw', () => {
    expect(findFindings({ graph: graphOf('todo-clean'), recording: golden() })).toEqual({ schemaVersion: 1, findings: [], diagnostics: [] });
  });
  it('E63 a JSON error placed on a node id the graph does not have does not become a finding for deleteMessage', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 18, nodeId: 'client:somewhere/else.js#nope' }];
    const r = run(rec);
    expect(r.findings).toEqual([]); // the flow was exercised and the error is not on our node: the app copes
    expect(r.diagnostics.map((d) => d.code)).toEqual(['finding.suppressed']);
  });
});

describe('order: sorted by severity (high first), confidence, file, line, id; ignoring does not move a finding', () => {
  // three pairs in one graph: A proven (rec high/high), B static (code med/med), C recorded as 500 (code med/low)
  const pairs = [
    { fn: 'fa', file: 'client/src/z.js', line: 40, path: '/a' },
    { fn: 'fb', file: 'client/src/b.js', line: 7, path: '/b' },
    { fn: 'fc', file: 'client/src/a.js', line: 3, path: '/c' },
  ];
  const rec = () =>
    handRecording([
      { flowId: 'request:DELETE /a', fnId: 'client:client/src/z.js#fa', httpStatus: 204, errors: [{ message: 'Unexpected end of JSON input', file: 'client/src/z.js', line: 41, nodeId: 'client:client/src/z.js#fa' }] },
      { flowId: 'request:DELETE /c', fnId: 'client:client/src/a.js#fc', httpStatus: 500 },
    ]);
  it('order: rec/high first although its file sorts last; then med/med; then med/low even though its file sorts first', () => {
    const r = findFindings({ graph: handGraph(pairs), recording: rec() });
    expect(r.findings.map((f) => [f.nodeId.split('#')[1], f.severity, f.confidence])).toEqual([['fa', 'high', 'high'], ['fb', 'med', 'med'], ['fc', 'med', 'low']]);
  });
  it('order: same severity and confidence -> file, then line (numeric: 3 before 12, not as text), then id', () => {
    const g = handGraph([
      { fn: 'p', file: 'client/src/b.js', line: 5, path: '/p' },
      { fn: 'q', file: 'client/src/a.js', line: 12, path: '/q' },
      { fn: 'r', file: 'client/src/a.js', line: 3, path: '/r' },
      { fn: 's', file: 'client/src/a.js', line: 3, path: '/s' },
    ]);
    expect(findFindings({ graph: g }).findings.map((f) => [f.file, f.line, f.nodeId.split('#')[1]])).toEqual([
      ['client/src/a.js', 3, 'r'],
      ['client/src/a.js', 3, 's'],
      ['client/src/a.js', 12, 'q'],
      ['client/src/b.js', 5, 'p'],
    ]);
  });
  it('order: ignored findings keep their sort position (ignoring the first, the middle or the last never reorders)', () => {
    const plain = findFindings({ graph: handGraph(pairs), recording: rec() });
    const ids = plain.findings.map((f) => f.id);
    for (const [i, f] of plain.findings.entries()) {
      const r = findFindings({ graph: handGraph(pairs), recording: rec(), ignore: [{ rule: 'no-json-on-204', file: f.file, by: 'dev', at: '2026-11-26' }] });
      expect(r.findings.map((x) => x.id), `ignore #${i}`).toEqual(ids);
      expect(r.findings.map((x) => x.ignored)).toEqual(ids.map((_, k) => k === i));
    }
  });
  it('order: input order does not matter (the graph flows reversed give the same list)', () => {
    const g1 = handGraph(pairs);
    const g2 = handGraph(pairs);
    g2.flows.reverse();
    expect(findFindings({ graph: g2, recording: rec() })).toEqual(findFindings({ graph: g1, recording: rec() }));
  });
});

describe('sanity of the helpers (these pass today and keep the test data honest)', () => {
  it('golden: has the DELETE flow with client->app 204 ok, the JSON error on deleteMessage (client/src/api.js:18), node health error', () => {
    const rec = golden();
    expect(appStep(deleteFlow(rec))).toMatchObject({ from: NODE, to: APP, httpStatus: 204, status: 'ok' });
    expect(deleteFlow(rec).clientErrors).toEqual([expect.objectContaining({ nodeId: NODE, file: 'client/src/api.js', line: 18, message: expect.stringContaining('Unexpected end of JSON input') })]);
    expect(rec.health.find((h) => h.nodeId === NODE)?.status).toBe('error');
    setHealth(rec, NODE, 'ok');
    expect(clone(rec).health.find((h) => h.nodeId === NODE)?.status).toBe('ok');
  });
});
