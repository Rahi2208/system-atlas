// M4.3c u22 (spec 5.2): the pure functions behind the Test tab, on hand-made `TestRun` objects (passed / failed / flaky / skipped / file error / timedOut / truncated).
import { describe, expect, it } from 'vitest';
import type { TestCase, TestRun } from '@system-atlas/schema';
import { failureItems, fileRows, flakyItems, formatDuration, honestLabels, passRatio, viewOf } from '../src/state/testsView.ts';

type Over = Partial<Omit<TestRun, 'totals'>> & { totals?: Partial<TestRun['totals']> };
type Att = ['passed' | 'failed', string?];
const tc = (file: string, name: string, status: TestCase['status'], attempts: Att[] = []): TestCase => ({
  id: `${file}::${name}`,
  file,
  fullName: name,
  ancestors: [],
  title: name,
  status,
  attempts: attempts.map(([s, message], i) => ({ n: i + 1, status: s, durationMs: 1, ...(message === undefined ? {} : { message }) })),
});
/** a TestRun whose totals are counted from `tests` unless `totals` says otherwise */
function run(tests: TestCase[], o: Over = {}): TestRun {
  const count = (s: TestCase['status']): number => tests.filter((x) => x.status === s).length;
  const files = o.files ?? [...new Set(tests.map((x) => x.file))].map((file) => ({ file, status: tests.some((x) => x.file === file && x.status === 'fail') ? ('failed' as const) : ('passed' as const) }));
  return {
    schemaVersion: 1 as unknown as TestRun['schemaVersion'],
    runner: 'vitest',
    isolation: 'none',
    limits: { timeoutMs: 120_000, maxOutputBytes: 1_048_576, cpuEnforced: false, memoryEnforced: false },
    exitCode: 0,
    timedOut: false,
    truncated: false,
    durationMs: 1234,
    files,
    tests,
    diagnostics: [],
    ...o,
    totals: { files: files.length, tests: tests.length, pass: count('pass'), flaky: count('flaky'), fail: count('fail'), skipped: count('skipped'), todo: count('todo'), ...o.totals },
  };
}

describe('passRatio: (pass + flaky) / (tests - skipped - todo)', () => {
  it('counts flaky as passed and leaves skipped and todo out of the divisor', () => {
    const r = run([tc('a.ts', '1', 'pass'), tc('a.ts', '2', 'flaky', [['failed', 'x'], ['passed']]), tc('a.ts', '3', 'fail', [['failed', 'y']]), tc('a.ts', '4', 'skipped'), tc('a.ts', '5', 'todo')]);
    expect(passRatio(r.totals)).toEqual({ pass: 2, of: 3 });
  });
  it('0 tests: divisor 0, no NaN, no throw', () => {
    expect(passRatio(run([]).totals)).toEqual({ pass: 0, of: 0 });
  });
  it('all skipped: divisor 0 (the card must not say 0 / 0 as if it were a result)', () => {
    const r = run([tc('a.ts', '1', 'skipped'), tc('a.ts', '2', 'skipped'), tc('a.ts', '3', 'todo')]);
    expect(passRatio(r.totals)).toEqual({ pass: 0, of: 0 });
  });
  it('a totals block that is inconsistent (skipped > tests) never gives a negative divisor', () => {
    expect(passRatio({ files: 1, tests: 1, pass: 0, flaky: 0, fail: 0, skipped: 3, todo: 0 }).of).toBe(0);
  });
});

describe('fileRows: per file from `tests` + `files`, problems first, then flaky, then the rest, each group by path', () => {
  const tests = [
    tc('z/ok.test.ts', 'a', 'pass'),
    tc('z/ok.test.ts', 'b', 'pass'),
    tc('b/flaky.test.ts', 'a', 'flaky', [['failed', 'boom'], ['passed']]),
    tc('b/flaky.test.ts', 'b', 'pass'),
    tc('a/flaky.test.ts', 'a', 'flaky', [['failed'], ['failed'], ['passed']]),
    tc('c/bad.test.ts', 'a', 'fail', [['failed', 'expected 1']]),
    tc('c/bad.test.ts', 'b', 'pass'),
    tc('d/skip.test.ts', 'a', 'skipped'),
    tc('d/skip.test.ts', 'b', 'todo'),
  ];
  const files = [
    { file: 'z/ok.test.ts', status: 'passed' as const },
    { file: 'b/flaky.test.ts', status: 'passed' as const },
    { file: 'a/flaky.test.ts', status: 'passed' as const },
    { file: 'c/bad.test.ts', status: 'failed' as const },
    { file: 'd/skip.test.ts', status: 'skipped' as const },
    { file: 'e/broken.test.ts', status: 'error' as const, message: 'SyntaxError: nope' },
  ];
  const rows = fileRows(run(tests, { files }));
  it('a file with no test but status error still has a row, with its status', () => {
    const e = rows.find((r) => r.file === 'e/broken.test.ts');
    expect(e).toMatchObject({ status: 'error', passed: 0, of: 0, flaky: 0 });
  });
  it('order: error/failed (by path), then files with flaky tests (by path), then the rest (by path)', () => {
    expect(rows.map((r) => r.file)).toEqual(['c/bad.test.ts', 'e/broken.test.ts', 'a/flaky.test.ts', 'b/flaky.test.ts', 'd/skip.test.ts', 'z/ok.test.ts']);
  });
  it('a/b = (pass + flaky) / (tests - skipped - todo) per file, flaky count per file', () => {
    const by = (f: string) => rows.find((r) => r.file === f)!;
    expect(by('c/bad.test.ts')).toMatchObject({ passed: 1, of: 2, flaky: 0, status: 'failed' });
    expect(by('b/flaky.test.ts')).toMatchObject({ passed: 2, of: 2, flaky: 1, status: 'passed' });
    expect(by('a/flaky.test.ts')).toMatchObject({ passed: 1, of: 1, flaky: 1 });
    expect(by('d/skip.test.ts')).toMatchObject({ passed: 0, of: 0, status: 'skipped' });
    expect(by('z/ok.test.ts')).toMatchObject({ passed: 2, of: 2, flaky: 0, status: 'passed' });
  });
  it('a failing test makes its file a problem even when the file says passed (no hidden failure)', () => {
    const r = fileRows(run([tc('x.ts', 'a', 'fail', [['failed']])], { files: [{ file: 'x.ts', status: 'passed' }] }));
    expect(r[0]).toMatchObject({ file: 'x.ts', status: 'failed' });
  });
  it('a test whose file is not in `files` still gets a row', () => {
    const r = fileRows(run([tc('lost.ts', 'a', 'pass')], { files: [] }));
    expect(r.map((x) => x.file)).toEqual(['lost.ts']);
  });
  it('0 tests and 0 files: no rows', () => {
    expect(fileRows(run([]))).toEqual([]);
  });
  it('the order is by path with plain comparison (same on every machine and language)', () => {
    const r = fileRows(run([tc('B.ts', 'a', 'pass'), tc('a.ts', 'a', 'pass'), tc('_.ts', 'a', 'pass')]));
    expect(r.map((x) => x.file)).toEqual(['B.ts', '_.ts', 'a.ts']);
  });
  it('5000 tests in 1000 files are grouped in one pass (fast)', () => {
    const many: TestCase[] = [];
    for (let f = 0; f < 1000; f++) for (let i = 0; i < 5; i++) many.push(tc(`pkg/f${String(f).padStart(4, '0')}.test.ts`, `t${i}`, f % 100 === 0 && i === 0 ? 'fail' : 'pass', f % 100 === 0 && i === 0 ? [['failed', 'm']] : []));
    const t0 = performance.now();
    const r = fileRows(run(many));
    expect(performance.now() - t0, "one pass, not quadratic (loose ceiling: the unit suite runs 33 workers on a slow laptop)").toBeLessThan(1000);
    expect(r).toHaveLength(1000);
    expect(r[0]!.status).toBe('failed');
    expect(r.slice(0, 10).every((x) => x.status === 'failed')).toBe(true);
  });
});

describe('failureItems / flakyItems', () => {
  it('a failed test: fullName, file, the message of the LAST failed attempt', () => {
    const r = run([tc('a.ts', 'suite works', 'fail', [['failed', 'first'], ['failed', 'second'], ['failed', 'last']])]);
    expect(failureItems(r)).toEqual([{ id: 'a.ts::suite works', kind: 'test', name: 'suite works', file: 'a.ts', message: 'last' }]);
  });
  it('the message comes from the last FAILED attempt (not a passed one), and is null when that attempt has none', () => {
    expect(failureItems(run([tc('a.ts', 'n', 'fail', [['failed']])]))[0]!.message).toBeNull();
    expect(failureItems(run([tc('a.ts', 'n', 'fail', [['failed', 'm1'], ['passed', 'stray']])]))[0]!.message).toBe('m1');
    expect(failureItems(run([tc('a.ts', 'n', 'fail', [['failed', 'm1'], ['failed']])]))[0]!.message).toBeNull();
  });
  it('a file with status error is listed with its message (or null); a failed file with tests is not listed twice', () => {
    const r = run([tc('a.ts', 'x', 'fail', [['failed', 'bad']])], { files: [{ file: 'a.ts', status: 'failed' }, { file: 'e.ts', status: 'error', message: 'Cannot find module' }, { file: 'e2.ts', status: 'error' }] });
    const it_ = failureItems(r);
    expect(it_.map((x) => [x.kind, x.file, x.message])).toEqual([
      ['file', 'e.ts', 'Cannot find module'],
      ['file', 'e2.ts', null],
      ['test', 'a.ts', 'bad'],
    ]);
  });
  it('flaky: "failed then passed (n attempts)" = the number of attempts; flaky is not in the failures', () => {
    const r = run([tc('a.ts', 'f', 'flaky', [['failed', 'x'], ['failed', 'y'], ['passed']]), tc('a.ts', 'ok', 'pass')]);
    expect(failureItems(r)).toEqual([]);
    expect(flakyItems(r)).toEqual([{ id: 'a.ts::f', name: 'f', file: 'a.ts', attempts: 3 }]);
  });
  it('nothing failed and nothing flaky: both lists are empty', () => {
    const r = run([tc('a.ts', 'ok', 'pass')]);
    expect(failureItems(r)).toEqual([]);
    expect(flakyItems(r)).toEqual([]);
  });
});

describe('honestLabels (5.2)', () => {
  const keys = (r: TestRun): string[] => honestLabels(r).map((l) => l.key);
  it('always: no isolation, CPU not limited, memory not limited', () => {
    expect(keys(run([tc('a.ts', 'ok', 'pass')]))).toEqual(['isolation', 'cpu', 'ram']);
  });
  it('timedOut and truncated add their label', () => {
    expect(keys(run([], { timedOut: true, truncated: true }))).toEqual(['isolation', 'cpu', 'ram', 'timedOut', 'truncated']);
  });
  it('exitCode other than 0 WITHOUT a failed test is shown, with the code', () => {
    const l = honestLabels(run([tc('a.ts', 'ok', 'pass')], { exitCode: 2 })).find((x) => x.key === 'exit');
    expect(l).toEqual({ key: 'exit', args: [2] });
  });
  it('exitCode other than 0 WITH a failed test is not shown (the failed test explains it)', () => {
    expect(keys(run([tc('a.ts', 'bad', 'fail', [['failed']])], { exitCode: 1 }))).not.toContain('exit');
  });
  it('exitCode 0 is not shown; exitCode null (killed) is shown as its own label', () => {
    expect(keys(run([tc('a.ts', 'ok', 'pass')], { exitCode: 0 }))).not.toContain('exit');
    expect(keys(run([tc('a.ts', 'ok', 'pass')], { exitCode: null }))).toContain('killed');
  });
});

describe('viewOf and formatDuration', () => {
  it('formatDuration: ms under a second, seconds with one decimal in the language of the page, minutes', () => {
    expect(formatDuration('en', 420)).toBe('420 ms');
    expect(formatDuration('en', 1234)).toBe('1.2 s');
    expect(formatDuration('id', 1234)).toBe('1,2 s');
    expect(formatDuration('es', 59_999)).toBe('1 min 0 s');
    expect(formatDuration('en', 61_000)).toBe('1 min 1 s');
    expect(formatDuration('en', 0)).toBe('0 ms');
  });
  it('formatDuration never prints NaN for odd input', () => {
    expect(formatDuration('en', Number.NaN)).toBe('0 ms');
    expect(formatDuration('en', -5)).toBe('0 ms');
  });
  it('viewOf builds everything once from one TestRun', () => {
    const v = viewOf(run([tc('a.ts', 'ok', 'pass'), tc('a.ts', 'f', 'flaky', [['failed'], ['passed']])]));
    expect(v.ratio).toEqual({ pass: 2, of: 2 });
    expect(v.rows).toHaveLength(1);
    expect(v.flaky).toHaveLength(1);
    expect(v.failures).toEqual([]);
  });
});

// ---------------------------------------------------------------- u22 r3 (spec 5.2b)
describe('5.2b (1): the status of a path with several entries is the WORST one, in any order', () => {
  const rowOf = (files: TestRun['files'], tests: TestCase[] = []) => fileRows(run(tests, { files }));
  const pairs: [TestRun['files'][number]['status'], TestRun['files'][number]['status'], TestRun['files'][number]['status']][] = [
    ['error', 'passed', 'error'],
    ['passed', 'error', 'error'],
    ['failed', 'passed', 'failed'],
    ['passed', 'failed', 'failed'],
    ['error', 'failed', 'error'],
    ['failed', 'error', 'error'],
    ['skipped', 'passed', 'passed'],
    ['passed', 'skipped', 'passed'],
    ['skipped', 'failed', 'failed'],
    ['error', 'skipped', 'error'],
  ];
  for (const [a, b, want] of pairs) {
    it(`${a} then ${b} -> ${want}`, () => {
      const rows = rowOf([{ file: 'p.ts', status: a }, { file: 'p.ts', status: b }]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ file: 'p.ts', status: want });
    });
  }
  it('error and passed in both orders: group 0, so the row is at the top above a passing file and a flaky file', () => {
    const tests = [tc('a-flaky.ts', 'f', 'flaky', [['failed'], ['passed']]), tc('b-ok.ts', 'o', 'pass')];
    for (const order of [['error', 'passed'], ['passed', 'error']] as const) {
      const rows = rowOf([{ file: 'a-flaky.ts', status: 'passed' }, { file: 'b-ok.ts', status: 'passed' }, { file: 'z-proj.ts', status: order[0] }, { file: 'z-proj.ts', status: order[1] }], tests);
      expect(rows.map((r) => r.file)).toEqual(['z-proj.ts', 'a-flaky.ts', 'b-ok.ts']);
      expect(rows[0]).toMatchObject({ status: 'error', group: 0 });
    }
  });
  it('the a / b of the path still comes from ALL tests with that path', () => {
    const rows = rowOf([{ file: 'p.ts', status: 'passed' }, { file: 'p.ts', status: 'error' }], [tc('p.ts', '1', 'pass'), tc('p.ts', '2', 'pass'), tc('p.ts', '3', 'skipped')]);
    expect(rows[0]).toMatchObject({ passed: 2, of: 2, status: 'error' });
  });
  it('the failure list has the path once, as an error, whatever the order of its entries', () => {
    for (const order of [['error', 'passed'], ['passed', 'error']] as const) {
      const r = run([], { files: [{ file: 'p.ts', status: order[0], ...(order[0] === 'error' ? { message: 'boom' } : {}) }, { file: 'p.ts', status: order[1], ...(order[1] === 'error' ? { message: 'boom' } : {}) }] });
      expect(failureItems(r).map((x) => [x.kind, x.file, x.message])).toEqual([['file', 'p.ts', 'boom']]);
    }
  });
});

describe('5.2b (2): failed files without a failed test, and the verdict of the run', () => {
  it('a `failed` file with no failed TestCase (a hook failed) is in the failure list with its message; with a failed TestCase it is not listed twice', () => {
    const r = run([tc('h.ts', 'ok', 'pass'), tc('t.ts', 'bad', 'fail', [['failed', 'x']])], { files: [{ file: 'h.ts', status: 'failed', message: 'beforeAll threw' }, { file: 't.ts', status: 'failed' }], exitCode: 1 });
    expect(failureItems(r).map((x) => [x.kind, x.file, x.message])).toEqual([['file', 'h.ts', 'beforeAll threw'], ['test', 't.ts', 'x']]);
    expect(failureItems(r)[0]).toMatchObject({ fileStatus: 'failed' });
  });
  it('a `failed` file without any message is listed with message null', () => {
    const r = run([tc('h.ts', 'ok', 'pass')], { files: [{ file: 'h.ts', status: 'failed' }], exitCode: 1 });
    expect(failureItems(r).map((x) => [x.file, x.message])).toEqual([['h.ts', null]]);
  });
  const verdict = (r: TestRun) => viewOf(r).verdict;
  const ok = (): TestCase[] => [tc('a.ts', '1', 'pass'), tc('a.ts', '2', 'flaky', [['failed'], ['passed']])];
  it('clean: tests ran, nothing failed, no file error / failed, no timeout, no truncation, exit 0', () => {
    expect(verdict(run(ok()))).toBe('clean');
  });
  it('failures -> failed', () => {
    expect(verdict(run([tc('a.ts', 'b', 'fail', [['failed']])], { exitCode: 1 }))).toBe('failed');
    expect(verdict(run(ok(), { files: [{ file: 'a.ts', status: 'failed' }], exitCode: 1 }))).toBe('failed');
    expect(verdict(run(ok(), { files: [{ file: 'a.ts', status: 'error' }], exitCode: 1 }))).toBe('failed');
  });
  it('no failure on record but not clean (timedOut / truncated / exit code other than 0 / killed) -> notClean', () => {
    expect(verdict(run(ok(), { timedOut: true }))).toBe('notClean');
    expect(verdict(run(ok(), { truncated: true }))).toBe('notClean');
    expect(verdict(run(ok(), { exitCode: 1 }))).toBe('notClean');
    expect(verdict(run(ok(), { exitCode: null }))).toBe('notClean');
  });
  it('nothing ran (0 tests, all skipped / todo) -> nothing, never clean', () => {
    expect(verdict(run([]))).toBe('nothing');
    expect(verdict(run([tc('a.ts', 's', 'skipped'), tc('a.ts', 't', 'todo')]))).toBe('nothing');
  });
});

it('builds rows, failures and flaky details in one pass over each input list', () => {
  const input = run([tc('a', 'first', 'fail', [['failed', 'reason']]), tc('b', 'retry', 'flaky', [['failed'], ['passed']])]);
  const expected = { rows: fileRows(input), failures: failureItems(input), flaky: flakyItems(input) };
  function counted<T>(values: T[]) {
    let reads = 0;
    const list = new Proxy(values, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    return { list, reads: () => reads };
  }
  const tests = counted(input.tests);
  const files = counted(input.files);
  expect(viewOf({ ...input, tests: tests.list, files: files.list })).toMatchObject(expected);
  expect(tests.reads()).toBe(input.tests.length);
  expect(files.reads()).toBe(input.files.length);
});
