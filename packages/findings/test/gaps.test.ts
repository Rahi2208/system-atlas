// M4.1 pass 2 (tester): tests for the gaps the reviewer found (M-1, M-2, B-1, B-4, B-8, B-9) = amendments A-M4.1-11, -12, -13, -15, -16.
// Linux only for now (CI is unavailable). Pure functions: no path, no port, no browser, milliseconds.
// Every test name starts with the amendment id. "RED" = new behavior the code does not have yet (on purpose); "GREEN" = the code already complies.
// Recordings are the golden `fixtures/team-chat/expected-recording.json`, edited as copies in memory.
import { describe, expect, it } from 'vitest';
import { FindingsResultSchema, GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Finding, RecordedFlow, RuntimeRecording } from '@system-atlas/schema';
import { findFindings } from '../src/index.ts';
import { FLOW, NODE, ROUTE, appStep, clone, deleteFlow, golden, graphOf, handGraph } from './helpers.ts';

const run = (recording?: RuntimeRecording) => findFindings({ graph: graphOf('team-chat'), ...(recording ? { recording } : {}) });
const one = (r: { findings: unknown[] }): Finding => {
  expect(r.findings).toHaveLength(1);
  return r.findings[0] as Finding;
};
const JSON_MSG = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";
const HTML_500_MSG = `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`;
const err = (over: Record<string, unknown> = {}) => ({ message: JSON_MSG, file: 'client/src/api.js', line: 18, nodeId: NODE, ...over });
const flowOf = (r: RuntimeRecording, actionId: string, flowId: string | null): RecordedFlow => {
  const f = r.flows.find((x) => x.actionId === actionId && x.flowId === flowId);
  if (!f) throw new Error(`golden has no flow ${actionId} ${flowId}`);
  return f;
};
const nullFlow = (actionId: string, errors: RecordedFlow['clientErrors']): RecordedFlow => ({ actionId, flowId: null, steps: [], clientErrors: errors });
/** the edited copy must still be a valid recording (so the test is about the engine, not about a broken input) */
const valid = (r: RuntimeRecording): RuntimeRecording => RuntimeRecordingSchema.parse(clone(r));
const copes = (r: ReturnType<typeof run>) => {
  expect(r.findings).toEqual([]);
  expect(r.diagnostics).toEqual([{ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', NODE] }]);
};
const recHigh = (f: Finding) => expect(f).toMatchObject({ source: 'rec', severity: 'high', confidence: 'high', file: 'client/src/api.js', line: 18, nodeId: NODE });

describe('A-M4.1-11 (M-2): a JSON error counts only in this finding flow, or in the flowId:null flow of the SAME action', () => {
  it('A-M4.1-11 GREEN positive: the error sits in the recorded DELETE flow itself -> rec/high/high', () => {
    recHigh(one(run(valid(golden()))));
  });
  it('A-M4.1-11 GREEN positive: the error sits in a flowId:null flow of the same action (a2) -> rec/high/high, action ref a2', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    rec.flows.push(nullFlow('a2', [err()]));
    const f = one(run(valid(rec)));
    recHigh(f);
    expect(f.evidence).toContainEqual({ kind: 'recording', ref: 'a2' });
  });
  it('A-M4.1-11 RED: the error (same node, JSON) sits in the flow of ANOTHER route (POST, action a1) -> copes: zero findings + one finding.suppressed', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    flowOf(rec, 'a1', 'request:POST /api/messages').clientErrors = [err()];
    copes(run(valid(rec)));
  });
  it('A-M4.1-11 RED: an HTML-500-style JSON error ("<!DOCTYPE ... is not valid JSON") on the shared node, in another route flow (GET) -> copes', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    flowOf(rec, 'a1', 'request:GET /api/messages').clientErrors = [err({ message: HTML_500_MSG, line: 4 })];
    copes(run(valid(rec)));
  });
  it('A-M4.1-11 RED: the error sits in a flowId:null flow of ANOTHER action (a1) -> copes', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    rec.flows.push(nullFlow('a1', [err()]));
    copes(run(valid(rec)));
  });
  it('A-M4.1-11 RED: errors in another route flow AND in the own flow: only the own one counts, so file:line is the own error (18), not the earlier foreign one (99)', () => {
    const rec = golden();
    flowOf(rec, 'a1', 'request:GET /api/messages').clientErrors = [err({ message: HTML_500_MSG, line: 99 })]; // the GET flow comes BEFORE the DELETE flow
    expect(rec.flows.findIndex((f) => f.flowId === 'request:GET /api/messages')).toBeLessThan(rec.flows.findIndex((f) => f.flowId === FLOW));
    recHigh(one(run(valid(rec))));
  });
  it('A-M4.1-11 RED: errors in a null flow of another action AND in the own flow: only the own one counts (line 18, not 99)', () => {
    const rec = golden();
    rec.flows.unshift(nullFlow('a1', [err({ line: 99 })]));
    recHigh(one(run(valid(rec))));
  });
  it('A-M4.1-11 GREEN: a foreign error that does not count must not change the output of a coping run apart from the one suppression (deterministic, same twice)', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [];
    expect(JSON.stringify(run(rec))).toBe(JSON.stringify(run(clone(rec))));
  });
});

describe('A-M4.1-12 (B-1): an unusable error file falls back to the node file:line (client/src/api.js:15); a normal relative file stays', () => {
  const FALLBACK = { source: 'rec', severity: 'high', confidence: 'high', file: 'client/src/api.js', line: 15, nodeId: NODE };
  const bad: [string, string, 'RED' | 'GREEN'][] = [
    ['absolute posix', '/home/u/app/client/src/api.js', 'GREEN'],
    ['UNC', '\\\\srv\\share\\api.js', 'GREEN'],
    ['drive, backslash', 'C:\\x\\api.js', 'GREEN'],
    ['drive, slash, lower case', 'c:/x/api.js', 'GREEN'],
    ['FILE:/// upper case', 'FILE:///x/api.js', 'RED'],
    ['file:x without slashes', 'file:x', 'GREEN'],
    ['<copy> sentinel', '<copy>/client/src/api.js', 'GREEN'],
    ['a>b', 'a>b', 'GREEN'],
    ['~/x at the start', '~/x/api.js', 'RED'],
    ['../../x', '../../x/api.js', 'RED'],
    ['a/../../x', 'a/../../x/api.js', 'RED'],
    ['%2Fhome%2Fu', '%2Fhome%2Fu%2Fapi.js', 'RED'],
    ['%2f lower case', '%2f', 'RED'],
    ['%2f inside a name', 'client%2fsrc/api.js', 'RED'],
    ['%5C', '%5C', 'RED'],
    ['%5c lower case', 'client%5csrc%5capi.js', 'RED'],
    ['513 characters', `${'a'.repeat(510)}.js`, 'RED'],
  ];
  for (const [label, file, colour] of bad) {
    it(`A-M4.1-12 ${colour}: ${label} -> still rec/high/high, but file:line = the node's own client/src/api.js:15, and the result stays path-free and schema valid`, () => {
      const rec = golden();
      deleteFlow(rec).clientErrors = [err({ file, line: 18 })];
      const r = run(rec); // not re-parsed with the recording schema on purpose: the 513 case is longer than the schema allows
      const f = one(r);
      expect(f).toMatchObject(FALLBACK);
      expect(f.message.args).toEqual(['DELETE /api/messages/:id', 'client/src/api.js:15']);
      expect(f.candidates.map((c) => c.target)).toEqual([{ file: 'client/src/api.js', line: 15, nodeId: NODE }, { file: 'client/src/api.js', line: 15, nodeId: NODE }]);
      expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).not.toThrow();
      expect(JSON.stringify(r)).not.toContain(file.slice(0, 40));
    });
  }
  it('A-M4.1-12 GREEN: a normal relative file (client/src/api.js, line 18) stays', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [err()];
    expect(one(run(rec))).toMatchObject({ file: 'client/src/api.js', line: 18 });
  });
  it('A-M4.1-12 GREEN: ".." is a path PART only: "client/v1..2/api.js" is usable, so it is kept (reading of "a .. path part", listed as ambiguous in 03-tests.md)', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [err({ file: 'client/v1..2/api.js', line: 30 })];
    expect(one(run(rec))).toMatchObject({ file: 'client/v1..2/api.js', line: 30 });
  });
  it('A-M4.1-12 GREEN: a 512-character relative file is the longest usable one', () => {
    const rec = golden();
    const file = `${'a'.repeat(509)}.js`;
    expect(file).toHaveLength(512);
    deleteFlow(rec).clientErrors = [err({ file, line: 30 })];
    expect(one(run(rec))).toMatchObject({ file, line: 30 });
  });
});

describe('A-M4.1-13 (B-4): a client node without a file uses the route node file:line; both empty -> no finding + finding.suppressed [rule, nodeId]', () => {
  const FN = 'client:client/src/api.js#f';
  const graphWith = (clientFile: string | undefined, routeFile: string) => {
    const g = handGraph([{ fn: 'f', path: '/x', line: 10 }]); // route node file is server/routes.js:20
    const c = g.nodes.find((n) => n.id === FN);
    const r = g.nodes.find((n) => n.id.startsWith('route:'));
    if (!c || !r) throw new Error('hand graph changed');
    if (clientFile === undefined) delete (c as { file?: string }).file;
    else c.file = clientFile;
    r.file = routeFile;
    return g;
  };
  for (const [label, file] of [['empty string', ''], ['missing property', undefined]] as const) {
    it(`A-M4.1-13 RED: client node file ${label}, no recording -> one code/med/med finding at the ROUTE node server/routes.js:20, never file ''`, () => {
      const r = findFindings({ graph: graphWith(file, 'server/routes.js:20') });
      const f = one(r);
      expect(f).toMatchObject({ source: 'code', severity: 'med', confidence: 'med', file: 'server/routes.js', line: 20, nodeId: FN });
      expect(f.message.args[1]).toBe('server/routes.js:20');
      expect(f.candidates.map((c) => [c.target.file, c.target.line])).toEqual([['server/routes.js', 20], ['server/routes.js', 20]]);
      expect(FindingsResultSchema.parse(JSON.parse(JSON.stringify(r))).findings.every((x) => x.file !== '')).toBe(true);
    });
  }
  it('A-M4.1-13 RED: client node without a file AND a recording with a JSON error that has no file/line -> rec/high/high at the route node file:line', () => {
    const g = graphWith('', 'server/routes.js:20');
    const rec = handRecordingFor();
    const f = one(findFindings({ graph: g, recording: rec }));
    expect(f).toMatchObject({ source: 'rec', severity: 'high', file: 'server/routes.js', line: 20 });
  });
  it('A-M4.1-13 RED: both files empty -> NO finding, exactly one finding.suppressed with args [rule, nodeId]', () => {
    const r = findFindings({ graph: graphWith('', '') });
    expect(r.findings).toEqual([]);
    expect(r.diagnostics).toEqual([{ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', FN] }]);
  });
  it('A-M4.1-13 RED: both files empty, with a recording that proves the failure -> still no finding, still one suppression (the schema never sees file "")', () => {
    const r = findFindings({ graph: graphWith('', ''), recording: handRecordingFor() });
    expect(r.findings).toEqual([]);
    expect(r.diagnostics).toEqual([{ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', FN] }]);
    expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).not.toThrow();
  });
  it('A-M4.1-13 GREEN: a client node WITH a file is unchanged (client/src/api.js:10, not the route file)', () => {
    expect(one(findFindings({ graph: graphWith('client/src/api.js:10', 'server/routes.js:20') }))).toMatchObject({ file: 'client/src/api.js', line: 10 });
  });
});

/** a recording for the hand graph (flow request:DELETE /x, clean 204 + a JSON error with no file and no line on node f) */
function handRecordingFor(): RuntimeRecording {
  const rec = golden();
  const f = deleteFlow(rec);
  const FN = 'client:client/src/api.js#f';
  f.flowId = 'request:DELETE /x';
  f.steps = f.steps.map((s) => ({ ...s, from: s.from === NODE ? FN : s.from, to: s.to === NODE ? FN : s.to }));
  f.clientErrors = [{ message: JSON_MSG, nodeId: FN }];
  rec.flows = [f];
  return rec;
}

describe('A-M4.1-15 (B-9): repeated client->app steps in one recorded flow: a step in error always wins; otherwise ANY step with httpStatus 204 makes it clean', () => {
  /** replace the single client->app step of the DELETE flow by these variants, in this order */
  const withSteps = (variants: { status: 'ok' | 'error'; httpStatus?: number }[]): RuntimeRecording => {
    const rec = golden();
    const f = deleteFlow(rec);
    const base = appStep(f);
    const at = f.steps.indexOf(base);
    const made = variants.map((v) => {
      const { httpStatus: _drop, ...rest } = base;
      void _drop;
      return { ...rest, status: v.status, ...(v.httpStatus === undefined ? {} : { httpStatus: v.httpStatus }) };
    });
    f.steps = [...f.steps.slice(0, at), ...made, ...f.steps.slice(at + 1)];
    return valid(rec);
  };
  const notClean = { source: 'code', severity: 'med', confidence: 'low', line: 15 };
  it('A-M4.1-15 GREEN: [error 500, ok 204] -> a step in error wins: not clean -> code/med/low', () => {
    expect(one(run(withSteps([{ status: 'error', httpStatus: 500 }, { status: 'ok', httpStatus: 204 }])))).toMatchObject(notClean);
  });
  it('A-M4.1-15 GREEN: [ok 204, error 500] -> not clean -> code/med/low', () => {
    expect(one(run(withSteps([{ status: 'ok', httpStatus: 204 }, { status: 'error', httpStatus: 500 }])))).toMatchObject(notClean);
  });
  it('A-M4.1-15 GREEN: [ok 204, ok 204] -> clean: rec/high/high (the golden JSON error is on the node)', () => {
    recHigh(one(run(withSteps([{ status: 'ok', httpStatus: 204 }, { status: 'ok', httpStatus: 204 }]))));
  });
  it('A-M4.1-15 RED: [ok 500, ok 204] (no step in error) -> ANY step is 204 -> clean: rec/high/high', () => {
    recHigh(one(run(withSteps([{ status: 'ok', httpStatus: 500 }, { status: 'ok', httpStatus: 204 }]))));
  });
  it('A-M4.1-15 GREEN: [ok 204, ok 500] (no step in error) -> clean: rec/high/high', () => {
    recHigh(one(run(withSteps([{ status: 'ok', httpStatus: 204 }, { status: 'ok', httpStatus: 500 }]))));
  });
  it('A-M4.1-15 RED: [ok without httpStatus, ok 204] -> clean (a missing httpStatus is only "not 204" for THAT step): rec/high/high', () => {
    recHigh(one(run(withSteps([{ status: 'ok' }, { status: 'ok', httpStatus: 204 }]))));
  });
  it('A-M4.1-15 GREEN: [ok 204, ok without httpStatus] -> clean: rec/high/high', () => {
    recHigh(one(run(withSteps([{ status: 'ok', httpStatus: 204 }, { status: 'ok' }]))));
  });
  it('A-M4.1-15 GREEN: [ok without httpStatus] alone -> not 204 -> code/med/low', () => {
    expect(one(run(withSteps([{ status: 'ok' }])))).toMatchObject(notClean);
  });
  it('A-M4.1-15 RED: repeated steps and the app copes (no JSON error), [ok 500, ok 204] -> clean 204 -> suppressed, not a static guess', () => {
    const rec = withSteps([{ status: 'ok', httpStatus: 500 }, { status: 'ok', httpStatus: 204 }]);
    deleteFlow(rec).clientErrors = [];
    copes(run(rec));
  });
});

describe('B-8 duplicate node ids in a Graph: deterministic, the LAST node with that id wins, no throw (spec silent: the code behaviour is pinned here as a reading, see 03-tests.md)', () => {
  it('B-8 GREEN: two client nodes with the same id; the last one (line 30, parsesJson true) wins -> one finding at line 30', () => {
    const g = handGraph([{ fn: 'f', path: '/x', line: 10 }]);
    const first = g.nodes.find((n) => n.id === 'client:client/src/api.js#f');
    if (!first) throw new Error('hand graph changed');
    g.nodes.push({ ...clone(first), file: 'client/src/api.js:30' });
    const a = findFindings({ graph: g });
    expect(one(a)).toMatchObject({ line: 30 });
    expect(JSON.stringify(findFindings({ graph: clone(g) }))).toBe(JSON.stringify(a));
  });
  it('B-8 GREEN: the last duplicate has parsesJson false -> no finding (the first one does not leak through); no throw', () => {
    const g = handGraph([{ fn: 'f', path: '/x', line: 10 }]);
    const first = g.nodes.find((n) => n.id === 'client:client/src/api.js#f');
    if (!first) throw new Error('hand graph changed');
    g.nodes.push({ ...clone(first), meta: { parsesJson: false } });
    expect(() => findFindings({ graph: g })).not.toThrow();
    expect(findFindings({ graph: g }).findings).toEqual([]);
  });
  it('B-8 GREEN: a duplicate flow id gives one finding per flow entry, ids are the same, and the output is still schema valid and the same twice', () => {
    const g = handGraph([{ fn: 'f', path: '/x', line: 10 }]);
    g.flows.push(clone(g.flows[0] as (typeof g.flows)[number]));
    const a = findFindings({ graph: g });
    expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(a)))).not.toThrow();
    expect(JSON.stringify(findFindings({ graph: clone(g) }))).toBe(JSON.stringify(a));
  });
  it('B-8 GREEN: the hand graph itself is valid (control)', () => {
    expect(() => GraphSchema.parse(handGraph([{ fn: 'f', path: '/x' }]))).not.toThrow();
  });
});

describe('B-9 / E62 bidi: a node id with bidi characters keeps them in the message args; only control characters are removed; the title is never an arg (A-M4.1-7)', () => {
  it('B-9 GREEN: id "...#del<RLO>ete<BEL>" -> fix args name "del<RLO>ete" (bidi kept, BEL gone), nodeId cleaned the same way, result schema valid', () => {
    const RLO = '\u202e';
    const g = handGraph([{ fn: `del${RLO}ete\u0007`, path: '/x', line: 10 }]);
    const node = g.nodes.find((n) => n.kind === 'client');
    if (!node) throw new Error('hand graph changed');
    node.title = `Titel${RLO}\u2066x\u2069 \u200b`;
    const r = findFindings({ graph: g });
    const f = one(r);
    expect(f.nodeId).toBe(`client:client/src/api.js#del${RLO}ete`);
    expect(f.candidates.map((c) => c.message.args[0])).toEqual([`del${RLO}ete`, `del${RLO}ete`]);
    expect(JSON.stringify(r)).not.toContain('Titel');
    expect(JSON.stringify(r)).not.toContain('\u0007');
    expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).not.toThrow();
  });
  it('B-9 GREEN: a route with bidi characters in its path keeps them in args[0] of the finding message', () => {
    const g = handGraph([{ fn: 'f', path: '/a\u202eb\u0000c', line: 10 }]);
    const f = one(findFindings({ graph: g }));
    expect(f.message.args[0]).toBe('DELETE /a\u202ebc');
  });
});

// keep the unused-import check happy for names kept for readability of the golden constants
void ROUTE;
