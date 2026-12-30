import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Finding, FixAttempt, Graph, TestRun } from '@system-atlas/schema';
import { buildReportData } from '../src/state/report.ts';
import { ReportSnapshotSchema } from '@system-atlas/schema';
import { cleanupTmpAfterAll, fixture, run as analyzeFixture } from '../../analyzer/test/helpers.ts';
import { findFindings } from '../../findings/src/index.ts';
import { ReportView } from '../src/ui/ReportPage.tsx';
import { goldenGraphResponse } from './helpers.ts';

cleanupTmpAfterAll();

const client = 'client:UNIQUE_PATH';
const route = 'route:UNIQUE_ROUTE';
const graph: Graph = {
  schemaVersion: 1,
  project: { name: 'UNIQUE_TOKEN', stack: { frontend: 'react', backend: 'express' } },
  nodes: [
    { id: client, title: 'UNIQUE_PATH', file: 'UNIQUE_PATH', kind: 'client', tier: 0, order: 0 },
    { id: route, title: 'UNIQUE_ROUTE', file: 'UNIQUE_PATH', kind: 'service', tier: 2, order: 0 },
  ],
  flows: [
    {
      id: 'UNIQUE_ROUTE',
      name: 'UNIQUE_ROUTE',
      kind: 'request',
      steps: [{ from: client, to: route, label: 'UNIQUE_ROUTE' }],
    },
  ],
};
const finding: Finding = {
  id: 'UNIQUE_PATH:1',
  nodeId: client,
  routeNodeId: route,
  flowId: 'UNIQUE_ROUTE',
  file: 'UNIQUE_PATH',
  line: 1,
  rule: 'no-json-on-204',
  category: 'bug',
  severity: 'high',
  confidence: 'high',
  source: 'code',
  message: { code: 'rule.noJson204', args: ['UNIQUE_ERROR'] },
  evidence: [],
  fixable: true,
  candidates: [],
  ignored: false,
};
const fix: FixAttempt = {
  id: 'UNIQUE_FIX',
  findingId: finding.id,
  candidateId: 'guard-status',
  result: 'held',
  heldBecause: [
    'tests.broke:UNIQUE_TEST',
    'recording.newError:UNIQUE_ERROR',
    'unknown:UNIQUE_TOKEN',
  ],
  file: 'UNIQUE_PATH',
  diff: [{ kind: 'add', text: 'UNIQUE_DIFF' }],
  createdAt: 3,
};
const run: TestRun = {
  schemaVersion: 1,
  runner: 'vitest',
  isolation: 'none',
  limits: { timeoutMs: 20, maxOutputBytes: 200, cpuEnforced: false, memoryEnforced: false },
  exitCode: null,
  durationMs: 22,
  timedOut: true,
  truncated: true,
  totals: { files: 1, tests: 1, pass: 0, flaky: 0, fail: 1, skipped: 0, todo: 0 },
  files: [{ file: 'UNIQUE_PATH', status: 'error', message: 'UNIQUE_ERROR' }],
  tests: [
    {
      id: 'UNIQUE_TEST',
      title: 'UNIQUE_TEST',
      fullName: 'UNIQUE_TEST',
      ancestors: [],
      file: 'UNIQUE_PATH',
      status: 'fail',
      attempts: [],
    },
  ],
  diagnostics: [{ code: 'UNIQUE_ERROR', severity: 'error', args: ['UNIQUE_TOKEN'] }],
};
const evidence = {
  graph,
  findings: [finding],
  fixes: [fix],
  tests: run,
  testsStatus: 'ready' as const,
  applied: new Set(['another-fix']),
  capturedAt: new Date(0),
};

it('projects only allowlisted fields and preserves remapped references', () => {
  const report = ReportSnapshotSchema.parse(buildReportData(evidence).snapshot);
  expect(JSON.stringify(report)).not.toContain('UNIQUE_');
  expect(report.nodes.map(({ id, label }) => [id, label])).toEqual([
    ['node-1', 'Component 1'],
    ['node-2', 'Component 2'],
  ]);
  expect(report.edges).toEqual([{ from: 'node-1', to: 'node-2' }]);
  expect(report.findings[0]?.nodeIds).toEqual(['node-1', 'node-2']);
  expect(report.fixes[0]).toMatchObject({
    findingId: 'finding-1',
    result: 'held',
    applied: false,
    reasons: ['tests.broke', 'recording.newError'],
  });
  expect(report.tests).toMatchObject({
    status: 'available',
    timedOut: true,
    truncated: true,
    totals: { fail: 1 },
  });
  expect(report.comparison).toBeNull();
});

it('drops orphaned fixes after reanalysis and requires matching Apply evidence', () => {
  const verified = { ...fix, result: 'verified' as const, heldBecause: [] };
  expect(buildReportData({ ...evidence, fixes: [verified] }).snapshot.fixes[0]?.applied).toBe(
    false,
  );
  const applied = new Set([verified.id]);
  expect(
    buildReportData({ ...evidence, fixes: [verified], applied }).snapshot.fixes[0]?.applied,
  ).toBe(true);
  const refreshed = buildReportData({
    ...evidence,
    findings: [{ ...finding, id: 'different' }],
    fixes: [verified],
    applied,
    tests: null,
    testsStatus: 'idle',
  }).snapshot;
  expect(refreshed.fixes).toEqual([]);
  expect(refreshed.tests).toEqual({ status: 'notRun' });
  expect(ReportSnapshotSchema.safeParse(refreshed).success).toBe(true);
});

it('renders recorded limits and both fix outcomes without leaking local data in the preview', () => {
  const verified = { ...fix, id: 'UNIQUE_VERIFIED', result: 'verified' as const, heldBecause: [] };
  const { snapshot, local } = buildReportData({ ...evidence, fixes: [fix, verified] });
  const render = (localDetails?: typeof local): string =>
    renderToStaticMarkup(
      createElement(ReportView, {
        report: snapshot,
        lang: 'en',
        ...(localDetails ? { local: localDetails } : {}),
      }),
    );
  const preview = render();
  expect(preview).toContain('The test run timed out.');
  expect(preview).toContain('The test results were truncated.');
  expect(preview).toContain('Verification held back');
  expect(preview).toContain('Verified, awaiting Apply');
  expect(preview).toContain('Before and after metrics are unavailable.');
  expect(preview).not.toContain('UNIQUE_');
  expect(render(local)).toContain('UNIQUE_DIFF');
});

it('renders a scoped result without findings from the team-chat graph', () => {
  const { snapshot } = buildReportData({
    ...evidence,
    graph: goldenGraphResponse().graph,
    findings: [],
    fixes: [],
    tests: null,
    testsStatus: 'idle',
  });
  expect(ReportSnapshotSchema.safeParse(snapshot).success).toBe(true);
  const preview = renderToStaticMarkup(createElement(ReportView, { report: snapshot, lang: 'en' }));
  expect(preview).toContain('No findings within the scope checked');
  expect(preview).toContain('Tests have not been run.');
  expect(preview).toContain('Where in the system');
  expect(preview).not.toContain('team-chat');
});

it('keeps the finding connected to the correct components from a fresh team-chat analysis', async () => {
  const { graph } = await analyzeFixture(fixture('team-chat'));
  const { findings } = findFindings({ graph });
  expect(findings.map(({ rule }) => rule)).toEqual(['no-json-on-204']);
  const { snapshot, local } = buildReportData({ ...evidence, graph, findings, fixes: [] });
  expect(ReportSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  expect(snapshot.findings[0]?.nodeIds.map((id) => local.nodeTitles.get(id))).toEqual([
    'deleteMessage()',
    'DELETE /api/messages/:id',
  ]);
  expect(snapshot.edges.length).toBeGreaterThan(0);
  const json = JSON.stringify(snapshot);
  expect(json).not.toContain('client/src/api.js');
  expect(json).not.toContain('/api/messages/:id');
  expect(json).not.toContain('team-chat');
});

it.each([
  ['id', 'Isi laporan', 'Ringkas', 'Hasil tes tidak tersedia.'],
  ['en', 'Contents', 'Short', 'Test results are unavailable.'],
  ['es', 'Contenido', 'Breve', 'Los resultados de las pruebas no están disponibles.'],
] as const)('renders report controls and a failed test fetch in %s', (lang, toc, mode, unavailable) => {
  const { snapshot } = buildReportData({ ...evidence, tests: null, testsStatus: 'error' });
  expect(snapshot.tests).toEqual({ status: 'unavailable' });
  const preview = renderToStaticMarkup(createElement(ReportView, { report: snapshot, lang }));
  expect(preview).toContain(`aria-label="${toc}"`);
  expect(preview).toContain(`>${mode}</button>`);
  expect(preview).toContain(`>${unavailable}</p>`);
});
