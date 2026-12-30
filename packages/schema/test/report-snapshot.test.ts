import { describe, expect, it } from 'vitest';
import { ReportSnapshotSchema } from '../src/index.ts';

const snapshot = {
  version: 1,
  capturedAt: '2026-12-11T00:00:00.000Z',
  project: 'Project',
  nodes: [
    { id: 'node-1', label: 'Component 1', kind: 'client', tier: 0 },
    { id: 'node-2', label: 'Component 2', kind: 'service', tier: 2 },
  ],
  edges: [{ from: 'node-1', to: 'node-2' }],
  findings: [
    {
      id: 'finding-1',
      rule: 'no-json-on-204',
      category: 'bug',
      severity: 'high',
      confidence: 'high',
      source: 'code',
      nodeIds: ['node-1'],
    },
  ],
  tests: { status: 'notRun' },
  fixes: [
    {
      id: 'fix-1',
      findingId: 'finding-1',
      candidate: 'guard-status',
      result: 'verified',
      applied: false,
      reasons: [],
    },
  ],
  comparison: null,
};

describe('report snapshot v1', () => {
  it('accepts a closed graph of report references', () => {
    expect(ReportSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it.each([
    { version: 2 },
    { token: 'private' },
    { nodes: [{ ...snapshot.nodes[0], file: 'private.ts' }] },
    { nodes: [{ ...snapshot.nodes[0], label: 'Private service' }, snapshot.nodes[1]] },
    { nodes: [{ ...snapshot.nodes[0], label: 'Component 2' }, snapshot.nodes[1]] },
    { nodes: [snapshot.nodes[0], snapshot.nodes[0]] },
    { findings: [snapshot.findings[0], snapshot.findings[0]] },
    { fixes: [snapshot.fixes[0], snapshot.fixes[0]] },
    { edges: [{ from: 'node-1', to: 'node-3' }] },
    { findings: [{ ...snapshot.findings[0], nodeIds: ['node-3'] }] },
    { fixes: [{ ...snapshot.fixes[0], findingId: 'finding-2' }] },
    { fixes: [{ ...snapshot.fixes[0], result: 'held', applied: true }] },
    { fixes: [{ ...snapshot.fixes[0], reasons: ['tests.broke:secret'] }] },
  ])('rejects invalid data %#', (over) => {
    expect(ReportSnapshotSchema.safeParse({ ...snapshot, ...over }).success).toBe(false);
  });
});
