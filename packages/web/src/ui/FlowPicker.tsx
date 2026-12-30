import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { Safe, mark } from './Safe.tsx';

export interface FlowLite {
  id: string;
  name: string;
}
export interface FlowStep {
  from: string;
  to: string;
  label: string;
  response?: boolean | undefined;
}

/** the flow picker: "semua alur" plus every flow of the graph. The option value is the index (a flow id never goes into the DOM). */
export function FlowPicker(props: { lang: Lang; flows: readonly FlowLite[]; selected: string | null; onSelect(id: string | null): void }) {
  const { lang, flows } = props;
  const at = props.selected === null ? -1 : flows.findIndex((f) => f.id === props.selected);
  return (
    <div className="map-flow">
      <select
        className="map-select"
        data-testid="flow-picker"
        aria-label={t(lang, 'map.flow.label')}
        title={t(lang, 'map.flow.label')}
        value={at < 0 ? '' : String(at)}
        disabled={flows.length === 0}
        onChange={(e) => {
          const v = e.target.value;
          props.onSelect(v === '' ? null : (flows[Number(v)]?.id ?? null));
        }}
      >
        <option value="">{t(lang, 'map.flow.all')}</option>
        {flows.map((f, i) => (
          <option key={i} value={String(i)}>
            {mark(f.name)}
          </option>
        ))}
      </select>
      {flows.length === 0 && <span className="mu small">{t(lang, 'map.noFlows')}</span>}
    </div>
  );
}

/** every step of the chosen flow in order, as a real <ol>: the non-visual equivalent of the edges (A-M4.3b-5: replies and steps whose node is missing are listed too, and said so) */
export function FlowSteps(props: { lang: Lang; steps: readonly FlowStep[] | null; nodes: ReadonlyMap<string, { title: string }> }) {
  const { lang, steps, nodes } = props;
  if (steps === null) return null;
  return (
    <div className="map-steps">
      <h3>{t(lang, 'map.flow.steps')}</h3>
      <ol data-testid="flow-steps">
        {steps.map((s, i) => {
          const from = nodes.get(s.from)?.title;
          const to = nodes.get(s.to)?.title;
          const missing = from === undefined || to === undefined;
          return (
            <li key={i} data-testid="flow-step">
              <Safe text={t(lang, 'map.flow.step', [i + 1, from ?? s.from, to ?? s.to, s.label])} />
              {s.response === true && <span className="mu"> ({t(lang, 'map.flow.reply')})</span>}
              {missing && <span className="mu"> ({t(lang, 'map.flow.missing')})</span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
