// M4.3c u23 (spec 5.3 + 5.3a): everything "Alur yang direkam" shows, worked out from one `RuntimeRecording` (A-0: no server or schema change).
// Pure functions: no DOM, no store. Text from the project (labels, node ids, messages) stays plain strings; the component puts them on screen through `Safe`.
import type { RecordingResponse } from '../api/schema.ts';

export type Recording = RecordingResponse['recording'];
export type RecordedFlow = Recording['flows'][number];
export type RecordedAction = Recording['actions'][number];

/** `ok` only with >= 1 step, every step ok and no client error; `bad` = an error step or a client error; `neutral` = nothing was recorded (no step, no error): never green (5.3a (1)) */
export type FlowStatus = 'ok' | 'bad' | 'neutral';
export function flowStatus(flow: RecordedFlow): FlowStatus {
  if (flow.clientErrors.length > 0) return 'bad';
  let steps = 0;
  for (const s of flow.steps) {
    if (s.status !== 'ok') return 'bad';
    steps++;
  }
  return steps > 0 ? 'ok' : 'neutral';
}

/** the sum of the `durationMs` of the steps (the steps run one after the other in a flow) */
export function totalMs(flow: RecordedFlow): number {
  let sum = 0;
  for (const s of flow.steps) sum += s.durationMs;
  return sum;
}

/** `yes` = the flow is in the graph (the button works); `noFlow` = the recorder linked no graph flow to this action; `notInGraph` = it names a flow the graph (as loaded now) does not have */
export type MapAvailability = 'yes' | 'noFlow' | 'notInGraph';
export interface FlowRow {
  /** the position of the flow in `recording.flows` (a stable key) */
  index: number;
  actionId: string;
  /** the label of the action, or the action id when the action is not in `actions` */
  label: string;
  kind: RecordedAction['kind'] | null;
  status: FlowStatus;
  totalMs: number;
  stepCount: number;
  flow: RecordedFlow;
  map: MapAvailability;
  /** the graph flow id to select, only when `map` is `yes` */
  mapFlowId: string | null;
}

/**
 * One row per flow: the order of `actions` first (an action with no flow gets no row; a repeated action id counts once), then the flows whose `actionId` is not in
 * `actions` in their own order, labelled with the action id (5.3a (2): never dropped). `graphFlowIds` = the ids of `graph.flows`, or null while the graph is not loaded.
 */
export function flowRows(rec: Recording, graphFlowIds: ReadonlySet<string> | null): FlowRow[] {
  const byAction = new Map<string, number[]>();
  rec.flows.forEach((f, i) => {
    const l = byAction.get(f.actionId);
    if (l === undefined) byAction.set(f.actionId, [i]);
    else l.push(i);
  });
  const rows: FlowRow[] = [];
  const row = (i: number, label: string, kind: RecordedAction['kind'] | null): FlowRow => {
    const flow = rec.flows[i]!;
    const inGraph = flow.flowId !== null && graphFlowIds !== null && graphFlowIds.has(flow.flowId);
    return {
      index: i,
      actionId: flow.actionId,
      label,
      kind,
      status: flowStatus(flow),
      totalMs: totalMs(flow),
      stepCount: flow.steps.length,
      flow,
      map: inGraph ? 'yes' : flow.flowId === null ? 'noFlow' : 'notInGraph',
      mapFlowId: inGraph ? flow.flowId : null,
    };
  };
  const done = new Set<string>();
  for (const a of rec.actions) {
    if (done.has(a.id)) continue;
    done.add(a.id);
    for (const i of byAction.get(a.id) ?? []) rows.push(row(i, a.label, a.kind));
  }
  rec.flows.forEach((f, i) => {
    if (!done.has(f.actionId)) rows.push(row(i, f.actionId, null));
  });
  return rows;
}

/** "Aksi berhasil" = flows that are ok / flows (5.3a (1)); null = there is no recording (the card shows a dash); 0 flows = 0 / 0 */
export function actionsRatio(rec: Recording | null): { ok: number; of: number } | null {
  if (rec === null) return null;
  let ok = 0;
  for (const f of rec.flows) if (flowStatus(f) === 'ok') ok++;
  return { ok, of: rec.flows.length };
}

export type RecHonestKey = 'isolation' | 'network' | 'guard' | 'sandbox' | 'truncated';
export interface RecHonestLabel {
  key: RecHonestKey;
  args: (string | number)[];
}
/** the one line of plain facts (5.3): what the recording was NOT protected by, and where it was cut */
export function recHonestLabels(rec: Recording): RecHonestLabel[] {
  const out: RecHonestLabel[] = [
    { key: 'isolation', args: [] },
    { key: 'network', args: [] },
    { key: 'guard', args: rec.guardNotCovered.length > 0 ? [rec.guardNotCovered.length] : [] },
  ];
  if (!rec.browserSandbox) out.push({ key: 'sandbox', args: [] });
  if (rec.truncated) out.push({ key: 'truncated', args: [] });
  return out;
}

export interface FlowsView {
  rows: FlowRow[];
  honest: RecHonestLabel[];
}
export function viewOf(rec: Recording, graphFlowIds: ReadonlySet<string> | null): FlowsView {
  return { rows: flowRows(rec, graphFlowIds), honest: recHonestLabels(rec) };
}
