/* eslint-disable @typescript-eslint/no-explicit-any */
// M2 schema tests: TestRun (spec M2.1 "TestRun" and M2.3 first row) and the file.error code (M2-12).
import { describe, expect, it } from 'vitest';
import {
  AtlasError,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_SEVERITY,
  SCHEMA_VERSION,
  TestAttemptSchema,
  TestCaseSchema,
  TestFileResultSchema,
  TestRunSchema,
} from '../src/index.ts';

type Json = Record<string, unknown>;

// the sample is written from the spec interface, field by field
const sampleRun = (): Json => ({
  schemaVersion: 1,
  runner: 'vitest',
  isolation: 'none',
  limits: { timeoutMs: 300000, maxOutputBytes: 5242880, cpuEnforced: false, memoryEnforced: false },
  exitCode: 1,
  timedOut: false,
  truncated: false,
  durationMs: 1234,
  totals: { files: 2, tests: 3, pass: 1, flaky: 1, fail: 1, skipped: 0, todo: 0 },
  files: [
    { file: 'test/a.test.js', status: 'failed', message: 'boom' },
    { file: 'test/b.test.js', status: 'passed' },
  ],
  tests: [
    {
      id: 'test/a.test.js::a fails',
      file: 'test/a.test.js',
      fullName: 'a fails',
      ancestors: ['a'],
      title: 'fails',
      status: 'fail',
      attempts: [
        { n: 1, status: 'failed', durationMs: 1.5, message: 'x' },
        { n: 2, status: 'failed', durationMs: 2 },
      ],
    },
    {
      id: 'test/a.test.js::a flaky',
      file: 'test/a.test.js',
      fullName: 'a flaky',
      ancestors: ['a'],
      title: 'flaky',
      status: 'flaky',
      attempts: [
        { n: 1, status: 'failed', durationMs: 1 },
        { n: 2, status: 'passed', durationMs: 1 },
      ],
    },
    {
      id: 'test/b.test.js::b ok',
      file: 'test/b.test.js',
      fullName: 'b ok',
      ancestors: [],
      title: 'b ok',
      status: 'pass',
      attempts: [{ n: 1, status: 'passed', durationMs: 0 }],
    },
  ],
  diagnostics: [{ code: 'tests.none', severity: 'info', args: [] }],
});

const ok = (v: unknown): boolean => TestRunSchema.safeParse(v).success;

/** apply a mutation to a fresh sample */
const mutate = (fn: (r: any) => void): unknown => {
  const r: any = sampleRun();
  fn(r);
  return r;
};

describe('schema TestRun: valid samples', () => {
  it('happy-path: the sample from the spec interface is valid', () => {
    const r = TestRunSchema.safeParse(sampleRun());
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  it('happy-path: runner null (unsupported project), jest, and exitCode null (killed) are valid', () => {
    expect(ok(mutate((r) => (r.runner = null)))).toBe(true);
    expect(ok(mutate((r) => (r.runner = 'jest')))).toBe(true);
    expect(ok(mutate((r) => (r.exitCode = null)))).toBe(true);
    expect(ok(mutate((r) => (r.exitCode = 0)))).toBe(true);
  });

  it('happy-path: an empty run (no files, no tests, no diagnostics) is valid', () => {
    expect(
      ok(
        mutate((r) => {
          r.files = [];
          r.tests = [];
          r.diagnostics = [];
          r.totals = { files: 0, tests: 0, pass: 0, flaky: 0, fail: 0, skipped: 0, todo: 0 };
        }),
      ),
    ).toBe(true);
  });

  it('every TestStatus and every TestFileResult status is accepted', () => {
    for (const s of ['pass', 'flaky', 'fail', 'skipped', 'todo']) {
      expect(ok(mutate((r) => (r.tests[0].status = s))), s).toBe(true);
    }
    for (const s of ['passed', 'failed', 'skipped', 'error']) {
      expect(ok(mutate((r) => (r.files[0].status = s))), s).toBe(true);
    }
  });

  it('schemaVersion uses the same SCHEMA_VERSION as Graph (1)', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(sampleRun()['schemaVersion']).toBe(SCHEMA_VERSION);
  });
});

describe('schema TestRun: each invalid field fails', () => {
  const bad: Array<[string, (r: any) => void]> = [
    ['schemaVersion 2', (r) => (r.schemaVersion = 2)],
    ['schemaVersion string', (r) => (r.schemaVersion = '1')],
    ['schemaVersion missing', (r) => delete r.schemaVersion],
    ['runner "mocha"', (r) => (r.runner = 'mocha')],
    ['runner undefined (missing)', (r) => delete r.runner],
    ['runner number', (r) => (r.runner = 1)],
    ['isolation missing', (r) => delete r.isolation],
    ['isolation "docker"', (r) => (r.isolation = 'docker')],
    ['isolation "sandbox"', (r) => (r.isolation = 'sandbox')],
    ['isolation true', (r) => (r.isolation = true)],
    ['isolation "None" (case)', (r) => (r.isolation = 'None')],
    ['limits missing', (r) => delete r.limits],
    ['limits.timeoutMs negative', (r) => (r.limits.timeoutMs = -1)],
    ['limits.timeoutMs fraction', (r) => (r.limits.timeoutMs = 1.5)],
    ['limits.timeoutMs string', (r) => (r.limits.timeoutMs = '300000')],
    ['limits.maxOutputBytes negative', (r) => (r.limits.maxOutputBytes = -5)],
    ['limits.maxOutputBytes missing', (r) => delete r.limits.maxOutputBytes],
    ['limits.cpuEnforced true', (r) => (r.limits.cpuEnforced = true)],
    ['limits.cpuEnforced missing', (r) => delete r.limits.cpuEnforced],
    ['limits.cpuEnforced "false" string', (r) => (r.limits.cpuEnforced = 'false')],
    ['limits.cpuEnforced 0', (r) => (r.limits.cpuEnforced = 0)],
    ['limits.memoryEnforced true', (r) => (r.limits.memoryEnforced = true)],
    ['limits.memoryEnforced missing', (r) => delete r.limits.memoryEnforced],
    ['limits.memoryEnforced null', (r) => (r.limits.memoryEnforced = null)],
    ['exitCode fraction', (r) => (r.exitCode = 1.5)],
    ['exitCode string', (r) => (r.exitCode = '1')],
    ['exitCode undefined (missing)', (r) => delete r.exitCode],
    ['timedOut missing', (r) => delete r.timedOut],
    ['timedOut "no"', (r) => (r.timedOut = 'no')],
    ['truncated missing', (r) => delete r.truncated],
    ['truncated 1', (r) => (r.truncated = 1)],
    ['durationMs negative', (r) => (r.durationMs = -1)],
    ['durationMs string', (r) => (r.durationMs = '5')],
    ['durationMs missing', (r) => delete r.durationMs],
    ['totals missing', (r) => delete r.totals],
    ['totals.files negative', (r) => (r.totals.files = -1)],
    ['totals.tests fraction', (r) => (r.totals.tests = 0.5)],
    ['totals.pass missing', (r) => delete r.totals.pass],
    ['totals.flaky string', (r) => (r.totals.flaky = '1')],
    ['totals.fail missing', (r) => delete r.totals.fail],
    ['totals.skipped negative', (r) => (r.totals.skipped = -2)],
    ['totals.todo missing', (r) => delete r.totals.todo],
    ['files not an array', (r) => (r.files = {})],
    ['files missing', (r) => delete r.files],
    ['file.status unknown', (r) => (r.files[0].status = 'ok')],
    ['file.file number', (r) => (r.files[0].file = 5)],
    ['file.file missing', (r) => delete r.files[0].file],
    ['file.message number', (r) => (r.files[0].message = 5)],
    ['tests not an array', (r) => (r.tests = 'x')],
    ['tests missing', (r) => delete r.tests],
    ['test.status "passed" (a file/attempt word)', (r) => (r.tests[0].status = 'passed')],
    ['test.status "PASS"', (r) => (r.tests[0].status = 'PASS')],
    ['test.id number', (r) => (r.tests[0].id = 1)],
    ['test.id missing', (r) => delete r.tests[0].id],
    ['test.file missing', (r) => delete r.tests[0].file],
    ['test.fullName missing', (r) => delete r.tests[0].fullName],
    ['test.ancestors not strings', (r) => (r.tests[0].ancestors = [1])],
    ['test.ancestors missing', (r) => delete r.tests[0].ancestors],
    ['test.title missing', (r) => delete r.tests[0].title],
    ['test.attempts missing', (r) => delete r.tests[0].attempts],
    ['attempt.n 0', (r) => (r.tests[0].attempts[0].n = 0)],
    ['attempt.n fraction', (r) => (r.tests[0].attempts[0].n = 1.5)],
    ['attempt.n missing', (r) => delete r.tests[0].attempts[0].n],
    ['attempt.status "pass" (test word)', (r) => (r.tests[0].attempts[0].status = 'pass')],
    ['attempt.status "skipped"', (r) => (r.tests[0].attempts[0].status = 'skipped')],
    ['attempt.durationMs negative', (r) => (r.tests[0].attempts[0].durationMs = -0.1)],
    ['attempt.durationMs missing', (r) => delete r.tests[0].attempts[0].durationMs],
    ['attempt.message number', (r) => (r.tests[0].attempts[0].message = 3)],
    ['diagnostics missing', (r) => delete r.diagnostics],
    ['diagnostic severity "fatal"', (r) => (r.diagnostics[0].severity = 'fatal')],
    ['diagnostic code number', (r) => (r.diagnostics[0].code = 5)],
    ['diagnostic args missing', (r) => delete r.diagnostics[0].args],
    ['diagnostic args with object', (r) => (r.diagnostics[0].args = [{}])],
    ['diagnostic line fraction', (r) => (r.diagnostics[0].line = 1.5)],
    ['null instead of object', () => null],
  ];
  for (const [name, fn] of bad) {
    it(`invalid: ${name}`, () => {
      const v = name === 'null instead of object' ? null : mutate(fn);
      expect(ok(v)).toBe(false);
    });
  }

  it('not an object at all (string, array, number, undefined) fails', () => {
    for (const v of ['x', [], 5, undefined, true]) expect(ok(v)).toBe(false);
  });
});

describe('schema TestRun: isolation is "none" and the two limits are false, always', () => {
  it('isolation: only the literal "none" is accepted', () => {
    expect(ok(mutate((r) => (r.isolation = 'none')))).toBe(true);
    for (const v of ['container', 'docker', 'vm', 'sandbox', 'NONE', '', null, 0, false]) {
      expect(ok(mutate((r) => (r.isolation = v))), String(v)).toBe(false);
    }
  });

  it('cpuEnforced and memoryEnforced: only literal false is accepted', () => {
    for (const k of ['cpuEnforced', 'memoryEnforced']) {
      expect(ok(mutate((r) => (r.limits[k] = false))), k).toBe(true);
      for (const v of [true, 'false', 0, null, 1]) {
        expect(ok(mutate((r) => (r.limits[k] = v))), `${k}=${String(v)}`).toBe(false);
      }
    }
  });
});

describe('schema TestRun: .strict() rejects extra fields at every level', () => {
  const extra: Array<[string, (r: any) => void]> = [
    ['root', (r) => (r.success = true)],
    ['limits', (r) => (r.limits.sandbox = true)],
    ['totals', (r) => (r.totals.errors = 1)],
    ['file', (r) => (r.files[0].durationMs = 3)],
    ['test', (r) => (r.tests[0].location = 'x')],
    ['attempt', (r) => (r.tests[0].attempts[0].stack = 'x')],
    ['diagnostic', (r) => (r.diagnostics[0].extra = 1)],
  ];
  for (const [where, fn] of extra) {
    it(`extra field on ${where} is rejected`, () => {
      expect(ok(mutate(fn))).toBe(false);
    });
  }

  it('the sub-schemas are strict too (TestAttempt, TestCase, TestFileResult)', () => {
    expect(TestAttemptSchema.safeParse({ n: 1, status: 'passed', durationMs: 1, x: 1 }).success).toBe(false);
    expect(TestAttemptSchema.safeParse({ n: 1, status: 'passed', durationMs: 1 }).success).toBe(true);
    expect(TestFileResultSchema.safeParse({ file: 'a', status: 'passed', x: 1 }).success).toBe(false);
    expect(TestFileResultSchema.safeParse({ file: 'a', status: 'error' }).success).toBe(true);
    const tc = (sampleRun()['tests'] as Json[])[0] as Json;
    expect(TestCaseSchema.safeParse(tc).success).toBe(true);
    expect(TestCaseSchema.safeParse({ ...tc, x: 1 }).success).toBe(false);
  });

  it('success is NOT a field (derived by the consumer, M2-12)', () => {
    expect(ok(mutate((r) => (r.success = false)))).toBe(false);
  });
});

describe('schema TestRun: JSON round trip', () => {
  it('parse -> stringify -> parse equals the input', () => {
    const input = sampleRun();
    const first = TestRunSchema.parse(input);
    const text = JSON.stringify(first);
    const second = TestRunSchema.parse(JSON.parse(text));
    expect(second).toEqual(first);
    expect(second).toEqual(input);
    expect(JSON.stringify(second)).toBe(text);
  });

  it('a stored sample with optional messages kept and absent optionals stay absent', () => {
    const run = TestRunSchema.parse(sampleRun());
    expect(run.files[0]?.message).toBe('boom');
    expect('message' in (run.files[1] as object)).toBe(false);
    expect('message' in (run.tests[0]?.attempts[1] as object)).toBe(false);
  });
});

describe('schema: file.error (M2-12) and the code list', () => {
  it('file.error is in the code list with severity error', () => {
    expect(DIAGNOSTIC_CODES).toContain('file.error');
    expect(DIAGNOSTIC_SEVERITY['file.error']).toBe('error');
  });

  it('a diagnostic { code: "file.error", severity: "error", args: [relative file] } fits a TestRun', () => {
    const r = mutate((x) => (x.diagnostics = [{ code: 'file.error', severity: 'error', args: ['test/broken.test.js'] }]));
    expect(ok(r)).toBe(true);
  });

  it('the code list has no duplicates and every code has a severity', () => {
    expect(new Set(DIAGNOSTIC_CODES).size).toBe(DIAGNOSTIC_CODES.length);
    for (const c of DIAGNOSTIC_CODES) expect(['error', 'warn', 'info']).toContain(DIAGNOSTIC_SEVERITY[c]);
  });

  it('all new M2 codes are in the list', () => {
    for (const c of [
      'limit.hit', 'option.invalid', 'cache.disabled', 'file.unreadable', 'runner.unsupported', 'deps.missing', 'copy.tooLarge',
      'mirror.failed', 'run.timeout', 'run.reportMissing', 'file.error', 'source.changed', 'tests.none', 'env.refused',
    ]) {
      expect(DIAGNOSTIC_CODES, c).toContain(c);
    }
  });
});

describe('schema: AtlasError codes (M2-6, M2.0)', () => {
  it('AtlasError carries trust.required and folder.unreadable and is an Error', () => {
    for (const code of ['trust.required', 'folder.unreadable', 'folder.notFound', 'folder.notDirectory', 'aborted'] as const) {
      const e = new AtlasError(code);
      expect(e).toBeInstanceOf(Error);
      expect(e.code).toBe(code);
      expect(e.name).toBe('AtlasError');
    }
  });
});
