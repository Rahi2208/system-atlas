// Arrow-key neighbour on the placed map (pure). Candidates are the boxes whose centre is strictly inside the half-plane of the direction
// (`right`: dx > 0 and |dx| >= |dy|, the same for the other three); the one with the smallest centre distance wins; a tie goes to the smaller id.
import type { Placed } from './layout.ts';

export type Dir = 'left' | 'right' | 'up' | 'down';

export function neighbor(p: Placed, fromId: string, dir: Dir): string | null {
  const from = p.boxes.get(fromId);
  if (from === undefined) return null;
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  let best: string | null = null;
  let bestD = Infinity;
  for (const [id, b] of p.boxes) {
    if (id === fromId) continue;
    const dx = b.x + b.w / 2 - cx;
    const dy = b.y + b.h / 2 - cy;
    let inside: boolean;
    if (dir === 'right') inside = dx > 0 && dx >= Math.abs(dy);
    else if (dir === 'left') inside = dx < 0 && -dx >= Math.abs(dy);
    else if (dir === 'down') inside = dy > 0 && dy >= Math.abs(dx);
    else if (dir === 'up') inside = dy < 0 && -dy >= Math.abs(dx);
    else return null;
    if (!inside) continue;
    const d = dx * dx + dy * dy;
    if (d < bestD || (d === bestD && best !== null && id < best)) {
      best = id;
      bestD = d;
    }
  }
  return best;
}
