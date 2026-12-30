// M4.3c u23 (spec 5.3 + 5.3a): the pure functions behind "Alur yang direkam", on hand-made `RuntimeRecording` objects.
// The verdict of a flow and the "Aksi berhasil" number must not depend on the ORDER of the data, so most cases also run on the reversed data.
import { describe, expect, it } from 'vitest';
import type { RuntimeRecording } from '@system-atlas/schema';
import { actionsRatio, flowRows, flowStatus, recHonestLabels, totalMs, viewOf } from '../src/state/flowsView.ts';

type Flow = RuntimeRecording['flows'][number];
type Step = Flow['steps'][number];
type Action = RuntimeRecording['actions'][number];

const step = (over: Partial<Step> = {}): Step => ({ from: 'a', to: 'b', label: 'GET /x', durationMs: 5, status: 'ok', link: 'trace', ...over });
const flow = (actionId: string, steps: Step[], over: Partial<Flow> = {}): Flow => ({ actionId, flowId: null, steps, clientErrors: [], ...over });
const action = (id: string, label = `label ${id}`, kind: Action['kind'] = 'click'): Action => ({ id, kind, label, selector: id === 'a0' ? '' : `role=button[name="${label}"] >> nth=0` });
function rec(actions: Action[], flows: Flow[], over: Partial<RuntimeRecording> = {}): RuntimeRecording {
  return {
    schemaVersion: 1 as unknown as RuntimeRecording['schemaVersion'],
    isolation: 'none',
    cpuEnforced: false,
    memoryEnforced: false,
    networkBlocked: 'best-effort',
    guard: 'best-effort',
    guardNotCovered: [],
    pageApisRemoved: [],
    workerApisRemoved: [],
    browserSandbox: true,
    actions,
    flows,
    health: [],
    truncated: false,
    diagnostics: [],
    ...over,
  };
}
const err = (message = 'boom'): Flow['clientErrors'][number] => ({ message });

describe('flowStatus (5.3a (1)): ok only with >= 1 step, every step ok and no client error', () => {
  it('ok', () => expect(flowStatus(flow('a1', [step(), step()]))).toBe('ok'));
  it('no step and no client error = neutral, not ok', () => expect(flowStatus(flow('a1', []))).toBe('neutral'));
  it('an error step = bad, wherever it is', () => {
    const steps = [step(), step({ status: 'error', httpStatus: 500 }), step()];
    expect(flowStatus(flow('a1', steps))).toBe('bad');
    expect(flowStatus(flow('a1', [...steps].reverse()))).toBe('bad');
  });
  it('a client error = bad, with ok steps and with no steps', () => {
    expect(flowStatus(flow('a1', [step()], { clientErrors: [err()] }))).toBe('bad');
    expect(flowStatus(flow('a1', [], { clientErrors: [err()] }))).toBe('bad');
  });
  it('does not depend on the order of the steps (every permutation of 3)', () => {
    const steps = [step(), step({ status: 'error' }), step({ label: 'x' })];
    const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const p of perms) expect(flowStatus(flow('a1', p.map((i) => steps[i]!)))).toBe('bad');
    const oks = [step(), step({ label: 'y' }), step({ label: 'z' })];
    for (const p of perms) expect(flowStatus(flow('a1', p.map((i) => oks[i]!)))).toBe('ok');
  });
  it('an `http` error code on an ok step does not change the verdict (only `status` counts)', () => expect(flowStatus(flow('a1', [step({ httpStatus: 404 })]))).toBe('ok'));
});

describe('totalMs: the sum of the steps', () => {
  it('adds durationMs', () => expect(totalMs(flow('a1', [step({ durationMs: 10 }), step({ durationMs: 7.5 }), step({ durationMs: 0 })]))).toBe(17.5));
  it('0 for no steps', () => expect(totalMs(flow('a1', []))).toBe(0));
  it('100k steps stay a plain sum', () => expect(totalMs(flow('a1', Array.from({ length: 100_000 }, () => step({ durationMs: 1 }))))).toBe(100_000));
});

describe('flowRows (5.3 + 5.3a (2)): the order of `actions`, an unknown action id still shown at the end', () => {
  const actions = [action('a1', 'Add'), action('a2', 'Delete', 'submit'), action('a3', 'Open', 'navigate')];
  it('one row per flow, in the order of the actions, not of the flows', () => {
    const r = rec(actions, [flow('a3', [step()]), flow('a1', [step()]), flow('a2', [step()])]);
    expect(flowRows(r, null).map((x) => [x.actionId, x.label, x.kind])).toEqual([['a1', 'Add', 'click'], ['a2', 'Delete', 'submit'], ['a3', 'Open', 'navigate']]);
  });
  it('an action with no flow gets no row', () => {
    expect(flowRows(rec(actions, [flow('a2', [step()])]), null).map((x) => x.actionId)).toEqual(['a2']);
  });
  it('a flow whose actionId is not in `actions` stays, after the others, labelled with its actionId and with no kind', () => {
    const r = rec(actions, [flow('zz', [step()]), flow('a2', [step()]), flow('yy', [])]);
    const rows = flowRows(r, null);
    expect(rows.map((x) => x.actionId)).toEqual(['a2', 'zz', 'yy']);
    expect(rows.map((x) => x.label)).toEqual(['Delete', 'zz', 'yy']);
    expect(rows.map((x) => x.kind)).toEqual(['submit', null, null]);
  });
  it('two flows of one action are both shown; a repeated action id does not repeat its flows', () => {
    const r = rec([action('a1', 'Add'), action('a1', 'Add again')], [flow('a1', [step()]), flow('a1', [step({ status: 'error' })])]);
    expect(flowRows(r, null).map((x) => [x.label, x.status])).toEqual([['Add', 'ok'], ['Add', 'bad']]);
  });
  it('every flow is a row once, whatever the mix (no flow lost)', () => {
    const flows = [flow('q', []), flow('a3', []), flow('a1', []), flow('w', []), flow('a1', [])];
    expect(flowRows(rec(actions, flows), null)).toHaveLength(5);
  });
  it('status and total ms per row', () => {
    const r = rec(actions, [flow('a1', [step({ durationMs: 4 }), step({ durationMs: 13 })]), flow('a2', []), flow('a3', [step({ status: 'error', durationMs: 2 })])]);
    expect(flowRows(r, null).map((x) => [x.status, x.totalMs, x.stepCount])).toEqual([['ok', 17, 2], ['neutral', 0, 0], ['bad', 2, 1]]);
  });
  it('the map button: only a flowId that is in the graph; a null id and an unknown id say why, and an unknown graph never lies', () => {
    const r = rec(actions, [flow('a1', [step()], { flowId: 'request:GET /a' }), flow('a2', [step()], { flowId: null }), flow('a3', [step()], { flowId: 'request:GONE' })]);
    const rows = flowRows(r, new Set(['request:GET /a']));
    expect(rows.map((x) => [x.map, x.mapFlowId])).toEqual([['yes', 'request:GET /a'], ['noFlow', null], ['notInGraph', null]]);
    // the graph is not loaded: nothing can be shown on the map
    expect(flowRows(r, null).map((x) => x.map)).toEqual(['notInGraph', 'noFlow', 'notInGraph']);
    expect(flowRows(r, null).every((x) => x.mapFlowId === null)).toBe(true);
  });
  it('a flowId that only exists on Object.prototype is not "in the graph"', () => {
    const r = rec([action('a1')], [flow('a1', [step()], { flowId: 'constructor' })]);
    expect(flowRows(r, new Set(['x']))[0]!.map).toBe('notInGraph');
  });
  it('0 flows = 0 rows', () => expect(flowRows(rec(actions, []), null)).toEqual([]));
});

describe('actionsRatio (5.3a (1)): ok rows / rows', () => {
  const actions = [action('a1'), action('a2'), action('a3')];
  it('no recording = null (the card shows a dash)', () => expect(actionsRatio(null)).toBeNull());
  it('a recording with 0 flows = 0 / 0', () => expect(actionsRatio(rec(actions, []))).toEqual({ ok: 0, of: 0 }));
  it('a mix, the same in either order', () => {
    const flows = [flow('a1', [step()]), flow('a2', [step({ status: 'error' })]), flow('a3', [])];
    expect(actionsRatio(rec(actions, flows))).toEqual({ ok: 1, of: 3 });
    expect(actionsRatio(rec([...actions].reverse(), [...flows].reverse()))).toEqual({ ok: 1, of: 3 });
  });
  it('flows without steps are in the divisor and never in the numerator', () => expect(actionsRatio(rec(actions, [flow('a1', []), flow('a2', [])]))).toEqual({ ok: 0, of: 2 }));
  it('an orphan flow counts too', () => expect(actionsRatio(rec(actions, [flow('a1', [step()]), flow('zz', [step()])]))).toEqual({ ok: 2, of: 2 }));
  it('a client error takes a flow out of the numerator', () => expect(actionsRatio(rec(actions, [flow('a1', [step()], { clientErrors: [err()] }), flow('a2', [step()])]))).toEqual({ ok: 1, of: 2 }));
});

describe('recHonestLabels (5.3): what the recording was NOT protected by', () => {
  const keys = (r: RuntimeRecording): string[] => recHonestLabels(r).map((l) => l.key);
  it('always: no isolation, network blocking and guard are best-effort', () => expect(keys(rec([], []))).toEqual(['isolation', 'network', 'guard']));
  it('guardNotCovered > 0 adds its count to the guard label', () => {
    const l = recHonestLabels(rec([], [], { guardNotCovered: ['WebSocket', 'EventSource'] })).find((x) => x.key === 'guard')!;
    expect(l.args).toEqual([2]);
    expect(recHonestLabels(rec([], [])).find((x) => x.key === 'guard')!.args).toEqual([]);
  });
  it('browserSandbox false = "browser sandbox off"', () => expect(keys(rec([], [], { browserSandbox: false }))).toEqual(['isolation', 'network', 'guard', 'sandbox']));
  it('truncated = "recording cut short"', () => expect(keys(rec([], [], { truncated: true }))).toEqual(['isolation', 'network', 'guard', 'truncated']));
  it('every label together', () => expect(keys(rec([], [], { browserSandbox: false, truncated: true, guardNotCovered: ['x'] }))).toEqual(['isolation', 'network', 'guard', 'sandbox', 'truncated']));
});

describe('viewOf', () => {
  it('rows and honest labels from one recording (the "Aksi berhasil" number comes from `actionsRatio` only, tested above)', () => {
    const v = viewOf(rec([action('a1'), action('a2')], [flow('a2', [step()], { flowId: 'f' }), flow('a1', [])]), new Set(['f']));
    expect(v.rows.map((x) => x.actionId)).toEqual(['a1', 'a2']);
    expect(Object.keys(v).sort()).toEqual(['honest', 'rows']);
    expect(v.honest.map((x) => x.key)).toEqual(['isolation', 'network', 'guard']);
  });
  it('100k steps in one flow: one pass, fast enough to be no part of the budget', () => {
    const steps = Array.from({ length: 100_000 }, (_, i) => step({ label: `s${i}`, durationMs: 1 }));
    const t0 = performance.now();
    const v = viewOf(rec([action('a1')], [flow('a1', steps)]), null);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(v.rows[0]!.totalMs).toBe(100_000);
    expect(v.rows[0]!.status).toBe('ok');
  });
});
