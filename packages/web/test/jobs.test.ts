/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: the pure rules of the job buttons (E105, E106). `src/state/jobs.ts`: isTerminal, refetchFor, canStart.
import { describe, expect, it } from 'vitest';
import { canStart, isTerminal, refetchFor } from '../src/state/jobs.ts';
import type { AppState } from '../src/state/store.ts';
import { session } from './helpers.ts';

const slot = { status: 'idle', data: null, error: null } as const;
const state = (over: Partial<AppState> = {}): AppState => ({
  phase: 'ready',
  conn: 'live',
  connProblem: null,
  session: session(),
  graph: slot,
  findings: slot,
  recording: slot,
  tests: slot,
  job: null,
  busy: false,
  notice: null,
  ...over,
});
const job = (status: string, kind = 'analyze'): any => ({ id: 'j1', kind, status, step: null, error: null });

describe('isTerminal', () => {
  it('E105 done, failed and cancelled end a job; queued and running do not', () => {
    expect(isTerminal('done')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('queued')).toBe(false);
    expect(isTerminal('running')).toBe(false);
  });
});

describe('refetchFor: what to load again when a job of this kind ends', () => {
  it('E105 analyze -> session, graph, findings; test -> session, tests, findings; record -> session, recording, findings (each exactly once)', () => {
    expect([...refetchFor('analyze')].sort()).toEqual(['findings', 'graph', 'session']);
    expect([...refetchFor('test')].sort()).toEqual(['findings', 'session', 'tests']);
    expect([...refetchFor('record')].sort()).toEqual(['findings', 'recording', 'session']);
  });
});

describe('canStart: the buttons (E105, E106)', () => {
  it('happy-path: ready, trust granted, nothing running: all three jobs may start', () => {
    for (const k of ['analyze', 'test', 'record'] as const) expect(canStart(state(), k)).toEqual({ ok: true });
  });

  it('E106 trust not granted: `test` and `record` are refused with `trust.required`, `analyze` is not', () => {
    const s = state({ session: session({ trust: { granted: false } }) });
    expect(canStart(s, 'analyze')).toEqual({ ok: true });
    expect(canStart(s, 'test')).toEqual({ ok: false, reason: 'trust.required' });
    expect(canStart(s, 'record')).toEqual({ ok: false, reason: 'trust.required' });
  });

  it('E105 a queued or running job (any kind) blocks all three; a finished one does not', () => {
    for (const status of ['queued', 'running']) for (const k of ['analyze', 'test', 'record'] as const) expect(canStart(state({ job: job(status) }), k), `${status} ${k}`).toEqual({ ok: false, reason: 'job.busy' });
    for (const status of ['done', 'failed', 'cancelled']) expect(canStart(state({ job: job(status) }), 'analyze'), status).toEqual({ ok: true });
  });

  it('E105 a start/cancel request in flight blocks the buttons (double click): reason `starting`', () => {
    expect(canStart(state({ busy: true }), 'analyze')).toEqual({ ok: false, reason: 'starting' });
  });

  it('E105 before the session is known, or after the session ended, nothing may start', () => {
    expect(canStart(state({ phase: 'starting', session: null }), 'analyze')).toEqual({ ok: false, reason: 'not.ready' });
    expect(canStart(state({ phase: 'ended' }), 'analyze')).toEqual({ ok: false, reason: 'not.ready' });
  });

  it('E106 no trust AND a job running: the lasting reason (trust) is the one shown for test/record', () => {
    const s = state({ session: session({ trust: { granted: false } }), job: job('running') });
    expect(canStart(s, 'record')).toEqual({ ok: false, reason: 'trust.required' });
    expect(canStart(s, 'analyze')).toEqual({ ok: false, reason: 'job.busy' });
  });
});
