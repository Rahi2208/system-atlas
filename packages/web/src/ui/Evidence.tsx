import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { FindingsResponse } from '../api/schema.ts';
import { safeText } from './Safe.tsx';

type Item = FindingsResponse['findings'][number]['evidence'][number];

/** what the finding rests on: each row is a node or a flow of the map, shown by its title (never a machine path); an id we have no label for is shown as it is */
export function renderEvidence(props: { lang: Lang; items: readonly Item[]; nodes: FindingsResponse['nodes']; flows: FindingsResponse['flows']; flowId: string }) {
  if (props.items.length === 0) return null;
  return (
    <ul data-testid="evidence">
      {props.items.map((e, i) => (
        <li key={i}>
          {t(props.lang, `ui.finding.evidence.${e.kind}`)}
          <span className="mono wrap">
            {safeText(label(e, props.nodes, props.flows, props.flowId))}
          </span>
        </li>
      ))}
    </ul>

  );
}

function label(e: Item, nodes: FindingsResponse['nodes'], flows: FindingsResponse['flows'], flowId: string): string {
  if (Object.hasOwn(nodes, e.ref)) return nodes[e.ref]!.title;
  if (Object.hasOwn(flows, e.ref)) return flows[e.ref]!.name;
  // a recorded action: the answer carries no label of its own, so the flow it ran in names it (the id stays, so nothing is lost)
  if (e.kind === 'recording' && Object.hasOwn(flows, flowId)) return `${flows[flowId]!.name} \u00B7 ${e.ref}`;
  return e.ref;
}
