import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { VerifyDeps } from '@system-atlas/fixer';
import { copyProject } from '@system-atlas/runner';
import { AtlasError } from '@system-atlas/schema';
import type { Diagnostic, Finding, Graph, JobInfo, JobKind, JobStatus, RuntimeRecording, TestRun } from '@system-atlas/schema';
import type { ResolvedDeps } from './deps.ts';
import { FixStore } from './fixes.ts';
import { ApiError } from './http.ts';

const STUCK_MS = 10_000;

export interface JobRecord {
  id: string;
  kind: JobKind;
  status: JobStatus;
  step: string | null;
  startedAt: number;
  endedAt?: number;
  error?: { code: string; args: (string | number)[] };
  diagnostics: Diagnostic[];
  controller: AbortController;
  /** the user (or the shutdown) asked to stop it */
  cancelRequested: boolean;
  /** the library call has returned (or thrown): only then is another job allowed */
  libEnded: boolean;
  stuckTimer?: ReturnType<typeof setTimeout>;
  /** a `fix` job: what to try (resolved by the route from the server's own findings, never from the client) */
  fix?: FixParams;
}

export interface FixParams {
  finding: Finding;
  candidates: ('guard-status' | 'drop-json')[];
  recording: RuntimeRecording;
}

export interface StoredError {
  code: string;
  args: (string | number)[];
}

const isTerminal = (j: JobRecord): boolean => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled';

/** A thrown AtlasError (any package: same class, or the same shape) */
export function asAtlasError(e: unknown): { code: string; args: unknown[] } | undefined {
  if (e instanceof AtlasError) return { code: e.code, args: e.args };
  if (e && typeof e === 'object' && (e as { name?: unknown }).name === 'AtlasError') {
    const x = e as { code?: unknown; args?: unknown };
    if (typeof x.code === 'string') return { code: x.code, args: Array.isArray(x.args) ? x.args : [] };
  }
  return undefined;
}

/**
 * A job error is a code and a few SHORT, path-free arguments. Anything else an argument could carry (a path, a stderr tail, a piece of
 * a response) is replaced by an empty string, so the position of the other arguments stays right.
 */
export function toStoredError(e: unknown, rootDir: string): StoredError {
  const a = asAtlasError(e);
  if (!a || !/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*){0,3}$/.test(a.code) || a.code.length > 64) return { code: 'server.error', args: [] };
  const args = a.args.slice(0, 8).map((x): string | number => {
    if (typeof x === 'number') return Number.isFinite(x) ? x : 0;
    if (typeof x !== 'string') return '';
    if (x.length > 64 || !/^[\w.:@ -]+$/.test(x) || isAbsolute(x) || x.includes(rootDir)) return '';
    return x;
  });
  return { code: a.code, args };
}

export interface JobManagerOptions {
  rootDir: string;
  cacheDir: string;
  trust: boolean;
  deps: ResolvedDeps;
  now: () => number;
  onChange: (job: JobRecord) => void;
}

/** One job at a time. Results are kept in memory (the latest of each kind). */
export class JobManager {
  readonly jobs = new Map<string, JobRecord>();
  private current: { job: JobRecord; done: Promise<void> } | null = null;
  graph: Graph | undefined;
  analysisRevision = 0;
  analysisDiagnostics: Diagnostic[] = [];
  stats: { filesRead: number; cacheHits: number; nodesOmitted: number; ms: number } | undefined;
  /** set when the latest analysis failed; cleared by the next one that works (served by GET /api/graph) */
  analysisError: StoredError | undefined;
  recording: RuntimeRecording | undefined;
  tests: TestRun | undefined;
  /** B1: the folder the Test job that made `tests` ran in; the fixer reuses `tests` as a baseline only for the same folder */
  testsDir: string | undefined;
  /** the attempts of this session (M4.4b) */
  readonly fixes = new FixStore();
  /** an Apply is running: it blocks every job and every other Apply (F-54) */
  private applying = false;

  constructor(private readonly o: JobManagerOptions) {}

  /** the job a client may see as running (a stuck job is `failed` already, but still blocks new jobs until its library ends) */
  running(): JobRecord | null {
    const j = this.current?.job;
    return j && (j.status === 'queued' || j.status === 'running') ? j : null;
  }

  /** a job or an Apply is running (a stuck job counts until its library ends) */
  busy(): boolean {
    return this.current !== null || this.applying;
  }

  /** the one Apply at a time (E210, F-54): runs `fn` while every job and every other Apply is refused with `job.busy` */
  async withApply<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy()) throw new ApiError('job.busy');
    this.applying = true;
    try {
      return await fn();
    } finally {
      this.applying = false;
    }
  }

  start(kind: JobKind, fix?: FixParams): JobRecord {
    if ((kind === 'test' || kind === 'record' || kind === 'fix') && !this.o.trust) throw new ApiError('trust.required');
    if (this.busy()) throw new ApiError('job.busy');
    const job: JobRecord = {
      id: randomBytes(12).toString('base64url'),
      kind,
      status: 'queued',
      step: null,
      startedAt: this.o.now(),
      diagnostics: [],
      controller: new AbortController(),
      cancelRequested: false,
      libEnded: false,
      ...(fix ? { fix } : {}),
    };
    this.jobs.set(job.id, job);
    const entry = { job, done: Promise.resolve() };
    this.current = entry;
    this.o.onChange(job);
    entry.done = this.run(job);
    return job;
  }

  cancel(id: string): 'ok' | 'unknown' | 'finished' {
    const job = this.jobs.get(id);
    if (!job) return 'unknown';
    if (isTerminal(job)) return 'finished';
    this.requestStop(job);
    return 'ok';
  }

  private requestStop(job: JobRecord): void {
    job.cancelRequested = true;
    job.controller.abort();
    if (job.stuckTimer === undefined && !job.libEnded) {
      job.stuckTimer = globalThis.setTimeout(() => {
        job.stuckTimer = undefined;
        if (!job.libEnded && !isTerminal(job)) {
          job.error = { code: 'job.stuck', args: [] };
          this.set(job, 'failed', job.step);
        }
      }, STUCK_MS);
    }
  }

  /** shutdown: abort the running job and wait (at most 10 s) for the library to stop; no timer is left behind */
  async shutdown(): Promise<void> {
    const cur = this.current;
    if (cur) {
      cur.job.cancelRequested = true;
      cur.job.controller.abort();
      let t: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((ok) => {
        t = globalThis.setTimeout(ok, STUCK_MS);
      });
      try {
        await Promise.race([cur.done, limit]);
      } finally {
        if (t !== undefined) globalThis.clearTimeout(t);
      }
    }
    for (const j of this.jobs.values()) {
      if (j.stuckTimer !== undefined) {
        globalThis.clearTimeout(j.stuckTimer);
        j.stuckTimer = undefined;
      }
    }
  }

  private set(job: JobRecord, status: JobStatus, step: string | null): void {
    if (job.status === status && job.step === step) return;
    job.status = status;
    job.step = step;
    if (isTerminal(job)) job.endedAt = this.o.now();
    this.o.onChange(job);
  }

  private step(job: JobRecord, step: string): void {
    if (!isTerminal(job)) this.set(job, job.status, step);
  }

  /** after a library call: should its result be thrown away? (cancelled, or the job was already declared stuck) */
  private discard(job: JobRecord): boolean {
    return job.cancelRequested || isTerminal(job);
  }

  private async analysis(job: JobRecord, closing: boolean): Promise<void> {
    this.step(job, 'detect');
    this.step(job, 'read');
    let res;
    try {
      res = await this.o.deps.analyze({ rootDir: this.o.rootDir, cacheDir: this.o.cacheDir, signal: job.controller.signal });
    } catch (e) {
      if (!this.discard(job)) this.analysisError = toStoredError(e, this.o.rootDir);
      throw e;
    }
    if (this.discard(job)) return;
    this.graph = res.graph;
    this.analysisRevision++;
    this.analysisDiagnostics = res.diagnostics;
    this.stats = res.stats;
    this.analysisError = undefined;
    job.diagnostics = res.diagnostics;
    if (closing) this.step(job, 'link'); // a record job says `link` once, at its end
  }

  /** the seams the fixer gets: the server's OWN (injectable) libraries, trust is set by the fixer itself */
  private vdeps(): VerifyDeps {
    const d = this.o.deps;
    return {
      copyProject: (rootAbs, base) => copyProject(rootAbs, base),
      runTests: (o) => d.runTests(o),
      recordApp: (o) => d.recordApp({ ...o, trust: true }),
      analyze: (o) => d.analyze(o),
      findFindings: (i) => d.findFindings(i),
    };
  }

  /** B7: try the candidates in order, store each attempt as it ends, stop at the first `verified`. A cancel keeps the attempts made before. */
  private async fixJob(job: JobRecord): Promise<void> {
    const p = job.fix;
    if (!p) throw new AtlasError('aborted');
    for (const candidateId of p.candidates) {
      if (this.discard(job)) return;
      const out = await this.o.deps.verifyCandidate(
        {
          rootAbs: this.o.rootDir,
          finding: p.finding,
          candidateId,
          baseline: this.tests ?? null,
          baselineDir: this.testsDir,
          recording: p.recording,
          signal: job.controller.signal,
          onStep: (s) => this.step(job, s),
        },
        this.vdeps(),
      );
      if (this.discard(job)) return;
      this.fixes.add(out, p.finding.rule);
      if (out.attempt.result === 'verified') return;
    }
  }

  private async run(job: JobRecord): Promise<void> {
    const { deps, rootDir } = this.o;
    const signal = job.controller.signal;
    try {
      this.set(job, 'running', job.step);
      if (job.kind === 'analyze') {
        await this.analysis(job, true);
      } else if (job.kind === 'test') {
        this.step(job, 'tests');
        const tests = await deps.runTests({ rootDir, trust: true, signal });
        if (!this.discard(job)) {
          this.tests = tests;
          this.testsDir = rootDir;
          job.diagnostics = tests.diagnostics;
        }
      } else if (job.kind === 'fix') {
        await this.fixJob(job);
      } else {
        if (!this.graph) await this.analysis(job, false);
        const graph = this.graph;
        if (graph && !this.discard(job)) {
          this.step(job, 'record');
          const rec = await deps.recordApp({ rootDir, trust: true, graph, signal });
          if (!this.discard(job)) {
            this.step(job, 'link');
            this.recording = rec;
            job.diagnostics = rec.diagnostics;
          }
        }
      }
      if (job.cancelRequested && !isTerminal(job)) this.set(job, 'cancelled', job.step);
      else if (!isTerminal(job)) this.set(job, 'done', job.step);
    } catch (e) {
      if (!isTerminal(job)) {
        if (job.cancelRequested) this.set(job, 'cancelled', job.step);
        else {
          job.error = toStoredError(e, rootDir);
          this.set(job, 'failed', job.step);
        }
      }
    } finally {
      job.libEnded = true;
      if (job.stuckTimer !== undefined) {
        globalThis.clearTimeout(job.stuckTimer);
        job.stuckTimer = undefined;
      }
      if (this.current?.job === job) this.current = null;
    }
  }
}

export function jobInfo(j: JobRecord): JobInfo {
  return {
    id: j.id,
    kind: j.kind,
    status: j.status,
    step: j.step,
    startedAt: j.startedAt,
    ...(j.endedAt === undefined ? {} : { endedAt: j.endedAt }),
    ...(j.error === undefined ? {} : { error: { code: j.error.code, args: j.error.args } }),
    diagnostics: j.diagnostics,
  };
}
