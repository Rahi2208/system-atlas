import { clean } from './join.ts';
import type { Graph, NodeHealth, RecordedFlow } from '@system-atlas/schema';

// Health per graph node (B9, data only, M3.3b). One entry for EVERY node of the graph, so the UI (M4) needs no guessing.
// hits = recorded steps that touch the node (`from` or `to`, a step counts once) + client errors placed on it.
// error = any step touching it has status 'error', or a client error is placed on it.
// slow  = p95 of the step durations touching it > 1000 ms (A13) and not error. ok = seen. unseen = hits 0.

export const SLOW_MS = 1000;

/** nearest-rank p95 of a non-empty list */
export function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[idx] as number;
}

/**
 * One entry per graph node, in graph order. Input `flows` come from `joinRecording`, whose spans are sorted by `startNs` and whose db
 * summing stops after 64 parent hops (a deeper db span adds nothing). `nodeId` is cut to 512 and cleaned of control characters, like
 * every id in a recording; a step of the flows holds the same cleaned ids, so ids still meet.
 */
export function computeHealth(graph: Graph, flows: RecordedFlow[]): NodeHealth[] {
  const durations = new Map<string, number[]>();
  const errored = new Set<string>();
  const extraHits = new Map<string, number>();
  for (const flow of flows) {
    for (const step of flow.steps) {
      for (const id of new Set([step.from, step.to])) {
        const list = durations.get(id) ?? [];
        list.push(step.durationMs);
        durations.set(id, list);
        if (step.status === 'error') errored.add(id);
      }
    }
    for (const e of flow.clientErrors) {
      if (e.nodeId === undefined) continue;
      errored.add(e.nodeId);
      extraHits.set(e.nodeId, (extraHits.get(e.nodeId) ?? 0) + 1);
    }
  }
  return graph.nodes.map((node): NodeHealth => {
    const nodeId = clean(node.id, 512);
    const list = durations.get(nodeId) ?? [];
    const hits = list.length + (extraHits.get(nodeId) ?? 0);
    if (hits === 0) return { nodeId, status: 'unseen', hits: 0 };
    const p = list.length > 0 ? Math.round(p95(list) * 1000) / 1000 : 0;
    const status = errored.has(nodeId) ? 'error' : p > SLOW_MS ? 'slow' : 'ok';
    return { nodeId, status, hits, p95Ms: p };
  });
}
