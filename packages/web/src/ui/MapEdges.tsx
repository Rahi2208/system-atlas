import { Safe, mark } from './Safe.tsx';
import type { PlacedEdge } from '../map/layout.ts';

export interface Chip {
  n: number;
  label: string;
  x: number;
  y: number;
}
const CUT = 40;
/** the label cut for the eye at 40 characters (the full text is in the step list and in `title`) */
const cut = (s: string): string => {
  const chars = Array.from(s.slice(0, 200));
  return s.length > 200 || chars.length > CUT ? `${chars.slice(0, CUT).join('')}…` : s;
};

/** the edges (one SVG layer under the nodes) and, for the selected flow only, numbered label chips. The markers have fixed ids; `d` comes from the layout numbers. */
export function MapEdges(props: { width: number; height: number; edges: readonly PlacedEdge[]; flowsOf: ReadonlyMap<string, readonly string[]>; flowId: string | null; touching: ReadonlySet<string> | null; chips: readonly Chip[] }) {
  const { flowId } = props;
  return (
    <>
      <svg className="map-edges" width={props.width} height={props.height} aria-hidden="true" focusable="false">
        <defs>
          <marker id="map-arrow" viewBox="0 0 10 8" refX="9.5" refY="4" markerWidth="9" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
            <polygon className="map-arrow" points="0,0 10,4 0,8" />
          </marker>
          <marker id="map-arrow-hi" viewBox="0 0 10 8" refX="9.5" refY="4" markerWidth="9" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto">
            <polygon className="map-arrow-hi" points="0,0 10,4 0,8" />
          </marker>
        </defs>
        {props.edges.map((e) => {
          const inFlow = flowId !== null && (props.flowsOf.get(e.key) ?? []).includes(flowId);
          const dim = flowId !== null && !inFlow;
          const sel = props.touching === null ? '' : props.touching.has(e.key) ? ' touch' : ' faint';
          return <path key={e.key} className={`${inFlow ? 'map-edge hi' : 'map-edge'}${sel}`} data-testid="map-edge" data-dim={String(dim)} d={e.d} fill="none" markerEnd={inFlow ? 'url(#map-arrow-hi)' : 'url(#map-arrow)'} />;
        })}
      </svg>
      {props.chips.map((c) => (
        <span key={c.n} className="map-edge-label" data-testid="map-edge-label" style={{ left: c.x, top: c.y }} title={mark(c.label)}>
          <b>{c.n}</b> <Safe text={cut(c.label)} />
        </span>
      ))}
    </>
  );
}
