import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { JobKind } from '../api/schema.ts';
import { canStart, isTerminal } from '../state/jobs.ts';
import type { AppState, JobView, Store } from '../state/store.ts';
import { Safe } from './Safe.tsx';

const KINDS: { kind: JobKind; id: string; label: string; hint: string }[] = [
  { kind: 'analyze', id: 'job-analyze', label: 'ui.job.analyze', hint: 'ui.job.analyze.hint' },
  { kind: 'test', id: 'job-test', label: 'ui.job.test', hint: 'ui.job.test.hint' },
  { kind: 'record', id: 'job-record', label: 'ui.job.record', hint: 'ui.job.record.hint' },
];

/** the progress sentence of a job: the same text in the panel and in the live region outside it */
export function progressText(lang: Lang, job: JobView): string {
  const running = !isTerminal(job.status);
  return t(lang, 'ui.job.progress', [t(lang, `ui.job.kind.${job.kind}`), describe(lang, 'status', job.status)]) + (running && job.step !== null ? `: ${describe(lang, 'step', job.step)}` : '');
}

/**
 * the three job buttons, the live progress (an `aria-live` region), cancel, and the reasons why a button is off.
 * `live` = the panel is open: only then is this progress line an active live region (a closed panel is announced by the region outside it, never twice).
 */
export function Jobs(props: { lang: Lang; state: AppState; store: Store; live: boolean }) {
  const { lang, state, store } = props;
  const job = state.job;
  const running = job !== null && !isTerminal(job.status);
  // the last step stays on the element after the job ended (a `done` event carries the step the job ended in)
  const step = job !== null ? job.step : null;
  const trust = state.session?.trust.granted ?? true;
  return (
    <section className="panel" aria-label={t(lang, 'ui.job.group')}>
      <h2>{t(lang, 'ui.job.group')}</h2>
      <div className="jobs-row" role="group" aria-label={t(lang, 'ui.job.group')}>
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            className={k.kind === 'analyze' ? 'btn pri' : 'btn'}
            data-testid={k.id}
            title={t(lang, k.hint)}
            disabled={!canStart(state, k.kind).ok}
            onClick={() => void store.startJob(k.kind)}
          >
            {t(lang, k.label)}
          </button>
        ))}
        {running && (
          <button type="button" className="btn danger" data-testid="job-cancel" disabled={state.busy} onClick={() => void store.cancelJob()}>
            {t(lang, 'ui.job.cancel')}
          </button>
        )}
      </div>
      <div className="progress" data-testid="job-progress" role="status" aria-live={props.live ? 'polite' : 'off'} data-step={step ?? undefined}>
        {job !== null && (
          <>
            {running && <span className="spin" aria-hidden="true" />}
            <span className="wrap">
              <Safe text={progressText(lang, job)} />
            </span>
          </>
        )}
      </div>
      {job !== null && job.status === 'failed' && (
        <div className="jobfail wrap" data-testid="job-error" role="alert">
          <b>{t(lang, 'ui.job.error')}</b>
          <Safe text={job.error !== null ? describe(lang, 'code', job.error.code, job.error.args) : describe(lang, 'status', 'failed')} />
        </div>
      )}
      {!trust && (
        <p className="reason" data-testid="job-reason">
          {t(lang, 'ui.trust.reason')}
        </p>
      )}
      {trust && <p className="jobhint small">{t(lang, 'ui.record.needsRunJson')}</p>}
    </section>
  );
}
