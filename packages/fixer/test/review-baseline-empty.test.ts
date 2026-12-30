// M4.4b tests-first (tester): A-M4.4-17 / L-8. A baseline run with ZERO tests, or with no test that passed, is unusable:
// held, exactly ['tests.unavailable'], no recording step. RED ON PURPOSE until verify.ts has the rule.
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFindings } from '../../findings/src/index.ts';
import { FixAttemptSchema } from '../../schema/src/index.ts';
import type { TestRun } from '../../schema/src/index.ts';
import { verifyCandidate } from '../src/verify.ts';
import { API_FILE, copingRecording, goldenRecording, mkdir as mk, readFile, teamChatFinding, teamChatGraph, testRun, tmp, TEAM_CHAT_API, useCleanGitEnv, writeFile } from './helpers.ts';

useCleanGitEnv();

async function project(): Promise<string> {
  const root = await tmp('atlas-be-');
  await mk(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), await readFile(TEAM_CHAT_API, 'utf8'));
  await writeFile(join(root, 'package.json'), '{"name":"p"}\n');
  return root;
}
const calls = { record: 0, analyze: 0, find: 0, tests: 0 };
function deps(over: Record<string, (...a: any[]) => any> = {}): any {
  calls.record = calls.analyze = calls.find = calls.tests = 0;
  return {
    now: () => 1_764_374_400_000,
    copyProject: async (rootAbs: string, base: string) => {
      await mkdir(base, { recursive: true });
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      return { base, dir, files: [], bytes: 0, diagnostics: [] };
    },
    runTests: async () => {
      calls.tests++;
      return testRun([{ id: 'a.test.js::t1', status: 'pass' }]);
    },
    recordApp: async () => {
      calls.record++;
      return copingRecording();
    },
    analyze: async () => {
      calls.analyze++;
      return { graph: await teamChatGraph(), diagnostics: [], stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 } };
    },
    findFindings: (i: any) => {
      calls.find++;
      return findFindings(i);
    },
    ...over,
  };
}
const vopts = async (root: string, extra: Record<string, unknown> = {}): Promise<any> => ({
  rootAbs: root,
  finding: await teamChatFinding(),
  candidateId: 'guard-status',
  baseline: testRun([{ id: 'a.test.js::t1', status: 'pass' }]),
  recording: await goldenRecording(),
  ...extra,
});

const unusable: Record<string, () => TestRun> = {
  'zero tests (runner ran, found nothing)': () => testRun([]),
  'only failing tests': () => testRun([{ id: 'a::1', status: 'fail' }, { id: 'a::2', status: 'fail' }]),
  'only skipped and todo tests': () => testRun([{ id: 'a::1', status: 'skipped' }, { id: 'a::2', status: 'todo' }]),
  'only flaky tests (F-36: only a plain `pass` counts as proof)': () => testRun([{ id: 'a::1', status: 'flaky' }]),
};

describe('A-M4.4-17 (L-8): a baseline that proves nothing is unusable', () => {
  for (const [name, mk2] of Object.entries(unusable)) {
    it(`A-M4.4-17 GIVEN baseline with ${name}: held, exactly [tests.unavailable], no record/analyze/findFindings, no patched test run`, async () => {
      const root = await project();
      const steps: string[] = [];
      const out = await verifyCandidate(await vopts(root, { baseline: mk2(), onStep: (s: string) => steps.push(s) }), deps());
      expect(out.attempt.result).toBe('held');
      expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
      expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
      expect(calls.record).toBe(0);
      expect(calls.analyze).toBe(0);
      expect(calls.find).toBe(0);
      expect(calls.tests).toBe(0);
      expect(steps).not.toContain('record');
      expect(steps).not.toContain('compare');
    });

    it(`A-M4.4-17 baseline=null and the unpatched run has ${name}: held, exactly [tests.unavailable], the patched tests/record never run`, async () => {
      const root = await project();
      const out = await verifyCandidate(await vopts(root, { baseline: null }), deps({ runTests: async () => { calls.tests++; return mk2(); } }));
      expect(out.attempt.result).toBe('held');
      expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
      expect(calls.tests).toBe(1); // only the baseline run
      expect(calls.record).toBe(0);
      expect(calls.analyze).toBe(0);
    });
  }

  it('A-M4.4-17 control: one passing test among failing ones is a usable baseline (verified path still works)', async () => {
    const root = await project();
    const base = testRun([{ id: 'a::1', status: 'pass' }, { id: 'a::2', status: 'fail' }]);
    const out = await verifyCandidate(await vopts(root, { baseline: base }), deps({
      runTests: async () => testRun([{ id: 'a::1', status: 'pass' }]),
      findFindings: () => ({ findings: [] }),
    }));
    expect(out.attempt.heldBecause).not.toContain('tests.unavailable');
    expect(calls.record).toBe(1);
  });
});
