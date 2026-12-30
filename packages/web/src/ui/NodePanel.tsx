import type { Ref } from 'react';
import type { Finding } from '@system-atlas/schema';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { MapNode } from '../map/model.ts';
import { HealthIcon } from './MapNode.tsx';
import type { HealthState } from './MapNode.tsx';
import { Safe } from './Safe.tsx';

export interface PanelFinding {
  finding: Finding;
  title: string;
}
/** the detail of the selected node: title, kind, `file:line` (text only), health, the flows through it, its findings (each a button that focuses the finding in the list) */
export function NodePanel(props: {
  lang: Lang;
  node: MapNode | null;
  health: HealthState;
  hits: number | null;
  p95: number | null;
  flows: readonly string[];
  findings: readonly PanelFinding[];
  onFinding(finding: Finding): void;
  onClose(): void;
  closeRef?: Ref<HTMLButtonElement>;
}) {
  const { lang, node } = props;
  if (node === null) return null;
  return (
    <div className="map-panel" role="group" aria-label={t(lang, 'map.panel.title')} data-testid="node-panel">
      <div className="mp-head">
        <h3>
          <Safe text={node.title} />
        </h3>
        <button ref={props.closeRef} type="button" className="btn sm" data-testid="node-panel-close" onClick={props.onClose}>
          {t(lang, 'map.panel.close')}
        </button>
      </div>
      <dl className="mp-list">
        <dt>{t(lang, 'map.panel.kind')}</dt>
        <dd>{t(lang, `map.kind.${node.kind}`)}</dd>
        <dt>{t(lang, 'map.panel.file')}</dt>
        <dd className="mono wrap">
          <Safe text={node.file} />
        </dd>
        <dt>{t(lang, 'map.panel.health')}</dt>
        <dd className="mp-health" data-h={props.health}>
          <HealthIcon health={props.health} />
          {t(lang, `map.health.${props.health}`)}
          {props.hits !== null && <span className="mu"> · {t(lang, 'map.panel.hits', [props.hits])}</span>}
          {props.p95 !== null && <span className="mu"> · {t(lang, 'map.panel.p95', [Math.round(props.p95)])}</span>}
        </dd>
      </dl>
      {props.flows.length > 0 && (
        <div className="mp-sec">
          <h4>{t(lang, 'map.panel.flows')}</h4>
          <ul>
            {props.flows.map((f, i) => (
              <li key={i}>
                <Safe text={f} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {props.findings.length > 0 && (
        <div className="mp-sec">
          <h4>{t(lang, 'map.panel.findings')}</h4>
          <ul>
            {props.findings.map(({ finding, title }, i) => (
              <li key={i}>
                <button type="button" className="btn sm mp-find" data-testid="node-panel-finding" onClick={() => props.onFinding(finding)}>
                  <Safe text={title} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
