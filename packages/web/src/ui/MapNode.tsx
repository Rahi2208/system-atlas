import { memo } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { NodeKind } from '@system-atlas/schema';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { Box } from '../map/layout.ts';
import { Safe, mark } from './Safe.tsx';

const MAX_VISIBLE_TITLE = 256;

export type HealthState = 'ok' | 'slow' | 'error' | 'unseen' | 'grey';

// Icons are drawn from basic shapes (no <path>: the only paths inside the map are the edges, and their `d` comes from numbers).
const KIND: Record<NodeKind, ReactNode> = {
  client: (
    <>
      <rect x="2" y="3" width="12" height="8" rx="1" />
      <line x1="6" y1="14" x2="10" y2="14" />
    </>
  ),
  mobile: (
    <>
      <rect x="5" y="2" width="6" height="12" rx="1" />
      <circle cx="8" cy="12" r="0.6" />
    </>
  ),
  gateway: <polygon points="8,2 14,8 8,14 2,8" />,
  service: (
    <>
      <rect x="2" y="3" width="12" height="4" />
      <rect x="2" y="9" width="12" height="4" />
    </>
  ),
  worker: <polygon points="5,2 11,2 14,8 11,14 5,14 2,8" />,
  queue: (
    <>
      <rect x="1.5" y="5" width="3" height="6" />
      <rect x="6.5" y="5" width="3" height="6" />
      <rect x="11.5" y="5" width="3" height="6" />
    </>
  ),
  db: (
    <>
      <ellipse cx="8" cy="4" rx="5" ry="2" />
      <line x1="3" y1="4" x2="3" y2="12" />
      <line x1="13" y1="4" x2="13" y2="12" />
      <ellipse cx="8" cy="12" rx="5" ry="2" />
    </>
  ),
  cache: <polyline points="9,1.5 4,9 8,9 7,14.5 12,7 8,7 9,1.5" />,
  storage: (
    <>
      <rect x="2" y="4" width="12" height="9" rx="1" />
      <line x1="2" y1="7" x2="14" y2="7" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4" />
      <line x1="10" y1="10" x2="14" y2="14" />
    </>
  ),
  external: (
    <>
      <circle cx="8" cy="8" r="6" />
      <polyline points="7,5 10,8 7,11" />
    </>
  ),
};
const HEALTH: Record<HealthState, ReactNode> = {
  ok: <polyline points="2,6.5 5,9.5 10,3" />,
  slow: (
    <>
      <circle cx="6" cy="6" r="4.5" />
      <polyline points="6,3 6,6 8,7.5" />
    </>
  ),
  error: (
    <>
      <polygon points="6,1 11.5,10.5 0.5,10.5" />
      <line x1="6" y1="4.5" x2="6" y2="7.5" />
    </>
  ),
  unseen: <circle cx="6" cy="6" r="4.5" strokeDasharray="2 2" />,
  grey: <rect x="1.5" y="1.5" width="9" height="9" strokeDasharray="2 2" />,
};

export function KindIcon(props: { kind: NodeKind }) {
  return (
    <svg className="mn-kind" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round">
      {KIND[props.kind]}
    </svg>
  );
}
export function HealthIcon(props: { health: HealthState }) {
  return (
    <svg className="mn-hico" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round">
      {HEALTH[props.health]}
    </svg>
  );
}

export interface MapNodeProps {
  lang: Lang;
  /** the node id: a plain prop, never a DOM id (rule 7) */
  nodeId: string;
  title: string;
  kind: NodeKind;
  tier: number;
  health: HealthState;
  /** open findings pinned on this node, and whether one of them was seen at runtime */
  findings: number;
  rec: boolean;
  selected: boolean;
  dim: boolean;
  box: Box;
  onSelect(id: string): void;
  onBadge(id: string): void;
  onKey(e: KeyboardEvent<HTMLElement>, id: string): void;
  onFocusNode(id: string): void;
  reg(id: string, el: HTMLButtonElement | null): void;
}

/** one node: a real <button> (native focus, Enter/Space, a name for screen readers) and, when it has findings, a SEPARATE sibling badge button (a button in a button is invalid HTML) */
export const MapNode = memo(function MapNode(p: MapNodeProps) {
  const { lang, nodeId: id } = p;
  const kindWord = t(lang, `map.kind.${p.kind}`);
  const healthWord = t(lang, `map.health.${p.health}`);
  const full = mark(p.title);
  // The title is visually clamped to two lines. Bound the text Chromium has to lay out while
  // preserving the full title in the tooltip, accessible name and node detail.
  const chars = p.title.length > MAX_VISIBLE_TITLE ? Array.from(p.title) : null;
  const preview = chars !== null && chars.length > MAX_VISIBLE_TITLE ? `${chars.slice(0, MAX_VISIBLE_TITLE).join('')}…` : p.title;
  const badge = t(lang, p.rec ? 'map.badge.rec' : 'map.badge.code', [p.findings]);
  return (
    <div className="map-node-wrap" data-testid="map-node-wrap" style={{ left: p.box.x, top: p.box.y, width: p.box.w, height: p.box.h }}>
      <button
        type="button"
        className="map-node"
        data-testid="map-node"
        data-health={p.health}
        data-tier={p.tier}
        data-selected={String(p.selected)}
        data-dim={String(p.dim)}
        data-findings={p.findings}
        title={full}
        aria-label={t(lang, 'map.node.aria', [full, kindWord, healthWord, p.findings])}
        aria-pressed={p.selected}
        ref={(el) => p.reg(id, el)}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => p.onSelect(id)}
        onKeyDown={(e) => p.onKey(e, id)}
        onFocus={() => p.onFocusNode(id)}
      >
        <span className="mn-ico" title={kindWord}>
          <KindIcon kind={p.kind} />
        </span>
        <span className="mn-title">
          <Safe text={preview} />
        </span>
        <span className="mn-health" data-testid="map-node-health" data-h={p.health}>
          <HealthIcon health={p.health} />
          {healthWord}
        </span>
      </button>
      {p.findings > 0 && (
        <button
          type="button"
          className="map-node-badge"
          data-testid="map-node-badge"
          data-source={p.rec ? 'rec' : 'code'}
          title={badge}
          aria-label={badge}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => p.onBadge(id)}
        >
          {p.findings}
        </button>
      )}
    </div>
  );
});
