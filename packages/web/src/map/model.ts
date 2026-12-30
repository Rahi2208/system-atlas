// The map model (pure, no React, no DOM). Untrusted graph in, a safe model out. Every lookup by id goes through a `Map`, never a plain object,
// so ids like `__proto__` or `constructor` are just ids (rule 7). Strings stay exactly as they came: cutting is CSS, bidi marks are `Safe`.
import type { Graph, NodeKind } from '@system-atlas/schema';

export interface MapNode {
  id: string;
  title: string;
  kind: NodeKind;
  tier: number;
  order: number;
  file: string;
  /** index of the compacted tier (tiers 0, 3, 2147483647 are columns 0, 1, 2) */
  col: number;
}
export interface MapEdge {
  key: string;
  from: string;
  to: string;
  label: string;
  flowIds: string[];
}
export const EMPTY_NODE_INDEX: ReadonlyMap<string, MapNode> = new Map();

export interface MapModel {
  byId: ReadonlyMap<string, MapNode>;
  nodes: MapNode[];
  edges: MapEdge[];
  tiers: { tier: number; ids: string[] }[];
  skipped: { edges: number; duplicateNodes: number };
  /** structural hash: ids, tier, order and the edges. Titles, kinds, files, labels and flow names are NOT in it (they never refit the view) */
  key: string;
}

/** plain code-unit order (not locale), so the order is the same on every machine */
export const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** one edge per directed pair; the id lengths make the key unambiguous even when ids contain `>` */
export const edgeKey = (from: string, to: string): string => `${from.length}:${from}>${to}`;

/** a small non-crypto 53-bit hash (cyrb53); the key only has to tell two structures apart */
function hash(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function buildModel(g: Graph): MapModel {
  const byId = new Map<string, MapNode>();
  let duplicateNodes = 0;
  for (const n of g.nodes) {
    if (byId.has(n.id)) {
      duplicateNodes++;
      continue;
    }
    byId.set(n.id, { id: n.id, title: n.title, kind: n.kind, tier: n.tier, order: n.order, file: n.file, col: 0 });
  }
  const nodes = [...byId.values()].sort((a, b) => a.tier - b.tier || a.order - b.order || byCode(a.id, b.id));

  const tiers: { tier: number; ids: string[] }[] = [];
  for (const n of nodes) {
    const last = tiers[tiers.length - 1];
    if (last !== undefined && last.tier === n.tier) last.ids.push(n.id);
    else tiers.push({ tier: n.tier, ids: [n.id] });
    n.col = tiers.length - 1;
  }

  const edgeByKey = new Map<string, MapEdge>();
  const edges: MapEdge[] = [];
  let skippedEdges = 0;
  for (const f of g.flows) {
    for (const s of f.steps) {
      if (s.response === true || s.from === s.to) continue;
      if (!byId.has(s.from) || !byId.has(s.to)) {
        skippedEdges++;
        continue;
      }
      const key = edgeKey(s.from, s.to);
      let e = edgeByKey.get(key);
      if (e === undefined) {
        e = { key, from: s.from, to: s.to, label: s.label, flowIds: [] };
        edgeByKey.set(key, e);
        edges.push(e);
      }
      if (!e.flowIds.includes(f.id)) e.flowIds.push(f.id);
    }
  }

  // A list or oversized graph never asks for layout. Compute the cache key only on first use.
  let key: string | undefined;
  return {
    nodes, byId, edges, tiers, skipped: { edges: skippedEdges, duplicateNodes },
    get key() {
      if (key === undefined) {
        const parts: string[] = nodes.map((n) => `${n.id.length}:${n.id}|${n.tier}|${n.order}`);
        parts.push('#', ...edges.map((e) => e.key).sort(byCode));
        key = `${hash(parts.join('\n'))}.${nodes.length}.${edges.length}`;
      }
      return key;
    },
  };
}
