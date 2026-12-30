/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): E92 canary scan (no machine path, token, sentinel, response body or stack trace in ANY response of a full session),
// fail-closed responses (`response.invalid`, `server.error`) and the one-line request log.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasError } from '@system-atlas/schema';
import type { Deps } from '../src/index.ts';
import {
  FINDING_FILE,
  RULE,
  STATS,
  call,
  canaries,
  checkCorsAfterEach,
  cleanupAfterAll,
  drainLog,
  expectClean,
  expectError,
  expectedGraph,
  finished,
  goldenRecording,
  goldenTests,
  idle,
  json,
  openSse,
  parseData,
  postJob,
  rawRequest,
  start,
  waitJob,
} from './helpers.ts';
import type { Started } from './helpers.ts';

cleanupAfterAll();
checkCorsAfterEach();

const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
const BODY = 'CANARY_RESPONSE_BODY_4f2a9c';
const MESSAGE = 'CANARY_EXCEPTION_MESSAGE_77b1';

let stderrLines: string[] = [];
let spy: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  stderrLines = [];
  spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: any) => {
    stderrLines.push(String(chunk));
    return true;
  }) as any);
});
afterEach(() => {
  spy?.mockRestore();
});

describe('E92 canary scan of a whole session', () => {
  it('E92: no machine path, token, <copy>/<project>/<atlas> sentinel, response body, exception message or stack trace in any response or on the event stream', async () => {
    // hostile libraries: every failure carries a path, a sentinel, a "response body" and an exception message
    const root = await (await import('./helpers.ts')).makeProject();
    const poison = `${MESSAGE} ${root} <copy>/x <project>/y <atlas>/z ${BODY}`;
    let boom = 0;
    const deps: Partial<Deps> = {
      analyze: (async () => {
        if (boom++ === 1) throw new AtlasError('folder.unreadable', poison);
        return { graph: expectedGraph(), diagnostics: [], stats: { ...STATS } };
      }) as unknown as Deps['analyze'],
      runTests: (async () => {
        throw new Error(poison);
      }) as unknown as Deps['runTests'],
      recordApp: (async () => {
        throw new AtlasError('app.startFailed', poison, ['server', 'exit']);
      }) as unknown as Deps['recordApp'],
    };
    const s = await start({ trust: true, rootDir: root, deps });
    const c = await openSse(me(s));
    await c.waitForEvent((e) => e.event === 'hello', 'hello');
    drainLog();

    const seen: { where: string; text: string }[] = [];
    const take = (where: string, r: { body: string; rawHead: string }): void => {
      seen.push({ where, text: r.rawHead + '\n' + r.body });
    };
    const t = (where: string, p: Promise<any>): Promise<any> => p.then((r) => (take(where, r), r));

    await t('GET /', call(me(s), { path: '/', token: null }));
    await t('session', call(me(s), { path: '/api/session' }));
    await t('graph', call(me(s), { path: '/api/graph' }));
    await t('findings', call(me(s), { path: '/api/findings' }));
    await t('recording 404', call(me(s), { path: '/api/recording' }));
    await t('tests 404', call(me(s), { path: '/api/tests' }));
    const failJobs: string[] = [];
    for (const kind of ['analyze', 'test', 'record']) {
      const r = await t(`POST ${kind}`, postJob(me(s), kind));
      expect(r.status).toBe(202);
      const id = json(r).jobId;
      failJobs.push(id);
      const j = await waitJob(me(s), id, finished, `${kind} ended`);
      take(`job ${kind}`, { body: JSON.stringify(j), rawHead: '' });
      await t(`GET job ${kind}`, call(me(s), { path: `/api/jobs/${id}` }));
      await t(`cancel ${kind}`, call(me(s), { method: 'POST', path: `/api/jobs/${id}/cancel` }));
    }
    await t('graph after a failed analysis', call(me(s), { path: '/api/graph' }));
    await t('ignore add', call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 15 } }));
    await t('ignore add again', call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 15 } }));
    await t('ignore unknown', call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: RULE, file: 'nope.js' } }));
    await t('ignore delete', call(me(s), { method: 'DELETE', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 15 } }));
    await t('ignore delete missing', call(me(s), { method: 'DELETE', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 15 } }));
    await t('findings again', call(me(s), { path: '/api/findings' }));
    // refusals
    await t('401', call(me(s), { token: null }));
    await t('421', call(me(s), { host: 'evil.example' }));
    await t('403 origin', call(me(s), { method: 'POST', path: '/api/jobs', json: { kind: 'analyze' }, origin: 'http://evil.example' }));
    await t('403 options', call(me(s), { method: 'OPTIONS' }));
    await t('405', call(me(s), { method: 'PUT' }));
    await t('404', call(me(s), { path: `/nope/${root}` }));
    await t('400', call(me(s), { method: 'POST', path: '/api/jobs', body: `{"kind":"${poison}"}` }));
    await t('400 bad json', call(me(s), { method: 'POST', path: '/api/jobs', body: `{${poison}` }));
    await t('415', call(me(s), { method: 'POST', path: '/api/jobs', body: poison, headers: { 'Content-Type': 'text/plain' } }));
    await t('413', call(me(s), { method: 'POST', path: '/api/jobs', body: 'x'.repeat(65 * 1024) }));
    await t('job 404', call(me(s), { path: `/api/jobs/${encodeURIComponent(poison)}` }));
    take('raw garbage', await rawRequest(s.srv.port, 'GARBAGE\r\n\r\n'));
    await idle(me(s));
    await s.srv.close();
    await c.closed;

    const cn = canaries(root, s.srv.token, [BODY, MESSAGE]);
    for (const { where, text } of seen) expectClean(text, cn, where);
    for (const r of drainLog()) expectClean(r.rawHead + '\n' + r.body, cn, 'logged response');
    expectClean(c.raw(), cn, 'event stream');
    // the failed jobs report codes, not texts
    // only the three GET-job entries are JSON (the entry 'job 404' is an HTTP head + body, not a job)
    const fails = seen.filter((x) => ['job analyze', 'job test', 'job record'].includes(x.where));
    expect(fails).toHaveLength(3);
    expect(fails.map((x) => (JSON.parse(x.text.slice(x.text.indexOf('\n') + 1).trim()) as { error?: { code?: string } }).error?.code)).toEqual(['folder.unreadable', 'server.error', 'app.startFailed']);
    void parseData;
    void goldenRecording;
    void goldenTests;
  });
});

describe('fail closed: response.invalid and server.error', () => {
  it('response.invalid: a response that fails its own strict schema becomes 500 `response.invalid` (args []), never the raw object, never a partial one', async () => {
    const real = await import('@system-atlas/findings');
    let mode: 'good' | 'extra' | 'bad' = 'good';
    const deps: Partial<Deps> = {
      findFindings: ((input: any) => {
        const out: any = real.findFindings(input);
        if (mode === 'extra') out.findings[0].secret = BODY;
        if (mode === 'bad') out.findings[0].severity = 'catastrophic';
        if (mode === 'bad') out.diagnostics = 'nope';
        return out;
      }) as unknown as Deps['findFindings'],
    };
    const s = await start({ trust: false, deps });
    expect((await call(me(s), { path: '/api/findings' })).status).toBe(200);
    for (const m of ['extra', 'bad'] as const) {
      mode = m;
      const r = await call(me(s), { path: '/api/findings' });
      expectError(r, 500, 'response.invalid');
      expect(json(r).error.args).toEqual([]);
      expect(r.body).not.toContain(BODY);
      expect(r.body).not.toContain('catastrophic');
    }
    mode = 'extra';
    const ig = await call(me(s), { method: 'POST', path: '/api/ignore', json: { rule: RULE, file: FINDING_FILE, line: 15 } });
    expect(ig.status).toBe(500); // the answer of POST /api/ignore is a findings body too
    expect(json(ig).error.code).toBe('response.invalid');
    mode = 'good';
    expect((await call(me(s), { path: '/api/findings' })).status).toBe(200); // and the server lives on
  });

  it('response.invalid: a graph or session that does not fit its schema is never sent as it is', async () => {
    const bad: any = { ...expectedGraph(), injected: BODY };
    const s = await start({ trust: false, deps: { analyze: (async () => ({ graph: bad, diagnostics: [], stats: { ...STATS } })) as unknown as Deps['analyze'] } });
    const g = await call(me(s), { path: '/api/graph' });
    expect(g.status).toBeGreaterThanOrEqual(400);
    expect(g.body).not.toContain(BODY);
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
  });

  it('server.error: an exception inside a route is 500 server.error with args [], no text; stderr gets ONE line with the error NAME only', async () => {
    const deps: Partial<Deps> = {
      findFindings: (() => {
        throw new TypeError(`${MESSAGE} /home/someone/secret`);
      }) as unknown as Deps['findFindings'],
    };
    const s = await start({ trust: false, deps });
    stderrLines = [];
    const r = await call(me(s), { path: '/api/findings' });
    expectError(r, 500, 'server.error');
    expect(json(r).error.args).toEqual([]);
    expect(r.body).not.toContain(MESSAGE);
    const text = stderrLines.join('');
    expect(text).toContain('TypeError');
    expect(text).not.toContain(MESSAGE);
    expect(text).not.toContain('/home/someone');
    expect(text).not.toMatch(/^\s+at /m);
    expect((await call(me(s), { path: '/api/session' })).status).toBe(200);
  });
});

describe('request log: one stderr line per request', () => {
  it('log: `METHOD /path status ms`, no query, no header, no body, no token; a bad path cannot forge extra lines', async () => {
    const s = await start({ trust: false });
    stderrLines = [];
    const secret = 'CANARY_QUERY_SECRET';
    await call(me(s), { path: `/api/session?x=${secret}&token=${s.srv.token}`, headers: { Cookie: `a=${secret}`, 'X-Custom': secret } });
    await call(me(s), { path: '/api/graph', token: null });
    await call(me(s), { method: 'POST', path: '/api/jobs', body: `{"kind":"${secret}"}` });
    await call(me(s), { path: '/api/jobs/%0d%0aFORGED%20200%201' });
    await call(me(s), { path: '/nope', method: 'PUT' });
    const text = stderrLines.join('');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(s.srv.token);
    expect(text).not.toMatch(/bearer|authorization|cookie/i);
    expect(text).not.toContain('?');
    const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l !== '');
    const req = lines.filter((l) => /^(GET|POST|PUT|DELETE) \//.test(l));
    const has = (re: RegExp): boolean => req.some((l) => re.test(l));
    expect(has(/^GET \/api\/session 200 \d+(\.\d+)?(ms)?$/)).toBe(true);
    expect(has(/^GET \/api\/graph 401 \d+(\.\d+)?(ms)?$/)).toBe(true);
    expect(has(/^POST \/api\/jobs 400 \d+(\.\d+)?(ms)?$/)).toBe(true);
    expect(has(/^PUT \/nope 405 \d+(\.\d+)?(ms)?$/)).toBe(true);
    expect(lines.some((l) => l.startsWith('FORGED'))).toBe(false); // the %0d%0a stayed encoded, it did not make a new line
    // exactly one line per request (5 requests, this server logs nothing else here)
    expect(req).toHaveLength(5);
    await idle(me(s));
  });
});
