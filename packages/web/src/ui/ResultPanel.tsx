import { useId, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { hasChanges, hasNewChanges } from '../state/store.ts';
import type { AppState, ResultTab, Store } from '../state/store.ts';
import { FixCards } from './FixCards.tsx';
import { ArrowLeft } from './Icons.tsx';
import { FindingList } from './FindingList.tsx';
import { TestsTab } from './TestsTab.tsx';

type Finding = NonNullable<AppState['findings']['data']>['findings'][number];

/** the tabs that exist right now, in order: Findings and Test always, Changes only when `FixCards` has something to show */
export function visibleTabs(state: Pick<AppState, 'fixes'>): ResultTab[] {
  return hasChanges(state) ? ['findings', 'tests', 'changes'] : ['findings', 'tests'];
}

type Outcome = { kind: 'run' | 'ok' | 'warn' | 'bad' | 'neutral'; title: string; body: string };
function outcomeOf(lang: Lang, state: AppState, active: number): Outcome {
  const { findings, graph } = state;
  if (findings.status === 'error' || graph.status === 'error') return { kind: 'bad', title: t(lang, 'ui.result.sum.error.title'), body: t(lang, 'ui.result.sum.error.body') };
  if (findings.data === null) return { kind: 'neutral', title: t(lang, 'ui.result.sum.loading.title'), body: t(lang, 'ui.result.sum.loading.body') };
  if (active === 0) return { kind: 'ok', title: t(lang, 'ui.result.sum.none.title'), body: t(lang, 'ui.result.sum.none.body') };
  return { kind: 'warn', title: t(lang, 'ui.result.sum.some.title', [active]), body: t(lang, 'ui.result.sum.some.body') };
}

/**
 * The right panel: header ("← Peta", "Hasil"), a summary of the result and the tabs Temuan / Test / Perubahan (role=tablist, arrows move, roving tabindex).
 * All three tab panels stay in the DOM; the inactive ones are `hidden`. Closed panel = `hidden` + `inert`.
 */
export function ResultPanel(props: {
  lang: Lang;
  state: AppState;
  store: Store;
  open: boolean;
  onClose(): void;
  onOpenWork(): void;
  onOpenReport: (() => void) | undefined;
  /** a click that opens a recorded flow row (5.3b): select its flow on the map, nothing else (the panel stays open) */
  onSelectFlow(flowId: string): void;
  /** "Tampilkan di peta" of a recorded flow: select it on the map (and, on a narrow window, close this panel) */
  onShowFlow(flowId: string): void;
  mapNodeIds: Pick<ReadonlySet<string>, 'has'>;
  skipped: { edges: number; duplicateNodes: number } | null;
  onShowOnMap(f: Finding, nodeId: string): void;
  ref?: Ref<HTMLElement>;
  backRef?: Ref<HTMLButtonElement>;
}) {
  const { lang, state, store, open } = props;
  const uid = useId();
  const tabs = visibleTabs(state);
  const wanted = state.resultTab ?? 'findings';
  const current: ResultTab = tabs.includes(wanted) ? wanted : 'findings'; // a tab that is gone shows the Findings (the store also resets it)
  const active = (state.findings.data?.findings ?? []).filter((f) => !f.ignored).length;
  const sum = outcomeOf(lang, state, active);
  const tabId = (k: ResultTab): string => `${uid}-tab-${k}`;
  const bodyId = (k: ResultTab): string => `${uid}-body-${k}`;
  // 5.1b: keyboard focus on the Perubahan tab when it goes away moves to Temuan (not to `body`). Render still sees the old DOM, so the focus is read here; focus elsewhere stays untouched.
  const rescueFocus = useRef(false);
  if (!tabs.includes('changes') && typeof document !== 'undefined' && document.activeElement?.id === tabId('changes')) rescueFocus.current = true;
  useLayoutEffect(() => {
    if (!rescueFocus.current) return;
    rescueFocus.current = false;
    document.getElementById(tabId('findings'))?.focus();
  });
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const at = tabs.indexOf(current);
    let to = -1;
    if (e.key === 'ArrowRight') to = (at + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') to = (at - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = tabs.length - 1;
    const next = tabs[to];
    if (next === undefined) return;
    e.preventDefault();
    store.selectResultTab(next);
    document.getElementById(tabId(next))?.focus();
  };
  const body = (k: ResultTab, children: ReactNode): ReactNode => (
    <div key={k} id={bodyId(k)} role="tabpanel" className="tabp" data-testid={`result-tabpanel-${k}`} aria-labelledby={tabId(k)} hidden={current !== k}>
      {children}
    </div>
  );
  return (
    <aside ref={props.ref} id="panel-result" className="pnl pr" data-testid="panel-result" data-open={open ? 'true' : 'false'} hidden={!open} inert={!open} aria-labelledby="panel-result-h">
      <div className="pnl-h">
        <button ref={props.backRef} type="button" className="pnav" data-testid="panel-result-back" aria-label={t(lang, 'ui.panel.backLabel')} onClick={props.onClose}>
          <ArrowLeft />
          {t(lang, 'ui.panel.back')}
        </button>
        <h2 id="panel-result-h">{t(lang, 'ui.panel.result.title')}</h2>
        {props.onOpenReport === undefined ? <span className="pnav-sp" aria-hidden="true" /> : (
          <button type="button" className="pnav report-open" data-testid="report-open" onClick={props.onOpenReport}>{t(lang, 'ui.report.open')}</button>
        )}
      </div>
      <div className="pnl-b">
        <div className={`outcome ${sum.kind}`} data-testid="result-summary" data-kind={sum.kind}>
          <div>
            <h3>{sum.title}</h3>
            <p>{sum.body}</p>
          </div>
        </div>
        <div className="tabs" role="tablist" aria-label={t(lang, 'ui.result.tabs')} data-testid="result-tabs" onKeyDown={onKey}>
          {tabs.map((k) => (
            <button
              key={k}
              id={tabId(k)}
              type="button"
              role="tab"
              data-testid={`result-tab-${k}`}
              aria-selected={current === k}
              aria-controls={bodyId(k)}
              tabIndex={current === k ? 0 : -1}
              onClick={() => store.selectResultTab(k)}
            >
              {t(lang, `ui.result.tab.${k}`)}
              {k === 'changes' && hasNewChanges(state) && (
                <>
                  <span className="newdot" data-testid="result-tab-changes-new" aria-hidden="true" />
                  <span className="sr"> {t(lang, 'ui.changes.new')}</span>
                </>
              )}
              {k === 'findings' && state.findings.data !== null && (
                <span className="cnt" data-testid="result-tab-findings-count">
                  {active}
                </span>
              )}
            </button>
          ))}
        </div>
        {body('findings', <FindingList lang={lang} state={state} store={store} mapNodeIds={props.mapNodeIds} skipped={props.skipped} onShowOnMap={props.onShowOnMap} />)}
        {body('tests', <TestsTab lang={lang} state={state} onOpenWork={props.onOpenWork} onSelectFlow={props.onSelectFlow} onShowFlow={props.onShowFlow} />)}
        {tabs.includes('changes') && body('changes', <FixCards lang={lang} state={state} store={store} />)}
      </div>
    </aside>
  );
}
