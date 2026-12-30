/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: small builders for graphs, recordings and the numbers of a placed layout. Used by the unit tests (`map-*.test.ts`)
// and by the browser tests (`test/e2e/map*.e2e.test.ts`). Anything that goes through the API is built with the REAL strict schemas.
import { GraphResponseSchema, RecordingResponseSchema } from '@system-atlas/schema';
import type { Graph } from '@system-atlas/schema';

export type NodeKind = Graph['nodes'][number]['kind'];
export const KINDS: NodeKind[] = ['client', 'mobile', 'gateway', 'service', 'worker', 'queue', 'db', 'cache', 'storage', 'search', 'external'];

export const N = (id: string, tier: number, order: number, over: Record<string, unknown> = {}): any => ({ id, title: id, file: `src/${tier}-${order}.js:1`, kind: 'client', tier, order, ...over });
export const S = (from: string, to: string, label = 'call', response = false): any => ({ from, to, label, ...(response ? { response: true } : {}) });
export const F = (id: string, name: string, steps: any[], kind: 'request' | 'render' = 'request'): any => ({ id, kind, name, steps });
export const G = (nodes: any[], flows: any[] = []): Graph => ({ schemaVersion: 1, project: { name: 'demo', stack: { frontend: null, backend: null } }, nodes, flows }) as Graph;

export const graphBody = (g: Graph, over: Record<string, unknown> = {}): ReturnType<typeof GraphResponseSchema.parse> =>
  GraphResponseSchema.parse({ apiVersion: 1, graph: g, diagnostics: [], stats: { filesRead: 3, cacheHits: 0, nodesOmitted: 0, ms: 1 }, ...over });

export type Health = { nodeId: string; status: 'ok' | 'slow' | 'error' | 'unseen'; hits: number; p95Ms?: number };
export function recordingBody(health: Health[], over: Record<string, unknown> = {}): ReturnType<typeof RecordingResponseSchema.parse> {
  return RecordingResponseSchema.parse({
    apiVersion: 1,
    recording: {
      schemaVersion: 1,
      isolation: 'none',
      cpuEnforced: false,
      memoryEnforced: false,
      networkBlocked: 'best-effort',
      guard: 'best-effort',
      guardNotCovered: [],
      pageApisRemoved: [],
      workerApisRemoved: [],
      browserSandbox: false,
      actions: [],
      flows: [],
      health,
      truncated: false,
      diagnostics: [],
      ...over,
    },
  });
}

/** n nodes spread over tiers 0..5 (6 columns max), flows chain neighbours: a graph the shape of a real big system */
export function bigGraph(n: number): Graph {
  const nodes = Array.from({ length: n }, (_, i) => N(`n${i}`, i % 6, Math.floor(i / 6), { title: `Node ${i}`, kind: KINDS[i % KINDS.length] }));
  const steps = Array.from({ length: Math.min(n - 1, 60) }, (_, i) => S(`n${i}`, `n${i + 1}`, `step ${i}`));
  return G(nodes, [F('big', 'big flow', steps)]);
}

// ---------------------------------------------------------------- numbers inside a path `d`
export const nums = (d: string): number[] => (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
/** points of a `d` made of one `M` and `C` segments only (the pinned shape, F-L2) sampled along the curve */
export function samplePath(d: string, per = 24): [number, number][] {
  const n = nums(d);
  const out: [number, number][] = [[n[0]!, n[1]!]];
  let [x0, y0] = [n[0]!, n[1]!];
  for (let i = 2; i + 5 < n.length; i += 6) {
    const [x1, y1, x2, y2, x3, y3] = n.slice(i, i + 6) as [number, number, number, number, number, number];
    for (let s = 1; s <= per; s++) {
      const t = s / per;
      const u = 1 - t;
      out.push([u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
    }
    [x0, y0] = [x3, y3];
  }
  return out;
}
export const dist = (b: { x: number; y: number; w: number; h: number }, p: [number, number]): number => {
  const dx = Math.max(b.x - p[0], 0, p[0] - (b.x + b.w));
  const dy = Math.max(b.y - p[1], 0, p[1] - (b.y + b.h));
  return Math.hypot(dx, dy);
};
export const oneDecimal = (n: number): boolean => Math.abs(Math.round(n * 10) / 10 - n) < 1e-9;
