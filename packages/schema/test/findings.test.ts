// M4.1 tests-first (tester): the Finding schemas and the new diagnostic codes, from the M4.1 SPEC "Schema" and "New diagnostic codes".
// RED ON PURPOSE until the coder replaces the M1 FindingSchema stub and adds the codes. Linux only for now (CI unavailable).
/* eslint-disable @typescript-eslint/no-explicit-any -- the tests mutate deep parts of untyped sample objects on purpose */
import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_SEVERITY,
  DiagnosticSchema,
  FINDING_RULES,
  FindingSchema,
  FindingsResultSchema,
  FixCandidateSchema,
  IgnoreEntrySchema,
} from '../src/index.ts';

const target = () => ({ file: 'client/src/api.js', line: 18, nodeId: 'client:client/src/api.js#deleteMessage' });
const candidate = (id: 'guard-status' | 'drop-json', code: string) => ({ id, message: { code, args: ['deleteMessage', 'client/src/api.js:18'] }, target: target() });
// the exact finding of exit criterion 2 (team-chat + the golden recording)
const finding0 = (): Record<string, any> => ({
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
  evidence: [
    { kind: 'graph', ref: 'route:DELETE /api/messages/:id' },
    { kind: 'graph', ref: 'client:client/src/api.js#deleteMessage' },
    { kind: 'recording', ref: 'request:DELETE /api/messages/:id' },
    { kind: 'recording', ref: 'a2' },
  ],
  fixable: true,
  candidates: [candidate('guard-status', 'fix.guard204'), candidate('drop-json', 'fix.dropJson')],
  ignored: false,
});
// every use of the sample first proves the UNMODIFIED sample is valid, so a "refused" check can never pass just because the old M1 schema refuses the new shape
const finding = (): Record<string, any> => {
  expect(FindingSchema.safeParse(finding0()).success, 'the unmodified exit-criterion-2 sample must be valid').toBe(true);
  return finding0();
};
const result = (): Record<string, any> => ({ schemaVersion: 1, findings: [finding()], diagnostics: [] });
const ignoreEntry = (): Record<string, any> => ({ rule: 'no-json-on-204', file: 'client/src/api.js', by: 'dev', at: '2026-11-26' });
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown): boolean => s.safeParse(v).success;

describe('M4.1 schema: valid samples, round trip', () => {
  it('M4.1 happy-path: the exit-criterion-2 finding passes FindingSchema; so does the same with source code (no link) and the FindingsResult', () => {
    expect(ok(FindingSchema, finding())).toBe(true);
    const code = finding();
    code.source = 'code';
    delete code.link;
    expect(ok(FindingSchema, code)).toBe(true);
    expect(ok(FindingsResultSchema, result())).toBe(true);
  });
  it('M4.1 FINDING_RULES is exactly [no-json-on-204] (one rule)', () => {
    expect([...FINDING_RULES]).toEqual(['no-json-on-204']);
  });
  it('M4.1 JSON round trip: parse(JSON(x)) equals x, and the text is byte-identical on the second trip', () => {
    const r = result();
    const once = JSON.stringify(FindingsResultSchema.parse(JSON.parse(JSON.stringify(r))));
    expect(once).toBe(JSON.stringify(r));
    expect(JSON.stringify(FindingsResultSchema.parse(JSON.parse(once)))).toBe(once);
  });
  it('M4.1 FindingsResult also carries diagnostics (finding.suppressed) and passes', () => {
    const r = result();
    r.findings = [];
    r.diagnostics = [{ code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', 'client:client/src/api.js#deleteMessage'] }];
    expect(ok(FindingsResultSchema, r)).toBe(true);
  });
  it('M4.1 the M1 stub shape (msg + args at the top, no nodeId/evidence/candidates) is refused by the new schema', () => {
    expect(ok(FindingSchema, { id: 'f1', rule: 'no-json-on-204', category: 'bug', severity: 'high', confidence: 'high', source: 'code', file: 'a.js', line: 1, msg: 'x', args: [], fixable: true })).toBe(false);
  });
});

describe('M4.1 schema: strict objects, unknown keys refused at EVERY level', () => {
  const levels: [string, (r: Record<string, any>) => void][] = [
    ['result', (r) => (r.extra = 1)],
    ['finding', (r) => (r.findings[0].extra = 1)],
    ['finding.message', (r) => (r.findings[0].message.extra = 1)],
    ['finding.evidence[0]', (r) => (r.findings[0].evidence[0].extra = 1)],
    ['finding.candidates[0]', (r) => (r.findings[0].candidates[0].extra = 1)],
    ['finding.candidates[0].message', (r) => (r.findings[0].candidates[0].message.extra = 1)],
    ['finding.candidates[0].target', (r) => (r.findings[0].candidates[0].target.extra = 1)],
    ['result.diagnostics[0]', (r) => (r.diagnostics = [{ code: 'finding.suppressed', severity: 'info', args: [], extra: 1 }])],
  ];
  for (const [name, mutate] of levels) {
    it(`M4.1 strict: an unknown key on ${name} is refused`, () => {
      const r = result();
      mutate(r);
      expect(ok(FindingsResultSchema, r)).toBe(false);
    });
  }
  it('M4.1 strict: FixCandidate and IgnoreEntry alone refuse unknown keys; an own __proto__ key too', () => {
    expect(ok(FixCandidateSchema, { ...candidate('drop-json', 'fix.dropJson'), extra: 1 })).toBe(false);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), extra: 1 })).toBe(false);
    expect(ok(IgnoreEntrySchema, JSON.parse('{"__proto__":{"x":1},"rule":"r","file":"f","by":"b","at":"t"}'))).toBe(false);
    expect(ok(FindingSchema, JSON.parse(JSON.stringify(finding()).replace('{"id"', '{"__proto__":{"x":1},"id"')))).toBe(false);
  });
  it('M4.1 a missing required field is refused, one by one (every Finding key except link)', () => {
    for (const k of Object.keys(finding()).filter((x) => x !== 'link')) {
      const f = finding();
      delete f[k];
      expect(ok(FindingSchema, f), `without ${k}`).toBe(false);
    }
  });
});

describe('M4.1 schema: enums', () => {
  const bad: [string, (f: Record<string, any>) => void][] = [
    ['rule other than no-json-on-204', (f) => (f.rule = 'other-rule')],
    ['category unknown', (f) => (f.category = 'security')],
    ['severity unknown (critical)', (f) => (f.severity = 'critical')],
    ['confidence unknown (certain)', (f) => (f.confidence = 'certain')],
    ['source unknown (ai)', (f) => (f.source = 'ai')],
    ['link unknown (guess)', (f) => (f.link = 'guess')],
    ['candidate id unknown', (f) => (f.candidates[0].id = 'rewrite')],
    ['evidence kind unknown', (f) => (f.evidence[0].kind = 'test')],
    ['fixable as text', (f) => (f.fixable = 'yes')],
    ['ignored as number', (f) => (f.ignored = 0)],
    ['evidence is not an array', (f) => (f.evidence = 'x')],
    ['candidates is an object', (f) => (f.candidates = {})],
    ['message.args holds a boolean', (f) => (f.message.args = [true])],
    ['message.args holds an object', (f) => (f.message.args = [{}])],
    ['message.args holds null', (f) => (f.message.args = [null])],
    ['candidate message.args holds an object', (f) => (f.candidates[0].message.args = [{}])],
    ['message is a plain sentence (string)', (f) => (f.message = 'DELETE returns 204 but the client parses JSON')],
  ];
  for (const [name, mutate] of bad) {
    it(`M4.1 enum/type: Finding invalid when ${name}`, () => {
      const f = finding();
      mutate(f);
      expect(ok(FindingSchema, f)).toBe(false);
    });
  }
  it('M4.1 enums: all three categories, severities, confidences, all three sources (test is reserved but valid), both links, both candidate ids, both evidence kinds pass', () => {
    for (const category of ['bug', 'reliability', 'architecture']) expect(ok(FindingSchema, { ...finding(), category })).toBe(true);
    for (const severity of ['high', 'med', 'low']) expect(ok(FindingSchema, { ...finding(), severity })).toBe(true);
    for (const confidence of ['high', 'med', 'low']) expect(ok(FindingSchema, { ...finding(), confidence })).toBe(true);
    for (const source of ['test', 'rec', 'code']) expect(ok(FindingSchema, { ...finding(), source })).toBe(true);
    for (const link of ['trace', 'time']) expect(ok(FindingSchema, { ...finding(), link })).toBe(true);
    for (const kind of ['graph', 'recording']) expect(ok(FindingSchema, { ...finding(), evidence: [{ kind, ref: 'x' }] })).toBe(true);
    for (const id of ['guard-status', 'drop-json']) expect(ok(FixCandidateSchema, candidate(id as 'drop-json', 'c'))).toBe(true);
  });
  it('M4.1 message args may be strings AND numbers; an empty candidates list and an empty evidence list are allowed shapes', () => {
    const f = finding();
    f.message.args = ['a', 1, 2.5];
    f.candidates = [];
    f.evidence = [];
    f.fixable = false;
    expect(ok(FindingSchema, f)).toBe(true);
  });
  it('M4.1 schemaVersion must be 1', () => {
    for (const v of [0, 2, '1', undefined]) expect(ok(FindingsResultSchema, { ...result(), schemaVersion: v }), String(v)).toBe(false);
  });
});

describe('M4.1 schema: line is an integer >= 1', () => {
  for (const line of [0, -1, 1.5, Number.NaN, Infinity, '18', null]) {
    it(`M4.1 line ${String(line)}: Finding and candidate target are both refused`, () => {
      expect(ok(FindingSchema, { ...finding(), line })).toBe(false);
      const f = finding();
      f.candidates[0].target.line = line;
      expect(ok(FindingSchema, f)).toBe(false);
    });
  }
  it('M4.1 line 1 and 18 and 1000000 pass', () => {
    for (const line of [1, 18, 1_000_000]) expect(ok(FindingSchema, { ...finding(), line })).toBe(true);
  });
});

describe('M4.1 schema: strings are capped and free of control characters', () => {
  const fields: [string, (f: Record<string, any>, v: string) => void][] = [
    ['id', (f, v) => (f.id = v)],
    ['file', (f, v) => (f.file = v)],
    ['nodeId', (f, v) => (f.nodeId = v)],
    ['routeNodeId', (f, v) => (f.routeNodeId = v)],
    ['flowId', (f, v) => (f.flowId = v)],
    ['message.code', (f, v) => (f.message.code = v)],
    ['message.args[0]', (f, v) => (f.message.args[0] = v)],
    ['evidence[0].ref', (f, v) => (f.evidence[0].ref = v)],
    ['candidates[0].message.code', (f, v) => (f.candidates[0].message.code = v)],
    ['candidates[0].message.args[0]', (f, v) => (f.candidates[0].message.args[0] = v)],
    ['candidates[0].target.file', (f, v) => (f.candidates[0].target.file = v)],
    ['candidates[0].target.nodeId', (f, v) => (f.candidates[0].target.nodeId = v)],
  ];
  for (const [name, set] of fields) {
    it(`M4.1 strings: ${name} refuses a 10 KiB value and every control character (NUL, LF, ESC, DEL, C1)`, () => {
      const f = finding();
      set(f, 'x'.repeat(10 * 1024));
      expect(ok(FindingSchema, f), 'long').toBe(false);
      for (const c of ['\u0000', '\n', '\u001b', '\u007f', '\u0085', '\t']) {
        const g = finding();
        set(g, `a${c}b`);
        expect(ok(FindingSchema, g), JSON.stringify(c)).toBe(false);
      }
    });
  }
  it('M4.1 strings: id has a cap of 512 (512 passes, 513 is refused); the same for nodeId/routeNodeId/flowId/file like the recording ids', () => {
    expect(ok(FindingSchema, { ...finding(), id: 'i'.repeat(512) })).toBe(true);
    expect(ok(FindingSchema, { ...finding(), id: 'i'.repeat(513) })).toBe(false);
    for (const k of ['nodeId', 'routeNodeId', 'flowId', 'file']) {
      expect(ok(FindingSchema, { ...finding(), [k]: 'n'.repeat(512) }), `${k} 512`).toBe(true);
      expect(ok(FindingSchema, { ...finding(), [k]: 'n'.repeat(513) }), `${k} 513`).toBe(false);
    }
  });
  it('M4.1 strings: bidi and ordinary unicode are not control characters (a name with accents and CJK passes)', () => {
    expect(ok(FindingSchema, { ...finding(), file: 'client/src/日本語/ü.js' })).toBe(true);
  });
});

describe('M4.1 schema: IgnoreEntry { rule, file, line?, by, at }', () => {
  it('M4.1 ignore: valid with and without line', () => {
    expect(ok(IgnoreEntrySchema, ignoreEntry())).toBe(true);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), line: 18 })).toBe(true);
  });
  it('M4.1 ignore: every key but line is required', () => {
    for (const k of ['rule', 'file', 'by', 'at']) {
      const e = ignoreEntry();
      delete e[k];
      expect(ok(IgnoreEntrySchema, e), `without ${k}`).toBe(false);
    }
  });
  it('M4.1 ignore limits: by 64 / 65, at 32 / 33, file 512 / 513', () => {
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), by: 'b'.repeat(64) })).toBe(true);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), by: 'b'.repeat(65) })).toBe(false);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), at: 't'.repeat(32) })).toBe(true);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), at: 't'.repeat(33) })).toBe(false);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), file: 'f'.repeat(512) })).toBe(true);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), file: 'f'.repeat(513) })).toBe(false);
  });
  it('M4.1 ignore: line must be an integer (1.5, "18", null, NaN refused) and strings carry no control characters; rule is any string, not an enum', () => {
    for (const line of [1.5, '18', null, Number.NaN]) expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), line }), String(line)).toBe(false);
    for (const k of ['rule', 'file', 'by', 'at']) expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), [k]: 'a\u0000b' }), k).toBe(false);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), rule: 'a-future-rule' })).toBe(true);
    expect(ok(IgnoreEntrySchema, { ...ignoreEntry(), rule: 'x'.repeat(10 * 1024) })).toBe(false);
  });
});

describe('M4.1 diagnostic codes: finding.suppressed (info), ignore.invalid (warn), ignore.unreadable (warn)', () => {
  it('M4.1 codes: the three codes are in the table with the right severity (severity rule: info = nothing lost, warn = part of the result missing)', () => {
    expect(DIAGNOSTIC_SEVERITY).toMatchObject({ 'finding.suppressed': 'info', 'ignore.invalid': 'warn', 'ignore.unreadable': 'warn' });
    expect(DIAGNOSTIC_CODES).toEqual(expect.arrayContaining(['finding.suppressed', 'ignore.invalid', 'ignore.unreadable']));
    expect(new Set(DIAGNOSTIC_CODES).size).toBe(DIAGNOSTIC_CODES.length);
  });
  it('M4.1 codes: DiagnosticSchema accepts the three as the engine emits them (args as in the spec)', () => {
    for (const d of [
      { code: 'finding.suppressed', severity: 'info', args: ['no-json-on-204', 'client:client/src/api.js#deleteMessage'] },
      { code: 'ignore.invalid', severity: 'warn', args: [3] },
      { code: 'ignore.unreadable', severity: 'warn', args: [] },
    ]) {
      expect(ok(DiagnosticSchema, d)).toBe(true);
      expect(DIAGNOSTIC_SEVERITY[d.code as keyof typeof DIAGNOSTIC_SEVERITY]).toBe(d.severity);
    }
  });
});

it('keeps the findings text boundary identical for all C0/C1 controls and Unicode code point limits', () => {
  const field = FindingSchema.shape.file;
  for (let code = 0; code < 256; code++) {
    const c = String.fromCharCode(code);
    const allowed = code >= 32 && (code < 127 || code > 159);
    expect(field.safeParse('path' + c).success, 'trailing byte ' + code).toBe(allowed);
    expect(field.safeParse('a' + c + 'b').success, 'internal byte ' + code).toBe(allowed);
  }
  expect(field.safeParse('😀'.repeat(512)).success).toBe(true);
  expect(field.safeParse('😀'.repeat(512) + 'x').success).toBe(false);
  expect(field.safeParse('a\u2028b\u2029c').success).toBe(true);
});
