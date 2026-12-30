/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): job kind `fix`, POST /api/fix, GET /api/fixes, POST /api/apply. RED ON PURPOSE until the server has them.
// Real listener, fake libraries, FAKE fixer seams (Deps.verifyCandidate / Deps.applyAttempt, F-37). Readings are pinned in 03-tests.md (F-36..).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ERROR_CODES, API_ERROR_STATUS, AtlasError, JobRequestSchema } from '@system-atlas/schema';
import {
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectError,
  expectSecurityHeaders,
  expectedGraph,
  finished,
  getJob,
  goldenRecording,
  json,
  openSse,
  parseData,
  postJob,
  start,
  stop,
  waitFor,
  waitJob,
} from './helpers.ts';
import type { Resp, SseClient, Started } from './helpers.ts';
import { BASE_SHA, BRANCH, COMMIT, NEWTEXT, attemptsOf, fakeOutput, fixLab, getFixes, me, postApply, postFix, recordAndFind, runFix } from './fix-helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();
afterEach(() => {
  vi.useRealTimers();
});

const trusted = async (lab = fixLab(), extra: Record<string, unknown> = {}): Promise<{ s: Started; l: ReturnType<typeof fixLab>; f: any }> => {
  const s = await start({ trust: true, deps: lab.deps, ...extra });
  const f = await recordAndFind(s);
  return { s, l: lab, f };
};
const APPLY_CODES = ['apply.noGit', 'apply.noCommit', 'apply.untracked', 'apply.special', 'apply.dirty', 'apply.stale', 'apply.mixedEol', 'apply.branchConflict', 'apply.git', 'apply.done'] as const;

describe('E216 / API error code table and status map', () => {
  it('E216 the new codes are in API_ERROR_STATUS with the pinned statuses (F-38): fix.needsRecording 409, finding.unknown 404, finding.ignored 409, attempt.unknown 404, attempt.notVerified 409; the ten apply.* stay 409', () => {
    const t = API_ERROR_STATUS as Record<string, number>;
    expect(t['fix.needsRecording']).toBe(409);
    expect(t['finding.unknown']).toBe(404);
    expect(t['finding.ignored']).toBe(409);
    expect(t['attempt.unknown']).toBe(404);
    expect(t['attempt.notVerified']).toBe(409);
    for (const c of APPLY_CODES) expect(t[c]).toBe(409);
    for (const c of ['fix.needsRecording', 'finding.unknown', 'finding.ignored', 'attempt.unknown', 'attempt.notVerified']) expect(API_ERROR_CODES).toContain(c);
  });

  it('F-2/E200 the old POST /api/jobs still refuses `fix` (schema and route), no fix seam runs, nothing is started', async () => {
    expect(JobRequestSchema.safeParse({ kind: 'fix' }).success).toBe(false);
    const { s, l } = await trusted();
    expectError(await postJob(me(s), 'fix'), 400, 'body.invalid');
    expect(l.verifyCalls).toHaveLength(0);
    expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
  });
});

describe('E205/E206/E88 POST /api/fix: the happy path and the shape of everything', () => {
  it('happy-path: 202 { apiVersion, jobId }, JobInfo kind `fix` ends done, GET /api/fixes lists the attempt, the seam got the right arguments', async () => {
    const { s, l, f } = await trusted();
    expect(f.candidates.map((c: any) => c.id)).toEqual(['guard-status', 'drop-json']);
    const r = await postFix(s, { findingId: f.id });
    expect(r.status).toBe(202);
    const b = json(r);
    expect(Object.keys(b).sort()).toEqual(['apiVersion', 'jobId']);
    expect(b.apiVersion).toBe(1);
    const job = await waitJob(me(s), b.jobId, finished, 'fix done');
    expect(job).toMatchObject({ apiVersion: 1, id: b.jobId, kind: 'fix', status: 'done' });
    expect(job.error).toBeUndefined();
    const fixes = json(await getFixes(s));
    expect(Object.keys(fixes).sort()).toEqual(['apiVersion', 'fixes']);
    expect(fixes.apiVersion).toBe(1);
    expect(fixes.fixes).toHaveLength(1);
    expect(fixes.fixes[0]).toMatchObject({ findingId: f.id, candidateId: 'guard-status', result: 'verified', heldBecause: [], file: f.file });
    expect(Object.keys(fixes.fixes[0]).sort()).toEqual(['candidateId', 'createdAt', 'diff', 'file', 'findingId', 'heldBecause', 'id', 'result']);
    // the seam
    expect(l.verifyCalls).toHaveLength(1);
    const { opts, vdeps } = l.verifyCalls[0]!;
    expect(opts.rootAbs).toBe(s.root);
    expect(opts.finding.id).toBe(f.id);
    expect(opts.finding.source).toBe('rec');
    expect(opts.candidateId).toBe('guard-status');
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    expect(typeof opts.onStep).toBe('function');
    expect(opts.baseline).toBeNull(); // no test job ran yet: the library runs the baseline itself
    expect(opts.recording.flows.length).toBeGreaterThan(0);
    for (const k of ['copyProject', 'runTests', 'recordApp', 'analyze', 'findFindings']) expect(typeof vdeps[k], k).toBe('function');
  });

  it('F-39 the latest test run is the baseline (GET /api/tests shows the same run)', async () => {
    const { s, l, f } = await trusted();
    const t = await postJob(me(s), 'test');
    await waitJob(me(s), json(t).jobId, finished, 'test done');
    const tests = json(await call(me(s), { path: '/api/tests' })).tests;
    await runFix(s, f.id);
    expect(l.verifyCalls[0]!.opts.baseline).toEqual(tests);
  });

  it('F-37 the vdeps the server hands over are its OWN seams: vdeps.runTests/recordApp/analyze call the injected deps with trust true', async () => {
    const { s, l, f } = await trusted();
    const before = { t: s.calls.runTests.length, r: s.calls.recordApp.length, a: s.calls.analyze.length };
    l.plan[0] = async (opts: any) => {
      await l.verifyCalls[0]!.vdeps.runTests({ rootDir: s.root, trust: true });
      await l.verifyCalls[0]!.vdeps.analyze({ rootDir: s.root });
      return fakeOutput(opts);
    };
    await runFix(s, f.id);
    expect(s.calls.runTests.length).toBe(before.t + 1);
    expect(s.calls.analyze.length).toBe(before.a + 1);
  });

  it('A-M4.4-22 round 9: the server seams hand the `overlay` through unchanged to the injected runTests and recordApp (recordApp also gets trust true); nothing is added or dropped', async () => {
    const { s, l, f } = await trusted();
    const overlay = [{ rel: 'src/api.js', text: 'export const x = 1;\n' }];
    l.plan[0] = async (opts: any) => {
      await l.verifyCalls[0]!.vdeps.runTests({ rootDir: s.root, trust: true, overlay });
      await l.verifyCalls[0]!.vdeps.recordApp({ rootDir: s.root, graph: expectedGraph(), overlay });
      return fakeOutput(opts);
    };
    await runFix(s, f.id);
    const t = s.calls.runTests[s.calls.runTests.length - 1] as any;
    const r = s.calls.recordApp[s.calls.recordApp.length - 1] as any;
    expect(t.overlay).toEqual(overlay);
    expect(r.overlay).toEqual(overlay);
    expect(r.trust).toBe(true);
  });

  it('E201/B7 candidates are tried in their listed order and the job stops at the first `verified`; held then verified = 2 attempts, newest first', async () => {
    const lab = fixLab();
    lab.plan = [(o) => fakeOutput(o, { result: 'held', heldBecause: ['tests.broke:a.test.js::x'] }), (o) => fakeOutput(o, { result: 'verified' })];
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    expect(lab.verifyCalls.map((c) => c.opts.candidateId)).toEqual(['guard-status', 'drop-json']);
    const a = await attemptsOf(s);
    expect(a.map((x) => [x.candidateId, x.result])).toEqual([['drop-json', 'verified'], ['guard-status', 'held']]); // newest first
  });

  it('E201 verified first: the second candidate is never tried; both held: two attempts and the job is still `done` (held is a result, not a failure)', async () => {
    const a = await trusted();
    await runFix(a.s, a.f.id);
    expect(a.l.verifyCalls).toHaveLength(1);
    const lab = fixLab();
    lab.plan = [(o) => fakeOutput(o, { result: 'held' }), (o) => fakeOutput(o, { result: 'held' })];
    const b = await trusted(lab);
    const { job } = await runFix(b.s, b.f.id);
    expect(job.status).toBe('done');
    expect(lab.verifyCalls).toHaveLength(2);
    expect(await attemptsOf(b.s)).toHaveLength(2);
  });

  it('A-M4.4-18 an optional candidateId tries only that one; a name outside the enum is 400', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id, 'drop-json');
    expect(l.verifyCalls.map((c) => c.opts.candidateId)).toEqual(['drop-json']);
    const n = l.verifyCalls.length;
    expectError(await postFix(s, { findingId: f.id, candidateId: 'rm-rf' }), 400, 'body.invalid');
    expect(l.verifyCalls).toHaveLength(n);
  });

  it('E205 session shows the running fix job (kind fix) while it runs; a second job of any kind is `job.busy`', async () => {
    const lab = fixLab();
    lab.holdVerify = deferred<void>();
    const { s, f } = await trusted(lab);
    const r = await postFix(s, { findingId: f.id });
    expect(r.status).toBe(202);
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'verify called');
    const ses = json(await call(me(s), { path: '/api/session' }));
    expect(ses.jobs.running).toMatchObject({ kind: 'fix', status: 'running' });
    expectError(await postFix(s, { findingId: f.id }), 409, 'job.busy');
    expectError(await postJob(me(s), 'test'), 409, 'job.busy');
    expectError(await postJob(me(s), 'analyze'), 409, 'job.busy');
    lab.holdVerify.resolve();
    await waitJob(me(s), json(r).jobId, finished, 'done');
    expect(lab.verifyCalls).toHaveLength(1);
  });

  it('E206 a fix request while a RECORD job runs is `job.busy` and no seam runs', async () => {
    const lab = fixLab();
    const hold = deferred<void>();
    const s = await start({
      trust: true,
      deps: { ...lab.deps, recordApp: (() => hold.promise.then(() => goldenRecording())) as any },
    });
    const rec = await postJob(me(s), 'record');
    await waitFor(async () => (json(await call(me(s), { path: '/api/session' })).jobs.running ? true : undefined), 'record running');
    expectError(await postFix(s, { findingId: 'any-id' }), 409, 'job.busy');
    expect(lab.verifyCalls).toHaveLength(0);
    hold.resolve();
    await waitJob(me(s), json(rec).jobId, finished, 'record done');
  });

  it('E206 a verify that THROWS a library error fails the job with a code and short args only (no path); earlier attempts stay', async () => {
    const lab = fixLab();
    lab.plan = [(o) => fakeOutput(o, { result: 'held' }), () => Promise.reject(new AtlasError('copy.tooLarge', 'boom', ['files', 20000]))];
    const { s, f } = await trusted(lab);
    const { job } = await runFix(s, f.id);
    expect(job.status).toBe('failed');
    expect(job.error).toEqual({ code: 'copy.tooLarge', args: ['files', 20000] });
    expect(await attemptsOf(s)).toHaveLength(1);
    const lab2 = fixLab();
    lab2.plan = [() => Promise.reject(new Error(`ENOENT ${'/secret/path'}`))];
    const b = await trusted(lab2);
    const j2 = (await runFix(b.s, b.f.id)).job;
    expect(j2.status).toBe('failed');
    expect(j2.error).toEqual({ code: 'server.error', args: [] });
    expect(JSON.stringify(j2)).not.toContain('/secret/path');
  });
});

describe('E88 trust is checked BEFORE any seam, the other refusals and their order (F-40)', () => {
  it('E88 no trust: 403 trust.required for a fix, body is valid; the fixer seam and the libraries are never called', async () => {
    const lab = fixLab();
    const s = await start({ trust: false, deps: lab.deps });
    const calls0 = { t: s.calls.runTests.length, r: s.calls.recordApp.length };
    const f = json(await call(me(s), { path: '/api/findings' })).findings[0];
    expectError(await postFix(s, { findingId: f.id }), 403, 'trust.required');
    expectError(await postFix(s, { findingId: 'nope' }), 403, 'trust.required'); // trust before finding.unknown
    expect(lab.verifyCalls).toHaveLength(0);
    expect(s.calls.runTests.length).toBe(calls0.t);
    expect(s.calls.recordApp.length).toBe(calls0.r);
    expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
  });

  it('E88 no trust: POST /api/apply is 403 trust.required before the attempt is looked up (even an unknown id), the apply seam never runs', async () => {
    const lab = fixLab();
    const s = await start({ trust: false, deps: lab.deps });
    expectError(await postApply(s, { attemptId: 'fix-unknown' }), 403, 'trust.required');
    expect(lab.applyCalls).toHaveLength(0);
  });

  it('E88 a body that is invalid is 400 even without trust (the body is read first, as POST /api/jobs does)', async () => {
    const s = await start({ trust: false, deps: fixLab().deps });
    expectError(await postFix(s, {}), 400, 'body.invalid');
  });

  it('A-M4.4-18 fix.needsRecording: trust but NO recording, a `code` finding => 409 fix.needsRecording, no seam, no job', async () => {
    const lab = fixLab();
    const s = await start({ trust: true, deps: lab.deps });
    const f = json(await call(me(s), { path: '/api/findings' })).findings[0];
    expect(f.source).toBe('code');
    expectError(await postFix(s, { findingId: f.id }), 409, 'fix.needsRecording');
    expect(lab.verifyCalls).toHaveLength(0);
    expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
  });

  it('F-40 finding.unknown: an id that is not in the findings is 404, with and without a recording (unknown is checked before needsRecording)', async () => {
    const lab = fixLab();
    const s = await start({ trust: true, deps: lab.deps });
    expectError(await postFix(s, { findingId: 'no-such-finding' }), 404, 'finding.unknown');
    await recordAndFind(s);
    expectError(await postFix(s, { findingId: 'no-such-finding' }), 404, 'finding.unknown');
    expect(lab.verifyCalls).toHaveLength(0);
  });

  it('E207 finding.ignored: an ignored finding is 409 finding.ignored (checked before needsRecording), and after un-ignoring it can be fixed', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    const body = { rule: f.rule, file: f.file, line: f.line };
    expect((await call(me(s), { method: 'POST', path: '/api/ignore', json: body })).status).toBe(200);
    expectError(await postFix(s, { findingId: f.id }), 409, 'finding.ignored');
    expect(lab.verifyCalls).toHaveLength(0);
    expect((await call(me(s), { method: 'DELETE', path: '/api/ignore', json: body })).status).toBe(200);
    expect((await postFix(s, { findingId: f.id })).status).toBe(202);
  });

  it('F-40 no graph yet (the analysis failed): 409 not.ready', async () => {
    const lab = fixLab();
    const s = await start({
      trust: true,
      deps: { ...lab.deps, analyze: (() => Promise.reject(new AtlasError('folder.unreadable'))) as any },
    });
    expectError(await postFix(s, { findingId: 'x' }), 409, 'not.ready');
  });

  it('F-40 order: job.busy is judged before the finding checks (a busy server says job.busy even for an unknown finding)', async () => {
    const lab = fixLab();
    lab.holdVerify = deferred<void>();
    const { s, f } = await trusted(lab);
    const r = await postFix(s, { findingId: f.id });
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'verify called');
    expectError(await postFix(s, { findingId: 'no-such-finding' }), 409, 'job.busy');
    lab.holdVerify.resolve();
    await waitJob(me(s), json(r).jobId, finished, 'done');
  });
});

describe('F2 strict request bodies: a client can never send a path, a patch or text', () => {
  const evil = ['file', 'path', 'rootDir', 'patch', 'diff', 'newText', 'baseSha256', 'text', 'branch', 'command', '__proto__', 'constructor'];
  it('F2 POST /api/fix: every extra key is 400 body.invalid; wrong types too; the seam never runs and no job starts', async () => {
    const { s, l, f } = await trusted();
    for (const k of evil) {
      const raw = k === '__proto__' ? `{"findingId":${JSON.stringify(f.id)},"__proto__":{"x":1}}` : JSON.stringify({ findingId: f.id, [k]: '../../etc/passwd' });
      expectError(await call(me(s), { method: 'POST', path: '/api/fix', body: raw }), 400, 'body.invalid');
    }
    for (const bad of [{}, { findingId: '' }, { findingId: 1 }, { findingId: null }, { findingId: ['a'] }, { findingId: 'x'.repeat(513) }, { findingId: f.id, candidateId: 7 }, { findingId: f.id, candidateId: '' }, [], 'x', 7, null]) {
      expectError(await postFix(s, bad), 400, 'body.invalid');
    }
    expect(l.verifyCalls).toHaveLength(0);
    expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
  });

  it('F2 POST /api/apply: only { attemptId }; every extra key is 400; wrong types too; the seam never runs', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    for (const k of evil) {
      const raw = k === '__proto__' ? `{"attemptId":${JSON.stringify(a.id)},"__proto__":{"x":1}}` : JSON.stringify({ attemptId: a.id, [k]: '../x' });
      expectError(await call(me(s), { method: 'POST', path: '/api/apply', body: raw }), 400, 'body.invalid');
    }
    for (const bad of [{}, { attemptId: '' }, { attemptId: 1 }, { attemptId: null }, { attemptId: 'x'.repeat(65) }, { attemptId: ['a'] }, [], 'x', null]) {
      expectError(await postApply(s, bad), 400, 'body.invalid');
    }
    expect(l.applyCalls).toHaveLength(0);
  });

  it('F2 body limits as everywhere: 415 for a wrong type, 400 for bad JSON, 413 for a huge body (all three routes that take a body)', async () => {
    const { s } = await trusted();
    for (const path of ['/api/fix', '/api/apply']) {
      expectError(await call(me(s), { method: 'POST', path, body: '{"findingId":"a"}', headers: { 'Content-Type': 'text/plain' } }), 415, 'body.type');
      expectError(await call(me(s), { method: 'POST', path, body: '{nope' }), 400, 'body.invalid');
      expectError(await call(me(s), { method: 'POST', path, body: JSON.stringify({ findingId: 'a'.repeat(70_000) }) }), 413, 'body.tooLarge');
    }
  });
});

describe('E90 SSE steps and heartbeat', () => {
  it('E90 a fix job streams job events of kind `fix` with the steps copy, baseline, patch, tests, record, compare in this order, then done; frames keep their strict shape', async () => {
    const { s, f } = await trusted();
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    const { jobId } = await runFix(s, f.id);
    await c.waitForEvent((e) => e.event === 'job' && parseData(e).jobId === jobId && parseData(e).status === 'done', 'done frame');
    const evs = c.events.filter((e) => e.event === 'job').map(parseData).filter((d) => d.jobId === jobId);
    for (const d of evs) {
      expect(Object.keys(d).sort()).toEqual(['jobId', 'kind', 'status', 'step']);
      expect(d.kind).toBe('fix');
    }
    const steps: string[] = [];
    for (const d of evs) if (d.step && steps[steps.length - 1] !== d.step) steps.push(d.step);
    expect(steps).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
    expect(evs[0].status).toBe('queued');
    expect(evs[evs.length - 1]).toMatchObject({ status: 'done' });
    expect(c.raw()).not.toContain(NEWTEXT.slice(0, 20));
    expect(c.raw()).not.toContain(BASE_SHA);
  });

  it('E90 heartbeat is unchanged during a fix job: { t } from the injected clock every 10 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const lab = fixLab();
    lab.holdVerify = deferred<void>();
    let clock = 1_700_000_000_000;
    const s = await start({ trust: true, now: () => clock, deps: lab.deps });
    const f = await recordAndFind(s);
    const c: SseClient = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    const r = await postFix(s, { findingId: f.id });
    expect(r.status).toBe(202);
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'verify called');
    await vi.advanceTimersByTimeAsync(10_000);
    const beat = await c.waitForEvent((e) => e.event === 'heartbeat', 'heartbeat during the fix job');
    expect(parseData(beat)).toEqual({ t: 1_700_000_000_000 });
    clock += 1;
    lab.holdVerify.resolve();
    await waitFor(async () => ((await getJob(me(s), json(r).jobId)).status === 'done' ? true : undefined), 'done');
    await stop(s.srv);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('E205 cancel', () => {
  it('E205 cancel aborts the signal the seam got, ends `cancelled`, keeps the attempts made before, a new job can start at once', async () => {
    const lab = fixLab();
    lab.plan = [(o) => fakeOutput(o, { result: 'held' })];
    // first candidate returns at once (held); the second waits for the abort
    // A-M4.4-26 (round 9): the wrapper must be in `lab.deps` BEFORE `start()`: the server copies the deps at start, a later replacement is never seen
    const orig = (lab.deps as any).verifyCandidate;
    let n = 0;
    (lab.deps as any).verifyCandidate = ((o: any, v: any) => {
      n++;
      if (n === 2) lab.holdVerify = deferred<void>();
      return orig(o, v);
    }) as any;
    const { s, f } = await trusted(lab);
    const r = await postFix(s, { findingId: f.id });
    const id = json(r).jobId as string;
    await waitFor(() => (lab.verifyCalls.length >= 2 ? true : undefined), 'second candidate running');
    const sig = lab.verifyCalls[1]!.opts.signal as AbortSignal;
    expect(sig.aborted).toBe(false);
    const c = await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` });
    expect(c.status).toBe(202);
    const job = await waitJob(me(s), id, finished, 'cancelled');
    expect(job.status).toBe('cancelled');
    expect(sig.aborted).toBe(true);
    const a = await attemptsOf(s);
    expect(a).toHaveLength(1); // the aborted candidate left no attempt
    expect(a[0].result).toBe('held');
    lab.holdVerify = undefined;
    expect((await postFix(s, { findingId: f.id })).status).toBe(202);
  });
});

describe('E215 GET /api/fixes: the session list', () => {
  it('E215 empty at the start; method other than GET is 405; the body validates as { apiVersion, fixes: [] }', async () => {
    const s = await start({ trust: true, deps: fixLab().deps });
    const r = await getFixes(s);
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ apiVersion: 1, fixes: [] });
    expectSecurityHeaders(r);
    expectError(await call(me(s), { method: 'POST', path: '/api/fixes', json: {} }), 405, 'method.invalid');
    expectError(await call(me(s), { method: 'DELETE', path: '/api/fixes' }), 405, 'method.invalid');
  });

  it('E215 at most 50 attempts, newest first; an evicted attempt is gone for Apply (404 attempt.unknown)', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    const ids: string[] = [];
    for (let i = 0; i < 53; i++) {
      await runFix(s, f.id, 'guard-status');
      ids.push((await attemptsOf(s))[0].id);
    }
    const a = await attemptsOf(s);
    expect(a).toHaveLength(50);
    expect(a.map((x) => x.id)).toEqual(ids.slice(3).reverse());
    expectError(await postApply(s, { attemptId: ids[0] }), 404, 'attempt.unknown');
    expect(lab.applyCalls).toHaveLength(0);
    expect((await postApply(s, { attemptId: ids[52] })).status).toBe(200);
  }, 60_000);

  it('F3/E214 newText and baseSha256 are NEVER in any response, SSE frame or log line (fixes, job info, session, findings, errors, apply result)', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => {
      written.push(String(c));
      return true;
    }) as any);
    try {
      const { s, f } = await trusted();
      const sse = await openSse(me(s));
      const { jobId } = await runFix(s, f.id);
      const [a] = await attemptsOf(s);
      const seen: Resp[] = [
        await getFixes(s),
        await call(me(s), { path: `/api/jobs/${jobId}` }),
        await call(me(s), { path: '/api/session' }),
        await call(me(s), { path: '/api/findings' }),
        await postApply(s, { attemptId: a.id }),
        await postApply(s, { attemptId: a.id }), // apply.done
        await postApply(s, { attemptId: 'nope' }),
      ];
      for (const r of seen) {
        expect(r.body).not.toContain('SECRET_NEWTEXT_MARKER');
        expect(r.body).not.toContain(BASE_SHA);
        expect(r.body).not.toMatch(/newText|baseSha256/);
        expect(r.rawHead).not.toContain(BASE_SHA);
      }
      expect(sse.raw()).not.toMatch(/SECRET_NEWTEXT_MARKER|newText|baseSha256/);
      expect(sse.raw()).not.toContain(BASE_SHA);
      const log = written.join('');
      expect(log).not.toMatch(/SECRET_NEWTEXT_MARKER|newText|baseSha256/);
      expect(log).not.toContain(BASE_SHA);
      expect(log).not.toContain(s.token);
    } finally {
      spy.mockRestore();
    }
  });

  it('E214 the token is in no argument of any fixer seam (verifyCandidate options + deps, applyAttempt options)', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    await postApply(s, { attemptId: a.id });
    const flat = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'function' ? '[fn]' : x));
    for (const c of l.verifyCalls) {
      expect(flat(c.opts)).not.toContain(s.token);
      expect(flat(c.vdeps)).not.toContain(s.token);
    }
    expect(l.applyCalls).toHaveLength(1);
    expect(flat(l.applyCalls[0])).not.toContain(s.token);
    expect(JSON.stringify(process.env)).not.toContain(s.token);
  });
});

describe('E208-E210 POST /api/apply', () => {
  it('happy-path: 200 { apiVersion, branch, commit, identity }; the seam got the server-held text and hash, the finding file and rule, the project root', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    const r = await postApply(s, { attemptId: a.id });
    expect(r.status).toBe(200);
    expect(json(r)).toEqual({ apiVersion: 1, branch: BRANCH, commit: COMMIT, identity: 'user' });
    expectSecurityHeaders(r);
    expect(l.applyCalls).toHaveLength(1);
    expect(l.applyCalls[0]).toEqual({ rootAbs: s.root, file: f.file, newText: NEWTEXT, baseSha256: BASE_SHA, candidateId: 'guard-status', ruleId: 'no-json-on-204' });
  });

  it('F-41 identity `fallback` is passed through', async () => {
    const { s, l, f } = await trusted();
    l.applyResult = { branch: 'atlas/fix-2', commit: COMMIT, identity: 'fallback' };
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    expect(json(await postApply(s, { attemptId: a.id }))).toEqual({ apiVersion: 1, branch: 'atlas/fix-2', commit: COMMIT, identity: 'fallback' });
  });

  it('F-42 unknown attempt id: 404 attempt.unknown, no seam; a HELD attempt: 409 attempt.notVerified, no seam', async () => {
    const lab = fixLab();
    lab.plan = [(o) => fakeOutput(o, { result: 'held' }), (o) => fakeOutput(o, { result: 'held' })];
    const { s, f } = await trusted(lab);
    expectError(await postApply(s, { attemptId: 'fix-nope' }), 404, 'attempt.unknown');
    await runFix(s, f.id);
    const a = await attemptsOf(s);
    for (const x of a) expectError(await postApply(s, { attemptId: x.id }), 409, 'attempt.notVerified');
    expect(lab.applyCalls).toHaveLength(0);
  });

  it('E209 no job running: Apply during a running fix or record job is 409 job.busy, seam not called; afterwards it works', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    lab.holdVerify = deferred<void>();
    const r = await postFix(s, { findingId: f.id });
    await waitFor(() => (lab.verifyCalls.length > 1 ? true : undefined), 'second verify running');
    expectError(await postApply(s, { attemptId: a.id }), 409, 'job.busy');
    expect(lab.applyCalls).toHaveLength(0);
    lab.holdVerify.resolve();
    await waitJob(me(s), json(r).jobId, finished, 'done');
    expect((await postApply(s, { attemptId: a.id })).status).toBe(200);
  });

  it('E210 one apply at a time: a second Apply (same or other attempt) while one runs is 409 job.busy, a fix is job.busy too; the first still succeeds', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    lab.holdApply = deferred<void>();
    const first = postApply(s, { attemptId: a.id });
    await waitFor(() => (lab.applyCalls.length > 0 ? true : undefined), 'apply running');
    expectError(await postApply(s, { attemptId: a.id }), 409, 'job.busy');
    expectError(await postFix(s, { findingId: f.id }), 409, 'job.busy');
    expectError(await postJob(me(s), 'test'), 409, 'job.busy');
    expect(lab.applyCalls).toHaveLength(1);
    lab.holdApply.resolve();
    const r = await first;
    expect(r.status).toBe(200);
    lab.holdApply = undefined;
    expect((await postJob(me(s), 'test')).status).toBe(202); // the lock is released
  });

  it('F-43/F7 a second Apply of an attempt that worked is 409 apply.done with the branch as the only arg; the seam is not called again', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    expect((await postApply(s, { attemptId: a.id })).status).toBe(200);
    const r = await postApply(s, { attemptId: a.id });
    expectError(r, 409, 'apply.done');
    expect(json(r).error.args).toEqual([BRANCH]);
    expect(l.applyCalls).toHaveLength(1);
  });

  for (const code of APPLY_CODES) {
    it(`E209 ${code} thrown by the library is 409 { error: { code: "${code}", args } } and nothing else; the attempt stays usable (a later success works)`, async () => {
      const { s, l, f } = await trusted();
      await runFix(s, f.id);
      const [a] = await attemptsOf(s);
      l.applyError = code === 'apply.done' ? new AtlasError(code, 'apply refused', [BRANCH]) : new AtlasError(code, 'apply refused /secret/stderr text');
      const r = await postApply(s, { attemptId: a.id });
      expectError(r, 409, code);
      expect(json(r).error.args).toEqual(code === 'apply.done' ? [BRANCH] : []);
      expect(r.body).not.toContain('secret');
      expect(r.body).not.toContain('apply refused');
      if (code !== 'apply.done') {
        expect((await postApply(s, { attemptId: a.id })).status).toBe(200);
        expect(l.applyCalls).toHaveLength(2);
      }
    });
  }

  it('F-44 hostile args never get out: a path or long text in apply.done args is dropped; a non-apply AtlasError becomes 409 apply.git (code only); any other throw is 500 server.error with no message', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    l.applyError = new AtlasError('apply.done', 'x', [s.root + '/evil', 'x'.repeat(2000)]);
    const r1 = await postApply(s, { attemptId: a.id });
    expectError(r1, 409, 'apply.done');
    expect(r1.body).not.toContain(s.root);
    expect(r1.body).not.toContain('xxxxxxxxxx');
    l.applyError = new AtlasError('folder.notFound', 'no such /secret/dir');
    const r2 = await postApply(s, { attemptId: a.id });
    expectError(r2, 409, 'apply.git');
    expect(json(r2).error.args).toEqual([]);
    l.applyError = new Error('EACCES /secret/dir/file');
    const r3 = await postApply(s, { attemptId: a.id });
    expectError(r3, 500, 'server.error');
    expect(r3.body).not.toContain('secret');
  });

  it('E208 the attempt from before a re-verification is not mixed up: Apply uses the text of THAT attempt (two attempts, two different texts)', async () => {
    const lab = fixLab();
    lab.plan = [
      (o) => ({ ...fakeOutput(o, { result: 'verified' }), newText: 'TEXT-ONE\n', baseSha256: '11'.repeat(32) }),
      (o) => ({ ...fakeOutput(o, { result: 'verified' }), newText: 'TEXT-TWO\n', baseSha256: '22'.repeat(32) }),
    ];
    const { s, l, f } = await trusted(lab);
    await runFix(s, f.id);
    await runFix(s, f.id);
    const a = await attemptsOf(s); // newest first
    await postApply(s, { attemptId: a[0].id });
    await postApply(s, { attemptId: a[1].id });
    expect(l.applyCalls.map((c: any) => [c.newText, c.baseSha256])).toEqual([['TEXT-TWO\n', '22'.repeat(32)], ['TEXT-ONE\n', '11'.repeat(32)]]);
  });
});

describe('E4 order and auth of the three new routes (Host, method, Origin, token)', () => {
  const routes: [string, string][] = [['POST', '/api/fix'], ['GET', '/api/fixes'], ['POST', '/api/apply']];
  for (const [method, path] of routes) {
    it(`${method} ${path}: no token 401, wrong token 401, wrong Host 421 first, bad Origin 403, OPTIONS 403; no CORS header anywhere`, async () => {
      const s = await start({ trust: true, deps: fixLab().deps });
      const j = method === 'POST' ? { json: { findingId: 'a', attemptId: 'a' } } : {};
      expectError(await call(me(s), { method, path, token: null, ...j }), 401, 'auth.required');
      expectError(await call(me(s), { method, path, token: 'x'.repeat(43), ...j }), 401, 'auth.required');
      expectError(await call(me(s), { method, path, host: 'evil.example', token: null, ...j }), 421, 'host.invalid');
      expectError(await call(me(s), { method, path, origin: 'http://evil.example', token: null, ...j }), 403, 'origin.invalid'); // Origin before token
      expectError(await call(me(s), { method: 'OPTIONS', path }), 403, 'origin.invalid');
      if (method === 'POST') expectError(await call(me(s), { method, path, origin: null, ...j }), 403, 'origin.invalid');
    });
  }
  it('the wrong method is 405 on the new routes (token present): GET /api/fix, GET /api/apply, PUT, DELETE', async () => {
    const s = await start({ trust: true, deps: fixLab().deps });
    for (const [m, p] of [['GET', '/api/fix'], ['GET', '/api/apply'], ['DELETE', '/api/fix'], ['DELETE', '/api/apply'], ['PUT', '/api/fix'], ['PATCH', '/api/apply']]) {
      expectError(await call(me(s), { method: m, path: p, ...(m === 'GET' ? {} : { json: {} }) }), 405, 'method.invalid');
    }
  });
  it('a bad token is judged BEFORE the body: an invalid body without a token is 401, not 400', async () => {
    const s = await start({ trust: true, deps: fixLab().deps });
    expectError(await call(me(s), { method: 'POST', path: '/api/fix', token: null, body: '{nope' }), 401, 'auth.required');
    expectError(await call(me(s), { method: 'POST', path: '/api/apply', token: null, body: '{nope' }), 401, 'auth.required');
  });
});
