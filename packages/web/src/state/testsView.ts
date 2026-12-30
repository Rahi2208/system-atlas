// M4.3c u22 (spec 5.2): everything the Test tab shows, worked out from one `TestRun` (A-0: no server or schema change, the numbers are derived here).
// Pure functions: no DOM, no store. Text from the project (names, files, messages) stays plain strings; the component puts them on screen through `Safe`.
import type { TestsResponse } from '../api/schema.ts';
import type { Lang } from '../i18n/index.ts';

export type TestRun = TestsResponse['tests'];
type Totals = TestRun['totals'];

/** "Test lulus": `pass + flaky` out of `tests - skipped - todo`. `of` is 0 when nothing was counted (no tests, or all skipped): the card then says so instead of printing 0 / 0. */
export function passRatio(totals: Totals): { pass: number; of: number } {
  return { pass: totals.pass + totals.flaky, of: Math.max(0, totals.tests - totals.skipped - totals.todo) };
}

export type FileStatus = 'passed' | 'failed' | 'skipped' | 'error';
export interface FileRow {
  file: string;
  /** the status the row shows: `error` / `failed` from the report, or `failed` when one of its tests failed (a failure is never hidden by the file status) */
  status: FileStatus;
  /** tests that passed (`pass` + `flaky`) out of the ones counted (not skipped, not todo) */
  passed: number;
  of: number;
  flaky: number;
  /** 0 = error / failed, 1 = has a flaky test, 2 = the rest (the order of the table) */
  group: 0 | 1 | 2;
}

/** the ONE place that says which status wins when a path has several entries (Vitest `projects`): the worst one, not the last one */
const STATUS_RANK: Record<FileStatus, number> = { skipped: 0, passed: 1, failed: 2, error: 3 };
interface Merged {
  status: FileStatus;
  message: string | null;
}
/** one status (and the message of the entry that won) per path of `run.files`, in order of first appearance; the order of the entries does not matter */
function mergedFiles(run: TestRun): Map<string, Merged> {
  const out = new Map<string, Merged>();
  for (const f of run.files) {
    const have = out.get(f.file);
    if (have === undefined || STATUS_RANK[f.status] > STATUS_RANK[have.status]) out.set(f.file, { status: f.status, message: f.message ?? null });
    else if (STATUS_RANK[f.status] === STATUS_RANK[have.status] && have.message === null && f.message !== undefined) have.message = f.message;
  }
  return out;
}

/** plain code-unit order: the same on every machine and in every language */
const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Acc {
  passed: number;
  of: number;
  flaky: number;
  fail: number;
  any: number;
}
/** one row per file of `files` plus every file only seen in `tests`; a file without tests keeps its own status */
function summarize(run: TestRun) {
  const failed: TestRun['tests'] = [];
  const flaky: FlakyItem[] = [];
  const acc = new Map<string, Acc>();
  for (const t of run.tests) {
    let a = acc.get(t.file);
    if (a === undefined) acc.set(t.file, (a = { passed: 0, of: 0, flaky: 0, fail: 0, any: 0 }));
    a.any++;
    if (t.status === 'skipped' || t.status === 'todo') continue;
    a.of++;
    if (t.status === 'pass' || t.status === 'flaky') a.passed++;
    if (t.status === 'flaky') {
      a.flaky++;
      flaky.push({ id: t.id, name: t.fullName, file: t.file, attempts: t.attempts.length });
    }
    if (t.status === 'fail') {
      a.fail++;
      failed.push(t);
    }
  }
  const merged = mergedFiles(run);
  return { acc, merged, failed, flaky };
}

type Summary = ReturnType<typeof summarize>;

export function fileRows(run: TestRun): FileRow[] {
  return rowsFrom(summarize(run));
}

function rowsFrom({ acc, merged }: Summary): FileRow[] {
  const names = new Set<string>([...merged.keys(), ...acc.keys()]);
  const rows: FileRow[] = [];
  for (const file of names) {
    const a = acc.get(file) ?? { passed: 0, of: 0, flaky: 0, fail: 0, any: 0 };
    let s: FileStatus = merged.get(file)?.status ?? (a.fail > 0 ? 'failed' : a.any > 0 && a.of === 0 ? 'skipped' : 'passed');
    if (a.fail > 0 && s !== 'error') s = 'failed';
    const group = s === 'error' || s === 'failed' ? 0 : a.flaky > 0 ? 1 : 2;
    rows.push({ file, status: s, passed: a.passed, of: a.of, flaky: a.flaky, group });
  }
  return rows.sort((x, y) => x.group - y.group || byPath(x.file, y.file));
}

export interface FailureItem {
  id: string;
  kind: 'test' | 'file';
  /** only for a file: `error` (it could not run) or `failed` (it ran, but a hook or the file as a whole failed with no failed test) */
  fileStatus?: 'error' | 'failed';
  /** `fullName` of a test; for a file the path again */
  name: string;
  file: string;
  /** the message of the LAST failed attempt (the file's own message for a file), or null when the report has none */
  message: string | null;
}
/** the files that could not run (`error`) or failed as a whole with no failed test (`failed`, e.g. a hook) first, then every failed test in report order */
export function failureItems(run: TestRun): FailureItem[] {
  return failuresFrom(summarize(run));
}

function failuresFrom({ acc, merged, failed }: Summary): FailureItem[] {
  const out: FailureItem[] = [];
  for (const [file, m] of merged) {
    if (m.status === 'error' || (m.status === 'failed' && !acc.get(file)?.fail)) out.push({ id: `file::${file}`, kind: 'file', fileStatus: m.status, name: file, file, message: m.message });
  }
  for (const t of failed) {
    let message: string | null = null;
    for (let i = t.attempts.length - 1; i >= 0; i--) {
      const a = t.attempts[i]!;
      if (a.status === 'failed') {
        message = a.message ?? null;
        break;
      }
    }
    out.push({ id: t.id, kind: 'test', name: t.fullName, file: t.file, message });
  }
  return out;
}

export interface FlakyItem {
  id: string;
  name: string;
  file: string;
  /** how many attempts it took: it failed, then passed */
  attempts: number;
}
export function flakyItems(run: TestRun): FlakyItem[] {
  return summarize(run).flaky;
}

export type HonestKey = 'isolation' | 'cpu' | 'ram' | 'timedOut' | 'truncated' | 'exit' | 'killed';
export interface HonestLabel {
  key: HonestKey;
  args: (string | number)[];
}
/** the one line of plain facts (5.2): what the run was NOT protected by, and what went wrong around it */
export function honestLabels(run: TestRun): HonestLabel[] {
  const out: HonestLabel[] = [{ key: 'isolation', args: [] }];
  if (!run.limits.cpuEnforced) out.push({ key: 'cpu', args: [] });
  if (!run.limits.memoryEnforced) out.push({ key: 'ram', args: [] });
  if (run.timedOut) out.push({ key: 'timedOut', args: [] });
  if (run.truncated) out.push({ key: 'truncated', args: [] });
  const noFailedTest = run.totals.fail === 0 && !run.tests.some((t) => t.status === 'fail');
  if (noFailedTest) {
    if (run.exitCode === null) out.push({ key: 'killed', args: [] });
    else if (run.exitCode !== 0) out.push({ key: 'exit', args: [run.exitCode] });
  }
  return out;
}

/** "420 ms", "1,2 s" (the decimal mark of the page language), "1 min 1 s" */
export function formatDuration(lang: Lang, ms: number): string {
  const v = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const num = (n: number, digits: number): string => new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(n);
  if (v < 1000) return `${num(Math.round(v), 0)} ms`;
  const s = Math.round(v / 100) / 10;
  if (s < 60) return `${num(s, 1)} s`;
  const whole = Math.round(v / 1000);
  const m = Math.floor(whole / 60);
  return `${num(m, 0)} min ${num(whole - m * 60, 0)} s`;
}

/** `failed` = there is something in the failure list; `clean` = the green line is true; `nothing` = no test ran; `notClean` = no failure on record, but the run did not end clean */
export type Verdict = 'clean' | 'failed' | 'notClean' | 'nothing';
/** 5.2b (2): clean only when tests ran, nothing failed (no TestCase, no `error` / `failed` file), no timeout, no truncation and the exit code is 0 */
export function verdictOf(run: TestRun, failures: readonly FailureItem[]): Verdict {
  if (failures.length > 0 || run.totals.fail > 0) return 'failed';
  if (passRatio(run.totals).of === 0) return 'nothing';
  if (run.timedOut || run.truncated || run.exitCode !== 0) return 'notClean';
  return 'clean';
}

export interface TestsView {
  verdict: Verdict;
  ratio: { pass: number; of: number };
  rows: FileRow[];
  failures: FailureItem[];
  flaky: FlakyItem[];
  honest: HonestLabel[];
}
export function viewOf(run: TestRun): TestsView {
  const summary = summarize(run);
  const failures = failuresFrom(summary);
  return { verdict: verdictOf(run, failures), ratio: passRatio(run.totals), rows: rowsFrom(summary), failures, flaky: summary.flaky, honest: honestLabels(run) };
}
