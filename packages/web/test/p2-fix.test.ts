/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tester pass 2 (hostile + mutant pass): unit-level killers and attacks for the web fix client, store, i18n and schema.
// Every test name starts with the spec id it covers (A-M4.4-n, E2xx, F-nn) or `P2-n` for a pass-2 finding. Nothing here edits production code.
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi } from '../src/api/client.ts';
import type { Api } from '../src/api/client.ts';
import { describe as describeCode, describeHeld, t } from '../src/i18n/index.ts';
import { canStart } from '../src/state/jobs.ts';
import { createStore } from '../src/state/store.ts';
import { ApplyResponseSchema, FixesResponseSchema } from '@system-atlas/schema';
import { applyResponse, attempt, fixesResponse } from './fix-helpers.ts';
import { FakeClock, deferred, finding, findingsResponse, flush, goldenGraphResponse, runningJob, session } from './helpers.ts';

function harness(over: Record<string, (...a: any[]) => any> = {}): { store: any; api: Record<string, ReturnType<typeof vi.fn>> } {
  const clock = new FakeClock();
  const notReady = (status: number): ApiError => new ApiError('not.ready', [], status);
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
    startJob: vi.fn(async () => ({ jobId: 'j-new' })),
    job: vi.fn(async (id: string) => ({ apiVersion: 1, ...runningJob({ id, status: 'failed', error: { code: 'job.stuck', args: [] } }) })),
    cancel: vi.fn(async () => undefined),
    ignore: vi.fn(async () => findingsResponse([])),
    unignore: vi.fn(async () => findingsResponse([])),
    fix: vi.fn(async () => ({ jobId: 'j-fix' })),
    fixes: vi.fn(async () => fixesResponse([attempt(1)])),
    apply: vi.fn(async () => applyResponse()),
  };
  for (const [k, f] of Object.entries(over)) api[k] = vi.fn(f);
  const store = createStore({
    api: api as unknown as Api,
    events: () => ({ close() {}, stats: () => ({ ignored: 0 }) }),
    clearToken: () => undefined,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { store, api };
}
async function started(over: Record<string, (...a: any[]) => any> = {}): ReturnType<typeof harness> extends infer H ? Promise<H> : never {
  const h = harness(over);
  h.store.start();
  await flush();
  return h as never;
}

describe('A-M4.4-18 canStart(fix) is a pure function of the state (mutants T06)', () => {
  it('A-M4.4-18 a state that is not `ready` is `not.ready` even when it still has a session (T06)', async () => {
    const h = await started();
    const s = h.store.getState();
    for (const phase of ['starting', 'ended'] as const) expect(canStart({ ...s, phase }, 'fix')).toEqual({ ok: false, reason: 'not.ready' });
    expect(canStart({ ...s, session: null }, 'fix')).toEqual({ ok: false, reason: 'not.ready' });
  });
});

describe('E105/E209 store.fix and store.apply under pressure (mutants B08, B12)', () => {
  it('E105 a successful fix clears an older notice (B08)', async () => {
    let n = 0;
    const h = await started({
      fix: async () => {
        if (++n === 1) throw new ApiError('job.busy', [], 409);
        return { jobId: 'j-fix' };
      },
    });
    await h.store.fix('f1');
    expect(h.store.getState().notice).toMatchObject({ code: 'job.busy' });
    await h.store.fix('f1');
    expect(h.store.getState().notice).toBeNull();
  });

  it('E105 Apply is refused while a fix request is still in flight (B12), and sends nothing', async () => {
    const gate = deferred<{ jobId: string }>();
    const h = await started({ fix: () => gate.promise });
    const pending = h.store.fix('f1');
    await flush();
    expect(h.store.getState().busy).toBe(true);
    await h.store.apply('fix-1');
    expect(h.api['apply']).not.toHaveBeenCalled();
    gate.resolve({ jobId: 'j-fix' });
    await pending;
  });

  it('P2-web double-click storm: 50 apply() calls in one tick send ONE request; 50 fix() calls send ONE request', async () => {
    const gate = deferred<any>();
    const h = await started({ apply: () => gate.promise, fix: () => gate.promise });
    const applies = Array.from({ length: 50 }, () => h.store.apply('fix-1'));
    await flush();
    expect(h.api['apply']).toHaveBeenCalledTimes(1);
    gate.resolve(applyResponse());
    await Promise.all(applies);
    const gate2 = deferred<any>();
    h.api['fix']!.mockImplementation(() => gate2.promise);
    const fixes = Array.from({ length: 50 }, () => h.store.fix('f1'));
    await flush();
    expect(h.api['fix']).toHaveBeenCalledTimes(1);
    gate2.resolve({ jobId: 'j-fix' });
    await Promise.all(fixes);
  });

  it('E209 a 401 in the middle of an Apply ends the session; no result, no error shown, the token is cleared (once)', async () => {
    let cleared = 0;
    const clock = new FakeClock();
    const api: any = {
      session: async () => session(),
      graph: async () => goldenGraphResponse(),
      findings: async () => findingsResponse([]),
      recording: async () => {
        throw new ApiError('not.ready', [], 404);
      },
      tests: async () => {
        throw new ApiError('not.ready', [], 404);
      },
      fixes: async () => fixesResponse([attempt(1)]),
      apply: async () => {
        throw new ApiError('auth.required', [], 401);
      },
    };
    const store = createStore({ api, events: () => ({ close() {}, stats: () => ({ ignored: 0 }) }), clearToken: () => void cleared++, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    store.start();
    await flush();
    await store.apply('fix-1');
    const s = store.getState();
    expect(s.phase).toBe('ended');
    expect(s.applyResult ?? null).toBeNull();
    expect(cleared).toBe(1);
  });

  it('F-48 hostile attempt ids go to the server as the body field only (no path, no URL): the id is never put in a URL', async () => {
    const calls: { url: string; init: any }[] = [];
    const client = createApi({
      token: 'tok',
      fetch: (async (url: string, init: any) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(applyResponse()), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as any,
    });
    await client.apply({ attemptId: '../../etc/passwd?x=1#y' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/apply');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ attemptId: '../../etc/passwd?x=1#y' });
  });
});

describe('F-46/E216 describeHeld and describe (mutants H03, H08)', () => {
  it('F-46 a code that expects an argument but has no colon (the fixer never makes one) is shown with its placeholder, never throws, never empty (H03 is equivalent for every entry the fixer can produce)', () => {
    for (const lang of ['id', 'en', 'es'] as const) {
      for (const code of ['tests.broke', 'tests.broke.more', 'recording.newError', 'recording.newError.more']) {
        const out = describeHeld(lang, code);
        expect(out.length, `${lang} ${code}`).toBeGreaterThan(0);
        expect(out).not.toBe(code);
      }
    }
  });
  it('E114 describe(): a code with no text is shown as the code itself, in all three languages (H08)', () => {
    for (const lang of ['id', 'en', 'es'] as const) expect(describeCode(lang, 'code', 'no.such.code.here')).toBe('no.such.code.here');
    expect(t('en', 'ui.no.such.key')).toBe('ui.no.such.key');
  });
  it('F-46 hostile heldBecause entries: prototype names, `{0}` in the argument, `:` only, huge text, bidi and control marks never throw and never double-expand', () => {
    const evil = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'tests.broke:{0}', 'tests.broke:{1}{0}', ':', '::', 'tests.broke:', `tests.broke:${'x'.repeat(100_000)}`, 'tests.broke:‮⁦abc', 'tests.broke:a\u0001b', '<img src=x onerror=alert(1)>', 'tests.broke:<b>x</b>'];
    for (const lang of ['id', 'en', 'es'] as const) {
      for (const e of evil) {
        const out = describeHeld(lang, e);
        expect(typeof out).toBe('string');
      }
      expect(describeHeld(lang, 'tests.broke:{0}')).toContain('{0}'); // the argument is put in ONCE, never scanned again
    }
    expect(describeHeld('en', '__proto__')).toBe('__proto__');
    expect(describeHeld('en', 'constructor')).toBe('constructor');
  });
});

describe('F-41 the web schema is the last gate before a command is shown (strict parsing, hostile answers)', () => {
  const ok = applyResponse();
  it('F-41 a branch that could be a shell word is refused: every one of these is invalid', () => {
    const bad = ['atlas/fix-0', 'atlas/fix-51', 'atlas/fix-01', 'atlas/fix-1; rm -rf ~', 'atlas/fix-1\n', ' atlas/fix-1', 'atlas/fix-1 ', '-atlas/fix-1', 'atlas/fix-', 'atlas/fix-1/..', 'ATLAS/fix-1', 'atlas/fix-1`id`', 'atlas/fix-$(id)', 'atlas\\fix-1', 'atlas/fix-１'];
    for (const branch of bad) expect(ApplyResponseSchema.safeParse({ ...ok, branch }).success, JSON.stringify(branch)).toBe(false);
    for (const branch of ['atlas/fix-1', 'atlas/fix-9', 'atlas/fix-10', 'atlas/fix-50']) expect(ApplyResponseSchema.safeParse({ ...ok, branch }).success, branch).toBe(true);
  });
  it('F-41 a commit must be 40 lower-case hex: 39, 41, upper case, a trailing newline, a hex look-alike are refused', () => {
    for (const commit of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `${'a'.repeat(40)}\n`, `${'a'.repeat(39)}g`, `${'a'.repeat(39)}ａ`, '']) expect(ApplyResponseSchema.safeParse({ ...ok, commit }).success, JSON.stringify(commit)).toBe(false);
    expect(ApplyResponseSchema.safeParse({ ...ok, commit: 'a'.repeat(40) }).success).toBe(true);
  });
  it('E215 more than 50 attempts, an extra key, newText or baseSha256 inside an attempt: refused', () => {
    expect(FixesResponseSchema.safeParse(fixesResponse(Array.from({ length: 51 }, (_, i) => attempt(i + 1)))).success).toBe(false);
    expect(FixesResponseSchema.safeParse(fixesResponse(Array.from({ length: 50 }, (_, i) => attempt(i + 1)))).success).toBe(true);
    expect(FixesResponseSchema.safeParse(fixesResponse([{ ...attempt(1), newText: 'x' }])).success).toBe(false);
    expect(FixesResponseSchema.safeParse(fixesResponse([{ ...attempt(1), baseSha256: 'ab'.repeat(32) }])).success).toBe(false);
    expect(FixesResponseSchema.safeParse(fixesResponse([{ ...attempt(1), diff: Array.from({ length: 201 }, () => ({ kind: 'ctx', text: 'x' })) }])).success).toBe(false);
    expect(FixesResponseSchema.safeParse(fixesResponse([{ ...attempt(1), diff: [{ kind: 'ctx', text: 'x'.repeat(401) }] }])).success).toBe(false);
    expect(FixesResponseSchema.safeParse(fixesResponse([{ ...attempt(1), heldBecause: Array.from({ length: 21 }, () => 'finding.remains') }])).success).toBe(false);
  });
  it('F-48 the id of an attempt is the only thing a browser can ask Apply for: id over 64 chars or empty is refused by the request schema', async () => {
    const { ApplyRequestSchema, FixRequestSchema } = await import('@system-atlas/schema');
    expect(ApplyRequestSchema.safeParse({ attemptId: 'x'.repeat(64) }).success).toBe(true);
    expect(ApplyRequestSchema.safeParse({ attemptId: 'x'.repeat(65) }).success).toBe(false);
    expect(ApplyRequestSchema.safeParse({ attemptId: '' }).success).toBe(false);
    expect(FixRequestSchema.safeParse({ findingId: 'x'.repeat(512) }).success).toBe(true);
    expect(FixRequestSchema.safeParse({ findingId: 'x'.repeat(513) }).success).toBe(false);
    expect(FixRequestSchema.safeParse({ findingId: '' }).success).toBe(false);
    expect(FixRequestSchema.safeParse({ findingId: 'a', candidateId: 'rm -rf' }).success).toBe(false);
  });
});
