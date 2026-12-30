// M4.4a tests-first (tester): verify.ts `verifyCandidate` (+ `verifyFinding`, the B7 retry) with INJECTED fake deps.
// ROUND 9 (A-M4.4-22..24, F-15 is OVERRULED): the seams get the USER's folders plus an `overlay` (never a copy dir); only `analyze` runs on ONE small
// copy that holds the patched text. The old F-15 test was rewritten below (see decision-log "[tester] 2026-11-29 - M4.4b round 9 tests").
// Pinned readings: F-14 (verifyFinding), F-15 (what the seams receive, now: A-M4.4-22..24),
// F-16 (baseline step), F-17 (heldBecause rules: tests.unavailable, recording.failed, newError key, finding.remains), F-18 (abort is never "held"),
// F-19 (path refusals are held), F-20 (copy.tooLarge rejects).
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FixAttemptSchema } from '../../schema/src/index.ts';
import type { Finding, TestRun } from '../../schema/src/index.ts';
import { findFindings } from '../../findings/src/index.ts';
import { AtlasError } from '../../schema/src/index.ts';
import { oneHunk } from '../src/hunk.ts';
import { verifyCandidate, verifyFinding } from '../src/verify.ts';
import {
  API_FILE,
  DELETE_NODE,
  IS_WINDOWS,
  TEAM_CHAT_API,
  clone,
  copingRecording,
  goldenRecording,
  mkdir as mk,
  seenText,
  sha256,
  snapshot,
  teamChatFinding,
  teamChatGraph,
  testRun,
  thrown,
  tmp,
  treeHash,
  useCleanGitEnv,
  writeFile,
  lstat,
} from './helpers.ts';
import { symlink } from 'node:fs/promises';

const env = useCleanGitEnv(); // a private TMPDIR: the temp copy must vanish from it

const TESTS_OK = (): TestRun =>
  testRun([
    { id: 'a.test.js::t1', status: 'pass' },
    { id: 'a.test.js::t2', status: 'pass' },
  ]);

async function project(): Promise<{ root: string; orig: string }> {
  const root = await tmp('atlas-vproj-');
  const orig = await readFile(TEAM_CHAT_API, 'utf8');
  await mk(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), orig);
  await writeFile(join(root, 'package.json'), '{"name":"p"}\n');
  await writeFile(join(root, 'README.md'), 'hi\n');
  await mk(join(root, 'server'), { recursive: true });
  await writeFile(join(root, 'server', 'index.js'), 'export {};\n');
  return { root, orig };
}

interface Seen {
  rootDir: string;
  overlay?: { rel: string; text: string }[];
  trust?: unknown;
  patched: boolean;
  fileText: string;
  signal?: AbortSignal;
}
interface Rig {
  deps: any;
  copies: string[]; // every `base` handed to copyProject
  results: any[];
  tests: Seen[];
  records: Seen[];
  analyses: Seen[];
  finds: any[];
  order: string[];
}
function rig(root: string, orig: string, over: Record<string, (...a: any[]) => any> = {}): Rig {
  const r: Rig = {
    deps: {},
    copies: [],
    results: [],
    tests: [],
    records: [],
    analyses: [],
    finds: [],
    order: [],
  };
  const seen = async (o: any): Promise<Seen> => {
    const fileText = await seenText(o);
    return {
      rootDir: o.rootDir,
      overlay: o.overlay,
      trust: o.trust,
      patched: fileText !== orig,
      fileText,
      signal: o.signal,
    };
  };
  r.deps = {
    now: () => 1_764_374_400_000,
    copyProject: async (rootAbs: string, base: string) => {
      r.order.push('copyProject');
      r.copies.push(base);
      await mkdir(base, { recursive: true });
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      const res = { base, dir, files: [], bytes: 0, diagnostics: [] };
      r.results.push(res);
      return res;
    },
    runTests: async (o: any) => {
      const s = await seen(o);
      r.tests.push(s);
      r.order.push(s.patched ? 'tests' : 'baseline');
      return TESTS_OK();
    },
    recordApp: async (o: any) => {
      const s = await seen(o);
      r.records.push(s);
      r.order.push('record');
      return s.patched ? copingRecording() : goldenRecording();
    },
    analyze: async (o: any) => {
      const s = await seen(o);
      r.analyses.push(s);
      r.order.push('analyze');
      return {
        graph: await teamChatGraph(),
        diagnostics: [],
        stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 },
      };
    },
    findFindings: (i: any) => {
      r.finds.push(i);
      r.order.push('findFindings');
      return findFindings(i);
    },
  };
  for (const [k, v] of Object.entries(over)) r.deps[k] = v;
  return r;
}

async function opts(root: string, extra: Record<string, unknown> = {}): Promise<any> {
  return {
    rootAbs: root,
    finding: await teamChatFinding(),
    candidateId: 'guard-status',
    baseline: TESTS_OK(),
    recording: await goldenRecording(),
    ...extra,
  };
}
/** the finding is on the LAST `return res.json();` (deleteMessage, line 18): replace that one, not the first */
const replaceLast = (s: string, what: string, by: string): string => {
  // a Windows checkout has CRLF: the fixer must keep it, so the expected text has it too
  const eol = (t: string): string => (s.includes('\r\n') ? t.replace(/\n/g, '\r\n') : t);
  const i = s.lastIndexOf(eol(what));
  if (i < 0) throw new Error('replaceLast: the text is not in the file');
  return s.slice(0, i) + eol(by) + s.slice(i + eol(what).length);
};
const leftovers = async (): Promise<string[]> => readdir(env.box().tmpdir);
const gone = (r: Rig): void => {
  for (const b of r.copies) expect(existsSync(b), `temp copy ${b} must be removed`).toBe(false);
  for (const x of r.results) expect(existsSync(x.base)).toBe(false);
};

describe('verifyCandidate: verified', () => {
  it('happy-path: guard-status on team-chat is `verified`, with the diff, the new text and the base hash', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const before = await treeHash(root);
    const o = await opts(root);
    const out = await verifyCandidate(o, r.deps);
    expect(out.attempt.result).toBe('verified');
    expect(out.attempt.heldBecause).toEqual([]);
    expect(out.attempt.findingId).toBe(o.finding.id);
    expect(out.attempt.candidateId).toBe('guard-status');
    expect(out.attempt.file).toBe(API_FILE);
    expect(out.attempt.createdAt).toBe(1_764_374_400_000);
    const newText = replaceLast(orig, '  return res.json();\n}\n', '  if (res.status === 204) return null;\n  return res.json();\n}\n');
    expect(newText).not.toBe(orig);
    expect(out.newText).toBe(newText);
    expect(out.baseSha256).toBe(sha256(orig));
    expect(out.attempt.diff).toEqual(oneHunk(orig, newText));
    expect(out.attempt.diff.filter((l: any) => l.kind === 'add')).toEqual([
      { kind: 'add', text: '  if (res.status === 204) return null;' },
    ]);
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
    expect(await treeHash(root)).toBe(before); // E205/F3: the user's folder is never written
    gone(r);
  });

  it('S-no-leak: the attempt (what goes to the client) has no newText, no baseSha256 and no source text beyond the diff', async () => {
    const { root, orig } = await project();
    const out = await verifyCandidate(await opts(root), rig(root, orig).deps);
    const json = JSON.stringify(out.attempt);
    expect(json).not.toContain(out.baseSha256);
    expect(Object.keys(out.attempt).sort()).toEqual([
      'candidateId',
      'createdAt',
      'diff',
      'file',
      'findingId',
      'heldBecause',
      'id',
      'result',
    ]);
    expect(json).not.toContain('newText');
  });

  it('drop-json also verifies on the copy and returns `return null;` text', async () => {
    const { root, orig } = await project();
    const out = await verifyCandidate(
      await opts(root, { candidateId: 'drop-json' }),
      rig(root, orig).deps,
    );
    expect(out.attempt.result).toBe('verified');
    expect(out.newText).toBe(replaceLast(orig, '  return res.json();\n}\n', '  return null;\n}\n'));
    expect(out.attempt.diff.filter((l: any) => l.kind === 'del')).toEqual([
      { kind: 'del', text: '  return res.json();' },
    ]);
  });

  it('A-M4.4-22/23/24 (replaces F-15): runTests and recordApp get the USER folder plus the overlay (never a copy dir); only `analyze` gets the small copy, with the patched text in it; trust:true', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const before = await treeHash(root);
    const out = await verifyCandidate(await opts(root), r.deps);
    const base = r.results[0].base as string;
    // the tests: ONE run (baseline was given), on the user's folder (this project has its package.json at the root => tests root = root)
    expect(r.tests).toHaveLength(1);
    expect(r.tests[0]!.rootDir).toBe(root);
    expect(r.tests[0]!.overlay).toEqual([{ rel: API_FILE, text: out.newText }]);
    expect(r.tests[0]!.patched).toBe(true);
    expect(r.tests[0]!.trust).toBe(true);
    // the recording: project root + overlay rel relative to the project root
    expect(r.records).toHaveLength(1);
    expect(r.records[0]!.rootDir).toBe(root);
    expect(r.records[0]!.overlay).toEqual([{ rel: API_FILE, text: out.newText }]);
    expect(r.records[0]!.trust).toBe(true);
    // analyze: the ONE small copy, outside the project, with the patched text inside, no overlay needed
    expect(r.copies).toHaveLength(1);
    expect(r.analyses).toHaveLength(1);
    expect(r.analyses[0]!.rootDir.startsWith(base)).toBe(true);
    expect(r.analyses[0]!.rootDir).not.toBe(root);
    expect(r.analyses[0]!.patched).toBe(true);
    expect(r.analyses[0]!.fileText).toBe(out.newText);
    expect(base.startsWith(root + '/')).toBe(false); // the temp copy is outside the project
    // no tests/record seam ever saw a path inside the copy
    for (const s of [...r.tests, ...r.records]) expect(s.rootDir.startsWith(base)).toBe(false);
    // findFindings gets the NEW graph and the NEW recording
    expect(r.finds).toHaveLength(1);
    expect(r.finds[0].graph).toBeDefined();
    expect(r.finds[0].recording).toBeDefined();
    expect(JSON.stringify(r.finds[0].recording)).toBe(JSON.stringify(await copingRecording()));
    expect(await treeHash(root)).toBe(before);
    gone(r);
  });

  it('A-M4.4-22: the baseline run (no baseline given) uses the SAME folder as the patched run and carries NO overlay', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    await verifyCandidate(await opts(root, { baseline: null }), r.deps);
    expect(r.tests).toHaveLength(2);
    expect(r.tests[0]!.rootDir).toBe(r.tests[1]!.rootDir);
    expect(r.tests[0]!.patched).toBe(false);
    expect(r.tests[0]!.overlay === undefined || r.tests[0]!.overlay.length === 0).toBe(true);
    expect(r.tests[1]!.overlay).toHaveLength(1);
    expect(r.copies).toHaveLength(1); // still ONE copy (for analyze), the baseline does not make another
  });

  it('A-M4.4-23 (team-chat layout): package.json in `client/` => tests root = <project>/client with overlay rel `src/api.js`; the recording root is the project with rel `client/src/api.js`', async () => {
    const { root, orig } = await project();
    await writeFile(join(root, 'client', 'package.json'), '{"name":"client"}\n');
    const r = rig(root, orig);
    const out = await verifyCandidate(await opts(root, { baseline: null }), r.deps);
    expect(out.attempt.result).toBe('verified');
    expect(r.tests.map((t) => t.rootDir)).toEqual([join(root, 'client'), join(root, 'client')]);
    expect(r.tests[0]!.overlay === undefined || r.tests[0]!.overlay.length === 0).toBe(true);
    expect(r.tests[1]!.overlay).toEqual([{ rel: 'src/api.js', text: out.newText }]);
    expect(r.records[0]!.rootDir).toBe(root);
    expect(r.records[0]!.overlay).toEqual([{ rel: 'client/src/api.js', text: out.newText }]);
  });

  it('A-M4.4-23: the NEAREST ancestor with a package.json wins (client/src/package.json beats client/ and the root)', async () => {
    const { root, orig } = await project();
    await writeFile(join(root, 'client', 'package.json'), '{"name":"client"}\n');
    await writeFile(join(root, 'client', 'src', 'package.json'), '{"name":"src"}\n');
    const r = rig(root, orig);
    const out = await verifyCandidate(await opts(root), r.deps);
    expect(r.tests[0]!.rootDir).toBe(join(root, 'client', 'src'));
    expect(r.tests[0]!.overlay).toEqual([{ rel: 'api.js', text: out.newText }]);
    expect(r.records[0]!.overlay![0]!.rel).toBe('client/src/api.js');
  });

  it('A-M4.4-23: no package.json inside the project => tests root = the project root; a package.json ABOVE the project root is never used', async () => {
    const { root: first, orig } = await project();
    const holder = await tmp('atlas-vhold-');
    const root = join(holder, 'proj');
    await cp(first, root, { recursive: true });
    await rm(join(root, 'package.json'));
    await writeFile(join(holder, 'package.json'), '{"name":"outside"}\n');
    const r = rig(root, orig);
    const out = await verifyCandidate(await opts(root), r.deps);
    expect(r.tests[0]!.rootDir).toBe(root);
    expect(r.tests[0]!.overlay).toEqual([{ rel: API_FILE, text: out.newText }]);
  });

  it('A-M4.4-24/25: the seam order is copy -> baseline -> tests -> analyze -> record -> findFindings (the patch is only in memory until analyze)', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    await verifyCandidate(await opts(root, { baseline: null }), r.deps);
    expect(r.order).toEqual(['copyProject', 'baseline', 'tests', 'analyze', 'record', 'findFindings']);
  });

  it('steps: copy, patch, tests, record, compare in this order (baseline given)', async () => {
    const { root, orig } = await project();
    const steps: string[] = [];
    await verifyCandidate(
      await opts(root, { onStep: (s: string) => steps.push(s) }),
      rig(root, orig).deps,
    );
    expect(steps).toEqual(['copy', 'patch', 'tests', 'record', 'compare']);
  });

  it('F-16: a missing baseline (null) runs the tests on the UNPATCHED copy first and says `baseline`, between copy and patch', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const steps: string[] = [];
    const out = await verifyCandidate(
      await opts(root, { baseline: null, onStep: (s: string) => steps.push(s) }),
      r.deps,
    );
    expect(steps).toEqual(['copy', 'baseline', 'patch', 'tests', 'record', 'compare']);
    expect(r.tests.map((t) => t.patched)).toEqual([false, true]);
    expect(out.attempt.result).toBe('verified');
  });

  it('E202 a baseline test that already FAILED is not blamed when it still fails', async () => {
    const { root, orig } = await project();
    const base = testRun([
      { id: 'a.test.js::t1', status: 'pass' },
      { id: 'a.test.js::t3', status: 'fail' },
    ]);
    const r = rig(root, orig, {
      runTests: async () =>
        testRun([
          { id: 'a.test.js::t1', status: 'pass' },
          { id: 'a.test.js::t3', status: 'fail' },
        ]),
    });
    const out = await verifyCandidate(await opts(root, { baseline: base }), r.deps);
    expect(out.attempt.result).toBe('verified');
    expect(out.attempt.heldBecause).toEqual([]);
  });

  it('E202 with NO baseline given: the fake runs fail-before / fail-after on the same test and it is still not blamed', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig, {
      runTests: async () =>
        testRun([
          { id: 'a.test.js::t1', status: 'pass' },
          { id: 'a.test.js::t3', status: 'fail' },
        ]),
    });
    const out = await verifyCandidate(await opts(root, { baseline: null }), r.deps);
    expect(out.attempt.result).toBe('verified');
  });

  it('present baseline tests may be skipped or flaky without counting as a regression', async () => {
    const { root, orig } = await project();
    const base = testRun([
      { id: 'a::1', status: 'pass' },
      { id: 'a::2', status: 'pass' },
      { id: 'a::3', status: 'flaky' },
      { id: 'a::4', status: 'skipped' },
      { id: 'a::5', status: 'pass' },
    ]);
    const now = testRun([
      { id: 'a::1', status: 'pass' },
      { id: 'a::2', status: 'skipped' },
      { id: 'a::3', status: 'fail' },
      { id: 'a::4', status: 'fail' },
      { id: 'a::5', status: 'flaky' },
      { id: 'a::new', status: 'fail' },
    ]);
    const r = rig(root, orig, { runTests: async () => now });
    const out = await verifyCandidate(await opts(root, { baseline: base }), r.deps);
    expect(out.attempt.result).toBe('verified');
  });

  it('holds the candidate when a baseline-pass test is missing even if another still passes', async () => {
    const { root, orig } = await project();
    const base = testRun([{ id: 'a::1', status: 'pass' }, { id: 'a::2', status: 'pass' }]);
    const now = testRun([{ id: 'a::2', status: 'pass' }]);
    const r = rig(root, orig, { runTests: async () => now });
    const out = await verifyCandidate(await opts(root, { baseline: base }), r.deps);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
  });

  it('E213 hostile test ids and project names: control characters never reach the schema-checked attempt', async () => {
    const { root, orig } = await project();
    const evil = 'a.test.js::bad\nname\u0000‮' + 'x'.repeat(300);
    const base = testRun([{ id: evil, status: 'pass' }]);
    const r = rig(root, orig, { runTests: async () => testRun([{ id: evil, status: 'fail' }]) });
    const out = await verifyCandidate(await opts(root, { baseline: base }), r.deps);
    expect(out.attempt.result).toBe('held');
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
    expect(out.attempt.heldBecause.some((h: string) => h.startsWith('tests.broke:'))).toBe(true);
  });
});

describe('verifyCandidate: held, each heldBecause code', () => {
  const heldOf = async (
    over: Record<string, (...a: any[]) => any>,
    extra: Record<string, unknown> = {},
  ) => {
    const { root, orig } = await project();
    const r = rig(root, orig, over);
    const out = await verifyCandidate(await opts(root, extra), r.deps);
    return { out, r, root };
  };

  it('finding.remains: the new recording still shows the bug', async () => {
    const { out, r } = await heldOf({ recordApp: async () => goldenRecording() });
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('finding.remains');
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
    expect(out.attempt.diff.length).toBeGreaterThan(0); // the diff is still shown on a held attempt
    gone(r);
  });

  it('F-17: a finding that is present is `remains` even when it says ignored:true (the ignore list is not given to the compare)', async () => {
    const { out } = await heldOf({
      findFindings: (i: any) => {
        const res = findFindings(i);
        return { ...res, findings: res.findings.map((f) => ({ ...f, ignored: true })) };
      },
      recordApp: async () => goldenRecording(),
    });
    expect(out.attempt.heldBecause).toContain('finding.remains');
  });

  it('tests.broke:<id>: a test that passed before fails now', async () => {
    const base = testRun([
      { id: 'a.test.js::t1', status: 'pass' },
      { id: 'a.test.js::t2', status: 'pass' },
    ]);
    const { out, r } = await heldOf(
      {
        runTests: async () =>
          testRun([
            { id: 'a.test.js::t1', status: 'fail' },
            { id: 'a.test.js::t2', status: 'pass' },
          ]),
      },
      { baseline: base },
    );
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['tests.broke:a.test.js::t1']);
    gone(r);
  });

  it('tests.broke: the id is cut to 150 characters, at most 10 are listed, the rest is `tests.broke.more:<n>`', async () => {
    const ids = Array.from(
      { length: 13 },
      (_, i) => `a.test.js::${String(i).padStart(2, '0')}${'x'.repeat(200)}`,
    );
    const base = testRun(ids.map((id) => ({ id, status: 'pass' as const })));
    const { out } = await heldOf(
      { runTests: async () => testRun(ids.map((id) => ({ id, status: 'fail' as const }))) },
      { baseline: base },
    );
    const broke = out.attempt.heldBecause.filter((h: string) => h.startsWith('tests.broke:'));
    expect(broke).toHaveLength(10);
    expect(broke[0]).toBe(`tests.broke:${ids[0]!.slice(0, 150)}`);
    expect(out.attempt.heldBecause).toContain('tests.broke.more:3');
    expect(out.attempt.heldBecause).toHaveLength(11);
    expect(FixAttemptSchema.safeParse(out.attempt).success).toBe(true);
  });

  it('exactly 10 broken tests: no `more` entry', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `a::${i}`);
    const base = testRun(ids.map((id) => ({ id, status: 'pass' as const })));
    const { out } = await heldOf(
      { runTests: async () => testRun(ids.map((id) => ({ id, status: 'fail' as const }))) },
      { baseline: base },
    );
    expect(out.attempt.heldBecause.filter((h: string) => h.startsWith('tests.broke.more'))).toEqual(
      [],
    );
    expect(out.attempt.heldBecause).toHaveLength(10);
  });

  it('recording.newError:<flowId>: a flow got MORE client errors than in the baseline recording', async () => {
    const { out, r } = await heldOf({
      recordApp: async () => {
        const rec = await copingRecording();
        rec.flows
          .find((f) => f.flowId === 'request:GET /api/messages')!
          .clientErrors.push({
            message: 'TypeError: x is not a function',
            nodeId: 'client:client/src/App.jsx#App',
          });
        return rec;
      },
    });
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['recording.newError:request:GET /api/messages']);
    gone(r);
  });

  it('recording.newError: an error that was already there (same count) is not blamed; one more is', async () => {
    const err = { message: 'TypeError: old', nodeId: 'client:client/src/App.jsx#App' };
    const baseRec = await goldenRecording();
    baseRec.flows.find((f) => f.flowId === 'request:GET /api/messages')!.clientErrors.push(err);
    const same = async () => {
      const rec = await copingRecording();
      rec.flows
        .find((f) => f.flowId === 'request:GET /api/messages')!
        .clientErrors.push(clone(err));
      return rec;
    };
    const ok = await heldOf({ recordApp: same }, { recording: baseRec });
    expect(ok.out.attempt.result).toBe('verified');
    const more = await heldOf(
      {
        recordApp: async () => {
          const rec = await same();
          rec.flows
            .find((f) => f.flowId === 'request:GET /api/messages')!
            .clientErrors.push({ message: 'TypeError: two', file: 'client/src/App.jsx', line: 12 });
          return rec;
        },
      },
      { recording: baseRec },
    );
    expect(more.out.attempt.heldBecause).toEqual(['recording.newError:request:GET /api/messages']);
  });

  it('F-17: a client error on the finding node in a flow without flowId is keyed by the action id (`recording.newError:a99`)', async () => {
    const { out } = await heldOf({
      recordApp: async () => {
        const rec = await copingRecording();
        rec.flows.push({
          actionId: 'a99',
          flowId: null,
          steps: [],
          clientErrors: [
            { message: 'SyntaxError: Unexpected end of JSON input', nodeId: DELETE_NODE },
          ],
        });
        return rec;
      },
    });
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('recording.newError:a99');
  });

  it('recording.failed: the new recording is truncated', async () => {
    const { out, r } = await heldOf({
      recordApp: async () => ({ ...(await copingRecording()), truncated: true }),
    });
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('recording.failed');
    gone(r);
  });

  it('E204 recording.failed: recordApp throws (app does not start / run.json problem), a plain Error too; the job does not reject', async () => {
    for (const make of [
      () => new AtlasError('app.startFailed', 'x', ['boom']),
      () => new Error('boom /secret/path'),
      () => new AtlasError('recording.invalid'),
    ]) {
      const { out, r } = await heldOf({
        recordApp: async () => {
          throw make();
        },
      });
      expect(out.attempt.result).toBe('held');
      expect(out.attempt.heldBecause).toContain('recording.failed');
      expect(JSON.stringify(out.attempt)).not.toContain('/secret/path'); // F4: errors reduced to codes
      gone(r);
    }
  });

  it('F-17 tests.unavailable: runTests throws, the runner is null, or the patched run timed out', async () => {
    const cases: Record<string, () => Promise<TestRun>> = {
      throws: async () => {
        throw new AtlasError('folder.unreadable');
      },
      noRunner: async () => testRun([], { runner: null }),
      timedOut: async () =>
        testRun([{ id: 'a::1', status: 'pass' }], { timedOut: true, exitCode: null }),
    };
    for (const [name, runTests] of Object.entries(cases)) {
      const { out, r } = await heldOf({ runTests }, { baseline: TESTS_OK() });
      expect(out.attempt.result, name).toBe('held');
      expect(out.attempt.heldBecause, name).toContain('tests.unavailable');
      gone(r);
    }
  });

  it('E203 a test that hangs in the copy: the runner reports timedOut and the attempt is held, never verified', async () => {
    const { out } = await heldOf({
      runTests: async () =>
        testRun(
          [
            { id: 'a.test.js::t1', status: 'pass' },
            { id: 'a.test.js::t2', status: 'pass' },
          ],
          { timedOut: true, exitCode: null, truncated: true },
        ),
    });
    expect(out.attempt.result).toBe('held');
  });

  it('candidate.notApplicable: the line is not the shape => held with exactly that reason, no tests, no recording, nothing to diff', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const f = await teamChatFinding();
    const bad: Finding = {
      ...f,
      line: 5,
      candidates: f.candidates.map((c) => ({ ...c, target: { ...c.target, line: 5 } })),
    };
    const steps: string[] = [];
    const before = await treeHash(root);
    const out = await verifyCandidate(
      await opts(root, { finding: bad, onStep: (s: string) => steps.push(s) }),
      r.deps,
    );
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toEqual(['candidate.notApplicable']);
    expect(out.attempt.diff).toEqual([]);
    expect(r.tests).toHaveLength(0);
    expect(r.records).toHaveLength(0);
    expect(steps).toEqual(['copy', 'patch']);
    expect(await treeHash(root)).toBe(before);
    gone(r);
  });

  it('F-19 a finding whose `file` breaks F1 (.., absolute, .git, other extension, symlink, missing) is held as notApplicable, nothing outside the root is read or copied', async () => {
    const { root, orig } = await project();
    await symlink(join(root, API_FILE), join(root, 'link.js'));
    for (const file of [
      '../outside.js',
      '/etc/passwd',
      '.git/x.js',
      'package.json',
      'link.js',
      'nope.js',
      'a\u0000.js',
    ]) {
      const r = rig(root, orig);
      const f = await teamChatFinding();
      const bad = {
        ...f,
        file,
        candidates: f.candidates.map((c) => ({ ...c, target: { ...c.target, file } })),
      } as unknown as Finding;
      const out = await verifyCandidate(await opts(root, { finding: bad }), r.deps);
      expect(out.attempt.result, file).toBe('held');
      expect(out.attempt.heldBecause, file).toEqual(['candidate.notApplicable']);
      expect(r.tests, file).toHaveLength(0);
      gone(r);
    }
  });

  it('F-20: the copy hit a cap (CopyResult.tooLarge) => rejects with AtlasError copy.tooLarge and the temp copy is removed', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const inner = r.deps.copyProject;
    r.deps.copyProject = async (a: string, b: string) => ({
      ...(await inner(a, b)),
      tooLarge: { what: 'files', limit: 20000 },
    });
    const e = await thrown(verifyCandidate(await opts(root), r.deps));
    expect(e?.code).toBe('copy.tooLarge');
    expect(r.tests).toHaveLength(0);
    gone(r);
  });

  it('a seam that throws something unexpected (copy) is cleaned up and rethrown as an error, never a verdict', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig, {});
    const inner = r.deps.copyProject;
    r.deps.copyProject = async (a: string, b: string) => {
      await inner(a, b);
      throw new Error('disk full /secret/path');
    };
    const e = await thrown(verifyCandidate(await opts(root), r.deps));
    expect(e).not.toBeNull();
    gone(r);
    expect(await leftovers()).toEqual([]);
  });
});

describe('E205 cancel: AbortSignal', () => {
  for (const step of ['copy', 'baseline', 'patch', 'tests', 'record', 'compare']) {
    it(`cancel when the job reaches the "${step}" step: rejects with AtlasError aborted, the temp copy is gone, the user folder is identical, TMPDIR is clean`, async () => {
      const { root, orig } = await project();
      const r = rig(root, orig);
      const ac = new AbortController();
      const before = await treeHash(root);
      const e = await thrown(
        verifyCandidate(
          await opts(root, {
            baseline: step === 'baseline' ? null : TESTS_OK(),
            signal: ac.signal,
            onStep: (s: string) => {
              if (s === step) ac.abort();
            },
          }),
          r.deps,
        ),
      );
      expect(e?.name).toBe('AtlasError');
      expect(e?.code).toBe('aborted');
      gone(r);
      expect(await treeHash(root)).toBe(before);
      expect(await leftovers()).toEqual([]);
    });
  }

  it('F-18: an abort that makes runTests or recordApp throw (any error) is `aborted`, NOT a held verdict', async () => {
    for (const seam of ['runTests', 'recordApp', 'analyze']) {
      const { root, orig } = await project();
      const ac = new AbortController();
      const r = rig(root, orig, {
        [seam]: (o: any) =>
          new Promise((_res, rej) => {
            o.signal?.addEventListener('abort', () => rej(new Error('killed')));
            setTimeout(() => ac.abort(), 10);
          }),
      });
      const e = await thrown(verifyCandidate(await opts(root, { signal: ac.signal }), r.deps));
      expect(e?.code, seam).toBe('aborted');
      gone(r);
    }
  });

  it('F-15: the same AbortSignal is handed to runTests, recordApp and analyze (so the runner can killTree)', async () => {
    const { root, orig } = await project();
    const ac = new AbortController();
    const r = rig(root, orig);
    await verifyCandidate(await opts(root, { signal: ac.signal }), r.deps);
    for (const s of [...r.tests, ...r.records, ...r.analyses]) expect(s.signal).toBe(ac.signal);
  });

  it('a signal that is already aborted rejects at once; no seam is called, no copy stays', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const ac = new AbortController();
    ac.abort();
    const e = await thrown(verifyCandidate(await opts(root, { signal: ac.signal }), r.deps));
    expect(e?.code).toBe('aborted');
    expect(r.tests).toHaveLength(0);
    expect(r.records).toHaveLength(0);
    gone(r);
  });
});

describe('verifyFinding: B7 retry (F-14: reads the candidates in their listed order, stops at the first verified, returns every attempt)', () => {
  /** guard-status breaks a test, drop-json is fine */
  const guardBreaks =
    (r: { n: number }) =>
    async (o: any): Promise<TestRun> => {
      const txt = await seenText(o);
      if (txt.includes('status === 204')) {
        r.n++;
        return testRun([
          { id: 'a.test.js::t1', status: 'fail' },
          { id: 'a.test.js::t2', status: 'pass' },
        ]);
      }
      return TESTS_OK();
    };

  it('E201 guard-status held by tests, then drop-json verified: two attempts in that order', async () => {
    const { root, orig } = await project();
    const c = { n: 0 };
    const r = rig(root, orig, { runTests: guardBreaks(c) });
    const out = await verifyFinding(await opts(root, { candidateId: undefined }), r.deps);
    expect(out.map((x: any) => [x.attempt.candidateId, x.attempt.result])).toEqual([
      ['guard-status', 'held'],
      ['drop-json', 'verified'],
    ]);
    expect(out[0].attempt.heldBecause).toEqual(['tests.broke:a.test.js::t1']);
    expect(new Set(out.map((x: any) => x.attempt.id)).size).toBe(2);
    expect(out[1].newText).toContain('return null;');
    gone(r);
    expect(await leftovers()).toEqual([]);
  });

  it('E201 both held: both attempts come back, none verified', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig, {
      runTests: async () =>
        testRun([
          { id: 'a.test.js::t1', status: 'fail' },
          { id: 'a.test.js::t2', status: 'pass' },
        ]),
    });
    const out = await verifyFinding(await opts(root, { candidateId: undefined }), r.deps);
    expect(out.map((x: any) => x.attempt.result)).toEqual(['held', 'held']);
    expect(out.map((x: any) => x.attempt.candidateId)).toEqual(['guard-status', 'drop-json']);
  });

  it('the first verified stops the loop: the second candidate is never applied', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const out = await verifyFinding(await opts(root, { candidateId: undefined }), r.deps);
    expect(out).toHaveLength(1);
    expect(out[0].attempt.candidateId).toBe('guard-status');
    expect(r.tests).toHaveLength(1);
    expect(r.copies).toHaveLength(1);
  });

  it('an explicit candidateId tries only that one, even when it is the second in the list', async () => {
    const { root, orig } = await project();
    const r = rig(root, orig);
    const out = await verifyFinding(await opts(root, { candidateId: 'drop-json' }), r.deps);
    expect(out.map((x: any) => x.attempt.candidateId)).toEqual(['drop-json']);
  });

  it('the order is the order of finding.candidates, not a fixed order', async () => {
    const { root, orig } = await project();
    const f = await teamChatFinding();
    const reversed: Finding = { ...f, candidates: [...f.candidates].reverse() };
    const r = rig(root, orig, {
      runTests: async () =>
        testRun([
          { id: 'a.test.js::t1', status: 'fail' },
          { id: 'a.test.js::t2', status: 'pass' },
        ]),
    });
    const out = await verifyFinding(
      await opts(root, { finding: reversed, candidateId: undefined }),
      r.deps,
    );
    expect(out.map((x: any) => x.attempt.candidateId)).toEqual(['drop-json', 'guard-status']);
  });

  it('a finding without candidates gives [] and touches nothing', async () => {
    const { root, orig } = await project();
    const f = await teamChatFinding();
    const r = rig(root, orig);
    const out = await verifyFinding(
      await opts(root, {
        finding: { ...f, candidates: [], fixable: false },
        candidateId: undefined,
      }),
      r.deps,
    );
    expect(out).toEqual([]);
    expect(r.copies).toHaveLength(0);
  });

  it('cancel between two attempts rejects with aborted; both copies are gone; the user folder is identical', async () => {
    const { root, orig } = await project();
    const c = { n: 0 };
    const r = rig(root, orig, { runTests: guardBreaks(c) });
    const ac = new AbortController();
    let copies = 0;
    const before = await treeHash(root);
    const e = await thrown(
      verifyFinding(
        await opts(root, {
          candidateId: undefined,
          signal: ac.signal,
          onStep: (s: string) => {
            if (s === 'copy' && ++copies === 2) ac.abort();
          },
        }),
        r.deps,
      ),
    );
    expect(e?.code).toBe('aborted');
    gone(r);
    expect(await treeHash(root)).toBe(before);
    expect(await leftovers()).toEqual([]);
  });

  it('the user folder hash is identical before and after a whole B7 run (E205, F3)', async () => {
    const { root, orig } = await project();
    const c = { n: 0 };
    const before = await snapshot(root);
    await verifyFinding(
      await opts(root, { candidateId: undefined }),
      rig(root, orig, { runTests: guardBreaks(c) }).deps,
    );
    expect([...(await snapshot(root))]).toEqual([...before]);
  });
});

describe.skipIf(IS_WINDOWS)('verifyCandidate: file-system facts', () => {
  it('the user file keeps its mode and mtime (verification only reads it)', async () => {
    const { root, orig } = await project();
    const before = await lstat(join(root, API_FILE));
    await verifyCandidate(await opts(root), rig(root, orig).deps);
    const after = await lstat(join(root, API_FILE));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode).toBe(before.mode);
    expect(after.ino).toBe(before.ino);
  });
});
