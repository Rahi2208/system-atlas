import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { FindingsResponse } from '../api/schema.ts';
import type { Store } from '../state/store.ts';
import { renderEvidence } from './Evidence.tsx';
import { mark, safeText } from './Safe.tsx';

type Finding = FindingsResponse['findings'][number];

/** Only fixed translations are shared across rows. Rebuild them when the language changes. */
export function cardLabels(lang: Lang) {
  const badge = (kind: 'source' | 'severity' | 'confidence') => {
    const cache = new Map<string, React.ReactElement>();
    return (value: string) => {
      let element = cache.get(value);
      if (!element) {
        element = <span data-testid={`finding-${kind}`}>{describe(lang, kind, value)}</span>;
        cache.set(value, element);
      }
      return element;
    };
  };
  return {
    source: badge('source'),
    severity: badge('severity'),
    confidence: badge('confidence'),
    evidence: <h3>{t(lang, 'ui.finding.evidence')}</h3>,
    candidates: <h3>{t(lang, 'ui.finding.candidates')}</h3>,
  };
}

/** One set of immutable controls per group. Resolve the row only when a button is used. */
export function findingActions(
  lang: Lang,
  ignored: boolean,
  onMap: React.MouseEventHandler<HTMLButtonElement>,
  onToggle: React.MouseEventHandler<HTMLButtonElement>,
) {
  const map = (disabled: boolean) => (
    <button
      type="button"
      className="btn sm"
      data-testid="finding-on-map"
      disabled={disabled}
      title={disabled ? t(lang, 'ui.finding.showOnMapDisabled') : undefined}
      onClick={disabled ? undefined : onMap}
    >
      {t(lang, 'ui.finding.showOnMap')}
    </button>
  );
  return {
    map: map(false),
    unavailable: map(true),
    toggle: (
      <button type="button" className="btn sm" data-testid={ignored ? 'finding-undo' : 'finding-ignore'} onClick={onToggle}>
        {t(lang, ignored ? 'ui.finding.undo' : 'ui.finding.ignore')}
      </button>
    ),
  };
}

/** one finding: badges that say in words how sure we are, the title (code + args through the dictionary), where, evidence, fix candidates (text only) */
export function renderFindingItem(props: {
  key: string;
  labels: ReturnType<typeof cardLabels>;
  lang: Lang;
  finding: Finding;
  nodes: FindingsResponse['nodes'];
  flows: FindingsResponse['flows'];
  store: Store;
  actions: ReturnType<typeof findingActions>;
  hasMapTarget: boolean;
  /** why the Fix button is off for the whole page (no trust, a job running), or null (M4.4b) */
  fixOff: 'trust' | 'busy' | null;
  fixId: string;
}) {
  const { lang, finding: f, nodes, store } = props;
  const title = describe(lang, 'msg', f.message.code, f.message.args);
  const node = Object.hasOwn(nodes, f.nodeId) ? nodes[f.nodeId] : undefined;
  const where = node !== undefined ? `${node.title} (${f.file}:${f.line})` : `${f.file}:${f.line}`;
  const titleText = safeText(title);
  const whereText = safeText(where);
  // M4.4b: only a finding that was SEEN in a recording and has candidates can be fixed; the reason it cannot be right now is visible text
  const fixable = f.source === 'rec' && f.candidates.length > 0;
  const fixReason: 'trust' | 'busy' | 'ignored' | null = props.fixOff ?? (f.ignored ? 'ignored' : null);
  return (
    <li key={props.key} tabIndex={-1} className="finding fsec" data-testid="finding" data-source={f.source} data-severity={f.severity} data-confidence={f.confidence} data-ignored={String(f.ignored)}>
      {props.labels.source(f.source)}
      {props.labels.severity(f.severity)}
      {props.labels.confidence(f.confidence)}
      <p className="ftitle" data-testid="finding-title" title={typeof titleText === 'string' ? titleText : mark(title)}>
        {titleText}
      </p>
      <p className="fwhere ell" data-testid="finding-where" title={typeof whereText === 'string' ? whereText : mark(where)}>
        {whereText}
      </p>
      {f.evidence.length > 0 && props.labels.evidence}
      {renderEvidence({ lang, items: f.evidence, nodes, flows: props.flows, flowId: f.flowId })}
      {f.candidates.length > 0 && props.labels.candidates}
      {f.candidates.length > 0 && (
        <ul>
          {f.candidates.map((c) => (
            <li key={c.id} data-testid="candidate">
              {safeText(describe(lang, 'msg', c.message.code, c.message.args))}
            </li>
          ))}
        </ul>
      )}
      {props.hasMapTarget ? props.actions.map : props.actions.unavailable}
      {props.actions.toggle}
      {fixable && (
        <button
          type="button"
          className="btn sm pri"
          data-testid="finding-fix"
          disabled={fixReason !== null}
          aria-describedby={fixReason !== null ? `${props.fixId}-why` : undefined}
          onClick={() => void store.fix(f.id)}
        >
          {t(lang, 'ui.fix.button')}
        </button>
      )}
      {fixable && fixReason !== null && (
        <p id={`${props.fixId}-why`} className="reason small" data-testid="finding-fix-reason">
          {t(lang, `ui.fix.reason.${fixReason}`)}
        </p>
      )}
    </li>
  );
}
