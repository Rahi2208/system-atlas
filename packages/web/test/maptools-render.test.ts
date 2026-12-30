import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createApi } from '../src/api/client.ts';
import { describe as describeCode, LANGS, t, translate } from '../src/i18n/index.ts';
import type { Lang } from '../src/i18n/index.ts';
import { buildModel } from '../src/map/model.ts';
import { createStore } from '../src/state/store.ts';
import type { AppState } from '../src/state/store.ts';
import { AtlasMap, MAX_NODES } from '../src/ui/AtlasMap.tsx';
import { TestsTab } from '../src/ui/TestsTab.tsx';
import { WorkPanel } from '../src/ui/WorkPanel.tsx';
import { FakeStorage, goldenGraphResponse, newToken, session } from './helpers.ts';

const store = createStore({
  api: createApi({ token: newToken() }),
  events: () => ({ close() {}, stats: () => ({ ignored: 0 }) }),
  clearToken() {},
});
const graph = goldenGraphResponse();

function renderMap(lang: Lang, graphData: AppState['graph']['data'], mapView: 'map' | 'list') {
  const state: AppState = {
    ...store.getState(),
    graph: { data: graphData, error: null, status: graphData === null ? 'idle' : 'ready' },
    orientation: 'horizontal',
  };
  return renderToStaticMarkup(createElement(AtlasMap, {
    lang, state, store, mapView, model: graphData === null ? null : buildModel(graphData.graph),
    local: new FakeStorage(), focusNode: { current: null }, toggleTools: { current: null },
    insets: { left: 0, right: 0 }, viewportWidth: 1024, onChangeView() {},
  }));
}

it.each(LANGS)('renders localized map controls, tier counts and a tiered team-chat list in %s', (lang) => {
  for (const key of ['map.tools', 'map.view.map', 'map.view.list', 'map.tier.count', 'map.list.findings']) {
    expect(translate(lang, key, [0]), key).toBeTruthy();
  }
  const map = renderMap(lang, graph, 'map');
  const list = renderMap(lang, graph, 'list');
  for (const testId of ['map-zoom-in', 'map-zoom-out', 'map-fit', 'map-orient']) {
    expect(map).toContain(`data-testid="${testId}"`);
  }
  for (const key of ['map.tools', 'map.view.map', 'map.view.list']) {
    expect(list).toContain(`>${t(lang, key)}</button>`);
  }
  const model = buildModel(graph.graph);
  expect(list.match(/class="map-list-node"/g)).toHaveLength(graph.graph.nodes.length);
  expect(list.match(/<ul>/g)).toHaveLength(model.tiers.length);
  for (const tier of model.tiers) {
    const label = t(lang, `map.tier.${tier.tier}`);
    expect(list).toContain(`<h3>${label}</h3><ul>`);
    expect(map).toContain(`>${label}</span><small>${t(lang, 'map.tier.count', [tier.ids.length])}</small>`);
  }
  expect(list).toContain(t(lang, 'map.health.grey'));
  expect(list).toContain(t(lang, 'map.list.findings', [0]));
});

it.each(LANGS)('renders all §5.4 empty-state messages in %s', (lang) => {
  expect(renderMap(lang, null, 'map')).toContain(`data-kind="loading">${t(lang, 'map.loading')}</p>`);
  const emptyGraph = { ...graph, graph: { ...graph.graph, nodes: [], edges: [], flows: [] } };
  expect(renderMap(lang, emptyGraph, 'list')).toContain(`data-kind="empty">${t(lang, 'map.empty')}</p>`);

  const untrusted: AppState = { ...store.getState(), phase: 'ready', session: session({ trust: { granted: false } }) };
  const work = (state: AppState) => renderToStaticMarkup(createElement(WorkPanel, { lang, state, store, open: true, onClose() {} }));
  const locked = work(untrusted);
  expect(locked).toContain('data-testid="job-reason"');
  expect(locked).toContain(t(lang, 'ui.trust.reason'));
  expect(locked).not.toContain(t(lang, 'ui.record.needsRunJson'));
  for (const kind of ['test', 'record']) {
    expect(locked).toMatch(new RegExp(`data-testid="job-${kind}"[^>]* disabled="">`));
  }

  const error = { code: 'app.unsupported', args: ['run.json'] };
  const failed: AppState = {
    ...untrusted,
    session: session(),
    job: { id: 'record-job', kind: 'record', status: 'failed', step: null, error },
  };
  const jobError = describeCode(lang, 'code', error.code, error.args);
  const failedWork = work(failed);
  expect(failedWork).toContain('data-testid="job-error" role="alert"');
  expect(failedWork).toContain(jobError);
  expect(failedWork).toContain(t(lang, 'ui.record.needsRunJson'));
  const results = (state: AppState) => renderToStaticMarkup(createElement(TestsTab, {
    lang, state, onOpenWork() {}, onSelectFlow() {}, onShowFlow() {},
  }));
  const beforeRecording = results(untrusted);
  for (const key of ['ui.tests.empty.title', 'ui.tests.empty.body', 'ui.flows.empty.title', 'ui.flows.empty.body']) {
    expect(beforeRecording).toContain(t(lang, key));
  }
  expect(beforeRecording).not.toContain('data-testid="flows-empty-reason"');
  expect(results(failed)).toContain(t(lang, 'ui.flows.empty.reason', [jobError]));

  const otherFailure: AppState = { ...failed, job: { ...failed.job!, error: { code: 'job.stuck', args: [] } } };
  expect(work(otherFailure)).toContain(describeCode(lang, 'code', 'job.stuck'));
  expect(results(otherFailure)).not.toContain('data-testid="flows-empty-reason"');
});

it('points users to the available node list when the graph exceeds the drawing limit', () => {
  const nodes = Array.from({ length: MAX_NODES + 1 }, (_, i) => ({ ...graph.graph.nodes[0]!, id: `node-${i}` }));
  const large = { ...graph, graph: { ...graph.graph, nodes, edges: [], flows: [] } };
  expect(renderMap('en', large, 'list').match(/class="map-list-node"/g)).toHaveLength(nodes.length);
  const map = renderMap('en', large, 'map');
  const message = map.match(/data-kind="toobig">([^<]+)<\/p>/)?.[1];
  expect(message).toContain(t('en', 'map.tools'));
  expect(message).toMatch(/\bnode list\b/i);
});
