/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: the store additions of the map (spec "Store additions", behaviour 1, E139, E141, E142, E143, rider R4-5 `dismissNotice` bound once).
// Pinned names (03-tests.md F-S1): state `selectedNode`, `selectedFlow`, `orientation` ('auto' at start), `focusFinding`; methods `selectNode(id|null)`,
// `selectFlow(id|null)`, `setOrientation(o)`, `focusFinding(findingId|null)`. The store only keeps ids that exist in the loaded graph / flows (an unknown id is ignored);
// a refetch whose graph lost the selected node or flow clears it. The map reads `recording` ONLY from the store; a 404 `not.ready` of recording is slot `idle` (not an error).
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.ts';
import type { Api } from '../src/api/client.ts';
import { createStore } from '../src/state/store.ts';
import type { AppState, EventHandlers, Store } from '../src/state/store.ts';
import { FakeClock, finding, findingsResponse, flush, goldenGraphResponse, runningJob, session } from './helpers.ts';
import { F, G, N, S, graphBody, recordingBody } from './map-helpers.ts';

const notReady = (status: number): ApiError => new ApiError('not.ready', [], status);
const DEL = 'client:client/src/api.js#deleteMessage';
const DEL_FLOW = 'request:DELETE /api/messages/:id';

interface H {
  store: Store & Record<string, any>;
  api: Record<keyof Api, ReturnType<typeof vi.fn>>;
  emit(d: Record<string, unknown>): void;
  state(): AppState & Record<string, any>;
}
function harness(over: Partial<Record<keyof Api, (...a: any[]) => any>> = {}): H {
  const clock = new FakeClock();
  const api: Record<keyof Api, ReturnType<typeof vi.fn>> = {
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
  return {
    store: store as any,
    api,
    emit: (d) => handlers!.onEvent({ event: 'job', data: { jobId: 'j1', kind: 'analyze', status: 'running', step: null, ...d } as any }),
    state: () => store.getState() as any,
  };
}
async function started(over: Partial<Record<keyof Api, (...a: any[]) => any>> = {}): Promise<H> {
  const h = harness(over);
  h.store.start();
  await flush();
  return h;
}

describe('the map state at the start', () => {
  it('happy-path: nothing selected, orientation auto, no finding to focus', async () => {
    const h = await started();
    expect(h.state()).toMatchObject({ selectedNode: null, selectedFlow: null, orientation: 'auto', focusFinding: null });
  });
});

describe('behaviour 1 / E139: the recording is fetched once after the first graph, a 404 is not an error', () => {
  it('happy-path: after the first graph success the store asks for the recording exactly once; 404 not.ready => slot idle, no notice, graph and findings untouched', async () => {
    const h = await started();
    expect(h.api.recording).toHaveBeenCalledTimes(1);
    expect(h.state().recording).toEqual({ status: 'idle', data: null, error: null });
    expect(h.state().notice).toBeNull();
    expect(h.state().graph.status).toBe('ready');
    expect(h.state().findings.status).toBe('ready');
    expect(h.api.tests).toHaveBeenCalledTimes(1); // u22 r2 (spec 5.2a): tests are asked once at load (was: not called); the 404 is idle, no notice (checked above)
    expect(h.state().tests).toEqual({ status: 'idle', data: null, error: null });
  });

  it('a recording that exists is kept in the slot (the map colours the nodes from it)', async () => {
    const rec = recordingBody([{ nodeId: DEL, status: 'error', hits: 3, p95Ms: 5 }]);
    const h = await started({ recording: async () => rec });
    expect(h.state().recording).toEqual({ status: 'ready', data: rec, error: null });
  });

  it('the recording is asked for only AFTER the graph is there: while the graph answers 409 not.ready (first analysis) there is no recording call; when the analysis ends, once', async () => {
    let ready = false;
    const h = await started({
      graph: async () => {
        if (!ready) throw notReady(409);
        return goldenGraphResponse();
      },
      findings: async () => {
        if (!ready) throw notReady(409);
        return findingsResponse([finding(1)]);
      },
    });
    expect(h.state().graph.status).toBe('loading');
    expect(h.api.recording).not.toHaveBeenCalled();
    ready = true;
    h.emit({ status: 'done', kind: 'analyze' });
    await flush();
    expect(h.state().graph.status).toBe('ready');
    expect(h.api.recording).toHaveBeenCalledTimes(1);
  });

  it('it is NOT asked again after every graph refetch (an analyze job that ends later): once at start, once more after a RECORD job, never for analyze or test', async () => {
    const h = await started();
    h.emit({ status: 'done', kind: 'analyze' });
    await flush();
    h.emit({ status: 'done', kind: 'test', jobId: 'j2' });
    await flush();
    expect(h.api.recording).toHaveBeenCalledTimes(1);
    h.emit({ status: 'done', kind: 'record', jobId: 'j3' });
    await flush();
    expect(h.api.recording).toHaveBeenCalledTimes(2);
  });

  it('a recording that fails with another error (500) is a slot error, the map stays grey, and NO notice is raised (the toast is not for this)', async () => {
    const h = await started({
      recording: async () => {
        throw new ApiError('server.error', [], 500);
      },
    });
    expect(h.state().recording.status).toBe('error');
    expect(h.state().recording.error).toEqual({ code: 'server.error', args: [] });
    expect(h.state().notice).toBeNull();
    expect(h.state().graph.status).toBe('ready');
  });

  it('a graph that fails (graph.empty 422): the recording is not asked for at all', async () => {
    const h = await started({
      graph: async () => {
        throw new ApiError('graph.empty', [], 422);
      },
    });
    expect(h.state().graph.status).toBe('error');
    expect(h.api.recording).not.toHaveBeenCalled();
  });
});

describe('selection', () => {
  it('selectNode sets and clears the selection; an id that is not in the graph is ignored (the selection stays as it was)', async () => {
    const h = await started();
    h.store.selectNode(DEL);
    expect(h.state().selectedNode).toBe(DEL);
    h.store.selectNode('client:nope');
    expect(h.state().selectedNode).toBe(DEL);
    h.store.selectNode(null);
    expect(h.state().selectedNode).toBeNull();
    for (const bad of ['__proto__', 'constructor', 'toString']) {
      h.store.selectNode(bad);
      expect(h.state().selectedNode, bad).toBeNull();
    }
  });

  it('selectFlow sets and clears the flow; an unknown flow id is ignored; picking a flow does not drop the selected node', async () => {
    const h = await started();
    h.store.selectNode(DEL);
    h.store.selectFlow(DEL_FLOW);
    expect(h.state()).toMatchObject({ selectedNode: DEL, selectedFlow: DEL_FLOW });
    h.store.selectFlow('request:nope');
    expect(h.state().selectedFlow).toBe(DEL_FLOW);
    h.store.selectFlow(null);
    expect(h.state().selectedFlow).toBeNull();
    expect(h.state().selectedNode).toBe(DEL);
  });

  it('E141 a refetch of the SAME graph keeps the selection', async () => {
    const h = await started();
    h.store.selectNode(DEL);
    h.store.selectFlow(DEL_FLOW);
    h.emit({ status: 'done', kind: 'analyze' });
    await flush();
    expect(h.state()).toMatchObject({ selectedNode: DEL, selectedFlow: DEL_FLOW });
  });

  it('E141 / E142 a refetch whose graph lost the selected node clears it, one that lost the selected flow clears the flow; the other stays', async () => {
    const full = goldenGraphResponse();
    const g1 = structuredClone(full);
    g1.graph.nodes = g1.graph.nodes.filter((n) => n.id !== DEL);
    const g2 = structuredClone(full);
    g2.graph.flows = g2.graph.flows.filter((f) => f.id !== DEL_FLOW);
    for (const [next, node, flow] of [[g1, null, DEL_FLOW], [g2, DEL, null]] as const) {
      let n = 0;
      const h = await started({ graph: async () => (n++ === 0 ? full : next) });
      h.store.selectNode(DEL);
      h.store.selectFlow(DEL_FLOW);
      h.emit({ status: 'done', kind: 'analyze' });
      await flush();
      expect(h.state().selectedNode).toBe(node);
      expect(h.state().selectedFlow).toBe(flow);
    }
  });

  it('E141 a hostile id that is in the graph can be selected and a graph without it clears it (Map-based, no prototype lookups)', async () => {
    const g = graphBody(G([N('__proto__', 0, 0), N('constructor', 1, 0)], [F('toString', 'f', [S('__proto__', 'constructor')])]));
    let n = 0;
    const h = await started({ graph: async () => (n++ === 0 ? g : graphBody(G([N('constructor', 1, 0)]))) });
    h.store.selectNode('__proto__');
    h.store.selectFlow('toString');
    expect(h.state()).toMatchObject({ selectedNode: '__proto__', selectedFlow: 'toString' });
    h.emit({ status: 'done', kind: 'analyze' });
    await flush();
    expect(h.state()).toMatchObject({ selectedNode: null, selectedFlow: null });
  });
});

describe('orientation and finding focus', () => {
  it('setOrientation takes auto | horizontal | vertical and nothing else', async () => {
    const h = await started();
    h.store.setOrientation('vertical');
    expect(h.state().orientation).toBe('vertical');
    h.store.setOrientation('horizontal');
    expect(h.state().orientation).toBe('horizontal');
    h.store.setOrientation('auto');
    expect(h.state().orientation).toBe('auto');
    h.store.setOrientation('diagonal');
    expect(h.state().orientation).toBe('auto');
  });

  it('E148 changing the orientation keeps the selection', async () => {
    const h = await started();
    h.store.selectNode(DEL);
    h.store.setOrientation('vertical');
    expect(h.state().selectedNode).toBe(DEL);
  });

  it('focusFinding(id) asks the list to focus that finding, focusFinding(null) says it is done', async () => {
    const h = await started();
    h.store.focusFinding('no-json-on-204:client/src/f1.js:1');
    expect(h.state().focusFinding).toBe('no-json-on-204:client/src/f1.js:1');
    h.store.focusFinding(null);
    expect(h.state().focusFinding).toBeNull();
  });

  it('every state change of the map notifies the subscribers exactly once (and no-op calls notify nobody)', async () => {
    const h = await started();
    let n = 0;
    h.store.subscribe(() => void n++);
    h.store.selectNode(DEL);
    expect(n).toBe(1);
    h.store.selectNode(DEL);
    expect(n).toBe(1);
    h.store.selectFlow(null);
    expect(n).toBe(1);
  });
});

describe('R4-5 the dismiss callback is stable (the Toast timer depends on it)', () => {
  it('dismissNotice works detached from the store (it is bound once, no `this`) and is the same function every time', async () => {
    const h = await started({ session: async () => session() });
    const { dismissNotice } = h.store;
    expect(h.store.dismissNotice).toBe(dismissNotice);
    await h.store.startJob('analyze');
    expect(() => dismissNotice()).not.toThrow();
    expect(h.state().notice).toBeNull();
  });
});
