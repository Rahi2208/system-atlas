// M4.3b tests-first: `src/map/nav.ts` (pure): `neighbor(placed, fromId, dir)` for the arrow keys on a focused node (spec behaviour 7, E146).
// Spec: "nearest box whose centre lies in that half-plane; ties by smaller distance, then id".
// F-N1 (ambiguous: "nearest" and "ties by smaller distance" both mean distance): these tests only use cases where the two natural readings
// (primary = distance along the key's axis, or primary = straight-line distance) agree, plus the two tie rules; the planner may sharpen it.
// Pinned: the half-plane is STRICT (a centre on the same x for left/right, or the same y for up/down, is not in it); an unknown id or a bad dir gives null; ids compare by code unit.
import { describe, expect, it } from 'vitest';
import { neighbor } from '../src/map/nav.ts';
import type { Placed } from '../src/map/layout.ts';

const box = (x: number, y: number): { x: number; y: number; w: number; h: number } => ({ x, y, w: 184, h: 54 });
const placed = (boxes: Record<string, [number, number]>): Placed => ({ boxes: new Map(Object.entries(boxes).map(([k, [x, y]]) => [k, box(x, y)])), edges: [], width: 2000, height: 2000 });

describe('neighbor', () => {
  // a grid like team-chat: three columns, rows of 80 (d0 sits in the row of s1/a1: with a different row the two readings of "nearest" disagree, F-N1)
  const p = placed({ a0: [0, 0], a1: [0, 80], a2: [0, 160], s0: [300, 0], s1: [300, 80], d0: [600, 80] });

  it('happy-path: right goes to the next column, left back, down/up inside a column', () => {
    expect(neighbor(p, 'a0', 'right')).toBe('s0');
    expect(neighbor(p, 'a1', 'right')).toBe('s1');
    expect(neighbor(p, 's0', 'left')).toBe('a0');
    expect(neighbor(p, 'a0', 'down')).toBe('a1');
    expect(neighbor(p, 'a1', 'down')).toBe('a2');
    expect(neighbor(p, 'a2', 'up')).toBe('a1');
    expect(neighbor(p, 's1', 'right')).toBe('d0');
  });

  it('E146 at the edges nothing is there: null (the caller keeps the focus)', () => {
    expect(neighbor(p, 'a0', 'left')).toBeNull();
    expect(neighbor(p, 'a0', 'up')).toBeNull();
    expect(neighbor(p, 'a2', 'down')).toBeNull();
    expect(neighbor(p, 'd0', 'right')).toBeNull();
  });

  it('E146 a one-node graph: every direction is null', () => {
    const one = placed({ only: [10, 10] });
    for (const d of ['left', 'right', 'up', 'down'] as const) expect(neighbor(one, 'only', d)).toBeNull();
  });

  it('E146 an empty map or an id that is not there: null, never a throw (also for prototype-like ids)', () => {
    const empty = placed({});
    expect(neighbor(empty, 'x', 'right')).toBeNull();
    for (const id of ['nope', '__proto__', 'constructor', 'toString', '']) expect(neighbor(p, id, 'right')).toBeNull();
    expect(neighbor(p, 'a0', 'sideways' as never)).toBeNull();
  });

  it('the half-plane is strict: a box with the same centre x is not "left" or "right"; with the same centre y it is not "up" or "down"', () => {
    const q = placed({ m: [100, 100], same_x: [100, 400], same_y: [500, 100] });
    expect(neighbor(q, 'm', 'left')).toBeNull();
    expect(neighbor(q, 'm', 'up')).toBeNull();
    expect(neighbor(q, 'm', 'right')).toBe('same_y');
    expect(neighbor(q, 'm', 'down')).toBe('same_x');
  });

  it('a box that is clearly behind is never chosen, even when it is the only one near', () => {
    const q = placed({ m: [500, 500], behind: [450, 500 - 10], ahead: [1500, 900] });
    expect(neighbor(q, 'm', 'right')).toBe('ahead');
    expect(neighbor(q, 'm', 'left')).toBe('behind');
  });

  it('a nearer box wins over a farther one in the same direction', () => {
    const q = placed({ m: [0, 0], near: [300, 10], far: [900, 0] });
    expect(neighbor(q, 'm', 'right')).toBe('near');
  });

  it('tie on the distance along the key and on the offset across it (one above, one below): the smaller id wins, by code unit ("B" before "a")', () => {
    const q = placed({ m: [0, 200], a: [400, 120], B: [400, 280], z: [900, 200] });
    expect(neighbor(q, 'm', 'right')).toBe('B');
    const r = placed({ m: [0, 200], b: [400, 120], c: [400, 280] });
    expect(neighbor(r, 'm', 'right')).toBe('b');
  });

  it('equal reach, different offset: the one that is more in line wins', () => {
    const q = placed({ m: [0, 200], inline: [400, 210], off: [400, 330] });
    expect(neighbor(q, 'm', 'right')).toBe('inline');
    const v = placed({ m: [200, 0], inline: [210, 300], off: [330, 300] });
    expect(neighbor(v, 'm', 'down')).toBe('inline');
  });

  it('deterministic and pure: the same call twice gives the same answer and the placed map is not changed', () => {
    const before = JSON.stringify([...p.boxes]);
    expect(neighbor(p, 'a1', 'right')).toBe(neighbor(p, 'a1', 'right'));
    expect(JSON.stringify([...p.boxes])).toBe(before);
  });

  it('walking right from the left column through a real-shaped map reaches every column and ends (no loop)', () => {
    let at = 'a0';
    const seen = [at];
    for (let i = 0; i < 10; i++) {
      const n = neighbor(p, at, 'right');
      if (n === null) break;
      at = n;
      seen.push(at);
    }
    expect(seen).toEqual(['a0', 's0', 'd0']);
  });
});
