// M3.3b FIX PASS (coder): A-M3-47 (V8 JSON error cut), A-M3-49 (never a raw ZodError, 1-based console lines, sorted copy, no cdpHops/launchGuardedBrowser in the index).
// ONE tiny page app run (several buttons) carries the browser-side checks; the rest is plain objects. Local runs on a root box need
// ATLAS_NO_SANDBOX=1 and ATLAS_CHROMIUM_PATH in the SHELL; no test sets them.
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema } from '@system-atlas/schema';
import type { Graph, Span } from '@system-atlas/schema';
import * as pkg from '../src/index.ts';
import { AtlasError, computeHealth, joinRecording, recordApp } from '../src/index.ts';
import type { ActionObservation } from '../src/index.ts';
import { cutJsonQuotes } from '../src/observe.ts';
import { parseRecording } from '../src/record.ts';
import { FIXTURE_TEAM_CHAT, IS_WINDOWS, accepts, cleanupAfterAll, freePort, hashTree, isAlive, makeProject, pidsWithCmd, tmp, trackBrowsers, waitFor } from './helpers.ts';

cleanupAfterAll();

const CUT = `Unexpected token '?', "<cut>" is not valid JSON`;
const G: Graph = GraphSchema.parse(JSON.parse(readFileSync(join(FIXTURE_TEAM_CHAT, 'expected-graph.json'), 'utf8').replace(/\r\n/g, '\n')));

describe('A-M3-47: cutJsonQuotes on the V8 templates (the quoted input goes, the position stays)', () => {
  // the real Chromium 1243 messages (captured with a probe) for these inputs
  const REAL: [string, string][] = [
    [`Unexpected token 'C', "CANARY_RESP_BODY" is not valid JSON`, CUT],
    [`Unexpected token 'C', "CANARY_HEA"... is not valid JSON`, CUT],
    [`Unexpected token 'C', ..."1,1,1,1,1,CANARY_TAI"... is not valid JSON`, CUT],
    [`Unexpected token ''', ..."ny", "q": 'z'}" is not valid JSON`, CUT],
    [`Unexpected token 'C', "{"k":CANARY_Q}" is not valid JSON`, CUT],
    [`"undefined" is not valid JSON`, `"<cut>" is not valid JSON`],
  ];
  for (const [raw, want] of REAL) {
    it(`cuts: ${raw.slice(0, 50)}`, () => {
      expect(cutJsonQuotes(raw)).toBe(want);
      expect(cutJsonQuotes(want)).toBe(want); // idempotent
    });
  }

  it('keeps what carries no input: end of input, position, line/column, non-whitespace after JSON, Expected ... in JSON, Firefox JSON.parse lines', () => {
    for (const m of [
      'Unexpected end of JSON input',
      'Unexpected non-whitespace character after JSON at position 8 (line 1 column 9)',
      "Expected ',' or ']' after array element in JSON at position 4 (line 1 column 5)",
      "Expected property name or '}' in JSON at position 1 (line 1 column 2)",
      'Unexpected number in JSON at position 3',
      'JSON.parse: unexpected character at line 1 column 1 of the JSON data',
      'plain app text without any quote',
    ]) expect(cutJsonQuotes(m)).toBe(m);
  });

  it('older V8 and Safari forms lose their token', () => {
    expect(cutJsonQuotes('Unexpected token C in JSON at position 0')).toBe("Unexpected token '?' in JSON at position 0");
    expect(cutJsonQuotes('JSON Parse error: Unexpected identifier "CANARY"')).toBe("JSON Parse error: Unexpected identifier '?'");
    expect(cutJsonQuotes("JSON Parse error: Unrecognized token '<'")).toBe("JSON Parse error: Unrecognized token '?'");
  });

  it('nested quotes, backslashes, newlines and unicode inside the quoted part are all cut; text before and after stays', () => {
    const quoted = 'a"b\\"c\\\\d\nCANARY_NL\r\n"e" 日本語CANARY😀 \u0001';
    expect(cutJsonQuotes(`Unexpected token 'a', "${quoted}" is not valid JSON`)).toBe(CUT);
    expect(cutJsonQuotes(`Unexpected token 'a', ..."${quoted}"... is not valid JSON`)).toBe(CUT);
    expect(cutJsonQuotes(`SyntaxError: Unexpected token '日', "日本語" is not valid JSON at http://127.0.0.1:1/x.js`)).toBe(`SyntaxError: ${CUT} at http://127.0.0.1:1/x.js`);
  });

  it('an unterminated quote is cut to the end of the text', () => {
    expect(cutJsonQuotes(`Unexpected token 'C', "CANARY_UNTERMINATED and more`)).toBe(CUT);
    expect(cutJsonQuotes(`Unexpected token 'C', ..."CANARY_UNTERMINATED`)).toBe(CUT);
    expect(cutJsonQuotes(`before. Unexpected token 'C', "CANARY\nrest`)).toBe(`before. ${CUT}`);
  });

  it('1 MB hostile messages take no real time (bounded scan, no nested quantifiers)', () => {
    const hostile = [
      `Unexpected token 'a', "`.repeat(40_000),
      ' "x" is not valid JSON '.repeat(60_000),
      ' "'.repeat(500_000),
      `"${'\\"'.repeat(500_000)}`,
      `Unexpected token '${'x'.repeat(1_000_000)}`,
      ` ..."${' ...'.repeat(250_000)}`,
      `JSON ${'JSON Parse error: Unexpected identifier "'.repeat(25_000)}`,
    ];
    for (const h of hostile) {
      const t0 = performance.now();
      const out = cutJsonQuotes(h);
      const ms = performance.now() - t0;
      expect(ms, `${h.slice(0, 30)} took ${ms} ms`).toBeLessThan(500);
      expect(out.length).toBeLessThanOrEqual(8192);
    }
  });
});

describe('A-M3-49e: no cdpHops and no launchGuardedBrowser in the package surface', () => {
  it('the index exports neither, and its source does not name them', () => {
    expect(Object.keys(pkg)).not.toContain('launchGuardedBrowser');
    expect(Object.keys(pkg)).not.toContain('launchWithoutCdpHops');
    expect(Object.keys(pkg)).not.toContain('launchGuarded');
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
    expect(src).not.toMatch(/cdpHops|launchGuarded|test-only/i);
  });
});

describe('A-M3-49a: parseRecording is an AtlasError, never a ZodError, no raw text', () => {
  it('a recording that fails the schema -> AtlasError recording.invalid with no args and a short message', () => {
    const bad = { schemaVersion: 1, actions: [{ id: 'SECRET_TEXT_'.repeat(20) }] };
    let err: unknown;
    try {
      parseRecording(bad);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('recording.invalid');
    expect((err as AtlasError).args).toEqual([]);
    expect((err as AtlasError).message).toBe('recording.invalid');
    expect(JSON.stringify([(err as AtlasError).message, (err as AtlasError).args, (err as AtlasError).stack?.split('\n')[0]])).not.toContain('SECRET_TEXT');
  });
});

// ---------------------------------------------------------------- hand-made join checks
const hex = (n: number, len: number): string => n.toString(16).padStart(len, '0');
const TRACE = hex(0xb1, 32);
const MS = 1_000_000;
const T0 = 1_700_000_000_000;
let sidn = 0;
const mkSpan = (o: Partial<Span> = {}): Span => ({ traceId: TRACE, spanId: hex(++sidn, 16), parentId: null, name: 'n', kind: 0, startNs: T0 * MS + 10 * MS, durationMs: 1, status: 'ok', ...o });
const mkObs = (o: Partial<ActionObservation> = {}): ActionObservation => ({
  action: { id: 'a1', kind: 'click', label: 'go', selector: 'role=button[name="go"] >> nth=0' },
  traceId: TRACE,
  startedAt: T0,
  endedAt: T0 + 1000,
  requests: [],
  clientErrors: [],
  ...o,
});
/** a whole recording around a join result, so the schema has the last word */
function wrap(graph: Graph, j: ReturnType<typeof joinRecording>): unknown {
  return {
    schemaVersion: 1, isolation: 'none', cpuEnforced: false, memoryEnforced: false, networkBlocked: 'best-effort', guard: 'best-effort',
    guardNotCovered: [], pageApisRemoved: [], workerApisRemoved: [], browserSandbox: true,
    actions: j.actions, flows: j.flows, health: computeHealth(graph, j.flows), truncated: false, diagnostics: j.diagnostics,
  };
}

describe('A-M3-49a: out-of-range values are left out or cut, the recording still passes the schema', () => {
  const http = mkSpan({ kind: 1, 'http.method': 'DELETE', 'http.route': '/api/messages/:id', 'http.status_code': 204, durationMs: 3 });

  for (const status of [999, 600, 99, 200.5, Number.NaN]) {
    it(`a browser status of ${status} is not written (httpStatus left out), the step stays`, () => {
      const j = joinRecording({ graph: G, observations: [mkObs({ requests: [{ method: 'DELETE', path: '/api/messages/5', status, startMs: 1, durationMs: 4, failed: false }] })], spans: [http] });
      const step = j.flows[0]?.steps[1];
      expect(step?.label).toBe('DELETE /api/messages/:id');
      expect(step && 'httpStatus' in step).toBe(false);
      expect(RuntimeRecordingSchema.safeParse(wrap(G, j)).success).toBe(true);
    });
  }
  it('status 200 and 599 are kept', () => {
    for (const status of [100, 200, 599]) {
      const j = joinRecording({ graph: G, observations: [mkObs({ requests: [{ method: 'DELETE', path: '/api/messages/5', status, startMs: 1, durationMs: 4, failed: false }] })], spans: [http] });
      expect(j.flows[0]?.steps[1]?.httpStatus).toBe(status);
    }
  });

  for (const [label, line] of [['400 digits (Infinity)', Number('9'.repeat(400))], ['unsafe integer', 2 ** 60], ['zero', 0], ['negative', -3], ['fraction', 2.5], ['NaN', Number.NaN]] as const) {
    it(`a client error line of ${label} is left out; the error stays`, () => {
      const j = joinRecording({ graph: G, observations: [mkObs({ clientErrors: [{ message: 'boom', file: 'client/src/api.js', line }] })], spans: [] });
      const e = j.flows[0]?.clientErrors[0];
      expect(e?.message).toBe('boom');
      expect(e && 'line' in e).toBe(false);
      expect(RuntimeRecordingSchema.safeParse(wrap(G, j)).success).toBe(true);
    });
  }

  it('a flow id of 600 characters (span route 510 chars) is cut to 512 and passes the schema', () => {
    const route = `/${'r'.repeat(509)}`;
    const id = `request:GET ${route}`;
    expect(id.length).toBeGreaterThan(512);
    const g: Graph = { ...G, flows: [{ ...G.flows[0]!, id, steps: G.flows[0]!.steps }] };
    const s = mkSpan({ kind: 1, 'http.method': 'GET', 'http.route': route });
    const j = joinRecording({ graph: g, observations: [mkObs()], spans: [s] });
    expect(j.flows).toHaveLength(1);
    expect(j.flows[0]?.flowId?.length).toBe(512);
    expect(RuntimeRecordingSchema.safeParse(wrap(g, j)).success).toBe(true);
  });

  it('a node id of 600 characters with a control character: health and the client error node id are cut and cleaned', () => {
    const weird = `client:${'N'.repeat(600)}\u0001x`;
    const g: Graph = { ...G, nodes: [...G.nodes, { id: weird, title: 'w', file: 'w.js:1', kind: 'client', tier: 0, order: 99, module: 'client' }] };
    const j = joinRecording({ graph: g, observations: [mkObs({ clientErrors: [{ message: 'boom', file: 'w.js', line: 5 }] })], spans: [] });
    const e = j.flows[0]?.clientErrors[0];
    expect(e?.nodeId?.length).toBe(512);
    expect(e?.nodeId).not.toMatch(/\p{Cc}/u);
    const h = computeHealth(g, j.flows).at(-1);
    expect(h).toMatchObject({ status: 'error', hits: 1 });
    expect(h?.nodeId).toBe(e?.nodeId);
    expect(RuntimeRecordingSchema.safeParse(wrap(g, j)).success).toBe(true);
  });
});

// ---------------------------------------------------------------- ONE tiny page app run
const X_JS = [
  'function a() { return 1; }',
  "function bErr() { console.error('B-LINE-ERR'); }",
  "function stackBoom() { var e = new Error('STACK-BOOM'); e.stack = 'Error: STACK-BOOM\\n    at f (http://127.0.0.1:' + location.port + '/x.js:" + '9'.repeat(400) + ":1)'; setTimeout(function () { throw e; }, 0); }",
].join('\n');
const BODIES = { short: 'CANARY_RESP_BODY', head: `CANARY_HEAD_${'x'.repeat(300)}`, tail: `[${'1,'.repeat(100)}CANARY_TAIL_ZZ` };
const BUTTONS: [string, string][] = [
  ['s999', "fetch('/s999').catch(function () {})"],
  ['jshort', "fetch('/short').then(function (r) { return r.json(); }).catch(function (e) { console.error(e.message); })"],
  ['jhead', "fetch('/head').then(function (r) { return r.json(); })"],
  ['jtail', "fetch('/tail').then(function (r) { return r.json(); })"],
  ['bline', 'bErr()'],
  ['stack', 'stackBoom()'],
];
const PAGE = `<!doctype html><html><body><script src="/x.js"></script>${BUTTONS.map(([n, js]) => `<button onclick="${js}">${n}</button>`).join('')}</body></html>`;
const APP = `
const http = require('node:http');
const BODIES = ${JSON.stringify(BODIES)};
const PAGE = ${JSON.stringify(PAGE)};
const XJS = ${JSON.stringify(X_JS)};
http.createServer((q, r) => {
  const p = new URL(q.url, 'http://x').pathname;
  if (p === '/') { r.setHeader('content-type', 'text/html'); return r.end(PAGE); }
  if (p === '/x.js') { r.setHeader('content-type', 'text/javascript'); return r.end(XJS); }
  if (p === '/s999') { r.writeHead(999); return r.end(); }
  const name = p.slice(1);
  if (BODIES[name] !== undefined) { r.setHeader('content-type', 'application/json'); return r.end(BODIES[name]); }
  r.end('ok');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

describe('A-M3-47 / A-M3-49 on ONE tiny page app run (real Chromium)', () => {
  it('no response body canary in the recording; status 999, a 400-digit stack line and odd graph ids do not throw; console error lines are 1-based', async () => {
    const dir = await tmp();
    const web = await freePort();
    const root = await makeProject({ processes: [{ name: 'web', port: web, code: APP }] });
    const workRoot = join(dir, 'work');
    await mkdir(workRoot);
    const hashBefore = await hashTree(root);
    const tracker = IS_WINDOWS ? { stop: () => [] as number[] } : trackBrowsers();
    const weirdNode = `client:${'N'.repeat(600)}\u0001x`;
    const graph: Graph = {
      ...G,
      nodes: [
        { id: 'client:x.js#a', title: 'a', file: 'x.js:1', kind: 'client', tier: 0, order: 0, module: 'client' },
        { id: 'client:x.js#bErr', title: 'bErr', file: 'x.js:2', kind: 'client', tier: 0, order: 1, module: 'client' },
        { id: weirdNode, title: 'w', file: 'w.js:1', kind: 'client', tier: 0, order: 2, module: 'client' },
      ],
      flows: [{ ...G.flows[0]!, id: `request:GET /${'f'.repeat(600)}\u0002` }],
    };
    const rec = await recordApp({ rootDir: root, trust: true, workRoot, graph });
    const json = JSON.stringify(rec);
    expect(RuntimeRecordingSchema.safeParse(rec).success).toBe(true);
    expect(rec.actions.map((a) => a.label)).toEqual(BUTTONS.map(([n]) => n));

    // RV-1: no body of any response, anywhere in the JSON (grep the whole thing)
    expect(json).not.toMatch(/CANARY/i);
    for (const b of Object.values(BODIES)) expect(json).not.toContain(b.slice(0, 12));
    const messages = rec.flows.flatMap((f) => f.clientErrors.map((e) => e.message));
    // the cut form must be there for the three bodies (console.error path and pageerror path)
    expect(messages.filter((m) => m.includes(CUT))).toHaveLength(3); // jshort (console.error), jhead and jtail (unhandled rejection): one per action
    expect(messages.every((m) => !/is not valid JSON/.test(m) || m.includes(`"<cut>" is not valid JSON`))).toBe(true);

    // A-M3-49b: the console error on the FIRST line of bErr (file line 2) lands on bErr with line 2 (0-based lineNumber would have given 1 -> `a`)
    const bline = rec.flows.flatMap((f) => f.clientErrors).find((e) => e.message.includes('B-LINE-ERR'));
    expect(bline).toMatchObject({ file: 'x.js', line: 2, nodeId: 'client:x.js#bErr' });

    // A-M3-49a: the 400-digit stack line did not break the recording; the line is not written when it is not a safe integer
    const boom = rec.flows.flatMap((f) => f.clientErrors).find((e) => e.message.includes('STACK-BOOM'));
    expect(boom, JSON.stringify(messages)).toBeDefined();
    expect(boom).toMatchObject({ file: 'x.js' }); // the frame was read (so the 400 digits became Infinity) and the line was dropped
    expect(boom && 'line' in boom).toBe(false);
    // odd graph ids: cut and cleaned in health
    expect(rec.health).toHaveLength(3);
    expect(rec.health[2]?.nodeId.length).toBe(512);
    expect(rec.health.every((h) => !/\p{Cc}/u.test(h.nodeId))).toBe(true);
    // status 999 from the browser: no step carries it (no flows without spans here, so the schema parse above is the proof it did not throw)
    expect(json).not.toContain('999,');

    // lifecycle
    expect(await hashTree(root)).toBe(hashBefore);
    const free = await waitFor(async () => ((await accepts(web)) ? undefined : true), 15_000, 100);
    expect(free).toBe(true);
    if (IS_WINDOWS) return;
    expect(await waitFor(() => (pidsWithCmd(workRoot).length === 0 ? true : undefined), 15_000, 100)).toBe(true);
    const mine = tracker.stop();
    expect(await waitFor(() => (mine.filter((p) => isAlive(p)).length === 0 ? true : undefined), 15_000, 100)).toBe(true);
  }, 180_000);
});
