/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3c u21: the panel state of the store (spec 4 and 5.1): openPanel / closePanel / togglePanel / selectResultTab, the A-2 default at load,
// the Changes tab that needs something to show, a finding that asks for the panel, and the "new" mark of 5.1b (no auto-switch).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.ts';
import type { Api } from '../src/api/client.ts';
import { PANELS_CLOSED, bootstrap, createStore, defaultPanels, hasChanges, hasNewChanges, newFixIds } from '../src/state/store.ts';
import type { EventHandlers, Panels, Store } from '../src/state/store.ts';
import { FakeClock, FakeHistory, FakeStorage, WEB, asHistory, fakeFetch, fakeLoc, finding, findingsResponse, flush, goldenGraphResponse, newToken, session } from './helpers.ts';
import { attempt, fixesResponse } from './fix-helpers.ts';

const notReady = (status: number): ApiError => new ApiError('not.ready', [], status);
interface H {
  store: Store;
  api: Record<string, ReturnType<typeof vi.fn>>;
  state(): any;
  /** a terminal `fix` job event (the store refetches the attempts) */
  fixEnded(jobId?: string, status?: 'done' | 'cancelled'): void;
}
function harness(over: Record<string, (...a: any[]) => any> = {}, initialPanels?: Panels): H {
  const clock = new FakeClock();
  const api: Record<string, ReturnType<typeof vi.fn>> = {
    session: vi.fn(async () => session()),
    graph: vi.fn(async () => goldenGraphResponse()),
    findings: vi.fn(async () => findingsResponse([finding(1, { source: 'rec' })])),
    recording: vi.fn(async () => {
      throw notReady(404);
    }),
    tests: vi.fn(async () => {
      throw notReady(404);
    }),
    fixes: vi.fn(async () => fixesResponse([])),
  };
  for (const [k, f] of Object.entries(over)) api[k] = vi.fn(f);
  let handlers: EventHandlers | undefined;
  const store = createStore({
    api: api as unknown as Api,
    events: (h: EventHandlers) => {
      handlers = h;
      return { close() {}, stats: () => ({ ignored: 0 }) };
    },
    clearToken: () => undefined,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...(initialPanels === undefined ? {} : { initialPanels }),
  });
  return {
    store,
    api,
    state: () => store.getState() as any,
    fixEnded: (jobId = 'j-fix', status = 'done') => handlers!.onEvent({ event: 'job', data: { jobId, kind: 'fix', status, step: null } }),
  };
}
async function started(over: Record<string, (...a: any[]) => any> = {}): Promise<H> {
  const h = harness(over);
  h.store.start();
  await flush();
  return h;
}

describe('defaults at load (A-2)', () => {
  it('a store with no panels given starts with both closed and the Findings tab', () => {
    const h = harness();
    expect(h.state().panels).toEqual({ work: false, result: false });
    expect(h.state().resultTab).toBe('findings');
  });
  it('defaultPanels: >= 1280 px opens the Results panel only; narrower opens none', () => {
    expect(defaultPanels((q) => q === '(min-width: 1280px)')).toEqual({ work: false, result: true });
    expect(defaultPanels(() => false)).toEqual(PANELS_CLOSED);
  });
  it('the given initial panels are used as they are', () => {
    expect(harness({}, { work: false, result: true }).state().panels).toEqual({ work: false, result: true });
  });
  it('bootstrap passes the panels on to the store', () => {
    const f = fakeFetch(() => new Response('{}', { status: 500 }));
    const b = bootstrap({ loc: fakeLoc(`#t=${newToken()}`), hist: asHistory(new FakeHistory()), session: new FakeStorage(), fetch: f.fetch, panels: { work: false, result: true } });
    expect(b.kind).toBe('ready');
    if (b.kind === 'ready') expect((b.store.getState() as any).panels).toEqual({ work: false, result: true });
  });
});

describe('open / close / toggle', () => {
  it('open and close change one panel; the same call twice notifies once', () => {
    const h = harness();
    const seen = vi.fn();
    h.store.subscribe(seen);
    h.store.openPanel('work');
    h.store.openPanel('work');
    expect(h.state().panels).toEqual({ work: true, result: false });
    expect(seen).toHaveBeenCalledTimes(1);
    h.store.closePanel('result'); // already closed: nothing
    expect(seen).toHaveBeenCalledTimes(1);
    h.store.closePanel('work');
    expect(h.state().panels).toEqual({ work: false, result: false });
  });
  it('toggle flips the panel and leaves the other alone', () => {
    const h = harness();
    h.store.togglePanel('result');
    h.store.togglePanel('work');
    expect(h.state().panels).toEqual({ work: true, result: true });
    h.store.togglePanel('work');
    expect(h.state().panels).toEqual({ work: false, result: true });
  });
  it('R3-1 (5.1a): with room for two (area >= 1200 px) both can be open; without it ONE action makes opening a panel close the other', () => {
    const h = harness({}, { work: true, result: false });
    h.store.setRoom(true);
    h.store.openPanel('result');
    expect(h.state().panels).toEqual({ work: true, result: true });
    h.store.setRoom(false); // a resize after load changes nothing by itself
    expect(h.state().panels).toEqual({ work: true, result: true });
    h.store.closePanel('result');
    h.store.openPanel('result'); // the next opening: the last one opened wins
    expect(h.state().panels).toEqual({ work: false, result: true });
    h.store.togglePanel('work');
    expect(h.state().panels).toEqual({ work: true, result: false });
  });
  it('R3-1: with two panels left open by a resize, the next open closes the other even for a panel that is already open', () => {
    const h = harness({}, { work: true, result: true });
    h.store.setRoom(false);
    h.store.openPanel('work');
    expect(h.state().panels).toEqual({ work: true, result: false });
  });
  it('R3-1: focusFinding (badge / node card) obeys the same rule', () => {
    const h = harness({}, { work: true, result: false });
    h.store.setRoom(false);
    h.store.focusFinding('f1');
    expect(h.state().panels).toEqual({ work: false, result: true });
    const w = harness({}, { work: true, result: false });
    w.store.setRoom(true);
    w.store.focusFinding('f1');
    expect(w.state().panels).toEqual({ work: true, result: true });
  });
  it('destructured actions still work (no `this`)', () => {
    const h = harness();
    const { openPanel, togglePanel, closePanel } = h.store;
    openPanel('work');
    togglePanel('result');
    closePanel('work');
    expect(h.state().panels).toEqual({ work: false, result: true });
  });
});

describe('the result tab', () => {
  it('findings and tests can always be picked; an unknown tab is ignored', async () => {
    const h = await started();
    h.store.selectResultTab('tests');
    expect(h.state().resultTab).toBe('tests');
    h.store.selectResultTab('nope' as any);
    expect(h.state().resultTab).toBe('tests');
    h.store.selectResultTab('findings');
    expect(h.state().resultTab).toBe('findings');
  });
  it('changes is refused while there are no fix attempts, accepted when there are', async () => {
    const none = await started();
    none.store.selectResultTab('changes');
    expect(none.state().resultTab).toBe('findings');
    expect(hasChanges(none.state())).toBe(false);
    const some = await started({ fixes: async () => fixesResponse([attempt(1)]) });
    expect(hasChanges(some.state())).toBe(true);
    some.store.selectResultTab('changes');
    expect(some.state().resultTab).toBe('changes');
  });
  it('a fixes error counts as something to show (the same rule as FixCards)', async () => {
    const h = await started({
      fixes: async () => {
        throw new ApiError('server.error', [], 500);
      },
    });
    expect(h.state().fixes.status).toBe('error');
    expect(hasChanges(h.state())).toBe(true);
  });
  it('when the attempts go away (a refetch gives none) the tab is Findings again, in the same update', async () => {
    let list = [attempt(1)];
    const h = await started({ fixes: async () => fixesResponse(list) });
    h.store.selectResultTab('changes');
    expect(h.state().resultTab).toBe('changes');
    list = [];
    const seen: string[] = [];
    h.store.subscribe(() => seen.push(`${h.state().resultTab}:${h.state().fixes.data?.fixes.length}`));
    h.fixEnded();
    await flush();
    expect(h.state().fixes.data.fixes).toEqual([]);
    expect(h.state().resultTab).toBe('findings');
    expect(seen).not.toContain('changes:0'); // never an update with the empty list and the old tab
  });
  it('a user who picked Tests keeps it when the attempts change', async () => {
    let list = [attempt(1)];
    const h = await started({ fixes: async () => fixesResponse(list) });
    h.store.selectResultTab('tests');
    list = [attempt(2), attempt(1)];
    h.fixEnded();
    await flush();
    expect(h.state().resultTab).toBe('tests');
  });
});

describe('a finding that is asked for', () => {
  it('focusFinding opens the Results panel on the Findings tab (the card must be where it can be seen); null clears only the request', async () => {
    const h = await started();
    h.store.selectResultTab('tests');
    h.store.focusFinding('f1');
    expect(h.state().panels.result).toBe(true);
    expect(h.state().resultTab).toBe('findings');
    expect(h.state().focusFinding).toBe('f1');
    h.store.closePanel('result');
    h.store.focusFinding(null);
    expect(h.state().focusFinding).toBeNull();
    expect(h.state().panels.result).toBe(false);
  });
});

describe('R6 (5.1b): the "new" mark in the store; nothing moves by itself', () => {
  const ids = (h: H): string[] => newFixIds(h.state());
  it('keeps a fix unread while the report covers the Changes tab', async () => {
    let list = [attempt(1)];
    const h = await started({ fixes: async () => fixesResponse(list) });
    h.store.openPanel('result');
    h.store.selectResultTab('changes');
    h.store.setWorkspaceVisible(false);
    list = [attempt(2), attempt(1)];
    h.fixEnded();
    await flush();
    expect(ids(h)).toEqual([attempt(2).id]);
    h.store.setWorkspaceVisible(true);
    expect(ids(h)).toEqual([]);
    expect(h.state().resultTab).toBe('changes');
  });

  /** a store that has the Results panel shown on Findings, one old attempt known at load, and a list the test can change */
  async function withOld(extra: Record<string, (...a: any[]) => any> = {}, panels: Panels = { work: false, result: true }): Promise<{ h: H; set(l: ReturnType<typeof attempt>[]): void }> {
    let list = [attempt(1)];
    const h = harness({ fixes: async () => fixesResponse(list), ...extra }, panels);
    h.store.start();
    await flush();
    return { h, set: (l) => { list = l; } };
  }
  it('R6-2 (1): the attempts that exist when the page loads are seen (no mark), and so are they after the first answer when it came after an error', async () => {
    const { h } = await withOld();
    expect(h.state().fixes.data.fixes).toHaveLength(1);
    expect(hasNewChanges(h.state())).toBe(false);
    let calls = 0;
    const e = harness({ fixes: async () => { if (++calls === 1) throw new ApiError('server.error', [], 500); return fixesResponse([attempt(1)]); } });
    e.store.start();
    await flush();
    expect(e.state().fixes.status).toBe('error');
    expect(hasNewChanges(e.state())).toBe(false);
    e.fixEnded('j-x');
    await flush();
    expect(e.state().fixes.data.fixes).toHaveLength(1);
    expect(hasNewChanges(e.state())).toBe(false); // the first answer that worked is "what was there at load"
  });
  it('R6-2 (2): a fix this page started finishes with an attempt: mark on, and the panels, the tab and the focus request are exactly as they were (nothing switches)', async () => {
    const { h, set } = await withOld({ fix: async () => ({ jobId: 'j-fix' }) });
    await h.store.fix('f1');
    expect(h.state().panels).toEqual({ work: false, result: true });
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-fix');
    await flush();
    expect(ids(h)).toEqual([attempt(2).id]);
    expect(h.state()).toMatchObject({ resultTab: 'findings', panels: { work: false, result: true }, focusFinding: null });
    expect(h.state().notice).toBeNull();
  });
  it('R6-2 (2)(5): a job nobody here started (another tab, the CLI) gives the same mark: the origin is not asked', async () => {
    const { h, set } = await withOld();
    set([attempt(3), attempt(1)]);
    h.fixEnded('j-other');
    await flush();
    expect(ids(h)).toEqual([attempt(3).id]);
    expect(h.state()).toMatchObject({ resultTab: 'findings', panels: { result: true } });
  });
  it('R6-2 (3): the mark goes when the Changes tab is active in the Results panel that is SHOWN: tab click with the panel open', async () => {
    const { h, set } = await withOld();
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-x');
    await flush();
    expect(hasNewChanges(h.state())).toBe(true);
    h.store.selectResultTab('tests');
    expect(hasNewChanges(h.state())).toBe(true); // another tab does not count
    h.store.selectResultTab('changes');
    expect(hasNewChanges(h.state())).toBe(false);
  });
  it('R6-2 (3): Results closed: picking the tab is not seeing it; opening the panel is', async () => {
    const { h, set } = await withOld({}, PANELS_CLOSED);
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-x');
    await flush();
    h.store.selectResultTab('changes');
    expect(hasNewChanges(h.state())).toBe(true);
    h.store.openPanel('result');
    expect(hasNewChanges(h.state())).toBe(false);
  });
  it('R6-2 (3): Results is stored open on Changes but is not the shown panel (no room for two, Work opened last): not seen; a resize that makes it shown is, and so is opening it', async () => {
    const both = { work: true, result: true } as Panels;
    const { h, set } = await withOld({}, both);
    h.store.openPanel('work'); // Work is the one opened last
    h.store.setRoom(false);
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-x');
    await flush();
    h.store.selectResultTab('changes');
    expect(h.state().panels).toEqual(both); // stored as it was
    expect(hasNewChanges(h.state())).toBe(true); // Results is hidden behind Work
    h.store.setRoom(true); // room again: Results is shown
    expect(hasNewChanges(h.state())).toBe(false);
    const other = await withOld({}, both);
    other.h.store.openPanel('work');
    other.h.store.setRoom(false);
    other.set([attempt(2), attempt(1)]);
    other.h.fixEnded('j-x');
    await flush();
    other.h.store.selectResultTab('changes');
    expect(hasNewChanges(other.h.state())).toBe(true);
    other.h.store.openPanel('result'); // the user takes Results over
    expect(hasNewChanges(other.h.state())).toBe(false);
  });
  it('R6-2 (4): the user is already on Changes with Results shown when the attempt arrives: there is never a mark', async () => {
    const { h, set } = await withOld();
    h.store.selectResultTab('changes');
    const marks: boolean[] = [];
    h.store.subscribe(() => marks.push(hasNewChanges(h.state())));
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-x');
    await flush();
    expect(h.state().fixes.data.fixes).toHaveLength(2);
    expect(marks.length).toBeGreaterThan(0);
    expect(marks).not.toContain(true);
  });
  it('R6-2 (5): an attempt that disappears from the list leaves no mark; the tab goes back to Findings (old rule)', async () => {
    const { h, set } = await withOld();
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-x');
    await flush();
    expect(hasNewChanges(h.state())).toBe(true);
    set([]);
    h.fixEnded('j-y');
    await flush();
    expect(hasNewChanges(h.state())).toBe(false);
    expect(ids(h)).toEqual([]);
  });
  it('R6-2 (6): a late OLDER answer of GET /api/fixes neither overwrites the newer list nor makes a mark for an attempt that was already seen', async () => {
    const answers: Array<(v: any) => void> = [];
    let calls = 0;
    const h = harness({ fixes: () => (++calls <= 1 ? Promise.resolve(fixesResponse([attempt(1)])) : new Promise((res) => answers.push(res))) }, { work: false, result: true });
    h.store.start();
    await flush();
    h.fixEnded('j-a'); // answer A (still open)
    h.fixEnded('j-b'); // answer B (still open): A is stale from now on
    await flush();
    expect(answers).toHaveLength(2);
    answers[1]!(fixesResponse([attempt(2), attempt(1)])); // the newer one arrives first: attempt 2 is new
    await flush();
    expect(ids(h)).toEqual([attempt(2).id]);
    h.store.selectResultTab('changes'); // the user sees it
    expect(hasNewChanges(h.state())).toBe(false);
    answers[0]!(fixesResponse([attempt(1)])); // the older answer comes last: not stored
    await flush();
    expect(h.state().fixes.data.fixes.map((a: any) => a.id)).toEqual([attempt(2).id, attempt(1).id]);
    expect(hasNewChanges(h.state())).toBe(false);
    // and a late older answer that holds an attempt the newer list no longer has does not bring a mark for it either
    answers.length = 0;
    h.fixEnded('j-c');
    h.fixEnded('j-d');
    await flush();
    answers[1]!(fixesResponse([attempt(2), attempt(1)]));
    await flush();
    answers[0]!(fixesResponse([attempt(9), attempt(2), attempt(1)]));
    await flush();
    expect(h.state().fixes.data.fixes).toHaveLength(2);
    expect(hasNewChanges(h.state())).toBe(false);
  });
  it('R9-2 (5.1b (1)): the basis of "seen" is the answer to the FIRST GET /api/fixes, also when a newer answer came first and the load answer is dropped from the slot', async () => {
    const answers: Array<(v: any) => void> = [];
    const h = harness({ fixes: () => new Promise((res) => answers.push(res)) }, { work: false, result: true });
    h.store.start();
    await flush();
    expect(answers).toHaveLength(1); // the load request is held
    h.fixEnded('j-a'); // a job event: the second request
    await flush();
    expect(answers).toHaveLength(2);
    answers[1]!(fixesResponse([attempt(2), attempt(1)])); // the newer answer comes first, with a new attempt (2)
    await flush();
    expect(h.state().fixes.data.fixes.map((a: any) => a.id)).toEqual([attempt(2).id, attempt(1).id]);
    expect(hasNewChanges(h.state())).toBe(false); // the load answer has not come: no dot (and so no sentence) yet
    expect(h.state().seenFixes).toBeNull();
    answers[0]!(fixesResponse([attempt(1)])); // the load answer (without attempt 2) comes last: not stored in the slot, but it is the basis
    await flush();
    expect(h.state().fixes.data.fixes.map((a: any) => a.id)).toEqual([attempt(2).id, attempt(1).id]); // the list rule is unchanged
    expect(ids(h)).toEqual([attempt(2).id]); // 2 is new (one dot and one sentence), 1 was there at load
    expect(hasNewChanges(h.state())).toBe(true);
  });
  it('R9-2 (5.1b (1)): when the load request fails, the basis is the first successful answer after it (a newer answer that came while the load was held does not make the basis)', async () => {
    const answers: Array<{ ok: (v: any) => void; no: (e: unknown) => void }> = [];
    const h = harness({ fixes: () => new Promise((ok, no) => answers.push({ ok, no })) }, { work: false, result: true });
    h.store.start();
    await flush();
    h.fixEnded('j-a');
    await flush();
    answers[1]!.ok(fixesResponse([attempt(2), attempt(1)])); // answers first: still no basis while the load is held
    await flush();
    expect(hasNewChanges(h.state())).toBe(false);
    expect(h.state().seenFixes).toBeNull();
    answers[0]!.no(new ApiError('server.error', [], 500)); // the load fails (an old answer: the list stays)
    await flush();
    expect(h.state().fixes.data.fixes).toHaveLength(2);
    expect(hasNewChanges(h.state())).toBe(false);
    expect(h.state().seenFixes).toBeNull(); // the basis is the first successful answer AFTER the failure
    h.fixEnded('j-b'); // the next request answers: this is the basis
    await flush();
    answers[2]!.ok(fixesResponse([attempt(2), attempt(1)]));
    await flush();
    expect(h.state().seenFixes).toEqual(new Set([attempt(2).id, attempt(1).id]));
    expect(hasNewChanges(h.state())).toBe(false);
    h.fixEnded('j-c'); // and what comes after the basis is new
    await flush();
    answers[3]!.ok(fixesResponse([attempt(3), attempt(2), attempt(1)]));
    await flush();
    expect(ids(h)).toEqual([attempt(3).id]);
  });
  it('U21-06: uses the first successful answer after a load error even if another refresh is pending', async () => {
    const answers: Array<{
      resolve: (response: ReturnType<typeof fixesResponse>) => void;
      reject: (error: ApiError) => void;
    }> = [];
    const h = harness({
      fixes: () => new Promise<ReturnType<typeof fixesResponse>>((resolve, reject) => answers.push({ resolve, reject })),
    });
    const old = attempt(1);
    const fresh = attempt(2);
    h.store.start();
    await flush();
    expect(answers).toHaveLength(1);
    answers[0]!.reject(new ApiError('server.error', [], 500));
    await flush();
    expect(h.state().fixes.status).toBe('error');

    h.fixEnded('j-first-refresh');
    h.fixEnded('j-second-refresh');
    await flush();
    expect(answers).toHaveLength(3);
    answers[1]!.resolve(fixesResponse([old]));
    await flush();
    expect(h.state().fixes.status).toBe('error'); // The older response cannot replace the slot.
    answers[2]!.resolve(fixesResponse([fresh, old]));
    await flush();

    expect(h.state().fixes.data.fixes).toEqual([fresh, old]);
    expect(ids(h)).toEqual([fresh.id]);
  });
  it('R6-2: the seen ids are in memory only:the store does not write them to any storage and a new store starts empty', async () => {
    const { h } = await withOld();
    expect(h.state().seenFixes).toBeInstanceOf(Set);
    const other = harness();
    expect(other.state().seenFixes).toBeNull();
    expect(hasNewChanges(other.state())).toBe(false); // nothing is new before the first answer
  });
  it('R6-1: POST /api/fix records nothing about the job and a refused call changes nothing; the job event does not switch anything', async () => {
    const { h, set } = await withOld({ fix: async () => ({ jobId: 'j-mine' }) });
    await h.store.fix('f1');
    expect(h.state().job).toMatchObject({ id: 'j-mine', kind: 'fix', status: 'queued' });
    expect('localFix' in h.state()).toBe(false);
    set([attempt(2), attempt(1)]);
    h.fixEnded('j-mine', 'cancelled'); // cancelled after the attempt was stored
    await flush();
    expect(h.state()).toMatchObject({ resultTab: 'findings', panels: { work: false, result: true } });
    expect(ids(h)).toEqual([attempt(2).id]);
    const bad = await started({ fix: async () => { throw new ApiError('job.busy', [], 409); } });
    await bad.store.fix('f1');
    expect(bad.state().notice).toMatchObject({ code: 'job.busy' });
  });
  it('R6-1: the end of the job that comes before the answer of POST /api/fix is handled by the event alone (the attempts were asked at the event)', async () => {
    let release!: (v: { jobId: string }) => void;
    let list: ReturnType<typeof attempt>[] = [];
    const h = await started({ fix: () => new Promise((res) => { release = res; }), fixes: async () => fixesResponse(list) });
    const done = h.store.fix('f1');
    await flush();
    list = [attempt(2)];
    h.fixEnded('j-local');
    await flush();
    release({ jobId: 'j-local' });
    await done;
    await flush();
    expect(h.api.fixes).toHaveBeenCalledTimes(2); // load + the event, nothing more
    expect(h.state().job).toMatchObject({ id: 'j-local', status: 'done' });
    expect(ids(h)).toEqual([attempt(2).id]);
    expect(h.state()).toMatchObject({ resultTab: 'findings', panels: { result: false } });
  });
});

describe('R5-1 (5.1a (6)): closing the shown panel without room for two closes the hidden stored-open one too', () => {
  it('no room, both stored open: closing the shown (last opened) panel closes both; closing the hidden one closes only itself; with room each closes alone', async () => {
    const both = { work: true, result: true } as Panels;
    const h = harness({}, both); // both stored open (a window made smaller after load), Results opened last by default
    h.store.setRoom(false);
    expect(h.state().lastPanel).toBe('result');
    h.store.closePanel('result');
    expect(h.state().panels).toEqual({ work: false, result: false });
    const g = harness({}, both);
    g.store.setRoom(false);
    g.store.closePanel('work'); // the hidden one: only itself
    expect(g.state().panels).toEqual({ work: false, result: true });
    const w = harness({}, both);
    w.store.closePanel('result'); // room for two (the default of a bare store): each closes alone
    expect(w.state().panels).toEqual({ work: true, result: false });
    const t = harness({}, both);
    t.store.setRoom(false);
    t.store.togglePanel('result'); // the shown one: toggled off = back to the map
    expect(t.state().panels).toEqual({ work: false, result: false });
  });
});

describe('R6-1 / R6-3: no auto-switch code or comment is left in src', () => {
  it('nothing in src mentions autoChanges, useAutoShowChanges, localFix, localAnswer, settleLocal, an auto-switch or the open question O-2; the old file is gone', () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|css)$/.test(e.name) && /autoChanges|useAutoShowChanges|localFix|localAnswer|settleLocal|auto-?switch|auto-?pindah|\bO-2\b|changes\.shown/i.test(readFileSync(p, 'utf8'))) hits.push(p.slice(WEB.length).replaceAll('\\', '/'));
      }
    };
    walk(join(WEB, 'src'));
    expect(hits).toEqual([]);
    expect(existsSync(join(WEB, 'src', 'ui', 'autoChanges.ts'))).toBe(false);
  });
});
