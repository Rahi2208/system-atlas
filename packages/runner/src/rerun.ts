import type { TestAttempt, TestCase, TestStatus } from '@system-atlas/schema';
import type { ParsedTest } from './parse-jest.ts';
import type { Redactor } from './redact.ts';

// Flaky detection (M2-7, F-2). The unit is the FILE: a file is run again, alone, up to maxReruns times, and only
// while it still needs it. WHICH files are asked is decided in runTests (index.ts), after every attempt, from the
// FULL report of that attempt only: the files with a failing test in it, plus the files that failed with no failing
// test (a beforeAll / afterAll threw). Nothing is carried over from earlier attempts.
// This book only keeps the test attempts and the results built from them; runTests also uses failingFiles() at the
// end, for file.failed (a failed file with no stored test whose last attempt failed). Every rerun re-executes the
// PASSING tests of that file too (their side effects happen again); that is documented, not hidden.
// A path that the report lists more than once (Vitest `projects`, F-2e) is never rerun, so the n-th test of a path
// and name (same path + full name twice) is the same test in every report of this book: runTests keeps such paths out.
//
// A test's status:
//   pass  = every attempt it has passed (only attempt 1 when its file was not rerun)
//   flaky = it has both passed and failed attempts
//   fail  = every attempt failed
//   skipped / todo stay as the runner says, unless the test has an attempt (a rerun ran it): then the attempts decide.

/** Code point order (UTF-8 byte order is the same thing), not UTF-16 order. */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

interface Entry {
  file: string;
  fullName: string;
  ancestors: string[];
  title: string;
  runnerStatus: ParsedTest['status'];
  attempts: { n: number; status: 'passed' | 'failed'; durationMs: number; message?: string }[];
}

export class TestBook {
  private readonly entries: Entry[] = [];
  private readonly byKey = new Map<string, Entry>();

  private static keysOf(tests: ParsedTest[]): string[] {
    // same file + same full name twice in one report: the n-th one is a different test
    const seen = new Map<string, number>();
    return tests.map((t) => {
      const base = `${t.file}\0${t.fullName}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return `${base}\0${n}`;
    });
  }

  /** attempt 1: every test of the report starts an entry */
  addFirst(tests: ParsedTest[]): void {
    const keys = TestBook.keysOf(tests);
    tests.forEach((t, i) => {
      const e: Entry = {
        file: t.file,
        fullName: t.fullName,
        ancestors: t.ancestors,
        title: t.title,
        runnerStatus: t.status,
        attempts: [],
      };
      this.entries.push(e);
      this.byKey.set(keys[i] as string, e);
      this.record(e, 1, t);
    });
  }

  /**
   * a rerun: only tests of the asked files, and only tests that attempt 1 already knew.
   * Returns the asked files that have a FAILED test in this report that is not stored (F-2b, round 11).
   */
  addRerun(n: number, tests: ParsedTest[], askedFiles: ReadonlySet<string>): Set<string> {
    const keys = TestBook.keysOf(tests);
    const unstored = new Set<string>();
    tests.forEach((t, i) => {
      if (!askedFiles.has(t.file)) return;
      const e = this.byKey.get(keys[i] as string);
      if (e) this.record(e, n, t);
      else if (t.status === 'failed') unstored.add(t.file);
    });
    return unstored;
  }

  private record(e: Entry, n: number, t: ParsedTest): void {
    if (t.status !== 'passed' && t.status !== 'failed') return;
    const a: Entry['attempts'][number] = { n, status: t.status, durationMs: t.durationMs };
    if (t.message !== undefined) a.message = t.message;
    e.attempts.push(a);
  }

  /** files whose latest attempt of some test is a failure */
  failingFiles(): string[] {
    const out = new Set<string>();
    for (const e of this.entries) {
      const last = e.attempts[e.attempts.length - 1];
      if (last?.status === 'failed') out.add(e.file);
    }
    return [...out].sort(compareCodePoints);
  }

  cut(max: number): void {
    // keep the first `max` tests of the first report
    if (this.entries.length <= max) return;
    const dropped = this.entries.splice(max);
    const drop = new Set(dropped);
    for (const [k, e] of this.byKey) if (drop.has(e)) this.byKey.delete(k);
  }

  size(): number {
    return this.entries.length;
  }

  toTestCases(redact: Redactor): TestCase[] {
    const sorted = this.entries
      .map((e, i) => ({ e, i }))
      .sort((a, b) => compareCodePoints(a.e.file, b.e.file) || a.i - b.i)
      .map((x) => x.e);
    const idCount = new Map<string, number>();
    return sorted.map((e): TestCase => {
      const file = redact(e.file);
      const fullName = redact(e.fullName);
      const base = `${file}::${fullName}`;
      const n = (idCount.get(base) ?? 0) + 1;
      idCount.set(base, n);
      const attempts: TestAttempt[] = e.attempts.map((a) => {
        const out: TestAttempt = { n: a.n, status: a.status, durationMs: a.durationMs };
        if (a.message !== undefined) out.message = redact(a.message);
        return out;
      });
      return {
        id: n === 1 ? base : `${base}#${n}`,
        file,
        fullName,
        ancestors: e.ancestors.map((x) => redact(x)),
        title: redact(e.title),
        status: statusOf(e),
        attempts,
      };
    });
  }
}

function statusOf(e: Entry): TestStatus {
  // skipped / todo only when no attempt ran: a test skipped by a failed beforeAll that ran in a rerun takes its status from its attempts (F-2a)
  if (e.attempts.length === 0) {
    if (e.runnerStatus === 'skipped') return 'skipped';
    if (e.runnerStatus === 'todo') return 'todo';
  }
  const passed = e.attempts.filter((a) => a.status === 'passed').length;
  const failed = e.attempts.length - passed;
  if (failed === 0) return 'pass';
  return passed > 0 ? 'flaky' : 'fail';
}
