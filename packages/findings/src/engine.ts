import type { FindingsResult, Graph, IgnoreEntry, RuntimeRecording } from '@system-atlas/schema';
import { runNoJsonOn204 } from './rules/no-json-on-204.ts';

export interface FindInput {
  graph: Graph;
  recording?: RuntimeRecording;
  ignore?: readonly IgnoreEntry[];
}

const RANK = { high: 0, med: 1, low: 2 } as const;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0); // plain code-unit order: the same on every machine

/** Pure: never reads a file, never mutates its input. Output is deterministic: severity (high first), confidence, file, line, id. */
export function findFindings(input: FindInput): FindingsResult {
  const ignore = Array.isArray(input.ignore) ? input.ignore : [];
  const out = runNoJsonOn204(input.graph, input.recording, ignore);
  const findings = [...out.findings].sort(
    (a, b) => RANK[a.severity] - RANK[b.severity] || RANK[a.confidence] - RANK[b.confidence] || cmp(a.file, b.file) || a.line - b.line || cmp(a.id, b.id),
  );
  const diagnostics = [...out.diagnostics].sort((a, b) => cmp(a.code, b.code) || cmp(String(a.args[1] ?? ''), String(b.args[1] ?? '')));
  return { schemaVersion: 1, findings, diagnostics };
}
