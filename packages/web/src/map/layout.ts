// The tier engine of the system map (pure, deterministic): ported to TypeScript from the earlier v9 prototype (`byTier`, `GL_pipeline`, `rowsLayout`,
// `gconn`/`gEdges` side and port picking, `blocked()`, label chip spots). One engine, two orientations (D-M1): tiers are columns (horizontal) or rows (vertical).
// A path `d` is built from numbers only (rule 7): `M x y C x1 y1 x2 y2 x y`, every number rounded to 0.1.
import type { MapModel } from './model.ts';

export type Orientation = 'horizontal' | 'vertical';
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PlacedEdge {
  key: string;
  d: string;
  labelAt: [number, number];
}
export interface Placed {
  boxes: Map<string, Box>;
  edges: PlacedEdge[];
  width: number;
  height: number;
  /** model edges that were not placed (the cap of MAX_EDGES, A-M4.3b-13) */
  unplaced?: number;
}

export const GW = 184;
export const GH = 54;
// horizontal (v9 GL_pipeline): gap between columns, gap between boxes of a column, room for the tier names on top
const H_GX = 204;
const H_GY = 68;
/** a tier of more than H_MAX_COL nodes wraps into balanced sub-columns, with this gap between the sub-columns */
const H_GX_SUB = 56;
export const H_MAX_COL = 5;
/** at most this many edges are placed (model order); the selected flow's edges are always placed */
export const MAX_EDGES = 3000;
/** chip spot search runs for at most this many edges of the selected flow (A-M4.3b-27) */
export const CHIP_EDGES = 200;
const H_TOP = 80;
// vertical (v9 rowsLayout, no side labels): gap between boxes of a row, between tier rows, between the rows of one tier that had to wrap
const V_GX = 32;
const V_GY = 150;
const V_GY_SAME = 40;
const V_TOP = 48;
/** a tier row holds at most this many boxes; more wrap into balanced rows, so a phone shows the map at a readable zoom (k about 0.78 at 360 px, text about 10 px) */
export const V_MAX_ROW = 2;
const PAD = 24;
const V_PAD = 16;

/** split into ceil(n / max) chunks that differ by at most one, the bigger ones first (model order is kept) */
function balanced<T>(xs: readonly T[], max: number): T[][] {
  const n = Math.max(1, Math.ceil(xs.length / max));
  const base = Math.floor(xs.length / n);
  const extra = xs.length % n;
  const out: T[][] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const len = base + (i < extra ? 1 : 0);
    out.push(xs.slice(at, at + len));
    at += len;
  }
  return out;
}

const r1 = (v: number): number => {
  const x = Math.round(v * 10) / 10;
  return x === 0 ? 0 : x;
};

type Side = 'r' | 'l' | 't' | 'b';
const DV: Record<Side, [number, number]> = { r: [1, 0], l: [-1, 0], t: [0, -1], b: [0, 1] };

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Item extends Rect {
  id: string;
}
/** a bucket grid, so 400 boxes and a few thousand edges do not cost boxes x edges */
class Grid<T extends Rect> {
  private readonly cells = new Map<number, T[]>();
  private static readonly S = 96;
  private static cell(ix: number, iy: number): number {
    return (ix + 50000) * 100003 + (iy + 50000);
  }
  add(r: T): void {
    const S = Grid.S;
    for (let ix = Math.floor(r.x / S); ix <= Math.floor((r.x + r.w) / S); ix++) {
      for (let iy = Math.floor(r.y / S); iy <= Math.floor((r.y + r.h) / S); iy++) {
        const c = Grid.cell(ix, iy);
        const list = this.cells.get(c);
        if (list === undefined) this.cells.set(c, [r]);
        else list.push(r);
      }
    }
  }
  /** everything in the cells that the rect touches (may hold a few that do not really hit) */
  near(r: Rect): T[] {
    const S = Grid.S;
    const out = new Set<T>();
    for (let ix = Math.floor(r.x / S); ix <= Math.floor((r.x + r.w) / S); ix++) {
      for (let iy = Math.floor(r.y / S); iy <= Math.floor((r.y + r.h) / S); iy++) for (const q of this.cells.get(Grid.cell(ix, iy)) ?? []) out.add(q);
    }
    return [...out];
  }
}
const hit = (r: Rect, q: Rect): boolean => r.x < q.x + q.w && q.x < r.x + r.w && r.y < q.y + q.h && q.y < r.y + r.h;

interface Work {
  key: string;
  a: string;
  b: string;
  label: string;
  sa: Side;
  sb: Side;
  pa: [number, number];
  pb: [number, number];
  c1: [number, number];
  c2: [number, number];
}
interface Slot {
  w: Work;
  end: 'a' | 'b';
}

/** v9 `byTier` + `GL_pipeline` / `rowsLayout`: where the boxes go */
function place(m: MapModel, o: Orientation): { boxes: Map<string, Box>; width: number; height: number } {
  const boxes = new Map<string, Box>();
  const cols = m.tiers.map((t) => t.ids);
  if (cols.length === 0) return { boxes, width: 0, height: 0 };
  if (o === 'horizontal') {
    const colH = (n: number): number => n * GH + (n - 1) * H_GY;
    const subs = cols.map((c) => balanced(c, H_MAX_COL));
    const maxH = Math.max(...subs.flat().map((c) => colH(c.length)));
    let x = PAD;
    subs.forEach((tier, ti) => {
      if (ti > 0) x += GW + H_GX;
      tier.forEach((ids, si) => {
        if (si > 0) x += GW + H_GX_SUB;
        const y0 = H_TOP + (maxH - colH(ids.length)) / 2;
        ids.forEach((id, i) => boxes.set(id, { x: r1(x), y: r1(y0 + i * (GH + H_GY)), w: GW, h: GH }));
      });
    });
    return { boxes, width: r1(x + GW + PAD), height: r1(H_TOP + maxH + 40) };
  }
  // vertical: a tier is a row; a long tier wraps into balanced rows
  const rows: { ids: string[]; newTier: boolean; wrapped: boolean }[] = [];
  for (const ids of cols) {
    const split = balanced(ids, V_MAX_ROW);
    split.forEach((r, i) => rows.push({ ids: r, newTier: i === 0, wrapped: split.length > 1 }));
  }
  const rowW = (n: number): number => n * GW + (n - 1) * V_GX;
  const maxW = Math.max(...rows.map((r) => rowW(r.ids.length)));
  let y = V_TOP;
  rows.forEach((r, ri) => {
    if (ri > 0) y += GH + (r.newTier ? V_GY : V_GY_SAME);
    // a tier of one row is centred; the rows of a wrapped tier stay on the left, so a short last row does not sit in front of the boxes below it
    const x0 = r.wrapped ? V_PAD : V_PAD + (maxW - rowW(r.ids.length)) / 2;
    r.ids.forEach((id, i) => boxes.set(id, { x: r1(x0 + i * (GW + V_GX)), y: r1(y), w: GW, h: GH }));
  });
  return { boxes, width: r1(maxW + 2 * V_PAD), height: r1(y + GH + 40) };
}

const portOn = (b: Box, side: Side, off: number): [number, number] =>
  side === 'r' ? [b.x + b.w, b.y + b.h / 2 + off] : side === 'l' ? [b.x, b.y + b.h / 2 + off] : side === 't' ? [b.x + b.w / 2 + off, b.y] : [b.x + b.w / 2 + off, b.y + b.h];

/**
 * Boxes never depend on the flow. At most MAX_EDGES edges are placed (model order) plus at most MAX_EDGES more of `flowId`; the others are counted in `unplaced`.
 * Label chip spots are searched for the edges of `flowId` only (lazy): every other edge gets the middle of its curve.
 */
export function layout(m: MapModel, o: Orientation, flowId?: string | null): Placed {
  const { boxes, width, height } = place(m, o);
  const pref = o === 'vertical' ? 'v' : 'h';
  const grid = new Grid<Item>();
  for (const [id, b] of boxes) grid.add({ id, x: b.x - 4, y: b.y - 4, w: b.w + 8, h: b.h + 8 });

  /** v9 `blocked`: does the straight line between the two centres run through another box (11 samples, 4 px margin)? */
  const blocked = (a: string, b: string): boolean => {
    const A = boxes.get(a);
    const B = boxes.get(b);
    if (A === undefined || B === undefined) return false;
    const x0 = A.x + A.w / 2;
    const y0 = A.y + A.h / 2;
    const x1 = B.x + B.w / 2;
    const y1 = B.y + B.h / 2;
    for (let k = 1; k < 12; k++) {
      const x = x0 + ((x1 - x0) * k) / 12;
      const y = y0 + ((y1 - y0) * k) / 12;
      for (const q of grid.near({ x, y, w: 0, h: 0 })) if (q.id !== a && q.id !== b && x > q.x && x < q.x + q.w && y > q.y && y < q.y + q.h) return true;
    }
    return false;
  };

  const work: Work[] = [];
  const inFlow = new Set<string>();
  let count = 0;
  let extra = 0;
  let seen = 0;
  for (const e of m.edges) {
    const wanted = flowId !== undefined && flowId !== null && e.flowIds.includes(flowId);
    // A-M4.3b-27: the selected flow is capped too (MAX_EDGES more), and only its first CHIP_EDGES edges get a chip spot search
    if (count >= MAX_EDGES) {
      if (!wanted || extra >= MAX_EDGES) continue;
      extra++;
    } else count++;
    if (wanted && seen++ < CHIP_EDGES) inFlow.add(e.key);
    const A = boxes.get(e.from);
    const B = boxes.get(e.to);
    if (A === undefined || B === undefined) continue;
    const dx = B.x + B.w / 2 - (A.x + A.w / 2);
    const dy = B.y + B.h / 2 - (A.y + A.h / 2);
    const hor = pref === 'v' ? Math.abs(dx) > Math.abs(dy) * 2.2 : Math.abs(dx) >= Math.abs(dy) * 0.9;
    let sa: Side;
    let sb: Side;
    if (hor) {
      sa = dx >= 0 ? 'r' : 'l';
      sb = dx >= 0 ? 'l' : 'r';
    } else {
      sa = dy >= 0 ? 'b' : 't';
      sb = dy >= 0 ? 't' : 'b';
    }
    if (blocked(e.from, e.to)) {
      // vertical detour: out to the side of the row the box sits in (the right box goes right, so the curve does not cross its row neighbour)
      if (!hor) sa = sb = pref === 'v' ? (A.x + A.w / 2 > width / 2 ? 'r' : 'l') : 'r';
      else if (Math.abs(dy) < GH) sa = sb = pref === 'v' ? 'b' : 't';
    }
    work.push({ key: e.key, a: e.from, b: e.to, label: e.label, sa, sb, pa: [0, 0], pb: [0, 0], c1: [0, 0], c2: [0, 0] });
  }

  // ports: edges that share a side of a box are spread along it, ordered by where the other end is
  const slots = new Map<string, Record<Side, Slot[]>>();
  const slotsOf = (id: string): Record<Side, Slot[]> => {
    let s = slots.get(id);
    if (s === undefined) {
      s = { r: [], l: [], t: [], b: [] };
      slots.set(id, s);
    }
    return s;
  };
  for (const w of work) {
    slotsOf(w.a)[w.sa].push({ w, end: 'a' });
    slotsOf(w.b)[w.sb].push({ w, end: 'b' });
  }
  for (const [id, bySide] of slots) {
    const b = boxes.get(id);
    if (b === undefined) continue;
    for (const side of ['r', 'l', 't', 'b'] as const) {
      const arr = bySide[side];
      if (arr.length === 0) continue;
      const vert = side === 'l' || side === 'r';
      const other = (it: Slot): number => {
        const ob = boxes.get(it.end === 'a' ? it.w.b : it.w.a);
        return ob === undefined ? 0 : vert ? ob.y + ob.h / 2 : ob.x + ob.w / 2;
      };
      arr.sort((p, q) => other(p) - other(q));
      const n = arr.length;
      const span = vert ? b.h - 18 : b.w - 48;
      const step = n > 1 ? Math.min(vert ? 13 : 26, span / (n - 1)) : 0;
      arr.forEach((it, i) => {
        const pt = portOn(b, side, (i - (n - 1) / 2) * step);
        if (it.end === 'a') it.w.pa = pt;
        else it.w.pb = pt;
      });
    }
  }

  // smooth cubic curves
  for (const w of work) {
    const dist = Math.hypot(w.pb[0] - w.pa[0], w.pb[1] - w.pa[1]);
    const same = w.sa === w.sb;
    let k = same ? 60 + dist * 0.18 : Math.max(34, Math.min(150, dist * 0.42));
    // vertical: a side detour must stay inside the world (a phone shows the world edge to edge), the bulge of such a curve is about 0.75 k
    if (same && pref === 'v' && w.sa === 'l') k = Math.min(k, Math.max(8, (Math.min(w.pa[0], w.pb[0]) - 2) / 0.75));
    if (same && pref === 'v' && w.sa === 'r') k = Math.min(k, Math.max(8, (width - Math.max(w.pa[0], w.pb[0]) - 2) / 0.75));
    const [ux, uy] = DV[w.sa];
    const [vx, vy] = DV[w.sb];
    w.c1 = [w.pa[0] + ux * k, w.pa[1] + uy * k];
    w.c2 = [w.pb[0] + vx * k, w.pb[1] + vy * k];
  }
  const at = (w: Work, u: number): [number, number] => {
    const v = 1 - u;
    return [v * v * v * w.pa[0] + 3 * v * v * u * w.c1[0] + 3 * v * u * u * w.c2[0] + u * u * u * w.pb[0], v * v * v * w.pa[1] + 3 * v * v * u * w.c1[1] + 3 * v * u * u * w.c2[1] + u * u * u * w.pb[1]];
  };

  // label chip spots: only for the selected flow (v9 gEdges): the first free place along the curve; chips avoid the boxes and each other
  const chips = new Grid<Rect>();
  const edges: PlacedEdge[] = work.map((w) => {
    const d = `M${r1(w.pa[0])} ${r1(w.pa[1])} C${r1(w.c1[0])} ${r1(w.c1[1])} ${r1(w.c2[0])} ${r1(w.c2[1])} ${r1(w.pb[0])} ${r1(w.pb[1])}`;
    if (!inFlow.has(w.key)) {
      const [x, y] = at(w, 0.5);
      return { key: w.key, d, labelAt: [r1(x), r1(y)] };
    }
    const cw = Math.round(Math.min(w.label.length, 40) * 6.7 + 30);
    let spot: [number, number, Rect] | null = null;
    for (const dy of [0, -15, 15]) {
      for (const u of [0.5, 0.4, 0.6, 0.3, 0.7, 0.22, 0.78]) {
        if (spot !== null) break;
        const [x, y] = at(w, u);
        const r: Rect = { x: x - cw / 2, y: y - 10 + dy, w: cw, h: 20 };
        if (!grid.near(r).some((q) => hit(r, q)) && !chips.near(r).some((q) => hit(r, q))) spot = [x, y + dy, r];
      }
    }
    if (spot === null) {
      const [x, y] = at(w, 0.5);
      spot = [x, y, { x: x - cw / 2, y: y - 10, w: cw, h: 20 }];
    }
    chips.add(spot[2]);
    return { key: w.key, d, labelAt: [r1(spot[0]), r1(spot[1])] };
  });
  return { boxes, edges, width, height, unplaced: m.edges.length - edges.length };
}
