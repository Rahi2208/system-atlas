import {
  REPORT_SNAPSHOT_VERSION,
  ReportFixReasonSchema,
  reportNodeLabel,
} from '@system-atlas/schema';
import type { Finding, FixAttempt, Graph, ReportSnapshot, TestRun } from '@system-atlas/schema';
import type { AppState, Slot } from './store.ts';

interface ReportEvidence {
  graph: Graph;
  findings: readonly Finding[];
  fixes: readonly FixAttempt[];
  tests: TestRun | null;
  testsStatus: Slot<unknown>['status'];
  applied: ReadonlySet<string>;
  capturedAt: Date;
}

export interface LocalReportDetails {
  project: string;
  nodeTitles: ReadonlyMap<string, string>;
  messages: ReadonlyMap<string, Finding['message']>;
  evidence: ReadonlyMap<string, Finding['evidence']>;
  diffs: ReadonlyMap<string, FixAttempt['diff']>;
}

export function reportAvailable(state: AppState): boolean {
  return state.reportAnalysis != null;
}

function reportTests(
  run: TestRun | null,
  status: ReportEvidence['testsStatus'],
): ReportSnapshot['tests'] {
  if (run === null) {
    if (status === 'loading') return { status: 'loading' };
    return { status: status === 'error' ? 'unavailable' : 'notRun' };
  }
  const { files, tests, pass, flaky, fail, skipped, todo } = run.totals;
  return {
    status: 'available',
    runner: run.runner,
    totals: { files, tests, pass, flaky, fail, skipped, todo },
    durationMs: run.durationMs,
    timedOut: run.timedOut,
    truncated: run.truncated,
  };
}

/** Project each field explicitly. The local-only details never travel with the snapshot. */
export function buildReportData(evidence: ReportEvidence): {
  snapshot: ReportSnapshot;
  local: LocalReportDetails;
} {
  const { graph, findings, fixes, tests, testsStatus, applied, capturedAt } = evidence;
  const nodeIds = new Map<string, string>();
  const findingIds = new Map<string, string>();
  const nodeTitles = new Map<string, string>();
  const messages = new Map<string, Finding['message']>();
  const findingEvidence = new Map<string, Finding['evidence']>();
  const diffs = new Map<string, FixAttempt['diff']>();
  const snapshot: ReportSnapshot = {
    version: REPORT_SNAPSHOT_VERSION,
    project: 'Project',
    capturedAt: capturedAt.toISOString(),
    nodes: [],
    edges: [],
    findings: [],
    tests: reportTests(tests, testsStatus),
    fixes: [],
    comparison: null,
  };
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) continue;
    const id = `node-${snapshot.nodes.length + 1}`;
    nodeIds.set(node.id, id);
    nodeTitles.set(id, node.title);
    snapshot.nodes.push({ id, label: reportNodeLabel(id), kind: node.kind, tier: node.tier });
  }
  const targetsBySource = new Map<string, Set<string>>();
  for (const flow of graph.flows) {
    for (const step of flow.steps) {
      const from = nodeIds.get(step.from);
      const to = nodeIds.get(step.to);
      if (from === undefined || to === undefined) continue;
      const targets = targetsBySource.get(from) ?? new Set<string>();
      if (targets.has(to)) continue;
      targets.add(to);
      targetsBySource.set(from, targets);
      snapshot.edges.push({ from, to });
    }
  }
  for (const finding of findings) {
    if (findingIds.has(finding.id)) continue;
    const id = `finding-${snapshot.findings.length + 1}`;
    const refs = [...new Set([nodeIds.get(finding.nodeId), nodeIds.get(finding.routeNodeId)])];
    findingIds.set(finding.id, id);
    messages.set(id, finding.message);
    findingEvidence.set(id, finding.evidence);
    snapshot.findings.push({
      id,
      rule: finding.rule,
      category: finding.category,
      severity: finding.severity,
      confidence: finding.confidence,
      source: finding.source,
      nodeIds: refs.filter((ref) => ref !== undefined),
    });
  }
  for (const attempt of fixes) {
    const findingId = findingIds.get(attempt.findingId);
    if (findingId === undefined) continue;
    const id = `fix-${snapshot.fixes.length + 1}`;
    const reasons = new Set<ReportSnapshot['fixes'][number]['reasons'][number]>();
    for (const raw of attempt.heldBecause) {
      const parsed = ReportFixReasonSchema.safeParse(raw.split(':', 1)[0]);
      if (parsed.success) reasons.add(parsed.data);
    }
    diffs.set(id, attempt.diff);
    snapshot.fixes.push({
      id,
      findingId,
      candidate: attempt.candidateId,
      result: attempt.result,
      applied: attempt.result === 'verified' && applied.has(attempt.id),
      reasons: [...reasons],
    });
  }
  return {
    snapshot,
    local: { project: graph.project.name, nodeTitles, messages, evidence: findingEvidence, diffs },
  };
}
