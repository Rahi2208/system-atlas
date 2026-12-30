import { useMemo, useState } from 'react';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { AppState } from '../state/store.ts';
import { actionsRatio } from '../state/flowsView.ts';
import { formatDuration, viewOf } from '../state/testsView.ts';
import type { FileRow, TestRun } from '../state/testsView.ts';
import { ErrorBox } from './ErrorBox.tsx';
import { Cross } from './Icons.tsx';
import { RecordedFlows } from './RecordedFlows.tsx';
import { Safe, safeText } from './Safe.tsx';

/** spec 5.2: the table and the failed list show this many rows first, and this many more on each "show more" */
export const PAGE = 200;

/**
 * The "Test" tab: the tests (spec 5.2: empty state, loading, error, and once a `TestRun` is loaded the number cards, the honest line, the table per file (problems first,
 * 200 rows + "show more") and the failed / flaky tests), then "Alur yang direkam" (5.3, `RecordedFlows`). Each part has its own empty / loading / error state, so a recording
 * with no test run (and the other way round) shows. The "Aksi berhasil" card is worked out from the recording. Every string that comes from the project goes through `Safe`.
 */
export function TestsTab(props: { lang: Lang; state: AppState; onOpenWork(): void; onSelectFlow(flowId: string): void; onShowFlow(flowId: string): void }) {
  const rec = props.state.recording.data?.recording ?? null;
  const actions = useMemo(() => actionsRatio(rec), [rec]);
  return (
    <>
      <TestsPart lang={props.lang} state={props.state} actions={actions} onOpenWork={props.onOpenWork} />
      <RecordedFlows lang={props.lang} state={props.state} onOpenWork={props.onOpenWork} onSelectFlow={props.onSelectFlow} onShowFlow={props.onShowFlow} />
    </>
  );
}

function TestsPart(props: { lang: Lang; state: AppState; actions: { ok: number; of: number } | null; onOpenWork(): void }) {
  const { lang } = props;
  const slot = props.state.tests;
  if (slot.status === 'error' && slot.error !== null) return <ErrorBox lang={lang} code={slot.error.code} args={slot.error.args} />;
  if (slot.status === 'loading') {
    return (
      <p className="loading" data-testid="tests-loading" role="status">
        <span className="spin" aria-hidden="true" />
        {t(lang, 'ui.tests.loading')}
      </p>
    );
  }
  const run = slot.data?.tests;
  if (run === undefined) {
    return (
      <div className="empty tab-empty" data-testid="tests-empty">
        <h3>{t(lang, 'ui.tests.empty.title')}</h3>
        <p>{t(lang, 'ui.tests.empty.body')}</p>
        <button type="button" className="btn sm" data-testid="tests-open-work" onClick={props.onOpenWork}>
          {t(lang, 'ui.tests.openWork')}
        </button>
      </div>
    );
  }
  return <TestsBody lang={lang} run={run} actions={props.actions} />;
}

const STATUS_CLASS: Record<FileRow['status'], string> = { passed: 'ok', failed: 'bad', skipped: 'mute', error: 'bad' };

function More(props: { lang: Lang; shown: number; total: number; testid: string; onMore(): void }) {
  const { lang } = props;
  if (props.total <= PAGE) return null;
  return (
    <div className="more" data-testid={`${props.testid}-more-box`}>
      <p className="mu small" data-testid={`${props.testid}-shown`}>
        {t(lang, 'ui.tests.shown', [Math.min(props.shown, props.total), props.total])}
      </p>
      {props.shown < props.total && (
        <button type="button" className="btn sm" data-testid={`${props.testid}-more`} onClick={props.onMore}>
          {t(lang, 'ui.tests.more')}
        </button>
      )}
    </div>
  );
}
function TestsBody(props: { lang: Lang; run: TestRun; actions: { ok: number; of: number } | null }) {
  const { lang, run, actions } = props;
  const v = useMemo(() => viewOf(run), [run]);
  const [rowsShown, setRowsShown] = useState(PAGE);
  const [failsShown, setFailsShown] = useState(PAGE);
  const [flakyShown, setFlakyShown] = useState(PAGE);
  // A new result (another `run` object: every applied answer of GET /api/tests is a new object) starts at 200 again in all three lists, however far the user had opened the last one.
  // The simplest rule that needs no comparison of contents: the same object keeps its paging, a new object resets it (React's "adjust state while rendering" pattern, no remount).
  const [pagedFor, setPagedFor] = useState(run);
  if (pagedFor !== run) {
    setPagedFor(run);
    setRowsShown(PAGE);
    setFailsShown(PAGE);
    setFlakyShown(PAGE);
  }
  const { ratio } = v;
  const failed = v.failures.length > 0;
  const line = v.verdict === 'clean' ? 'clean' : v.verdict === 'nothing' ? 'nothing' : 'notClean'; // the line under "Test gagal" when nothing is listed (5.2b (2))
  return (
    <div className="tests-body" data-testid="tests-body">
      <dl className="nums" data-testid="tests-nums">
        <div>
          <dt>{t(lang, 'ui.tests.num.pass')}</dt>
          <dd className="num" data-testid="tests-num-pass" data-pass={ratio.pass} data-of={ratio.of}>
            {ratio.of === 0 ? t(lang, 'ui.tests.num.none') : t(lang, 'ui.tests.num.of', [ratio.pass, ratio.of])}
          </dd>
        </div>
        <div>
          <dt>{t(lang, 'ui.tests.num.actions')}</dt>
          {actions === null ? (
            <dd className="num" data-testid="tests-num-actions" title={t(lang, 'ui.tests.num.actions.none')}>
              {t(lang, 'ui.tests.num.none')}
            </dd>
          ) : (
            <dd className="num" data-testid="tests-num-actions" data-pass={actions.ok} data-of={actions.of}>
              {t(lang, 'ui.tests.num.of', [actions.ok, actions.of])}
            </dd>
          )}
        </div>
        <div>
          <dt>{t(lang, 'ui.tests.num.duration')}</dt>
          <dd className="num" data-testid="tests-num-duration">
            {formatDuration(lang, run.durationMs)}
          </dd>
        </div>
      </dl>
      {ratio.of === 0 && (
        <p className="mu small" data-testid="tests-none-counted">
          {t(lang, 'ui.tests.num.noneCounted')}
        </p>
      )}
      <p className="honest" data-testid="tests-honest" aria-label={t(lang, 'ui.tests.honest')}>
        {v.honest.map((l) => (
          <span key={l.key} className="hl" data-testid="tests-honest-item" data-key={l.key}>
            {t(lang, `ui.tests.honest.${l.key}`, l.args)}
          </span>
        ))}
      </p>
      {run.diagnostics.length > 0 && (
        <section className="psec" data-testid="tests-diagnostics">
          <h3>{t(lang, 'ui.tests.diag.title')}</h3>
          <ul className="diag">
            {run.diagnostics.map((d, i) => (
              <li key={i} data-testid="tests-diagnostic" data-severity={d.severity}>
                <Safe text={describe(lang, 'code', d.code, d.args)} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {v.rows.length > 0 && (
        <section className="psec" data-testid="tests-files">
          <h3>{t(lang, 'ui.tests.files.title')}</h3>
          <div className="tw">
            <table className="ftable" data-testid="tests-table">
              <thead>
                <tr>
                  <th scope="col">{t(lang, 'ui.tests.files.file')}</th>
                  <th scope="col">{t(lang, 'ui.tests.files.passed')}</th>
                  <th scope="col">{t(lang, 'ui.tests.files.status')}</th>
                </tr>
              </thead>
              <tbody>
                {v.rows.slice(0, rowsShown).map((r) => (
                  <tr key={r.file} data-testid="tests-row" data-status={r.status} data-flaky={r.flaky}>
                    <th scope="row" className="mono wrap">
                      {safeText(r.file)}
                    </th>
                    <td className="num" data-testid="tests-row-pass">
                      {`${r.passed} / ${r.of}`}
                    </td>
                    <td>
                      <span className={`tbadge ${STATUS_CLASS[r.status]}`} data-testid="tests-row-status">
                        {t(lang, `ui.tests.file.status.${r.status}`)}
                      </span>
                      {r.flaky > 0 && (
                        <span className="tbadge warn" data-testid="tests-row-flaky" title={t(lang, 'ui.tests.flakyHint')}>
                          {t(lang, 'ui.tests.flakyBadge', [r.flaky])}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <More lang={lang} shown={rowsShown} total={v.rows.length} testid="tests-rows" onMore={() => setRowsShown((n) => n + PAGE)} />
        </section>
      )}
      <section className="psec" data-testid="tests-fails">
        <h3>{t(lang, 'ui.tests.fails.title')}</h3>
        {failed ? (
          <>
            <ul className="fails" data-testid="tests-failures">
              {v.failures.slice(0, failsShown).map((f) => (
                <li key={f.id} data-testid="tests-failure" data-kind={f.kind}>
                  <Cross />
                  <div>
                    <b className="mono wrap" data-testid="tests-failure-name">
                      <Safe text={f.name} />
                    </b>
                    {f.kind === 'test' ? (
                      <span className="mono mu wrap" data-testid="tests-failure-file">
                        <Safe text={f.file} />
                      </span>
                    ) : (
                      <span className="mu wrap" data-testid="tests-failure-file">
                        {t(lang, f.fileStatus === 'failed' ? 'ui.tests.fail.fileFailed' : 'ui.tests.fail.fileError')}
                      </span>
                    )}
                    <span className="msg wrap" data-testid="tests-failure-message">
                      {f.message === null ? t(lang, 'ui.tests.fail.noMessage') : <Safe text={f.message} />}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
            <More lang={lang} shown={failsShown} total={v.failures.length} testid="tests-failures" onMore={() => setFailsShown((n) => n + PAGE)} />
          </>
        ) : line === 'clean' ? (
          <p className="okline" data-testid="tests-allpass">
            {t(lang, 'ui.tests.allPass')}
          </p>
        ) : (
          <p className="neutral" data-testid="tests-neutral" data-kind={line}>
            {t(lang, `ui.tests.neutral.${line}`)}
          </p>
        )}
      </section>
      {v.flaky.length > 0 && (
        <section className="psec" data-testid="tests-flaky">
          <h3>{t(lang, 'ui.tests.flaky.title')}</h3>
          <ul className="fails flakyl">
            {v.flaky.slice(0, flakyShown).map((f) => (
              <li key={f.id} data-testid="tests-flaky-item">
                <div>
                  <b className="mono wrap">
                    <Safe text={f.name} />
                  </b>
                  <span className="mono mu wrap">
                    <Safe text={f.file} />
                  </span>
                  <span data-testid="tests-flaky-line">{t(lang, 'ui.tests.flaky.line', [f.attempts])}</span>
                </div>
              </li>
            ))}
          </ul>
          <More lang={lang} shown={flakyShown} total={v.flaky.length} testid="tests-flaky" onMore={() => setFlakyShown((n) => n + PAGE)} />
        </section>
      )}
    </div>
  );
}
