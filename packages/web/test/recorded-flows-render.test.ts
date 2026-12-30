import { API_VERSION, SCHEMA_VERSION } from '@system-atlas/schema';
import type { RuntimeRecording } from '@system-atlas/schema';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createApi } from '../src/api/client.ts';
import { createStore } from '../src/state/store.ts';
import { TestsTab } from '../src/ui/TestsTab.tsx';
import { deferred, fakeFetch, goldenGraphResponse, jsonResponse, newToken, session } from './helpers.ts';

const graph = goldenGraphResponse();
const knownFlow = graph.graph.flows[0]!;
const step: RuntimeRecording['flows'][number]['steps'][number] = {
  from: 'client:client/src/api.js#getMessages', to: 'route:GET /api/messages', label: 'Muat pesan', durationMs: 7, status: 'ok', link: 'trace',
};
const recording: RuntimeRecording = {
  schemaVersion: SCHEMA_VERSION,
  isolation: 'none',
  cpuEnforced: false,
  memoryEnforced: false,
  networkBlocked: 'best-effort',
  guard: 'best-effort',
  guardNotCovered: ['WebSocket'],
  pageApisRemoved: [],
  workerApisRemoved: [],
  browserSandbox: false,
  actions: [
    { id: 'a1', kind: 'click', label: 'Muat <pesan>\u202E', selector: 'role=button[name="Muat"] >> nth=0' },
    { id: 'a2', kind: 'click', label: 'Klik kosong', selector: 'role=button[name="Klik kosong"] >> nth=0' },
  ],
  flows: [
    { actionId: 'a9', flowId: null, steps: [step], clientErrors: [{ message: 'Browser error' }] },
    { actionId: 'a2', flowId: 'request:GET /missing', steps: [], clientErrors: [] },
    { actionId: 'a1', flowId: knownFlow.id, steps: [step, { ...step, durationMs: 10, link: 'time' }], clientErrors: [] },
  ],
  health: [],
  truncated: true,
  diagnostics: [{ code: 'action.failed', severity: 'warn', args: ['a2', 'timeout'] }],
};

function setup(reply: Response | Promise<Response>) {
  const wire = fakeFetch(({ url }) => {
    if (url === '/api/session') return jsonResponse(200, session());
    if (url === '/api/graph') return jsonResponse(200, graph);
    if (url === '/api/recording') return reply;
    return jsonResponse(404, { error: { code: 'not.ready', args: [] } });
  });
  const store = createStore({
    api: createApi({ token: newToken(), fetch: wire.fetch }),
    events: () => ({ close() {}, stats: () => ({ ignored: 0 }) }),
    clearToken() {},
  });
  store.start();
  return {
    store,
    render: () => renderToStaticMarkup(createElement(TestsTab, { lang: 'id', state: store.getState(), onOpenWork() {}, onSelectFlow() {}, onShowFlow() {} })),
  };
}

it('renders the recording from a validated API reply even without a test run', async () => {
  const { store, render } = setup(jsonResponse(200, { apiVersion: API_VERSION, recording }));
  try {
    await expect.poll(() => store.getState().recording.status).toBe('ready');
    await expect.poll(() => store.getState().tests.status).toBe('idle');
    const html = render();
    expect(html).toContain('data-testid="tests-empty"');
    expect([...html.matchAll(/data-testid="flow-row" data-status="([^"]+)" data-open="false" data-map="([^"]+)"/g)].map((match) => match.slice(1))).toEqual([
      ['ok', 'yes'], ['neutral', 'notInGraph'], ['bad', 'noFlow'],
    ]);
    expect(html.match(/data-testid="flow-show"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="flow-ms">17 ms');
    expect(html).toContain('data-testid="flow-label">a9</span>');
    expect(html).toContain('Muat &lt;pesan&gt;');
    expect(html).toContain('‹U+202E›');
    expect(html).toContain('data-testid="flow-show" aria-label="Tampilkan alur Muat &lt;pesan&gt;‹U+202E› di peta"');
    expect(html).not.toContain('data-testid="flowrec-step"');
    expect(html).toContain('data-testid="flows-diagnostic" data-severity="warn"');
    expect([...html.matchAll(/data-testid="flows-honest-item" data-key="([^"]+)"/g)]).toHaveLength(5);
  } finally {
    store.stop();
  }
});

it('renders loading while GET /api/recording is pending and empty after 404 not.ready', async () => {
  const pending = deferred<Response>();
  const { store, render } = setup(pending.promise);
  try {
    await expect.poll(() => store.getState().recording.status).toBe('loading');
    expect(render()).toContain('data-testid="flows-loading" role="status"');
    pending.resolve(jsonResponse(404, { error: { code: 'not.ready', args: [] } }));
    await expect.poll(() => store.getState().recording.status).toBe('idle');
    expect(render()).toContain('data-testid="flows-open-work"');
    expect(render()).not.toContain('data-testid="error-box"');
  } finally {
    store.stop();
  }
});

it.each([
  ['server.error', 500, { error: { code: 'server.error', args: [] } }],
  ['response.invalid', 200, { apiVersion: API_VERSION, recording: { ...recording, flows: [{ ...recording.flows[0]!, steps: [{ ...step, durationMs: -1 }] }] } }],
  ['response.invalid', 200, { apiVersion: API_VERSION, recording: { ...recording, actions: [{ ...recording.actions[0]!, label: 'bad\u0000label' }] } }],
  ['response.invalid', 200, { apiVersion: API_VERSION, recording: { ...recording, extra: true } }],
])('renders %s instead of flow rows for malformed or failed replies (HTTP %s)', async (code, status, payload) => {
  const { store, render } = setup(jsonResponse(status, payload));
  try {
    await expect.poll(() => store.getState().recording.status).toBe('error');
    expect(store.getState().recording.data).toBeNull();
    const html = render();
    expect(html).toContain(`role="alert" data-testid="error-box" data-code="${code}"`);
    expect(html).not.toContain('data-testid="flow-row"');
  } finally {
    store.stop();
  }
});
