// M4.3b tests-first: `src/map/layout.ts` (pure, deterministic): D-M1 (one tier engine, two orientations), rule 7 (`d` from numbers only),
// E135/E138 layout part, the `blocked()` check ported from v9.
// Pinned readings (03-tests.md F-L1..F-L5):
//  - a node box is exactly 184 x 54; columns (horizontal) or rows (vertical) follow `col` of the model; inside a column the boxes follow the model order
//    (so the same `(tier, order)` never overlaps and a huge `order` value does not make a huge map: positions come from the INDEX, not from `order`);
//  - a placed edge `d` is one `M x y` followed by one or more `C x1 y1 x2 y2 x y` (smooth cubic curves as v9); it starts and ends within 8 px of the
//    border of its two boxes (the gap is for the arrowhead); every number has at most one decimal;
//  - `labelAt` is finite and inside [-40, width+40] x [-40, height+40]; `width`/`height` cover every box.
import { describe, expect, it } from 'vitest';
import { layout } from '../src/map/layout.ts';
import type { Box } from '../src/map/layout.ts';
import { buildModel } from '../src/map/model.ts';
import { F, G, N, S, bigGraph, dist, nums, oneDecimal, samplePath } from './map-helpers.ts';

const teamChat = () =>
  G(
    [N('a', 0, 0), N('b', 0, 1), N('c', 0, 2), N('s', 2, 0), N('r1', 2, 1), N('r2', 2, 2), N('db', 4, 0)],
    [F('f1', 'one', [S('a', 's'), S('s', 'r1'), S('r1', 'db')]), F('f2', 'two', [S('b', 's'), S('s', 'r2'), S('r2', 'db')])],
  );
const place = (g: ReturnType<typeof G>, o: 'horizontal' | 'vertical') => layout(buildModel(g), o);
const boxList = (p: ReturnType<typeof layout>): [string, Box][] => [...p.boxes.entries()];
const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe('layout: the direct path (horizontal)', () => {
  it('happy-path: every node has a 184 x 54 box; tiers are columns left to right; inside a column the boxes go top to bottom; nothing overlaps; the canvas covers everything', () => {
    const m = buildModel(teamChat());
    const p = layout(m, 'horizontal');
    expect(p.boxes.size).toBe(7);
    for (const [, b] of boxList(p)) expect([b.w, b.h]).toEqual([184, 54]);
    const x = (id: string): number => p.boxes.get(id)!.x;
    const y = (id: string): number => p.boxes.get(id)!.y;
    expect(x('a')).toBe(x('b'));
    expect(x('b')).toBe(x('c'));
    expect(x('s')).toBe(x('r2'));
    expect(x('a')).toBeLessThan(x('s'));
    expect(x('s')).toBeLessThan(x('db'));
    expect(y('a')).toBeLessThan(y('b'));
    expect(y('b')).toBeLessThan(y('c'));
    expect(y('s')).toBeLessThan(y('r1'));
    const list = boxList(p);
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) expect(overlap(list[i]![1], list[j]![1]), `${list[i]![0]} / ${list[j]![0]}`).toBe(false);
    for (const [, b] of list) {
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w).toBeLessThanOrEqual(p.width);
      expect(b.y + b.h).toBeLessThanOrEqual(p.height);
    }
    expect(p.edges.map((e) => e.key).sort()).toEqual(m.edges.map((e) => e.key).sort());
  });

  it('vertical orientation (D-M1): tiers are ROWS top to bottom, boxes inside a row go left to right, same box size, same checks', () => {
    const p = place(teamChat(), 'vertical');
    const x = (id: string): number => p.boxes.get(id)!.x;
    const y = (id: string): number => p.boxes.get(id)!.y;
    for (const [, b] of boxList(p)) expect([b.w, b.h]).toEqual([184, 54]);
    expect(y('a')).toBe(y('b'));
    // A-M4.3b-16: tier of 3 (s, r1, r2) = rows of <= 2 in model order: s,r1 share a row; r2 is alone on the next row, left-aligned under s
    expect(y('s')).toBe(y('r1'));
    expect(y('r2')).toBeGreaterThan(y('s'));
    expect(x('r2')).toBe(x('s'));
    expect(y('r2')).toBeLessThan(y('db'));
    expect(y('a')).toBeLessThan(y('s'));
    expect(y('s')).toBeLessThan(y('db'));
    // A-M4.3b-16: a tier row holds at most 2 boxes, so the 6 clients are 3 rows of 2 (a,b | c,d | e,f), same x pattern in each row
    expect(x('a')).toBeLessThan(x('b'));
    expect(y('b')).toBeLessThan(y('c'));
    expect(x('c')).toBe(x('a'));
    const list = boxList(p);
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) expect(overlap(list[i]![1], list[j]![1])).toBe(false);
    for (const [, b] of list) {
      expect(b.x + b.w).toBeLessThanOrEqual(p.width);
      expect(b.y + b.h).toBeLessThanOrEqual(p.height);
    }
  });

  it('the vertical map of the three-column fixture is narrower than the horizontal one for a tall tier (the point of D-M1: it fits a phone)', () => {
    const tall = G(Array.from({ length: 4 }, (_, i) => N(`n${i}`, i, 0)));
    const h = place(tall, 'horizontal');
    const v = place(tall, 'vertical');
    expect(v.width).toBeLessThan(h.width);
    expect(v.height).toBeGreaterThan(h.height);
  });
});

describe('layout: determinism and numbers', () => {
  it('same input => same output, byte for byte, in both orientations; the order of the input arrays does not matter', () => {
    const g1 = teamChat();
    const g2 = G([...g1.nodes].reverse(), [...g1.flows].reverse());
    for (const o of ['horizontal', 'vertical'] as const) {
      const a = JSON.stringify([...layout(buildModel(g1), o).boxes]);
      expect(JSON.stringify([...layout(buildModel(g1), o).boxes])).toBe(a);
      expect(JSON.stringify([...layout(buildModel(g2), o).boxes])).toBe(a);
      expect(JSON.stringify(layout(buildModel(g1), o))).toBe(JSON.stringify(layout(buildModel(g1), o)));
    }
  });

  it('every number (boxes, size, label points, path numbers) is rounded to 0.1 and finite', () => {
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = place(bigGraph(40), o);
      const all = [p.width, p.height, ...boxList(p).flatMap(([, b]) => [b.x, b.y, b.w, b.h]), ...p.edges.flatMap((e) => [...e.labelAt, ...nums(e.d)])];
      expect(all.length).toBeGreaterThan(100);
      for (const n of all) {
        expect(Number.isFinite(n)).toBe(true);
        expect(oneDecimal(n), `${n} has more than one decimal`).toBe(true);
      }
    }
  });
});

describe('rule 7: `d` is built from numbers only', () => {
  it('rule 7 every `d` is `M x y` then `C` segments, characters from M C digits . , - space only; hostile ids and titles can never be in it', () => {
    const ev = ['__proto__', '"><x', 'url(#x)', '<img onerror=1>'];
    const g = G(ev.map((id, i) => N(id, i % 2, i, { title: `<script>${id}` })), [F('constructor', 'f', [S(ev[0]!, ev[1]!, 'javascript:1'), S(ev[1]!, ev[2]!), S(ev[2]!, ev[3]!), S(ev[0]!, ev[3]!)])]);
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = place(g, o);
      expect(p.edges.length).toBe(4);
      for (const e of p.edges) {
        expect(e.d).toMatch(/^M-?\d+(\.\d)?[ ,]-?\d+(\.\d)?( ?C ?(-?\d+(\.\d)?[ ,]?){6})+$/);
        expect(e.d).not.toMatch(/[^MC0-9., -]/);
        expect(typeof e.labelAt[0]).toBe('number');
      }
      expect(JSON.stringify([...p.boxes.keys()].sort())).toBe(JSON.stringify([...ev].sort()));
    }
  });
});

describe('edges: ports, sides and the blocked() check', () => {
  it('an edge starts at its from-box and ends at its to-box (within 8 px of their borders), in both orientations', () => {
    const g = teamChat();
    const m = buildModel(g);
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(m, o);
      for (const e of p.edges) {
        const me = m.edges.find((x) => x.key === e.key)!;
        const pts = samplePath(e.d, 4);
        expect(dist(p.boxes.get(me.from)!, pts[0]!), `${o} start of ${me.from}>${me.to}`).toBeLessThanOrEqual(8);
        expect(dist(p.boxes.get(me.to)!, pts[pts.length - 1]!), `${o} end of ${me.from}>${me.to}`).toBeLessThanOrEqual(8);
      }
    }
  });

  it('blocked(): a long edge over a node in between goes AROUND it: a -> c in one row with b between never crosses the inside of b, in both orientations', () => {
    const g = G([N('a', 0, 0), N('b', 2, 0), N('c', 4, 0)], [F('f', 'n', [S('a', 'c', 'long'), S('a', 'b'), S('b', 'c')])]);
    const m = buildModel(g);
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(m, o);
      const long = p.edges.find((e) => m.edges.find((x) => x.key === e.key && x.from === 'a' && x.to === 'c'))!;
      const b = p.boxes.get('b')!;
      const inner = { x: b.x + 2, y: b.y + 2, w: b.w - 4, h: b.h - 4 };
      for (const pt of samplePath(long.d, 60)) expect(dist(inner, pt) > 0, `${o}: the curve passes through b at ${pt}`).toBe(true);
    }
  });

  it('no edge curve runs through the inside of a box that is not one of its two ends (the 7-node fixture, both orientations)', () => {
    const m = buildModel(teamChat());
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = layout(m, o);
      for (const e of p.edges) {
        const me = m.edges.find((x) => x.key === e.key)!;
        for (const [id, b] of boxList(p)) {
          if (id === me.from || id === me.to) continue;
          const inner = { x: b.x + 3, y: b.y + 3, w: b.w - 6, h: b.h - 6 };
          for (const pt of samplePath(e.d, 40)) expect(dist(inner, pt) > 0, `${o}: ${me.from}>${me.to} crosses ${id}`).toBe(true);
        }
      }
    }
  });

  it('labelAt is a finite point near the map', () => {
    const p = place(teamChat(), 'horizontal');
    for (const e of p.edges) {
      expect(Number.isFinite(e.labelAt[0]) && Number.isFinite(e.labelAt[1])).toBe(true);
      expect(e.labelAt[0]).toBeGreaterThanOrEqual(-40);
      expect(e.labelAt[0]).toBeLessThanOrEqual(p.width + 40);
      expect(e.labelAt[1]).toBeGreaterThanOrEqual(-40);
      expect(e.labelAt[1]).toBeLessThanOrEqual(p.height + 40);
    }
  });
});

describe('E130 / E131 / E135 / E134 / E138 on the layout', () => {
  it('E130 an empty model gives an empty layout with a finite size, in both orientations', () => {
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = place(G([]), o);
      expect(p.boxes.size).toBe(0);
      expect(p.edges).toEqual([]);
      expect(Number.isFinite(p.width) && Number.isFinite(p.height)).toBe(true);
      expect(p.width).toBeGreaterThanOrEqual(0);
    }
  });

  it('E131 one node and no edge: one box, no edge, a canvas that holds it', () => {
    const p = place(G([N('only', 0, 0)]), 'horizontal');
    expect(p.boxes.size).toBe(1);
    expect(p.edges).toEqual([]);
    expect(p.width).toBeGreaterThanOrEqual(184);
    expect(p.height).toBeGreaterThanOrEqual(54);
  });

  it('E135 four nodes with the same (tier, order) do not overlap and are in model order', () => {
    const g = G(['d', 'c', 'b', 'a'].map((id) => N(id, 0, 0)));
    for (const o of ['horizontal', 'vertical'] as const) {
      const p = place(g, o);
      const list = boxList(p);
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) expect(overlap(list[i]![1], list[j]![1])).toBe(false);
      if (o === 'horizontal') {
        const ys = ['a', 'b', 'c', 'd'].map((id) => p.boxes.get(id)!.y);
        expect(ys).toEqual([...ys].sort((x, y) => x - y));
      } else {
        // A-M4.3b-16: rows of <= 2 filled in model order: (a,b) then (c,d); rows go down, inside a row left to right, same x pattern in each row
        const B = (id: string) => p.boxes.get(id)!;
        expect(B('a').y).toBe(B('b').y);
        expect(B('c').y).toBe(B('d').y);
        expect(B('a').y).toBeLessThan(B('c').y);
        expect(B('a').x).toBeLessThan(B('b').x);
        expect(B('c').x).toBe(B('a').x);
        expect(B('d').x).toBe(B('b').x);
      }
    }
  });

  it('E134 huge tier numbers and huge `order` values do not make a huge map (positions follow the index): tiers 0 / 2147483647, orders 0 / 1000000', () => {
    const p = place(G([N('a', 0, 0), N('b', 2147483647, 1_000_000), N('c', 7, 3)], [F('f', 'n', [S('a', 'c'), S('c', 'b')])]), 'horizontal');
    expect(p.width).toBeLessThan(3000);
    expect(p.height).toBeLessThan(1000);
    expect(p.boxes.get('a')!.x).toBeLessThan(p.boxes.get('c')!.x);
    expect(p.boxes.get('c')!.x).toBeLessThan(p.boxes.get('b')!.x);
  });

  it('E138 200 and 400 nodes are laid out in one pass well inside the budget (the page budget is 400 ms for 200 nodes laid out AND rendered)', () => {
    for (const n of [200, 400]) {
      const m = buildModel(bigGraph(n));
      const t0 = performance.now();
      const h = layout(m, 'horizontal');
      const v = layout(m, 'vertical');
      const ms = performance.now() - t0;
      expect(h.boxes.size).toBe(n);
      expect(v.boxes.size).toBe(n);
      expect(ms, `${n} nodes, both orientations`).toBeLessThan(250);
    }
  });
});
