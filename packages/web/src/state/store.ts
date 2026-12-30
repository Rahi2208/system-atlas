import type { Finding } from '@system-atlas/schema';
import { ApiError, createApi } from '../api/client.ts';
import type { Api } from '../api/client.ts';
import { openEvents, streamingSupported } from '../api/sse.ts';
import type { ConnState, EventsHandle, EventsOptions, SseEvent } from '../api/sse.ts';
import { clearToken, takeToken } from '../api/token.ts';
import { findingLabels } from '../api/schema.ts';
import type { PairedFindingsResponse, ApplyResponse, FindingsResponse, FixesResponse, GraphResponse, IgnoreRequest, JobKind, JobStatus, RecordingResponse, SessionResponse, TestsResponse } from '../api/schema.ts';
import { canStart, isTerminal, refetchFor } from './jobs.ts';
import type { Refetch } from './jobs.ts';

export interface CodeArgs {
  code: string;
  args: (string | number)[];
}
/** `idle` = nothing yet / nothing to show (also a 404 `not.ready` of recording and tests); `loading` = the server said `not.ready` (409) or the request is in flight */
export interface Slot<T> {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data: T | null;
  error: CodeArgs | null;
}
export interface JobView {
  id: string;
  kind: JobKind;
  status: JobStatus;
  step: string | null;
  error: CodeArgs | null;
}
export interface AppState {
  /** `starting` until the first `session()` answer; `ended` after a 401 (E102) */
  phase: 'starting' | 'ready' | 'ended';
  conn: ConnState;
  /** `sse.full` when the 429 was seen (E104), else null */
  connProblem: string | null;
  session: SessionResponse | null;
  graph: Slot<GraphResponse>;
  findings: Slot<FindingsResponse>;
  /** Last complete analysis pair published to the report. */
  reportAnalysis?: { graph: GraphResponse; findings: FindingsResponse } | null;
  recording: Slot<RecordingResponse>;
  tests: Slot<TestsResponse>;
  /** the job the UI knows about: from `session.jobs.running`, from SSE `job` events, or from our own `startJob` */
  job: JobView | null;
  /** a start/cancel request is in flight */
  busy: boolean;
  /** a calm message (code + args): job.busy, job.finished, trust.required, ignore.* ... */
  notice: CodeArgs | null;
  /**
   * the map (M4.3b): the selected node id, the selected flow id, the orientation choice, and the finding the list should focus next.
   * Optional in the TYPE only (the store always sets them): `test/jobs.test.ts` builds a whole AppState by hand and may not be edited.
   */
  selectedNode?: string | null;
  selectedFlow?: string | null;
  orientation?: OrientationChoice;
  focusFinding?: string | Finding | null;
  /**
   * M4.4b: the attempts of this session (the whole answer of the server, newest first), the attempt being applied, the last successful Apply
   * and the last Apply error (shown inside the open dialog). Optional in the TYPE only, like the map fields.
   */
  fixes?: Slot<FixesResponse>;
  applyBusy?: string | null;
  applyResult?: AppliedBranch | null;
  appliedFixIds?: ReadonlySet<string>;
  applyError?: { attemptId: string; code: string; args: (string | number)[] } | null;
  /**
   * M4.3c (u21): which side panels are open and which tab of the result panel is shown. UI state only: never sent to the server, never stored.
   * Optional in the TYPE only, like the fields above.
   */
  panels?: Panels;
  /** 5.1a (6): the panel that was opened last; with no room for two, only this one is SHOWN when both are stored open (see `effectivePanels`) */
  lastPanel?: PanelId | null;
  resultTab?: ResultTab;
  /**
   * 5.1b: the ids of the fix attempts the user has already seen, in memory only. null until the first successful answer of the attempts request; that answer fills it
   * (what exists at load / reload is "seen"). From then on an id is added when the Changes tab is active in the Results panel that is SHOWN (see `markSeen`).
   * The origin of an attempt (this page, another tab, the CLI) is not asked and not guessed.
   */
  seenFixes?: ReadonlySet<string> | null;
}
export type PanelId = 'work' | 'result';
export type Panels = Readonly<Record<PanelId, boolean>>;
export type ResultTab = 'findings' | 'tests' | 'changes';
export const RESULT_TABS: readonly ResultTab[] = ['findings', 'tests', 'changes'];
export const PANELS_CLOSED: Panels = { work: false, result: false };
/**
 * 5.1a (6): the panels that are SHOWN. With room for two (>= 1200 px) they are the stored ones. Without room, when both are stored open (a window made smaller after load),
 * only the one opened last is shown; the stored state is not changed, so a window made wide again shows both. Panel, edge tab, insets and inert all take this.
 */
export function effectivePanels(panels: Panels, last: PanelId | null | undefined, room: boolean): Panels {
  if (room || !(panels.work && panels.result)) return panels;
  return last === 'work' ? { work: true, result: false } : { work: false, result: true };
}
/** A-2: a wide window (>= 1280 px) opens the result panel, anything narrower starts with both closed. A size change after load never calls this. */
export function defaultPanels(matches: (query: string) => boolean): Panels {
  return matches('(min-width: 1280px)') ? { work: false, result: true } : PANELS_CLOSED;
}
/** 5.1b: the attempts of the current list that have not been seen yet (none while the first answer has not come) */
export function newFixIds(state: Pick<AppState, 'fixes' | 'seenFixes'>): string[] {
  const seen = state.seenFixes ?? null;
  if (seen === null) return [];
  return (state.fixes?.data?.fixes ?? []).map((a) => a.id).filter((id) => !seen.has(id));
}
/** 5.1b: there is an attempt that was not seen yet: the Changes tab (and the Results edge tab when Results is not shown) carry the "new" dot */
export function hasNewChanges(state: Pick<AppState, 'fixes' | 'seenFixes'>): boolean {
  return newFixIds(state).length > 0;
}
/** the "Perubahan" tab has something to show: fix attempts, or the error of loading them (the same rule as `FixCards`) */
export function hasChanges(state: Pick<AppState, 'fixes'>): boolean {
  const slot = state.fixes;
  if (slot === undefined) return false;
  return (slot.data?.fixes.length ?? 0) > 0 || (slot.status === 'error' && slot.error !== null);
}
export interface AppliedBranch {
  attemptId: string;
  branch: ApplyResponse['branch'];
  commit: string;
  identity: ApplyResponse['identity'];
}
export type OrientationChoice = 'auto' | 'horizontal' | 'vertical';
const ORIENTATIONS: readonly string[] = ['auto', 'horizontal', 'vertical'];
const ORIENTATION_KEY = 'atlas.orientation';
/** the remembered orientation (a non-secret convenience): `auto` when nothing valid is stored or the storage is blocked */
export function loadOrientation(storage: Storage): OrientationChoice {
  try {
    const v = storage.getItem(ORIENTATION_KEY);
    if (v === 'horizontal' || v === 'vertical') return v;
  } catch {
    /* a blocked storage: the choice only lasts for this page */
  }
  return 'auto';
}
export function saveOrientation(storage: Storage, o: OrientationChoice): void {
  try {
    storage.setItem(ORIENTATION_KEY, o);
  } catch {
    /* a blocked storage */
  }
}

export interface Store {
  getState(): AppState;
  subscribe(fn: () => void): () => void;
  start(): void;
  stop(): void;
  startJob(kind: JobKind): Promise<void>;
  cancelJob(): Promise<void>;
  ignore(req: IgnoreRequest): Promise<void>;
  unignore(req: IgnoreRequest): Promise<void>;
  /** M4.4b: start a fix job for a finding (all candidates in order, or only `candidateId`). A refused call sends nothing. */
  fix(findingId: string, candidateId?: 'guard-status' | 'drop-json'): Promise<void>;
  /** M4.4b: Apply one verified attempt. The outcome is `applyResult` or `applyError`, never a notice. */
  apply(attemptId: string): Promise<void>;
  clearApply(): void;
  dismissNotice(): void;
  /** the map: an id that is not in the loaded graph (or flows) is ignored; null clears */
  selectNode(id: string | null): void;
  selectFlow(id: string | null): void;
  setOrientation(o: string): void;
  focusFinding(finding: string | Finding | null): void;
  /**
   * u21 (5.1a): open / close / flip one side panel. With room for two (the work area is >= 1200 px, see `setRoom`) both may be open; without it opening
   * a panel closes the other one. ONE rule for every path (edge tab, `[` `]`, a finding that asks for the panel).
   */
  openPanel(id: PanelId): void;
  closePanel(id: PanelId): void;
  togglePanel(id: PanelId): void;
  /** whether the work area has room for two panels at once (>= 1200 px). The page tells it at load and when the window changes; open panels stay as they are. */
  setRoom(both: boolean): void;
  setWorkspaceVisible(visible: boolean): void;
  /** u21: pick a result tab. `changes` is refused while there is nothing to show there. */
  selectResultTab(tab: ResultTab): void;
}

/** what the store hands to `openEvents` (the token and `fetch` are the factory's business) */
export type EventHandlers = Pick<EventsOptions, 'onEvent' | 'onState' | 'onProblem'>;
export interface StoreDeps {
  api: Api & { pairedFindings?(): Promise<PairedFindingsResponse> };
  /** opens the SSE stream; called once by `start()`, its handle is closed by `stop()` and on a 401 */
  events: (handlers: EventHandlers) => EventsHandle;
  clearToken(): void;
  /** the panels at load (A-2); both closed when missing */
  initialPanels?: Panels;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const RETRY_MS = [1000, 2000, 4000, 8000, 15000] as const;
const idle = { status: 'idle', data: null, error: null } as const;
const loadingSlot = { status: 'loading', data: null, error: null } as const;

function asCode(e: unknown): CodeArgs {
  if (e instanceof ApiError) return { code: e.code, args: e.args };
  return { code: 'server.error', args: [] };
}
const is401 = (e: unknown): boolean => e instanceof ApiError && e.status === 401;
const isNetwork = (e: unknown): boolean => e instanceof ApiError && e.code === 'network.down';

export function createStore(deps: StoreDeps): Store {
  const setTimer = (fn: () => void, ms: number): unknown => (deps.setTimer ? deps.setTimer(fn, ms) : globalThis.setTimeout(fn, ms));
  const clearTimer = (h: unknown): void => {
    if (deps.clearTimer) deps.clearTimer(h);
    else globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  };

  let state: AppState = {
    phase: 'starting',
    conn: 'connecting',
    connProblem: null,
    session: null,
    graph: loadingSlot,
    findings: loadingSlot,
    reportAnalysis: null,
    recording: idle,
    tests: idle,
    job: null,
    busy: false,
    notice: null,
    selectedNode: null,
    selectedFlow: null,
    orientation: 'auto',
    focusFinding: null,
    fixes: idle,
    applyBusy: null,
    applyResult: null,
    applyError: null,
    panels: deps.initialPanels ?? PANELS_CLOSED,
    resultTab: 'findings',
    lastPanel: (deps.initialPanels ?? PANELS_CLOSED).result ? 'result' : (deps.initialPanels ?? PANELS_CLOSED).work ? 'work' : null,
    seenFixes: null,
  };
  let workspaceVisible = true;
  let roomForTwo = true; // set by the page (`setRoom`); a bare store (tests) has room
  const listeners = new Set<() => void>();
  let events: EventsHandle | null = null;
  let dead = false; // `stop()` or a 401: every late answer is dropped
  let retryTimer: unknown;
  let retryIdx = 0;
  let everLive = false;
  let droppedSinceLive = false;
  let recordingAsked = false; // the map asks for the recording after the first graph if nothing has asked for it yet
  const seq: Record<Refetch, number> = { session: 0, graph: 0, findings: 0, recording: 0, tests: 0, fixes: 0 };
  let reportRefresh = 0;
  let startupAnalysis: { refresh: number; needsCatchUp: Promise<boolean> } | undefined;
  const inFlightIgnore = new Set<string>();
  // 5.1b (1): "seen at load" is the answer to the FIRST request for the fix attempts of the page (the load request), even when that answer is dropped from the slot because a newer request answered first.
  let fixesLoadAsked = false;
  let fixesLoadFailed = false; // then the first successful answer after it is the basis

  /**
   * 5.1b: an attempt is "seen" when the Changes tab is the active tab of the Results panel that is SHOWN (the same `effectivePanels` the page uses).
   * ONE rule for every way of getting there (tab click, arrows, opening the panel, a resize that makes Results the shown one, an attempt arriving while the user is looking).
   */
  function markSeen(s: AppState): AppState {
    const seen = s.seenFixes ?? null;
    if (!workspaceVisible || seen === null || s.resultTab !== 'changes' || !effectivePanels(s.panels ?? PANELS_CLOSED, s.lastPanel, roomForTwo).result) return s;
    const fresh = newFixIds(s);
    return fresh.length === 0 ? s : { ...s, seenFixes: new Set([...seen, ...fresh]) };
  }
  function set(patch: Partial<AppState>): void {
    if (dead) return;
    state = markSeen({ ...state, ...patch });
    for (const l of [...listeners]) l();
  }
  function markVisibleChangesSeen(): void {
    const marked = markSeen(state);
    if (marked !== state) set({ seenFixes: marked.seenFixes ?? null });
  }
  function shutdown(): void {
    dead = true;
    if (retryTimer !== undefined) clearTimer(retryTimer);
    retryTimer = undefined;
    const h = events;
    events = null;
    h?.close();
  }
  /** E102: the token is dead. Once. */
  function endSession(): void {
    if (dead) return;
    const s = { ...state, phase: 'ended' as const };
    deps.clearToken();
    shutdown();
    state = s;
    for (const l of [...listeners]) l();
  }
  /** returns true when the error was a 401 (and the session is over) */
  function guard401(e: unknown): boolean {
    if (!is401(e)) return false;
    endSession();
    return true;
  }

  const jobFromInfo = (j: { id: string; kind: JobKind; status: JobStatus; step: string | null; error?: CodeArgs | undefined }): JobView => ({
    id: j.id,
    kind: j.kind,
    status: j.status,
    step: j.step,
    error: j.error ? { code: j.error.code, args: [...j.error.args] } : null,
  });

  async function loadSession(adoptEnded = false): Promise<boolean> {
    const n = ++seq.session;
    const jobAtRequest = state.job;
    try {
      const s = await deps.api.session();
      if (dead || n !== seq.session) return true;
      const running = s.jobs.running;
      const patch: Partial<AppState> = { session: s, phase: 'ready' };
      // Keep job updates received while this session request was in flight.
      if (state.job === jobAtRequest) {
        if (running) patch.job = jobFromInfo(running);
        else if (adoptEnded && jobAtRequest !== null && !isTerminal(jobAtRequest.status)) patch.job = null;
      }
      set(patch);
      return true;
    } catch (e) {
      if (guard401(e) || dead) return false;
      if (n !== seq.session) return false;
      if (isNetwork(e) && state.phase === 'starting') throw e;
      set({ phase: 'ready', notice: asCode(e) });
      return false;
    }
  }

  function reportFindingsPatch(findings: FindingsResponse): Partial<AppState> {
    const pair = state.reportAnalysis;
    return pair != null && findings.analysisRevision !== undefined && findings.analysisRevision === pair.graph.analysisRevision
      ? { reportAnalysis: { graph: pair.graph, findings } }
      : {};
  }

  async function loadSlot<K extends 'graph' | 'findings' | 'recording' | 'tests' | 'fixes', T extends NonNullable<NonNullable<AppState[K]>['data']>>(
    key: K,
    fetcher: () => Promise<T>,
    updateReport = false,
  ): Promise<T | null | undefined> {
    const n = ++seq[key];
    if (key === 'recording') recordingAsked = true;
    const isFixesLoad = key === 'fixes' && !fixesLoadAsked;
    if (isFixesLoad) fixesLoadAsked = true;
    // u22 (5.2): the Test tab has a loading state, so the slot says `loading` while its request is in flight (only when there is nothing to show yet: a result on screen stays)
    if (key === 'tests' && state.tests.data === null && state.tests.status !== 'loading') set({ tests: loadingSlot });
    // u23 (5.3): the same for the recording, which has a loading line in "Alur yang direkam" (nothing on screen yet -> `loading` while the request is in flight)
    if (key === 'recording' && state.recording.data === null && state.recording.status !== 'loading') set({ recording: loadingSlot });
    try {
      const data = await fetcher();
      if (dead) return;
      // 5.1b (1): the basis of "seen" is chosen HERE, once, for every successful fixes answer, whether it is written to the slot or dropped as an old answer
      // (the choice does not depend on the slot order). The load answer is the basis; if the load request failed, the first successful answer after it.
      // While the load answer is still pending, no other answer makes the basis.
      const basis = key === 'fixes' && state.seenFixes == null && (isFixesLoad || fixesLoadFailed) ? new Set((data as FixesResponse).fixes.map((x) => x.id)) : null;
      if (n !== seq[key]) {
        // an older answer never replaces a newer one (5.1b (6)): it can neither overwrite the list nor make a dot.
        // The only thing it may still do: be the basis of "seen" (the newer attempt, absent from it, gets its dot)
        if (basis) set({ seenFixes: basis });
        // The paired report refresh still needs its own response even if a newer
        // findings-only request took over the workspace slot.
        return data;
      }
      const patch: Partial<AppState> = { [key]: { status: 'ready', data, error: null } } as Partial<AppState>;
      if (key === 'graph') {
        // E141/E142: a selection that is not in the new graph is cleared in the same update
        const g = (data as GraphResponse).graph;
        if (state.selectedNode !== null && !g.nodes.some((x) => x.id === state.selectedNode)) patch.selectedNode = null;
        if (state.selectedFlow !== null && !g.flows.some((x) => x.id === state.selectedFlow)) patch.selectedFlow = null;
      }
      // u21: the tab of the fix cards goes away with its cards; the user lands back on the findings in the same update
      if (key === 'fixes' && state.resultTab === 'changes' && !hasChanges({ fixes: patch.fixes as AppState['fixes'] })) patch.resultTab = 'findings';
      if (basis) patch.seenFixes = basis;
      const startRecordingLoad = key === 'graph' && !recordingAsked;
      if (startRecordingLoad) {
        recordingAsked = true;
        // The first graph starts the recording request, so publish the two slot changes together.
        if (state.recording.data === null) patch.recording = loadingSlot;
      }
      set(updateReport && key === 'findings' ? { ...patch, ...reportFindingsPatch(data as FindingsResponse) } : patch);
      if (startRecordingLoad) void loadSlot('recording', () => deps.api.recording());
      return data;
    } catch (e) {
      if (guard401(e) || dead) return;
      if (isFixesLoad) fixesLoadFailed = true;
      if (n !== seq[key]) return;
      const c = asCode(e);
      const analysisWaiting = c.code === 'not.ready' && (key === 'graph' || key === 'findings');
      let slot: Slot<never>;
      if (analysisWaiting) slot = loadingSlot;
      else if ((key === 'recording' || key === 'tests') && (c.code === 'not.ready' || c.code === 'not.found')) slot = idle;
      else slot = { status: 'error', data: null, error: c };
      const lost: Partial<AppState> = key === 'fixes' && state.resultTab === 'changes' && !hasChanges({ fixes: slot as AppState['fixes'] }) ? { resultTab: 'findings' } : {};
      set({ [key]: slot, ...lost } as Partial<AppState>);
      // A 409 can be one half of a read that straddled the first publication.
      if (analysisWaiting && e instanceof ApiError && e.status === 409) return null;
    }
  }

  /** Returns whether startup still needs a catch-up when the stream goes live. */
  async function refreshReportAnalysis(): Promise<boolean> {
    const refresh = ++reportRefresh;
    // Retry once if an analysis was published between the two server reads.
    for (let attempt = 0; attempt < 2; attempt++) {
      const previousFindings = state.findings.data;
      const graphRequest = loadSlot('graph', () => deps.api.graph());
      const [graph, findings] = await Promise.all([
        graphRequest,
        loadSlot('findings', async () => {
          const response = await (deps.api.pairedFindings?.() ?? deps.api.findings());
          if (!('graphLabels' in response)) return response;
          const graph = await graphRequest;
          if (graph?.analysisRevision !== response.analysisRevision) return deps.api.findings();
          const { apiVersion, analysisRevision, diagnostics, findings } = response;
          const labels = findingLabels(graph.graph, findings);
          // Match the full response, whose Zod records omit this key during serialization.
          Reflect.deleteProperty(labels.nodes, '__proto__');
          Reflect.deleteProperty(labels.flows, '__proto__');
          return { apiVersion, analysisRevision, diagnostics, findings, ...labels };
        }),
      ]);
      if (dead || refresh !== reportRefresh) return false;
      if ((graph === null && findings?.analysisRevision !== undefined) || (findings === null && graph?.analysisRevision !== undefined)) continue;
      if (!graph || !findings) return true;
      if (graph.analysisRevision === undefined || findings.analysisRevision === undefined) return false;
      if (graph.analysisRevision !== findings.analysisRevision) continue;
      // A standalone findings update may have reached the workspace while the graph was pending.
      const latest = state.findings.data;
      set({
        reportAnalysis: {
          graph,
          findings: latest !== previousFindings && latest?.analysisRevision === graph.analysisRevision ? latest : findings,
        },
      });
      return false;
    }
    return true;
  }

  function refetch(what: readonly Refetch[], adoptEnded = false): Promise<unknown> {
    const a = deps.api;
    const jobs: Promise<unknown>[] = [];
    const refreshAnalysis = what.includes('graph');
    for (const w of what) {
      if (w === 'session') jobs.push(loadSession(adoptEnded).catch(() => false));
      else if (w === 'graph') jobs.push(refreshReportAnalysis());
      else if (w === 'findings') {
        if (!refreshAnalysis) jobs.push(loadSlot('findings', () => a.findings(), true));
      }
      else if (w === 'recording') jobs.push(loadSlot('recording', () => a.recording()));
      else if (w === 'fixes') jobs.push(loadSlot('fixes', () => a.fixes()));
      else jobs.push(loadSlot('tests', () => a.tests()));
    }
    return Promise.all(jobs);
  }

  async function boot(): Promise<void> {
    const liveAtRequest = everLive;
    try {
      const ok = await loadSession();
      if (dead) return;
      if (!ok && state.session === null) return; // the notice is shown; nothing else can be asked without a session
    } catch {
      // the server is down at start-up: try again by ourselves, 1 s, 2 s, 4 s ... at most 15 s, quietly
      if (dead) return;
      const wait = RETRY_MS[Math.min(retryIdx++, RETRY_MS.length - 1)]!;
      retryTimer = setTimer(() => {
        retryTimer = undefined;
        void boot();
      }, wait);
      return;
    }
    // First live can arrive before the session response, when there is no
    // startup analysis for onState to wait on yet.
    if (!liveAtRequest && state.conn === 'live' && state.job !== null && !isTerminal(state.job.status)) {
      void refetch(['session'], true);
    }
    // 5.2a: tests are asked once at load too (a reload or another tab must show a result the server already has); in parallel, they do not depend on the graph
    const needsCatchUp = refreshReportAnalysis();
    startupAnalysis = { refresh: reportRefresh, needsCatchUp };
    await Promise.all([needsCatchUp, refetch(['fixes', 'tests'])]);
  }

  function onEvent(e: SseEvent): void {
    if (dead || e.event !== 'job') return;
    const d = e.data;
    const prev = state.job;
    const keepError = prev !== null && prev.id === d.jobId && d.status === 'failed' ? prev.error : null;
    set({ job: { id: d.jobId, kind: d.kind, status: d.status, step: d.step, error: keepError } });
    if (!isTerminal(d.status)) return;
    const reload = refetchFor(d.kind);
    const graph = state.graph.data;
    // Record can publish the first graph when the initial analysis failed or was cancelled.
    if (d.kind === 'record' && state.reportAnalysis == null && (graph === null || graph.analysisRevision !== undefined)) reload.push('graph');
    void refetch(reload);
    if (d.status === 'failed') {
      void deps.api
        .job(d.jobId)
        .then((info) => {
          if (dead || state.job === null || state.job.id !== d.jobId) return;
          set({ job: { ...state.job, error: info.error ? { code: info.error.code, args: [...info.error.args] } : null } });
        })
        .catch((err: unknown) => void guard401(err));
    }
  }
  function onState(s: ConnState): void {
    if (dead) return;
    if (s === 'live') {
      const reload = everLive && droppedSinceLive;
      const startup = everLive ? undefined : startupAnalysis;
      const startupJob = state.job;
      everLive = true;
      droppedSinceLive = false;
      set({ conn: s, connProblem: null });
      if (reload) void refetch(['session', 'graph', 'findings'], true);
      if (startup !== undefined) {
        // A job may have completed before the stream registered us. Let the
        // bootstrap reads finish first to avoid requesting a valid pair twice.
        void startup.needsCatchUp.then((needed) => {
          if (dead || state.conn !== 'live' || startup.refresh !== reportRefresh) return;
          if (needed && state.reportAnalysis == null) {
            void refetch(['session', 'graph', 'findings'], true);
          } else if (startupJob !== null && state.job === startupJob && !isTerminal(startupJob.status)) {
            void refetch(['session'], true);
          }
        });
      }
      return;
    }
    if (s === 'down' && everLive) droppedSinceLive = true;
    if (state.conn !== s) set({ conn: s });
  }
  function onProblem(p: { code: string; status: number }): void {
    if (p.code === 'auth.required') endSession();
    else if (p.code === 'sse.full') set({ connProblem: 'sse.full' });
  }

  async function action(fn: () => Promise<void>, reload: readonly Refetch[] = []): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (guard401(e) || dead) return;
      const c = asCode(e);
      set({ notice: c });
      const adoptEnded = c.code === 'job.finished';
      if (adoptEnded || c.code === 'trust.required' || c.code === 'job.busy' || reload.length > 0) {
        void refetch(['session'], adoptEnded);
      }
    }
  }

  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    start() {
      if (events !== null || dead) return;
      events = deps.events({ onEvent, onState, onProblem });
      void boot();
    },
    stop() {
      shutdown();
    },
    async startJob(kind) {
      if (dead || !canStart(state, kind).ok) return;
      set({ busy: true, notice: null });
      try {
        await action(async () => {
          const { jobId } = await deps.api.startJob(kind);
          if (dead) return;
          if (state.job?.id !== jobId) set({ job: { id: jobId, kind, status: 'queued', step: null, error: null } });
        });
      } finally {
        set({ busy: false });
      }
    },
    async cancelJob() {
      const job = state.job;
      if (dead || state.busy || job === null || isTerminal(job.status)) return;
      set({ busy: true, notice: null });
      try {
        await action(async () => {
          await deps.api.cancel(job.id);
        }, ['session']);
      } finally {
        set({ busy: false });
      }
    },
    async ignore(req) {
      await ignoreOrUndo(req, (r) => deps.api.ignore(r));
    },
    async unignore(req) {
      await ignoreOrUndo(req, (r) => deps.api.unignore(r));
    },
    async fix(findingId, candidateId) {
      if (dead || !canStart(state, 'fix').ok) return;
      set({ busy: true, notice: null });
      try {
        await action(async () => {
          const { jobId } = await deps.api.fix({ findingId, ...(candidateId === undefined ? {} : { candidateId }) });
          if (dead) return;
          if (state.job?.id !== jobId) set({ job: { id: jobId, kind: 'fix', status: 'queued', step: null, error: null } });
        });
      } finally {
        set({ busy: false });
      }
    },
    async apply(attemptId) {
      if (dead || state.phase !== 'ready' || state.session === null || !state.session.trust.granted) return;
      if ((state.applyBusy ?? null) !== null || state.busy) return;
      if (state.job !== null && !isTerminal(state.job.status)) return;
      set({ applyBusy: attemptId, applyError: null });
      try {
        const r = await deps.api.apply({ attemptId });
        set({
          applyBusy: null,
          applyResult: { attemptId, branch: r.branch, commit: r.commit, identity: r.identity },
          appliedFixIds: new Set([...(state.appliedFixIds ?? []), attemptId]),
        });
      } catch (e) {
        if (guard401(e) || dead) return;
        set({ applyBusy: null, applyError: { attemptId, ...asCode(e) } });
      }
    },
    clearApply() {
      if ((state.applyResult ?? null) !== null || (state.applyError ?? null) !== null) set({ applyResult: null, applyError: null });
    },
    dismissNotice() {
      if (state.notice !== null) set({ notice: null });
    },
    selectNode(id) {
      if (id === state.selectedNode) return;
      if (id !== null && !(state.graph.data?.graph.nodes.some((x) => x.id === id) ?? false)) return;
      set({ selectedNode: id });
    },
    selectFlow(id) {
      if (id === state.selectedFlow) return;
      if (id !== null && !(state.graph.data?.graph.flows.some((x) => x.id === id) ?? false)) return;
      set({ selectedFlow: id });
    },
    setOrientation(o) {
      if (!ORIENTATIONS.includes(o) || o === state.orientation) return;
      set({ orientation: o as OrientationChoice });
    },
    focusFinding(finding) {
      if (finding === state.focusFinding) return;
      // a finding asked for by a node badge or the node panel must be where it can be seen: the Results panel, on the Findings tab (u21)
      if (finding === null) set({ focusFinding: null });
      else set({ focusFinding: finding, panels: opened('result'), lastPanel: 'result', resultTab: 'findings' });
    },
    openPanel,
    closePanel,
    togglePanel(id) {
      if (effectivePanels(state.panels ?? PANELS_CLOSED, state.lastPanel, roomForTwo)[id]) closePanel(id); // a panel that is stored open but not shown is opened, not closed
      else openPanel(id);
    },
    setRoom(both) {
      if (both === roomForTwo) return;
      roomForTwo = both;
      markVisibleChangesSeen();
    },
    setWorkspaceVisible(visible) {
      if (visible === workspaceVisible) return;
      workspaceVisible = visible;
      if (visible) markVisibleChangesSeen();
    },
    selectResultTab(tab) {
      if (!RESULT_TABS.includes(tab) || tab === (state.resultTab ?? 'findings')) return;
      if (tab === 'changes' && !hasChanges(state)) return;
      set({ resultTab: tab });
    },
  };

  /** the panels after `id` is opened: the other one stays only when there is room for two (5.1a) */
  function opened(id: PanelId): Panels {
    const other: PanelId = id === 'work' ? 'result' : 'work';
    const cur = state.panels ?? PANELS_CLOSED;
    return { ...cur, [id]: true, ...(roomForTwo ? {} : { [other]: false }) } as Panels;
  }
  function openPanel(id: PanelId): void {
    const cur = state.panels ?? PANELS_CLOSED;
    const next = opened(id);
    if (next.work !== cur.work || next.result !== cur.result || state.lastPanel !== id) set({ panels: next, lastPanel: id });
  }
  function closePanel(id: PanelId): void {
    const cur = state.panels ?? PANELS_CLOSED;
    if (!cur[id]) return;
    // 5.1a (6): without room for two, closing the panel that is SHOWN means "back to the map": a stored-open panel hidden behind it is closed too (a user action, not a resize)
    const shownOne = effectivePanels(cur, state.lastPanel, roomForTwo)[id];
    set({ panels: shownOne && !roomForTwo ? PANELS_CLOSED : { ...cur, [id]: false } });
  }

  async function ignoreOrUndo(req: IgnoreRequest, send: (r: IgnoreRequest) => Promise<FindingsResponse>): Promise<void> {
    const key = `${req.rule}\u0000${req.file}\u0000${req.line ?? ''}`;
    if (dead || inFlightIgnore.has(key)) return;
    inFlightIgnore.add(key);
    if (state.notice !== null) set({ notice: null });
    try {
      await action(async () => {
        const data = await send(req);
        if (dead) return;
        // A completed mutation supersedes earlier GETs, including compact replies still waiting for graph labels.
        seq.findings++;
        set({ findings: { status: 'ready', data, error: null }, ...reportFindingsPatch(data) });
      });
    } finally {
      inFlightIgnore.delete(key);
    }
  }
}

export type Boot = { kind: 'unsupported' } | { kind: 'noToken' } | { kind: 'ready'; token: string; store: Store };

/** Start-up decision. Makes NO request (the caller starts the store). Unsupported browser first, then the token (E100/E101/E118). */
export function bootstrap(env: {
  loc: Location;
  hist: History;
  session: Storage;
  fetch?: typeof fetch;
  stream?: { fetch?: unknown; ReadableStream?: unknown; TextDecoder?: unknown };
  /** the panels at load (A-2), from `defaultPanels(matchMedia)`; both closed when missing */
  panels?: Panels;
}): Boot {
  if (!streamingSupported(env.stream)) return { kind: 'unsupported' };
  const token = takeToken(env.loc, env.hist, env.session);
  if (token === null) return { kind: 'noToken' };
  const f = env.fetch === undefined ? {} : { fetch: env.fetch };
  const api = createApi({ token, ...f });
  const store = createStore({
    api,
    events: (handlers) => openEvents({ token, ...f, ...handlers }),
    clearToken: () => clearToken(env.session),
    ...(env.panels === undefined ? {} : { initialPanels: env.panels }),
  });
  return { kind: 'ready', token, store };
}
