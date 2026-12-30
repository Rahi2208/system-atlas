// M4.4a review-fix tests (tester): M-2 / A-M4.4-10 (node error), M-3 / A-M4.4-11 (baseline unavailable), M-4 / A-M4.4-12 (heldBecause cap).
// RED ON PURPOSE until verify.ts has these three rules. Fake seams only; the copy of the project is a real temp copy (as in verify.test.ts).
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFindings } from '../../findings/src/index.ts';
import { AtlasError, FixAttemptSchema } from '../../schema/src/index.ts';
import type { RuntimeRecording, TestRun } from '../../schema/src/index.ts';
import { verifyCandidate } from '../src/verify.ts';
import {
  API_FILE,
  DELETE_FLOW,
  DELETE_NODE,
  TEAM_CHAT_API,
  copingRecording,
  goldenRecording,
  mkdir as mk,
  readFile,
  seenText,
  teamChatFinding,
  teamChatGraph,
  testRun,
  tmp,
  useCleanGitEnv,
  writeFile,
} from './helpers.ts';

useCleanGitEnv();

const TESTS_OK = (): TestRun =>
  testRun([
    { id: 'a.test.js::t1', status: 'pass' },
    { id: 'a.test.js::t2', status: 'pass' },
  ]);

async function project(): Promise<string> {
  const root = await tmp('atlas-rproj-');
  await mk(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), await readFile(TEAM_CHAT_API, 'utf8'));
  await writeFile(join(root, 'package.json'), '{"name":"p"}\n');
  return root;
}

interface Calls {
  tests: boolean[]; // one entry per runTests call: was the file patched?
  record: number;
  analyze: number;
  find: number;
}
function rig(root: string, over: Record<string, (...a: any[]) => any> = {}) {
  const c: Calls = { tests: [], record: 0, analyze: 0, find: 0 };
  const orig = readFile(join(root, API_FILE), 'utf8');
  const deps: any = {
    now: () => 1_764_374_400_000,
    copyProject: async (rootAbs: string, base: string) => {
      await mkdir(base, { recursive: true });
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      return { base, dir, files: [], bytes: 0, diagnostics: [] };
    },
    runTests: async (o: any) => {
      c.tests.push((await seenText(o)) !== (await orig));
      return TESTS_OK();
    },
    recordApp: async () => {
      c.record++;
      return copingRecording();
    },
    analyze: async () => {
      c.analyze++;
      return {
        graph: await teamChatGraph(),
        diagnostics: [],
        stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 },
      };
    },
    findFindings: (i: any) => {
      c.find++;
      return findFindings(i);
    },
    ...over,
  };
  return { deps, c };
}
const vopts = async (root: string, extra: Record<string, unknown> = {}): Promise<any> => ({
  rootAbs: root,
  finding: await teamChatFinding(),
  candidateId: 'guard-status',
  baseline: TESTS_OK(),
  recording: await goldenRecording(),
  ...extra,
});
const noFindings = { findFindings: () => ({ findings: [] }) };

// ---------------------------------------------------------------- M-2
describe('M-2 / A-M4.4-10: a client error on the finding node holds the attempt (`recording.nodeError`)', () => {
  /** same number of errors in the DELETE flow as the golden (1), but another message, on the SAME node */
  const swapped = async (): Promise<RuntimeRecording> => {
    const rec = await copingRecording();
    rec.flows.find((f) => f.flowId === DELETE_FLOW)!.clientErrors = [
      { message: 'TypeError: Cannot read properties of null', nodeId: DELETE_NODE },
    ];
    return rec;
  };

  it('M-2 the golden has exactly one error on the node in the DELETE flow (fixture sanity)', async () => {
    const g = await goldenRecording();
    expect(
      g.flows
        .find((f) => f.flowId === DELETE_FLOW)!
        .clientErrors.filter((e) => e.nodeId === DELETE_NODE),
    ).toHaveLength(1);
  });

  it('M-2 same count, other message, same nodeId => held with exactly [recording.nodeError] (the per-flow count rule does NOT fire)', async () => {
    const root = await project();
    const { deps } = rig(root, { recordApp: swapped, ...noFindings });
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['recording.nodeError']);
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
  });

  it('M-2 the real engine path (no findFindings fake): the attempt is held and carries recording.nodeError', async () => {
    const root = await project();
    const { deps } = rig(root, { recordApp: swapped });
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('recording.nodeError');
  });

  it('M-2 the error may sit in a flow WITHOUT flowId, and is reported once however many errors are on the node', async () => {
    const root = await project();
    const recordApp = async () => {
      const rec = await copingRecording();
      rec.flows.push({
        actionId: 'a77',
        flowId: null,
        steps: [],
        clientErrors: [
          { message: 'x', nodeId: DELETE_NODE },
          { message: 'y', nodeId: DELETE_NODE },
        ],
      });
      return rec;
    };
    const base = await goldenRecording();
    base.flows.push({
      actionId: 'a77',
      flowId: null,
      steps: [],
      clientErrors: [
        { message: 'x', nodeId: DELETE_NODE },
        { message: 'y', nodeId: DELETE_NODE },
      ],
    });
    const { deps } = rig(root, { recordApp, ...noFindings });
    const out = await verifyCandidate(await vopts(root, { recording: base }), deps);
    expect(out.attempt.heldBecause.filter((h: string) => h === 'recording.nodeError')).toEqual([
      'recording.nodeError',
    ]);
    expect(out.attempt.result).toBe('held');
  });

  it('M-2 an error on ANOTHER node (same count as before) does not trigger nodeError', async () => {
    const root = await project();
    const recordApp = async () => {
      const rec = await copingRecording();
      rec.flows.find((f) => f.flowId === DELETE_FLOW)!.clientErrors = [
        { message: 'TypeError: other', nodeId: 'client:client/src/App.jsx#App' },
      ];
      return rec;
    };
    const { deps } = rig(root, { recordApp, ...noFindings });
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.heldBecause).toEqual([]);
    expect(out.attempt.result).toBe('verified');
  });

  it('M-2 happy-path control: a coping recording (no error on the node) stays verified', async () => {
    const root = await project();
    const { deps } = rig(root);
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('verified');
    expect(out.attempt.heldBecause).toEqual([]);
  });

  it('M-2 both rules can fire together: more errors on the node => recording.newError:<flow> AND recording.nodeError', async () => {
    const root = await project();
    const recordApp = async () => {
      const rec = await swapped();
      rec.flows
        .find((f) => f.flowId === DELETE_FLOW)!
        .clientErrors.push({ message: 'two', nodeId: DELETE_NODE });
      return rec;
    };
    const { deps } = rig(root, { recordApp, ...noFindings });
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.heldBecause).toContain(`recording.newError:${DELETE_FLOW}`);
    expect(out.attempt.heldBecause).toContain('recording.nodeError');
  });
});

// ---------------------------------------------------------------- M-3
describe('M-3 / A-M4.4-11: no usable baseline => held with tests.unavailable, nothing is recorded', () => {
  const baselineCases: Record<string, () => Promise<TestRun>> = {
    throws: async () => {
      throw new AtlasError('folder.unreadable');
    },
    plainThrow: async () => {
      throw new Error('boom /secret/path');
    },
    runnerNull: async () => testRun([], { runner: null }),
    timedOut: async () =>
      testRun([{ id: 'a::1', status: 'pass' }], { timedOut: true, exitCode: null }),
  };

  for (const [name, first] of Object.entries(baselineCases)) {
    it(`M-3 baseline=null and the UNPATCHED run ${name}: held, heldBecause is exactly [tests.unavailable], recordApp/analyze/findFindings are never called`, async () => {
      const root = await project();
      const { deps, c } = rig(root, {
        runTests: async (o: any) => {
          c.tests.push((await seenText(o)).includes('=== 204'));
          if (c.tests.length === 1) return first();
          return TESTS_OK();
        },
      });
      const steps: string[] = [];
      const out = await verifyCandidate(
        await vopts(root, { baseline: null, onStep: (s: string) => steps.push(s) }),
        deps,
      );
      expect(out.attempt.result).toBe('held');
      expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
      expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
      expect(JSON.stringify(out.attempt)).not.toContain('/secret/path');
      expect(c.record).toBe(0);
      expect(c.analyze).toBe(0);
      expect(c.find).toBe(0);
      expect(steps).not.toContain('record');
      expect(steps).not.toContain('compare');
    });
  }

  for (const name of ['runnerNull', 'timedOut']) {
    it(`M-3 a GIVEN baseline that is ${name} (runner: null / timedOut) is just as unusable: held, [tests.unavailable], no recording`, async () => {
      const root = await project();
      const { deps, c } = rig(root);
      const out = await verifyCandidate(
        await vopts(root, { baseline: await baselineCases[name]!() }),
        deps,
      );
      expect(out.attempt.result).toBe('held');
      expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
      expect(c.record).toBe(0);
      expect(c.analyze).toBe(0);
    });
  }

  it('M-3 a baseline that throws can no longer hide a break: even when the patched run fails every test, the verdict is still held (never verified)', async () => {
    const root = await project();
    const { deps, c } = rig(root, {
      runTests: async (o: any) => {
        const patched = (await seenText(o)).includes('=== 204');
        c.tests.push(patched);
        if (!patched) throw new Error('no baseline');
        return testRun([
          { id: 'a::1', status: 'fail' },
          { id: 'a::2', status: 'fail' },
        ]);
      },
    });
    const out = await verifyCandidate(await vopts(root, { baseline: null }), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('tests.unavailable');
  });

  it('M-3 control: a good baseline (given or run) and a good patched run stay verified, and the patched-run unavailable rule is unchanged (still [tests.unavailable] at the patched step)', async () => {
    const root = await project();
    const ok = await verifyCandidate(await vopts(root, { baseline: null }), rig(root).deps);
    expect(ok.attempt.result).toBe('verified');
    const { deps, c } = rig(root, {
      runTests: async (o: any) => {
        const patched = (await seenText(o)).includes('=== 204');
        c.tests.push(patched);
        if (patched) throw new Error('x');
        return TESTS_OK();
      },
    });
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.heldBecause).toContain('tests.unavailable');
    expect(c.record).toBe(0);
  });
});

// ---------------------------------------------------------------- M-4
describe('M-4 / A-M4.4-12: heldBecause never exceeds the 20 entries of the schema', () => {
  const FLOWS = 30;
  const TESTS = 30;
  /** worst case: 30 flows with MORE errors, 30 tests broken, and the finding stays */
  async function worst(flows = FLOWS, tests = TESTS) {
    const root = await project();
    const ids = Array.from({ length: tests }, (_, i) => `a.test.js::t${i}`);
    // A-M4.4-26 / A-M4.4-17: the baseline needs at least ONE test that passes (a run with zero tests is `tests.unavailable`), also for tests=0.
    // `a.test.js::steady` passes before and after, so it is never blamed and the counts below stay as they were.
    const steady = { id: 'a.test.js::steady', status: 'pass' as const };
    const baseline = testRun([steady, ...ids.map((id) => ({ id, status: 'pass' as const }))]);
    const base = await goldenRecording();
    const recordApp = async () => {
      const rec = await goldenRecording(); // the finding stays (the golden still shows the bug)
      for (let i = 0; i < flows; i++)
        rec.flows.push({
          actionId: `w${i}`,
          flowId: `request:GET /w${i}`,
          steps: [],
          clientErrors: [{ message: 'e', nodeId: 'client:client/src/App.jsx#App' }],
        });
      return rec;
    };
    const runTests = async (o: any) => {
      const patched = (await seenText(o)).includes('=== 204');
      return patched ? testRun([steady, ...ids.map((id) => ({ id, status: 'fail' as const }))]) : baseline;
    };
    const { deps } = rig(root, { recordApp, runTests });
    return verifyCandidate(await vopts(root, { baseline, recording: base }), deps);
  }

  it('M-4 worst case: at most 20 entries, the attempt parses with FixAttemptSchema', async () => {
    const out = await worst();
    expect(out.attempt.heldBecause.length).toBeLessThanOrEqual(20);
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
    expect(out.attempt.result).toBe('held');
  });

  it('M-4 the worst case has exactly the pinned shape: 10 tests.broke + .more:20, 5 recording.newError + .more:25, finding.remains, recording.nodeError (19 entries)', async () => {
    const out = await worst();
    const h = out.attempt.heldBecause as string[];
    expect(h.filter((x) => x.startsWith('tests.broke:'))).toHaveLength(10);
    expect(h).toContain('tests.broke.more:20');
    expect(
      h.filter(
        (x) =>
          /^recording\.newError:(?!.*\.more)/.test(x) && !x.startsWith('recording.newError.more'),
      ),
    ).toHaveLength(5);
    expect(h).toContain('recording.newError.more:25');
    expect(h).toContain('finding.remains');
    expect(h).toContain('recording.nodeError');
    expect(h).toHaveLength(19);
  });

  it('M-4 property: for any number of worse flows (0..40) and broken tests (0..40) the attempt parses; the .more:<n> counts add up', async () => {
    const grid = [0, 1, 4, 5, 6, 9, 10, 11, 20, 40];
    for (const f of grid)
      for (const t of [0, 3, 10, 11, 40]) {
        const out = await worst(f, t);
        const h = out.attempt.heldBecause as string[];
        expect(
          FixAttemptSchema.safeParse(out.attempt).success,
          `flows=${f} tests=${t}: ${h.length}`,
        ).toBe(true);
        const flowMore = h.find((x) => x.startsWith('recording.newError.more:'));
        const flowListed = h.filter((x) => x.startsWith('recording.newError:')).length;
        expect(flowListed + (flowMore ? Number(flowMore.split(':')[1]) : 0), `flows=${f}`).toBe(f);
        expect(flowListed).toBeLessThanOrEqual(5);
        expect(flowMore === undefined, `flows=${f}: .more only above 5`).toBe(f <= 5);
        const testMore = h.find((x) => x.startsWith('tests.broke.more:'));
        const testListed = h.filter((x) => x.startsWith('tests.broke:')).length;
        expect(testListed + (testMore ? Number(testMore.split(':')[1]) : 0), `tests=${t}`).toBe(t);
        expect(testMore === undefined, `tests=${t}: .more only above 10`).toBe(t <= 10);
      }
  }, 120_000);
});
