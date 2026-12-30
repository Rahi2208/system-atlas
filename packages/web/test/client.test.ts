/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3a tests-first: the typed API client (contract in the spec: `createApi`, `ApiError`), rule 4 (token only in Authorization),
// rule 6 (every response parsed by the strict schema), E102 (401), E103 (network error).
// Pinned readings (03-tests.md F13..F16): a network failure is `ApiError('network.down', [], 0)`; a 401 is ALWAYS `auth.required` (even with a
// body that is not JSON); an error answer whose body is not `{error:{code,args}}` is `response.invalid` with the HTTP status kept;
// `ApiError.message` is the code and nothing else; one fetch per call (no retry); relative `/api/...` urls when `base` is not given.
import { describe, expect, it } from 'vitest';
import { ApiError, createApi } from '../src/api/client.ts';
import { findingLabels } from '../src/api/schema.ts';
import { fakeFetch, findingsResponse, finding, goldenGraphResponse, jsonResponse, newToken, session } from './helpers.ts';
import type { Handler } from './helpers.ts';

const TOKEN = newToken();

const accepted = { apiVersion: 1, jobId: 'job-1' };
const jobInfo = { apiVersion: 1, id: 'job-1', kind: 'analyze', status: 'running', step: 'read', startedAt: 1, diagnostics: [] };

type Call = [name: string, run: (api: any) => Promise<unknown>, method: string, path: string, body: unknown, ok: () => unknown];
const calls: Call[] = [
  ['session', (a) => a.session(), 'GET', '/api/session', undefined, () => session()],
  ['graph', (a) => a.graph(), 'GET', '/api/graph', undefined, () => goldenGraphResponse()],
  ['findings', (a) => a.findings(), 'GET', '/api/findings', undefined, () => findingsResponse([finding(1)])],
  ['startJob', (a) => a.startJob('record'), 'POST', '/api/jobs', { kind: 'record' }, () => accepted],
  ['job', (a) => a.job('job-1'), 'GET', '/api/jobs/job-1', undefined, () => jobInfo],
  ['cancel', (a) => a.cancel('job-1'), 'POST', '/api/jobs/job-1/cancel', undefined, () => accepted],
  ['ignore', (a) => a.ignore({ rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 }), 'POST', '/api/ignore', { rule: 'no-json-on-204', file: 'client/src/f1.js', line: 1 }, () => findingsResponse([finding(1, { ignored: true })])],
  ['unignore', (a) => a.unignore({ rule: 'no-json-on-204', file: 'client/src/f1.js' }), 'DELETE', '/api/ignore', { rule: 'no-json-on-204', file: 'client/src/f1.js' }, () => findingsResponse([finding(1)])],
];

function api(handler: Handler, opts: { base?: string } = {}) {
  const f = fakeFetch(handler);
  return { api: createApi({ token: TOKEN, fetch: f.fetch, ...opts }), seen: f.seen };
}
const ok = (c: Call): Handler => () => jsonResponse(c[0] === 'startJob' || c[0] === 'cancel' ? 202 : 200, c[5]());

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected the call to reject');
}

describe('the wire format of every call (rule 4)', () => {
  for (const c of calls) {
    it(`happy-path ${c[0]}: ${c[2]} ${c[3]}, token ONLY in Authorization, credentials omit, body as specified, the parsed answer comes back`, async () => {
      const { api: a, seen } = api(ok(c));
      const result = await c[1](a);
      expect(seen).toHaveLength(1);
      const s = seen[0]!;
      expect(s.method).toBe(c[2]);
      expect(s.url).toBe(c[3]); // relative, same origin
      expect(s.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(s.credentials).toBe('omit');
      expect(s.headers.get('cookie')).toBeNull();
      expect(s.url).not.toContain(TOKEN);
      expect(s.url).not.toContain('?');
      expect(s.body ?? '').not.toContain(TOKEN);
      for (const [k, v] of s.headers) if (k !== 'authorization') expect(v, k).not.toContain(TOKEN);
      if (c[4] === undefined) expect(s.body).toBeUndefined();
      else {
        expect(JSON.parse(s.body ?? 'null')).toEqual(c[4]);
        expect(s.headers.get('content-type')).toMatch(/^application\/json/);
      }
      if (c[0] === 'cancel') expect(result).toBeUndefined();
      else if (c[0] === 'startJob') expect(result).toEqual({ jobId: 'job-1' });
      else expect(result).toEqual(c[5]());
      expect(s.self).toBeUndefined(); // called as a plain function: a browser fetch throws "Illegal invocation" otherwise
    });
  }

  it('the job id is encoded into the path (a hostile id cannot add a path, a query or a fragment)', async () => {
    const { api: a, seen } = api(() => jsonResponse(200, jobInfo));
    await a.job('a/b?c#d e');
    await a.cancel('../x').catch(() => undefined);
    expect(seen[0]?.url).toBe('/api/jobs/a%2Fb%3Fc%23d%20e');
    expect(seen[1]?.url).toBe('/api/jobs/..%2Fx/cancel');
    expect(seen[1]?.url).not.toMatch(/\/\.\.\//);
  });

  it('`base` is put in front of the path (the Vite dev server case); the default is no host at all', async () => {
    const { api: a, seen } = api(() => jsonResponse(200, session()), { base: 'http://127.0.0.1:4321' });
    await a.session();
    expect(seen[0]?.url).toBe('http://127.0.0.1:4321/api/session');
    expect(seen[0]?.url).not.toContain(TOKEN);
  });

  it('when no `fetch` is given the global one is used, looked up when the call happens (so a stub works) and called as a plain function', async () => {
    const real = globalThis.fetch;
    const f = fakeFetch(() => jsonResponse(200, session()));
    globalThis.fetch = f.fetch;
    try {
      await createApi({ token: TOKEN }).session();
      expect(f.seen).toHaveLength(1);
      expect(f.seen[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('rule 6: every response is parsed by its strict schema', () => {
  it('opts in to graph labels and rejects compact responses with extra fields or no revision', async () => {
    const { apiVersion, findings, diagnostics } = findingsResponse();
    const compact = { apiVersion, findings, diagnostics, graphLabels: true, analysisRevision: 1 };
    const { api: client, seen } = api(() => jsonResponse(200, compact));
    await expect(client.pairedFindings()).resolves.toEqual(compact);
    expect(seen[0]?.headers.get('x-atlas-graph-labels')).toBe('1');
    await expect(client.findings()).rejects.toMatchObject({ code: 'response.invalid' });
    expect(seen[1]?.headers.has('x-atlas-graph-labels')).toBe(false);

    for (const invalid of [{ ...compact, nodes: {} }, { ...compact, analysisRevision: undefined }]) {
      const { api: invalidClient } = api(() => jsonResponse(200, invalid));
      await expect(invalidClient.pairedFindings()).rejects.toMatchObject({ code: 'response.invalid' });
    }
  });

  const garbage: [string, unknown][] = [
    ['an unknown key (strict)', { ...session(), extra: 1 }],
    ['a wrong apiVersion', { ...session(), apiVersion: 2 }],
    ['a missing field', Object.fromEntries(Object.entries(session()).filter(([k]) => k !== 'trust'))],
    ['a wrong type', { ...session(), startedAt: 'now' }],
    ['an array', []],
    ['null', null],
    ['a string', 'ok'],
    ['an empty object', {}],
  ];
  for (const [name, body] of garbage) {
    it(`E-rule6 a 200 answer with ${name} is ApiError('response.invalid')`, async () => {
      const { api: a } = api(() => jsonResponse(200, JSON.stringify(body)));
      const e = await rejection(a.session());
      expect(e).toBeInstanceOf(ApiError);
      expect(e.code).toBe('response.invalid');
      expect(e.args).toEqual([]); // the offending body is never copied into the error
      expect(e.status).toBe(200);
    });
  }

  it('E-rule6 an own `__proto__` key in a JSON answer is refused by the strict schema (no prototype games)', async () => {
    const { api: a } = api(() => new Response('{"apiVersion":1,"__proto__":{"polluted":true},"startedAt":1,"project":{"name":"x"},"trust":{"granted":true},"isolation":"none","jobs":{"running":null}}', { status: 200 }));
    const e = await rejection(a.session());
    expect(e.code).toBe('response.invalid');
    expect(({} as any).polluted).toBeUndefined();
  });

  it('E-rule6 a body that is not JSON (HTML from a proxy, an empty body, a truncated body) is response.invalid', async () => {
    for (const body of ['<html><body>502</body></html>', '', '{"apiVersion":1,', 'null']) {
      const { api: a } = api(() => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } }));
      const e = await rejection(a.session());
      expect(e.code, body).toBe('response.invalid');
    }
  });

  for (const c of calls) {
    it(`E-rule6 ${c[0]}: an answer that does not match ITS schema is response.invalid (a valid answer of another route is not enough)`, async () => {
      const wrong = c[0] === 'session' ? findingsResponse([]) : session();
      const { api: a } = api(() => jsonResponse(c[0] === 'startJob' || c[0] === 'cancel' ? 202 : 200, wrong));
      const e = await rejection(c[1](a));
      expect(e.code).toBe('response.invalid');
    });
  }

  it('E-rule6 a findings answer with ONE bad finding is refused as a whole (never a partial list)', async () => {
    const r = findingsResponse([finding(1), finding(2)]) as any;
    const bad = { ...r, findings: [r.findings[0], { ...r.findings[1], severity: 'catastrophic' }] };
    const { api: a } = api(() => jsonResponse(200, bad));
    expect((await rejection(a.findings())).code).toBe('response.invalid');
  });

  it('E-rule6 the parsed value is returned (not the raw object): an extra property cannot ride along', async () => {
    const r = findingsResponse([finding(1)]);
    const { api: a } = api(() => jsonResponse(200, r));
    const got: any = await a.findings();
    expect(got).toEqual(r);
    expect(got).not.toBe(r);
  });
});

describe('errors: ApiError, E102 (401), E103 (network)', () => {
  it('E-errors the server error body becomes an ApiError with code, args and HTTP status (not.ready 409, trust.required 403, stack.unsupported 422 ...)', async () => {
    const cases: [number, string, (string | number)[]][] = [
      [409, 'not.ready', []],
      [403, 'trust.required', []],
      [422, 'stack.unsupported', ['nextjs', 3]],
      [404, 'not.found', []],
      [409, 'job.busy', []],
      [409, 'ignore.unreadable', []],
      [500, 'server.error', []],
      [429, 'sse.full', []],
      [400, 'some.future.code', ['<img src=x onerror=1>']], // an unknown code is data, not a crash
    ];
    for (const [status, code, args] of cases) {
      const { api: a } = api(() => jsonResponse(status, { error: { code, args } }));
      const e = await rejection(a.findings());
      expect(e).toBeInstanceOf(ApiError);
      expect(e).toBeInstanceOf(Error);
      expect(e.code).toBe(code);
      expect(e.args).toEqual(args);
      expect(e.status).toBe(status);
      expect(e.message).toBe(code); // never the args, never the token
      expect(e.name).toBe('ApiError');
    }
  });

  it('E-errors an error answer that is NOT `{error:{code,args}}` is response.invalid with the HTTP status kept', async () => {
    const bodies = ['<html>Bad gateway</html>', '{"error":"x"}', '{"error":{"code":5,"args":[]}}', '{"error":{"code":"a.b"}}', '{"error":{"code":"a.b","args":[],"extra":1}}', '{"error":{"code":"a.b","args":[{"x":1}]}}', ''];
    for (const body of bodies) {
      const { api: a } = api(() => new Response(body, { status: 502 }));
      const e = await rejection(a.session());
      expect(e.code, body).toBe('response.invalid');
      expect(e.status, body).toBe(502);
    }
  });

  it('E102 a 401 is ApiError auth.required with status 401: with the proper body, with a wrong body and with no body at all', async () => {
    for (const body of [JSON.stringify({ error: { code: 'auth.required', args: [] } }), '<html>nope</html>', '', '{"error":{"code":"something.else","args":[]}}']) {
      const { api: a } = api(() => new Response(body, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }));
      for (const c of calls) {
        const e = await rejection(c[1](a));
        expect(e.code, `${c[0]} ${body}`).toBe('auth.required');
        expect(e.status).toBe(401);
      }
    }
  });

  it('E103 a network failure is ApiError network.down with status 0 (TypeError, a DOMException, a plain string: all the same)', async () => {
    for (const thrown of [new TypeError('Failed to fetch'), new DOMException('x', 'NetworkError'), 'boom', undefined, new Error(`secret ${TOKEN}`)]) {
      const f = fakeFetch(() => {
        throw thrown;
      });
      const e = await rejection(createApi({ token: TOKEN, fetch: f.fetch }).session());
      expect(e).toBeInstanceOf(ApiError);
      expect(e.code).toBe('network.down');
      expect(e.status).toBe(0);
      expect(e.args).toEqual([]);
      expect(`${e.message}\n${e.stack}`).not.toContain(TOKEN); // not even when the lower error mentioned it
    }
  });

  it('E103 one call = one fetch: no hidden retry on a network error, on a 500 or on a 401', async () => {
    for (const handler of [
      (): Response => {
        throw new TypeError('down');
      },
      (): Response => jsonResponse(500, { error: { code: 'server.error', args: [] } }),
      (): Response => new Response('', { status: 401 }),
    ] as Handler[]) {
      const { api: a, seen } = api(handler);
      await rejection(a.session());
      expect(seen).toHaveLength(1);
    }
  });

  it('rule 4 the token is in no error: message, stack, args, JSON of the error, for every kind of failure', async () => {
    const handlers: Handler[] = [
      () => jsonResponse(403, { error: { code: 'trust.required', args: [] } }),
      () => new Response('<html></html>', { status: 502 }),
      () => new Response('', { status: 401 }),
      () => jsonResponse(200, { nope: true }),
      () => {
        throw new TypeError('down');
      },
    ];
    for (const h of handlers) {
      const { api: a } = api(h);
      const e = await rejection(a.startJob('record'));
      expect(`${e.message}\n${e.stack ?? ''}\n${JSON.stringify(e.args)}\n${JSON.stringify({ ...e })}`).not.toContain(TOKEN);
    }
  });

  it('E-errors a hostile error body is carried as plain data (code and args are not interpreted or truncated by the client)', async () => {
    const hostile = ['<img src=x onerror=alert(1)>', '</script><script>1</script>', 'javascript:alert(1)', '‮evil', 'a'.repeat(1100)];
    const { api: a } = api(() => jsonResponse(409, { error: { code: 'job.stuck', args: hostile } }));
    const e = await rejection(a.cancel('x'));
    expect(e.args).toEqual(hostile);
    expect(e.message).toBe('job.stuck');
  });
});


it('indexes only referenced graph labels, with no inherited keys or special treatment of prototype names', () => {
  const { graph } = goldenGraphResponse();
  const f = finding(1, { nodeId: '__proto__', flowId: 'constructor', evidence: [{ kind: 'graph', ref: 'extra' }] });
  const nodes = ['__proto__', 'extra', 'unused'].map((id) => ({ ...graph.nodes[0]!, id, title: id }));
  const flows = ['constructor', 'unused'].map((id) => ({ ...graph.flows[0]!, id, name: id }));
  const labels = findingLabels({ ...graph, nodes, flows }, [f]);
  expect(Object.keys(labels.nodes)).toEqual(['__proto__', 'extra']);
  expect(Object.keys(labels.flows)).toEqual(['constructor']);
  expect(labels.nodes['__proto__']?.title).toBe('__proto__');
  expect(labels.flows['constructor']?.name).toBe('constructor');
  expect('toString' in labels.nodes).toBe(false);
  expect('toString' in labels.flows).toBe(false);
});
