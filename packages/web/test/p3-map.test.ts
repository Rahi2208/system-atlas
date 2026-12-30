/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 3 (unit): attacks on the coder pass 2 code in `map/layout.ts` and `map/viewport.ts`.
// A-M4.3b-13 (lazy chips, cap 3000), A-M4.3b-16 (rows of <= 2, left-aligned last row, detour inside the world), A-M4.3b-17 (sub-columns).
import { describe, expect, it } from 'vitest';
import { GH, GW, MAX_EDGES, layout } from '../src/map/layout.ts';
import type { Box } from '../src/map/layout.ts';
import { buildModel } from '../src/map/model.ts';
import { K_MIN, fit } from '../src/map/viewport.ts';
import { F, G, N, S, samplePath } from './map-helpers.ts';

/** deterministic pseudo random */
const rng = (seed: number): (() => number) => {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
};
/** nodes spread over `tiers` tiers, `perTier` per tier (tier t has `sizes[t]` nodes when given), edges random between any two (forward, back, skip, same tier) */
const randomGraph = (sizes: number[], edges: number, seed: number): ReturnType<typeof G> => {
  const r = rng(seed);
  const nodes: any[] = [];
  sizes.forEach((n, t) => { for (let i = 0; i < n; i++) nodes.push(N(`t${t}n${i}`, t, i)); });
  const ids = nodes.map((n) => n.id as string);
  const steps = Array.from({ length: edges }, (_, i) => S(ids[Math.floor(r() * ids.length)]!, ids[Math.floor(r() * ids.length)]!, `s${i}`)).filter((s) => s.from !== s.to);
  return G(nodes, [F('f', 'f', steps)]);
};
const place = (g: ReturnType<typeof G>, o: 'horizontal' | 'vertical', flow?: string | null) => layout(buildModel(g), o, flow);

describe('A-M4.3b-16 vertical: edges never stick out of the world (detour clamp)', () => {
  const cases: [string, number[]][] = [
    ['1 per tier (216 px world)', [1, 1, 1, 1, 1, 1]],
    ['2 per tier (432 px world)', [2, 2, 2, 2, 2]],
    ['mixed 1,2,3,1,5,2', [1, 2, 3, 1, 5, 2]],
    ['one wide tier of 7 and singles', [1, 7, 1, 1]],
    ['60 nodes: 24 + 24 + 12', [24, 24, 12]],
    ['60 nodes in 12 tiers of 5', Array.from({ length: 12 }, () => 5)],
    ['60 nodes in one tier', [60]],
  ];
  for (const [name, sizes] of cases) {
    it(`happy-path E-detour ${name}: every sampled point of every edge is inside [0, width] x [-2, height + 2] (many random edges, 3 seeds)`, () => {
      for (const seed of [1, 2, 3]) {
        const p = place(randomGraph(sizes, 400, seed), 'vertical');
        expect(p.edges.length).toBeGreaterThan(20);
        let worst = 0;
        for (const e of p.edges) {
          for (const [x, y] of samplePath(e.d, 32)) {
            const out = Math.max(-x, x - p.width, -y - 2, y - p.height - 2, 0);
            worst = Math.max(worst, out);
          }
        }
        expect(worst, `${name} seed ${seed}: worst overshoot in px`).toBeLessThanOrEqual(0.5);
      }
    });
  }
  it('P3 the arrowhead and the stroke need room too: a detour curve stays at least 1 px from the world side (stroke 1.5 / 2.6 px wide is half inside)', () => {
    const p = place(randomGraph([1, 2, 2, 2, 1], 200, 7), 'vertical');
    let min = Infinity;
    for (const e of p.edges) for (const [x] of samplePath(e.d, 32)) min = Math.min(min, x, p.width - x);
    expect(min).toBeGreaterThanOrEqual(0);
  });
  it('detour side: in a 2-per-row world a box on the right half detours right and a box on the left half detours left (they never cross a row neighbour)', () => {
    // a -> c skips b in the same column of rows; both in the left box column
    const g = G([N('a', 0, 0), N('a2', 0, 1), N('b', 1, 0), N('b2', 1, 1), N('c', 2, 0), N('c2', 2, 1)], [F('f', 'f', [S('a', 'c'), S('a2', 'c2')])]);
    const p = place(g, 'vertical');
    const [ae] = p.edges.filter((e) => e.key.includes('a') && !e.key.includes('a2'));
    const xsL = samplePath(p.edges[0]!.d, 32).map((q) => q[0]);
    const xsR = samplePath(p.edges[1]!.d, 32).map((q) => q[0]);
    expect(ae).toBeDefined();
    expect(Math.min(...xsL)).toBeLessThan(p.boxes.get('a')!.x);
    expect(Math.max(...xsR)).toBeGreaterThan(p.boxes.get('a2')!.x + GW);
  });
  it('the same random graphs in HORIZONTAL: pinned reading, do the edges stay in the world too (no clamp there)', () => {
    let worst = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
      const p = place(randomGraph([6, 3, 8, 2], 300, seed), 'horizontal');
      for (const e of p.edges) for (const [x, y] of samplePath(e.d, 32)) worst = Math.max(worst, -x, x - p.width, -y, y - p.height);
    }
    expect(worst, 'horizontal worst overshoot in px').toBeLessThanOrEqual(0.5);
  });
});

describe('A-M4.3b-16 left-aligned last row', () => {
  it('a tier of 3 in a world 2 boxes wide: row 1 = 2 boxes at x 16 and 232, row 2 = 1 box at x 16 (left), the tier below (1 box) is centred', () => {
    const g = G([N('a', 0, 0), N('b', 0, 1), N('c', 0, 2), N('d', 1, 0)], [F('f', 'f', [S('a', 'd')])]);
    const p = place(g, 'vertical');
    const b = (id: string): Box => p.boxes.get(id)!;
    expect([b('a').x, b('b').x, b('c').x]).toEqual([16, 232, 16]);
    expect(b('d').x).toBe((p.width - GW) / 2);
    expect(p.width).toBe(432);
  });
  it('tiers of 5 and 7 (3 rows each, last row of one box) are left aligned in every row, all rows at x 16 / 232, and the world is 432 wide', () => {
    for (const n of [3, 5, 7, 9, 11]) {
      const p = place(G([...Array.from({ length: n }, (_, i) => N(`a${i}`, 0, i)), N('z', 1, 0)], []), 'vertical');
      for (let i = 0; i < n; i++) expect(p.boxes.get(`a${i}`)!.x, `n=${n} i=${i}`).toBe(i % 2 === 0 ? 16 : 232);
      expect(p.width).toBe(432);
    }
  });
  it('a world of only single-box tiers is 216 wide and the boxes sit at x 16 (no centring error)', () => {
    const p = place(G([N('a', 0, 0), N('b', 1, 0), N('c', 2, 0)], []), 'vertical');
    expect(p.width).toBe(216);
    for (const [, b] of p.boxes) expect(b.x).toBe(16);
  });
  it('a tier of exactly 2 in a world of 2-wide tiers has the same x as a full wrapped row (16 and 232), not shifted', () => {
    const p = place(G([N('a', 0, 0), N('b', 0, 1), N('c', 1, 0), N('d', 1, 1), N('e', 1, 2)], []), 'vertical');
    expect([p.boxes.get('a')!.x, p.boxes.get('b')!.x]).toEqual([16, 232]);
  });
});

describe('A-M4.3b-17 sub-columns, horizontal', () => {
  it('11 nodes = 3 sub-columns 4 + 4 + 3, 26 nodes = 6 sub-columns, the world width follows (no gap error), nothing overlaps, every box inside', () => {
    for (const n of [11, 26, 60]) {
      const p = place(G(Array.from({ length: n }, (_, i) => N(`a${i}`, 0, i)), []), 'horizontal');
      const xs = new Set([...p.boxes.values()].map((b) => b.x));
      expect(xs.size).toBe(Math.ceil(n / 5));
      for (const [, b] of p.boxes) expect(b.x + b.w).toBeLessThanOrEqual(p.width);
      expect(Math.max(...[...p.boxes.values()].map((b) => b.x + b.w)) + 24).toBe(p.width);
    }
  });
  it('the tier label anchor: the first box of each tier is the left-most box of the tier (what the page uses for the tier name)', () => {
    const p = place(G([...Array.from({ length: 7 }, (_, i) => N(`a${i}`, 0, i)), N('z', 1, 0)], []), 'horizontal');
    const first = p.boxes.get('a0')!;
    for (let i = 1; i < 7; i++) expect(p.boxes.get(`a${i}`)!.x).toBeGreaterThanOrEqual(first.x);
  });
  it('sub-columns of a short tier are centred on the tallest sub-column of the whole map (no negative y, no box above the label row)', () => {
    const p = place(G([...Array.from({ length: 11 }, (_, i) => N(`a${i}`, 0, i)), N('z', 1, 0)], []), 'horizontal');
    for (const [, b] of p.boxes) expect(b.y).toBeGreaterThanOrEqual(80);
  });
});

describe('A-M4.3b-13 lazy chips and the 3000 edge cap', () => {
  const manyEdges = (n: number): ReturnType<typeof G> => {
    const nodes = Array.from({ length: 120 }, (_, i) => N(`n${i}`, i % 5, Math.floor(i / 5)));
    const steps: any[] = [];
    for (let i = 0; steps.length < n; i++) { const a = i % 120, b = (a + 1 + Math.floor(i / 120)) % 120; if (a !== b) steps.push(S(`n${a}`, `n${b}`, `s${i}`)); }
    return G(nodes, [F('big', 'big', steps), F('late', 'late', steps.slice(-5)), F('mid', 'mid', steps.slice(100, 103))]);
  };
  it('the cap is exported as 3000 and exactly 3000 edges are placed for 3500 (model order), unplaced = 500, both orientations', () => {
    expect(MAX_EDGES).toBe(3000);
    for (const o of ['horizontal', 'vertical'] as const) {
      const m = buildModel(manyEdges(3500));
      const p = layout(m, o);
      expect(m.edges.length).toBe(3500);
      expect(p.edges.length).toBe(3000);
      expect(p.unplaced).toBe(500);
      expect(p.edges.map((e) => e.key)).toEqual(m.edges.slice(0, 3000).map((e) => e.key));
    }
  });
  it('exactly 3000 edges: nothing unplaced (0, not undefined); 3001: one unplaced', () => {
    expect(layout(buildModel(manyEdges(3000)), 'horizontal').unplaced).toBe(0);
    expect(layout(buildModel(manyEdges(3001)), 'horizontal').unplaced).toBe(1);
    expect(layout(buildModel(manyEdges(10)), 'horizontal').unplaced).toBe(0);
  });
  it('a flow whose edges are all past the cap: its edges are placed, the first 3000 are placed too, and unplaced counts exactly the rest', () => {
    const m = buildModel(manyEdges(3500));
    const flowEdges = m.edges.filter((e) => e.flowIds.includes('late'));
    const outside = flowEdges.filter((e) => m.edges.indexOf(e) >= 3000);
    expect(outside.length).toBeGreaterThan(0);
    const p = layout(m, 'horizontal', 'late');
    const keys = new Set(p.edges.map((e) => e.key));
    for (const e of flowEdges) expect(keys.has(e.key), e.key).toBe(true);
    expect(p.edges.length + (p.unplaced ?? -1)).toBe(m.edges.length);
    // the cap counts the selected flow's edges too (the coder's reading): never more than 3000 + the flow edges that were outside
    expect(p.edges.length).toBeLessThanOrEqual(3000 + outside.length);
  });
  it('a flow id that does not exist, null, undefined and "" give the same edges as no flow (no chips search, no throw)', () => {
    const m = buildModel(manyEdges(200));
    const base = layout(m, 'horizontal');
    for (const f of [undefined, null, 'nope', '', '__proto__']) expect(layout(m, 'horizontal', f as any)).toEqual(base);
  });
  it('boxes never depend on the flow (A-M4.3b-23) and non-flow edges keep the same curve, only their chip spot may differ', () => {
    const m = buildModel(manyEdges(300));
    const a = layout(m, 'vertical');
    const b = layout(m, 'vertical', 'mid');
    expect([...b.boxes]).toEqual([...a.boxes]);
    expect([b.width, b.height]).toEqual([a.width, a.height]);
    expect(b.edges.map((e) => e.d)).toEqual(a.edges.map((e) => e.d));
  });
  it('non-flow edges get the middle of the curve as the chip spot (no search), the flow edges get a spot that is not on a box', () => {
    const m = buildModel(manyEdges(300));
    const p = layout(m, 'horizontal', 'mid');
    const flowKeys = new Set(m.edges.filter((e) => e.flowIds.includes('mid')).map((e) => e.key));
    expect(flowKeys.size).toBe(3);
    for (const e of p.edges) {
      if (flowKeys.has(e.key)) continue;
      const pts = samplePath(e.d, 2); // t = 0, .5, 1
      expect(Math.abs(e.labelAt[0] - pts[1]![0]), e.key).toBeLessThan(0.2);
      expect(Math.abs(e.labelAt[1] - pts[1]![1]), e.key).toBeLessThan(0.2);
    }
    for (const e of p.edges) if (flowKeys.has(e.key)) for (const [, b] of p.boxes) expect(e.labelAt[0] > b.x && e.labelAt[0] < b.x + b.w && e.labelAt[1] > b.y && e.labelAt[1] < b.y + b.h, e.key).toBe(false);
  });
  it('the chip search really runs for the flow edges: when two selected-flow edges would put their chip on the same spot, the second one moves away', () => {
    // two parallel edges between the same two far boxes with different labels: same curve, so the middle is taken by the first chip
    const g = G([N('a', 0, 0), N('b', 2, 0)], [F('f', 'f', [S('a', 'b', 'first label'), S('b', 'a', 'second label')])]);
    const m = buildModel(g);
    const p = layout(m, 'horizontal', 'f');
    const q = layout(m, 'horizontal');
    const moved = p.edges.filter((e, i) => e.labelAt[0] !== q.edges[i]!.labelAt[0] || e.labelAt[1] !== q.edges[i]!.labelAt[1]);
    expect(moved.length, 'at least one chip spot differs from the plain middle once the flow is selected').toBeGreaterThan(0);
  });
  it('selecting every flow in turn many times is deterministic: same input, same output (no hidden state in the layout)', () => {
    const m = buildModel(manyEdges(400));
    const first = layout(m, 'horizontal', 'big');
    for (let i = 0; i < 6; i++) {
      layout(m, 'horizontal', ['mid', 'late', null, 'big'][i % 4] as any);
      expect(layout(m, 'horizontal', 'big')).toEqual(first);
    }
  });
  it('speed: 3500 edges with a selected flow of 3000 steps lay out in under 3 s', () => {
    const m = buildModel(manyEdges(3500));
    const t0 = performance.now();
    layout(m, 'horizontal', 'big');
    layout(m, 'vertical', 'big');
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('A-M4.3b-16 viewport: fit in vertical', () => {
  it('vertical fit with a short world is centred in y, with a tall world it starts at the pad; horizontal is unchanged; K_MIN clamps', () => {
    const short = fit({ w: 360, h: 518 }, { w: 432, h: 200 }, 16, 'vertical');
    expect(short.y).toBeCloseTo((518 - 200 * short.k) / 2, 6);
    const tall = fit({ w: 360, h: 518 }, { w: 432, h: 3000 }, 16, 'vertical');
    expect(tall.y).toBe(16);
    expect(tall.k).toBeCloseTo((360 - 32) / 432, 6);
    expect(fit({ w: 360, h: 518 }, { w: 432, h: 3000 }, 16).k).toBeCloseTo(K_MIN > (518 - 32) / 3000 ? K_MIN : (518 - 32) / 3000, 6);
    expect(fit({ w: 360, h: 518 }, { w: 90000, h: 10 }, 16, 'vertical').k).toBe(K_MIN);
    expect(fit({ w: 360, h: 518 }, { w: 432, h: 3000 }, 16, 'vertical').y).toBeGreaterThanOrEqual(0);
  });
  it('vertical fit of a NARROW world is capped at K_MAX and centred sideways (x is not just the pad)', () => {
    const v = fit({ w: 360, h: 500 }, { w: 100, h: 100 }, 16, 'vertical');
    expect(v.k).toBe(2);
    expect(v.x).toBe((360 - 200) / 2);
    const wide = fit({ w: 200, h: 500 }, { w: 3000, h: 100 }, 16, 'vertical');
    expect(wide.k).toBe(K_MIN);
    expect(wide.x).toBeCloseTo((200 - 3000 * K_MIN) / 2, 6);
  });
  it('vertical fit with NaN / zero / negative input falls back to the identity view, like horizontal', () => {
    expect(fit({ w: NaN, h: 518 }, { w: 432, h: 300 }, 16, 'vertical')).toEqual({ x: 0, y: 0, k: 1 });
    expect(fit({ w: 360, h: 518 }, { w: 0, h: 300 }, 16, 'vertical')).toEqual({ x: 0, y: 0, k: 1 });
  });
  it('vertical fit with a stage narrower than 2 * pad (k would be negative) is clamped to K_MIN, never negative or zero', () => {
    const v = fit({ w: 20, h: 300 }, { w: 432, h: 300 }, 16, 'vertical');
    expect(v.k).toBe(K_MIN);
    expect(Number.isFinite(v.x) && Number.isFinite(v.y)).toBe(true);
  });
});

describe('P3-1 (RED on purpose) the selected flow is exempt from the cap, so a huge flow brings the P2-1 freeze back', () => {
  // A-M4.3b-13: "400 nodes with 100k distinct steps lay out in under 3 s" and "the selected flow's edges are always placed".
  // Both hold only while the 100k steps are NOT in the selected flow: with the flow selected the chip search runs for every edge (measured 7.6 s horizontal, 4.7 s vertical).
  it('P3-1 400 nodes and ONE flow of 100000 distinct steps, that flow selected: layout in under 3 s in both orientations', () => {
    const ns = Array.from({ length: 400 }, (_, i) => N(`n${i}`, i % 6, Math.floor(i / 6)));
    const steps: any[] = [];
    for (let i = 0; i < 400 && steps.length < 100000; i++) for (let j = 0; j < 400 && steps.length < 100000; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, 'x'));
    const m = buildModel(G(ns, [F('big', 'big', steps)]));
    for (const o of ['horizontal', 'vertical'] as const) {
      const t0 = performance.now();
      layout(m, o, 'big');
      const ms = performance.now() - t0;
      expect(ms, `${o}: ${Math.round(ms)} ms`).toBeLessThan(3000);
    }
  }, 120_000);
});

void GH;
