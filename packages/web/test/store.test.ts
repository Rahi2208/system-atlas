/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: the store and the job flow (E102..E108, E111, E119 logic, bootstrap E100/E101/E118).
// A fake `Api` (every call written down), a fake SSE factory the test drives by hand, a fake clock. No DOM, no network.
// Pinned readings (03-tests.md F27..F34): see the `AppState` / `Store` / `StoreDeps` types in `src/state/store.ts`:
//  - start() loads session, graph and findings, and (M4.3b) recording once after the graph, and (M4.3c u22, spec 5.2a) tests once at load (changed from "NOT tests");
//    findings/graph answer 409 `not.ready` = slot `loading`; recording/tests 404 `not.ready` (after a job) = slot `idle`; any other error = slot `error`;
//  - a start-up failure with `network.down` is retried by the store itself after 1, 2, 4 ... 15 s; a 401 anywhere ends the session for good;
//  - on a terminal job event the store reloads the data of `refetchFor(kind)` once; on `failed` it also asks `api.job(id)` for the error;
//  - the answer of `ignore`/`unignore` REPLACES `findings.data` (no optimistic update); a failure is a `notice` and the data is untouched.
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.ts';
import { findingLabels, FindingsResponseSchema } from '../src/api/schema.ts';
import type { Api } from '../src/api/client.ts';
import { canStart } from '../src/state/jobs.ts';
import { reportAvailable } from '../src/state/report.ts';
import { bootstrap, createStore } from '../src/state/store.ts';
import type { AppState, EventHandlers, Store, StoreDeps } from '../src/state/store.ts';
import { FakeClock, FakeHistory, FakeStorage, asHistory, deferred, fakeFetch, fakeLoc, finding, findingsResponse, flush, goldenGraphResponse, jsonResponse, newToken, session, spyConsole, runningJob } from './helpers.ts';

const notReady = (status: number): ApiError => new ApiError('not.ready', [], status);
type StoreApi = StoreDeps['api'];

interface Harness {
  store: Store;
  api: Record<keyof Api, ReturnType<typeof vi.fn>> & { pairedFindings?: ReturnType<typeof vi.fn> };
  clock: FakeClock;
  sse: { opened: number; closed: number; handlers: EventHandlers | undefined };
  cleared: { n: number };
  emit(data: Partial<{ jobId: string; kind: string; status: string; step: string | null }>): void;
  state(): AppState;
  changes(): number;
}

function harness(over: Partial<Record<keyof StoreApi, (...a: any[]) => any>> = {}): Harness {
  const clock = new FakeClock();
  const api: Harness['api'] = {
    session: vi.fn(async () => session()),
    graph: vi.fn(async () => goldenGraphResponse()),
    findings: vi.fn(async () => findingsResponse([finding(1)])),
    recording: vi.fn(async () => {
      throw notReady(404);
    }),
    tests: vi.fn(async () => {
      throw notReady(404);
    }),
    startJob: vi.fn(async () => ({ jobId: 'j-new' })),
    job: vi.fn(async (id: string) => ({ apiVersion: 1, ...runningJob({ id, status: 'failed', error: { code: 'job.stuck', args: [] } }) })),
    cancel: vi.fn(async () => undefined),
    ignore: vi.fn(async () => findingsResponse([finding(1, { ignored: true })])),
    unignore: vi.fn(async () => findingsResponse([finding(1)])),
    fix: vi.fn(async () => ({ jobId: 'j-fix' })), // M4.4b tests-first: the three new Api members (stubs, so the old tests keep their meaning)
    fixes: vi.fn(async () => ({ apiVersion: 1, fixes: [] })),
    apply: vi.fn(async () => ({ apiVersion: 1, branch: 'atlas/fix-1', commit: 'c'.repeat(40), identity: 'user' })),
  };
  for (const [k, f] of Object.entries(over)) api[k as keyof StoreApi] = vi.fn(f as any);
  const sse = { opened: 0, closed: 0, handlers: undefined as EventHandlers | undefined };
  const cleared = { n: 0 };
  const store = createStore({
    api: api as unknown as StoreApi,
    events: (h) => {
      sse.opened++;
      sse.handlers = h;
      return { close: () => void sse.closed++, stats: () => ({ ignored: 0 }) };
    },
    clearToken: () => void cleared.n++,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  let changes = 0;
  store.subscribe(() => void changes++);
  return {
    store,
    api,
    clock,
    sse,
    cleared,
    emit: (d) => sse.handlers!.onEvent({ event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'running', step: null, ...d } as any }),
    state: () => store.getState(),
    changes: () => changes,
  };
}
async function started(over: Parameters<typeof harness>[0] = {}): Promise<Harness> {
  const h = harness(over);
  h.store.start();
  await flush();
  return h;
}
const calls = (h: Harness): Record<string, number> => Object.fromEntries(Object.entries(h.api).map(([k, v]) => [k, v.mock.calls.length]));

describe('start-up', () => {
  it('happy-path: phase starting -> ready; session, graph and findings are loaded once each; tests ARE asked for once at start (spec 5.2a, was NOT); recording IS asked once after the graph (M4.3b E154: the map needs it, its 404 is slot idle); the SSE stream is opened once', async () => {
    const h = harness();
    expect(h.state().phase).toBe('starting');
    expect(h.state().session).toBeNull();
    h.store.start();
    await flush();
    const s = h.state();
    expect(s.phase).toBe('ready');
    expect(s.session).toEqual(session());
    expect(s.findings).toEqual({ status: 'ready', data: findingsResponse([finding(1)]), error: null });
    expect(s.graph.status).toBe('ready');
    expect(s.graph.data).toEqual(goldenGraphResponse());
    expect(s.recording).toEqual({ status: 'idle', data: null, error: null });
    expect(s.tests).toEqual({ status: 'idle', data: null, error: null });
    expect(s.job).toBeNull();
    expect(s.notice).toBeNull();
    expect(calls(h)).toMatchObject({ session: 1, graph: 1, findings: 1, recording: 1, tests: 1, startJob: 0, cancel: 0, ignore: 0 }); // M4.3b: recording 0 -> 1 (tester edit, logged); u22 r2 (spec 5.2a): tests 0 -> 1 (logged)
    expect(h.sse.opened).toBe(1);
  });

  it('E107 the first analysis is still running: findings and graph answer 409 not.ready -> `loading` (not an error), and the session is fine', async () => {
    const h = await started({
      graph: async () => {
        throw notReady(409);
      },
      findings: async () => {
        throw notReady(409);
      },
      session: async () => session({ jobs: { running: runningJob() } }),
    });
    expect(h.state().phase).toBe('ready');
    expect(h.state().findings).toEqual({ status: 'loading', data: null, error: null });
    expect(h.state().graph).toEqual({ status: 'loading', data: null, error: null });
    expect(h.state().job).toMatchObject({ id: 'j1', kind: 'analyze', status: 'running', step: 'read' }); // taken from session.jobs.running
  });

  it('E107 when that analysis ends (SSE `done`) the store loads again and the list appears', async () => {
    let ready = false;
    const h = await started({
      graph: async () => {
        if (!ready) throw notReady(409);
        return goldenGraphResponse();
      },
      findings: async () => {
        if (!ready) throw notReady(409);
        return findingsResponse([finding(1), finding(2)]);
      },
    });
    expect(h.state().findings.status).toBe('loading');
    ready = true;
    h.emit({ status: 'done' });
    await flush();
    expect(h.state().findings.status).toBe('ready');
    expect(h.state().findings.data?.findings).toHaveLength(2);
    expect(h.state().graph.status).toBe('ready');
  });

  it('E108 the analysis failed (graph answers 422 stack.unsupported with args): the graph slot is an `error` with code + args, the session works, `analyze` can start again', async () => {
    const h = await started({
      graph: async () => {
        throw new ApiError('stack.unsupported', ['nextjs'], 422);
      },
      findings: async () => {
        throw notReady(409);
      },
    });
    const s = h.state();
    expect(s.phase).toBe('ready');
    expect(s.graph).toEqual({ status: 'error', data: null, error: { code: 'stack.unsupported', args: ['nextjs'] } });
    expect(s.findings.status).toBe('loading');
    expect(canStart(s, 'analyze')).toEqual({ ok: true });
  });

  it('E103 the server is down at start: `network.down` is retried by itself after 1 s, 2 s, 4 s (fake clock), no console output, and the page comes up when it answers', async () => {
    const con = spyConsole(vi);
    try {
      let fails = 3;
      const h = harness({
        session: async () => {
          if (fails-- > 0) throw new ApiError('network.down', [], 0);
          return session();
        },
      });
      h.store.start();
      await flush();
      expect(h.state().phase).toBe('starting');
      expect(h.api.session).toHaveBeenCalledTimes(1);
      await h.clock.advance(999);
      expect(h.api.session).toHaveBeenCalledTimes(1);
      await h.clock.advance(1);
      expect(h.api.session).toHaveBeenCalledTimes(2);
      await h.clock.advance(1999);
      expect(h.api.session).toHaveBeenCalledTimes(2);
      await h.clock.advance(1);
      expect(h.api.session).toHaveBeenCalledTimes(3);
      await h.clock.advance(3999);
      expect(h.api.session).toHaveBeenCalledTimes(3);
      await h.clock.advance(1);
      expect(h.api.session).toHaveBeenCalledTimes(4);
      expect(h.state().phase).toBe('ready');
      expect(h.state().findings.status).toBe('ready');
      expect(h.clock.pending).toBe(0);
      expect(con.calls()).toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('E103 the wait is capped at 15 s', async () => {
    const h = harness({
      session: async () => {
        throw new ApiError('network.down', [], 0);
      },
    });
    h.store.start();
    await flush();
    for (const d of [1000, 2000, 4000, 8000, 15000, 15000]) await h.clock.advance(d);
    expect(h.api.session).toHaveBeenCalledTimes(7);
    h.store.stop();
  });

  it('E102 a 401 on the first call: phase `ended`, the token is cleared once, the stream is closed, no other call is made, and nothing is retried later', async () => {
    const h = await started({
      session: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    });
    expect(h.state().phase).toBe('ended');
    expect(h.cleared.n).toBe(1);
    expect(h.sse.closed).toBe(1);
    await h.clock.advance(10 * 60_000);
    expect(calls(h)).toMatchObject({ session: 1, graph: 0, findings: 0, recording: 0, tests: 0 });
    expect(h.clock.pending).toBe(0);
  });

  it('E102 a 401 on a LATER call (a data call, a job call, an ignore) ends the session too, once', async () => {
    const mk = (name: keyof Api): Record<string, (...a: any[]) => any> => ({
      [name]: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    });
    for (const [name, act] of [
      ['findings', null],
      ['startJob', (h: Harness) => h.store.startJob('analyze')],
      ['ignore', (h: Harness) => h.store.ignore({ rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 })],
      ['unignore', (h: Harness) => h.store.unignore({ rule: 'no-json-on-204', file: 'client/src/f1.js' })],
      ['cancel', async (h: Harness) => {
        h.emit({ status: 'running' });
        await h.store.cancelJob();
      }],
    ] as [keyof Api, ((h: Harness) => Promise<void>) | null][]) {
      const h = await started(mk(name));
      if (act) await act(h);
      await flush();
      expect(h.state().phase, name).toBe('ended');
      expect(h.cleared.n, name).toBe(1);
      expect(h.sse.closed, name).toBe(1);
    }
  });

  it('E102/E104 the SSE client reporting `auth.required` (the server restarted) ends the session: no retry loop, nothing more is fetched', async () => {
    const h = await started();
    const before = calls(h);
    h.sse.handlers!.onProblem!({ code: 'auth.required', status: 401 });
    await flush();
    expect(h.state().phase).toBe('ended');
    expect(h.cleared.n).toBe(1);
    await h.clock.advance(60_000);
    expect(calls(h)).toEqual(before);
    h.sse.handlers!.onProblem!({ code: 'auth.required', status: 401 }); // a second report changes nothing
    expect(h.cleared.n).toBe(1);
  });

  it('E102 answers that arrive after the session ended are dropped (no state change, no notice, no refetch)', async () => {
    const slow = deferred<any>();
    const h = harness({ findings: () => slow.promise });
    h.store.start();
    await flush();
    h.sse.handlers!.onProblem!({ code: 'auth.required', status: 401 });
    const frozen = h.state();
    slow.resolve(findingsResponse([finding(9)]));
    await flush();
    expect(h.state().findings).toEqual(frozen.findings);
    expect(h.state().phase).toBe('ended');
  });

  it('stop() closes the stream and the timers; nothing changes afterwards', async () => {
    const h = harness({
      session: async () => {
        throw new ApiError('network.down', [], 0);
      },
    });
    h.store.start();
    await flush();
    expect(h.clock.pending).toBe(1);
    h.store.stop();
    expect(h.clock.pending).toBe(0);
    expect(h.sse.closed).toBe(1);
    const n = h.changes();
    await h.clock.advance(60_000);
    expect(h.api.session).toHaveBeenCalledTimes(1);
    expect(h.changes()).toBe(n);
    expect(() => h.store.stop()).not.toThrow();
  });

  it('subscribe: listeners run on change, stop after unsubscribe; getState keeps the SAME object while nothing changed (useSyncExternalStore needs it)', async () => {
    const h = await started();
    const a = h.state();
    expect(h.state()).toBe(a);
    h.sse.handlers!.onEvent({ event: 'heartbeat', data: { t: 1 } });
    h.sse.handlers!.onEvent({ event: 'hello', data: { apiVersion: 1 } });
    expect(h.state()).toBe(a); // heartbeat and hello change nothing
    let n = 0;
    const off = h.store.subscribe(() => void n++);
    h.sse.handlers!.onState('down');
    expect(n).toBe(1);
    expect(h.state()).not.toBe(a);
    expect(h.state().conn).toBe('down');
    off();
    h.sse.handlers!.onState('live');
    expect(n).toBe(1);
  });
});

describe('the stream (E104)', () => {
  it('E104 the connection state follows the stream: connecting, live, down', async () => {
    const h = await started();
    for (const s of ['connecting', 'live', 'down', 'connecting', 'live'] as const) {
      h.sse.handlers!.onState(s);
      expect(h.state().conn).toBe(s);
    }
  });

  it('E104 the 429 problem is kept as `connProblem: sse.full` (shown once), the page still works; it is cleared when the stream is live again', async () => {
    const h = await started();
    h.sse.handlers!.onState('down');
    h.sse.handlers!.onProblem!({ code: 'sse.full', status: 429 });
    expect(h.state().connProblem).toBe('sse.full');
    expect(h.state().phase).toBe('ready');
    expect(h.cleared.n).toBe(0);
    h.sse.handlers!.onState('live');
    expect(h.state().connProblem).toBeNull();
  });

  it('E104 coming back from `down` to `live` loads session and findings again (events were missed); the first `live` does not load twice', async () => {
    const h = await started();
    const base = calls(h);
    h.sse.handlers!.onState('live');
    await flush();
    expect(calls(h)).toEqual(base);
    h.sse.handlers!.onState('down');
    await flush();
    expect(calls(h)).toEqual(base);
    h.sse.handlers!.onState('connecting');
    h.sse.handlers!.onState('live');
    await flush();
    expect(calls(h).session).toBe(base.session! + 1);
    expect(calls(h).findings).toBe(base.findings! + 1);
  });

  it('E105 a job event that is not the end (queued, running + step) updates `job` and loads nothing', async () => {
    const h = await started();
    const base = calls(h);
    h.emit({ jobId: 'j7', kind: 'record', status: 'running', step: 'record' });
    expect(h.state().job).toEqual({ id: 'j7', kind: 'record', status: 'running', step: 'record', error: null });
    h.emit({ jobId: 'j7', kind: 'record', status: 'running', step: 'link' });
    expect(h.state().job?.step).toBe('link');
    await flush();
    expect(calls(h)).toEqual(base);
  });

  for (const status of ['done', 'cancelled', 'failed']) {
    it(`E105 a ${status} job event loads exactly the data of its kind: analyze -> session, graph, findings; test -> session, tests, findings; record -> session, recording, findings`, async () => {
      for (const [kind, loads, skips] of [
        ['analyze', ['session', 'graph', 'findings'], ['recording', 'tests']],
        ['test', ['session', 'tests', 'findings'], ['graph', 'recording']],
        ['record', ['session', 'recording', 'findings'], ['graph', 'tests']],
      ] as [string, string[], string[]][]) {
        const h = await started();
        const base = calls(h);
        h.emit({ jobId: 'jx', kind, status, step: null });
        await flush();
        const now = calls(h);
        for (const k of loads) expect(now[k], `${kind}/${status}: ${k}`).toBe(base[k]! + 1);
        for (const k of skips) expect(now[k], `${kind}/${status}: ${k}`).toBe(base[k]);
        expect(h.state().job).toMatchObject({ id: 'jx', kind, status });
      }
    });
  }

  it('E105 `failed`: the store asks `api.job(id)` for the error and keeps its code + args (job.stuck, app.unsupported ["run.json"] ...)', async () => {
    const h = await started({ job: async (id: string) => ({ apiVersion: 1, ...runningJob({ id, kind: 'record', status: 'failed', error: { code: 'app.unsupported', args: ['run.json'] } }) }) });
    h.emit({ jobId: 'jr', kind: 'record', status: 'failed', step: 'record' });
    await flush();
    expect(h.api.job).toHaveBeenCalledWith('jr');
    expect(h.state().job).toEqual({ id: 'jr', kind: 'record', status: 'failed', step: 'record', error: { code: 'app.unsupported', args: ['run.json'] } });
  });

  it('E105 a `done` job does not ask for the error', async () => {
    const h = await started();
    h.emit({ status: 'done' });
    await flush();
    expect(h.api.job).not.toHaveBeenCalled();
  });

  it('E105 the data a finished job brings replaces the old one (the list shows the new findings, E119: what another tab changed shows up on the next load)', async () => {
    let n = 0;
    const h = await started({ findings: async () => findingsResponse(n++ === 0 ? [finding(1)] : [finding(1, { ignored: true }), finding(2)]) });
    expect(h.state().findings.data?.findings).toHaveLength(1);
    h.emit({ status: 'done' });
    await flush();
    expect(h.state().findings.data?.findings.map((f: any) => [f.line, f.ignored])).toEqual([[1, true], [2, false]]);
  });

  it('E105 a reload that fails puts the error into the slot (code + args), it is not thrown', async () => {
    let n = 0;
    const h = await started({
      findings: async () => {
        if (n++ === 0) return findingsResponse([finding(1)]);
        throw new ApiError('server.error', [], 500);
      },
    });
    h.emit({ status: 'done' });
    await flush();
    expect(h.state().findings.status).toBe('error');
    expect(h.state().findings.error).toEqual({ code: 'server.error', args: [] });
  });
});

describe('report analysis', () => {
  const graph = { ...goldenGraphResponse(), analysisRevision: 1 };
  const findings = { ...findingsResponse([finding(1)]), analysisRevision: 1 };
  const nextGraph = {
    ...graph,
    analysisRevision: 2,
    graph: { ...graph.graph, project: { ...graph.graph.project, name: 'Reanalyzed' } },
  };
  const nextFindings = { ...findingsResponse([finding(1), finding(2)]), analysisRevision: 2 };

  it.each([1, 2, undefined])('uses graph labels only at the same revision (graph revision %s)', async (revision) => {
    const node = graph.graph.nodes[0]!;
    const list = [finding(1, { nodeId: node.id })];
    const { apiVersion, diagnostics } = findings;
    const compact = { apiVersion, analysisRevision: 1, findings: list, diagnostics, graphLabels: true };
    const loadedGraph = revision === undefined ? goldenGraphResponse() : { ...graph, analysisRevision: revision };
    const full = findingsResponse(list, {
      analysisRevision: revision,
      nodes: { [node.id]: { title: 'Full response label', kind: node.kind, file: node.file } },
    });
    const pendingGraph = deferred<typeof loadedGraph>();
    const h = await started({
      graph: () => pendingGraph.promise,
      pairedFindings: async () => compact,
      findings: async () => full,
    });
    expect(h.state().findings.data).toBeNull();
    expect(h.api.findings).not.toHaveBeenCalled();

    pendingGraph.resolve(loadedGraph);
    await flush();
    expect(h.api.pairedFindings).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(revision === 1 ? 0 : 1);
    expect(h.state().findings.data?.nodes[node.id]?.title).toBe(revision === 1 ? node.title : 'Full response label');
    expect(h.state().reportAnalysis?.graph ?? null).toEqual(revision === undefined ? null : loadedGraph);
  });

  it('bounds retries and keeps the prior report when even full fallback stays mismatched', async () => {
    const h = await started({ graph: async () => graph, pairedFindings: async () => findings, findings: async () => nextFindings });
    const { apiVersion, diagnostics } = findings;
    h.api.pairedFindings!.mockResolvedValue({ apiVersion, diagnostics, findings: nextFindings.findings, graphLabels: true, analysisRevision: 2 });
    h.emit({ status: 'done' });
    await flush();

    expect(h.api.graph).toHaveBeenCalledTimes(3);
    expect(h.api.pairedFindings).toHaveBeenCalledTimes(3);
    expect(h.api.findings).toHaveBeenCalledTimes(2);
    expect(h.state().findings.data).toBe(nextFindings);
    expect(h.state().reportAnalysis).toEqual({ graph, findings });
  });

  for (const first of ['graph', 'findings'] as const) {
    it(`keeps the previous report pair when ${first} refreshes first`, async () => {
      const h = await started({ graph: async () => graph, findings: async () => findings });
      const slowGraph = deferred<typeof graph>();
      const slowFindings = deferred<typeof findings>();
      h.api.graph.mockReturnValueOnce(first === 'graph' ? Promise.resolve(nextGraph) : slowGraph.promise);
      h.api.findings.mockReturnValueOnce(first === 'findings' ? Promise.resolve(nextFindings) : slowFindings.promise);
      h.emit({ status: 'done' });
      await flush();
      expect(h.state()[first].data).toBe(first === 'graph' ? nextGraph : nextFindings);
      expect(h.state().reportAnalysis).toEqual({ graph, findings });

      slowGraph.resolve(nextGraph);
      slowFindings.resolve(nextFindings);
      await flush();
      expect(h.state().reportAnalysis).toEqual({ graph: nextGraph, findings: nextFindings });
    });
  }

  it('keeps the report available after a partial failure until a complete refresh succeeds', async () => {
    const h = await started({ graph: async () => graph, findings: async () => findings });
    h.api.graph.mockResolvedValueOnce(nextGraph);
    h.api.findings.mockRejectedValueOnce(new ApiError('server.error', [], 500));
    h.emit({ status: 'done' });
    await flush();
    expect(h.state().findings.status).toBe('error');
    expect(reportAvailable(h.state())).toBe(true);
    expect(h.state().reportAnalysis).toEqual({ graph, findings });

    h.api.findings.mockResolvedValueOnce(nextFindings);
    h.emit({ jobId: 'record-done', kind: 'record', status: 'done' });
    await flush();
    expect(h.state().findings.data).toBe(nextFindings);
    expect(h.state().reportAnalysis).toEqual({ graph, findings });

    h.api.graph.mockResolvedValueOnce(nextGraph);
    h.api.findings.mockResolvedValueOnce(nextFindings);
    h.emit({ jobId: 'analyze-done', status: 'done' });
    await flush();
    expect(h.state().reportAnalysis).toEqual({ graph: nextGraph, findings: nextFindings });
  });

  it('does not publish a report from different analyses before the event stream connects', async () => {
    const newNode = { ...graph.graph.nodes[0]!, id: 'new-analysis-node' };
    const newerGraph = { ...nextGraph, graph: { ...graph.graph, nodes: [...graph.graph.nodes, newNode] } };
    const newerFindings = { ...findingsResponse([finding(2, { nodeId: newNode.id })]), analysisRevision: 2 };
    // Boot reads the old graph just before another analysis completes. The
    // findings endpoint then reads the new graph, before SSE can report the job.
    const h = harness({ graph: async () => newerGraph, findings: async () => newerFindings });
    h.api.graph.mockResolvedValueOnce(graph);
    h.store.start();
    await flush();
    const pair = h.state().reportAnalysis;
    expect(pair).toEqual({ graph: newerGraph, findings: newerFindings });
    expect(pair?.graph.graph.nodes.map((node) => node.id)).toContain(newNode.id);
  });

  for (const unavailable of ['graph', 'findings'] as const) {
    it(`retries startup when ${unavailable} returns 409 and the other read sees the first revision`, async () => {
      const h = harness({ graph: async () => graph, findings: async () => findings });
      h.api[unavailable].mockRejectedValueOnce(notReady(409));
      h.store.start();
      await flush();

      expect(h.state().conn).toBe('connecting');
      expect(h.state().reportAnalysis).toEqual({ graph, findings });
      expect(h.api.graph).toHaveBeenCalledTimes(2);
      expect(h.api.findings).toHaveBeenCalledTimes(2);
    });
  }

  for (const timing of ['during', 'after'] as const) {
    it(`catches up on first live ${timing} unavailable startup reads without a terminal job event`, async () => {
      const pendingFindings = deferred<typeof findings>();
      const h = harness({
        graph: async () => graph,
        findings: async () => findings,
        session: async () => session(),
      });
      h.api.session.mockResolvedValueOnce(session({ jobs: { running: runningJob() } }));
      h.api.graph.mockRejectedValueOnce(notReady(409));
      h.api.findings.mockReturnValueOnce(pendingFindings.promise);
      h.store.start();
      await flush();
      expect(h.state().reportAnalysis).toBeNull();

      if (timing === 'during') h.sse.handlers!.onState('live');
      pendingFindings.reject(notReady(409));
      await flush();
      if (timing === 'after') {
        expect(h.api.graph).toHaveBeenCalledTimes(1);
        h.sse.handlers!.onState('live');
        await flush();
      }

      expect(h.state().reportAnalysis).toEqual({ graph, findings });
      expect(h.state().job).toBeNull();
      expect(h.api.graph).toHaveBeenCalledTimes(2);
      expect(h.api.findings).toHaveBeenCalledTimes(2);
    });
  }

  it('keeps a single bootstrap read when first live arrives while a valid pair is pending', async () => {
    const pendingGraph = deferred<typeof graph>();
    const h = await started({ graph: () => pendingGraph.promise, findings: async () => findings });
    h.sse.handlers!.onState('live');
    pendingGraph.resolve(graph);
    await flush();

    expect(h.state().reportAnalysis).toEqual({ graph, findings });
    expect(h.api.graph).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(1);
    expect(h.api.session).toHaveBeenCalledTimes(1);
  });

  it('starts another job after first live clears a missed job completion with a recovered report pair', async () => {
    const h = harness({ graph: async () => graph, findings: async () => findings });
    h.api.session.mockResolvedValueOnce(session({ jobs: { running: runningJob() } }));
    h.api.graph.mockRejectedValueOnce(notReady(409));
    h.store.start();
    await flush();

    expect(h.state().reportAnalysis).toEqual({ graph, findings });
    expect(h.state().job).toMatchObject({ id: 'j1', status: 'running' });
    await h.store.startJob('analyze');
    expect(h.api.startJob).not.toHaveBeenCalled();

    h.sse.handlers!.onState('live');
    await flush();
    expect(h.api.session).toHaveBeenCalledTimes(2);
    expect(h.state().job).toBeNull();
    expect(h.api.graph).toHaveBeenCalledTimes(2);
    expect(h.api.findings).toHaveBeenCalledTimes(2);
    expect(h.state().reportAnalysis).toEqual({ graph, findings });

    await h.store.startJob('analyze');
    expect(h.api.startJob).toHaveBeenCalledExactlyOnceWith('analyze');
    expect(h.state().job).toMatchObject({ id: 'j-new', status: 'queued' });
  });

  it('keeps a job active when the session still reports it on first live', async () => {
    const h = await started({
      graph: async () => graph,
      findings: async () => findings,
      session: async () => session({ jobs: { running: runningJob({ step: 'read' }) } }),
    });
    h.api.session.mockResolvedValue(session({ jobs: { running: runningJob({ step: 'link' }) } }));
    h.sse.handlers!.onState('live');
    await flush();

    expect(h.api.session).toHaveBeenCalledTimes(2);
    expect(h.state().job).toMatchObject({ id: 'j1', status: 'running', step: 'link' });
    await h.store.startJob('analyze');
    expect(h.api.startJob).not.toHaveBeenCalled();
    expect(h.api.graph).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(1);
  });

  it('unblocks the next job when cancel confirms a missed startup job already ended', async () => {
    const h = harness({ graph: async () => graph, findings: async () => findings });
    h.api.session.mockResolvedValueOnce(session({ jobs: { running: runningJob() } }));
    h.api.session.mockRejectedValueOnce(new ApiError('network.down', [], 0));
    h.api.cancel.mockRejectedValueOnce(new ApiError('job.finished', [], 409));
    h.store.start();
    await flush();

    h.sse.handlers!.onState('live');
    await flush();
    expect(h.state().reportAnalysis).toEqual({ graph, findings });
    expect(h.state().notice?.code).toBe('network.down');
    expect(h.state().job).toMatchObject({ id: 'j1', status: 'running' });

    await h.store.cancelJob();
    await flush();
    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith('j1');
    expect(h.api.session).toHaveBeenCalledTimes(3);
    expect(h.state().session?.jobs.running).toBeNull();

    await h.store.startJob('analyze');
    expect(h.api.startJob).toHaveBeenCalledExactlyOnceWith('analyze');
  });

  for (const running of [null, runningJob()]) {
    it(`keeps a newer SSE job when the first-live session reports ${running === null ? 'no job' : 'the old job'}`, async () => {
      const h = await started({
        graph: async () => graph,
        findings: async () => findings,
        session: async () => session({ jobs: { running: runningJob() } }),
      });
      const pendingSession = deferred<ReturnType<typeof session>>();
      h.api.session.mockReturnValueOnce(pendingSession.promise);
      h.sse.handlers!.onState('live');
      await flush();
      expect(h.api.session).toHaveBeenCalledTimes(2);

      h.emit({ jobId: 'j2', kind: 'test', status: 'running', step: 'tests' });
      pendingSession.resolve(session({ jobs: { running } }));
      await flush();

      expect(h.state().job).toMatchObject({ id: 'j2', kind: 'test', status: 'running', step: 'tests' });
      expect(h.api.graph).toHaveBeenCalledTimes(1);
      expect(h.api.findings).toHaveBeenCalledTimes(1);
    });
  }

  it('reconciles an active bootstrap job even if first live arrives before the session response', async () => {
    const h = harness({ graph: async () => graph, findings: async () => findings });
    const pendingSession = deferred<ReturnType<typeof session>>();
    h.api.session.mockReturnValueOnce(pendingSession.promise);
    h.store.start();
    h.sse.handlers!.onState('live');
    pendingSession.resolve(session({ jobs: { running: runningJob() } }));
    await flush();

    expect(h.api.session).toHaveBeenCalledTimes(2);
    expect(h.state().job).toBeNull();
    expect(h.state().reportAnalysis).toEqual({ graph, findings });
    expect(h.api.graph).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(1);
  });

  it('checks once on first live when both reads still return 409', async () => {
    const h = await started({
      graph: async () => {
        throw notReady(409);
      },
      findings: async () => {
        throw notReady(409);
      },
    });
    expect(h.api.graph).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(1);
    h.sse.handlers!.onState('live');
    await flush();
    await h.clock.advance(60_000);

    expect(h.state().reportAnalysis).toBeNull();
    expect(h.api.graph).toHaveBeenCalledTimes(2);
    expect(h.api.findings).toHaveBeenCalledTimes(2);
    expect(h.clock.pending).toBe(0);
  });

  for (const stale of ['graph', 'findings'] as const) {
    it(`keeps the previous pair on reconnect when ${stale} is stale despite unchanged node IDs`, async () => {
      const h = await started({ graph: async () => graph, findings: async () => findings });
      h.sse.handlers!.onState('live');
      h.sse.handlers!.onState('down');
      h.api.graph.mockResolvedValue(stale === 'graph' ? graph : nextGraph);
      h.api.findings.mockResolvedValue(stale === 'findings' ? findings : nextFindings);
      h.sse.handlers!.onState('live');
      await flush();

      expect(h.api.graph).toHaveBeenCalledTimes(3);
      expect(h.api.findings).toHaveBeenCalledTimes(3);
      expect(h.state().reportAnalysis).toEqual({ graph, findings });

      h.sse.handlers!.onState('down');
      h.api.graph.mockResolvedValue(nextGraph);
      h.api.findings.mockResolvedValue(nextFindings);
      h.sse.handlers!.onState('live');
      await flush();
      expect(h.state().reportAnalysis).toEqual({ graph: nextGraph, findings: nextFindings });
    });
  }

  it('loads legacy responses into workspace slots while leaving the report unavailable', async () => {
    const h = await started();
    expect(h.state().graph.status).toBe('ready');
    expect(h.state().findings.status).toBe('ready');
    expect(reportAvailable(h.state())).toBe(false);
    expect(h.api.graph).toHaveBeenCalledTimes(1);
    expect(h.api.findings).toHaveBeenCalledTimes(1);
  });

  it('loads the first published graph for the report when recording supplies the analysis', async () => {
    const h = harness({ graph: async () => graph, findings: async () => findings });
    h.api.graph.mockRejectedValueOnce(notReady(409));
    h.api.findings.mockRejectedValueOnce(notReady(409));
    h.store.start();
    await flush();
    expect(reportAvailable(h.state())).toBe(false);
    h.emit({ kind: 'record', status: 'done' });
    await flush();
    expect(h.state().reportAnalysis).toEqual({ graph, findings });
    expect(h.api.recording).toHaveBeenCalledTimes(1);
  });

  it('updates report findings only when a standalone response matches the report graph', async () => {
    const matching = { ...findingsResponse([finding(1, { ignored: true })]), analysisRevision: 1 };
    const req = { rule: 'no-json-on-204' as const, file: matching.findings[0]!.file };
    const h = await started({
      graph: async () => graph,
      findings: async () => findings,
      ignore: async () => matching,
      unignore: async () => nextFindings,
    });
    await h.store.ignore(req);
    expect(h.state().reportAnalysis).toEqual({ graph, findings: matching });
    await h.store.unignore(req);
    expect(h.state().findings.data).toBe(nextFindings);
    expect(h.state().reportAnalysis).toEqual({ graph, findings: matching });

    h.api.findings.mockResolvedValueOnce(nextFindings);
    h.emit({ kind: 'test', status: 'done' });
    await flush();
    expect(h.state().reportAnalysis).toEqual({ graph, findings: matching });

    h.emit({ kind: 'test', status: 'done' });
    await flush();
    expect(h.state().reportAnalysis).toEqual({ graph, findings });
  });
});

describe('starting and cancelling a job (E105, E106)', () => {
  it('E105 happy-path: startJob(record) sends ONE request, the job is `queued` right away, then the stream takes over', async () => {
    const h = await started();
    await h.store.startJob('record');
    expect(h.api.startJob).toHaveBeenCalledTimes(1);
    expect(h.api.startJob).toHaveBeenCalledWith('record');
    expect(h.state().job).toEqual({ id: 'j-new', kind: 'record', status: 'queued', step: null, error: null });
    expect(h.state().busy).toBe(false);
    expect(h.state().notice).toBeNull();
    h.emit({ jobId: 'j-new', kind: 'record', status: 'running', step: 'record' });
    expect(h.state().job).toMatchObject({ id: 'j-new', status: 'running', step: 'record' });
  });

  it('E105 a double click is ONE request (two calls in the same tick; also two different kinds); `busy` is true while it is in flight', async () => {
    const d = deferred<{ jobId: string }>();
    const h = await started({ startJob: () => d.promise });
    const p1 = h.store.startJob('record');
    const p2 = h.store.startJob('record');
    const p3 = h.store.startJob('test');
    expect(h.state().busy).toBe(true);
    d.resolve({ jobId: 'j-new' });
    await Promise.all([p1, p2, p3]);
    expect(h.api.startJob).toHaveBeenCalledTimes(1);
    expect(h.state().busy).toBe(false);
  });

  it('E105 a job event that arrives BEFORE the POST answer is not overwritten by `queued`', async () => {
    const d = deferred<{ jobId: string }>();
    const h = await started({ startJob: () => d.promise });
    const p = h.store.startJob('analyze');
    h.emit({ jobId: 'j-new', kind: 'analyze', status: 'running', step: 'read' });
    d.resolve({ jobId: 'j-new' });
    await p;
    expect(h.state().job).toMatchObject({ id: 'j-new', status: 'running', step: 'read' });
  });

  it('E105 while a job is known to run, a start sends nothing', async () => {
    const h = await started({ session: async () => session({ jobs: { running: runningJob() } }) });
    await h.store.startJob('analyze');
    expect(h.api.startJob).not.toHaveBeenCalled();
  });

  it('E106 trust not granted: `test` and `record` send nothing; `analyze` works', async () => {
    const h = await started({ session: async () => session({ trust: { granted: false } }) });
    await h.store.startJob('test');
    await h.store.startJob('record');
    expect(h.api.startJob).not.toHaveBeenCalled();
    await h.store.startJob('analyze');
    expect(h.api.startJob).toHaveBeenCalledTimes(1);
  });

  it('E106 a stale page (it thinks trust is granted) gets 403 trust.required: the same message as the disabled button, and the session is loaded again', async () => {
    const h = await started({
      startJob: async () => {
        throw new ApiError('trust.required', [], 403);
      },
    });
    const before = h.api.session.mock.calls.length;
    await h.store.startJob('record');
    expect(h.state().notice).toEqual({ code: 'trust.required', args: [] });
    expect(h.state().busy).toBe(false);
    expect(h.state().job).toBeNull();
    await flush();
    expect(h.api.session.mock.calls.length).toBe(before + 1);
  });

  it('E105 another tab or the CLI started a job (409 job.busy): a calm notice, and the session is loaded again so the running job shows', async () => {
    let n = 0;
    const h = await started({
      startJob: async () => {
        throw new ApiError('job.busy', [], 409);
      },
      session: async () => session(n++ === 0 ? {} : { jobs: { running: runningJob({ id: 'other', kind: 'test', step: 'tests' }) } }),
    });
    await h.store.startJob('analyze');
    await flush();
    expect(h.state().notice).toEqual({ code: 'job.busy', args: [] });
    expect(h.state().job).toMatchObject({ id: 'other', kind: 'test', status: 'running' });
  });

  it('E103 starting a job while the server is down: a notice `network.down`, not stuck in `busy`', async () => {
    const h = await started({
      startJob: async () => {
        throw new ApiError('network.down', [], 0);
      },
    });
    await h.store.startJob('analyze');
    expect(h.state().notice).toEqual({ code: 'network.down', args: [] });
    expect(h.state().busy).toBe(false);
  });

  it('E105 a failed start with any other code keeps its code + args in the notice (r. code + args, never finished text)', async () => {
    const h = await started({
      startJob: async () => {
        throw new ApiError('job.stuck', ['<img src=x>'], 409);
      },
    });
    await h.store.startJob('analyze');
    expect(h.state().notice).toEqual({ code: 'job.stuck', args: ['<img src=x>'] });
  });

  it('E105 a new action clears the old notice; dismissNotice clears it too', async () => {
    let fail = true;
    const h = await started({
      startJob: async () => {
        if (fail) throw new ApiError('job.busy', [], 409);
        return { jobId: 'j-new' };
      },
    });
    await h.store.startJob('analyze');
    expect(h.state().notice).not.toBeNull();
    h.store.dismissNotice();
    expect(h.state().notice).toBeNull();
    await h.store.startJob('analyze');
    expect(h.state().notice).not.toBeNull();
    fail = false;
    h.emit({ status: 'done' }); // the busy job ended
    await flush();
    await h.store.startJob('analyze');
    expect(h.state().notice).toBeNull();
  });

  it('E105 cancel: ONE request for the running job (double click too); the stream then says `cancelled` and the data is loaded again', async () => {
    const h = await started();
    h.emit({ jobId: 'jc', kind: 'record', status: 'running', step: 'record' });
    await Promise.all([h.store.cancelJob(), h.store.cancelJob()]);
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
    expect(h.api.cancel).toHaveBeenCalledWith('jc');
    const before = h.api.findings.mock.calls.length;
    h.emit({ jobId: 'jc', kind: 'record', status: 'cancelled', step: null });
    await flush();
    expect(h.state().job?.status).toBe('cancelled');
    expect(h.api.findings.mock.calls.length).toBe(before + 1);
  });

  it('E105 cancel with no job, or with a finished job, sends nothing', async () => {
    const h = await started();
    await h.store.cancelJob();
    h.emit({ status: 'done' });
    await flush();
    await h.store.cancelJob();
    expect(h.api.cancel).not.toHaveBeenCalled();
  });

  it('E105 cancel AFTER the job finished (409 job.finished) is shown calmly: a notice, no throw, the session is loaded again', async () => {
    const h = await started({
      cancel: async () => {
        throw new ApiError('job.finished', [], 409);
      },
    });
    h.emit({ status: 'running' });
    const before = h.api.session.mock.calls.length;
    await expect(h.store.cancelJob()).resolves.toBeUndefined();
    expect(h.state().notice).toEqual({ code: 'job.finished', args: [] });
    expect(h.state().busy).toBe(false);
    await flush();
    expect(h.api.session.mock.calls.length).toBe(before + 1);
  });

  it('E105 cancel of a job the server does not know (404 not.found) is a notice too', async () => {
    const h = await started({
      cancel: async () => {
        throw new ApiError('not.found', [], 404);
      },
    });
    h.emit({ status: 'running' });
    await h.store.cancelJob();
    expect(h.state().notice).toEqual({ code: 'not.found', args: [] });
  });
});

describe('"Bukan bug" and undo (E111)', () => {
  const req = { rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 } as const;

  it('E111 happy-path: ignore sends {rule, file, line} and the server answer REPLACES the list', async () => {
    const h = await started();
    await h.store.ignore(req);
    expect(h.api.ignore).toHaveBeenCalledWith(req);
    expect(h.state().findings.data).toEqual(findingsResponse([finding(1, { ignored: true })]));
    expect(h.state().findings.status).toBe('ready');
    expect(h.state().notice).toBeNull();
  });

  it('E111 NOT optimistic: while the request is in flight the list is exactly what it was (same object)', async () => {
    const d = deferred<any>();
    const h = await started({ ignore: () => d.promise });
    const before = h.state().findings;
    const p = h.store.ignore(req);
    await flush();
    expect(h.state().findings).toBe(before);
    expect(h.state().findings.data?.findings[0]?.ignored).toBe(false);
    d.resolve(findingsResponse([finding(1, { ignored: true })]));
    await p;
    expect(h.state().findings.data?.findings[0]?.ignored).toBe(true);
  });

  it('E111 a double click is ONE request; after it is done a second click is allowed (the server is idempotent and the list stays the same)', async () => {
    const d = deferred<any>();
    let first = true;
    const h = await started({
      ignore: () => {
        if (first) {
          first = false;
          return d.promise;
        }
        return Promise.resolve(findingsResponse([finding(1, { ignored: true })]));
      },
    });
    const p1 = h.store.ignore(req);
    const p2 = h.store.ignore(req);
    d.resolve(findingsResponse([finding(1, { ignored: true })]));
    await Promise.all([p1, p2]);
    expect(h.api.ignore).toHaveBeenCalledTimes(1);
    await h.store.ignore(req);
    expect(h.api.ignore).toHaveBeenCalledTimes(2);
    expect(h.state().findings.data?.findings[0]?.ignored).toBe(true);
  });

  it('E111 undo: unignore sends the same shape and the answer replaces the list; a finding without `line` is sent without a `line` key at all', async () => {
    const h = await started();
    await h.store.ignore(req);
    await h.store.unignore({ rule: 'no-json-on-204', file: 'client/src/f1.js' });
    expect(h.api.unignore.mock.calls[0]![0]).toStrictEqual({ rule: 'no-json-on-204', file: 'client/src/f1.js' });
    expect(h.state().findings.data?.findings[0]?.ignored).toBe(false);
  });

  it('E111 409 ignore.unreadable | ignore.full | ignore.unwritable: a notice with that code, the list is untouched, nothing is stuck', async () => {
    for (const code of ['ignore.unreadable', 'ignore.full', 'ignore.unwritable']) {
      const h = await started({
        ignore: async () => {
          throw new ApiError(code, [], 409);
        },
      });
      const before = h.state().findings;
      await h.store.ignore(req);
      expect(h.state().notice, code).toEqual({ code, args: [] });
      expect(h.state().findings, code).toBe(before);
      await h.store.ignore(req); // not stuck: a second try goes out
      expect(h.api.ignore).toHaveBeenCalledTimes(2);
    }
  });

  it('E111 an answer that is not a valid findings list never replaces the list (response.invalid is a notice)', async () => {
    const h = await started({
      ignore: async () => {
        throw new ApiError('response.invalid', [], 200);
      },
    });
    const before = h.state().findings;
    await h.store.ignore(req);
    expect(h.state().findings).toBe(before);
    expect(h.state().notice).toEqual({ code: 'response.invalid', args: [] });
  });
});

describe('bootstrap: E100, E101, E118 and the first request', () => {
  const T = newToken();
  function boot(hash: string, o: { stream?: any; session?: FakeStorage; fetch?: typeof fetch } = {}) {
    const hist = new FakeHistory();
    const f = fakeFetch(() => new Response('{}', { status: 500 }));
    const storage = o.session ?? new FakeStorage();
    const r = bootstrap({ loc: fakeLoc(hash), hist: asHistory(hist), session: storage, fetch: o.fetch ?? f.fetch, ...(o.stream ? { stream: o.stream } : {}) });
    return { r, hist, storage, seen: f.seen };
  }

  it('E100 no fragment and nothing stored: `noToken`, NO request at all, nothing stored', async () => {
    const { r, storage, seen } = boot('');
    expect(r).toEqual({ kind: 'noToken' });
    await flush();
    expect(seen).toEqual([]);
    expect(storage.sets).toEqual([]);
  });

  it('E101 a malformed fragment: `noToken`, no request, nothing stored', async () => {
    for (const h of [`#t=${T.slice(0, 42)}`, `#t=${T}&t=${T}`, `#t=${T.slice(0, 40)}%41%41`]) {
      const { r, storage, seen } = boot(h);
      expect(r, h).toEqual({ kind: 'noToken' });
      await flush();
      expect(seen, h).toEqual([]);
      expect(storage.sets, h).toEqual([]);
    }
  });

  it('E118 a browser that cannot stream (no ReadableStream, no fetch, no TextDecoder): `unsupported` even with a good token, no request, and the fragment is left alone', async () => {
    for (const missing of ['fetch', 'ReadableStream', 'TextDecoder']) {
      const stream: any = { fetch: () => 1, ReadableStream: class {}, TextDecoder: class {}, [missing]: undefined };
      const { r, hist, storage, seen } = boot(`#t=${T}`, { stream });
      expect(r, missing).toEqual({ kind: 'unsupported' });
      await flush();
      expect(seen).toEqual([]);
      expect(hist.calls).toEqual([]);
      expect(storage.sets).toEqual([]);
    }
  });

  it('happy-path: a good fragment gives `ready` with the token and a store that has not asked anything yet; `start()` then sends session with `Authorization: Bearer <token>`, credentials omit, same-origin relative urls, and the token is in no url', async () => {
    const f = fakeFetch((s) => {
      if (s.url === '/api/events') return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      if (s.url === '/api/session') return jsonResponse(200, session());
      if (s.url === '/api/findings') return jsonResponse(200, findingsResponse([finding(1)]));
      if (s.url === '/api/graph') return jsonResponse(200, goldenGraphResponse());
      return jsonResponse(404, { error: { code: 'not.ready', args: [] } });
    });
    const { r, hist, storage } = boot(`#t=${T}`, { fetch: f.fetch });
    if (r.kind !== 'ready') throw new Error(`expected ready, got ${r.kind}`);
    expect(r.token).toBe(T);
    expect(hist.calls).toHaveLength(1);
    expect(storage.values()).toEqual([T]);
    expect(r.store.getState().phase).toBe('starting');
    expect(f.seen).toEqual([]); // nothing before start()
    r.store.start();
    await flush();
    expect(r.store.getState().phase).toBe('ready');
    expect(r.store.getState().findings.status).toBe('ready');
    expect(f.seen.length).toBeGreaterThanOrEqual(4);
    for (const s of f.seen) {
      expect(s.url.startsWith('/api/'), s.url).toBe(true);
      expect(s.url).not.toContain(T);
      expect(s.headers.get('authorization')).toBe(`Bearer ${T}`);
      expect(s.credentials).toBe('omit');
    }
    expect(f.seen.some((s) => s.url === '/api/events')).toBe(true);
    r.store.stop();
  });

  it('D-W2 a reload (no fragment, the token is in the tab\'s storage) is `ready` again with the same token', () => {
    const storage = new FakeStorage();
    expect(boot(`#t=${T}`, { session: storage }).r.kind).toBe('ready');
    const again = boot('', { session: storage });
    expect(again.r.kind).toBe('ready');
    expect((again.r as any).token).toBe(T);
    expect(again.hist.calls).toEqual([]);
  });
});

// M4.3c u22 (spec 5.2, "loading -> indicator"): the Test tab can only show its loading state if the store says `loading` while the `tests` request is in flight
// (the `Slot` contract: "`loading` = ... the request is in flight"). Tests are asked once at start-up (5.2a) and again after every finished `test` job.
describe('u22: the tests slot while its request is in flight', () => {
  const run = (): any => ({ apiVersion: 1, tests: { totals: { tests: 0 } } });
  it('idle -> loading while the request is open -> ready with the answer', async () => {
    const d = deferred<any>();
    const h = await started({ tests: () => d.promise });
    expect(h.api.tests).toHaveBeenCalledTimes(1); // the load request (5.2a), still open
    expect(h.state().tests).toEqual({ status: 'loading', data: null, error: null });
    d.resolve(run());
    await flush();
    expect(h.state().tests).toEqual({ status: 'ready', data: run(), error: null });
  });
  it('a 404 / 409 `not.ready` answer goes back to idle (nothing to show), any other failure is an error', async () => {
    const h = await started();
    h.emit({ kind: 'test', status: 'done' });
    await flush();
    expect(h.state().tests).toEqual({ status: 'idle', data: null, error: null });
    const h2 = await started({ tests: async () => { throw new ApiError('server.error', [], 500); } });
    h2.emit({ kind: 'test', status: 'done' });
    await flush();
    expect(h2.state().tests.status).toBe('error');
    expect(h2.state().tests.error?.code).toBe('server.error');
  });
  it('a second load keeps the old result on screen (no flash of `loading` over data)', async () => {
    const d2 = deferred<any>();
    let n = 0;
    const h = await started({ tests: () => (++n === 1 ? Promise.resolve(run()) : d2.promise) });
    expect(h.state().tests.status).toBe('ready'); // answered at load (5.2a)
    h.emit({ kind: 'test', status: 'done' });
    await flush();
    expect(h.api.tests).toHaveBeenCalledTimes(2);
    expect(h.state().tests.status).toBe('ready');
    expect(h.state().tests.data).toEqual(run());
    d2.resolve({ apiVersion: 1, tests: { totals: { tests: 1 } } });
    await flush();
    expect((h.state().tests.data as any).tests.totals.tests).toBe(1);
  });
});

// M4.3c u22 round 2 (spec 5.2a): the page asks for tests once at load.
describe('u22 r2: tests at load', () => {
  it('a 404 / 409 `not.ready` answer at load is slot idle (no error, no notice)', async () => {
    for (const status of [404, 409]) {
      const h = await started({ tests: async () => { throw notReady(status); } });
      expect(h.api.tests).toHaveBeenCalledTimes(1);
      expect(h.state().tests).toEqual({ status: 'idle', data: null, error: null });
      expect(h.state().notice).toBeNull();
    }
  });
  it('an answer at load fills the slot', async () => {
    const h = await started({ tests: async () => ({ apiVersion: 1, tests: { totals: { tests: 4 } } }) });
    expect((h.state().tests.data as any).tests.totals.tests).toBe(4);
    expect(h.state().tests.status).toBe('ready');
  });
  it('the load request does not wait for the graph: it is sent while the graph is still pending', async () => {
    const g = deferred<any>();
    const h = harness({ graph: () => g.promise });
    h.store.start();
    await flush();
    expect(h.api.tests).toHaveBeenCalledTimes(1);
    g.resolve(goldenGraphResponse());
    await flush();
    expect(h.api.tests).toHaveBeenCalledTimes(1);
  });
  it('a late load answer does not overwrite a newer answer of a finished test job (seq rule)', async () => {
    const load = deferred<any>();
    let n = 0;
    const h = harness({ tests: () => (++n === 1 ? load.promise : Promise.resolve({ apiVersion: 1, tests: { totals: { tests: 2 } } })) });
    h.store.start();
    await flush();
    expect(h.state().tests.status).toBe('loading');
    h.emit({ kind: 'test', status: 'done' });
    await flush();
    expect((h.state().tests.data as any).tests.totals.tests).toBe(2);
    load.resolve({ apiVersion: 1, tests: { totals: { tests: 1 } } });
    await flush();
    expect((h.state().tests.data as any).tests.totals.tests, 'the old load answer was dropped').toBe(2);
    expect(h.api.tests).toHaveBeenCalledTimes(2);
  });
});

// M4.3c u23 (spec 5.3, "loading and error follow the Test tab"): "Alur yang direkam" has a loading line, so the `recording` slot says `loading` while its request is in flight
// and nothing is on screen yet (the same rule as `tests` above). The recording is asked once right after the graph, and again after a finished `record` job.
describe('u23: the recording slot while its request is in flight', () => {
  const rec = (): any => ({ apiVersion: 1, recording: { flows: [] } });
  it('idle -> loading while the request is open -> ready with the answer', async () => {
    const d = deferred<any>();
    const h = await started({ recording: () => d.promise });
    expect(h.api.recording).toHaveBeenCalledTimes(1);
    expect(h.state().recording).toEqual({ status: 'loading', data: null, error: null });
    d.resolve(rec());
    await flush();
    expect(h.state().recording).toEqual({ status: 'ready', data: rec(), error: null });
  });
  it('publishes the first graph and the recording loading state together', async () => {
    const pending = deferred<any>();
    const h = harness({ recording: () => pending.promise });
    const firstReady: AppState['recording']['status'][] = [];
    const off = h.store.subscribe(() => {
      const state = h.state();
      if (state.graph.status === 'ready' && firstReady.length === 0) firstReady.push(state.recording.status);
    });
    h.store.start();
    await flush();
    off();
    expect(firstReady).toEqual(['loading']);
    expect(h.api.recording).toHaveBeenCalledTimes(1);
    pending.resolve(rec());
    await flush();
  });
  it('a 404 `not.ready` goes back to idle, any other failure is an error', async () => {
    const h = await started({ recording: async () => { throw notReady(404); } });
    expect(h.state().recording).toEqual({ status: 'idle', data: null, error: null });
    const h2 = await started({ recording: async () => { throw new ApiError('server.error', [], 500); } });
    expect(h2.state().recording.status).toBe('error');
    expect(h2.state().recording.error?.code).toBe('server.error');
  });
  it('after a finished `record` job the old recording stays on screen while the new one loads (no flash of `loading` over data)', async () => {
    const d2 = deferred<any>();
    let n = 0;
    const h = await started({ recording: () => (++n === 1 ? Promise.resolve(rec()) : d2.promise) });
    expect(h.state().recording.status).toBe('ready');
    h.emit({ kind: 'record', status: 'done' });
    await flush();
    expect(h.api.recording).toHaveBeenCalledTimes(2);
    expect(h.state().recording.status).toBe('ready');
    expect(h.state().recording.data).toEqual(rec());
    d2.resolve({ apiVersion: 1, recording: { flows: [1] } });
    await flush();
    expect((h.state().recording.data as any).recording.flows).toEqual([1]);
  });
});

describe('a delayed compact refresh cannot undo a successful mutation', () => {
  it.each(['ignore', 'unignore'] as const)('keeps %s in the workspace and report after graph arrives', async (action) => {
    const graph = { ...goldenGraphResponse(), analysisRevision: 1 };
    const before = findingsResponse([finding(1, { ignored: action === 'unignore' })], { analysisRevision: 1 });
    const after = findingsResponse([finding(1, { ignored: action === 'ignore' })], { analysisRevision: 1 });
    const h = await started({ graph: async () => graph, findings: async () => before });
    const snapshot = h.state().reportAnalysis;
    expect(snapshot?.findings).toBe(before);
    const slow = deferred<typeof graph>();
    h.api.graph.mockReturnValueOnce(slow.promise);
    const { apiVersion, diagnostics, findings } = before;
    const pairedFindings = vi.fn(async () => ({ apiVersion, diagnostics, findings, graphLabels: true, analysisRevision: 1 }));
    Object.assign(h.api, { pairedFindings });
    h.emit({ status: 'done' });
    await flush();
    expect(pairedFindings).toHaveBeenCalledTimes(1);
    h.api[action].mockResolvedValueOnce(after);
    await h.store[action]({ rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 });
    expect(h.state().findings.data).toBe(after);
    slow.resolve(graph);
    await flush();
    expect(h.state().findings.data).toBe(after);
    expect(h.state().reportAnalysis?.findings).toBe(after);
    expect(snapshot?.findings.findings[0]?.ignored).toBe(action === 'unignore');
  });
});

it('uses the same location and evidence labels as the serialized full response for __proto__', async () => {
  const graph = { ...goldenGraphResponse(), analysisRevision: 1 };
  const id = '__proto__';
  graph.graph.nodes = [{ ...graph.graph.nodes[0]!, id, title: 'Location' }];
  graph.graph.flows = [{ ...graph.graph.flows[0]!, id, name: 'Flow' }];
  const list = [finding(1, { nodeId: id, flowId: id, evidence: [{ kind: 'graph', ref: id }] })];
  const raw = findingsResponse(list, { analysisRevision: 1, ...findingLabels(graph.graph, list) });
  const full = FindingsResponseSchema.parse(JSON.parse(JSON.stringify(FindingsResponseSchema.parse(raw))));
  const h = await started({ graph: async () => graph, findings: async () => full });
  const { apiVersion, diagnostics, findings } = full;
  const pairedFindings = vi.fn(async () => ({ apiVersion, diagnostics, findings, graphLabels: true, analysisRevision: 1 }));
  Object.assign(h.api, { pairedFindings });
  h.emit({ status: 'done' });
  await flush();
  expect(pairedFindings).toHaveBeenCalledTimes(1);
  expect(h.state().findings.data).not.toBe(full);
  expect(h.state().findings.data).toEqual(full);
});
