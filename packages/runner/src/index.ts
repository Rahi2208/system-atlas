import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { AtlasError, SCHEMA_VERSION } from '@system-atlas/schema';
import type { Diagnostic, TestCase, TestFileResult, TestRun } from '@system-atlas/schema';
import { copyProject, countChangedSources, createWorkBase, effectivePath, isInside, removeTree } from './copy.ts';
import type { CopyResult, WorkStep } from './copy.ts';
import { detectRunner, nodeModulesState } from './detect.ts';
import type { RunnerInfo, RunnerName } from './detect.ts';
import { buildChildEnv, parentRedactable } from './env.ts';
import { runProcess } from './exec.ts';
import { mirrorNodeModules, removeMirrorLinks } from './mirror.ts';
import { applyOverlay, validateOverlay } from './overlay.ts';
import type { OverlayFile } from './overlay.ts';
import { parseJest } from './parse-jest.ts';
import type { ParseResult } from './parse-jest.ts';
import { parseVitest } from './parse-vitest.ts';
import { atlasRoots } from './atlas-root.ts';
import { createRedactor, redactedTail } from './redact.ts';
import { TestBook, compareCodePoints } from './rerun.ts';
import { vitestArgs } from './vitest-args.ts';

export { detectRunner } from './detect.ts';
export type { RunnerInfo } from './detect.ts';
export { AtlasError } from '@system-atlas/schema';

// M3.1: the pieces packages/recorder reuses (the same working copy, mirror, env, redactor and tree kill as runTests)
export { copyProject, createWorkBase, effectivePath, isInside, removeTree } from './copy.ts';
export type { CopyResult, WorkStep } from './copy.ts';
export { buildChildEnv, parentRedactable } from './env.ts';
export { killTree } from './exec.ts';
export { mirrorNodeModules, removeMirrorLinks } from './mirror.ts';
export { createRedactor } from './redact.ts';
export { applyOverlay, validateOverlay, MAX_OVERLAY_BYTES, MAX_OVERLAY_ENTRIES } from './overlay.ts';
export type { OverlayFile } from './overlay.ts';
export type { Redactor } from './redact.ts';

export interface RunTestsOptions {
  rootDir: string; // the user's project; never modified
  trust: boolean; // must be true, else AtlasError('trust.required')
  runner?: 'vitest' | 'jest'; // default: detected
  timeoutMs?: number; // total budget for ALL attempts; default 300_000 (A4)
  maxOutputBytes?: number; // default 5 MiB (A4)
  maxReruns?: number; // default 2; 0 turns flaky detection off
  maxTests?: number; // default 50_000 (A5)
  maxReportBytes?: number; // the report file may be this big; default 32 MiB (A8). Bigger = run.reportMissing 'tooLarge'
  env?: Record<string, string>; // extra variables, by name and value
  workRoot?: string; // parent of the run folder (made with mkdtemp); default os.tmpdir(). Inside the project = ignored (option.invalid)
  keepCopy?: boolean; // debugging only, default false
  overlay?: ReadonlyArray<OverlayFile>; // M4.4b: up to 5 existing files of the copy whose text is replaced, in the copy only; bad = AtlasError('overlay.invalid')
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_RERUNS = 2;
const DEFAULT_MAX_TESTS = 50_000;
const DEFAULT_MAX_REPORT_BYTES = 32 * 1024 * 1024; // A8 (assumption)
const STDERR_TAIL_BYTES = 1024;

const RANK = { error: 0, warn: 1, info: 2 } as const;
const cmp = compareCodePoints;

// F-2c: one real path can have several entries in one report (Vitest `projects`). The status of the path is the
// worst of them: error > failed > passed > anything else.
const STATUS_RANK: Record<TestFileResult['status'], number> = { error: 3, failed: 2, passed: 1, skipped: 0 };
function worst(statuses: readonly TestFileResult['status'][]): TestFileResult['status'] {
  let out: TestFileResult['status'] = 'skipped';
  for (const s of statuses) if (STATUS_RANK[s] > STATUS_RANK[out]) out = s;
  return out;
}
function worstByPath(files: readonly { file: string; status: TestFileResult['status'] }[]): Map<string, TestFileResult['status']> {
  const out = new Map<string, TestFileResult['status']>();
  for (const f of files) out.set(f.file, worst([out.get(f.file) ?? 'skipped', f.status]));
  return out;
}

// A-8: severity (error, warn, info), then code, then the JSON of the args; file and line only break ties
function sortDiagnostics(list: Diagnostic[]): Diagnostic[] {
  return [...list].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      cmp(a.code, b.code) ||
      cmp(JSON.stringify(a.args), JSON.stringify(b.args)) ||
      cmp(a.file ?? '', b.file ?? '') ||
      (a.line ?? 0) - (b.line ?? 0),
  );
}

type ReportRead = { ok: true; text: string } | { ok: false; reason: 'missing' | 'tooLarge' | 'notRegular' };

/** A-2: the report must be a regular file (not a link, FIFO or device) of at most `max` bytes; the read is bounded. */
async function readReport(path: string, max: number): Promise<ReportRead> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!st.isFile()) return { ok: false, reason: 'notRegular' };
  if (st.size > max) return { ok: false, reason: 'tooLarge' };
  let fh;
  try {
    // O_NOFOLLOW: a link swapped in after the lstat is refused (no effect on Windows, where the flag does not exist)
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return { ok: false, reason: (err as NodeJS.ErrnoException).code === 'ELOOP' ? 'notRegular' : 'missing' };
  }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) return { ok: false, reason: 'notRegular' };
    if (fst.size > max) return { ok: false, reason: 'tooLarge' };
    const allowed = Math.min(max, fst.size);
    const buf = Buffer.allocUnsafe(allowed + 1); // one byte more than allowed tells us the file grew
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > max) return { ok: false, reason: 'tooLarge' };
    return { ok: true, text: buf.subarray(0, Math.min(total, allowed)).toString('utf8') };
  } catch {
    return { ok: false, reason: 'missing' };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function assertDirectory(rootAbs: string): Promise<void> {
  let s;
  try {
    s = await stat(rootAbs);
  } catch {
    throw new AtlasError('folder.notFound', `folder not found: ${rootAbs}`);
  }
  if (!s.isDirectory()) throw new AtlasError('folder.notDirectory', `not a folder: ${rootAbs}`);
  try {
    await readdir(rootAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new AtlasError('folder.notFound', `folder not found: ${rootAbs}`);
    throw new AtlasError('folder.unreadable', `folder not readable: ${rootAbs}`);
  }
}

export async function runTests(opts: RunTestsOptions): Promise<TestRun> {
  const started = performance.now();
  // 1. trust gate first, then folder checks, then detection
  if (opts.trust !== true) {
    throw new AtlasError('trust.required', 'runTests runs the project\'s own code: pass trust: true');
  }
  const signal = opts.signal;
  const checkAbort = (): void => {
    if (signal?.aborted) throw new AtlasError('aborted');
  };
  checkAbort();
  const rootAbs = resolve(opts.rootDir);
  await assertDirectory(rootAbs);
  const overlay = validateOverlay(opts.overlay); // pure rules, before anything is created or started

  const diagnostics: Diagnostic[] = [];
  const invalid = (name: string, value: unknown): void => {
    diagnostics.push({
      code: 'option.invalid',
      severity: 'info',
      args: [name, typeof value === 'number' && Number.isFinite(value) ? value : String(value)],
    });
  };
  const positive = (name: string, value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    if (Number.isSafeInteger(value) && value > 0) return value;
    invalid(name, value);
    return fallback;
  };
  const timeoutMs = positive('timeoutMs', opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = positive('maxOutputBytes', opts.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const maxTests = positive('maxTests', opts.maxTests, DEFAULT_MAX_TESTS);
  const maxReportBytes = positive('maxReportBytes', opts.maxReportBytes, DEFAULT_MAX_REPORT_BYTES);
  let maxReruns = DEFAULT_MAX_RERUNS;
  if (opts.maxReruns !== undefined) {
    if (Number.isSafeInteger(opts.maxReruns) && opts.maxReruns >= 0) maxReruns = opts.maxReruns;
    else invalid('maxReruns', opts.maxReruns);
  }

  const state = {
    runner: null as RunnerName | null,
    exitCode: null as number | null,
    timedOut: false,
    truncated: false,
    files: [] as TestFileResult[],
    tests: [] as TestCase[],
  };
  const build = (): TestRun => {
    const totals = { files: state.files.length, tests: state.tests.length, pass: 0, flaky: 0, fail: 0, skipped: 0, todo: 0 };
    for (const t of state.tests) totals[t.status]++;
    return {
      schemaVersion: SCHEMA_VERSION,
      runner: state.runner,
      isolation: 'none',
      limits: { timeoutMs, maxOutputBytes, cpuEnforced: false, memoryEnforced: false },
      exitCode: state.exitCode,
      timedOut: state.timedOut,
      truncated: state.truncated,
      durationMs: Math.round(performance.now() - started),
      totals,
      files: state.files,
      tests: state.tests,
      diagnostics: sortDiagnostics(diagnostics),
    };
  };

  const info: RunnerInfo = await detectRunner(rootAbs, opts.runner);
  state.runner = info.runner;
  if (info.runner === null || info.reasons.some((d) => d.severity === 'error')) {
    diagnostics.push(...info.reasons);
    return build();
  }

  // 2. node_modules must be the project's own (an ancestor one is a workspace layout: not supported, E32)
  const nm = await nodeModulesState(rootAbs);
  if (nm !== 'here') {
    diagnostics.push({ code: 'deps.missing', severity: 'error', args: nm === 'ancestor' ? ['ancestor'] : [] });
    return build();
  }
  const entry = info.entry;
  if (entry === null) {
    diagnostics.push({ code: 'deps.missing', severity: 'error', args: [info.runner] });
    return build();
  }
  const runner = info.runner;

  // A-1: the work area. Nothing is created until we know it is outside the project.
  let realRoot: string;
  try {
    realRoot = await realpath(rootAbs);
  } catch (err) {
    // the folder was there a moment ago (assertDirectory); now it is gone or unreadable (A-15)
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new AtlasError('folder.notFound', `folder not found: ${rootAbs}`);
    throw new AtlasError('folder.unreadable', `folder not readable: ${rootAbs}`);
  }
  const unsafe = (step: WorkStep): TestRun => {
    diagnostics.push({ code: 'workroot.unsafe', severity: 'error', args: [step] });
    return build();
  };
  let parent = tmpdir();
  if (opts.workRoot !== undefined) {
    const wanted = resolve(opts.workRoot);
    const real = await effectivePath(wanted); // nearest existing ancestor, real path (links are seen)
    if (isInside(realRoot, real)) {
      // never the raw absolute path: it would carry the user's project path into the result
      const rel = relative(realRoot, real).split(sep).join('/');
      diagnostics.push({ code: 'option.invalid', severity: 'info', args: ['workRoot', rel === '' ? '<project>' : `<project>/${rel}`] });
    } else {
      parent = wanted;
    }
  }
  if (isInside(realRoot, await effectivePath(parent))) return unsafe('tmpInsideProject');
  const work = await createWorkBase(parent, realRoot);
  if (!work.ok) return unsafe(work.step);
  const workBase = work.base; // the REAL path (copy.ts): all later paths are built from it
  const givenCopyDir = join(work.given, 'project');

  let copy: CopyResult | undefined;
  let aborted = false;
  let refused = false; // a refused overlay leaves no copy behind, not even with keepCopy
  try {
    // 3. copy
    try {
      copy = await copyProject(realRoot, workBase);
    } catch {
      return unsafe('runDir'); // the run folder cannot be written (the copy removed itself)
    }
    diagnostics.push(...copy.diagnostics);
    const redact = createRedactor({ copyDir: copy.dir, copyDirAlt: givenCopyDir, rootDir: rootAbs, env: opts.env, parentEnv: parentRedactable(), atlasRoots: atlasRoots() });
    if (copy.tooLarge) {
      diagnostics.push({ code: 'copy.tooLarge', severity: 'error', args: [copy.tooLarge.what, copy.tooLarge.limit] });
      return build();
    }
    checkAbort();

    // 3b. the overlay: after the copy, before anything runs
    try {
      await applyOverlay(copy.dir, overlay);
    } catch (err) {
      refused = true;
      throw err;
    }

    // 4. shallow mirror of node_modules (R-a)
    const failure = await mirrorNodeModules(rootAbs, copy.dir);
    if (failure) {
      diagnostics.push({ code: 'mirror.failed', severity: 'error', args: [redact(failure.entry), failure.reason] });
      return build();
    }
    checkAbort();

    // 5. environment (M2-4, R-b)
    let child;
    try {
      child = await buildChildEnv(copy.dir, opts.env);
    } catch {
      return unsafe('envDir');
    }
    diagnostics.push(...child.diagnostics);

    // 6 + 7 + 8. run, parse, rerun
    const reportPath = join(copy.dir, '.atlas', 'report.json');
    const parse = (text: string): ParseResult => (runner === 'vitest' ? parseVitest(text, copy?.dir ?? '') : parseJest(text, copy?.dir ?? ''));
    const deadline = performance.now() + timeoutMs;
    const book = new TestBook();
    let attempt = 0;
    let fileArgs: string[] = []; // relative posix names of the files to run; empty = all
    let asked = new Set<string>(); // the same files as a Set (empty on attempt 1)
    // `hookEver` = a file failed with no failing test (a hook threw) in some attempt
    const hookEver = new Set<string>();
    // F-2e: the paths that got a rerun.skipped (one per path per run)
    const skippedPaths = new Set<string>();
    // round 12: the paths a rerun report listed although they were not asked (one rerun.extraFile per path per run)
    const extraPaths = new Set<string>();
    // F-2b (round 11): the files whose LAST full report has a failed test that is not stored (beyond maxTests)
    const hiddenFailed = new Set<string>();
    // the file results by their REAL relative path: two paths can look the same once redacted, so the redacted
    // name is only for the output, never a key (the objects are the ones in state.files). F-2c: the SAME path can
    // have several entries (Vitest `projects`: one report entry per project), so a path holds a list.
    const slots = new Map<string, TestFileResult[]>();
    const rawOf = new WeakMap<TestFileResult, string>(); // entry in state.files -> its real path (a replaced entry can be collected)
    for (;;) {
      attempt++;
      const left = Math.floor(deadline - performance.now());
      if (attempt > 1 && left <= 0) {
        diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['timeoutMs', timeoutMs] });
        break;
      }
      try {
        await rm(reportPath, { force: true });
      } catch {
        return unsafe('reportRemove');
      }
      const args =
        runner === 'vitest'
          ? vitestArgs(entry, reportPath, copy.dir, fileArgs, slots.keys())
          : [
              '--json',
              `--outputFile=${reportPath}`,
              `--cacheDirectory=${join(copy.dir, '.atlas', 'jest-cache')}`,
              ...(fileArgs.length > 0 ? ['--runTestsByPath', ...fileArgs.map((f) => join(copy?.dir ?? '', ...f.split('/')))] : []),
            ];
      const res = await runProcess({
        entry,
        args,
        cwd: copy.dir,
        env: child.env,
        timeoutMs: left,
        maxOutputBytes,
        signal,
      });
      if (res.aborted) {
        aborted = true;
        break;
      }
      if (attempt === 1) state.exitCode = res.exitCode;
      if (res.truncated) state.truncated = true;
      if (res.timedOut) {
        state.timedOut = true;
        diagnostics.push({ code: 'run.timeout', severity: 'error', args: [timeoutMs] });
        break; // a timed-out run does no reruns
      }

      let parsed: Extract<ParseResult, { ok: true }> | undefined;
      let reason: 'missing' | 'invalid' | 'tooLarge' | 'notRegular' = 'missing';
      if (res.spawnError === undefined) {
        const read = await readReport(reportPath, maxReportBytes);
        if (!read.ok) {
          reason = read.reason;
        } else {
          const p = parse(read.text);
          if (p.ok) parsed = p;
          else reason = 'invalid';
        }
      }
      if (!parsed) {
        // E30 + A-2 + A-4: no usable report. No tests listed from this attempt; the first attempt's results stay.
        const tail =
          res.spawnError !== undefined
            ? redact(`spawn failed: ${res.spawnError}`, STDERR_TAIL_BYTES)
            : redactedTail(redact, res.stderrTail, res.stderrCut, STDERR_TAIL_BYTES);
        const where = attempt === 1 ? 'first' : `rerun:${attempt - 1}`;
        diagnostics.push({ code: 'run.reportMissing', severity: 'error', args: [res.exitCode ?? 'null', tail, where, reason] });
        break;
      }

      // F-1: exit code is not 0, yet the report names no failing test and no failed or broken file
      // F-1a: an empty report (no file, no test) is not reported here: tests.none already says it
      // F-1b: the tail is stderr; Vitest writes "Unhandled Errors" to stdout, so stdout is the fallback
      if (
        res.exitCode !== 0 &&
        (parsed.files.length > 0 || parsed.tests.length > 0) &&
        !parsed.tests.some((t) => t.status === 'failed') &&
        !parsed.files.some((f) => f.status === 'failed' || f.status === 'error')
      ) {
        // F-1b: stdout only when stderr is really empty: not cut, and its tail is only whitespace
        const useStderr = res.stderrCut || res.stderrTail.trim() !== '';
        const tail = useStderr
          ? redactedTail(redact, res.stderrTail, res.stderrCut, STDERR_TAIL_BYTES)
          : redactedTail(redact, res.stdoutTail, res.stdoutCut, STDERR_TAIL_BYTES);
        const where = attempt === 1 ? 'first' : `rerun:${attempt - 1}`;
        diagnostics.push({ code: 'run.exitNonZero', severity: 'error', args: [res.exitCode ?? 'null', tail, where] });
      }
      // F-2e: the paths this report lists more than once; `usable` = the asked files of this report that are not among them
      const entryCount = new Map<string, number>();
      for (const f of parsed.files) entryCount.set(f.file, (entryCount.get(f.file) ?? 0) + 1);
      const listedTwice = new Set([...entryCount].filter(([, c]) => c > 1).map(([f]) => f));
      const usable = new Set([...asked].filter((f) => !listedTwice.has(f)));
      // F-1/F-2: a file that failed with no failing test of its own in this attempt (beforeAll / afterAll threw)
      const candidates = new Set<string>();
      const failedTestFiles = new Set(parsed.tests.filter((t) => t.status === 'failed').map((t) => t.file));
      // F-2c: one status per real path (the worst of all its entries), not one per entry
      for (const [file, status] of worstByPath(parsed.files)) {
        if (attempt > 1 && !asked.has(file)) continue;
        const hook = status === 'failed' && !failedTestFiles.has(file);
        if (listedTwice.has(file)) {
          // F-2e: a path listed more than once (Vitest `projects`) is never a rerun candidate. In attempt 1 only a path
          // that would have been one is reported (and only when reruns are on); in a rerun report it is always reported.
          const wouldRerun = hook || failedTestFiles.has(file);
          if (attempt > 1 || (wouldRerun && maxReruns > 0)) {
            if (!skippedPaths.has(file)) {
              skippedPaths.add(file);
              diagnostics.push({ code: 'rerun.skipped', severity: 'warn', args: [redact(file), 'duplicate-path'] });
            }
          }
          continue;
        }
        // F-2b: the next rerun is built from THIS attempt's full report only (before maxTests cuts it): files that were
        // run now and have a failing test in it, or a hook error. Nothing is carried over from earlier attempts.
        if (hook || failedTestFiles.has(file)) candidates.add(file);
        if (hook) hookEver.add(file);
      }

      if (attempt === 1) {
        let tests = parsed.tests;
        if (tests.length > maxTests) {
          for (const t of tests.slice(maxTests)) if (t.status === 'failed') hiddenFailed.add(t.file);
          tests = tests.slice(0, maxTests);
          state.truncated = true;
          diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['tests', maxTests] });
        }
        book.addFirst(tests);
        state.files = parsed.files
          .map((f): TestFileResult => {
            const out: TestFileResult = { file: redact(f.file), status: f.status };
            if (f.message !== undefined) out.message = redact(f.message);
            const list = slots.get(f.file);
            if (list) list.push(out);
            else slots.set(f.file, [out]);
            rawOf.set(out, f.file);
            return out;
          })
          .sort((a, b) => cmp(a.file, b.file));
        // (M2-12: file.error is emitted after the last attempt, from the FINAL status of each file)
        // file.error already says it when every file failed to load (A-8)
        const allBroken = state.files.length > 0 && state.files.every((f) => f.status === 'error');
        if (tests.length === 0 && !allBroken) diagnostics.push({ code: 'tests.none', severity: 'info', args: [] });
      } else {
        // round 12 (U01-15/16): a file in a rerun report that was not asked ran by accident. Its result is not used
        // (the code below only looks at asked files), but it makes the run unsuccessful, so it can never hide a failure.
        for (const pf of parsed.files) {
          if (asked.has(pf.file) || extraPaths.has(pf.file)) continue;
          extraPaths.add(pf.file);
          diagnostics.push({ code: 'rerun.extraFile', severity: 'error', args: [redact(pf.file)] });
        }
        // F-2e: a path listed twice in this rerun report: its result is ignored (no attempt, no status change)
        const unstored = book.addRerun(attempt, parsed.tests, usable);
        // F-2b: a file listed in this report is judged by THIS report alone
        for (const pf of parsed.files) {
          if (!usable.has(pf.file)) continue;
          if (unstored.has(pf.file)) hiddenFailed.add(pf.file);
          else hiddenFailed.delete(pf.file);
        }
        // A-6: a file's status is the status of its LAST attempt. A usable path is listed exactly once in this report
        // and held exactly one entry in the first one (a path listed twice is never asked), so the new entry takes
        // the place of the old one.
        const fresh = new Map<string, TestFileResult>();
        for (const pf of parsed.files) {
          if (!usable.has(pf.file) || !slots.has(pf.file)) continue;
          const out: TestFileResult = { file: redact(pf.file), status: pf.status };
          if (pf.message !== undefined && pf.status !== 'passed') out.message = redact(pf.message);
          fresh.set(pf.file, out);
          rawOf.set(out, pf.file);
        }
        if (fresh.size > 0) {
          state.files = state.files.map((f) => fresh.get(rawOf.get(f) as string) ?? f);
          for (const [raw, out] of fresh) slots.set(raw, [out]);
        }
      }

      if (attempt > maxReruns) break;
      // F-2: the files to run again (see `candidates`)
      fileArgs = [...candidates].sort(cmp);
      asked = new Set(fileArgs);
      if (fileArgs.length === 0) break;
    }
    if (aborted) throw new AtlasError('aborted');
    state.tests = book.toTestCases(redact);

    // F-1: file.failed = a file whose final status is failed and that has no STORED test whose last attempt failed
    // (a hook threw, or its failing test is beyond maxTests). file.flaky = a file that failed with no failing test
    // once and passed in the end. Keys are the real paths (slots), the names in the output are redacted.
    const stillFailing = new Set(book.failingFiles());
    // F-2c: the status of a path is the worst one of its entries, and it gives at most one diagnostic per code
    for (const [raw, entries] of slots) {
      const name = (entries[0] as TestFileResult).file; // every entry of a path has the same redacted name
      const status = worst(entries.map((e) => e.status));
      // M2-12: one file.error per file whose final status is error, also one that only broke in a rerun (the module
      // loaded in attempt 1, then failed to load again)
      if (status === 'error') diagnostics.push({ code: 'file.error', severity: 'error', args: [name] });
      // F-2b (round 11): also a file whose last report had a failed test that maxTests left out, one file one diagnostic
      if (status === 'failed' && (!stillFailing.has(raw) || hiddenFailed.has(raw))) {
        diagnostics.push({ code: 'file.failed', severity: 'error', args: [name] });
      } else if (status === 'passed' && hookEver.has(raw)) {
        diagnostics.push({ code: 'file.flaky', severity: 'warn', args: [name] });
      }
    }

    // 9. E8: did the run change the user's source tree?
    const changed = await countChangedSources(realRoot, copy.files);
    if (changed > 0) diagnostics.push({ code: 'source.changed', severity: 'warn', args: [changed] });
    return build();
  } finally {
    // 10. cleanup: remove the mirror links one by one first, so a recursive delete can never reach the original
    if (!opts.keepCopy || refused) {
      // no copy yet = no mirror links yet, so the plain delete of the run folder is safe
      const clean = copy ? await removeMirrorLinks(copy.dir).catch(() => false) : true;
      if (clean) await removeTree(workBase).catch(() => undefined);
    }
  }
}
