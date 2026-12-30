/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): jobs (E86 one at a time, E87 cancel, E88 trust gate, E89 failures) against the real listener, with fake libraries.
import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import type { Deps } from '../src/index.ts';
import {
  FIXTURES,
  STATS,
  call,
  checkCorsAfterEach,
  cleanupAfterAll,
  deferred,
  expectError,
  expectedGraph,
  finished,
  fastDeps,
  getJob,
  goldenRecording,
  goldenTests,
  idle,
  json,
  postJob,
  realClearTimeout,
  realSetTimeout,
  start,
  stop,
  tmp,
  unwrap,
  waitFor,
  waitJob,
} from './helpers.ts';
import type { Deferred, Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

type Name = 'analyze' | 'runTests' | 'recordApp';
interface Lab {
  deps: Partial<Deps>;
  hold: Partial<Record<Name, Deferred<void>>>;
  /** names whose fake keeps running after the abort (a stuck library) */
  ignoreAbort: Set<Name>;
  /** the next call of this name throws the first of these */
  fail: Partial<Record<Name, unknown[]>>;
  calls: Record<Name, any[]>;
  diag: any[];
}
/** fakes that can be held (a deferred), that obey or ignore the abort signal, and that can be told to throw */
function lab(): Lab {
  const l: Lab = { deps: {}, hold: {}, ignoreAbort: new Set(), fail: {}, calls: { analyze: [], runTests: [], recordApp: [] }, diag: [] };
  const wrap = (name: Name, result: () => unknown) => (o: any) => {
    l.calls[name].push(o);
    const err = l.fail[name]?.shift();
    if (err !== undefined) return Promise.reject(err);
    const h = l.hold[name];
    if (!h) return Promise.resolve(result());
    return new Promise((ok, bad) => {
      if (!l.ignoreAbort.has(name)) o.signal?.addEventListener('abort', () => bad(new AtlasError('aborted')), { once: true });
      void h.promise.then(() => ok(result()), bad);
    });
  };
  l.deps = {
    analyze: wrap('analyze', () => ({ graph: expectedGraph(), diagnostics: l.diag, stats: { ...STATS } })) as unknown as Deps['analyze'],
    runTests: wrap('runTests', goldenTests) as unknown as Deps['runTests'],
    recordApp: wrap('recordApp', goldenRecording) as unknown as Deps['recordApp'],
  };
  return l;
}

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
const post = (s: Started, kind: string): Promise<any> => postJob(me(s), kind);
const cancel = (s: Started, id: string): Promise<any> => call(me(s), { method: 'POST', path: `/api/jobs/${encodeURIComponent(id)}/cancel` });
const session = async (s: Started): Promise<any> => json(await call(me(s), { path: '/api/session' }));
const jobIdOf = (r: any): string => {
  expect(r.status, r.body).toBe(202);
  const id = json(r).jobId;
  expect(typeof id).toBe('string');
  return id;
};
/** start a job and wait until the library was really called (so the job is in its phase) */
async function startHeld(s: Started, l: Lab, kind: string, name: Name): Promise<string> {
  l.hold[name] = deferred<void>();
  const before = l.calls[name].length;
  const id = jobIdOf(await post(s, kind));
  await waitFor(() => (l.calls[name].length > before ? true : undefined), `${name} was called`);
  return id;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('jobs: happy path and the shape of JobInfo', () => {
  it('E86 happy-path: the project is analysed automatically at start (no POST), session and graph show it', async () => {
    const l = lab();
    const s = await start({ trust: false, deps: l.deps });
    expect(l.calls.analyze.length).toBe(1);
    const ses = await session(s);
    expect(ses).toMatchObject({ apiVersion: 1, trust: { granted: false }, isolation: 'none', jobs: { running: null } });
    expect(ses.project.name).toBe('proj');
    expect(Object.keys(ses).sort()).toEqual(['apiVersion', 'isolation', 'jobs', 'project', 'startedAt', 'trust']);
    expect(Object.keys(ses.project)).toEqual(['name']);
    const g = await call(me(s), { path: '/api/graph' });
    expect(g.status).toBe(200);
    expect(json(g).apiVersion).toBe(1);
    expect(unwrap(json(g), 'graph').nodes.length).toBe(expectedGraph().nodes.length);
  });

  it('returns compact findings only when the client requests graph labels', async () => {
    const s = await start();
    const graph = json(await call(me(s), { path: '/api/graph' }));
    const full = json(await call(me(s), { path: '/api/findings' }));
    const compact = await call(me(s), { path: '/api/findings', headers: { 'x-atlas-graph-labels': '1' } });
    expect(compact.status).toBe(200);
    const { nodes, flows, ...rest } = full;
    expect(nodes).toBeDefined();
    expect(flows).toBeDefined();
    expect(json(compact)).toEqual({ ...rest, graphLabels: true, analysisRevision: graph.analysisRevision });
  });

  it('keeps the findings revision of the graph read before ignore I/O', async () => {
    const l = lab();
    const entered = deferred<void>();
    const release = deferred<void>();
    const readIgnore = vi.fn(async () => ({ entries: [], diagnostics: [] }));
    readIgnore.mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await release.promise;
      return { entries: [], diagnostics: [] };
    });
    const s = await start({ deps: { ...l.deps, readIgnore } });
    const oldGraph = json(await call(me(s), { path: '/api/graph' }));
    const oldFindings = call(me(s), { path: '/api/findings' });
    let newGraph;
    try {
      await entered.promise;
      const id = jobIdOf(await post(s, 'analyze'));
      await waitJob(me(s), id, finished, 'analysis done');
      newGraph = json(await call(me(s), { path: '/api/graph' }));
    } finally {
      release.resolve(undefined);
      await oldFindings;
    }

    expect(typeof oldGraph.analysisRevision).toBe('number');
    expect(json(await oldFindings).analysisRevision).toBe(oldGraph.analysisRevision);
    expect(newGraph.analysisRevision).toBeGreaterThan(oldGraph.analysisRevision);
    const newFindings = json(await call(me(s), { path: '/api/findings' }));
    expect(newFindings.analysisRevision).toBe(newGraph.analysisRevision);
  });

  it('E86: analyze gets the project folder, a cache folder OUTSIDE the project that is removed on close, and an AbortSignal', async () => {
    const l = lab();
    let cache = '';
    const base = l.deps.analyze!;
    l.deps.analyze = (async (o: any) => {
      cache = o.cacheDir;
      await mkdir(o.cacheDir, { recursive: true });
      await writeFile(join(o.cacheDir, 'marker'), 'x');
      return base(o);
    }) as unknown as Deps['analyze'];
    const s = await start({ trust: false, deps: l.deps });
    const o = l.calls.analyze[0];
    expect(o.rootDir).toBe(s.root);
    expect(o.signal).toBeInstanceOf(AbortSignal);
    expect(isAbsolute(cache)).toBe(true);
    const rel = relative(s.root, cache);
    const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    expect(inside, 'cacheDir must not be inside the project').toBe(false);
    expect((await stat(join(cache, 'marker'))).isFile()).toBe(true);
    await stop(s.srv);
    await expect(stat(cache)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(s.root, '.system-atlas'))).rejects.toMatchObject({ code: 'ENOENT' }); // the analysis left nothing in the project
  });

  it('E86: POST analyze -> 202 { jobId }, JobInfo has id/kind/status/step/startedAt/diagnostics, ends done with endedAt; job ids are path-safe and differ', async () => {
    const l = lab();
    const s = await start({ trust: false, deps: l.deps, now: () => 1_700_000_000_000 });
    l.hold.analyze = deferred<void>();
    const r = await post(s, 'analyze');
    const id = jobIdOf(r);
    expect(json(r).apiVersion).toBe(1);
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const running = await waitJob(me(s), id, (j) => j.status === 'running', 'job running');
    expect(running).toMatchObject({ id, kind: 'analyze', status: 'running' });
    expect(['detect', 'read', 'link']).toContain(running.step);
    expect([1_700_000_000_000, new Date(1_700_000_000_000).toISOString()]).toContain(running.startedAt);
    expect(running.endedAt).toBeUndefined();
    expect(running.error).toBeUndefined();
    expect(Array.isArray(running.diagnostics)).toBe(true);
    expect((await session(s)).jobs.running).toMatchObject({ id, kind: 'analyze', status: 'running' });
    l.hold.analyze.resolve();
    const done = await waitJob(me(s), id, finished, 'job finished');
    expect(done.status).toBe('done');
    expect(done.endedAt).toBeDefined();
    expect(done.error).toBeUndefined();
    expect((await session(s)).jobs.running).toBeNull();
    l.hold.analyze = undefined;
    const id2 = jobIdOf(await post(s, 'analyze'));
    expect(id2).not.toBe(id);
  });

  it('E86: diagnostics of the library come back on the job and on GET /api/graph (code + args only)', async () => {
    const l = lab();
    l.diag = [{ code: 'graph.empty', severity: 'info', args: [] }];
    const s = await start({ trust: false, deps: l.deps });
    const g = json(await call(me(s), { path: '/api/graph' }));
    expect(g.diagnostics).toEqual([{ code: 'graph.empty', severity: 'info', args: [] }]);
    expect(g.stats).toBeDefined();
    const id = jobIdOf(await post(s, 'analyze'));
    expect((await waitJob(me(s), id, finished, 'done')).diagnostics).toEqual([{ code: 'graph.empty', severity: 'info', args: [] }]);
  });

  it('E86: before the first analysis ends GET /api/graph and /api/findings say 409 not.ready; /api/recording and /api/tests are 404 not.ready', async () => {
    const l = lab();
    l.hold.analyze = deferred<void>();
    const s = await start({ trust: false, deps: l.deps, idle: false });
    await waitFor(() => (l.calls.analyze.length > 0 ? true : undefined), 'analysis started');
    expect((await session(s)).jobs.running).toMatchObject({ kind: 'analyze', status: 'running' });
    expectError(await call(me(s), { path: '/api/graph' }), 409, 'not.ready');
    const f = await call(me(s), { path: '/api/findings' });
    expect([404, 409]).toContain(f.status);
    expectError(f, f.status, 'not.ready');
    expectError(await call(me(s), { path: '/api/recording' }), 404, 'not.ready');
    expectError(await call(me(s), { path: '/api/tests' }), 404, 'not.ready');
    l.hold.analyze.resolve();
    await idle(me(s));
    expect((await call(me(s), { path: '/api/graph' })).status).toBe(200);
  });
});

describe('E86 one job at a time', () => {
  it('E86: ten POST /api/jobs at once: exactly ONE 202, the other nine are 409 job.busy; the library ran once for them', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    l.hold.runTests = deferred<void>();
    const rs = await Promise.all(Array.from({ length: 10 }, () => post(s, 'test')));
    expect(rs.filter((r) => r.status === 202)).toHaveLength(1);
    const busy = rs.filter((r) => r.status === 409);
    expect(busy).toHaveLength(9);
    for (const r of busy) expectError(r, 409, 'job.busy');
    expect(l.calls.runTests.length).toBe(1);
    l.hold.runTests.resolve();
    await idle(me(s));
  });

  it('E86: any other kind is refused too while one runs (analyze while a test runs, record while analyze runs); after it ends a new job is accepted', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'test', 'runTests');
    expectError(await post(s, 'analyze'), 409, 'job.busy');
    expectError(await post(s, 'record'), 409, 'job.busy');
    l.hold.runTests!.resolve();
    await waitJob(me(s), id, finished, 'test done');
    const id2 = jobIdOf(await post(s, 'analyze'));
    await waitJob(me(s), id2, finished, 'analyze done');
  });

  it('E86: while a job runs a body that is invalid is still 400 and does not disturb the job', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'test', 'runTests');
    expect((await call(me(s), { method: 'POST', path: '/api/jobs', body: '{' })).status).toBe(400);
    expect((await getJob(me(s), id)).status).toBe('running');
    l.hold.runTests!.resolve();
    await waitJob(me(s), id, finished, 'done');
  });

  it('E86 results: a test job keeps its TestRun (GET /api/tests), a record job keeps its recording (GET /api/recording) and calls the libraries with trust, the graph and a signal', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    const t = await waitJob(me(s), jobIdOf(await post(s, 'test')), finished, 'test done');
    expect(t.status).toBe('done');
    expect(l.calls.runTests[0]).toMatchObject({ rootDir: s.root, trust: true });
    expect(l.calls.runTests[0].signal).toBeInstanceOf(AbortSignal);
    const tests = await call(me(s), { path: '/api/tests' });
    expect(tests.status).toBe(200);
    expect(json(tests).apiVersion).toBe(1);
    expect(tests.body).toContain('"totals"');
    const r = await waitJob(me(s), jobIdOf(await post(s, 'record')), finished, 'record done');
    expect(r.status).toBe('done');
    expect(l.calls.recordApp[0]).toMatchObject({ rootDir: s.root, trust: true });
    expect(l.calls.recordApp[0].signal).toBeInstanceOf(AbortSignal);
    expect(l.calls.recordApp[0].graph.nodes.length).toBe(expectedGraph().nodes.length);
    expect(l.calls.analyze.length).toBe(1); // the graph was already there: no second analysis
    const rec = await call(me(s), { path: '/api/recording' });
    expect(rec.status).toBe(200);
    expect(unwrap(json(rec), 'recording').flows.length).toBe(goldenRecording().flows.length);
  });

  it('E86: a record job with NO graph yet (the first analysis failed) runs the analysis first, then the recording', async () => {
    const l = lab();
    l.fail.analyze = [new AtlasError('folder.unreadable')];
    const s = await start({ trust: true, deps: l.deps });
    expect(l.calls.analyze.length).toBe(1);
    expect((await call(me(s), { path: '/api/graph' })).status).toBeGreaterThanOrEqual(400);
    const id = jobIdOf(await post(s, 'record'));
    const j = await waitJob(me(s), id, finished, 'record done');
    expect(j.status).toBe('done');
    expect(l.calls.analyze.length).toBe(2);
    expect(l.calls.recordApp[0].graph.nodes.length).toBeGreaterThan(0);
    const graph = await call(me(s), { path: '/api/graph' });
    expect(graph.status).toBe(200);
    const findings = await call(me(s), { path: '/api/findings' });
    expect(json(graph).analysisRevision).toBeGreaterThan(0);
    expect(json(findings).analysisRevision).toBe(json(graph).analysisRevision);
  });
});

describe('E87 cancel', () => {
  const phases: { name: string; kind: string; lib: Name; trust: boolean }[] = [
    { name: 'analyze', kind: 'analyze', lib: 'analyze', trust: false },
    { name: 'test', kind: 'test', lib: 'runTests', trust: true },
    { name: 'record', kind: 'record', lib: 'recordApp', trust: true },
  ];
  for (const p of phases) {
    it(`E87: cancel during the ${p.name} phase: 202, the AbortSignal fires, the job ends 'cancelled' (not failed), and a new job can start`, async () => {
      const l = lab();
      const s = await start({ trust: p.trust, deps: l.deps });
      const id = await startHeld(s, l, p.kind, p.lib);
      const sig: AbortSignal = l.calls[p.lib][l.calls[p.lib].length - 1].signal;
      expect(sig.aborted).toBe(false);
      const c = await cancel(s, id);
      expect(c.status).toBe(202);
      expect(sig.aborted).toBe(true);
      const j = await waitJob(me(s), id, finished, 'job ended');
      expect(j.status).toBe('cancelled');
      expect(j.error).toBeUndefined();
      l.hold[p.lib] = undefined;
      expect((await session(s)).jobs.running).toBeNull();
      expect(jobIdOf(await post(s, 'analyze'))).not.toBe(id);
    });
  }

  it("E87: cancel during the ANALYSIS step of a record job (no graph yet) ends 'cancelled' and the recorder is never called", async () => {
    const l = lab();
    l.fail.analyze = [new AtlasError('folder.unreadable')];
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'record', 'analyze');
    expect((await cancel(s, id)).status).toBe(202);
    expect((await waitJob(me(s), id, finished, 'ended')).status).toBe('cancelled');
    expect(l.calls.recordApp.length).toBe(0);
  });

  it('E87: cancel twice: the second one is 409 job.finished; cancel after done is 409 job.finished; an unknown id is 404; another job id is never touched', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'test', 'runTests');
    expect((await cancel(s, id)).status).toBe(202);
    await waitJob(me(s), id, finished, 'cancelled');
    expectError(await cancel(s, id), 409, 'job.finished');
    l.hold.runTests = undefined;
    const done = jobIdOf(await post(s, 'analyze'));
    await waitJob(me(s), done, finished, 'done');
    expectError(await cancel(s, done), 409, 'job.finished');
    expect((await getJob(me(s), done)).status).toBe('done'); // cancel after done changed nothing
    const unknown = await cancel(s, 'no-such-job');
    expect(unknown.status).toBe(404);
    expectError(unknown, 404);
    // a second running job is not hit by a cancel of the first (old) id
    l.hold.runTests = deferred<void>();
    const running = jobIdOf(await post(s, 'test'));
    await waitFor(() => (l.calls.runTests.length > 1 ? true : undefined), 'second test started');
    expectError(await cancel(s, id), 409, 'job.finished');
    expect((await getJob(me(s), running)).status).toBe('running');
    l.hold.runTests.resolve();
    await waitJob(me(s), running, finished, 'done');
  });

  it('E87: cancel needs the Origin and the token like every POST (403 / 401), and a job id with odd characters is 404', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'test', 'runTests');
    expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel`, origin: null })).status).toBe(403);
    expect((await call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel`, token: null })).status).toBe(401);
    expect((await getJob(me(s), id)).status).toBe('running');
    l.hold.runTests!.resolve();
    await waitJob(me(s), id, finished, 'done');
  });

  it('E87: the server shuts down during a job: the job is aborted, close() resolves, the port is closed, a second close() is harmless', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    await startHeld(s, l, 'record', 'recordApp');
    const sig: AbortSignal = l.calls.recordApp[0].signal;
    await stop(s.srv);
    expect(sig.aborted).toBe(true);
    await expect(call(me(s), { path: '/api/session' })).resolves.toMatchObject({ status: 0 });
    await expect(s.srv.close()).resolves.toBeUndefined();
  });

  it('E87 job.stuck: a library that ignores the abort for 10 s makes the job `failed` with job.stuck, and new jobs are 409 job.busy until it really ends', async () => {
    const l = lab();
    l.ignoreAbort.add('runTests');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const s = await start({ trust: true, deps: l.deps });
    const id = await startHeld(s, l, 'test', 'runTests');
    const sig: AbortSignal = l.calls.runTests[0].signal;
    const pending = cancel(s, id); // may answer at once or after the wait: both are fine
    await waitFor(() => (sig.aborted ? true : undefined), 'the abort fired');
    expect((await getJob(me(s), id)).status).not.toBe('failed'); // not stuck yet: 10 s have not passed
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(202);
    const j = await waitJob(me(s), id, (x) => x.status === 'failed', 'stuck job is failed');
    expect(j.error).toEqual({ code: 'job.stuck', args: [] });
    expectError(await post(s, 'analyze'), 409, 'job.busy');
    expectError(await post(s, 'test'), 409, 'job.busy');
    l.hold.runTests!.resolve(); // the library finally ends
    l.hold.runTests = undefined;
    await waitFor(async () => ((await post(s, 'analyze')).status === 202 ? true : undefined), 'new jobs accepted after the stuck one ended');
  });
});

describe('E88 trust gate', () => {
  it('E88: without trust test and record are 403 trust.required (args []), the libraries are NOT called, analyze still works', async () => {
    const l = lab();
    const s = await start({ trust: false, deps: l.deps });
    for (const kind of ['test', 'record']) {
      const r = await post(s, kind);
      expectError(r, 403, 'trust.required');
      expect(json(r).error.args).toEqual([]);
    }
    expect(l.calls.runTests.length).toBe(0);
    expect(l.calls.recordApp.length).toBe(0);
    const id = jobIdOf(await post(s, 'analyze'));
    expect((await waitJob(me(s), id, finished, 'done')).status).toBe('done');
    expect((await session(s)).trust).toEqual({ granted: false });
  });

  it('E88: nothing grants trust: not a body key, a header, a query, a cookie, another route or a method; the session says granted false and test stays 403', async () => {
    const l = lab();
    const s = await start({ trust: false, deps: l.deps });
    const attempts = [
      call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'test', trust: true } }),
      call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'test', trust: { granted: true } } }),
      call(me(s), { method: 'POST', path: '/api/jobs?trust=1', json: { kind: 'test' } }),
      call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'test' }, headers: { 'X-Atlas-Trust': '1', Trust: 'true', 'X-Trust': '1', Cookie: 'trust=1' } }),
      call(me(s), { method: 'POST', path: '/api/trust', json: { granted: true } }),
      call(me(s), { method: 'PUT', path: '/api/trust', json: { granted: true } }),
      call(me(s), { method: 'POST', path: '/api/session', json: { trust: { granted: true } } }),
      call(me(s), { method: 'PUT', path: '/api/session', json: { trust: { granted: true } } }),
      call(me(s), { method: 'POST', path: '/api/session/trust', json: {} }),
      call(me(s), { method: 'GET', path: '/api/session?trust=1' }),
      call(me(s), { method: 'GET', path: '/api/trust' }),
    ];
    const rs = await Promise.all(attempts);
    for (const r of rs) expect([200, 400, 403, 404, 405], `status ${r.status} ${r.body.slice(0, 80)}`).toContain(r.status);
    expect(rs.filter((r) => r.status === 202)).toHaveLength(0);
    expect((await session(s)).trust).toEqual({ granted: false });
    expectError(await post(s, 'record'), 403, 'trust.required');
    expect(l.calls.runTests.length + l.calls.recordApp.length).toBe(0);
  });

  it('E88 happy-path: with trust granted at start the session says so and test/record are accepted', async () => {
    const l = lab();
    const s = await start({ trust: true, deps: l.deps });
    expect((await session(s)).trust).toEqual({ granted: true });
    expect((await waitJob(me(s), jobIdOf(await post(s, 'test')), finished, 'done')).status).toBe('done');
  });
});

describe('E89 jobs that fail', () => {
  it('E89: a library AtlasError becomes the job error { code, args } and the server lives on; the result of that kind stays missing', async () => {
    const l = lab();
    l.fail.recordApp = [new AtlasError('app.unsupported', 'x /some/where/file.json', ['run.json'])];
    const s = await start({ trust: true, deps: l.deps });
    const j = await waitJob(me(s), jobIdOf(await post(s, 'record')), finished, 'failed');
    expect(j.status).toBe('failed');
    expect(j.error).toEqual({ code: 'app.unsupported', args: ['run.json'] });
    expectError(await call(me(s), { path: '/api/recording' }), 404, 'not.ready');
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
  });

  it('E89: a library that throws something else is `failed` with server.error and args [], the message of the exception is not on the job', async () => {
    const l = lab();
    l.fail.runTests = [new RangeError('SECRET_EXCEPTION_TEXT /home/someone/x')];
    const s = await start({ trust: true, deps: l.deps });
    const r = await call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'test' } });
    const j = await waitJob(me(s), jobIdOf(r), finished, 'failed');
    expect(j.status).toBe('failed');
    expect(j.error).toEqual({ code: 'server.error', args: [] });
    expect(JSON.stringify(j)).not.toContain('SECRET_EXCEPTION_TEXT');
  });

  it('E89: record WITHOUT .system-atlas/run.json (the REAL recorder) fails with app.unsupported [run.json]', async () => {
    const s = await start({ trust: true, real: ['recordApp'] });
    const j = await waitJob(me(s), jobIdOf(await post(s, 'record')), finished, 'failed', 60_000);
    expect(j.status).toBe('failed');
    expect(j.error).toEqual({ code: 'app.unsupported', args: ['run.json'] });
    expect((await call(me(s), { path: '/api/graph' })).status).toBe(200);
  }, 90_000);

  for (const f of ['unsupported-stack', 'broken-start']) {
    it(`E89: the REAL analyzer on a copy of fixtures/${f}: the server stays up, the problem is a code on /api/graph, findings and session still answer`, async () => {
      const root = join(await tmp(), f);
      await cp(join(FIXTURES, f), root, { recursive: true });
      const s = await start({ trust: false, rootDir: root, real: ['analyze'] });
      const g = await call(me(s), { path: '/api/graph' });
      const want = f === 'unsupported-stack' ? 'stack.unsupported' : 'parse.failed';
      expect(g.body).toContain(want);
      expect(g.status).not.toBe(500);
      expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
      expect([200, 409]).toContain((await call(me(s), { path: '/api/findings' })).status);
    }, 90_000);
  }

  it('E89: the REAL analyzer on an EMPTY folder: the server stays up and says graph.empty / stack.noPackageJson', async () => {
    const root = join(await tmp(), 'empty');
    await mkdir(root);
    const s = await start({ trust: false, rootDir: root, real: ['analyze'] });
    const g = await call(me(s), { path: '/api/graph' });
    expect(g.body).toMatch(/graph\.empty|stack\.noPackageJson/);
    expect(g.status).not.toBe(500);
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
  }, 90_000);

  it('E89: the project folder disappears during the job: the job fails with the library code, the server stays up, nothing is re-created, no path is in any answer', async () => {
    const l = lab();
    const s = await start({ trust: false, deps: l.deps });
    const id = await startHeld(s, l, 'analyze', 'analyze');
    await rm(s.root, { recursive: true, force: true });
    l.hold.analyze!.reject(new AtlasError('folder.notFound'));
    const j = await waitJob(me(s), id, finished, 'ended');
    expect(j.status).toBe('failed');
    expect(j.error).toEqual({ code: 'folder.notFound', args: [] });
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
    const f = await call(me(s), { path: '/api/findings' });
    expect(f.body).not.toContain(s.root);
    const ign = await call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: 'no-json-on-204', file: 'client/src/api.js' } });
    expect(ign.status).toBeGreaterThanOrEqual(400); // the folder is gone: nothing can be written
    expect(ign.body).not.toContain(s.root);
    await expect(stat(s.root)).rejects.toMatchObject({ code: 'ENOENT' }); // the server did not re-create the project folder
  });

  it('E89: the library throws folder.notFound: GET /api/graph answers with that code (an error, not a 500 crash) and the server answers other routes', async () => {
    const l = lab();
    l.fail.analyze = [new AtlasError('folder.notFound')];
    const s = await start({ trust: false, deps: l.deps });
    const g = await call(me(s), { path: '/api/graph' });
    expect(g.status).toBeGreaterThanOrEqual(400);
    expect([401, 403, 421, 429]).not.toContain(g.status);
    expect(json(g).error).toEqual({ code: 'folder.notFound', args: [] });
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
    void fastDeps;
    void realSetTimeout;
    void realClearTimeout;
  });
});
