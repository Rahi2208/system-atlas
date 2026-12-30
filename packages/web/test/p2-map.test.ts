/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tester pass 2 (unit; the P2-1 tests were rewritten for A-M4.3b-13 in round 3, logged in decision-log.md): tests added to kill survivors of the mutant pass over `src/map/*` and to attack the pure code (03-tests.md "M4.3b tester pass 2").
import { describe, expect, it } from 'vitest';
import { layout } from '../src/map/layout.ts';
import { buildModel } from '../src/map/model.ts';
import { neighbor } from '../src/map/nav.ts';
import type { Placed } from '../src/map/layout.ts';
import { F, G, N, S, nums } from './map-helpers.ts';

const key = (nodes: any[], fl: any[] = []): string => buildModel(G(nodes, fl)).key;

describe('model.key: survivors of the mutant pass (M16, M17)', () => {
  it('M16 a change of ONLY the tier number (same ids, same order, same sort position) changes the key (spec: key = ids, tier, order, edge keys)', () => {
    const a = key([N('a', 0, 0), N('b', 1, 0)]);
    const b = key([N('a', 0, 0), N('b', 3, 0)]);
    const c = key([N('a', 0, 0), N('b', 2147483647, 0)]);
    expect(new Set([a, b, c]).size).toBe(3);
  });
  it('M16 a change of ONLY the order number on a lone node changes the key', () => {
    expect(key([N('a', 0, 0)])).not.toBe(key([N('a', 0, 7)]));
  });
  it('M17 the order of the flows, and of the steps inside a flow, does not change the key (same set of edges)', () => {
    const nodes = [N('a', 0, 0), N('b', 1, 0), N('c', 2, 0)];
    const f1 = F('f1', 'one', [S('a', 'b'), S('b', 'c')]);
    const f2 = F('f2', 'two', [S('c', 'a')]);
    expect(key(nodes, [f1, f2])).toBe(key(nodes, [f2, f1]));
    expect(key(nodes, [F('f', 'x', [S('a', 'b'), S('b', 'c')])])).toBe(key(nodes, [F('f', 'x', [S('b', 'c'), S('a', 'b')])]));
  });
  it('the key tells apart 300 random structures (no accidental equality from a weak hash)', () => {
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const n = 3 + rnd(5);
      const nodes = Array.from({ length: n }, (_, j) => N(`n${j}`, rnd(4), rnd(3)));
      const steps = Array.from({ length: 1 + rnd(4) }, () => S(`n${rnd(n)}`, `n${rnd(n)}`));
      const m = buildModel(G(nodes, [F('f', 'f', steps)]));
      const sig = JSON.stringify([m.nodes.map((x) => [x.id, x.tier, x.order]), m.edges.map((e) => e.key).sort()]);
      const k = m.key;
      // equal structure => equal key; different structure => different key
      seen.add(`${sig}=>${k}`);
    }
    const bySig = new Map<string, Set<string>>();
    const byKey = new Map<string, Set<string>>();
    for (const e of seen) {
      const [sig, k] = e.split('=>') as [string, string];
      (bySig.get(sig) ?? bySig.set(sig, new Set()).get(sig)!).add(k);
      (byKey.get(k) ?? byKey.set(k, new Set()).get(k)!).add(sig);
    }
    for (const v of bySig.values()) expect(v.size, 'one structure, one key').toBe(1);
    for (const v of byKey.values()) expect(v.size, 'one key, one structure').toBe(1);
  });
});

describe('attacks on the pure code', () => {
  it('P2-PROTO ids that look like Object internals go through model, layout and nav without touching Object.prototype', () => {
    const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'prototype', 'isPrototypeOf'];
    const g = G(
      ids.map((id, i) => N(id, i % 3, Math.floor(i / 3))),
      [F('__proto__', 'p', ids.slice(0, -1).map((id, i) => S(id, ids[i + 1]!, 'x'))), F('constructor', 'c', [S('constructor', '__proto__')])],
    );
    const m = buildModel(g);
    expect(m.nodes).toHaveLength(8);
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(m, o);
      expect(p.boxes.size).toBe(8);
      for (const id of ids) expect(p.boxes.has(id), `${o} ${id}`).toBe(true);
      for (const id of ids) for (const dir of ['left', 'right', 'up', 'down'] as const) {
        const n = neighbor(p, id, dir);
        expect(n === null || ids.includes(n)).toBe(true);
      }
      expect(p.edges.length).toBe(m.edges.length);
      for (const e of p.edges) expect(e.d).toMatch(/^M-?[\d.]+ -?[\d.]+( C-?[\d.]+ -?[\d.]+ -?[\d.]+ -?[\d.]+ -?[\d.]+ -?[\d.]+)+$/);
    }
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect(({} as any).title).toBeUndefined();
    expect(({} as any).id).toBeUndefined();
    // a model of only such ids still finds its own neighbour
    const only = buildModel(G([N('__proto__', 0, 0), N('constructor', 1, 0)], [F('f', 'f', [S('__proto__', 'constructor')])]));
    expect(neighbor(layout(only, 'horizontal'), '__proto__', 'right')).toBe('constructor');
    expect(neighbor(layout(only, 'horizontal'), 'nope', 'right')).toBeNull();
  });

  it('P2-1 (A-M4.3b-13, RED on purpose until the cap + lazy chips land): 400 nodes with 100000 distinct edges lay out in under 3 s per orientation (was 12.9 s: the chip-spot search was quadratic); at most 3000 edges are placed, the rest is counted in `unplaced`', () => {
    const nodes = Array.from({ length: 400 }, (_, i) => N(`n${i}`, i % 6, Math.floor(i / 6)));
    const steps: any[] = [];
    for (let i = 0; i < 400 && steps.length < 100_000; i++) for (let j = 0; j < 400 && steps.length < 100_000; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, `l${steps.length}`));
    const t0 = performance.now();
    const m = buildModel(G(nodes, [F('f', 'f', steps)]));
    const tModel = performance.now() - t0;
    expect(m.edges.length).toBe(100_000);
    expect(tModel, 'buildModel on 100000 steps').toBeLessThan(2000);
    for (const o of ['horizontal', 'vertical'] as const) {
      const t1 = performance.now();
      const p = layout(m, o);
      const tLayout = performance.now() - t1;
      expect(tLayout, `${o} layout took ${Math.round(tLayout)} ms`).toBeLessThan(3000);
      expect(p.edges.length, `${o}: cap`).toBeLessThanOrEqual(3000);
      expect((p as any).unplaced, `${o}: edges not drawn are counted`).toBe(100_000 - p.edges.length);
    }
  }, 120_000);

  it('P2-1 (A-M4.3b-13) the cap is deterministic, in MODEL order: of 5000 edges exactly the first 3000 model edges are placed and 2000 are counted; same answer twice; 3000 or fewer edges lose nothing', () => {
    const nodes = Array.from({ length: 80 }, (_, i) => N(`n${i}`, i % 4, Math.floor(i / 4)));
    const mk = (n: number): any[] => {
      const steps: any[] = [];
      for (let i = 0; i < 80 && steps.length < n; i++) for (let j = 0; j < 80 && steps.length < n; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, 'x'));
      return steps;
    };
    const m = buildModel(G(nodes, [F('f', 'f', mk(5000))]));
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(m, o);
      expect(p.edges.map((e) => e.key), `${o}: the first 3000 model edges`).toEqual(m.edges.slice(0, 3000).map((e) => e.key));
      expect((p as any).unplaced).toBe(2000);
      expect(layout(m, o)).toEqual(p);
    }
    for (const n of [2999, 3000]) {
      const m2 = buildModel(G(nodes, [F('f', 'f', mk(n))]));
      const p = layout(m2, 'horizontal');
      expect(p.edges.length).toBe(m2.edges.length);
      expect((p as any).unplaced, `${n} edges: nothing is lost`).toBe(0);
    }
  });

  it('P2-1 (A-M4.3b-13, reading F-1: `layout(model, orientation, selectedFlowId?)`) the selected flow\'s edges are ALWAYS placed, even past the cap, and the 3 s budget still holds', () => {
    const nodes = Array.from({ length: 400 }, (_, i) => N(`n${i}`, i % 6, Math.floor(i / 6)));
    const big: any[] = [];
    for (let i = 0; i < 399 && big.length < 60_000; i++) for (let j = 0; j < 399 && big.length < 60_000; j++) if (i !== j) big.push(S(`n${i}`, `n${j}`, `l${big.length}`));
    const small = Array.from({ length: 40 }, (_, i) => S('n399', `n${i}`, `late ${i}`));
    const m = buildModel(G(nodes, [F('big', 'big', big), F('small', 'small', small)]));
    const t0 = performance.now();
    const p = (layout as any)(m, 'horizontal', 'small') as Placed & { unplaced: number };
    const ms = performance.now() - t0;
    expect(ms, `layout with a selected flow took ${Math.round(ms)} ms`).toBeLessThan(3000);
    const keys = new Set(p.edges.map((e) => e.key));
    for (const e of m.edges.filter((x) => x.flowIds.includes('small'))) expect(keys.has(e.key), `flow edge ${e.key} placed`).toBe(true);
    expect(p.edges.length).toBeLessThanOrEqual(3000 + 40);
    expect(p.unplaced).toBe(m.edges.length - p.edges.length);
    for (const e of p.edges.filter((x) => m.edges.find((y) => y.key === x.key)!.flowIds.includes('small'))) expect(e.labelAt.every(Number.isFinite), 'chip spot of a flow edge').toBe(true);
  }, 120_000);

  it('P2-1b 20000 distinct edges on 400 nodes: layout under 1.5 s (today about 0.9 s: green, a guard against it getting worse)', () => {
    const nodes = Array.from({ length: 400 }, (_, i) => N(`n${i}`, i % 6, Math.floor(i / 6)));
    const steps: any[] = [];
    for (let i = 0; i < 400 && steps.length < 20_000; i++) for (let j = 0; j < 400 && steps.length < 20_000; j++) if (i !== j) steps.push(S(`n${i}`, `n${j}`, 'x'));
    const m = buildModel(G(nodes, [F('f', 'f', steps)]));
    const t1 = performance.now();
    layout(m, 'vertical');
    expect(performance.now() - t1).toBeLessThan(1500);
  }, 60_000);

  it('P2-NUM layout output has only finite numbers whatever the input (huge tiers and orders, 5000-char labels, duplicate ids)', () => {
    const g = G(
      [N('a', 2147483647, 2147483647), N('b', -2147483648, -5), N('c', 0, 0), N('a', 1, 1), N('d', 0, 0)],
      [F('f', 'x', [S('a', 'b', 'x'.repeat(5000)), S('b', 'c', ''), S('c', 'd', '‮'), S('d', 'a', 'y')])],
    );
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(buildModel(g), o);
      expect(Number.isFinite(p.width) && Number.isFinite(p.height)).toBe(true);
      for (const b of p.boxes.values()) expect([b.x, b.y, b.w, b.h].every(Number.isFinite)).toBe(true);
      for (const e of p.edges) expect(nums(e.d).every(Number.isFinite) && e.labelAt.every(Number.isFinite)).toBe(true);
    }
  });
});

// a hand-made Placed: boxes are 10 x 10, `at` gives the centre
const placedAt = (pts: Record<string, [number, number]>): Placed => ({
  boxes: new Map(Object.entries(pts).map(([id, [cx, cy]]) => [id, { x: cx - 5, y: cy - 5, w: 10, h: 10 }])),
  edges: [],
  width: 1000,
  height: 1000,
});

describe('neighbor: the pinned rule (A-M4.3b-3), survivors N01-N04, N09', () => {
  it('N01-N04 a box exactly on the diagonal (|dx| = |dy|) belongs to BOTH of its half-planes: right and down, left and up, ...', () => {
    const p = placedAt({ me: [100, 100], br: [150, 150], bl: [50, 150], tr: [150, 50], tl: [50, 50] });
    expect(neighbor(p, 'me', 'right')).not.toBeNull();
    // br is on both the right and the down diagonal: the only candidate for each direction it belongs to
    expect(neighbor(p, 'me', 'right')).toBe('br'); // tie by id: 'br' < 'tr'
    expect(neighbor(p, 'me', 'down')).toBe('bl'); // bl and br both on the down diagonal, same distance: smaller id
    expect(neighbor(p, 'me', 'left')).toBe('bl');
    expect(neighbor(p, 'me', 'up')).toBe('tl');
    const only = (id: string, dir: 'left' | 'right' | 'up' | 'down', c: [number, number]) => neighbor(placedAt({ me: [100, 100], [id]: c }), 'me', dir);
    expect(only('x', 'right', [150, 150])).toBe('x');
    expect(only('x', 'right', [150, 50])).toBe('x');
    expect(only('x', 'left', [50, 150])).toBe('x');
    expect(only('x', 'left', [50, 50])).toBe('x');
    expect(only('x', 'down', [150, 150])).toBe('x');
    expect(only('x', 'down', [50, 150])).toBe('x');
    expect(only('x', 'up', [150, 50])).toBe('x');
    expect(only('x', 'up', [50, 50])).toBe('x');
  });
  it('N01-N04 just past the diagonal belongs to the other axis only', () => {
    const only = (dir: 'left' | 'right' | 'up' | 'down', c: [number, number]) => neighbor(placedAt({ me: [100, 100], x: c }), 'me', dir);
    expect(only('right', [150, 151])).toBeNull();
    expect(only('down', [150, 151])).toBe('x');
    expect(only('left', [50, 151])).toBeNull();
    expect(only('up', [151, 50])).toBeNull();
    expect(only('right', [151, 150])).toBe('x');
  });
  it('N09 the nearest is by straight-line (centre) distance, not by walking distance: a diagonal box 106 away beats a straight one 110 away', () => {
    const p = placedAt({ me: [0, 0], straight: [110, 0], diagonal: [75, 75] });
    expect(neighbor(p, 'me', 'right')).toBe('diagonal');
    expect(neighbor(p, 'me', 'down')).toBe('diagonal');
  });
  it('a candidate exactly level (dy = 0) is not "down" or "up", one exactly above is not "left" or "right" unless on the diagonal', () => {
    const p = placedAt({ me: [0, 0], e: [50, 0], s: [0, 50] });
    expect(neighbor(p, 'me', 'right')).toBe('e');
    expect(neighbor(p, 'me', 'down')).toBe('s');
    expect(neighbor(p, 'me', 'left')).toBeNull();
    expect(neighbor(p, 'me', 'up')).toBeNull();
  });
});

describe('layout numbers: rounding and a golden of the v9 port (survivors L01-L48)', () => {
  const teamChat = () =>
    G(
      [N('a', 0, 0), N('b', 0, 1), N('c', 0, 2), N('d', 0, 3), N('e', 0, 4), N('f', 0, 5), N('s', 2, 0), N('r1', 2, 1), N('r2', 2, 2), N('r3', 2, 3), N('db', 4, 0)],
      [
        F('f1', 'one', [S('a', 's', 'first call'), S('s', 'r1', 'then'), S('r1', 'db', 'store'), S('db', 'r1', 'rows', true)]),
        F('f2', 'two', [S('b', 's', 'second call'), S('s', 'r2', 'then'), S('r2', 'db', 'store'), S('s', 'db', 'direct')]),
        F('f3', 'three', [S('c', 's', 'x'), S('d', 's', 'y'), S('e', 'r3', 'long jump'), S('f', 'db', 'longer jump'), S('r3', 'a', 'back')]),
      ],
    );
  it('L10 every number of every path `d` equals itself rounded to 0.1, and some of them really have a decimal (it is 0.1, not whole pixels)', () => {
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(buildModel(teamChat()), o);
      const all = p.edges.flatMap((e) => nums(e.d));
      expect(all.length).toBeGreaterThan(40);
      for (const v of all) expect(Math.round(v * 10) / 10).toBe(v);
      expect(all.some((v) => Math.abs(v - Math.round(v)) > 1e-9), `${o}: a decimal appears`).toBe(true);
      for (const b of p.boxes.values()) for (const v of [b.x, b.y]) expect(Math.round(v * 10) / 10).toBe(v);
    }
  });
  // TODO-regenerate (A-M4.3b-22): this golden pins coordinates that A-M4.3b-16/17 change ON PURPOSE (vertical rows <= 2, horizontal sub-columns of 5). It is RED until the coder regenerates ONLY this snapshot with `vitest -u` (packages/web/test/__snapshots__/p2-map.test.ts.snap) and logs it in decision-log.md. The property tests in p2-map-r3.test.ts are the real contract.
  it('golden: the placed boxes, canvas size, paths and chip spots of a 11-node / 3-tier graph, both orientations (a change here is a LAYOUT change: update the snapshot on purpose)', () => {
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(buildModel(teamChat()), o);
      expect({ width: p.width, height: p.height, boxes: [...p.boxes.entries()], edges: p.edges }).toMatchSnapshot(o);
    }
  });
  // TODO-regenerate (A-M4.3b-22): same as above for the detour graph.
  it('golden: a box in the way (the detour sides) and three edges sharing one side (the port spread)', () => {
    const g = G(
      [N('l', 0, 0), N('m', 1, 0), N('r', 2, 0), N('t', 0, 1), N('u', 2, 1), N('v', 2, 2), N('w', 2, 3)],
      [F('f', 'x', [S('l', 'r', 'across'), S('r', 'l', 'back'), S('t', 'u', 'under'), S('t', 'v', 'under 2'), S('t', 'w', 'under 3'), S('l', 'm', 'near'), S('m', 'r', 'near 2'), S('t', 'm', 'a very long label that goes on and on and on and on and on and on and on'), S('u', 'l', 'back long label for the chip'), S('v', 'm', 'q'), S('w', 'm', 'r')])],
    );
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(buildModel(g), o);
      expect({ width: p.width, height: p.height, boxes: [...p.boxes.entries()], edges: p.edges }).toMatchSnapshot(`detour ${o}`);
    }
  });
});
