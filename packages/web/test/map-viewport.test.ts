// M4.3b tests-first: `src/map/viewport.ts` (pure): fit / zoomAt / panBy / reveal, `k` clamped to [0.15, 2] (spec behaviour 6, E147; A-M4.3b-17 moved the floor from 0.4 to 0.15).
// Pinned readings (03-tests.md F-V1..F-V4):
//  - a View maps a world point to the screen as `screen = world * k + (x, y)` (translate AFTER scale);
//  - `fit(box, content, pad)`: k = min((box.w - 2 pad) / content.w, (box.h - 2 pad) / content.h) clamped to [0.15, 2], the content centred in the box;
//    with k clamped at 0.15 the content may be bigger than the box (it is still centred); empty or zero-size input gives a finite View;
//  - `zoomAt(v, factor, px, py)` keeps the world point under (px, py) fixed (for the k that is really reached); a non-finite or non-positive factor returns the view unchanged;
//  - `panBy` adds (dx, dy) to (x, y), k unchanged, non-finite numbers ignored;
//  - `reveal(v, box, vp, pad)`: no change when the box (with `pad`) is already inside; else the smallest pan on each axis that puts it inside; a box bigger than
//    the viewport is aligned to its top-left (left/top edge at `pad`); k never changes. All functions return NEW objects.
import { describe, expect, it } from 'vitest';
import { fit, panBy, reveal, revealAroundCard, zoomAt } from '../src/map/viewport.ts';
import type { View } from '../src/map/viewport.ts';

const scr = (v: View, wx: number, wy: number): [number, number] => [wx * v.k + v.x, wy * v.k + v.y];
const finite = (v: View): boolean => [v.x, v.y, v.k].every(Number.isFinite);

describe('fit', () => {
  it('happy-path: content that is smaller than the box gets k > 1 (up to 2) and sits in the middle; content that is exactly the inner size gives k = 1', () => {
    const v = fit({ w: 1000, h: 500 }, { w: 1000 - 2 * 20, h: 500 - 2 * 20 }, 20);
    expect(v.k).toBeCloseTo(1, 6);
    expect(v.x).toBeCloseTo(20, 6);
    expect(v.y).toBeCloseTo(20, 6);
    const small = fit({ w: 1000, h: 500 }, { w: 200, h: 100 }, 20);
    expect(small.k).toBe(2);
    expect(scr(small, 100, 50)[0]).toBeCloseTo(500, 6); // the middle of the content is the middle of the box
    expect(scr(small, 100, 50)[1]).toBeCloseTo(250, 6);
  });

  it('content bigger than the box shrinks to fit with the padding: the whole content is inside the box', () => {
    const box = { w: 800, h: 600 };
    const c = { w: 1600, h: 600 };
    const v = fit(box, c, 24);
    expect(v.k).toBeCloseTo((800 - 48) / 1600, 6);
    const [x0, y0] = scr(v, 0, 0);
    const [x1, y1] = scr(v, c.w, c.h);
    expect(x0).toBeGreaterThanOrEqual(24 - 1e-6);
    expect(x1).toBeLessThanOrEqual(800 - 24 + 1e-6);
    expect(y0).toBeGreaterThanOrEqual(0);
    expect(y1).toBeLessThanOrEqual(600);
    expect((y0 + y1) / 2).toBeCloseTo(300, 6); // centred in the other axis
  });

  it('k is clamped to [0.15, 2]: a huge map gets 0.15 (and is centred, bigger than the box), a tiny one gets 2', () => {
    const big = fit({ w: 360, h: 640 }, { w: 20000, h: 30000 }, 16);
    expect(big.k).toBe(0.15);
    expect(scr(big, 10000, 15000)[0]).toBeCloseTo(180, 6);
    expect(fit({ w: 360, h: 640 }, { w: 1, h: 1 }, 16).k).toBe(2);
  });

  it('with the default padding the content is strictly inside the box when k is not clamped', () => {
    const v = fit({ w: 900, h: 600 }, { w: 1200, h: 400 });
    expect(v.k).toBeLessThan(0.75);
    const [x0] = scr(v, 0, 0);
    const [x1] = scr(v, 1200, 400);
    expect(x0).toBeGreaterThan(0);
    expect(x1).toBeLessThan(900);
  });

  it('empty content, a zero-size box and non-finite numbers give a finite view, never NaN', () => {
    for (const [b, c] of [
      [{ w: 800, h: 600 }, { w: 0, h: 0 }],
      [{ w: 0, h: 0 }, { w: 100, h: 100 }],
      [{ w: 800, h: 600 }, { w: Number.NaN, h: 5 }],
      [{ w: Number.POSITIVE_INFINITY, h: 600 }, { w: 100, h: 100 }],
    ] as const) {
      const v = fit(b, c, 16);
      expect(finite(v), JSON.stringify([b, c])).toBe(true);
      expect(v.k).toBeGreaterThanOrEqual(0.15);
      expect(v.k).toBeLessThanOrEqual(2);
    }
  });

  it('returns a new object each time and does not read a missing padding as 0 or NaN', () => {
    const a = fit({ w: 500, h: 500 }, { w: 300, h: 300 });
    const b = fit({ w: 500, h: 500 }, { w: 300, h: 300 });
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(finite(a)).toBe(true);
  });
});

describe('zoomAt', () => {
  it('the world point under the pointer stays under the pointer', () => {
    const v: View = { x: 37, y: -12, k: 1 };
    const w = { x: (250 - v.x) / v.k, y: (180 - v.y) / v.k };
    const z = zoomAt(v, 1.5, 250, 180);
    expect(z.k).toBeCloseTo(1.5, 6);
    const [sx, sy] = scr(z, w.x, w.y);
    expect(sx).toBeCloseTo(250, 6);
    expect(sy).toBeCloseTo(180, 6);
  });

  it('k is clamped to [0.15, 2] and the point still holds for the k that was reached', () => {
    const v: View = { x: 10, y: 20, k: 1.8 };
    const z = zoomAt(v, 3, 100, 100);
    expect(z.k).toBe(2);
    const w = { x: (100 - v.x) / v.k, y: (100 - v.y) / v.k };
    expect(scr(z, w.x, w.y)[0]).toBeCloseTo(100, 6);
    const lo = zoomAt({ x: 0, y: 0, k: 0.5 }, 0.1, 0, 0);
    expect(lo.k).toBe(0.15);
    expect(zoomAt({ x: 5, y: 6, k: 2 }, 2, 50, 50)).toEqual({ x: 5, y: 6, k: 2 }); // already at the limit: nothing moves
  });

  it('factor 1 changes nothing; zoom in then out by the inverse comes back (inside the limits)', () => {
    const v: View = { x: 12.5, y: -3, k: 1 };
    expect(zoomAt(v, 1, 40, 40)).toEqual(v);
    const back = zoomAt(zoomAt(v, 1.25, 77, 33), 1 / 1.25, 77, 33);
    expect(back.k).toBeCloseTo(v.k, 9);
    expect(back.x).toBeCloseTo(v.x, 6);
    expect(back.y).toBeCloseTo(v.y, 6);
  });

  it('a factor that is not a positive finite number, or a pointer that is not finite, returns the view unchanged', () => {
    const v: View = { x: 1, y: 2, k: 1 };
    for (const f of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(zoomAt(v, f, 10, 10)).toEqual(v);
    expect(zoomAt(v, 2, Number.NaN, 10)).toEqual(v);
  });

  it('does not change its input', () => {
    const v = Object.freeze({ x: 1, y: 2, k: 1 });
    expect(() => zoomAt(v, 1.2, 5, 5)).not.toThrow();
    expect(v).toEqual({ x: 1, y: 2, k: 1 });
  });
});

describe('panBy', () => {
  it('adds the move, keeps k, returns a new object; non-finite moves are ignored', () => {
    const v: View = { x: 10, y: 20, k: 1.3 };
    const p = panBy(v, -40, 5.5);
    expect(p).toEqual({ x: -30, y: 25.5, k: 1.3 });
    expect(p).not.toBe(v);
    expect(panBy(v, Number.NaN, 7)).toEqual({ x: 10, y: 27, k: 1.3 });
    expect(panBy(v, Number.POSITIVE_INFINITY, Number.NaN)).toEqual(v);
    expect(v).toEqual({ x: 10, y: 20, k: 1.3 });
  });
});

describe('reveal (E147: a focused node is never left off screen)', () => {
  const vp = { w: 400, h: 300 };
  const box = { x: 0, y: 0, w: 184, h: 54 };

  it('a box that is fully visible: the view is unchanged', () => {
    const v: View = { x: 50, y: 50, k: 1 };
    expect(reveal(v, { ...box, x: 20, y: 20 }, vp, 10)).toEqual(v);
  });

  it('a box off to the right / left / below / above: the smallest pan that puts it inside with the padding, k unchanged', () => {
    const v: View = { x: 0, y: 0, k: 1 };
    expect(reveal(v, { ...box, x: 600, y: 100 }, vp, 16)).toEqual({ x: 400 - 16 - (600 + 184), y: 0, k: 1 });
    expect(reveal({ x: 0, y: 0, k: 1 }, { ...box, x: -300, y: 100 }, vp, 16)).toEqual({ x: 16 + 300, y: 0, k: 1 });
    expect(reveal(v, { ...box, x: 100, y: 500 }, vp, 16)).toEqual({ x: 0, y: 300 - 16 - (500 + 54), k: 1 });
    expect(reveal(v, { ...box, x: 100, y: -200 }, vp, 16)).toEqual({ x: 0, y: 16 + 200, k: 1 });
  });

  it('works with a zoomed view: the box is measured on the screen (world * k + x)', () => {
    const v: View = { x: 0, y: 0, k: 2 };
    const r = reveal(v, { x: 500, y: 10, w: 184, h: 54 }, vp, 8);
    const right = (500 + 184) * 2 + r.x;
    expect(right).toBeCloseTo(400 - 8, 6);
    expect(r.k).toBe(2);
    expect(r.y).toBe(0);
  });

  it('after reveal the whole box is inside the viewport (padding respected) for 200 random places, and a second reveal changes nothing', () => {
    let s = 7;
    const rnd = (): number => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 200; i++) {
      const v: View = { x: (rnd() - 0.5) * 2000, y: (rnd() - 0.5) * 2000, k: 0.15 + rnd() * 1.85 };
      const b = { x: rnd() * 3000 - 500, y: rnd() * 3000 - 500, w: 184, h: 54 };
      const r = reveal(v, b, { w: 900, h: 600 }, 12);
      const [x0, y0] = scr(r, b.x, b.y);
      const [x1, y1] = scr(r, b.x + b.w, b.y + b.h);
      expect(x0).toBeGreaterThanOrEqual(12 - 1e-6);
      expect(y0).toBeGreaterThanOrEqual(12 - 1e-6);
      expect(x1).toBeLessThanOrEqual(900 - 12 + 1e-6);
      expect(y1).toBeLessThanOrEqual(600 - 12 + 1e-6);
      expect(r.k).toBe(v.k);
      expect(reveal(r, b, { w: 900, h: 600 }, 12)).toEqual(r);
    }
  });

  it('a box bigger than the viewport is aligned to its top-left corner with the padding', () => {
    const r = reveal({ x: 0, y: 0, k: 1 }, { x: 100, y: 100, w: 800, h: 700 }, vp, 10);
    expect(r.x).toBe(10 - 100);
    expect(r.y).toBe(10 - 100);
  });

  it('non-finite input returns the view unchanged; the default padding keeps the box inside', () => {
    const v: View = { x: 3, y: 4, k: 1 };
    expect(reveal(v, { x: Number.NaN, y: 0, w: 1, h: 1 }, vp, 8)).toEqual(v);
    const r = reveal(v, { x: 900, y: 900, w: 184, h: 54 }, vp);
    expect(900 + 184 + r.x).toBeLessThanOrEqual(400);
    expect(900 + 54 + r.y).toBeLessThanOrEqual(300);
  });
});

describe('revealAroundCard', () => {
  const node = { x: 0, y: 0, w: 100, h: 54 };
  const view = { x: 90, y: 75, k: 2 };
  const card = { left: 52, right: 392, top: 100 };

  it('uses the space beside a card when the node cannot fit above it at the current zoom', () => {
    const result = revealAroundCard(view, node, { w: 800, h: 190 }, card, 16);
    expect(result.k).toBe(2);
    expect(result.x).toBeGreaterThan(card.right);
    expect(result.x + node.w * result.k).toBeLessThanOrEqual(800);
    expect(result.y).toBeGreaterThanOrEqual(0);
    expect(result.y + node.h * result.k).toBeLessThanOrEqual(190);
  });

  it('zooms down to fit the node when none of the unobstructed areas can hold it', () => {
    const result = revealAroundCard(view, node, { w: 410, h: 180 }, card, 16);
    expect(result.k).toBeLessThan(2);
    expect(result.k).toBeGreaterThan(1);
    expect(result.x).toBeGreaterThanOrEqual(0);
    expect(result.x + node.w * result.k).toBeLessThanOrEqual(410);
    expect(result.y + node.h * result.k).toBeLessThan(card.top);
  });
});
