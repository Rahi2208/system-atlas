/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b round 3 (unit, RED on purpose): PROPERTY tests for A-M4.3b-16 (vertical rows <= 2, fit the width), A-M4.3b-17 (sub-columns of 5, scale range [0.15, 2]).
// They say WHAT must hold, not the exact coordinates (the golden in p2-map.test.ts carries a TODO-regenerate for those). See 03-tests.md "M4.3b round 3 tests".
import { describe, expect, it } from 'vitest';
import { GH, GW, layout } from '../src/map/layout.ts';
import type { Box } from '../src/map/layout.ts';
import { buildModel } from '../src/map/model.ts';
import { K_MAX, K_MIN, fit, zoomAt } from '../src/map/viewport.ts';
import { F, G, N, S } from './map-helpers.ts';

/** one tier (tier 0) of n nodes, plus one node in tier 2 so there is a second tier to keep apart */
const oneTier = (n: number, tier = 0): ReturnType<typeof G> =>
  G([...Array.from({ length: n }, (_, i) => N(`a${i}`, tier, i)), N('z', tier + 2, 0)], [F('f', 'f', [S('a0', 'z', 'x')])]);
const tierBoxes = (n: number, o: 'horizontal' | 'vertical'): { boxes: Box[]; width: number; height: number; all: Map<string, Box> } => {
  const p = layout(buildModel(oneTier(n)), o);
  return { boxes: Array.from({ length: n }, (_, i) => p.boxes.get(`a${i}`)!), width: p.width, height: p.height, all: p.boxes };
};
const groupBy = (xs: Box[], f: (b: Box) => number): number[][] => {
  const m = new Map<number, number[]>();
  xs.forEach((b, i) => (m.get(f(b)) ?? m.set(f(b), []).get(f(b))!).push(i));
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
};

describe('UX-1 vertical orientation: a tier row holds at most 2 boxes (A-M4.3b-16)', () => {
  it('UX-1 for tiers of 1..13 nodes no row (same y) has more than 2 boxes, rows of one tier are balanced (sizes differ by at most 1), and there are ceil(n/2) of them', () => {
    for (let n = 1; n <= 13; n++) {
      const { boxes } = tierBoxes(n, 'vertical');
      const rows = groupBy(boxes, (b) => b.y);
      expect(Math.max(...rows.map((r) => r.length)), `n=${n} max per row`).toBeLessThanOrEqual(2);
      expect(rows.length, `n=${n} rows`).toBe(Math.ceil(n / 2));
      expect(Math.max(...rows.map((r) => r.length)) - Math.min(...rows.map((r) => r.length)), `n=${n} balanced`).toBeLessThanOrEqual(1);
      expect(rows.flat(), `n=${n} model order is kept, row by row`).toEqual(Array.from({ length: n }, (_, i) => i));
    }
  });
  it('UX-1 the vertical world is at most 2 boxes wide: width <= 2 * 184 + 32 + 2 * 24 = 448 for any tier size, and no box leaves the world', () => {
    for (const n of [1, 2, 3, 6, 9, 40]) {
      const { width, all } = tierBoxes(n, 'vertical');
      expect(width, `n=${n}`).toBeLessThanOrEqual(448);
      for (const b of all.values()) expect(b.x >= 0 && b.x + b.w <= width, `n=${n} inside`).toBe(true);
    }
  });
  it('UX-1 rows never overlap, and a later tier sits below every box of the earlier tier', () => {
    const { all } = tierBoxes(7, 'vertical');
    const list = [...all.values()];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i]!, b = list[j]!;
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${i} vs ${j} overlap`).toBe(false);
    }
    expect(all.get('z')!.y).toBeGreaterThan(Math.max(...Array.from({ length: 7 }, (_, i) => all.get(`a${i}`)!.y)) + GH - 1);
  });
});

describe('UX-2 horizontal orientation: a tier of more than 5 nodes wraps into ceil(n/5) balanced sub-columns (A-M4.3b-17)', () => {
  it('UX-2 team-chat shape: 6 nodes in tier 0 become 2 sub-columns of 3 (first sub-column holds the first 3 ids), left to right', () => {
    const { boxes } = tierBoxes(6, 'horizontal');
    const cols = groupBy(boxes, (b) => b.x);
    expect(cols).toEqual([[0, 1, 2], [3, 4, 5]]);
    expect(boxes[0]!.y).toBeLessThan(boxes[1]!.y);
    expect(boxes[0]!.y).toBe(boxes[3]!.y);
  });
  it('UX-2 sub-column count is ceil(n/5), sizes differ by at most 1 and none exceeds 5, for n = 1..30', () => {
    for (let n = 1; n <= 30; n++) {
      const { boxes } = tierBoxes(n, 'horizontal');
      const cols = groupBy(boxes, (b) => b.x);
      expect(cols.length, `n=${n} sub-columns`).toBe(Math.ceil(n / 5));
      const sizes = cols.map((c) => c.length);
      expect(Math.max(...sizes), `n=${n} max`).toBeLessThanOrEqual(5);
      expect(Math.max(...sizes) - Math.min(...sizes), `n=${n} balanced`).toBeLessThanOrEqual(1);
      expect(sizes[0], `n=${n} the first sub-column is never the smaller one`).toBe(Math.max(...sizes));
      expect(cols.flat(), `n=${n} model order is kept`).toEqual(Array.from({ length: n }, (_, i) => i));
    }
  });
  it('UX-2 sub-columns of one tier do not overlap, stay left of the next tier, and the world is wider than it was but much lower (6 tall -> 3 tall)', () => {
    const one = tierBoxes(5, 'horizontal');
    const two = tierBoxes(6, 'horizontal');
    expect(two.width).toBeGreaterThan(one.width);
    expect(two.height, 'a 6-node tier no longer makes a column 6 boxes tall').toBeLessThanOrEqual(one.height);
    const right0 = Math.max(...two.boxes.map((b) => b.x + b.w));
    expect(two.all.get('z')!.x).toBeGreaterThan(right0);
    const gap = two.boxes[3]!.x - (two.boxes[0]!.x + GW);
    expect(gap, 'a gap between the two sub-columns').toBeGreaterThan(0);
  });
  it('UX-2 vertical orientation is NOT split into 5s (it follows the rows <= 2 rule): 6 nodes = 3 rows of 2', () => {
    expect(groupBy(tierBoxes(6, 'vertical').boxes, (b) => b.y)).toEqual([[0, 1], [2, 3], [4, 5]]);
  });
});

describe('UX-3 view scale range [0.15, 2] (A-M4.3b-17)', () => {
  it('UX-3 K_MIN is 0.15 and K_MAX 2', () => {
    expect(K_MIN).toBe(0.15);
    expect(K_MAX).toBe(2);
  });
  it('UX-3 fit goes below the old floor: a map 2.5 times bigger than the box lands at 0.4 or less but not at the floor, a gigantic one at exactly 0.15', () => {
    const k = fit({ w: 1000, h: 700 }, { w: 4000, h: 2000 }, 16).k;
    expect(k).toBeCloseTo(Math.min(968 / 4000, 668 / 2000), 6);
    expect(k).toBeLessThan(0.4);
    expect(fit({ w: 1000, h: 700 }, { w: 90000, h: 90000 }, 16).k).toBe(0.15);
  });
  it('UX-3 zoomAt reaches 0.15 (not 0.4) and the point under the pointer holds for the k that was reached', () => {
    const z = zoomAt({ x: 10, y: 20, k: 0.3 }, 0.1, 100, 100);
    expect(z.k).toBe(0.15);
    expect((100 - z.x) / z.k).toBeCloseTo((100 - 10) / 0.3, 6);
    expect(zoomAt({ x: 5, y: 6, k: 0.15 }, 0.5, 50, 50)).toEqual({ x: 5, y: 6, k: 0.15 });
  });
});

describe('UX-1 fit in vertical orientation fits the WIDTH only (A-M4.3b-16, reading F-3: `fit(box, content, pad, orientation)`)', () => {
  const fitV = (b: any, c: any, pad = 16): { x: number; y: number; k: number } => (fit as any)(b, c, pad, 'vertical');
  it('UX-1 k comes from the width alone: a 360 px stage and a 400 px wide, 3000 px tall world give (360 - 32) / 400 = 0.82, and the world is centred sideways', () => {
    const v = fitV({ w: 360, h: 518 }, { w: 400, h: 3000 });
    expect(v.k).toBeCloseTo(0.82, 6);
    expect(v.x).toBeCloseTo((360 - 400 * v.k) / 2, 6);
  });
  it('UX-1 the TOP of the world is what you see first (the user pans down): the world starts near the top of the stage, not centred off screen', () => {
    const v = fitV({ w: 360, h: 518 }, { w: 400, h: 3000 });
    expect(v.y).toBeGreaterThanOrEqual(0);
    expect(v.y).toBeLessThanOrEqual(32);
  });
  it('UX-1 at 360 px the 448 px world of the layout (2 boxes + padding) gets k >= 0.75 so node text is about 10 px (RED if the padding eats the width: (360 - 32) / 448 = 0.73)', () => {
    const p = layout(buildModel(oneTier(6)), 'vertical');
    const v = fitV({ w: 360, h: 518 }, { w: p.width, h: p.height });
    expect(v.k, `world ${p.width} px wide`).toBeGreaterThanOrEqual(0.75);
  });
  it('UX-1 horizontal (and the 3-argument call) still fit BOTH sides, so the old behaviour stays for desktop', () => {
    const c = { w: 1500, h: 900 };
    const b = { w: 1000, h: 500 };
    expect(fit(b, c, 16).k).toBeCloseTo(Math.min(968 / 1500, 468 / 900), 6);
    expect((fit as any)(b, c, 16, 'horizontal')).toEqual(fit(b, c, 16));
  });
});
