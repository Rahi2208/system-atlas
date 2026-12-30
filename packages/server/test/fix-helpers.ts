/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): helpers for the fix/apply tests. Nothing here is production code.
// PINNED SEAMS (F-37): `Deps.verifyCandidate(opts, vdeps)` and `Deps.applyAttempt(opts)` have the signatures of the packages/fixer functions.
// The default is the real library function; a test passes fakes.
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AtlasError } from '@system-atlas/schema';
import type { Deps } from '../src/index.ts';
import { REPO, RECORDER_MODULES, call, freePort, deferred, goldenRecording, json, postJob, waitFor, waitJob, finished } from './helpers.ts';
import type { Deferred, Started } from './helpers.ts';

export const me = (s: Started): { port: number; token: string } => ({ port: s.srv.port, token: s.srv.token });
export const NEWTEXT = 'SECRET_NEWTEXT_MARKER_7f3a // return null;\n';
export const BASE_SHA = 'ab'.repeat(32);
export const BRANCH = 'atlas/fix-1';
export const COMMIT = 'c0ffee'.padEnd(40, '1');

export interface FakeAttemptOpts {
  result?: 'verified' | 'held';
  heldBecause?: string[];
  diff?: { kind: 'ctx' | 'add' | 'del'; text: string }[];
  id?: string;
}
let n = 0;
export function fakeOutput(opts: any, o: FakeAttemptOpts = {}): { attempt: any; newText: string; baseSha256: string } {
  const result = o.result ?? 'verified';
  return {
    attempt: {
      id: o.id ?? `fix-fake${String(++n).padStart(6, '0')}`,
      findingId: opts.finding.id,
      candidateId: opts.candidateId,
      result,
      heldBecause: o.heldBecause ?? (result === 'held' ? ['finding.remains'] : []),
      file: opts.finding.file,
      diff: o.diff ?? [
        { kind: 'ctx', text: '  const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });' },
        { kind: 'add', text: '  if (res.status === 204) return null;' },
        { kind: 'ctx', text: '  return res.json();' },
      ],
      createdAt: 1_764_374_400_000 + n,
    },
    newText: NEWTEXT,
    baseSha256: BASE_SHA,
  };
}

export interface FixLab {
  deps: Partial<Deps>;
  verifyCalls: { opts: any; vdeps: any }[];
  applyCalls: any[];
  /** per call plan: what the next verifyCandidate does; default = verified */
  plan: ((opts: any, i: number) => Promise<any> | any)[];
  /** held until resolved (verify) */
  holdVerify?: Deferred<void>;
  holdApply?: Deferred<void>;
  /** the next apply throws this */
  applyError?: unknown;
  applyResult: { branch: string; commit: string; identity: 'user' | 'fallback' };
  /** steps each verify call reports through opts.onStep (default: all six, in order) */
  steps: string[];
}
export function fixLab(extra: Partial<Deps> = {}): FixLab {
  const l: FixLab = { deps: {}, verifyCalls: [], applyCalls: [], plan: [], applyResult: { branch: BRANCH, commit: COMMIT, identity: 'user' }, steps: ['copy', 'baseline', 'patch', 'tests', 'record', 'compare'] };
  const verifyCandidate = async (opts: any, vdeps: any): Promise<any> => {
    const i = l.verifyCalls.length;
    l.verifyCalls.push({ opts, vdeps });
    for (const s of l.steps) opts.onStep?.(s);
    if (l.holdVerify) {
      const h = l.holdVerify;
      await new Promise<void>((ok, bad) => {
        opts.signal?.addEventListener('abort', () => bad(new AtlasError('aborted')), { once: true });
        void h.promise.then(ok, bad);
      });
    }
    const p = l.plan[i];
    if (p) return p(opts, i);
    return fakeOutput(opts);
  };
  const applyAttempt = async (opts: any): Promise<any> => {
    l.applyCalls.push(opts);
    if (l.holdApply) await l.holdApply.promise;
    if (l.applyError !== undefined) {
      const e = l.applyError;
      l.applyError = undefined;
      throw e;
    }
    return { ...l.applyResult };
  };
  l.deps = { verifyCandidate, applyAttempt, ...extra } as unknown as Partial<Deps>;
  return l;
}

export const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
export { deferred };

/** record job + wait; returns the first `rec` finding of GET /api/findings */
export async function recordAndFind(s: Started): Promise<any> {
  const r = await postJob(me(s), 'record');
  const id = json(r).jobId as string;
  const job = await waitJob(me(s), id, finished, 'record done');
  if (job.status !== 'done') {
    throw new Error(`the golden recording job ended as ${job.status} (${job.error?.code ?? 'no error code'})`);
  }
  const f = json(await call(me(s), { path: '/api/findings' }));
  const rec = f.findings.find((x: any) => x.source === 'rec');
  if (!rec) {
    const codes = (job.diagnostics ?? []).map((diagnostic: { code: string }) => diagnostic.code);
    throw new Error(`the golden recording gave no rec finding (diagnostics: ${codes.join(', ') || 'none'})`);
  }
  return rec;
}
export const postFix = (s: Started, body: unknown): Promise<any> => call(me(s), { method: 'POST', path: '/api/fix', json: body });
export const postApply = (s: Started, body: unknown): Promise<any> => call(me(s), { method: 'POST', path: '/api/apply', json: body });
export const getFixes = async (s: Started): Promise<any> => call(me(s), { path: '/api/fixes' });
export async function runFix(s: Started, findingId: string, candidateId?: string): Promise<{ jobId: string; job: any }> {
  const r = await postFix(s, candidateId ? { findingId, candidateId } : { findingId });
  if (r.status !== 202) throw new Error(`POST /api/fix -> ${r.status} ${r.body}`);
  const jobId = json(r).jobId as string;
  const job = await waitJob(me(s), jobId, finished, 'fix job finished');
  return { jobId, job };
}
export const attemptsOf = async (s: Started): Promise<any[]> => json(await getFixes(s)).fixes;
export { goldenRecording, waitFor };

/**
 * Make a temp COPY of fixtures/team-chat able to run its REAL tests and its REAL recording offline (round 9, A-M4.4-26 item 4):
 *  - `<root>/node_modules`: the recorder's own express, better-sqlite3, vite, react, react-dom (what the recorder suite does), for `recordApp` (project root);
 *  - `<root>/client/node_modules/vitest`: the repo's vitest (checked: `vitest run` in a copy of `client` with only this link gives 1 pass + 1 fail offline),
 *    because the tests root of the fixer is `client` (A-M4.4-23) and the runner wants a node_modules THERE (an ancestor one is `deps.missing`).
 * Both folders are ignored by a `.gitignore` with `node_modules`.
 */
export async function linkTeamChatModules(root: string): Promise<void> {
  await mkdir(join(root, 'node_modules'), { recursive: true });
  for (const name of ['express', 'better-sqlite3', 'vite', 'react', 'react-dom']) await symlink(join(RECORDER_MODULES, name), join(root, 'node_modules', name), 'junction');
  await mkdir(join(root, 'client', 'node_modules'), { recursive: true });
  await symlink(await realpath(join(REPO, 'node_modules', 'vitest')), join(root, 'client', 'node_modules', 'vitest'), 'junction');
}

/**
 * Give a temp COPY of team-chat two free ports instead of 3001/5173, so a real recording in the parallel `server` project cannot collide with the recorder
 * suites that use the fixed ports (vitest.config.ts: only e2e files run alone). Rewrites three files of the COPY (run.json, client/package.json `dev`,
 * client/vite.config.js proxy). Returns the ports.
 */
export async function useFreePorts(root: string): Promise<{ server: number; client: number }> {
  const server = await freePort();
  let client = await freePort();
  while (client === server) client = await freePort();
  const sub = async (rel: string, pairs: [string, string][]): Promise<void> => {
    const p = join(root, ...rel.split('/'));
    let t = await readFile(p, 'utf8');
    for (const [a, b] of pairs) {
      if (!t.includes(a)) throw new Error(`fixture changed: ${rel} has no "${a}"`);
      t = t.split(a).join(b);
    }
    await writeFile(p, t);
  };
  await sub('.system-atlas/run.json', [['3001', String(server)], ['5173', String(client)]]);
  await sub('client/package.json', [['--port 5173', `--port ${client}`]]);
  await sub('client/vite.config.js', [['127.0.0.1:3001', `127.0.0.1:${server}`]]);
  return { server, client };
}
