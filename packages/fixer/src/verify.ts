import { randomBytes, createHash } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createWorkBase, removeTree } from '@system-atlas/runner';
import type { CopyResult } from '@system-atlas/runner';
import { AtlasError } from '@system-atlas/schema';
import type { FixAttempt, Finding, Graph, RuntimeRecording, TestRun } from '@system-atlas/schema';
import { oneHunk } from './hunk.ts';
import { checkTarget } from './paths.ts';
import { applyCandidate } from './transform.ts';
import type { CandidateId } from './transform.ts';

// verifyCandidate (M4.4, D-F3 A + A-M4.4-22..25): the candidate text is only ever handed over as an OVERLAY: the tests and the recording run on the
// USER's folders (the runner and the recorder copy them and patch the copy), never on a copy made here. ONE small copy exists, only for `analyze`.
// The verdict is `verified` or `held` with reasons (codes only).

export type VerifyStep = 'copy' | 'baseline' | 'patch' | 'tests' | 'record' | 'compare';

/** Seams, named and shaped like the real library functions (the server passes the real ones, tests pass fakes). */
export interface VerifyDeps {
  copyProject(rootAbs: string, base: string): Promise<CopyResult>;
  runTests(o: { rootDir: string; trust: boolean; overlay?: ReadonlyArray<{ rel: string; text: string }>; signal?: AbortSignal }): Promise<TestRun>;
  recordApp(o: { rootDir: string; trust: boolean; graph: Graph; overlay?: ReadonlyArray<{ rel: string; text: string }>; signal?: AbortSignal }): Promise<RuntimeRecording>;
  analyze(o: { rootDir: string; signal?: AbortSignal }): Promise<{ graph: Graph }>;
  findFindings(i: { graph: Graph; recording?: RuntimeRecording }): { findings: Finding[] };
  now?(): number;
}

export interface VerifyOptions {
  rootAbs: string;
  finding: Finding;
  candidateId: CandidateId;
  /** the test run of the unpatched project, if there is one; null = run the tests on the unpatched copy first */
  baseline: TestRun | null;
  /**
   * B1: the folder `baseline` was run in. It is reused only when this is the same folder (after realpath) as the tests folder of the finding's file;
   * otherwise the baseline is run here. Absent = the caller vouches for the folder (the server always sets it).
   */
  baselineDir?: string | undefined;
  /** the recording the finding came from: the reference for "more client errors than before" */
  recording: RuntimeRecording;
  signal?: AbortSignal | undefined;
  onStep?: ((s: VerifyStep) => void) | undefined;
}
export interface VerifyOutput {
  attempt: FixAttempt;
  /** stays on the server */
  newText: string;
  /** stays on the server: sha256 (hex) of the bytes of the file that were verified */
  baseSha256: string;
}

const MAX_BROKEN_LISTED = 10;
const MAX_NEWERROR_LISTED = 5;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;

/** heldBecause pieces come from the project (test ids, flow ids): no control character, no bidi mark, cut to `max` UTF-16 units */
function clean(s: string, max: number): string {
  const t = s.replace(CONTROL_OR_BIDI, '');
  if (t.length <= max) return t;
  const last = t.charCodeAt(max - 1);
  return t.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function flowErrors(rec: RuntimeRecording): Map<string, number> {
  const m = new Map<string, number>();
  for (const f of rec.flows) {
    const key = f.flowId ?? f.actionId;
    m.set(key, (m.get(key) ?? 0) + f.clientErrors.length);
  }
  return m;
}

/** u12 P2: some flow holds a client error with NO PLACE (no nodeId, and no file or no line): any message, any flow */
function hasUnplacedError(rec: RuntimeRecording): boolean {
  return rec.flows.some((f) => f.clientErrors.some((e) => e.nodeId === undefined && (e.file === undefined || e.line === undefined)));
}

/** A-M4.4-23: the nearest folder (from the finding's folder up to the project root, inclusive) that has a package.json; else the project root */
async function testsRoot(rootAbs: string, file: string): Promise<string> {
  const parts = file.split('/').slice(0, -1);
  for (let n = parts.length; n >= 0; n--) {
    const dir = join(rootAbs, ...parts.slice(0, n));
    try {
      if ((await lstat(join(dir, 'package.json'))).isFile()) return dir;
    } catch {
      // not here, look one folder up
    }
  }
  return rootAbs;
}

/** the same folder on disk (realpath of both); a folder that cannot be resolved is not provably the same */
async function sameFolder(a: string, b: string): Promise<boolean> {
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false;
  }
}

export async function verifyCandidate(opts: VerifyOptions, deps: VerifyDeps): Promise<VerifyOutput> {
  const { rootAbs, finding, candidateId, signal } = opts;
  const aborted = (): void => {
    if (signal?.aborted) throw new AtlasError('aborted');
  };
  const step = (s: VerifyStep): void => {
    opts.onStep?.(s);
    aborted();
  };
  /** run a seam; a throw is `null` (the caller turns it into a reason), except an abort, which is never a verdict (F-18) */
  const seam = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      const v = await fn();
      aborted();
      return v;
    } catch (e) {
      aborted();
      if (e instanceof AtlasError && e.code === 'aborted') throw e;
      return null;
    }
  };
  aborted();

  const attemptBase = { id: `fix-${randomBytes(8).toString('hex')}`, findingId: finding.id, candidateId, file: finding.file, createdAt: (deps.now ?? Date.now)() };
  const held = (heldBecause: string[], diff: FixAttempt['diff'], newText: string, baseSha256: string): VerifyOutput => ({
    attempt: { ...attemptBase, result: heldBecause.length === 0 ? 'verified' : 'held', heldBecause, diff },
    newText,
    baseSha256,
  });
  const notApplicable = (baseSha256 = ''): VerifyOutput => held(['candidate.notApplicable'], [], '', baseSha256);

  // F1/F-19: the finding's file is checked before anything is copied or read
  try {
    await checkTarget(rootAbs, finding.file);
  } catch (e) {
    if (e instanceof AtlasError && e.code.startsWith('folder.')) throw e;
    return notApplicable();
  }
  if (!finding.candidates.some((c) => c.id === candidateId)) return notApplicable();

  step('copy');
  const real = await realpath(rootAbs);
  const wb = await createWorkBase(tmpdir(), real);
  if (!wb.ok) throw new AtlasError('workroot.unsafe');
  try {
    const copy = await deps.copyProject(rootAbs, wb.base);
    aborted();
    if (copy.tooLarge) throw new AtlasError('copy.tooLarge', 'copy.tooLarge', [copy.tooLarge.what, copy.tooLarge.limit]);

    // the file as it is in the copy: what is verified is exactly this
    const target = join(copy.dir, ...finding.file.split('/'));
    let raw: Buffer;
    try {
      if (!(await lstat(target)).isFile()) return notApplicable();
      raw = await readFile(target);
    } catch {
      return notApplicable();
    }
    const baseSha256 = createHash('sha256').update(raw).digest('hex');
    const orig = raw.toString('utf8');
    if (!Buffer.from(orig, 'utf8').equals(raw)) return notApplicable(baseSha256); // not valid UTF-8: never rewrite it
    const cand = applyCandidate(orig, finding.line, candidateId);
    if (!cand.ok) {
      step('patch');
      return notApplicable(baseSha256);
    }

    // A-M4.4-23: the tests run in the package folder of the finding's file, the recording in the project root (both the USER's folders)
    const testDir = await testsRoot(rootAbs, finding.file);
    const testRel = relative(testDir, join(rootAbs, ...finding.file.split('/'))).split(/[\\/]/).join('/');
    // the tests of the unpatched project (same folder, no overlay), when there is no baseline yet
    // B1 (A-M4.4-27): a baseline made in ANOTHER folder (e.g. the project root, for a finding in a package) has other test ids: it is not used
    let baseline = opts.baseline;
    if (baseline !== null && opts.baselineDir !== undefined && !(await sameFolder(opts.baselineDir, testDir))) baseline = null;
    if (baseline === null) {
      step('baseline');
      baseline = await seam(() => deps.runTests({ rootDir: testDir, trust: true, ...(signal ? { signal } : {}) }));
    }
    // M-3 + A-M4.4-17 (F-36): nothing can be proven without a usable baseline: it must have run, and at least one test must have PASSED
    if (baseline === null || baseline.runner === null || baseline.timedOut || !baseline.tests.some((t) => t.status === 'pass')) {
      step('patch');
      return held(['tests.unavailable'], [], '', baseSha256);
    }

    step('patch');
    const diff = oneHunk(orig, cand.out);
    const reasons: string[] = [];

    step('tests');
    const run = await seam(() => deps.runTests({ rootDir: testDir, trust: true, overlay: [{ rel: testRel, text: cand.out }], ...(signal ? { signal } : {}) }));
    if (run === null || run.runner === null || run.timedOut) return held(['tests.unavailable'], diff, cand.out, baseSha256);
    // B2 (A-M4.4-28): a run with no report (`tests: []` + run.reportMissing) or a cut one proves nothing: every test that PASSED before must be in this run (any status)
    const now = new Set(run.tests.map((t) => t.id));
    if (baseline.tests.some((t) => t.status === 'pass' && !now.has(t.id))) return held(['tests.unavailable'], diff, cand.out, baseSha256);
    const was = new Map(baseline.tests.map((t) => [t.id, t.status] as const));
    const broke = run.tests.filter((t) => t.status === 'fail' && was.get(t.id) === 'pass').map((t) => clean(t.id, 150));
    for (const id of broke.slice(0, MAX_BROKEN_LISTED)) reasons.push(`tests.broke:${id}`);
    if (broke.length > MAX_BROKEN_LISTED) reasons.push(`tests.broke.more:${broke.length - MAX_BROKEN_LISTED}`);

    step('record');
    // A-M4.4-24: `analyze` reads files in place, so the patched text goes into the small copy (the only place it is ever written)
    const analysis = await seam(async () => {
      await writeFile(target, Buffer.from(cand.out, 'utf8'));
      return deps.analyze({ rootDir: copy.dir, ...(signal ? { signal } : {}) });
    });
    const recorded = analysis
      ? await seam(() => deps.recordApp({ rootDir: rootAbs, trust: true, graph: analysis.graph, overlay: [{ rel: finding.file, text: cand.out }], ...(signal ? { signal } : {}) }))
      : null;
    if (analysis === null || recorded === null || recorded.truncated) {
      reasons.push('recording.failed');
      // u12 G1: a cut recording may still hold an error with no place: say so too (nothing else is looked at)
      if (recorded !== null && hasUnplacedError(recorded)) reasons.push('recording.unplacedError');
      return held(reasons, diff, cand.out, baseSha256);
    }

    step('compare');
    const found = await seam(async () => deps.findFindings({ graph: analysis.graph, recording: recorded }));
    if (found === null || found.findings.some((f) => f.id === finding.id)) reasons.push('finding.remains');
    const before = flowErrors(opts.recording);
    const worse = [...flowErrors(recorded)].filter(([key, n]) => n > (before.get(key) ?? 0));
    for (const [key] of worse.slice(0, MAX_NEWERROR_LISTED)) reasons.push(`recording.newError:${clean(key, 150)}`);
    if (worse.length > MAX_NEWERROR_LISTED) reasons.push(`recording.newError.more:${worse.length - MAX_NEWERROR_LISTED}`);
    if (recorded.flows.some((f) => f.clientErrors.some((e) => e.nodeId === finding.nodeId))) reasons.push('recording.nodeError');
    // u12 P2: an error with no place (no nodeId, and no file or no line) may be the old bug: it proves nothing. Listed once, whatever the count.
    if (hasUnplacedError(recorded)) reasons.push('recording.unplacedError');
    return held(reasons, diff, cand.out, baseSha256);
  } finally {
    await removeTree(wb.base).catch(() => undefined);
  }
}

/** B7: try the candidates of the finding in their listed order (or only `candidateId`); stop at the first `verified`. An abort rejects. */
export async function verifyFinding(
  opts: Omit<VerifyOptions, 'candidateId'> & { candidateId?: CandidateId | undefined },
  deps: VerifyDeps,
): Promise<VerifyOutput[]> {
  const ids = opts.candidateId ? [opts.candidateId] : [...new Set(opts.finding.candidates.map((c) => c.id))];
  const out: VerifyOutput[] = [];
  for (const candidateId of ids) {
    const one = await verifyCandidate({ ...opts, candidateId }, deps);
    out.push(one);
    if (one.attempt.result === 'verified') break;
  }
  return out;
}
