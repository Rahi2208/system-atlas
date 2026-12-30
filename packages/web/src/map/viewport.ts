// The view of the map (pure). A view maps a world point to the screen as `screen = world * k + (x, y)`. `k` stays in [K_MIN, K_MAX].
export interface View {
  x: number;
  y: number;
  k: number;
}
export const K_MIN = 0.15;
export const K_MAX = 2;

const clampK = (k: number): number => Math.min(K_MAX, Math.max(K_MIN, k));
const ok = (...n: number[]): boolean => n.every(Number.isFinite);

/**
 * the view that shows the whole content, centred, with `pad` around it (k is clamped, so a huge map may be bigger than the box).
 * 'vertical': fit the WIDTH only (the user pans down); a world taller than the box starts at the top.
 */
export function fit(box: { w: number; h: number }, content: { w: number; h: number }, pad = 24, orientation: 'horizontal' | 'vertical' = 'horizontal'): View {
  if (!ok(box.w, box.h, content.w, content.h, pad) || content.w <= 0 || content.h <= 0) return { x: 0, y: 0, k: 1 };
  if (orientation === 'vertical') {
    const kv = clampK((box.w - 2 * pad) / content.w);
    return { x: (box.w - content.w * kv) / 2, y: content.h * kv + 2 * pad <= box.h ? (box.h - content.h * kv) / 2 : pad, k: kv };
  }
  const k = clampK(Math.min((box.w - 2 * pad) / content.w, (box.h - 2 * pad) / content.h));
  return { x: (box.w - content.w * k) / 2, y: (box.h - content.h * k) / 2, k };
}

/** zoom by `factor`; the world point under (px, py) stays under it, for the k that is really reached */
export function zoomAt(v: View, factor: number, px: number, py: number): View {
  if (!ok(factor, px, py) || factor <= 0) return { ...v };
  const k = clampK(v.k * factor);
  if (k === v.k) return { ...v };
  const r = k / v.k;
  return { x: px - (px - v.x) * r, y: py - (py - v.y) * r, k };
}

export function panBy(v: View, dx: number, dy: number): View {
  return { x: v.x + (Number.isFinite(dx) ? dx : 0), y: v.y + (Number.isFinite(dy) ? dy : 0), k: v.k };
}

/** one axis: the smallest shift that puts [lo, hi] (screen) inside [pad, size - pad]; too big for the room: the start goes to `pad` */
function shift(lo: number, hi: number, size: number, pad: number): number {
  const EPS = 1e-6; // a view that was just revealed must not move again because of float noise
  if (hi - lo > size - 2 * pad) return Math.abs(lo - pad) < EPS ? 0 : pad - lo;
  if (lo < pad - EPS) return pad - lo;
  if (hi > size - pad + EPS) return size - pad - hi;
  return 0;
}

/** the smallest pan that shows a world box in the viewport (focus never ends off screen); k never changes */
export function reveal(v: View, box: { x: number; y: number; w: number; h: number }, vp: { w: number; h: number }, pad = 16): View {
  if (!ok(v.x, v.y, v.k, box.x, box.y, box.w, box.h, vp.w, vp.h, pad)) return { ...v };
  const dx = shift(box.x * v.k + v.x, (box.x + box.w) * v.k + v.x, vp.w, pad);
  const dy = shift(box.y * v.k + v.y, (box.y + box.h) * v.k + v.y, vp.h, pad);
  return { x: v.x + dx, y: v.y + dy, k: v.k };
}

/** Keep a node clear of a bottom-anchored card. Pan at the current zoom if any unobstructed region can hold it. */
export function revealAroundCard(
  view: View,
  node: { x: number; y: number; w: number; h: number },
  viewport: { w: number; h: number },
  card: { left: number; right: number; top: number },
  pad: number,
): View {
  const right = Math.max(0, Math.min(viewport.w, card.right));
  const regions = [
    { x: 0, w: viewport.w, h: Math.min(viewport.h, card.top) },
    { x: right, w: viewport.w - right, h: viewport.h },
    { x: 0, w: Math.min(viewport.w, card.left), h: viewport.h },
  ]
    .filter(({ w, h }) => w > 2 && h > 2)
    .map((region) => ({ ...region, scale: Math.min((region.w - 2) / node.w, (region.h - 2) / node.h) }));
  const region = regions.find(({ scale }) => scale >= view.k) ??
    regions.reduce<(typeof regions)[number] | undefined>((largest, next) => largest === undefined || next.scale > largest.scale ? next : largest, undefined);
  if (region === undefined) return view;

  const scale = region.scale >= view.k ? view.k : clampK(Math.floor(region.scale * 100) / 100);
  const zoomed = zoomAt(view, scale / view.k, node.x * view.k + view.x, node.y * view.k + view.y);
  const clearance = Math.max(0, Math.min(pad, (region.w - node.w * scale) / 2, (region.h - node.h * scale) / 2));
  const next = reveal({ ...zoomed, x: zoomed.x - region.x }, node, region, clearance);
  return { ...next, x: next.x + region.x };
}
