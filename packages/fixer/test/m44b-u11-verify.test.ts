// u11-m44b-fixes (spec 12.4): B2 (A-M4.4-28) a test that PASSED before must still be in the run after the patch, else `tests.unavailable`;
// B1 (A-M4.4-27) a baseline from the caller is only reused when it was made in the SAME folder as the tests after the patch.
// Fake seams only; the copy of the project is a real temp copy (as in review-verify.test.ts).
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { cp, mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFindings } from '../../findings/src/index.ts';
import { FixAttemptSchema } from '../../schema/src/index.ts';
import type { Diagnostic, TestRun } from '../../schema/src/index.ts';
import { verifyCandidate } from '../src/verify.ts';
import { API_FILE, IS_WINDOWS, TEAM_CHAT_API, copingRecording, goldenRecording, readFile, rm, seenText, teamChatFinding, teamChatGraph, testRun, tmp, useCleanGitEnv, writeFile } from './helpers.ts';

useCleanGitEnv();

const T1 = 'a.test.js::t1';
const T2 = 'a.test.js::t2';
const OK = (): TestRun =>
  testRun([
    { id: T1, status: 'pass' },
    { id: T2, status: 'pass' },
  ]);
const MISSING: Diagnostic = { code: 'run.reportMissing', severity: 'error', args: [1, '', 'first', 'missing'] };

/** root has a package.json, and so has `client` (the package of the finding's file): tests root = <root>/client */
async function project(): Promise<string> {
  const root = await tmp('atlas-u11-');
  await mkdir(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), await readFile(TEAM_CHAT_API, 'utf8'));
  await writeFile(join(root, 'package.json'), '{"name":"root"}\n');
  await writeFile(join(root, 'client', 'package.json'), '{"name":"client"}\n');
  return root;
}

interface Seen {
  rootDir: string;
  patched: boolean;
}
function rig(root: string, tests: (s: Seen, n: number) => TestRun | Promise<TestRun>) {
  const orig = readFile(join(root, API_FILE), 'utf8');
  const seen: Seen[] = [];
  const c = { record: 0, analyze: 0, find: 0 };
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
      const s: Seen = { rootDir: o.rootDir, patched: (await seenText(o)) !== (await orig) };
      seen.push(s);
      return tests(s, seen.length);
    },
    recordApp: async () => {
      c.record++;
      return copingRecording();
    },
    analyze: async () => {
      c.analyze++;
      return { graph: await teamChatGraph(), diagnostics: [], stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 } };
    },
    findFindings: (i: any) => {
      c.find++;
      return findFindings(i);
    },
  };
  return { deps, seen, c };
}
const vopts = async (root: string, extra: Record<string, unknown> = {}): Promise<any> => ({
  rootAbs: root,
  finding: await teamChatFinding(),
  candidateId: 'guard-status',
  baseline: OK(),
  recording: await goldenRecording(),
  ...extra,
});

describe('B2 / A-M4.4-28: a baseline-pass test that is missing after the patch is `tests.unavailable`', () => {
  it('AC3 the run after the patch has tests [] + run.reportMissing => held [tests.unavailable], nothing is recorded', async () => {
    const root = await project();
    const { deps, c } = rig(root, (s) => (s.patched ? testRun([], { diagnostics: [MISSING] }) : OK()));
    const steps: string[] = [];
    const out = await verifyCandidate(await vopts(root, { onStep: (s: string) => steps.push(s) }), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
    expect(out.attempt.diff.length).toBeGreaterThan(0); // the held attempt still shows what was tried
    expect(out.newText).not.toBe('');
    expect(c.record + c.analyze + c.find).toBe(0);
    expect(steps).not.toContain('record');
  });

  it('AC4 one baseline-pass test is missing after the patch (t2 gone, t1 still passes) => held [tests.unavailable]', async () => {
    const root = await project();
    const { deps, c } = rig(root, (s) => (s.patched ? testRun([{ id: T1, status: 'pass' }]) : OK()));
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
    expect(c.record).toBe(0);
  });

  it('a truncated run (limit.hit, fewer tests than the baseline) => held [tests.unavailable]', async () => {
    const root = await project();
    const { deps } = rig(root, (s) =>
      s.patched ? testRun([{ id: T1, status: 'pass' }], { truncated: true, diagnostics: [{ code: 'limit.hit', severity: 'warn', args: ['tests', 1] }] }) : OK(),
    );
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
  });

  it('the old path stays: a test that FAILS now is `tests.broke:<id>` (not unavailable), the rest of the checks still run', async () => {
    const root = await project();
    const { deps, c } = rig(root, (s) =>
      s.patched
        ? testRun([
            { id: T1, status: 'pass' },
            { id: T2, status: 'fail' },
          ])
        : OK(),
    );
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual([`tests.broke:${T2}`]);
    expect(c.record).toBe(1);
  });

  it('a baseline-pass test that is skipped / flaky now is still PRESENT: not unavailable (only pass -> fail is blamed, as before)', async () => {
    const root = await project();
    const { deps } = rig(root, (s) =>
      s.patched
        ? testRun([
            { id: T1, status: 'skipped' },
            { id: T2, status: 'flaky' },
          ])
        : OK(),
    );
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.heldBecause).toEqual([]);
    expect(out.attempt.result).toBe('verified');
  });

  it('baseline tests that did not pass (fail / skipped) may be absent after the patch: not unavailable', async () => {
    const root = await project();
    const base = testRun([
      { id: T1, status: 'pass' },
      { id: T2, status: 'fail' },
      { id: 'a.test.js::t3', status: 'skipped' },
    ]);
    const { deps } = rig(root, (s) => (s.patched ? testRun([{ id: T1, status: 'pass' }]) : base));
    const out = await verifyCandidate(await vopts(root, { baseline: base }), deps);
    expect(out.attempt.heldBecause).toEqual([]);
    expect(out.attempt.result).toBe('verified');
  });

  it('new tests after the patch (more than the baseline) do not hold it', async () => {
    const root = await project();
    const { deps } = rig(root, (s) =>
      s.patched
        ? testRun([
            { id: T1, status: 'pass' },
            { id: T2, status: 'pass' },
            { id: 'a.test.js::t9', status: 'pass' },
          ])
        : OK(),
    );
    const out = await verifyCandidate(await vopts(root), deps);
    expect(out.attempt.result).toBe('verified');
  });
});

describe('B1 / A-M4.4-27: the baseline of the caller is reused only when it was made in the same folder as the tests after the patch', () => {
  const OTHER = (): TestRun => testRun([{ id: 'root.test.js::r1', status: 'pass' }]); // what a run at the project ROOT looks like
  /** the package run: baseline = t1 pass; after the patch t1 fails (a regression in the package that the root run knows nothing about) */
  const pkgRun = (s: Seen): TestRun => (s.patched ? testRun([{ id: T1, status: 'fail' }]) : testRun([{ id: T1, status: 'pass' }]));

  it('AC1 a baseline from ANOTHER folder (the project root) is ignored: the baseline is run in the package folder, and the regression is `tests.broke`', async () => {
    const root = await project();
    const { deps, seen } = rig(root, pkgRun);
    const steps: string[] = [];
    const out = await verifyCandidate(await vopts(root, { baseline: OTHER(), baselineDir: root, onStep: (s: string) => steps.push(s) }), deps);
    expect(steps).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
    expect(seen.map((s) => [s.rootDir, s.patched])).toEqual([
      [join(root, 'client'), false],
      [join(root, 'client'), true],
    ]);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual([`tests.broke:${T1}`]);
  });

  it('AC1 a baseline from another folder is ignored even when it is unusable (no runner): the package baseline decides, the candidate is verified', async () => {
    const root = await project();
    const { deps, seen } = rig(root, () => testRun([{ id: T1, status: 'pass' }]));
    const out = await verifyCandidate(await vopts(root, { baseline: testRun([], { runner: null }), baselineDir: root }), deps);
    expect(seen).toHaveLength(2); // own baseline + patched
    expect(out.attempt.result).toBe('verified');
  });

  it('AC1 a baseline from the SAME folder is reused: one run only (the patched one), no `baseline` step', async () => {
    const root = await project();
    const { deps, seen } = rig(root, pkgRun);
    const steps: string[] = [];
    const out = await verifyCandidate(
      await vopts(root, { baseline: testRun([{ id: T1, status: 'pass' }]), baselineDir: join(root, 'client'), onStep: (s: string) => steps.push(s) }),
      deps,
    );
    expect(steps).not.toContain('baseline');
    expect(seen.map((s) => s.patched)).toEqual([true]);
    expect(out.attempt.heldBecause).toEqual([`tests.broke:${T1}`]);
  });

  it.skipIf(IS_WINDOWS)('a baselineDir that is a symlink to the package folder (same realpath) counts as the same folder', async () => {
    const root = await project();
    const link = join(await tmp('atlas-u11-ln-'), 'pkg-link');
    await symlink(join(root, 'client'), link);
    const { deps, seen } = rig(root, pkgRun);
    await verifyCandidate(await vopts(root, { baseline: testRun([{ id: T1, status: 'pass' }]), baselineDir: link }), deps);
    expect(seen.map((s) => s.patched)).toEqual([true]);
  });

  it('a baselineDir that does not exist (cannot be proven the same) is ignored: the baseline is run here', async () => {
    const root = await project();
    const { deps, seen } = rig(root, pkgRun);
    await verifyCandidate(await vopts(root, { baseline: OTHER(), baselineDir: join(root, 'no-such-folder') }), deps);
    expect(seen.map((s) => s.patched)).toEqual([false, true]);
  });

  it('a tests root that IS the project root (no package.json in the package): a baseline from the root is reused', async () => {
    const root = await project();
    await rm(join(root, 'client', 'package.json'));
    const { deps, seen } = rig(root, () => OK());
    await verifyCandidate(await vopts(root, { baseline: OK(), baselineDir: root }), deps);
    expect(seen.map((s) => [s.rootDir, s.patched])).toEqual([[root, true]]);
  });
});
