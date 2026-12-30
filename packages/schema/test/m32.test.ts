// M3.2 pieces in packages/schema (tester). Spec ids: A-M3-13 (trace flag), A-M3-15 (hook.failed), span.invalid, SpanSchema strict (E7).
import { describe, expect, it } from 'vitest';
import { DIAGNOSTIC_SEVERITY, RunConfigSchema, SpanSchema } from '../src/index.ts';

const run = (proc: Record<string, unknown>): unknown => ({
  version: 1,
  processes: [{ name: 'a', cwd: '.', script: 'start', port: 3001, ...proc }],
  baseUrl: 'http://127.0.0.1:3001',
});
const span = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentId: null, name: 'n', kind: 1, startNs: 1, durationMs: 1, status: 'ok', ...over,
});

describe('RunConfigSchema.trace (A-M3-13)', () => {
  it('A-M3-13: trace is optional; true and false are accepted and kept as given (no default is injected)', () => {
    const none = RunConfigSchema.parse(run({}));
    expect(none.processes[0]).not.toHaveProperty('trace');
    expect(RunConfigSchema.parse(run({ trace: false })).processes[0]?.trace).toBe(false);
    expect(RunConfigSchema.parse(run({ trace: true })).processes[0]?.trace).toBe(true);
  });
  it('A-M3-13: trace must be a real boolean (a string, number, null is refused); other unknown keys are still refused (strict)', () => {
    for (const v of ['false', 0, 1, null, {}, []]) expect(RunConfigSchema.safeParse(run({ trace: v })).success, JSON.stringify(v)).toBe(false);
    expect(RunConfigSchema.safeParse(run({ tracing: false })).success).toBe(false);
  });
});

describe('SpanSchema (E7: only whitelisted keys exist)', () => {
  it('happy-path: a minimal and a full span pass', () => {
    expect(SpanSchema.safeParse(span()).success).toBe(true);
    expect(SpanSchema.safeParse(span({ 'http.method': 'GET', 'http.route': '/x', 'http.status_code': 204, 'db.system': 'sqlite', 'db.statement': 'SELECT ?' })).success).toBe(true);
  });
  it('E7: every attribute the raw instrumentation produces but we must not keep is refused', () => {
    for (const k of ['url.query', 'url.path', 'url.full', 'user_agent.original', 'http.request.header.x', 'http.request.body', 'db.query.parameter.0', 'db.query.text', 'http.request.method', 'http.response.status_code']) {
      expect(SpanSchema.safeParse(span({ [k]: 'v' })).success, k).toBe(false);
    }
  });
  it('E7: the schema has exactly the 13 whitelisted keys', () => {
    expect(Object.keys(SpanSchema.shape).sort()).toEqual(
      ['traceId', 'spanId', 'parentId', 'name', 'kind', 'startNs', 'durationMs', 'status', 'http.method', 'http.route', 'http.status_code', 'db.system', 'db.statement'].sort(),
    );
  });
});

describe('diagnostic codes of M3.2 (pinned)', () => {
  it('span.invalid is info and hook.failed is warn (A-M3-15); limit.hit stays warn', () => {
    expect(DIAGNOSTIC_SEVERITY['span.invalid']).toBe('info');
    expect(DIAGNOSTIC_SEVERITY['hook.failed']).toBe('warn');
    expect(DIAGNOSTIC_SEVERITY['limit.hit']).toBe('warn');
    expect(DIAGNOSTIC_SEVERITY['app.unsupported']).toBe('error');
  });
});
