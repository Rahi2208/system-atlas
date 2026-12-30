import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { saveLang, t } from './i18n/index.ts';
import type { Lang } from './i18n/index.ts';
import { buildModel, EMPTY_NODE_INDEX } from './map/model.ts';
import { PANELS_CLOSED, effectivePanels, hasNewChanges } from './state/store.ts';
import type { AppState, Boot, PanelId, Panels, Store } from './state/store.ts';
import { applyTheme, hasChosenTheme, saveTheme } from './theme.ts';
import type { Theme } from './theme.ts';
import { AtlasMap } from './ui/AtlasMap.tsx';
import { EdgeTab } from './ui/EdgeTab.tsx';
import { TWO_PANELS_AT, insetsOf } from './ui/insets.ts';
import { ErrorBox } from './ui/ErrorBox.tsx';
import { progressText } from './ui/Jobs.tsx';
import { NetBar } from './ui/NetBar.tsx';
import { useNewChangesSaid } from './ui/newChanges.ts';
import { ResultPanel } from './ui/ResultPanel.tsx';
import { Safe } from './ui/Safe.tsx';
import { Toast } from './ui/Toast.tsx';
import { TopBar } from './ui/TopBar.tsx';
import { WorkPanel } from './ui/WorkPanel.tsx';
import { ReportPage } from './ui/ReportPage.tsx';
import { reportAvailable } from './state/report.ts';
import { isTerminal } from './state/jobs.ts';

function Screen(props: { id: string; lang: Lang; titleKey: string; bodyKey: string }) {
  return (
    <main className="screen" data-testid={props.id}>
      <h1>{t(props.lang, props.titleKey)}</h1>
      <p>{t(props.lang, props.bodyKey)}</p>
    </main>
  );
}

/** `matchMedia(query).matches`, kept current (false where there is no matchMedia) */
function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const fn = (): void => setOn(mq.matches);
    fn();
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, [query]);
  return on;
}

/** the window width, kept current: the work area is as wide as the window (the one number the room calculation of `ui/insets.ts` works from) */
function useViewportWidth(): number {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const fn = (): void => setW(window.innerWidth);
    fn();
    window.addEventListener('resize', fn);
    return () => window.removeEventListener('resize', fn);
  }, []);
  return w;
}

/** Shortcuts yield to fields where the user can type or change a value. */
function typingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || el.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"]') !== null;
}

const MAP_VIEW_KEY = 'atlas.mapView';
type MapView = 'map' | 'list';

function loadMapView(storage: Storage): MapView {
  try {
    return storage.getItem(MAP_VIEW_KEY) === 'list' ? 'list' : 'map';
  } catch {
    return 'map';
  }
}

type View = 'workspace' | 'report' | 'preview';

function Live(props: { lang: Lang; store: Store; local: Storage; view: View; onView(view: View): void }) {
  const { lang, store, local, view, onView } = props;
  const [mapView, setMapView] = useState(() => loadMapView(local));
  const rememberMapView = (next: MapView): void => {
    setMapView(next);
    try {
      local.setItem(MAP_VIEW_KEY, next);
    } catch {
      // The view remains selected for this page when storage is blocked.
    }
  };
  const state: AppState = useSyncExternalStore(store.subscribe, store.getState);
  // one model for the map and the findings box (it counts what the map had to skip); the node focus handle is the map's, used by "lihat di peta"
  const graph = state.graph.data?.graph ?? null;
  const model = useMemo(() => (graph === null ? null : buildModel(graph)), [graph]);
  const mapNodeIds = model?.byId ?? EMPTY_NODE_INDEX;
  const focusNode = useRef<((id: string) => void) | null>(null);
  const toggleMapTools = useRef<(() => void) | null>(null);
  // 5.1a (6): what is SHOWN. Stored panels can be both open on a window that is too small for two (made smaller after load): then only the one opened last shows.
  const shown = (): Panels => effectivePanels(store.getState().panels ?? PANELS_CLOSED, store.getState().lastPanel, window.innerWidth >= TWO_PANELS_AT);
  const vw = useViewportWidth();
  const panels = effectivePanels(state.panels ?? PANELS_CLOSED, state.lastPanel, vw >= TWO_PANELS_AT);
  const narrow = useMedia('(max-width: 719.98px)');
  const insets = insetsOf(panels, vw);
  const covered = narrow && (panels.work || panels.result); // below 720 px an open panel covers the map: what lies behind it cannot be reached
  // with room for two panels (5.1a) both may be open, otherwise opening one closes the other: the store decides, the page only tells the room
  useLayoutEffect(() => {
    store.setRoom(vw >= TWO_PANELS_AT);
  }, [store, vw]);
  const workTab = useRef<HTMLButtonElement>(null);
  const resultTab = useRef<HTMLButtonElement>(null);
  const workPanel = useRef<HTMLElement>(null);
  const resultPanel = useRef<HTMLElement>(null);
  const workBack = useRef<HTMLButtonElement>(null);
  const resultBack = useRef<HTMLButtonElement>(null);
  const tabs = { work: workTab, result: resultTab };
  const boxes = { work: workPanel, result: resultPanel };
  const backs = { work: workBack, result: resultBack };
  // where the focus goes once the next render has changed the panels: back to the edge tab of a panel that just closed (it had the focus inside)
  // and, on narrow windows (the panel covers the map and hides its own tab), into a panel that just opened by whatever path
  const focusPlan = useRef<{ close: PanelId | null }>({ close: null });
  const prevPanels = useRef(panels);
  const reportReturn = useRef<HTMLElement | null>(null);
  const restoreReportFocus = useRef(false);
  const [reportNotice, setReportNotice] = useState(0);
  const openReport = useCallback((): void => {
    if (!reportAvailable(store.getState())) {
      setReportNotice((n) => n + 1);
      if (resultPanel.current?.contains(document.activeElement) !== true) resultBack.current?.focus();
      return;
    }
    setReportNotice(0);
    reportReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    store.setWorkspaceVisible(false);
    onView('report');
  }, [store, onView]);
  const closeReport = useCallback((): void => {
    restoreReportFocus.current = true;
    store.setWorkspaceVisible(true);
    onView('workspace');
  }, [store, onView]);
  // "lihat di peta": the node gets the focus only once the render has made the map reachable again (below 720 px it is inert while a panel covers it)
  const showAfter = useRef<string | null>(null);
  const [, bump] = useState(0);
  const closePanel = useCallback(
    (id: PanelId): void => {
      const el = boxes[id].current;
      if (el !== null && el.contains(document.activeElement)) focusPlan.current.close = id;
      store.closePanel(id);
    },
    [store],
  );
  const openPanel = useCallback(
    (id: PanelId): void => {
      store.openPanel(id);
    },
    [store],
  );
  const togglePanel = (id: PanelId): void => (panels[id] ? closePanel(id) : openPanel(id));
  useLayoutEffect(() => {
    if (view !== 'workspace') return;
    if (restoreReportFocus.current) {
      restoreReportFocus.current = false;
      const target = reportReturn.current;
      reportReturn.current = null;
      target?.focus();
      if (target === null || target === document.body || document.activeElement !== target) {
        const selected = resultPanel.current?.querySelector<HTMLElement>('[role=tab][aria-selected=true]');
        (panels.result ? selected ?? resultBack.current : resultTab.current)?.focus();
      }
    }
    const plan = focusPlan.current;
    if (plan.close !== null && !panels[plan.close]) {
      const id = plan.close;
      plan.close = null;
      const now = document.activeElement;
      if (now === null || now === document.body || boxes[id].current?.contains(now) === true) tabs[id].current?.focus();
    }
    if (showAfter.current !== null && !covered) {
      const id = showAfter.current;
      showAfter.current = null;
      focusNode.current?.(id);
    }
    const prev = prevPanels.current;
    prevPanels.current = panels;
    for (const id of ['work', 'result'] as const) {
      const other: PanelId = id === 'work' ? 'result' : 'work';
      // a panel closed by the other one opening (no room for two) while the focus was inside it: the focus must not be lost in a hidden panel
      if (prev[id] && !panels[id] && boxes[id].current?.contains(document.activeElement) === true) (narrow && panels[other] ? backs[other] : tabs[id]).current?.focus();
      // narrow: a panel that just opened, by the edge tab, a key or a finding, takes the focus (its own edge tab is hidden behind it)
      else if (narrow && !prev[id] && panels[id] && boxes[id].current?.contains(document.activeElement) !== true) backs[id].current?.focus();
    }
  });
  // Panel and map shortcuts yield to the focused field and the Apply dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== '[' && e.key !== ']' && e.key !== 'Escape' && e.key !== '/') return;
      if (typingTarget(e.target) || document.querySelector('[data-testid=apply-dialog]') !== null) return;
      if (view !== 'workspace') {
        if (e.key === '[') {
          e.preventDefault();
          closeReport();
        }
        return;
      }
      if (e.key === '/') {
        if (e.repeat || toggleMapTools.current === null) return;
        e.preventDefault();
        toggleMapTools.current();
        return;
      }
      if (e.key === 'Escape') {
        const inside = (['work', 'result'] as const).find((id) => shown()[id] && boxes[id].current?.contains(document.activeElement) === true);
        if (inside === undefined) return;
        e.preventDefault();
        closePanel(inside);
        return;
      }
      e.preventDefault();
      const id: PanelId = e.key === '[' ? 'work' : 'result';
      if (!shown()[id]) openPanel(id);
      else if (id === 'work') closePanel(id);
      else if (!e.repeat) openReport();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [store, view, closePanel, openPanel, openReport, closeReport]);
  const changesSaid = useNewChangesSaid(state, lang); // 5.1b: says a new attempt arrived; changes no panel, tab or focus
  const fresh = hasNewChanges(state);
  // the one room calculation (`ui/insets.ts`), asked by the map when `fit` and `reveal` run; the CSS variables below give the same numbers to the bar and the card
  const getInsets = useCallback((): { left: number; right: number } => insetsOf(shown(), window.innerWidth), [store]);
  const job = state.job;
  const jobRunning = job !== null && !isTerminal(job.status);
  const workShowing = view === 'workspace' && panels.work;
  const showOnMap = useCallback((_f: unknown, nodeId: string): void => {
    setMapView('map');
    store.selectNode(nodeId);
    if (narrow) closePanel('result'); // a panel that covers the map would hide what was asked for
    showAfter.current = nodeId;
    bump((n) => n + 1);
  }, [store, narrow, closePanel]);
  if (state.phase === 'ended') return <Screen id="screen-ended" lang={lang} titleKey="ui.screen.ended.title" bodyKey="ui.screen.ended.body" />;
  // "Tampilkan di peta" of a recorded flow (5.3): the same selection the map's flow picker makes (A-1); below 720 px the panel would cover what was asked for, so it closes
  // 5.3b: opening a flow row only selects its flow (`selectFlow`, the picker's own action); the button selects the same way and, on a narrow window, also closes the panel
  const selectFlowOnMap = (flowId: string): void => store.selectFlow(flowId);
  const showFlowOnMap = (flowId: string): void => {
    setMapView('map');
    selectFlowOnMap(flowId);
    if (narrow) closePanel('result');
  };
  return (
    <>
      {view === 'workspace' && state.phase === 'ready' && state.session === null && state.notice !== null && (
        <div className="notice">
          <ErrorBox lang={lang} code={state.notice.code} args={state.notice.args} />
        </div>
      )}
      <main
        className="work"
        hidden={view !== 'workspace'}
        inert={view !== 'workspace'}
        aria-label={t(lang, 'ui.page.main')}
        data-work={panels.work ? 'open' : 'closed'}
        data-result={panels.result ? 'open' : 'closed'}
        style={{ '--il': `${insets.left}px`, '--ir': `${insets.right}px` } as CSSProperties}
      >
        <EdgeTab ref={workTab} lang={lang} side="work" open={panels.work} busy={jobRunning} inert={covered} onToggle={() => togglePanel('work')} />
        <AtlasMap lang={lang} state={state} store={store} model={model} local={props.local} focusNode={focusNode} getInsets={getInsets} insets={insets} viewportWidth={vw} inert={covered} workspaceVisible={view === 'workspace'} mapView={mapView} onChangeView={rememberMapView} toggleTools={toggleMapTools} />
        <EdgeTab ref={resultTab} lang={lang} side="result" open={panels.result} fresh={fresh && !panels.result} inert={covered} onToggle={() => togglePanel('result')} />
        <WorkPanel ref={workPanel} backRef={workBack} lang={lang} state={state} store={store} open={panels.work} onClose={() => closePanel('work')} />
        <ResultPanel
          ref={resultPanel}
          backRef={resultBack}
          lang={lang}
          state={state}
          store={store}
          open={panels.result}
          onClose={() => closePanel('result')}
          onOpenReport={reportAvailable(state) ? openReport : undefined}
          onOpenWork={() => openPanel('work')}
          onSelectFlow={selectFlowOnMap}
          onShowFlow={showFlowOnMap}
          mapNodeIds={mapNodeIds}
          skipped={model === null ? null : model.skipped}
          onShowOnMap={showOnMap}
        />
      </main>
      {view !== 'workspace' && <ReportPage lang={lang} state={state} previewing={view === 'preview'} onPreview={(open) => onView(open ? 'preview' : 'report')} onBack={closeReport} />}
      <p className="sr" role="status" data-testid="report-status">
        {reportNotice > 0 && <span key={reportNotice}>{t(lang, 'ui.report.unavailable')}</span>}
      </p>
      {/* the one live region of a running job while the Work panel is closed (the panel's own line is live only while it is open) */}
      <p className="sr" role="status" aria-live={workShowing ? 'off' : 'polite'} data-testid="job-live">
        {!workShowing && job !== null && <Safe text={progressText(lang, job)} />}
      </p>
      <p className="sr" role="status" data-testid="layout-status">
        {changesSaid}
      </p>
      {view === 'workspace' && <Toast lang={lang} notice={state.notice} onDismiss={store.dismissNotice} />}
    </>
  );
}

export function App(props: { boot: Boot; local: Storage; initialLang: Lang; initialTheme: Theme }) {
  const [view, setView] = useState<View>('workspace');
  const [lang, setLang] = useState<Lang>(props.initialLang);
  const [theme, setTheme] = useState<Theme>(props.initialTheme);
  const { boot } = props;
  const store = boot.kind === 'ready' ? boot.store : null;
  const subscribe = useCallback((fn: () => void) => store?.subscribe(fn) ?? (() => undefined), [store]);
  const project = useSyncExternalStore(subscribe, () => store?.getState().session?.project.name ?? null);
  const conn = useSyncExternalStore(subscribe, () => store?.getState().conn ?? null);
  const connProblem = useSyncExternalStore(subscribe, () => store?.getState().connProblem ?? null);
  const ended = useSyncExternalStore(subscribe, () => store?.getState().phase === 'ended');

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  // E115: with no choice of the user, the theme follows the system setting while the page is open (a change of `prefers-color-scheme`)
  const chosen = useRef(hasChosenTheme(props.local));
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => {
      if (!chosen.current) setTheme(mq.matches ? 'dark' : 'light');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return (
    <div className="app">
      <TopBar
        lang={lang}
        onLang={(l) => {
          setLang(l);
          saveLang(props.local, l);
        }}
        theme={theme}
        onTheme={() => {
          const next: Theme = theme === 'dark' ? 'light' : 'dark';
          chosen.current = true;
          setTheme(next);
          saveTheme(props.local, next);
        }}
        project={view === 'preview' ? null : project}
        connection={conn !== null && !ended ? <NetBar lang={lang} conn={conn} problem={connProblem} /> : null}
      />
      {boot.kind === 'unsupported' && <Screen id="screen-unsupported" lang={lang} titleKey="ui.screen.unsupported.title" bodyKey="ui.screen.unsupported.body" />}
      {boot.kind === 'noToken' && <Screen id="screen-no-token" lang={lang} titleKey="ui.screen.noToken.title" bodyKey="ui.screen.noToken.body" />}
      {boot.kind === 'ready' && <Live lang={lang} store={boot.store} local={props.local} view={view} onView={setView} />}
    </div>
  );
}
