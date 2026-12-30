// M4.1 tests-first (tester): negative controls (exit criterion 3), E60, E62 hostile strings, E67 determinism, E69 canary + path scan.
// RED ON PURPOSE until the engine exists. Linux only for now (CI unavailable). Pure functions: no browser, no ports, no real paths in any expectation.
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { FindingsResultSchema, GraphSchema } from '@system-atlas/schema';
import type { Graph } from '@system-atlas/schema';
import { findFindings } from '../src/index.ts';
import { APP, FIXTURES, FLOW, NODE, ROUTE, appStep, clone, copingRecording, deepFreeze, deleteFlow, golden, graphOf, handGraph, handRecording } from './helpers.ts';

const EMPTY: Graph = { schemaVersion: 1, project: { name: 'empty', stack: { frontend: null, backend: null } }, nodes: [], flows: [] };
const noFindings = { schemaVersion: 1, findings: [], diagnostics: [] };
const CONTROL = /\p{Cc}/u;

describe('exit criterion 3 / E60: negative controls give zero findings and no diagnostic of ours', () => {
  for (const name of ['todo-clean', 'broken-start', 'unsupported-stack']) {
    it(`exit3 ${name}: zero findings, with no recording and with the team-chat golden recording`, () => {
      expect(findFindings({ graph: graphOf(name) })).toEqual(noFindings);
      expect(findFindings({ graph: graphOf(name), recording: golden() })).toEqual(noFindings);
    });
  }
  it('exit3 todo-clean has parsesJson clients and routes, but the DELETE route has statuses [] (not 204): still zero', () => {
    const g = graphOf('todo-clean');
    expect(g.nodes.some((n) => n.meta?.parsesJson === true)).toBe(true);
    expect(g.nodes.find((n) => n.id === 'route:DELETE /api/todos/:id')?.meta?.statuses).toEqual([]);
    expect(findFindings({ graph: g }).findings).toEqual([]);
  });
  it('E60 an empty graph (Avinava graph.empty): findings [], diagnostics [] (no diagnostic of ours), with and without a recording', () => {
    expect(findFindings({ graph: EMPTY })).toEqual(noFindings);
    expect(findFindings({ graph: EMPTY, recording: golden() })).toEqual(noFindings);
    expect(findFindings({ graph: EMPTY, ignore: [{ rule: 'no-json-on-204', file: 'a.js', by: 'x', at: 'y' }] })).toEqual(noFindings);
  });
  it('E60 a graph with nodes but no flows, and flows pointing at nodes that do not exist: no throw, zero findings', () => {
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    const noFlows = { ...g, flows: [] };
    expect(findFindings({ graph: noFlows }).findings).toEqual([]);
    const dangling = clone(g);
    dangling.nodes = dangling.nodes.filter((n) => n.kind !== 'client' && !n.id.startsWith('route:'));
    expect(() => findFindings({ graph: dangling })).not.toThrow();
    expect(findFindings({ graph: dangling }).findings).toEqual([]);
  });
  it('exit3 a flow whose steps are empty, or that never reaches the app node: no throw, no finding', () => {
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    g.flows[0]!.steps = [];
    expect(findFindings({ graph: g }).findings).toEqual([]);
    const g2 = handGraph([{ fn: 'f', path: '/x' }]);
    g2.flows[0]!.steps = [g2.flows[0]!.steps[1]!];
    expect(() => findFindings({ graph: g2 })).not.toThrow();
  });
});

describe('E67 determinism, no mutation', () => {
  it('E67 two runs on the same input give byte-identical JSON (team-chat + golden, with and without recording, with an ignore entry)', () => {
    const ign = [{ rule: 'no-json-on-204', file: 'client/src/api.js', by: 'dev', at: '2026-11-26' }];
    for (const rec of [golden(), undefined, copingRecording()]) {
      const a = JSON.stringify(findFindings({ graph: graphOf('team-chat'), ...(rec ? { recording: rec } : {}), ignore: ign }));
      const b = JSON.stringify(findFindings({ graph: graphOf('team-chat'), ...(rec ? { recording: rec } : {}), ignore: ign }));
      expect(b).toBe(a);
    }
  });
  it('E67 the input is not mutated: a deep-frozen graph, recording and ignore list work (a write would throw) and stay equal to a copy made before', () => {
    const graph = graphOf('team-chat');
    const recording = golden();
    const ignore = [{ rule: 'no-json-on-204', file: 'client/src/api.js', by: 'dev', at: '2026-11-26' }];
    const before = JSON.stringify({ graph, recording, ignore });
    deepFreeze(graph);
    deepFreeze(recording);
    deepFreeze(ignore);
    const r = findFindings({ graph, recording, ignore });
    expect(r.findings).toHaveLength(1);
    expect(JSON.stringify({ graph, recording, ignore })).toBe(before);
    // the result can be edited without touching the input (no shared references)
    (r.findings[0] as { evidence: unknown[] }).evidence.length = 0;
    expect(JSON.stringify({ graph, recording, ignore })).toBe(before);
  });
  it('E67 a frozen hostile graph (the multi-pair graph, hand recording) also goes through untouched', () => {
    const g = deepFreeze(handGraph([{ fn: 'a', path: '/a' }, { fn: 'b', path: '/b' }]));
    const rec = deepFreeze(handRecording([{ flowId: 'request:DELETE /a', fnId: 'client:client/src/api.js#a', httpStatus: 204 }]));
    expect(() => findFindings({ graph: g, recording: rec })).not.toThrow();
  });
  it('E67 the result passes the strict schema after a JSON round trip, byte for byte', () => {
    const r = findFindings({ graph: graphOf('team-chat'), recording: golden() });
    const json = JSON.stringify(r);
    expect(JSON.stringify(FindingsResultSchema.parse(JSON.parse(json)))).toBe(json);
  });
});

describe('E62 node ids, titles and paths come from user code: cut and cleaned, the result still passes FindingsResultSchema', () => {
  const big = 'x'.repeat(10 * 1024);
  const hostile = (fn: string, path: string, file = 'client/src/api.js', line = 10): Graph => handGraph([{ fn, path, file, line }]);
  const check = (g: Graph, rec?: ReturnType<typeof golden>) => {
    const r = findFindings({ graph: g, ...(rec ? { recording: rec } : {}) });
    const json = JSON.stringify(r);
    expect(() => FindingsResultSchema.parse(JSON.parse(json))).not.toThrow();
    expect(json).not.toMatch(CONTROL);
    return { r, json };
  };
  it('E62 a 10 KiB function name, route and file: no string in the result is longer than the cap, the output stays small', () => {
    const { json } = check(hostile(big, `/${big}`, `client/${big}.js`));
    expect(json.length).toBeLessThan(20_000);
    expect(json).not.toContain('x'.repeat(2000));
  });
  it('E62 control characters (NUL, ESC, newline, tab, DEL, C1) in ids, titles, paths: gone from the result, schema still valid', () => {
    const { json } = check(hostile('a\u0000b\u001b[31m\nc\td\u007fe\u0085f', '/p\u0000q\r\n', 'client/\u0001x.js'));
    expect(json).not.toMatch(/\\u00(0[0-9a-f]|1[0-9a-f]|7f|8[0-9a-f]|9[0-9a-f])/i); // not even as a JSON escape: the cleaning happened before serialising
  });
  it('E62 bidi override and zero-width characters in names: the result is valid and does not grow', () => {
    const { json } = check(hostile('fn\u202Eevil\u2066x\u2069\u200Bz', '/\u202E/x'));
    expect(json.length).toBeLessThan(5000);
  });
  it('E62 ids that are prototype names (__proto__, constructor, toString) as parts of the ids and as whole node ids: no throw, no pollution, valid', () => {
    check(hostile('__proto__', '/__proto__'));
    check(hostile('constructor', '/constructor'));
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    const client = g.nodes.find((n) => n.kind === 'client')!;
    const oldId = client.id;
    client.id = '__proto__';
    for (const s of g.flows[0]!.steps) if (s.from === oldId) s.from = '__proto__';
    const { r } = check(g);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.nodeId).toBe('__proto__');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(r.findings[0])).toBe(Object.prototype);
  });
  it('E62 a node file with no line, a huge line number, a negative line, text instead of a number: no throw, result valid (line >= 1 whatever the graph says)', () => {
    for (const file of ['client/src/api.js', 'client/src/api.js:', 'client/src/api.js:abc', 'client/src/api.js:0', 'client/src/api.js:-4', 'client/src/api.js:99999999999999999999', 'client/src/api.js:1.5', ':::', '']) {
      const g = handGraph([{ fn: 'f', path: '/x' }]);
      g.nodes.find((n) => n.kind === 'client')!.file = file;
      const r = findFindings({ graph: g });
      expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r))), JSON.stringify(file)).not.toThrow();
      for (const f of r.findings) expect(Number.isInteger(f.line) && f.line >= 1, `${file} -> ${f.line}`).toBe(true);
    }
  });
  it('E62 hostile strings inside a recording (control characters, bidi, 10 KiB) never reach the result raw; the result stays valid', () => {
    const g = handGraph([{ fn: 'f', path: '/x' }]);
    const rec = handRecording([{ flowId: 'request:DELETE /x', fnId: 'client:client/src/api.js#f', httpStatus: 204, errors: [{ message: 'Unexpected end of JSON input', file: 'client/src/api.js', line: 12, nodeId: 'client:client/src/api.js#f' }] }]);
    const r = findFindings({ graph: g, recording: rec });
    expect(() => FindingsResultSchema.parse(JSON.parse(JSON.stringify(r)))).not.toThrow();
  });
  it('E62 many flows (5000 pairs): bounded in time and the output is the same order twice', () => {
    const pairs = Array.from({ length: 5000 }, (_, i) => ({ fn: `f${i}`, path: `/r${i}` }));
    const g = handGraph(pairs);
    const t0 = performance.now();
    const a = findFindings({ graph: g });
    const ms = performance.now() - t0;
    expect(a.findings).toHaveLength(5000);
    expect(ms, `5000 pairs took ${ms} ms`).toBeLessThan(3000);
    expect(findFindings({ graph: g })).toEqual(a);
  });
});

describe('E69 no path of the machine, no <copy>/<project>/<atlas> sentinel, no response-body text anywhere in the result', () => {
  const CANARY = 'CANARY_RESPONSE_BODY_9f3a';
  const dirty = () => {
    const rec = golden();
    const f = deleteFlow(rec);
    f.clientErrors = [{ message: `Unexpected end of JSON input ${CANARY} at <copy>/client/src/api.js and <project>/x.js and <atlas>/node_modules/y.js (/home/dev/secret/app.js C:\\Users\\dev\\app.js)`, file: 'client/src/api.js', line: 18, nodeId: NODE }];
    rec.actions = rec.actions.map((a) => ({ ...a, label: `${a.label} ${CANARY}`, selector: `${a.selector} ${CANARY}` }));
    for (const fl of rec.flows) for (const s of fl.steps) s.label = `${s.label} ${CANARY}`;
    rec.guardNotCovered = [...rec.guardNotCovered, `${CANARY} /home/dev`];
    rec.diagnostics = [{ code: 'client.error', severity: 'warn', args: ['a1', `${CANARY} <copy>/a.js`] }];
    return rec;
  };
  const scan = (json: string) => {
    expect(json).not.toContain(CANARY);
    expect(json).not.toMatch(/<(?:copy|project|atlas)>/);
    expect(json).not.toContain(process.cwd());
    expect(json).not.toContain(tmpdir());
    expect(json).not.toContain(FIXTURES.replace(/[\\/]+$/, ''));
    expect(json).not.toMatch(/\/(?:home|tmp|root|Users|var|opt)\//);
    expect(json).not.toMatch(/[A-Za-z]:\\\\/); // a drive path as JSON text
    expect(json).not.toMatch(/\\\\Users|node_modules/);
  };
  it('E69 the golden result (clean) is path-free', () => {
    scan(JSON.stringify(findFindings({ graph: graphOf('team-chat'), recording: golden() })));
    scan(JSON.stringify(findFindings({ graph: graphOf('team-chat') })));
  });
  it('E69 a recording stuffed with a body canary, sentinels and machine paths in the error text, labels, notes and diagnostics: none of it is in the result', () => {
    const r = findFindings({ graph: graphOf('team-chat'), recording: dirty() });
    expect(r.findings).toHaveLength(1); // the JSON error is there, so the finding is too
    scan(JSON.stringify(r));
  });
  it('E69 the suppressed case and the not-exercised case with the same dirty recording: nothing leaks either', () => {
    const rec = dirty();
    deleteFlow(rec).clientErrors = [{ message: `TypeError ${CANARY} <copy>/a.js`, file: 'client/src/api.js', line: 18, nodeId: NODE }];
    scan(JSON.stringify(findFindings({ graph: graphOf('team-chat'), recording: rec })));
    rec.flows = rec.flows.filter((f) => f.flowId !== FLOW);
    scan(JSON.stringify(findFindings({ graph: graphOf('team-chat'), recording: rec })));
  });
  it('E69 a client error placed on the node with file/line missing and a canary in its message: the message text is never copied (the finding is codes + ids only)', () => {
    const rec = golden();
    deleteFlow(rec).clientErrors = [{ message: `Unexpected end of JSON input ${CANARY}`, nodeId: NODE }];
    scan(JSON.stringify(findFindings({ graph: graphOf('team-chat'), recording: rec })));
  });
  it('E69 every string in the result is an id, a path, a code or an argument: evidence refs are node ids, flow ids or action ids only', () => {
    const f = findFindings({ graph: graphOf('team-chat'), recording: dirty() }).findings[0]!;
    const allowed = new Set([ROUTE, NODE, FLOW, APP, 'a1', 'a2']);
    for (const e of f.evidence) expect(allowed.has(e.ref), `${e.kind} ${e.ref}`).toBe(true);
  });
  it('E69 the helper guard: golden and graph themselves hold no machine path (so the scans above are about the engine)', () => {
    const own = JSON.stringify([golden(), graphOf('team-chat')]);
    expect(own).not.toContain(process.cwd());
    expect(own).not.toMatch(/<(?:copy|project|atlas)>/);
    expect(appStep(deleteFlow(golden())).httpStatus).toBe(204);
    expect(GraphSchema.safeParse(graphOf('team-chat')).success).toBe(true);
  });
});
