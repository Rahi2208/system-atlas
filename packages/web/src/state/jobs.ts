import type { AppState } from './store.ts';
import type { JobKind, JobStatus } from '../api/schema.ts';

export type StartRefusal = 'trust.required' | 'job.busy' | 'starting' | 'not.ready';
export type Refetch = 'session' | 'graph' | 'findings' | 'recording' | 'tests' | 'fixes';

/** done, failed and cancelled end a job; queued and running do not */
export function isTerminal(status: JobStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled';
}

/** what to load again when a job of this kind ended (spec: findings, plus the data of the matching kind, plus the session) */
export function refetchFor(kind: JobKind): Refetch[] {
  if (kind === 'analyze') return ['session', 'graph', 'findings'];
  if (kind === 'fix') return ['session', 'fixes'];
  if (kind === 'test') return ['session', 'tests', 'findings'];
  return ['session', 'recording', 'findings'];
}

/** may this job be started now? `analyze` never needs trust; a known running job, a request in flight or an unfinished start say no */
export function canStart(state: AppState, kind: JobKind): { ok: true } | { ok: false; reason: StartRefusal } {
  if (state.phase !== 'ready' || state.session === null) return { ok: false, reason: 'not.ready' };
  // the lasting reason (no trust) is told before the passing one (something is running)
  if (kind !== 'analyze' && !state.session.trust.granted) return { ok: false, reason: 'trust.required' };
  if (state.job !== null && !isTerminal(state.job.status)) return { ok: false, reason: 'job.busy' };
  if (state.busy || (state.applyBusy ?? null) !== null) return { ok: false, reason: 'starting' };
  return { ok: true };
}
