/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: rider R4-1 / E157. The helper `diag.ts` (written by the tester: it lives in the TEST code, as the e2e tests that use it do) is proven with a
// deliberately failing fake: the message has every field the spec lists, and never the token or a machine path. The two real-recorder e2e tests
// (`e2e.test.ts`, `web/test/e2e/ui.e2e.test.ts`) use `withFacts`/`gatherFacts` around "the finding turns into rec".
// This file is GREEN on purpose from the start (the helper is test code, not a coder deliverable): see 03-tests.md F-R2.
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO } from './helpers.ts';
import { failureMessage, gatherFacts, redact, tapStderr, withFacts } from './diag.ts';

const TOKEN = 'Zr0cHq3wUo9X1y2P4mN5bV6cK7jH8gF9dS0aQ1wE2rT'; // 43 chars, base64url
const ROOT = join(tmpdir(), 'atlas-srv-t-AbC123', 'team-chat');
const SECRETS = [TOKEN, ROOT];

/** a fake server that is having a bad day: the record job failed, the recording is thin and has diagnostics, stderr leaked a token and a path */
const failing = (over: Record<string, { status: number; body: any }> = {}) => async (path: string): Promise<{ status: number; body: any }> => {
  const table: Record<string, { status: number; body: any }> = {
    '/api/jobs/j7': { status: 200, body: { id: 'j7', kind: 'record', status: 'failed', step: 'record', error: { code: 'app.startFailed', args: [ROOT] } } },
    '/api/recording': {
      status: 200,
      body: {
        recording: {
          diagnostics: [{ code: 'action.failed', severity: 'warn', args: [] }, { code: 'limit.hit', severity: 'warn', args: [ROOT] }, { code: 'net.blocked', severity: 'info', args: [] }],
          actions: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
          flows: [{ steps: [{ durationMs: 12.34 }, { durationMs: 300 }], clientErrors: [{ message: 'x' }] }, { steps: [{ durationMs: 5 }], clientErrors: [] }],
        },
      },
    },
    ...over,
  };
  return table[path] ?? { status: 404, body: { error: { code: 'not.found', args: [] } } };
};
const STDERR = [`UI: started with token ${TOKEN}\n`, `recorder: opening ${ROOT}/client/src/api.js failed\n`, 'GET /api/recording 404\n', 'limit.hit\n'];

describe('E157 failureMessage with a deliberately failing fake', () => {
  it('happy-path: the message names the last job (status, step, error code), the diagnostic codes, the number of observations, the durations and the stderr tail', async () => {
    const f = await gatherFacts({ getJson: failing(), jobId: 'j7', stderr: STDERR, secrets: SECRETS });
    const m = failureMessage('the finding did not turn into rec within 170 s', f, SECRETS);
    expect(m).toContain('the finding did not turn into rec within 170 s');
    expect(m).toMatch(/last job: status=failed step=record error=app\.startFailed/);
    for (const code of ['action.failed', 'limit.hit', 'net.blocked']) expect(m).toContain(code);
    expect(m).toMatch(/observations: actions=3 flows=2 steps=3 clientErrors=1/);
    expect(m).toMatch(/durations \(ms\): 12\.3, 300, 5/);
    expect(m).toContain('GET /api/recording 404');
    expect(m).toMatch(/server stderr \(last 4 lines\)/);
  });

  it('E157 no token and no machine path anywhere in the message: not in the stderr tail, not in job args, not in diagnostics', async () => {
    const f = await gatherFacts({ getJson: failing(), jobId: 'j7', stderr: STDERR, secrets: SECRETS });
    const m = failureMessage('x', f, SECRETS);
    for (const bad of [TOKEN, ROOT, tmpdir(), homedir(), process.cwd(), REPO, 'atlas-srv-t-AbC123']) expect(m.includes(bad), `leaked ${bad}`).toBe(false);
    expect(m).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(m).not.toMatch(/(?:\/[\w.@~+-]+){3,}/);
  });

  it('E157 a recording that is missing (404 not.ready) or a job that cannot be read says so instead of inventing numbers', async () => {
    const f = await gatherFacts({ getJson: async () => ({ status: 404, body: { error: { code: 'not.ready', args: [] } } }), jobId: 'j7', stderr: [], secrets: SECRETS });
    const m = failureMessage('x', f, SECRETS);
    expect(m).toContain('last job: unknown');
    expect(m).toMatch(/recording: none \(HTTP 404 not\.ready\)/);
    expect(m).toMatch(/server stderr \(last 0 lines\)/);
    const g = await gatherFacts({ getJson: async () => { throw new Error('socket hang up'); }, jobId: 'j7', stderr: ['a\n'], secrets: SECRETS });
    expect(failureMessage('x', g, SECRETS)).toMatch(/recording: could not be read/);
  });

  it('only the last 20 stderr lines are kept and every line is cut at 300 characters', async () => {
    const many = Array.from({ length: 50 }, (_, i) => `line ${i} ${'y'.repeat(500)}\n`);
    const f = await gatherFacts({ getJson: failing(), jobId: 'j7', stderr: many, secrets: SECRETS });
    expect(f.stderrTail).toHaveLength(20);
    expect(f.stderrTail[0]).toContain('line 30');
    expect(f.stderrTail.every((l) => l.length <= 300)).toBe(true);
  });

  it('redact() hides the secrets in plain, JSON-escaped, URL-encoded and slash-swapped forms, and any token-shaped word or absolute path', () => {
    const win = 'C:\\Users\\me\\proj';
    const out = redact(`a ${TOKEN} b ${JSON.stringify(win)} c ${win.replace(/\\/g, '/')} d ${encodeURI('/home/me/my proj/x')} e /opt/some/where/file.js f`, [TOKEN, win, '/home/me/my proj']);
    expect(out).not.toContain(TOKEN);
    expect(out).not.toMatch(/Users|home\/me|opt\/some/);
  });
});

describe('E157 withFacts and tapStderr', () => {
  it('a failing step is rethrown with the facts in the message and the original error as the cause; a passing step returns its value untouched', async () => {
    expect(await withFacts('w', async () => 41 + 1, async () => { throw new Error('never called'); }, SECRETS)).toBe(42);
    const orig = new Error('timed out waiting for: the finding turns into rec');
    const err: any = await withFacts('record e2e', async () => { throw orig; }, async () => gatherFacts({ getJson: failing(), jobId: 'j7', stderr: STDERR, secrets: SECRETS }), SECRETS).catch((e) => e);
    expect(err.message).toContain('timed out waiting for: the finding turns into rec');
    expect(err.message).toContain('action.failed');
    expect(err.message.includes(TOKEN)).toBe(false);
    expect(err.cause).toBe(orig);
  });

  it('when the facts cannot be gathered the original failure still comes out (and says so), redacted', async () => {
    const err: any = await withFacts('w', async () => { throw new Error(`boom ${TOKEN}`); }, async () => { throw new Error('gather failed'); }, SECRETS).catch((e) => e);
    expect(err.message).toContain('boom');
    expect(err.message).toContain('could not be gathered');
    expect(err.message.includes(TOKEN)).toBe(false);
  });

  it('tapStderr collects what the process writes while it is on, passes it through, and restores `write` on stop()', () => {
    const before = process.stderr.write;
    const tap = tapStderr();
    process.stderr.write('R4-1 probe line\n');
    expect(tap.lines()).toContain('R4-1 probe line');
    tap.stop();
    expect(process.stderr.write).toBe(before);
    process.stderr.write('R4-1 after stop\n');
    expect(tap.lines()).not.toContain('R4-1 after stop');
  });
});
