/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): the three new API client calls (PINNED, F-47): `api.fix({findingId, candidateId?}) -> { jobId }` (POST /api/fix, 202),
// `api.fixes() -> { apiVersion, fixes }` (GET /api/fixes), `api.apply({attemptId}) -> { apiVersion, branch, commit, identity }` (POST /api/apply).
// Same rules as client.test.ts: token only in Authorization, credentials omit, strict Zod parse of every answer, errors are ApiError(code, args, status).
import { describe, expect, it } from 'vitest';
import { ApiError, createApi } from '../src/api/client.ts';
import { COMMIT, applyResponse, attempt, fixesResponse } from './fix-helpers.ts';
import { fakeFetch, jsonResponse, newToken } from './helpers.ts';
import type { Handler } from './helpers.ts';

const TOKEN = newToken();
const mk = (handler: Handler) => {
  const f = fakeFetch(handler);
  return { api: createApi({ token: TOKEN, fetch: f.fetch }) as any, seen: f.seen };
};
async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected the call to reject');
}

describe('wire format (rule 4)', () => {
  it('happy-path fix: POST /api/fix with { findingId } only, 202 { jobId }, token only in Authorization', async () => {
    const { api, seen } = mk(() => jsonResponse(202, { apiVersion: 1, jobId: 'job-9' }));
    const r = await api.fix({ findingId: 'no-json-on-204:client/src/api.js:18' });
    expect(r).toEqual({ jobId: 'job-9' });
    const s = seen[0]!;
    expect([s.method, s.url]).toEqual(['POST', '/api/fix']);
    expect(JSON.parse(s.body!)).toEqual({ findingId: 'no-json-on-204:client/src/api.js:18' });
    expect(s.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(s.credentials).toBe('omit');
    expect(s.headers.get('content-type')).toMatch(/^application\/json/);
    expect(s.url + (s.body ?? '')).not.toContain(TOKEN);
    expect(s.self).toBeUndefined();
  });
  it('fix with a candidateId sends exactly { findingId, candidateId }', async () => {
    const { api, seen } = mk(() => jsonResponse(202, { apiVersion: 1, jobId: 'job-9' }));
    await api.fix({ findingId: 'f', candidateId: 'drop-json' });
    expect(JSON.parse(seen[0]!.body!)).toEqual({ findingId: 'f', candidateId: 'drop-json' });
  });
  it('F2 the client never sends a path, a patch or text: extra keys given by a (buggy) caller are not forwarded', async () => {
    const { api, seen } = mk(() => jsonResponse(202, { apiVersion: 1, jobId: 'job-9' }));
    await api.fix({ findingId: 'f', file: '../../etc/passwd', patch: 'x', newText: 'y' });
    expect(Object.keys(JSON.parse(seen[0]!.body!)).sort()).toEqual(['findingId']);
    const b = mk(() => jsonResponse(200, applyResponse()));
    await b.api.apply({ attemptId: 'a', branch: 'main', newText: 'x', file: 'y' });
    expect(Object.keys(JSON.parse(b.seen[0]!.body!))).toEqual(['attemptId']);
  });
  it('happy-path fixes: GET /api/fixes, no body, parsed answer comes back whole', async () => {
    const { api, seen } = mk(() => jsonResponse(200, fixesResponse([attempt(2), attempt(1)])));
    const r = await api.fixes();
    expect(r).toEqual(fixesResponse([attempt(2), attempt(1)]));
    expect([seen[0]!.method, seen[0]!.url, seen[0]!.body]).toEqual(['GET', '/api/fixes', undefined]);
    expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });
  it('happy-path apply: POST /api/apply with { attemptId } only, 200 { apiVersion, branch, commit, identity }', async () => {
    const { api, seen } = mk(() => jsonResponse(200, applyResponse()));
    const r = await api.apply({ attemptId: 'fix-0000000000000001' });
    expect(r).toEqual(applyResponse());
    expect([seen[0]!.method, seen[0]!.url]).toEqual(['POST', '/api/apply']);
    expect(JSON.parse(seen[0]!.body!)).toEqual({ attemptId: 'fix-0000000000000001' });
    expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });
});

describe('rule 6 strict parsing of the new answers', () => {
  const badFixes: [string, unknown][] = [
    ['newText in an attempt (it must never leave the server)', fixesResponse([{ ...attempt(1), newText: 'x' }])],
    ['baseSha256 in an attempt', fixesResponse([{ ...attempt(1), baseSha256: 'ab'.repeat(32) }])],
    ['an extra top-level key', { ...fixesResponse(), extra: 1 }],
    ['51 attempts (the cap is 50)', fixesResponse(Array.from({ length: 51 }, (_, i) => attempt(i + 1)))],
    ['21 heldBecause entries', fixesResponse([attempt(1, { result: 'held', heldBecause: Array.from({ length: 21 }, (_, i) => `tests.broke:${i}`) })])],
    ['a diff line over 400 characters', fixesResponse([attempt(1, { diff: [{ kind: 'add', text: 'x'.repeat(401) }] })])],
    ['201 diff lines', fixesResponse([attempt(1, { diff: Array.from({ length: 201 }, () => ({ kind: 'ctx', text: 'x' })) })])],
    ['a diff kind that is not ctx/add/del', fixesResponse([attempt(1, { diff: [{ kind: 'html', text: 'x' }] })])],
    ['a candidateId that is not a candidate', fixesResponse([attempt(1, { candidateId: 'rm-rf' })])],
    ['a result that is not verified/held', fixesResponse([attempt(1, { result: 'ok' })])],
    ['a wrong apiVersion', { apiVersion: 2, fixes: [] }],
    ['fixes not an array', { apiVersion: 1, fixes: {} }],
    ['an own __proto__ key', JSON.parse('{"apiVersion":1,"fixes":[],"__proto__":{"x":1}}') as unknown],
  ];
  for (const [name, body] of badFixes) {
    it(`fixes: ${name} => ApiError('response.invalid') with no args`, async () => {
      const { api } = mk(() => new Response(JSON.stringify(body), { status: 200 }));
      const e = await rejection(api.fixes());
      expect(e).toBeInstanceOf(ApiError);
      expect([e.code, e.args, e.status]).toEqual(['response.invalid', [], 200]);
    });
  }
  const badApply: [string, unknown][] = [
    ['a branch that is not atlas/fix-N', applyResponse({ branch: 'main' })],
    ['a branch with a shell command in it (it is shown as a command to copy)', applyResponse({ branch: 'atlas/fix-1; rm -rf ~' })],
    ['a branch with a newline', applyResponse({ branch: 'atlas/fix-1\ngit push' })],
    ['a branch with spaces', applyResponse({ branch: 'atlas/fix-1 --force' })],
    ['a branch number 0', applyResponse({ branch: 'atlas/fix-0' })],
    ['a branch number 51', applyResponse({ branch: 'atlas/fix-51' })],
    ['a commit that is not 40 hex', applyResponse({ commit: 'zz'.repeat(20) })],
    ['a short commit', applyResponse({ commit: 'abc1234' })],
    ['an upper-case commit', applyResponse({ commit: COMMIT.toUpperCase() })],
    ['an identity that is not user/fallback', applyResponse({ identity: 'root' })],
    ['an extra key', applyResponse({ extra: 1 })],
    ['a missing branch', { apiVersion: 1, commit: COMMIT, identity: 'user' }],
    ['a wrong apiVersion', applyResponse({ apiVersion: 3 })],
  ];
  for (const [name, body] of badApply) {
    it(`apply: ${name} => ApiError('response.invalid')`, async () => {
      const { api } = mk(() => new Response(JSON.stringify(body), { status: 200 }));
      const e = await rejection(api.apply({ attemptId: 'a' }));
      expect([e.code, e.args]).toEqual(['response.invalid', []]);
    });
  }
  it('fix: an answer that is not { apiVersion, jobId } (for example a JobInfo) is response.invalid', async () => {
    const { api } = mk(() => jsonResponse(202, { apiVersion: 1, jobId: 'j', extra: 1 }));
    expect((await rejection(api.fix({ findingId: 'f' }))).code).toBe('response.invalid');
  });
});

describe('errors are codes (E209, E216)', () => {
  const table: [number, string, (string | number)[]][] = [
    [403, 'trust.required', []],
    [409, 'job.busy', []],
    [409, 'fix.needsRecording', []],
    [404, 'finding.unknown', []],
    [409, 'finding.ignored', []],
    [404, 'attempt.unknown', []],
    [409, 'attempt.notVerified', []],
    [409, 'apply.noGit', []],
    [409, 'apply.noCommit', []],
    [409, 'apply.untracked', []],
    [409, 'apply.special', []],
    [409, 'apply.dirty', []],
    [409, 'apply.stale', []],
    [409, 'apply.mixedEol', []],
    [409, 'apply.branchConflict', []],
    [409, 'apply.git', []],
    [409, 'apply.done', ['atlas/fix-1']],
  ];
  for (const [status, code, args] of table) {
    it(`${status} ${code} becomes ApiError(${code}, ${JSON.stringify(args)}, ${status}) from fix and from apply`, async () => {
      const { api } = mk(() => jsonResponse(status, { error: { code, args } }));
      for (const run of [() => api.fix({ findingId: 'f' }), () => api.apply({ attemptId: 'a' })]) {
        const e = await rejection(run());
        expect([e.code, e.args, e.status]).toEqual([code, args, status]);
        expect(e.message).toBe(code);
      }
    });
  }
  it('a 401 is always auth.required; a network failure is network.down (status 0); an error body that is not an error shape is response.invalid with the status kept', async () => {
    expect((await rejection(mk(() => jsonResponse(401, '<html>')).api.apply({ attemptId: 'a' }))).code).toBe('auth.required');
    const down = mk(() => {
      throw new TypeError('Failed to fetch');
    });
    const e = await rejection(down.api.fixes());
    expect([e.code, e.status]).toEqual(['network.down', 0]);
    const odd = await rejection(mk(() => jsonResponse(500, '<html>proxy</html>')).api.fix({ findingId: 'f' }));
    expect([odd.code, odd.status]).toEqual(['response.invalid', 500]);
  });
  it('one fetch per call, no retry', async () => {
    const { api, seen } = mk(() => jsonResponse(409, { error: { code: 'job.busy', args: [] } }));
    await rejection(api.fix({ findingId: 'f' }));
    await rejection(api.apply({ attemptId: 'a' }));
    expect(seen).toHaveLength(2);
  });
});
