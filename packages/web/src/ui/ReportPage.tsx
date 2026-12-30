import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ReportSnapshotSchema } from '@system-atlas/schema';
import type { ReportSnapshot } from '@system-atlas/schema';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import { buildReportData } from '../state/report.ts';
import type { LocalReportDetails } from '../state/report.ts';
import type { AppState } from '../state/store.ts';
import { formatDuration } from '../state/testsView.ts';
import { DiffView } from './DiffView.tsx';
import { Safe } from './Safe.tsx';

type Mode = 'full' | 'short';
type SectionId =
  | 'summary'
  | 'impact'
  | 'checks'
  | 'findings'
  | 'location'
  | 'cause'
  | 'evidence'
  | 'fixes'
  | 'verification';
interface Section {
  id: SectionId;
  short: boolean;
  content: ReactNode;
}

function Checks({ lang, tests }: { lang: Lang; tests: ReportSnapshot['tests'] }) {
  if (tests.status !== 'available') return <p>{t(lang, `ui.report.tests.${tests.status}`)}</p>;
  const { totals } = tests;
  return (
    <>
      <p>
        {t(lang, 'ui.report.tests.run', [
          tests.runner ?? t(lang, 'ui.report.tests.noRunner'),
          formatDuration(lang, tests.durationMs),
        ])}
      </p>
      {tests.runner !== null && !tests.timedOut && !tests.truncated && (
        <p>{t(lang, 'ui.report.tests.complete')}</p>
      )}
      {(tests.timedOut || tests.truncated) && (
        <ul>
          {tests.timedOut && <li>{t(lang, 'ui.report.tests.timedOut')}</li>}
          {tests.truncated && <li>{t(lang, 'ui.report.tests.truncated')}</li>}
        </ul>
      )}
      <dl className="report-stats">
        {(['tests', 'files', 'pass', 'fail', 'flaky', 'skipped', 'todo'] as const).map((key) => (
          <div key={key}>
            <dt>{t(lang, `ui.report.total.${key}`)}</dt>
            <dd>{totals[key]}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function fixStatus(fix: ReportSnapshot['fixes'][number]): 'held' | 'applied' | 'pending' {
  if (fix.result === 'held') return 'held';
  return fix.applied ? 'applied' : 'pending';
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, [item]);
    else existing.push(item);
  }
  return groups;
}

function sectionsOf(report: ReportSnapshot, lang: Lang, local?: LocalReportDetails): Section[] {
  const labels = new Map(
    report.nodes.map((node) => [
      node.id,
      local?.nodeTitles.get(node.id) ??
        t(lang, 'ui.report.item', [
          t(lang, `map.kind.${node.kind}`),
          node.id.slice('node-'.length),
        ]),
    ]),
  );
  const findingLabels = new Map(
    report.findings.map((finding, index) => [
      finding.id,
      t(lang, 'ui.report.findingNumber', [index + 1]),
    ]),
  );
  const byTier = groupBy(report.nodes, (node) => node.tier);
  const targets = groupBy(report.edges, (edge) => edge.from);
  const sections: Section[] = [
    { id: 'summary', short: true, content: <p>{t(lang, 'ui.report.scope')}</p> },
  ];
  const implicated = new Set(report.findings.flatMap((finding) => finding.nodeIds));
  if (implicated.size > 0) {
    sections.push({
      id: 'impact',
      short: true,
      content: (
        <>
          <p>{t(lang, 'ui.report.implicated', [implicated.size])}</p>
          <ul>
            {[...implicated].map((id) => (
              <li key={id}>
                <Safe text={labels.get(id) ?? ''} />
              </li>
            ))}
          </ul>
        </>
      ),
    });
  }
  sections.push({
    id: 'checks',
    short: true,
    content: <Checks tests={report.tests} lang={lang} />,
  });
  if (report.findings.length > 0) {
    sections.push({
      id: 'findings',
      short: true,
      content: (
        <ul className="report-items">
          {report.findings.map((finding) => {
            return (
              <li key={finding.id} data-testid="report-finding">
                <h3>
                  {findingLabels.get(finding.id)} · {describe(lang, 'rule', finding.rule)}
                </h3>
                <p>
                  {t(lang, `ui.report.category.${finding.category}`)} ·{' '}
                  {describe(lang, 'severity', finding.severity)} ·{' '}
                  {describe(lang, 'confidence', finding.confidence)} ·{' '}
                  {describe(lang, 'source', finding.source)}
                </p>
                {finding.nodeIds.length > 0 && (
                  <p>
                    <Safe text={finding.nodeIds.map((id) => labels.get(id)).join(', ')} />
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ),
    });
  }
  sections.push({
    id: 'location',
    short: true,
    content:
      byTier.size === 0 ? (
        <p>{t(lang, 'ui.report.emptyMap')}</p>
      ) : (
        [...byTier]
          .sort(([a], [b]) => a - b)
          .map(([tier, nodes]) => (
            <div key={tier}>
              <h3>{tier <= 5 ? t(lang, `map.tier.${tier}`) : t(lang, 'map.tier.other', [tier])}</h3>
              <ul>
                {nodes.map((node) => {
                  const edges = targets.get(node.id);
                  return (
                    <li key={node.id}>
                      <Safe text={labels.get(node.id) ?? ''} />
                      {edges && (
                        <span className="mu">
                          {' '}
                          → <Safe text={edges.map(({ to }) => labels.get(to)).join(', ')} />
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
      ),
  });
  if (report.findings.length > 0) {
    sections.push({
      id: 'cause',
      short: false,
      content: (
        <ul className="report-items">
          {report.findings.map((finding) => {
            const message = local?.messages.get(finding.id);
            return (
              <li key={finding.id}>
                <h3>
                  {findingLabels.get(finding.id)} · {describe(lang, 'rule', finding.rule)}
                </h3>
                <p>
                  <Safe
                    text={
                      message
                        ? describe(lang, 'msg', message.code, message.args)
                        : t(lang, `ui.report.cause.${finding.rule}`)
                    }
                  />
                </p>
              </li>
            );
          })}
        </ul>
      ),
    });
    const withEvidence = report.findings.filter(
      (finding) => (local?.evidence.get(finding.id)?.length ?? 0) > 0,
    );
    if (withEvidence.length > 0) {
      sections.push({
        id: 'evidence',
        short: false,
        content: (
          <ul className="report-items">
            {withEvidence.map((finding) => (
              <li key={finding.id}>
                <h3>{findingLabels.get(finding.id)}</h3>
                <ul>
                  {local?.evidence.get(finding.id)?.map(({ kind, ref }, index) => (
                    <li key={index}>
                      {t(lang, `ui.finding.evidence.${kind}`)} · <Safe text={ref} />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        ),
      });
    }
  }
  if (report.fixes.length > 0) {
    sections.push(
      {
        id: 'fixes',
        short: false,
        content: (
          <ul className="report-items">
            {report.fixes.map((fix, index) => {
              const diff = local?.diffs.get(fix.id);
              return (
                <li key={fix.id}>
                  <h3>{t(lang, `ui.fix.candidate.${fix.candidate}`)}</h3>
                  <p>{findingLabels.get(fix.findingId)}</p>
                  {diff && diff.length > 0 && (
                    <DiffView
                      diff={diff}
                      testId={`report-diff-${index}`}
                      label={t(lang, 'ui.fix.diff')}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        ),
      },
      {
        id: 'verification',
        short: true,
        content: (
          <>
            <ul className="report-items">
              {report.fixes.map((fix) => (
                <li key={fix.id}>
                  <h3>
                    {t(lang, `ui.fix.candidate.${fix.candidate}`)} ·{' '}
                    {findingLabels.get(fix.findingId)}
                  </h3>
                  <p>{t(lang, `ui.report.fix.${fixStatus(fix)}`)}</p>
                  {fix.reasons.length > 0 && (
                    <ul>
                      {[
                        ...new Set(
                          fix.reasons.map((reason) => {
                            const general = reason.startsWith('tests.broke')
                              ? 'tests.broke'
                              : reason.startsWith('recording.newError')
                                ? 'recording.newError'
                                : null;
                            return general === null
                              ? `held.${reason}`
                              : `ui.report.reason.${general}`;
                          }),
                        ),
                      ].map((key) => (
                        <li key={key}>{t(lang, key)}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            <p>{t(lang, 'ui.report.comparisonUnavailable')}</p>
          </>
        ),
      },
    );
  }
  return sections;
}

/** Shared read-only layout. A snapshot can be rendered without access to any workspace data. */
export function ReportView({
  report,
  lang,
  local,
  actions,
}: {
  report: ReportSnapshot;
  lang: Lang;
  local?: LocalReportDetails;
  actions?: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>('full');
  const headings = useRef(
    new Map<SectionId, { details: HTMLDetailsElement; title: HTMLHeadingElement }>(),
  );
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => title.current?.focus(), []);
  const status =
    report.findings.length === 0
      ? t(lang, 'ui.report.noFindings')
      : t(lang, 'ui.report.hasFindings', [report.findings.length]);
  const byFixStatus = groupBy(report.fixes, fixStatus);
  const sections = sectionsOf(report, lang, local).filter(
    (section) => mode === 'full' || section.short,
  );
  const jump = (id: SectionId): void => {
    const section = headings.current.get(id);
    if (section === undefined) return;
    section.details.open = true;
    section.title.focus();
  };
  return (
    <div
      className="report-grid"
      data-testid={local === undefined ? 'report-preview' : 'report-local'}
    >
      <header className="report-head">
        <p className="mu">
          {t(lang, local === undefined ? 'ui.report.preview' : 'ui.report.title')}
        </p>
        <h1 ref={title} tabIndex={-1} data-testid="report-title">
          {status}
        </h1>
        <dl className="report-stats">
          <div>
            <dt>{t(lang, 'ui.project')}</dt>
            <dd>
              <Safe text={local?.project ?? t(lang, 'ui.report.genericProject')} />
            </dd>
          </div>
          {local === undefined && (
            <div>
              <dt>{t(lang, 'ui.report.captured')}</dt>
              <dd>{new Date(report.capturedAt).toLocaleString(lang)}</dd>
            </div>
          )}
          <div>
            <dt>{t(lang, 'ui.report.total.components')}</dt>
            <dd>{report.nodes.length}</dd>
          </div>
          <div>
            <dt>{t(lang, 'ui.report.section.findings')}</dt>
            <dd>{report.findings.length}</dd>
          </div>
          <div>
            <dt>{t(lang, 'ui.fix.title')}</dt>
            <dd>{report.fixes.length}</dd>
          </div>
          {(['applied', 'pending', 'held'] as const).map((key) => {
            const count = byFixStatus.get(key)?.length ?? 0;
            return (
              count > 0 && (
                <div key={key}>
                  <dt>{t(lang, `ui.report.fix.${key}`)}</dt>
                  <dd>{count}</dd>
                </div>
              )
            );
          })}
        </dl>
      </header>
      <aside className="report-sidebar">
        {actions}
        <nav className="report-card" aria-label={t(lang, 'ui.report.toc')}>
          <h2>{t(lang, 'ui.report.toc')}</h2>
          <ol>
            {sections.map(({ id }) => (
              <li key={id}>
                <button type="button" data-testid={`report-toc-${id}`} onClick={() => jump(id)}>
                  {t(lang, `ui.report.section.${id}`)}
                </button>
              </li>
            ))}
          </ol>
        </nav>
      </aside>
      <article className="report-body">
        <div className="report-mode" role="group" aria-label={t(lang, 'ui.report.mode')}>
          {(['full', 'short'] as const).map((m) => (
            <button
              key={m}
              className="btn sm"
              type="button"
              aria-pressed={mode === m}
              data-testid={`report-mode-${m}`}
              onClick={() => setMode(m)}
            >
              {t(lang, `ui.report.mode.${m}`)}
            </button>
          ))}
        </div>
        {sections.map(({ id, content, short }) => (
          <details key={id} className="report-card" open={short && id !== 'location'}>
            <summary
              ref={(el) => {
                const details = el?.parentElement;
                const heading = el?.querySelector('h2');
                if (details instanceof HTMLDetailsElement && heading)
                  headings.current.set(id, { details, title: heading });
                else headings.current.delete(id);
              }}
            >
              <h2 tabIndex={-1} data-testid={`report-section-${id}`}>
                {t(lang, `ui.report.section.${id}`)}
              </h2>
            </summary>
            <div className="report-section">{content}</div>
          </details>
        ))}
      </article>
    </div>
  );
}

export function ReportPage({
  lang,
  state,
  previewing,
  onPreview,
  onBack,
}: {
  lang: Lang;
  state: AppState;
  previewing: boolean;
  onPreview(open: boolean): void;
  onBack(): void;
}) {
  const [preview, setPreview] = useState<ReportSnapshot | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const previewButton = useRef<HTMLButtonElement>(null);
  const restorePreviewButton = useRef(false);
  const back = useRef<HTMLButtonElement>(null);
  const graph = state.reportAnalysis?.graph.graph;
  const findings = state.reportAnalysis?.findings.findings;
  const fixes = state.fixes?.data?.fixes;
  const tests = state.tests.data?.tests ?? null;
  const testsStatus = state.tests.status;
  const applied = state.appliedFixIds;
  const report = useMemo(
    () =>
      graph === undefined || findings === undefined
        ? null
        : buildReportData({
            graph,
            findings,
            fixes: fixes ?? [],
            tests,
            testsStatus,
            applied: applied ?? new Set(),
            capturedAt: new Date(),
          }),
    [graph, findings, fixes, tests, testsStatus, applied],
  );
  const openPreview = (): void => {
    if (report === null) return;
    const parsed = ReportSnapshotSchema.safeParse({
      ...report.snapshot,
      capturedAt: new Date().toISOString(),
    });
    if (!parsed.success) {
      setPreviewFailed(true);
      return;
    }
    setPreviewFailed(false);
    setPreview(parsed.data);
    onPreview(true);
  };
  useLayoutEffect(() => {
    if (previewing) return;
    if (restorePreviewButton.current) {
      restorePreviewButton.current = false;
      (previewButton.current ?? back.current)?.focus();
    } else if (report === null && document.activeElement === document.body) back.current?.focus();
  }, [previewing, report]);
  const closePreview = (): void => {
    restorePreviewButton.current = true;
    setPreview(null);
    onPreview(false);
  };
  return (
    <main className="report-page">
      <div className="report-wrap">
        <button
          className="btn sm"
          type="button"
          ref={back}
          data-testid={previewing ? 'report-preview-back' : 'report-back'}
          onClick={previewing ? closePreview : onBack}
        >
          {t(lang, previewing ? 'ui.report.previewBack' : 'ui.report.back')}
        </button>
        {previewing && preview !== null ? (
          <ReportView key="preview" report={preview} lang={lang} />
        ) : report === null ? (
          <p role="status">{t(lang, 'ui.report.unavailable')}</p>
        ) : (
          <ReportView
            key="local"
            report={report.snapshot}
            lang={lang}
            local={report.local}
            actions={
              <section className="report-card">
                <h2>{t(lang, 'ui.report.share')}</h2>
                <button
                  className="btn sm"
                  type="button"
                  ref={previewButton}
                  data-testid="report-preview-open"
                  onClick={openPreview}
                >
                  {t(lang, 'ui.report.preview')}
                </button>
                {previewFailed && <p role="status">{t(lang, 'ui.report.previewFailed')}</p>}
              </section>
            }
          />
        )}
      </div>
    </main>
  );
}
