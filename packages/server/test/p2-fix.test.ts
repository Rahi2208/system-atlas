/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2 (hostile + mutant pass): POST /api/fix, GET /api/fixes, POST /api/apply and the fix job under attack, with the fake fixer seams.
// Spec ids: A-M4.4-18/19 (F-37..F-54), E88, E205..E210, E214, E215, F2, F3. `P2-n` = pass-2 finding. Tests only; production code is not touched.
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import {
  call,
  canaries,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectClean,
  expectError,
  finished,
  json,
  openSse,
  rawRequest,
  buildRequest,
  start,
  stop,
  waitFor,
  waitJob,
} from './helpers.ts';
import type { Started } from './helpers.ts';
import { BASE_SHA, NEWTEXT, attemptsOf, fakeOutput, fixLab, getFixes, me, postApply, postFix, recordAndFind, runFix } from './fix-helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();
afterEach(() => {
  vi.restoreAllMocks();
});

const trusted = async (lab = fixLab(), extra: Record<string, unknown> = {}): Promise<{ s: Started; l: ReturnType<typeof fixLab>; f: any }> => {
  const s = await start({ trust: true, deps: lab.deps, ...extra });
  const f = await recordAndFind(s);
  return { s, l: lab, f };
};
const raw = (s: Started, path: string, body: string | Buffer, headers: Record<string, string | null> = {}): Promise<any> => call(me(s), { method: 'POST', path, body, headers });
const FIXED_BAD_STATUS = new Set([200, 202, 400, 401, 403, 404, 405, 409, 413, 415, 421]);

describe('F2/E88 hostile ids and odd bodies never reach a seam, never give a 500', () => {
  it('F2 findingId that is a prototype name, a path, markup or a NUL is just an unknown finding (404), never a 500; no seam runs', async () => {
    const { s, l } = await trusted();
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '../../etc/passwd', '<script>alert(1)</script>', 'a\u0000b', 'x'.repeat(512), '‮⁦bidi', "' OR 1=1 --", '%00', '${7*7}', 'no-json-on-204:client/src/api.js:18 ']) {
      expectError(await postFix(s, { findingId: id }), 404, 'finding.unknown');
    }
    expect(l.verifyCalls).toHaveLength(0);
  });

  it('F2 attemptId that is a prototype name, a path or markup is `attempt.unknown` (404), never a 500, never an Apply', async () => {
    const { s, l, f } = await trusted();
    await runFix(s, f.id);
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'length', '0', '../../x', 'fix-', 'x'.repeat(64), '<b>', 'a\u0000b']) {
      expectError(await postApply(s, { attemptId: id }), 404, 'attempt.unknown');
    }
    expect(l.applyCalls).toHaveLength(0);
  });

  it('F2 odd JSON bodies: null, array, string, number, bool, BOM, duplicate keys, a `__proto__` key, 30 000-deep nesting, lone surrogates: 400 (or 404 for a valid one), the server stays up', async () => {
    const { s, l, f } = await trusted();
    for (const body of ['null', '[]', '"x"', '123', 'true', '﻿{"findingId":"x"}', '{"findingId":1}', '{"findingId":null}', '{"findingId":["a"]}', '{"findingId":{"a":1}}', '{"findingId":"a","__proto__":{"x":1}}', '{"__proto__":{"findingId":"a"}}', '{"constructor":{"prototype":{"findingId":"a"}}}', `${'['.repeat(30_000)}${']'.repeat(30_000)}`, '{"findingId":"\ud800"}', '{', '', ' ', '{"findingId":"a"} trailing', '{"findingId":"a"}{"findingId":"b"}']) {
      const r = await raw(s, '/api/fix', body);
      expect([400, 404, 415], `${body.slice(0, 40)} -> ${r.status} ${r.body}`).toContain(r.status);
      expect(r.status).not.toBe(500);
    }
    // duplicate keys: the LAST wins (JSON.parse), so this is judged like an unknown id, not like the first one
    expectError(await raw(s, '/api/fix', `{"findingId":${JSON.stringify(f.id)},"findingId":"nope"}`), 404, 'finding.unknown');
    for (const body of ['null', '[]', '{"attemptId":"__proto__","x":1}', '{"attemptId":5}', '{"attemptId":"a","__proto__":{}}']) expectError(await raw(s, '/api/apply', body), 400, 'body.invalid');
    expect(l.verifyCalls).toHaveLength(0);
    expect(l.applyCalls).toHaveLength(0);
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
  });

  it('F2 a body over the limit is 413 on all three routes, also WITHOUT a Content-Length (chunked), and the server answers the next request', async () => {
    const { s } = await trusted();
    const big = Buffer.alloc(200 * 1024, 0x61);
    for (const path of ['/api/fix', '/api/apply', '/api/jobs']) {
      const r = await call(me(s), { method: 'POST', path, body: big, headers: { 'Content-Length': String(big.length) } });
      expect([413, 400], `${path} ${r.status}`).toContain(r.status);
      expect(r.status).toBe(413);
    }
    const chunked = await rawRequest(
      s.srv.port,
      [
        buildRequest(me(s), { method: 'POST', path: '/api/fix', headers: { 'Transfer-Encoding': 'chunked', 'Content-Length': null }, body: '' }).toString('latin1') + `${big.length.toString(16)}\r\n`,
        big,
        '\r\n0\r\n\r\n',
      ],
      {},
    ).catch(() => undefined);
    if (chunked) expect([0, 400, 413], 'chunked over the limit: refused, or the connection is closed').toContain(chunked.status);
    expect((await call(me(s), { path: '/api/fixes' })).status).toBe(200);
  });

  it('F2 a wrong Content-Type is 415 and the JSON is never parsed (also form and multipart)', async () => {
    const { s, l } = await trusted();
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', 'text/json']) {
      const r = await raw(s, '/api/fix', '{"findingId":"a"}', { 'Content-Type': ct });
      expect([415, 400], ct).toContain(r.status);
    }
    expect(l.verifyCalls).toHaveLength(0);
  });
});

/**
 * u17 (T6, Windows): the server takes at most 64 connections at once (spec "Limits", `server.maxConnections`); a 65th is closed without an
 * answer. 100 connections opened at the same moment break that limit on a fast machine (Windows: 32 got no answer). So the requests go out
 * at most `n` at a time, every one of them while the first job is still held.
 */
async function inBatches<T>(count: number, n: number, send: () => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < count; i += n) out.push(...(await Promise.all(Array.from({ length: Math.min(n, count - i) }, send))));
  return out;
}

/** how many answers of each status (0 = closed without an answer), for the failure message */
const tally = (rs: { status: number }[]): string => JSON.stringify(rs.reduce<Record<string, number>>((o, r) => ({ ...o, [r.status]: (o[r.status] ?? 0) + 1 }), {}));

describe('E206/E210 100 rapid requests', () => {
  it('E206 100 rapid POST /api/fix (50 at a time) while the first one runs: exactly ONE job (202), 99 times job.busy, that one job tried at most 2 candidates, and a new fix works afterwards', async () => {
    const lab = fixLab();
    lab.holdVerify = deferred<void>();
    const { s, f } = await trusted(lab);
    const rs = await inBatches(100, 50, () => postFix(s, { findingId: f.id }));
    const ok = rs.filter((r) => r.status === 202);
    const busy = rs.filter((r) => r.status === 409);
    expect(ok.length, tally(rs)).toBe(1);
    expect(busy.length, tally(rs)).toBe(99);
    for (const b of busy) expect(json(b).error.code).toBe('job.busy');
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'verify running');
    lab.holdVerify.resolve();
    await waitJob(me(s), json(ok[0]).jobId, finished, 'done');
    // 100 candidates tried by this ONE job at most (2 candidates)
    expect(lab.verifyCalls.length).toBeLessThanOrEqual(2);
    lab.holdVerify = undefined;
    expect((await postFix(s, { findingId: f.id })).status).toBe(202);
  });

  it('E210 100 rapid Apply (50 at a time) of the SAME verified attempt: the library is called ONCE, the rest are job.busy or apply.done, the lock is free at the end', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    lab.holdApply = deferred<void>();
    const first = postApply(s, { attemptId: a.id });
    await waitFor(() => (lab.applyCalls.length > 0 ? true : undefined), 'apply running');
    const rest = await inBatches(99, 50, () => postApply(s, { attemptId: a.id }));
    expect(rest.filter((r) => r.status === 409).length, tally(rest)).toBe(99);
    for (const r of rest) expectError(r, 409, 'job.busy');
    lab.holdApply.resolve();
    expect((await first).status).toBe(200);
    expect(lab.applyCalls).toHaveLength(1);
    const after = await Promise.all(Array.from({ length: 20 }, () => postApply(s, { attemptId: a.id })));
    for (const r of after) expectError(r, 409, 'apply.done');
    expect(lab.applyCalls).toHaveLength(1);
    expect((await postFix(s, { findingId: f.id })).status).toBe(202); // the Apply lock is released
  });

  it('E210 100 mixed fix/apply/fixes/jobs requests in one burst: every answer is a known status, no 500, the server is idle and healthy afterwards', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    const reqs: Promise<any>[] = [];
    for (let i = 0; i < 100; i++) {
      const k = i % 5;
      reqs.push(k === 0 ? postFix(s, { findingId: f.id }) : k === 1 ? postApply(s, { attemptId: a.id }) : k === 2 ? getFixes(s) : k === 3 ? call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'test' } }) : postFix(s, { findingId: 'nope' }));
    }
    const rs = await Promise.all(reqs);
    for (const r of rs) expect(FIXED_BAD_STATUS.has(r.status), `${r.status} ${r.body}`).toBe(true);
    await waitFor(async () => (json(await call(me(s), { path: '/api/session' })).jobs.running === null ? true : undefined), 'idle');
    expect((await attemptsOf(s)).length).toBeLessThanOrEqual(50);
    expect(lab.applyCalls.length).toBeLessThanOrEqual(1);
  });
});

describe('E205 cancel in EACH step (fake seams): the signal aborts, the job ends `cancelled`, no attempt from the cancelled candidate, the lock is free', () => {
  for (const step of ['copy', 'baseline', 'patch', 'tests', 'record', 'compare']) {
    it(`E205 cancel while the fixer is in the "${step}" step`, async () => {
      const lab = fixLab();
      const seen: string[] = [];
      let signal: AbortSignal | undefined;
      (lab.deps as any).verifyCandidate = (async (o: any) => {
        signal = o.signal;
        for (const st of ['copy', 'baseline', 'patch', 'tests', 'record', 'compare']) {
          o.onStep?.(st);
          seen.push(st);
          if (st === step) await new Promise<void>((_ok, bad) => o.signal.addEventListener('abort', () => bad(new AtlasError('aborted')), { once: true }));
        }
        return fakeOutput(o);
      }) as any;
      const { s, f } = await trusted(lab);
      const r = await postFix(s, { findingId: f.id });
      const id = json(r).jobId as string;
      await waitFor(async () => (json(await call(me(s), { path: `/api/jobs/${id}` })).step === step ? true : undefined), `job in ${step}`);
      expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` })).status).toBe(202);
      const job = await waitJob(me(s), id, finished, 'cancelled');
      expect(job.status).toBe('cancelled');
      expect(job.error).toBeUndefined();
      expect(signal?.aborted).toBe(true);
      expect(await attemptsOf(s)).toHaveLength(0);
      expectError(await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` }), 409, 'job.finished');
      expect(json(await call(me(s), { path: '/api/session' })).jobs.running).toBeNull();
    });
  }

  it('E205 a verify that IGNORES the abort and returns a verified attempt after the cancel: the attempt is thrown away (nothing stored), the job is `cancelled`', async () => {
    const lab = fixLab();
    const gate = deferred<void>();
    (lab.deps as any).verifyCandidate = (async (o: any) => {
      o.onStep?.('tests');
      await gate.promise;
      return fakeOutput(o);
    }) as any;
    const { s, f } = await trusted(lab);
    const id = json(await postFix(s, { findingId: f.id })).jobId as string;
    await waitFor(async () => (json(await call(me(s), { path: `/api/jobs/${id}` })).step === 'tests' ? true : undefined), 'tests');
    await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` });
    gate.resolve();
    const job = await waitJob(me(s), id, finished, 'cancelled');
    expect(job.status).toBe('cancelled');
    expect(await attemptsOf(s)).toHaveLength(0);
  });

  it('E205 server shutdown in the middle of a fix job aborts the signal and close() returns (no hang, no timer left)', async () => {
    const lab = fixLab();
    lab.holdVerify = deferred<void>();
    const { s, f } = await trusted(lab);
    await postFix(s, { findingId: f.id });
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'verify running');
    const sig = lab.verifyCalls[0]!.opts.signal as AbortSignal;
    const t0 = Date.now();
    await stop(s.srv);
    expect(sig.aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(8000);
  });
});

describe('E208/F7 Apply against changed state (fake library, the server rules only)', () => {
  it('E208 an attempt created for a finding that the user later set to "Bukan bug" (ignored): Apply still works for the attempt (it is the user\'s verified patch), a NEW fix of that finding is `finding.ignored`', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    const ig = await call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: f.rule, file: f.file, line: f.line } });
    expect(ig.status, ig.body).toBe(200);
    expectError(await postFix(s, { findingId: f.id }), 409, 'finding.ignored');
    expect((await attemptsOf(s)).map((x: any) => x.id)).toContain(a.id); // the list keeps it
    const r = await postApply(s, { attemptId: a.id });
    expect(r.status, r.body).toBe(200);
    expect(lab.applyCalls).toHaveLength(1);
  });

  it('E215 a session restart loses the attempts without a crash: the new server lists none, an old attempt id is `attempt.unknown`, no seam is called', async () => {
    const lab = fixLab();
    const first = await trusted(lab);
    await runFix(first.s, first.f.id);
    const [a] = await attemptsOf(first.s);
    const root = first.s.root;
    await stop(first.s.srv);
    const lab2 = fixLab();
    const s2 = await start({ trust: true, rootDir: root, deps: lab2.deps });
    expect(await attemptsOf(s2)).toEqual([]);
    expectError(await postApply(s2, { attemptId: a.id }), 404, 'attempt.unknown');
    expect(lab2.applyCalls).toHaveLength(0);
    expect((await call(me(s2), { path: '/api/session' })).status).toBe(200);
  });

  it('E209 Apply while the SAME server runs a fix job: job.busy; once it ended Apply works and a cancelled job id cannot cancel the Apply', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    const { jobId } = await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    lab.holdVerify = deferred<void>();
    const running = json(await postFix(s, { findingId: f.id })).jobId as string;
    await waitFor(() => (lab.verifyCalls.length > 1 ? true : undefined), 'second fix running');
    expectError(await postApply(s, { attemptId: a.id }), 409, 'job.busy');
    lab.holdVerify.resolve();
    await waitJob(me(s), running, finished, 'done');
    lab.holdApply = deferred<void>();
    const ap = postApply(s, { attemptId: a.id });
    await waitFor(() => (lab.applyCalls.length > 0 ? true : undefined), 'apply running');
    expectError(await call(me(s), { method: 'POST', path: `/api/jobs/${jobId}/cancel` }), 409, 'job.finished'); // nothing to cancel
    lab.holdApply.resolve();
    expect((await ap).status).toBe(200);
  });

  it('F-44 an apply library error with the token, a path and 5000 characters in its args never shows them; apply.done keeps only a branch that matches the rule', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    for (const args of [[s.token], [s.root], ['x'.repeat(5000)], ['atlas/fix-51'], ['atlas/fix-1; rm -rf ~'], ['atlas/fix-1\n'], ['../atlas/fix-1'], [{ branch: 'atlas/fix-1' }], [null], [['atlas/fix-1']], ['atlas/fix-0']]) {
      lab.applyError = new AtlasError('apply.done', 'x', args as any);
      const r = await postApply(s, { attemptId: a.id });
      expect(r.status).toBe(409);
      expect(json(r).error.code).toBe('apply.done');
      expect(json(r).error.args).toEqual([]);
      expect(r.body).not.toContain(s.token);
      expect(r.body).not.toContain(s.root);
    }
    lab.applyError = new AtlasError('apply.done', 'x', ['atlas/fix-7', 'atlas/fix-8']);
    expect(json(await postApply(s, { attemptId: a.id })).error.args).toEqual(['atlas/fix-7']);
    for (const code of ['apply.__proto__', 'apply.', 'apply', 'aborted', 'folder.notFound', 'trust.required', 'job.busy', 'server.error']) {
      lab.applyError = new AtlasError(code as any, 'x', [s.root]);
      const r = await postApply(s, { attemptId: a.id });
      expect(r.status, code).toBe(409);
      expect(json(r).error.code, code).toBe('apply.git');
      expect(json(r).error.args).toEqual([]);
    }
  });
});

describe('E214/F3 canaries: the newText canary, the token and absolute machine paths are in NO response, stream or log line', () => {
  it('E214 a mixed run (fix, held attempt, hostile reasons, apply ok, apply.done, errors) leaves no canary in any response, in the SSE stream or on stderr/stdout', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => (written.push(String(c)), true)) as any);
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: any) => (written.push(String(c)), true)) as any);
    const lab = fixLab();
    lab.plan = [
      (o) => fakeOutput(o, { result: 'held', heldBecause: ['tests.broke:client/test/api.test.js::deleteMessage', 'recording.newError:request:DELETE /api/messages/:id', 'finding.remains'] }),
      (o) => fakeOutput(o),
      () => Promise.reject(new Error(`ENOENT: ${join(homedir(), 'secret')} ${NEWTEXT} ${BASE_SHA}`)),
    ];
    const { s, f } = await trusted(lab);
    const sse = await openSse(me(s));
    const seen: string[] = [];
    const note = (r: any): void => void seen.push(`${r.rawHead}\n${r.body}`);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    note(await getFixes(s));
    note(await postApply(s, { attemptId: a.id }));
    note(await postApply(s, { attemptId: a.id }));
    note(await postApply(s, { attemptId: 'nope' }));
    note(await postFix(s, { findingId: 'nope' }));
    note(await call(me(s), { method: 'POST', path: '/api/fix', body: 'not json', headers: { 'Content-Type': 'application/json' } }));
    const failed = await runFix(s, f.id); // third verify call throws a plain Error with the canaries inside
    note(await call(me(s), { path: `/api/jobs/${failed.jobId}` }));
    note(await call(me(s), { path: '/api/session' }));
    note(await call(me(s), { path: '/api/findings' }));
    const c = canaries(s.root, s.token, [NEWTEXT.trim(), 'SECRET_NEWTEXT_MARKER', BASE_SHA, tmpdir()]);
    for (const [i, t] of seen.entries()) expectClean(t, { strings: c.strings, patterns: c.patterns.filter((p) => String(p) !== String(/Error: /)) }, `response ${i}`);
    expectClean(sse.raw(), { strings: c.strings, patterns: [] }, 'sse');
    const log = written.join('');
    for (const x of [NEWTEXT.trim(), 'SECRET_NEWTEXT_MARKER', BASE_SHA, s.token, s.root, homedir()]) expect(log.includes(x), `log contains ${x.slice(0, 12)}`).toBe(false);
    sse.close();
  });

  it('E214 the diff lines of an attempt are returned as the library made them (text only, cut by the schema at 400): a line of 401 characters makes the whole list a 500 `response.invalid`, never a partial leak', async () => {
    const lab = fixLab();
    (lab.deps as any).verifyCandidate = (async (o: any) => fakeOutput(o, { diff: [{ kind: 'add', text: 'y'.repeat(401) }] })) as any;
    const { s, f } = await trusted(lab);
    const r = await postFix(s, { findingId: f.id });
    expect(r.status).toBe(202);
    await waitJob(me(s), json(r).jobId, finished, 'done');
    const list = await getFixes(s);
    // P3-obs (Low, not a P2 finding): the strict response check turns ONE oversized attempt into a 500 for the WHOLE list
    // (every other attempt and the Apply button vanish until the server restarts). The library cuts lines to 400, so this is only reachable
    // through a library bug, but the server has no per-attempt guard. Pinned as it is today:
    expect(list.status).toBe(500);
    expect(json(list).error.code).toBe('response.invalid');
  });
});

describe('mutation pass 2 killers (survivors S09 S22 S27 of the reduced pass)', () => {
  it('F-42 (S09) the order is trust, busy, THEN the attempt: while a job runs, an UNKNOWN attempt id is job.busy, not attempt.unknown', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    lab.holdVerify = deferred<void>();
    const running = json(await postFix(s, { findingId: f.id })).jobId as string;
    await waitFor(() => (lab.verifyCalls.length > 0 ? true : undefined), 'fix running');
    expectError(await postApply(s, { attemptId: 'fix-does-not-exist' }), 409, 'job.busy');
    lab.holdVerify.resolve();
    await waitJob(me(s), running, finished, 'done');
  });

  it('F-40 (S22) a finding that did not come from the recording (source code) is fix.needsRecording; no seam runs', async () => {
    const { findFindings } = await import('../../findings/src/index.ts');
    const lab = fixLab({
      findFindings: ((i: any) => {
        const r = findFindings(i);
        const rec = r.findings.find((x: any) => x.source === 'rec' && x.candidates.length > 0);
        return rec ? { ...r, findings: [...r.findings, { ...rec, id: 'code-lookalike', source: 'code' }] } : r;
      }) as any,
    });
    const { s } = await trusted(lab);
    const all = json(await call(me(s), { path: '/api/findings' })).findings as any[];
    const code = all.find((x) => x.id === 'code-lookalike');
    expect(code, 'the injected code finding is served').toBeTruthy();
    expectError(await postFix(s, { findingId: code.id }), 409, 'fix.needsRecording');
    expect(lab.verifyCalls).toHaveLength(0);
  });

  it('F-44 (S27) an apply.dirty error whose args look like a branch name never shows the args (only apply.done keeps a branch)', async () => {
    const lab = fixLab();
    const { s, f } = await trusted(lab);
    await runFix(s, f.id);
    const [a] = await attemptsOf(s);
    lab.applyError = new AtlasError('apply.dirty', 'apply.dirty', ['atlas/fix-1']);
    const r = await postApply(s, { attemptId: a.id });
    expectError(r, 409, 'apply.dirty');
    expect(json(r).error.args).toEqual([]);
  });
});
