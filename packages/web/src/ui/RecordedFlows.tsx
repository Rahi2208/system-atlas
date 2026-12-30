import { useId, useMemo, useState } from 'react';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { viewOf } from '../state/flowsView.ts';
import type { FlowRow, FlowStatus, Recording } from '../state/flowsView.ts';
import type { AppState } from '../state/store.ts';
import { formatDuration } from '../state/testsView.ts';
import { ErrorBox } from './ErrorBox.tsx';
import { Check, Cross, Dash } from './Icons.tsx';
import { Safe, mark } from './Safe.tsx';

/** spec 5.3: the flow rows and the steps of an open flow show this many first, and this many more on each "show more" */
export const PAGE = 200;

const STATUS_ICON: Record<FlowStatus, () => React.JSX.Element> = { ok: Check, bad: Cross, neutral: Dash };
/** the job error codes that say why there is no recording: `.system-atlas/run.json` is missing or cannot be used (5.3, "alasan run.json") */
const RUN_JSON_CODES: readonly string[] = ['app.unsupported', 'app.portBusy'];

/**
 * "Alur yang direkam" (spec 5.3 + 5.3a), the second part of the Test tab: empty state, loading, error, and once a recording is loaded the honest line, the flow rows
 * (a button to open the steps and the browser errors, a separate "Tampilkan di peta" button) and 200-row / 200-step paging. Every string of the project goes through `Safe`.
 */
export function RecordedFlows(props: { lang: Lang; state: AppState; onOpenWork(): void; onSelectFlow(flowId: string): void; onShowFlow(flowId: string): void }) {
  const { lang, state } = props;
  const slot = state.recording;
  const graph = state.graph.data?.graph ?? null;
  // the graph as the rows need it: which flows exist (a button only for those) and the title of every node (a step names its nodes by title when known)
  const flowIds = useMemo(() => (graph === null ? null : new Set(graph.flows.map((f) => f.id))), [graph]);
  const titles = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.title])), [graph]);
  const head = <h3>{t(lang, 'ui.flows.title')}</h3>;
  if (slot.status === 'error' && slot.error !== null) {
    return (
      <section className="psec flows-sec" data-testid="flows-section">
        {head}
        <ErrorBox lang={lang} code={slot.error.code} args={slot.error.args} />
      </section>
    );
  }
  if (slot.status === 'loading') {
    return (
      <section className="psec flows-sec" data-testid="flows-section">
        {head}
        <p className="loading" data-testid="flows-loading" role="status">
          <span className="spin" aria-hidden="true" />
          {t(lang, 'ui.flows.loading')}
        </p>
      </section>
    );
  }
  const rec = slot.data?.recording;
  if (rec === undefined) {
    const job = state.job;
    // the record job that just failed because `run.json` is missing or unusable says why there is nothing to show
    const reason = job !== null && job.kind === 'record' && job.status === 'failed' && job.error !== null && RUN_JSON_CODES.includes(job.error.code) ? job.error : null;
    return (
      <section className="psec flows-sec" data-testid="flows-section">
        {head}
        <div className="empty tab-empty" data-testid="flows-empty">
          <h4>{t(lang, 'ui.flows.empty.title')}</h4>
          <p>{t(lang, 'ui.flows.empty.body')}</p>
          {reason !== null && (
            <p data-testid="flows-empty-reason" data-code={reason.code}>
              <Safe text={t(lang, 'ui.flows.empty.reason', [describe(lang, 'code', reason.code, reason.args)])} />
            </p>
          )}
          <button type="button" className="btn sm" data-testid="flows-open-work" onClick={props.onOpenWork}>
            {t(lang, 'ui.flows.openWork')}
          </button>
        </div>
      </section>
    );
  }
  return (
    <section className="psec flows-sec" data-testid="flows-section">
      {head}
      <FlowsBody lang={lang} rec={rec} flowIds={flowIds} titles={titles} onSelectFlow={props.onSelectFlow} onShowFlow={props.onShowFlow} />
    </section>
  );
}

function More(props: { lang: Lang; shown: number; total: number; testid: string; onMore(): void }) {
  const { lang } = props;
  if (props.total <= PAGE) return null;
  return (
    <div className="more" data-testid={`${props.testid}-box`}>
      <p className="mu small" data-testid={`${props.testid}-shown`}>
        {t(lang, 'ui.flows.shown', [Math.min(props.shown, props.total), props.total])}
      </p>
      {props.shown < props.total && (
        <button type="button" className="btn sm" data-testid={`${props.testid}-more`} onClick={props.onMore}>
          {t(lang, 'ui.flows.more')}
        </button>
      )}
    </div>
  );
}

function FlowsBody(props: { lang: Lang; rec: Recording; flowIds: ReadonlySet<string> | null; titles: ReadonlyMap<string, string>; onSelectFlow(flowId: string): void; onShowFlow(flowId: string): void }) {
  const { lang, rec } = props;
  const uid = useId();
  const v = useMemo(() => viewOf(rec, props.flowIds), [rec, props.flowIds]);
  const [rowsShown, setRowsShown] = useState(PAGE);
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  // how many steps / errors of each open flow are shown: absent = 200
  const [paging, setPaging] = useState<ReadonlyMap<string, number>>(() => new Map());
  // 5.3a (3): a NEW recording (another `rec` object: every applied answer of GET /api/recording is a new object) starts closed and at 200 again; the same object keeps what the user opened.
  // The same rule as the Test tab (React's "adjust state while rendering" pattern, no remount).
  const [pagedFor, setPagedFor] = useState(rec);
  if (pagedFor !== rec) {
    setPagedFor(rec);
    setRowsShown(PAGE);
    setOpen(new Set());
    setPaging(new Map());
  }
  // 5.3b: a click that OPENS a row also selects its flow on the map, when the graph has it (`mapFlowId`); closing a row never changes the selection, and the panel is not closed
  const toggle = (r: FlowRow): void => {
    if (!open.has(r.index) && r.mapFlowId !== null) props.onSelectFlow(r.mapFlowId);
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(r.index)) next.add(r.index);
      return next;
    });
  };
  const more = (key: string): void => setPaging((cur) => new Map(cur).set(key, (cur.get(key) ?? PAGE) + PAGE));
  return (
    <div className="flows-body" data-testid="flows-body">
      <p className="honest" data-testid="flows-honest" aria-label={t(lang, 'ui.flows.honest')}>
        {v.honest.map((l) => (
          <span key={l.key} className="hl" data-testid="flows-honest-item" data-key={l.key}>
            {t(lang, l.key === 'guard' && l.args.length > 0 ? 'ui.flows.honest.guard.some' : `ui.flows.honest.${l.key}`, l.args)}
          </span>
        ))}
      </p>
      {rec.diagnostics.length > 0 && (
        <div data-testid="flows-diagnostics">
          <h4>{t(lang, 'ui.flows.diag.title')}</h4>
          <ul className="diag">
            {rec.diagnostics.map((d, i) => (
              <li key={i} data-testid="flows-diagnostic" data-severity={d.severity}>
                <Safe text={describe(lang, 'code', d.code, d.args)} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {v.rows.length === 0 ? (
        <p className="neutral" data-testid="flows-none">
          {t(lang, 'ui.flows.none')}
        </p>
      ) : (
        <>
          <ul className="flows" data-testid="flows-list">
            {v.rows.slice(0, rowsShown).map((r) => (
              <FlowItem
                key={r.index}
                lang={lang}
                row={r}
                bodyId={`${uid}-flow-${r.index}`}
                open={open.has(r.index)}
                titles={props.titles}
                stepsShown={paging.get(`s${r.index}`) ?? PAGE}
                errorsShown={paging.get(`e${r.index}`) ?? PAGE}
                onToggle={() => toggle(r)}
                onMoreSteps={() => more(`s${r.index}`)}
                onMoreErrors={() => more(`e${r.index}`)}
                onShowFlow={props.onShowFlow}
              />
            ))}
          </ul>
          <More lang={lang} shown={rowsShown} total={v.rows.length} testid="flows-rows" onMore={() => setRowsShown((n) => n + PAGE)} />
        </>
      )}
    </div>
  );
}

function FlowItem(props: {
  lang: Lang;
  row: FlowRow;
  bodyId: string;
  open: boolean;
  titles: ReadonlyMap<string, string>;
  stepsShown: number;
  errorsShown: number;
  onToggle(): void;
  onMoreSteps(): void;
  onMoreErrors(): void;
  onShowFlow(flowId: string): void;
}) {
  const { lang, row: r, open } = props;
  const Icon = STATUS_ICON[r.status];
  const steps = r.flow.steps;
  const errors = r.flow.clientErrors;
  const nodeName = (id: string): string => props.titles.get(id) ?? id;
  return (
    <li className="flrow" data-testid="flow-row" data-status={r.status} data-open={open ? 'true' : 'false'} data-map={r.map}>
      <div className="fl">
        <button type="button" className="fl-t" data-testid="flow-toggle" aria-expanded={open} aria-controls={open ? props.bodyId : undefined} onClick={props.onToggle}>
          <span className={`fl-ic ${r.status}`} data-testid="flow-icon">
            <Icon />
          </span>
          <span className="sr" data-testid="flow-status">
            {t(lang, `ui.flows.status.${r.status}`)}
          </span>
          <span className="fl-n" data-testid="flow-label">
            <Safe text={r.label} />
          </span>
          {r.kind !== null && (
            <span className="mu small fl-k" data-testid="flow-kind">
              {t(lang, `ui.flows.kind.${r.kind}`)}
            </span>
          )}
          <span className="mono mu fl-ms" data-testid="flow-ms">
            {formatDuration(lang, r.totalMs)}
          </span>
        </button>
        {r.mapFlowId !== null ? (
          <button type="button" className="btn sm fl-go" data-testid="flow-show" aria-label={t(lang, 'ui.flows.show.aria', [mark(r.label)])} onClick={() => props.onShowFlow(r.mapFlowId!)}>
            {t(lang, 'ui.flows.show')}
          </button>
        ) : (
          <span className="mu small fl-no" data-testid="flow-nomap" data-reason={r.map}>
            {t(lang, r.map === 'noFlow' ? 'ui.flows.nomap.noFlow' : 'ui.flows.nomap.notInGraph')}
          </span>
        )}
      </div>
      {open && (
        <div id={props.bodyId} className="fl-body" data-testid="flow-body">
          <h4>{t(lang, 'ui.flows.steps.title')}</h4>
          {steps.length === 0 ? (
            <p className="mu small" data-testid="flow-nosteps">
              {t(lang, 'ui.flows.steps.none')}
            </p>
          ) : (
            <>
              <ol className="fsteps" data-testid="flowrec-steps">
                {steps.slice(0, props.stepsShown).map((s, i) => (
                  <li key={i} data-testid="flowrec-step" data-status={s.status} data-link={s.link}>
                    <span className="st-path">
                      <span data-testid="flowrec-step-from">
                        <Safe text={nodeName(s.from)} />
                      </span>
                      {' → '}
                      <span data-testid="flowrec-step-to">
                        <Safe text={nodeName(s.to)} />
                      </span>
                    </span>
                    <span className="st-meta">
                      <span data-testid="flowrec-step-label">
                        <Safe text={s.label} />
                      </span>
                      <span className="mono mu" data-testid="flowrec-step-ms">
                        {formatDuration(lang, s.durationMs)}
                      </span>
                      <span className={`tbadge ${s.status === 'ok' ? 'ok' : 'bad'}`} data-testid="flowrec-step-status">
                        {t(lang, `ui.flows.step.${s.status}`)}
                      </span>
                      {s.httpStatus !== undefined && (
                        <span className="mono mu" data-testid="flowrec-step-http">
                          {t(lang, 'ui.flows.step.http', [s.httpStatus])}
                        </span>
                      )}
                      <span className="mu small" data-testid="flowrec-step-link">
                        {t(lang, `ui.flows.link.${s.link}`)}
                      </span>
                    </span>
                  </li>
                ))}
              </ol>
              <More lang={lang} shown={props.stepsShown} total={steps.length} testid="flow-steps" onMore={props.onMoreSteps} />
            </>
          )}
          {errors.length > 0 && (
            <>
              <h4>{t(lang, 'ui.flows.errors.title')}</h4>
              <ul className="fails" data-testid="flow-errors">
                {errors.slice(0, props.errorsShown).map((e, i) => (
                  <li key={i} data-testid="flow-error">
                    <Cross />
                    <div>
                      <span className="msg wrap" data-testid="flow-error-message">
                        <Safe text={e.message} />
                      </span>
                      {(e.file !== undefined || e.line !== undefined) && (
                        <span className="mono mu wrap" data-testid="flow-error-where">
                          <Safe text={`${e.file ?? ''}${e.line !== undefined ? `:${e.line}` : ''}`} />
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <More lang={lang} shown={props.errorsShown} total={errors.length} testid="flow-errors" onMore={props.onMoreErrors} />
            </>
          )}
        </div>
      )}
    </li>
  );
}
