/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): the store and the fix/apply flow. RED ON PURPOSE until the store has them.
// PINNED (F-48..F-54), see 03-tests.md:
//  - AppState gains `fixes: Slot<FixesResponse>` (the whole answer, like `findings`), `applyBusy: string | null` (attempt id being applied),
//    `applyResult: { attemptId, branch, commit, identity } | null`, `applyError: { attemptId, code, args } | null`.
//  - Store gains `fix(findingId, candidateId?)`, `apply(attemptId)`, `clearApply()`.
//  - start() loads `fixes` with the graph and the findings; a terminal `fix` job event refetches ['session','fixes'] and nothing else.
//  - `canStart(state, 'fix')` needs trust and no running job, like test/record. A refused fix() sends nothing (the UI shows the reason).
//  - an `apply` failure is `applyError` (the dialog stays open and shows it), NOT a notice; a `fix` failure is a notice (like startJob).
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.ts';
import type { Api } from '../src/api/client.ts';
import { canStart, refetchFor } from '../src/state/jobs.ts';
import { createStore } from '../src/state/store.ts';
import type { EventHandlers, Store } from '../src/state/store.ts';
import { applyResponse, attempt, fixesResponse } from './fix-helpers.ts';
import { FakeClock, deferred, finding, findingsResponse, flush, goldenGraphResponse, runningJob, session } from './helpers.ts';

const notReady = (status: number): ApiError => new ApiError('not.ready', [], status);

interface H {
  store: Store;
  api: Record<string, ReturnType<typeof vi.fn>>;
  sse: { handlers: EventHandlers | undefined };
  cleared: { n: number };
  emit(d: Record<string, unknown>): void;
  state(): any;
}
function harness(over: Record<string, (...a: any[]) => any> = {}): H {
  const clock = new FakeClock();
  const api: Record<string, ReturnType<typeof vi.fn>> = {
    session: vi.fn(async () => session()),
    graph: vi.fn(async () => goldenGraphResponse()),
    findings: vi.fn(async () => findingsResponse([finding(1, { source: 'rec' })])),
    recording: vi.fn(async () => {
      throw notReady(404);
    }),
    tests: vi.fn(async () => {
      throw notReady(404);
    }),
    startJob: vi.fn(async () => ({ jobId: 'j-new' })),
    job: vi.fn(async (id: string) => ({ apiVersion: 1, ...runningJob({ id, status: 'failed', error: { code: 'job.stuck', args: [] } }) })),
    cancel: vi.fn(async () => undefined),
    ignore: vi.fn(async () => findingsResponse([])),
    unignore: vi.fn(async () => findingsResponse([])),
    fix: vi.fn(async () => ({ jobId: 'j-fix' })),
    fixes: vi.fn(async () => fixesResponse([attempt(1)])),
    apply: vi.fn(async () => applyResponse()),
  };
  for (const [k, f] of Object.entries(over)) api[k] = vi.fn(f);
  const sse: H['sse'] = { handlers: undefined };
  const cleared = { n: 0 };
  const store = createStore({
    api: api as unknown as Api,
    events: (h) => {
      sse.handlers = h;
      return { close() {}, stats: () => ({ ignored: 0 }) };
    },
    clearToken: () => void cleared.n++,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return {
    store,
    api,
    sse,
    cleared,
    emit: (d) => sse.handlers!.onEvent({ event: 'job', data: { jobId: 'j-fix', kind: 'fix', status: 'running', step: 'copy', ...d } as any }),
    state: () => store.getState() as any,
  };
}
async function started(over: Record<string, (...a: any[]) => any> = {}): Promise<H> {
  const h = harness(over);
  h.store.start();
  await flush();
  return h;
}
const S = (h: H): any => h.store as any;
const FID = 'no-json-on-204:client/src/f1.js:1';
const APPLY_CODES = ['apply.noGit', 'apply.noCommit', 'apply.untracked', 'apply.special', 'apply.dirty', 'apply.stale', 'apply.mixedEol', 'apply.branchConflict', 'apply.git', 'apply.done'];

describe('start-up and reload: the attempts list comes from GET /api/fixes', () => {
  it('happy-path: fixes is idle before start, asked ONCE with the graph and the findings, and ready with the whole answer after', async () => {
    const h = harness();
    expect(h.state().fixes).toEqual({ status: 'idle', data: null, error: null });
    h.store.start();
    await flush();
    expect(h.api['fixes']).toHaveBeenCalledTimes(1);
    expect(h.state().fixes).toEqual({ status: 'ready', data: fixesResponse([attempt(1)]), error: null });
    expect(h.state().applyBusy).toBeNull();
    expect(h.state().applyResult).toBeNull();
    expect(h.state().applyError).toBeNull();
  });
  it('a reload is a new store: it gets the same list from the server (the browser keeps nothing)', async () => {
    const list = fixesResponse([attempt(3), attempt(2, { result: 'held', heldBecause: ['finding.remains'] }), attempt(1)]);
    const h = await started({ fixes: async () => list });
    expect(h.state().fixes.data).toEqual(list);
  });
  it('an error of GET /api/fixes is a slot error with the code; the rest of the start-up is not touched', async () => {
    const h = await started({
      fixes: async () => {
        throw new ApiError('server.error', [], 500);
      },
    });
    expect(h.state().fixes).toEqual({ status: 'error', data: null, error: { code: 'server.error', args: [] } });
    expect(h.state().phase).toBe('ready');
    expect(h.state().findings.status).toBe('ready');
    expect(h.state().notice).toBeNull();
  });
  it('a fixes answer that fails its schema (response.invalid) is a slot error and no attempt is shown', async () => {
    const h = await started({
      fixes: async () => {
        throw new ApiError('response.invalid', [], 200);
      },
    });
    expect(h.state().fixes.status).toBe('error');
    expect(h.state().fixes.data).toBeNull();
  });
  it('a 401 on fixes ends the session for good and clears the token once', async () => {
    const h = await started({
      fixes: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    });
    expect(h.state().phase).toBe('ended');
    expect(h.cleared.n).toBe(1);
  });
});

describe('canStart and refetchFor know the kind `fix`', () => {
  it('canStart(fix) needs trust (reason trust.required, told before job.busy), no running job, no request in flight', async () => {
    const h = await started();
    const s = h.state();
    expect(canStart(s, 'fix')).toEqual({ ok: true });
    const noTrust = { ...s, session: session({ trust: { granted: false } }) };
    expect(canStart(noTrust as any, 'fix')).toEqual({ ok: false, reason: 'trust.required' });
    expect(canStart({ ...noTrust, job: { id: 'x', kind: 'record', status: 'running', step: null, error: null } } as any, 'fix')).toEqual({ ok: false, reason: 'trust.required' });
    expect(canStart({ ...s, job: { id: 'x', kind: 'record', status: 'running', step: null, error: null } } as any, 'fix')).toEqual({ ok: false, reason: 'job.busy' });
    expect(canStart({ ...s, busy: true } as any, 'fix')).toEqual({ ok: false, reason: 'starting' });
  });
  it('every other job button is refused while a FIX job runs (job.busy)', async () => {
    const h = await started();
    const running = { ...h.state(), job: { id: 'j-fix', kind: 'fix', status: 'running', step: 'tests', error: null } };
    for (const k of ['analyze', 'test', 'record'] as const) expect(canStart(running as any, k)).toEqual({ ok: false, reason: 'job.busy' });
  });
  it('refetchFor(fix) is the session and the attempts, not findings/graph/recording/tests; the other kinds are unchanged', () => {
    expect([...refetchFor('fix' as any)].sort()).toEqual(['fixes', 'session']);
    expect([...refetchFor('analyze')].sort()).toEqual(['findings', 'graph', 'session']);
    expect([...refetchFor('test')].sort()).toEqual(['findings', 'session', 'tests']);
    expect([...refetchFor('record')].sort()).toEqual(['findings', 'recording', 'session']);
  });
});

describe('store.fix', () => {
  it('happy-path: api.fix gets { findingId } (and candidateId when given), the job is known at once as `fix`/queued, busy is off again', async () => {
    const h = await started();
    await S(h).fix(FID);
    expect(h.api['fix']).toHaveBeenCalledTimes(1);
    expect(h.api['fix']!.mock.calls[0]).toEqual([{ findingId: FID }]);
    expect(h.state().job).toEqual({ id: 'j-fix', kind: 'fix', status: 'queued', step: null, error: null });
    expect(h.state().busy).toBe(false);
    await S(h).fix(FID, 'drop-json'); // refused: a job is queued (job.busy), so nothing more is sent
    expect(h.api['fix']).toHaveBeenCalledTimes(1);
  });
  it('a candidateId is passed on: { findingId, candidateId }', async () => {
    const h = await started();
    await S(h).fix(FID, 'drop-json');
    expect(h.api['fix']!.mock.calls[0]).toEqual([{ findingId: FID, candidateId: 'drop-json' }]);
  });
  it('E105 double-click: two calls in the same tick send ONE request', async () => {
    const gate = deferred<{ jobId: string }>();
    const h = await started({ fix: () => gate.promise });
    const a = S(h).fix(FID);
    const b = S(h).fix(FID);
    gate.resolve({ jobId: 'j-fix' });
    await Promise.all([a, b]);
    expect(h.api['fix']).toHaveBeenCalledTimes(1);
  });
  it('E88 without trust nothing is sent and no notice is made (the UI shows the reason next to the button)', async () => {
    const h = await started({ session: async () => session({ trust: { granted: false } }) });
    await S(h).fix(FID);
    expect(h.api['fix']).not.toHaveBeenCalled();
    expect(h.state().notice).toBeNull();
    expect(h.state().job).toBeNull();
  });
  it('a job already running (from the session) refuses a fix without a request', async () => {
    const h = await started({ session: async () => session({ jobs: { running: runningJob({ id: 'j7', kind: 'record', step: 'record' }) } }) });
    await S(h).fix(FID);
    expect(h.api['fix']).not.toHaveBeenCalled();
  });
  it('a fix is not started while an Apply is in flight', async () => {
    const gate = deferred<any>();
    const h = await started({ apply: () => gate.promise });
    const p = S(h).apply('fix-1');
    await flush();
    expect(h.state().applyBusy).toBe('fix-1');
    await S(h).fix(FID);
    expect(h.api['fix']).not.toHaveBeenCalled();
    gate.resolve(applyResponse());
    await p;
  });
  const failures: [string, number][] = [['fix.needsRecording', 409], ['finding.unknown', 404], ['finding.ignored', 409], ['trust.required', 403], ['job.busy', 409], ['not.ready', 409]];
  for (const [code, status] of failures) {
    it(`E207 ${code} from the server is a calm notice with the code (translated by the UI), the job stays null, busy is off${code === 'job.busy' || code === 'trust.required' ? ', and the session is asked again' : ''}`, async () => {
      const h = await started({
        fix: async () => {
          throw new ApiError(code, [], status);
        },
      });
      const before = h.api['session']!.mock.calls.length;
      await S(h).fix(FID);
      expect(h.state().notice).toEqual({ code, args: [] });
      expect(h.state().job).toBeNull();
      expect(h.state().busy).toBe(false);
      if (code === 'job.busy' || code === 'trust.required') expect(h.api['session']!.mock.calls.length).toBeGreaterThan(before);
    });
  }
  it('a 401 on fix ends the session', async () => {
    const h = await started({
      fix: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    });
    await S(h).fix(FID);
    expect(h.state().phase).toBe('ended');
  });
});

describe('SSE of a fix job', () => {
  it('E90 the job view follows the six step names in order (copy, baseline, patch, tests, record, compare), kind fix', async () => {
    const h = await started();
    await S(h).fix(FID);
    const seen: (string | null)[] = [];
    for (const step of ['copy', 'baseline', 'patch', 'tests', 'record', 'compare']) {
      h.emit({ step });
      seen.push(h.state().job.step);
      expect(h.state().job.kind).toBe('fix');
    }
    expect(seen).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
  });
  it('a terminal fix event reloads the session and the attempts ONCE and nothing else', async () => {
    const h = await started();
    await S(h).fix(FID);
    const before = Object.fromEntries(Object.entries(h.api).map(([k, v]) => [k, v.mock.calls.length]));
    h.api['fixes']!.mockImplementation(async () => fixesResponse([attempt(2), attempt(1)]));
    h.emit({ status: 'done', step: 'compare' });
    await flush();
    const after = Object.fromEntries(Object.entries(h.api).map(([k, v]) => [k, v.mock.calls.length]));
    expect(after['fixes']).toBe(before['fixes']! + 1);
    expect(after['session']).toBe(before['session']! + 1);
    for (const k of ['findings', 'graph', 'recording', 'tests']) expect(after[k], k).toBe(before[k]);
    expect(h.state().fixes.data.fixes.map((x: any) => x.id)).toEqual([attempt(2).id, attempt(1).id]);
    expect(h.state().job.status).toBe('done');
  });
  it('a failed fix job keeps its error code (asked from api.job) and still reloads the attempts (earlier attempts stay visible)', async () => {
    const h = await started({ job: async (id: string) => ({ apiVersion: 1, ...runningJob({ id, kind: 'fix', status: 'failed', error: { code: 'copy.tooLarge', args: ['files', 20000] } }) }) });
    await S(h).fix(FID);
    h.emit({ status: 'failed', step: 'copy' });
    await flush();
    expect(h.state().job.error).toEqual({ code: 'copy.tooLarge', args: ['files', 20000] });
    expect(h.api['fixes']!.mock.calls.length).toBe(2);
  });
  it('a cancelled fix job also reloads the attempts', async () => {
    const h = await started();
    await S(h).fix(FID);
    h.emit({ status: 'cancelled', step: 'tests' });
    await flush();
    expect(h.api['fixes']!.mock.calls.length).toBe(2);
  });
});

describe('store.apply', () => {
  it('keeps report evidence for each successful Apply after the dialog closes', async () => {
    const h = await started({ apply: async () => applyResponse() });
    const store = S(h);
    await store.apply('fix-1');
    store.clearApply();
    expect(h.state().applyResult).toBeNull();
    expect(h.state().appliedFixIds).toEqual(new Set(['fix-1']));

    h.api['apply']!.mockRejectedValueOnce(new ApiError('attempt.notVerified', [], 409));
    await store.apply('fix-2');
    expect(h.state().appliedFixIds).toEqual(new Set(['fix-1']));

    h.api['apply']!.mockResolvedValueOnce(applyResponse({ branch: 'atlas/fix-3' }));
    await store.apply('fix-3');
    expect(h.state().appliedFixIds).toEqual(new Set(['fix-1', 'fix-3']));
  });

  it('happy-path: api.apply gets { attemptId }; applyBusy is the id while it runs; then applyResult has branch, commit, identity; no error, no notice', async () => {
    const gate = deferred<any>();
    const h = await started({ apply: () => gate.promise });
    const p = S(h).apply('fix-1');
    await flush();
    expect(h.api['apply']!.mock.calls).toEqual([[{ attemptId: 'fix-1' }]]);
    expect(h.state().applyBusy).toBe('fix-1');
    gate.resolve(applyResponse({ identity: 'fallback' }));
    await p;
    expect(h.state().applyBusy).toBeNull();
    expect(h.state().applyResult).toEqual({ attemptId: 'fix-1', branch: 'atlas/fix-1', commit: applyResponse().commit, identity: 'fallback' });
    expect(h.state().applyError).toBeNull();
    expect(h.state().notice).toBeNull();
  });
  it('E105 double-click: two applies in the same tick send ONE request; a second one after it ended is sent (the server answers apply.done)', async () => {
    const gate = deferred<any>();
    const h = await started({ apply: () => gate.promise });
    const a = S(h).apply('fix-1');
    const b = S(h).apply('fix-1');
    const c = S(h).apply('fix-2'); // another attempt while one runs: also refused
    gate.resolve(applyResponse());
    await Promise.all([a, b, c]);
    expect(h.api['apply']).toHaveBeenCalledTimes(1);
    h.api['apply']!.mockImplementation(async () => {
      throw new ApiError('apply.done', ['atlas/fix-1'], 409);
    });
    await S(h).apply('fix-1');
    expect(h.api['apply']).toHaveBeenCalledTimes(2);
    expect(h.state().applyError).toEqual({ attemptId: 'fix-1', code: 'apply.done', args: ['atlas/fix-1'] });
  });
  it('E88/E209 no trust, a job running, or the session not ready: no request', async () => {
    const a = await started({ session: async () => session({ trust: { granted: false } }) });
    await S(a).apply('fix-1');
    expect(a.api['apply']).not.toHaveBeenCalled();
    const b = await started({ session: async () => session({ jobs: { running: runningJob({ kind: 'fix', step: 'tests' }) } }) });
    await S(b).apply('fix-1');
    expect(b.api['apply']).not.toHaveBeenCalled();
    const c = harness();
    await S(c).apply('fix-1'); // not started yet
    expect(c.api['apply']).not.toHaveBeenCalled();
  });
  for (const code of APPLY_CODES) {
    it(`E209 ${code}: applyError { attemptId, code, args }, applyResult stays null, no notice, busy off; the next success clears the error`, async () => {
      const args = code === 'apply.done' ? ['atlas/fix-2'] : [];
      const h = await started({
        apply: async () => {
          throw new ApiError(code, args, 409);
        },
      });
      await S(h).apply('fix-9');
      expect(h.state().applyError).toEqual({ attemptId: 'fix-9', code, args });
      expect(h.state().applyResult).toBeNull();
      expect(h.state().applyBusy).toBeNull();
      expect(h.state().notice).toBeNull();
      h.api['apply']!.mockImplementation(async () => applyResponse());
      await S(h).apply('fix-9');
      expect(h.state().applyError).toBeNull();
      expect(h.state().applyResult).toMatchObject({ attemptId: 'fix-9', branch: 'atlas/fix-1' });
    });
  }
  for (const [code, status] of [['attempt.unknown', 404], ['attempt.notVerified', 409], ['job.busy', 409], ['trust.required', 403], ['network.down', 0], ['server.error', 500], ['response.invalid', 200]] as const) {
    it(`E209 ${code} on apply is an applyError with that code (the dialog shows it translated)`, async () => {
      const h = await started({
        apply: async () => {
          throw new ApiError(code, [], status);
        },
      });
      await S(h).apply('fix-9');
      expect(h.state().applyError).toEqual({ attemptId: 'fix-9', code, args: [] });
    });
  }
  it('a 401 on apply ends the session; nothing is shown as applied', async () => {
    const h = await started({
      apply: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    });
    await S(h).apply('fix-1');
    expect(h.state().phase).toBe('ended');
    expect(h.state().applyResult).toBeNull();
    expect(h.cleared.n).toBe(1);
  });
  it('a hostile attempt id is only ever the value of a JSON body field (never part of a path)', async () => {
    const h = await started();
    await S(h).apply('../../x?y#z');
    expect(h.api['apply']!.mock.calls[0]).toEqual([{ attemptId: '../../x?y#z' }]);
  });
  it('clearApply() empties the result and the error (the dialog and the card are closed)', async () => {
    const h = await started();
    await S(h).apply('fix-1');
    expect(h.state().applyResult).not.toBeNull();
    S(h).clearApply();
    expect(h.state().applyResult).toBeNull();
    expect(h.state().applyError).toBeNull();
    const e = await started({
      apply: async () => {
        throw new ApiError('apply.dirty', [], 409);
      },
    });
    await S(e).apply('fix-1');
    S(e).clearApply();
    expect(e.state().applyError).toBeNull();
  });
  it('after stop() a late answer is dropped (no state change, no throw)', async () => {
    const gate = deferred<any>();
    const h = await started({ apply: () => gate.promise });
    const p = S(h).apply('fix-1');
    await flush();
    h.store.stop();
    gate.resolve(applyResponse());
    await p;
    expect(h.state().applyResult).toBeNull();
  });
});
