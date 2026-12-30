/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2 (unit): store survivors of the mutant pass (S06, S12, S13, S14) and a refetch storm.
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.ts';
import type { Api } from '../src/api/client.ts';
import { createStore } from '../src/state/store.ts';
import type { EventHandlers } from '../src/state/store.ts';
import { FakeClock, deferred, finding, findingsResponse, flush, goldenGraphResponse, runningJob, session } from './helpers.ts';
import { G, N, graphBody, recordingBody } from './map-helpers.ts';

function harness(over: Partial<Record<keyof Api, (...a: any[]) => any>> = {}) {
  const clock = new FakeClock();
  const api: Record<keyof Api, ReturnType<typeof vi.fn>> = {
    session: vi.fn(async () => session()),
    graph: vi.fn(async () => goldenGraphResponse()),
    findings: vi.fn(async () => findingsResponse([finding(1)])),
    recording: vi.fn(async () => {
      throw new ApiError('not.ready', [], 404);
    }),
    tests: vi.fn(async () => {
      throw new ApiError('not.ready', [], 404);
    }),
    startJob: vi.fn(async () => ({ jobId: 'j-new' })),
    job: vi.fn(async (id: string) => ({ apiVersion: 1, ...runningJob({ id }) })),
    cancel: vi.fn(async () => undefined),
    ignore: vi.fn(async () => findingsResponse([])),
    unignore: vi.fn(async () => findingsResponse([])),
    fix: vi.fn(async () => ({ jobId: 'j-fix' })), // M4.4b tests-first: the three new Api members (stubs, so the old tests keep their meaning)
    fixes: vi.fn(async () => ({ apiVersion: 1, fixes: [] })),
    apply: vi.fn(async () => ({ apiVersion: 1, branch: 'atlas/fix-1', commit: 'c'.repeat(40), identity: 'user' })),
  };
  for (const [k, f] of Object.entries(over)) api[k as keyof Api] = vi.fn(f as any);
  let handlers: EventHandlers | undefined;
  const store = createStore({ api: api as unknown as Api, events: (h) => ((handlers = h), { close() {}, stats: () => ({ ignored: 0 }) }), clearToken() {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  return { store: store as any, api, state: () => store.getState() as any, emit: (d: Record<string, unknown>) => handlers!.onEvent({ event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'running', step: null, ...d } as any }) };
}
const started = async (over: Partial<Record<keyof Api, (...a: any[]) => any>> = {}) => {
  const h = harness(over);
  h.store.start();
  await flush();
  return h;
};

describe('recording answers (S06)', () => {
  it('S06 a recording call that answers 404 `not.found` (an older server without the route) is slot idle too, not an error, no notice', async () => {
    const h = await started({
      recording: async () => {
        throw new ApiError('not.found', [], 404);
      },
    });
    expect(h.state().recording).toEqual({ status: 'idle', data: null, error: null });
    expect(h.state().notice).toBeNull();
  });
});

describe('late answers (S12)', () => {
  it('S12 an older graph request that answers AFTER a newer one never overwrites it (the map would show an old structure)', async () => {
    const slow = deferred<any>();
    let n = 0;
    const newer = graphBody(G([N('new', 0, 0, { title: 'NEW' })]));
    const older = graphBody(G([N('old', 0, 0, { title: 'OLD' })]));
    const h = harness({
      graph: () => {
        n++;
        if (n === 1) return Promise.resolve(goldenGraphResponse());
        if (n === 2) return slow.promise; // the older of the two refetches
        return Promise.resolve(newer);
      },
    });
    h.store.start();
    await flush();
    h.emit({ kind: 'analyze', status: 'done' }); // refetch #2 (slow)
    await flush();
    h.emit({ jobId: 'j2', kind: 'analyze', status: 'done' }); // refetch #3 (fast)
    await flush();
    expect(h.state().graph.data.graph.nodes.map((x: any) => x.id)).toEqual(['new']);
    slow.resolve(older);
    await flush();
    expect(h.state().graph.data.graph.nodes.map((x: any) => x.id), 'the late older answer is dropped').toEqual(['new']);
  });

  it('S12b the same for the recording: a late older recording answer after a newer one is dropped', async () => {
    const slow = deferred<any>();
    let n = 0;
    const h = harness({
      recording: () => {
        n++;
        if (n === 1) return Promise.resolve(recordingBody([{ nodeId: 'x', status: 'ok', hits: 1 }]));
        if (n === 2) return slow.promise;
        return Promise.resolve(recordingBody([{ nodeId: 'x', status: 'error', hits: 5 }]));
      },
    });
    h.store.start();
    await flush();
    h.emit({ kind: 'record', status: 'done' });
    await flush();
    h.emit({ jobId: 'j2', kind: 'record', status: 'done' });
    await flush();
    expect(h.state().recording.data.recording.health[0].status).toBe('error');
    slow.resolve(recordingBody([{ nodeId: 'x', status: 'slow', hits: 2 }]));
    await flush();
    expect(h.state().recording.data.recording.health[0].status).toBe('error');
  });
});

describe('no-op calls notify nobody (S13, S14)', () => {
  it('S13 focusFinding with the id it already has, and dismissNotice with no notice, do not notify', async () => {
    const h = await started();
    h.store.focusFinding('a');
    let n = 0;
    h.store.subscribe(() => void n++);
    h.store.focusFinding('a');
    expect(n, 'same finding again').toBe(0);
    h.store.focusFinding(null);
    expect(n).toBe(1);
    h.store.focusFinding(null);
    expect(n, 'null again').toBe(1);
    expect(h.state().notice).toBeNull();
    h.store.dismissNotice();
    expect(n, 'nothing to dismiss').toBe(1);
  });

  it('S13b setOrientation to the current value and selectFlow to the current flow notify nobody', async () => {
    const h = await started();
    let n = 0;
    h.store.subscribe(() => void n++);
    h.store.setOrientation('auto');
    h.store.selectFlow(null);
    h.store.selectNode(null);
    expect(n).toBe(0);
  });
});

describe('a refetch storm', () => {
  it('P2-STORM 40 graph refetches that alternate between two structures: always the newest answer, selection kept while the node exists and cleared when it vanishes (once), recording asked only once', async () => {
    const A = graphBody(G([N('a', 0, 0), N('b', 1, 0)]));
    const B = graphBody(G([N('a', 0, 0), N('c', 1, 0)]));
    let calls = 0;
    const h = harness({ graph: async () => (calls++ === 0 ? A : calls % 2 === 0 ? B : A) });
    h.store.start();
    await flush();
    h.store.selectNode('a');
    h.store.selectNode('b');
    expect(h.state().selectedNode).toBe('b');
    let cleared = 0;
    let last = h.state().selectedNode;
    h.store.subscribe(() => {
      const s = h.state().selectedNode;
      if (last !== null && s === null) cleared++;
      last = s;
    });
    for (let i = 0; i < 40; i++) {
      h.emit({ jobId: `s${i}`, kind: 'analyze', status: 'done' });
      await flush();
    }
    expect(h.api.recording, 'asked once, not 40 times').toHaveBeenCalledTimes(1);
    expect(cleared).toBe(1);
    expect(h.state().selectedNode).toBeNull();
    h.store.selectNode('a');
    expect(h.state().selectedNode).toBe('a');
  });
});
