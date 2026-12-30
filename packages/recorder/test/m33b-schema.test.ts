// M3.3b SCHEMA (tester): RuntimeRecordingSchema is strict. Spec ids: M3.3-5, M3.3b SPEC "Schema", A-M3-34 (labels), E7 (nothing extra).
// No browser, no app: plain objects. Every refusal is checked on its own so a loose field cannot hide behind another one.
import { describe, expect, it } from 'vitest';
import { RuntimeRecordingSchema } from '@system-atlas/schema';

const step = { from: 'client:c/api.js#a', to: 'service:s/i.js#app', label: 'GET /x', durationMs: 1.5, status: 'ok', httpStatus: 200, link: 'trace' };
const clientError = { message: 'boom', file: 'c/api.js', line: 12, nodeId: 'client:c/api.js#b' };
const full = (): Record<string, unknown> => structuredClone({
  schemaVersion: 1,
  isolation: 'none',
  cpuEnforced: false,
  memoryEnforced: false,
  networkBlocked: 'best-effort',
  guard: 'best-effort',
  guardNotCovered: ['webrtc-network'],
  pageApisRemoved: ['SharedWorker'],
  workerApisRemoved: ['WebSocket'],
  browserSandbox: true,
  actions: [{ id: 'a1', kind: 'click', label: 'go', selector: 'role=button[name="go"] >> nth=0' }],
  flows: [{ actionId: 'a1', flowId: 'request:GET /x', steps: [step], clientErrors: [clientError] }],
  health: [{ nodeId: 'client:c/api.js#a', status: 'ok', hits: 1, p95Ms: 1.5 }],
  truncated: false,
  diagnostics: [{ code: 'span.unmapped', severity: 'info', args: ['a1', 'GET', '/y'] }],
}) as Record<string, unknown>;
const minimal = (): Record<string, unknown> => ({ ...full(), guardNotCovered: [], pageApisRemoved: [], workerApisRemoved: [], actions: [], flows: [], health: [], diagnostics: [] });
// a recording under test is edited in place by the table rows below: one loose type, on purpose
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const ok = (v: unknown): boolean => RuntimeRecordingSchema.safeParse(v).success;
/** a deep copy with one change made by `edit` */
const with_ = (edit: (r: Loose) => void, base: () => Record<string, unknown> = full): unknown => {
  const r = base();
  edit(r);
  return r;
};

describe('SCHEMA: what passes', () => {
  it('M3.3-5 happy-path: a minimal recording and a full one pass; the parse result equals the input; JSON round trip is stable', () => {
    for (const v of [minimal(), full()]) {
      const p = RuntimeRecordingSchema.parse(v);
      expect(p).toEqual(v);
      expect(RuntimeRecordingSchema.parse(JSON.parse(JSON.stringify(p)))).toEqual(p);
      expect(JSON.stringify(RuntimeRecordingSchema.parse(JSON.parse(JSON.stringify(p))))).toBe(JSON.stringify(p));
    }
  });

  it('M3.3-5 happy-path: the optional keys may be missing (httpStatus, file, line, nodeId, p95Ms); a null flowId (A-M3-42), a0 / load, fractional ms and a boundary-length label pass', () => {
    const r = with_((x) => {
      x.actions = [{ id: 'a0', kind: 'load', label: 'x'.repeat(80), selector: '' }];
      x.flows = [{ actionId: 'a0', flowId: null, steps: [{ from: 'a', to: 'b', label: 'c', durationMs: 0.001, status: 'error', link: 'time' }], clientErrors: [{ message: 'm'.repeat(2048) }] }];
      x.health = [{ nodeId: 'n', status: 'unseen', hits: 0 }];
    });
    expect(ok(r)).toBe(true);
  });
});

describe('SCHEMA: strict - every level refuses an unknown key (E7: nothing extra can travel)', () => {
  const places: [string, (r: Loose) => void][] = [
    ['root', (r) => (r.sources = ['/tmp/x'])],
    ['root spans.sources', (r) => (r.spans = { sources: ['/tmp/x'] })],
    ['action', (r) => (r.actions[0].extra = 1)],
    ['flow', (r) => (r.flows[0].extra = 1)],
    ['step', (r) => (r.flows[0].steps[0].extra = 1)],
    ['step body', (r) => (r.flows[0].steps[0].body = 'x')],
    ['client error', (r) => (r.flows[0].clientErrors[0].stack = 'x')],
    ['health', (r) => (r.health[0].extra = 1)],
    ['diagnostic', (r) => (r.diagnostics[0].extra = 1)],
  ];
  for (const [name, edit] of places) {
    it(`M3.3-5 schema: unknown key at ${name} is refused`, () => {
      expect(ok(with_(edit))).toBe(false);
    });
  }
});

describe('SCHEMA: labels and literals (A-M3-34)', () => {
  const bad: [string, (r: Loose) => void][] = [
    ["networkBlocked 'browser-only' (the old label)", (r) => (r.networkBlocked = 'browser-only')],
    ["networkBlocked 'blocked'", (r) => (r.networkBlocked = 'blocked')],
    ['networkBlocked true', (r) => (r.networkBlocked = true)],
    ["guard 'strict'", (r) => (r.guard = 'strict')],
    ["isolation 'docker'", (r) => (r.isolation = 'docker')],
    ["isolation 'container'", (r) => (r.isolation = 'container')],
    ['cpuEnforced true', (r) => (r.cpuEnforced = true)],
    ['memoryEnforced true', (r) => (r.memoryEnforced = true)],
    ['schemaVersion 2', (r) => (r.schemaVersion = 2)],
    ["schemaVersion '1'", (r) => (r.schemaVersion = '1')],
    ['browserSandbox a string', (r) => (r.browserSandbox = 'yes')],
    ['truncated a number', (r) => (r.truncated = 0)],
  ];
  for (const [name, edit] of bad) {
    it(`M3.3-5 schema: ${name} is refused`, () => {
      expect(ok(with_(edit))).toBe(false);
    });
  }
  it('M3.3-5 schema: every top-level key is required (13 deletions, each refused)', () => {
    for (const key of Object.keys(full())) {
      const r = full();
      delete r[key];
      expect(ok(r), `without ${key}`).toBe(false);
    }
  });
  it('M3.3-5 schema: the root must be an object (null, array, string, undefined refused)', () => {
    for (const v of [null, [], 'x', undefined, 1]) expect(ok(v)).toBe(false);
  });
});

describe('SCHEMA: enums and missing fields inside the lists', () => {
  const bad: [string, (r: Loose) => void][] = [
    ["action kind 'tap'", (r) => (r.actions[0].kind = 'tap')],
    ["action kind 'LOAD'", (r) => (r.actions[0].kind = 'LOAD')],
    ["step status 'warn'", (r) => (r.flows[0].steps[0].status = 'warn')],
    ["step link 'guess'", (r) => (r.flows[0].steps[0].link = 'guess')],
    ["health status 'bad'", (r) => (r.health[0].status = 'bad')],
    ["health status 'slowish'", (r) => (r.health[0].status = 'slowish')],
    ['action without id', (r) => delete r.actions[0].id],
    ['action without selector', (r) => delete r.actions[0].selector],
    ['action without label', (r) => delete r.actions[0].label],
    ['action without kind', (r) => delete r.actions[0].kind],
    ['flow without flowId (it may be null, not missing)', (r) => delete r.flows[0].flowId],
    ['flow without actionId', (r) => delete r.flows[0].actionId],
    ['flow without clientErrors', (r) => delete r.flows[0].clientErrors],
    ['flow without steps', (r) => delete r.flows[0].steps],
    ['step without durationMs', (r) => delete r.flows[0].steps[0].durationMs],
    ['step without link', (r) => delete r.flows[0].steps[0].link],
    ['step without from', (r) => delete r.flows[0].steps[0].from],
    ['step without status', (r) => delete r.flows[0].steps[0].status],
    ['client error without message', (r) => delete r.flows[0].clientErrors[0].message],
    ['health without hits', (r) => delete r.health[0].hits],
    ['health without nodeId', (r) => delete r.health[0].nodeId],
    ['diagnostic with a bad severity', (r) => (r.diagnostics[0].severity = 'fatal')],
  ];
  for (const [name, edit] of bad) {
    it(`M3.3-5 schema: ${name} is refused`, () => {
      expect(ok(with_(edit))).toBe(false);
    });
  }
});

describe('SCHEMA: numbers', () => {
  const bad: [string, (r: Loose) => void][] = [
    ['durationMs -1', (r) => (r.flows[0].steps[0].durationMs = -1)],
    ['durationMs -0.001', (r) => (r.flows[0].steps[0].durationMs = -0.001)],
    ['durationMs NaN', (r) => (r.flows[0].steps[0].durationMs = NaN)],
    ['durationMs Infinity', (r) => (r.flows[0].steps[0].durationMs = Infinity)],
    ["durationMs '5'", (r) => (r.flows[0].steps[0].durationMs = '5')],
    ['durationMs null', (r) => (r.flows[0].steps[0].durationMs = null)],
    ['httpStatus 99', (r) => (r.flows[0].steps[0].httpStatus = 99)],
    ['httpStatus 600', (r) => (r.flows[0].steps[0].httpStatus = 600)],
    ['httpStatus 200.5', (r) => (r.flows[0].steps[0].httpStatus = 200.5)],
    ['p95Ms -1', (r) => (r.health[0].p95Ms = -1)],
    ['p95Ms NaN', (r) => (r.health[0].p95Ms = NaN)],
    ['p95Ms Infinity', (r) => (r.health[0].p95Ms = Infinity)],
    ["p95Ms '1'", (r) => (r.health[0].p95Ms = '1')],
    ['hits -1', (r) => (r.health[0].hits = -1)],
    ['hits 1.5', (r) => (r.health[0].hits = 1.5)],
    ['hits NaN', (r) => (r.health[0].hits = NaN)],
    ['error line -1', (r) => (r.flows[0].clientErrors[0].line = -1)],
    ['error line 1.5', (r) => (r.flows[0].clientErrors[0].line = 1.5)],
    ['error line NaN', (r) => (r.flows[0].clientErrors[0].line = NaN)],
  ];
  for (const [name, edit] of bad) {
    it(`M3.3-5 schema: ${name} is refused`, () => {
      expect(ok(with_(edit))).toBe(false);
    });
  }
  it('M3.3-5 schema: zero and huge-but-finite numbers pass (durationMs 0, line 0, a very large line, p95Ms 0)', () => {
    const r = with_((x) => {
      x.flows[0].steps[0].durationMs = 0;
      x.flows[0].clientErrors[0].line = 0;
      x.health[0].p95Ms = 0;
    });
    expect(ok(r)).toBe(true);
    expect(ok(with_((x) => (x.flows[0].clientErrors[0].line = 2 ** 31)))).toBe(true);
  });
});

describe('SCHEMA: strings are cut and free of control characters', () => {
  const longer: [string, number, (r: Loose, v: string) => void][] = [
    ['action id', 16, (r, v) => (r.actions[0].id = v)],
    ['action label', 80, (r, v) => (r.actions[0].label = v)],
    ['action selector', 300, (r, v) => (r.actions[0].selector = v)],
    ['flow actionId', 16, (r, v) => (r.flows[0].actionId = v)],
    ['flow flowId', 512, (r, v) => (r.flows[0].flowId = v)],
    ['step from', 512, (r, v) => (r.flows[0].steps[0].from = v)],
    ['step to', 512, (r, v) => (r.flows[0].steps[0].to = v)],
    ['step label', 200, (r, v) => (r.flows[0].steps[0].label = v)],
    ['client error message', 2048, (r, v) => (r.flows[0].clientErrors[0].message = v)],
    ['client error file', 512, (r, v) => (r.flows[0].clientErrors[0].file = v)],
    ['client error nodeId', 512, (r, v) => (r.flows[0].clientErrors[0].nodeId = v)],
    ['health nodeId', 512, (r, v) => (r.health[0].nodeId = v)],
    ['guardNotCovered item', 100, (r, v) => (r.guardNotCovered = [v])],
    ['pageApisRemoved item', 100, (r, v) => (r.pageApisRemoved = [v])],
    ['workerApisRemoved item', 100, (r, v) => (r.workerApisRemoved = [v])],
  ];
  for (const [name, max, set] of longer) {
    it(`M3.3-5 schema: ${name}: ${max} characters pass, ${max + 1} are refused`, () => {
      expect(ok(with_((r) => set(r, 'x'.repeat(max)))), 'at the limit').toBe(true);
      expect(ok(with_((r) => set(r, 'x'.repeat(max + 1)))), 'one over').toBe(false);
    });
  }
  it('M3.3-5 schema: a 100 KiB string is refused in every long field', () => {
    for (const [, , set] of longer) expect(ok(with_((r) => set(r, 'x'.repeat(100 * 1024))))).toBe(false);
  });
  it('M3.3-5 schema: a control character (NUL, BEL, TAB, LF, CR, ESC, DEL, C1 NEL) is refused in every string field', () => {
    for (const [name, , set] of longer) {
      for (const ch of ['\u0000', '\u0007', '\t', '\n', '\r', '\u001b', '\u007f', '\u0085']) {
        expect(ok(with_((r) => set(r, `a${ch}b`))), `${name} with U+${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).toBe(false);
      }
    }
  });
  it('M3.3-5 schema: the diagnostic args keep the Diagnostic shape (a string or a number per arg); an object arg is refused', () => {
    expect(ok(with_((r) => (r.diagnostics[0].args = ['a1', 5, 'x'])))).toBe(true);
    expect(ok(with_((r) => (r.diagnostics[0].args = [{ a: 1 }])))).toBe(false);
  });
});
