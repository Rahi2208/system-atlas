import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { describe, t } from '../i18n/index.ts';
import type { Lang } from '../i18n/index.ts';
import type { AppState, Store } from '../state/store.ts';
import { canStart } from '../state/jobs.ts';
import { Empty, Loading } from './Empty.tsx';
import { ErrorBox } from './ErrorBox.tsx';
import { cardLabels, findingActions, renderFindingItem } from './FindingItem.tsx';
import { Safe } from './Safe.tsx';

type Finding = NonNullable<AppState['findings']['data']>['findings'][number];

function sameFinding(a: Finding, b: Finding): boolean {
  return a.id === b.id && a.nodeId === b.nodeId && a.rule === b.rule && a.file === b.file && a.line === b.line;
}

function cardFor(list: HTMLUListElement | null, group: readonly Finding[], target: string | Finding): HTMLElement | null {
  if (!list) return null;
  let index = typeof target === 'string' ? group.findIndex((f) => f.id === target) : group.indexOf(target);
  // A refresh may replace the finding object between the click and focus.
  if (index < 0 && typeof target !== 'string') index = group.findIndex((f) => sameFinding(f, target));
  if (index < 0) return null;
  const card = list.children.item(index);
  return card instanceof HTMLElement ? card : null;
}

/** the focus plan made at the click: the finding that is about to move, which finding next to it keeps the focus, and what to tell */
interface Plan {
  readonly moved: Finding;
  readonly toIgnored: boolean;
  readonly keep: Finding | null;
}

/** the findings area: loading (E107), the analysis error (E108), the list, the empty state (E109), the collapsed ignored group (E111), the notes box */
export function FindingList(props: {
  lang: Lang;
  state: AppState;
  store: Store;
  /** ids of the nodes that are on the map, the "lihat di peta" action, and the map's own counts for the notes box (M4.3b) */
  mapNodeIds: Pick<ReadonlySet<string>, 'has'>;
  onShowOnMap(f: Finding, nodeId: string): void;
  skipped: { edges: number; duplicateNodes: number } | null;
}) {
  const { lang, state, store, mapNodeIds, onShowOnMap } = props;
  const { graph, findings } = state;
  const data = findings.data;
  const listId = useId();
  const root = useRef<HTMLElement>(null);
  const plan = useRef<Plan | null>(null);
  const [said, setSaid] = useState('');
  // Resolve focus only on demand. Each list has one direct child per finding.
  const activeList = useRef<HTMLUListElement>(null);
  const ignoredList = useRef<HTMLUListElement>(null);
  const startable = canStart(state, 'fix');
  const fixOff = startable.ok ? null : startable.reason === 'trust.required' ? 'trust' : 'busy';
  const { active, ignored } = useMemo(() => ({
    active: data?.findings.filter((f) => !f.ignored) ?? [],
    ignored: data?.findings.filter((f) => f.ignored) ?? [],
  }), [data]);
  const want = state.focusFinding ?? null;
  useEffect(() => {
    if (want === null) return;
    const card = cardFor(activeList.current, active, want) ?? cardFor(ignoredList.current, ignored, want);
    card?.focus();
    store.focusFinding(null);
  }, [want, active, ignored, store]);
  // everything the analysis said on the side, in one box
  const notes = [...(graph.data?.diagnostics ?? []), ...(data?.diagnostics ?? [])];
  const skipped = props.skipped !== null && props.skipped.edges + props.skipped.duplicateNodes > 0 ? props.skipped : null;
  const items = useMemo(() => {
    if (data === null) return { active: [], ignored: [] };
    const labels = cardLabels(lang);
    const targetFor = (f: Finding) => mapNodeIds.has(f.nodeId) ? f.nodeId : mapNodeIds.has(f.routeNodeId) ? f.routeNodeId : null;
    const renderGroup = (group: Finding[], isIgnored: boolean) => {
      if (group.length === 0) return [];
      // Direct children follow the group's order, even when IDs are duplicated.
      const rowAction = (run: (f: Finding, index: number) => void): React.MouseEventHandler<HTMLButtonElement> =>
        ({ currentTarget }) => {
          const card = currentTarget.parentElement;
          const list = isIgnored ? ignoredList.current : activeList.current;
          if (!list || card?.parentElement !== list) return;
          const index = Array.prototype.indexOf.call(list.children, card) as number;
          const finding = group[index];
          if (finding) run(finding, index);
        };
      const actions = findingActions(lang, isIgnored, rowAction((f) => {
        const target = targetFor(f);
        if (target !== null) onShowOnMap(f, target);
      }), rowAction((f, index) => {
        plan.current = { moved: f, toIgnored: !isIgnored, keep: group[index + 1] ?? group[index - 1] ?? null };
        const req = { rule: f.rule, file: f.file, line: f.line };
        if (isIgnored) void store.unignore(req);
        else void store.ignore(req);
      }));
      return group.map((f, index) => renderFindingItem({
        labels, actions, hasMapTarget: targetFor(f) !== null,
        key: `${f.id}#${index}`, lang, finding: f, nodes: data.nodes, flows: data.flows,
        store, fixOff, fixId: `${listId}-${isIgnored ? 'ignored' : 'active'}-${index}`,
      }));
    };
    return { active: renderGroup(active, false), ignored: renderGroup(ignored, true) };
  }, [active, data, fixOff, ignored, lang, listId, mapNodeIds, onShowOnMap, store]);
  useLayoutEffect(() => {
    const p = plan.current;
    if (p === null || data === null) return;
    const moved = data.findings.find((x) => sameFinding(x, p.moved));
    if (moved === undefined || moved.ignored !== p.toIgnored) return; // the answer did not come yet, or it was refused: nothing moved
    plan.current = null;
    const el = root.current;
    if (el === null) return;
    let target: HTMLElement | null = null;
    if (p.keep !== null) {
      const neighbor = p.toIgnored
        ? cardFor(activeList.current, active, p.keep)
        : cardFor(ignoredList.current, ignored, p.keep);
      target = neighbor?.querySelector<HTMLElement>('button:enabled') ?? null;
    }
    target ??= p.toIgnored ? el.querySelector<HTMLElement>('[data-testid=ignored-group] > summary') : activeList.current?.querySelector<HTMLElement>('button:enabled') ?? null;
    target ??= el.querySelector<HTMLElement>('h2');
    target?.focus();
    setSaid(t(lang, p.toIgnored ? 'ui.finding.movedIgnored' : 'ui.finding.movedBack'));
  }, [active, data, ignored, lang]);
  return (
    <section ref={root} className="stack" aria-label={t(lang, 'ui.findings.title')}>
      <div className="fhead">
        <h2 tabIndex={-1}>{t(lang, 'ui.findings.title')}</h2>
        {data && <span className="mu small">{t(lang, 'ui.findings.count', [active.length])}</span>}
      </div>
      {graph.status === 'error' && graph.error !== null && <ErrorBox lang={lang} code={graph.error.code} args={graph.error.args} />}
      {findings.status === 'error' && findings.error !== null && <ErrorBox lang={lang} code={findings.error.code} args={findings.error.args} />}
      {findings.status === 'loading' && graph.status !== 'error' && <Loading lang={lang} />}
      {data && active.length === 0 && <Empty lang={lang} />}
      {data && active.length > 0 && (
        <ul ref={activeList} className="flist" data-testid="findings-list">
          {items.active}
        </ul>
      )}
      {data && ignored.length > 0 && (
        <details className="group" data-testid="ignored-group">
          <summary>{t(lang, 'ui.findings.ignoredGroup', [ignored.length])}</summary>
          <ul ref={ignoredList} className="flist">
            {items.ignored}
          </ul>
        </details>
      )}
      <p className="sr" role="status" data-testid="finding-said">
        {said}
      </p>
      {(notes.length > 0 || skipped !== null) && (
        <details className="notes" data-testid="notes-box">
          <summary>{t(lang, 'ui.notes')}</summary>
          <ul>
            {skipped !== null && (
              <li data-testid="map-skipped">{t(lang, 'map.skipped', [skipped.edges, skipped.duplicateNodes])}</li>
            )}
            {notes.map((d, i) => (
              <li key={i}>
                <span className="sev" data-s={d.severity}>
                  {t(lang, `ui.sev.${d.severity}`)}
                </span>
                <Safe text={describe(lang, 'code', d.code, d.args)} />
                {d.file !== undefined && (
                  <span className="mono mu">
                    {' '}
                    <Safe text={d.line !== undefined ? `${d.file}:${d.line}` : d.file} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
