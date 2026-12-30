// u12-error-place (spec 12.5, P2): a recording after the patch that holds a client error WITHOUT A PLACE (no nodeId, and no file or no line)
// proves nothing: the verdict is `held` with the new reason `recording.unplacedError` (once). Other reasons are counted as before.
// Fake seams, the real findings engine, a real temp copy (as in m44b-u11-verify.test.ts).
// The question "did the old code say `verified` for a patch that still errors without a place?" is answered by the first test on the old source.
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFindings } from '../../findings/src/index.ts';
import { FixAttemptSchema } from '../../schema/src/index.ts';
import type { RuntimeRecording } from '../../schema/src/index.ts';
import { verifyCandidate } from '../src/verify.ts';
import { API_FILE, DELETE_FLOW, TEAM_CHAT_API, copingRecording, goldenRecording, readFile, teamChatFinding, teamChatGraph, testRun, tmp, useCleanGitEnv, writeFile } from './helpers.ts';

useCleanGitEnv();

const OK = () => testRun([{ id: 'a.test.js::t1', status: 'pass' }]);
const JSON_MSG = "SyntaxError: Failed to execute 'json' on 'Response': Unexpected end of JSON input";

async function project(): Promise<string> {
  const root = await tmp('atlas-u12-');
  await mkdir(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), await readFile(TEAM_CHAT_API, 'utf8'));
  await writeFile(join(root, 'package.json'), '{"name":"root"}\n');
  await writeFile(join(root, 'client', 'package.json'), '{"name":"client"}\n');
  return root;
}
/** the recording AFTER the patch is `after` (built from the coping golden) */
async function verdict(after: (r: RuntimeRecording) => void | null, patchedRun = OK()) {
  const root = await project();
  const rec = await copingRecording();
  const none = after(rec) === null; // `after` may answer null: the recorder gave no recording at all
  const deps: any = {
    now: () => 1_764_374_400_000,
    copyProject: async (rootAbs: string, base: string) => {
      await mkdir(base, { recursive: true });
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      return { base, dir, files: [], bytes: 0, diagnostics: [] };
    },
    runTests: async () => patchedRun,
    recordApp: async () => (none ? null : rec),
    analyze: async () => ({ graph: await teamChatGraph(), diagnostics: [], stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 } }),
    findFindings: (i: any) => findFindings(i),
  };
  const out = await verifyCandidate({ rootAbs: root, finding: await teamChatFinding(), candidateId: 'guard-status', baseline: OK(), recording: await goldenRecording() }, deps);
  expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
  return out.attempt;
}
const ownFlow = (r: RuntimeRecording) => r.flows.find((f) => f.flowId === DELETE_FLOW)!;
const count = (a: string[], c: string): number => a.filter((x) => x === c).length;

describe('u12 P2: an error without a place after the patch is not proof', () => {
  it('P2 RED: the DELETE flow still has ONE error, but it lost its place (message names JSON) -> held [recording.unplacedError], not verified', async () => {
    const a = await verdict((r) => {
      ownFlow(r).clientErrors = [{ message: JSON_MSG }];
    });
    expect(a.result).toBe('held');
    expect(a.heldBecause).toContain('recording.unplacedError');
    expect(count(a.heldBecause, 'recording.unplacedError')).toBe(1);
  });
  it('P2 RED: an unplaced error whose text does NOT name JSON -> held [recording.unplacedError] and nothing else', async () => {
    const a = await verdict((r) => {
      ownFlow(r).clientErrors = [{ message: 'TypeError: x is not a function' }];
    });
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['recording.unplacedError']);
  });
  it('P2 RED: file but no line is unplaced too', async () => {
    const a = await verdict((r) => {
      ownFlow(r).clientErrors = [{ message: 'TypeError: boom', file: 'client/src/api.js' }];
    });
    expect(a.heldBecause).toEqual(['recording.unplacedError']);
  });
  it('P2 RED: three unplaced errors in two flows -> the reason is listed ONCE; the other reasons (new error in another flow) are still counted', async () => {
    const a = await verdict((r) => {
      ownFlow(r).clientErrors = [{ message: 'one boom' }, { message: 'two boom' }];
      r.flows.push({ actionId: 'a9', flowId: null, steps: [], clientErrors: [{ message: 'three boom' }] });
    });
    expect(a.result).toBe('held');
    expect(count(a.heldBecause, 'recording.unplacedError')).toBe(1);
    expect(a.heldBecause.some((x) => x.startsWith('recording.newError:'))).toBe(true);
  });
  it('P2 GREEN control: no client error after the patch -> verified (nothing changed)', async () => {
    const a = await verdict(() => undefined);
    expect(a.result).toBe('verified');
    expect(a.heldBecause).toEqual([]);
  });
  it('P2 GREEN control: an error WITH a file and a line (no nodeId), no more than before -> not unplaced -> verified', async () => {
    const a = await verdict((r) => {
      ownFlow(r).clientErrors = [{ message: 'TypeError: boom', file: 'client/src/other.js', line: 4 }];
    });
    expect(a.heldBecause).not.toContain('recording.unplacedError');
  });
});

// ronde 3 (G1): a truncated recording is `recording.failed`; when it also holds an error without a place, `recording.unplacedError` follows, once.
describe('u12 G1: a truncated recording still reports an error without a place', () => {
  it('G1 RED: truncated + one error with no place -> exactly [recording.failed, recording.unplacedError]', async () => {
    const a = await verdict((r) => {
      r.truncated = true;
      ownFlow(r).clientErrors = [{ message: 'TypeError: boom' }];
    });
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['recording.failed', 'recording.unplacedError']);
  });
  it('G1 RED: truncated + several errors with no place in different flows -> the reason appears once', async () => {
    const a = await verdict((r) => {
      r.truncated = true;
      ownFlow(r).clientErrors = [{ message: 'one boom' }, { message: 'two boom', file: 'client/src/api.js' }];
      r.flows.push({ actionId: 'a9', flowId: null, steps: [], clientErrors: [{ message: 'three boom' }] });
    });
    expect(count(a.heldBecause, 'recording.unplacedError')).toBe(1);
    expect(a.heldBecause).toEqual(['recording.failed', 'recording.unplacedError']);
  });
  it('G1 GREEN control: truncated + only errors WITH a place -> exactly [recording.failed]', async () => {
    const a = await verdict((r) => {
      r.truncated = true;
      ownFlow(r).clientErrors = [{ message: 'TypeError: boom', file: 'client/src/other.js', line: 4 }, { message: 'on a node', nodeId: 'client:x' }];
    });
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['recording.failed']);
  });
  it('G1 GREEN control: no recording at all (null) -> exactly [recording.failed]', async () => {
    const a = await verdict(() => null);
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['recording.failed']);
  });
  it.each([{ file: 'client/src/api.js' }, { line: 18 }])('G1: an error on load with only %j is still unplaced', async (place) => {
    const a = await verdict((r) => {
      r.truncated = true;
      r.flows.unshift({ actionId: 'a0', flowId: null, steps: [], clientErrors: [{ message: 'TypeError: load', ...place }] });
    });
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['recording.failed', 'recording.unplacedError']);
  });
  it('G1: a broken test stays before the recording reasons, even with unplaced errors in several flows', async () => {
    const a = await verdict((r) => {
      r.truncated = true;
      ownFlow(r).clientErrors = [{ message: 'TypeError: delete', file: 'client/src/api.js' }];
      r.flows.push({ actionId: 'a0', flowId: null, steps: [], clientErrors: [{ message: 'TypeError: load', line: 18 }] });
    }, testRun([{ id: 'a.test.js::t1', status: 'fail' }]));
    expect(a.result).toBe('held');
    expect(a.heldBecause).toEqual(['tests.broke:a.test.js::t1', 'recording.failed', 'recording.unplacedError']);
  });
});
