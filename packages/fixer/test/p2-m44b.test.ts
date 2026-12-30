/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
// M4.4b tester pass 2: killers for the survivors of the mutant pass over the NEW `verify.ts` (A-M4.4-17, 22..25) and a few attacks.
// Spec ids as in the test names. `P2-n` = pass-2 finding. Tests only; production code is not touched.
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFindings } from '../../findings/src/index.ts';
import { AtlasError } from '../../schema/src/index.ts';
import { verifyCandidate, verifyFinding } from '../src/verify.ts';
import { API_FILE, TEAM_CHAT_API, copingRecording, goldenRecording, teamChatFinding, teamChatGraph, testRun, thrown, tmp, treeHash, useCleanGitEnv, writeFile } from './helpers.ts';

useCleanGitEnv();

const OK = (): ReturnType<typeof testRun> =>
  testRun([
    { id: 'a.test.js::t1', status: 'pass' },
    { id: 'a.test.js::t2', status: 'pass' },
  ]);

async function project(extra: Record<string, string> = {}): Promise<string> {
  const root = await tmp('atlas-p2v-');
  const orig = await readFile(TEAM_CHAT_API, 'utf8');
  await mkdir(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), orig);
  await writeFile(join(root, 'package.json'), '{"name":"p"}\n');
  for (const [k, v] of Object.entries(extra)) {
    await mkdir(join(root, k, '..'), { recursive: true });
    await writeFile(join(root, k), v);
  }
  return root;
}
interface Log {
  copies: string[];
  tests: { rootDir: string; overlay?: any }[];
  records: { rootDir: string; overlay?: any }[];
  steps: string[];
  finds: number;
}
function deps(log: Log, over: Record<string, (...a: any[]) => any> = {}): any {
  const d: any = {
    now: () => 1,
    copyProject: async (rootAbs: string, base: string) => {
      log.copies.push(base);
      await mkdir(base, { recursive: true });
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      return { base, dir, files: [], bytes: 0, diagnostics: [] };
    },
    runTests: async (o: any) => {
      log.tests.push({ rootDir: o.rootDir, overlay: o.overlay });
      return OK();
    },
    recordApp: async (o: any) => {
      log.records.push({ rootDir: o.rootDir, overlay: o.overlay });
      return o.overlay ? copingRecording() : goldenRecording();
    },
    analyze: async () => ({ graph: await teamChatGraph(), diagnostics: [], stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 } }),
    findFindings: (i: any) => {
      log.finds++;
      return findFindings(i);
    },
    ...over,
  };
  return d;
}
const newLog = (): Log => ({ copies: [], tests: [], records: [], steps: [], finds: 0 });
async function opts(root: string, log: Log, extra: Record<string, unknown> = {}): Promise<any> {
  return { rootAbs: root, finding: await teamChatFinding(), candidateId: 'guard-status', baseline: OK(), recording: await goldenRecording(), onStep: (s: string) => log.steps.push(s), ...extra };
}

describe('A-M4.4-23 the tests root (mutant V11)', () => {
  it('A-M4.4-23 a DIRECTORY named package.json in `client` does not count: the next package.json up (the project root) is the tests root; a real one in `client` wins', async () => {
    const root = await project();
    await mkdir(join(root, 'client', 'package.json'));
    const a = newLog();
    await verifyCandidate(await opts(root, a), deps(a));
    expect(a.tests.map((t) => t.rootDir)).toEqual([root]);
    expect(a.tests[0]!.overlay[0].rel).toBe('client/src/api.js');
    const root2 = await project({ 'client/package.json': '{"name":"c"}\n' });
    const b = newLog();
    await verifyCandidate(await opts(root2, b), deps(b));
    expect(b.tests.map((t) => t.rootDir)).toEqual([join(root2, 'client')]);
    expect(b.tests[0]!.overlay[0].rel).toBe('src/api.js');
    expect(b.records[0]!.rootDir).toBe(root2); // the recording always runs in the project root
    expect(b.records[0]!.overlay[0].rel).toBe('client/src/api.js');
  });

  it('A-M4.4-23 a package.json that is a SYMLINK to a file counts as no package.json here (only a real file does)', async () => {
    const root = await project();
    const other = await tmp('atlas-p2v-o-');
    await writeFile(join(other, 'package.json'), '{}');
    await mkdir(join(root, 'client'), { recursive: true });
    const { symlink } = await import('node:fs/promises');
    await symlink(join(other, 'package.json'), join(root, 'client', 'package.json'));
    const a = newLog();
    await verifyCandidate(await opts(root, a), deps(a));
    expect(a.tests.map((t) => t.rootDir)).toEqual([root]);
  });
});

describe('A-M4.4-17/F-36 an unusable baseline (mutants V19 V23 V24)', () => {
  it('A-M4.4-11 a baseline with runner:null is unusable even if it lists a passing test: held [tests.unavailable], no recording, no patched run', async () => {
    const root = await project();
    const a = newLog();
    const out = await verifyCandidate(await opts(root, a, { baseline: testRun([{ id: 'a.test.js::t1', status: 'pass' }], { runner: null as any }) }), deps(a));
    expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
    expect(a.tests).toHaveLength(0);
    expect(a.records).toHaveLength(0);
    expect(a.finds).toBe(0);
  });

  it('A-M4.4-25 an unusable baseline reports the steps copy, patch (in this order) and gives NO new text and no diff; with no baseline given it reports copy, baseline, patch', async () => {
    const root = await project();
    const a = newLog();
    const out = await verifyCandidate(await opts(root, a, { baseline: testRun([{ id: 'a.test.js::t1', status: 'fail' }]) }), deps(a));
    expect(a.steps).toEqual(['copy', 'patch']);
    expect(out.newText).toBe('');
    expect(out.attempt.diff).toEqual([]);
    expect(out.baseSha256).toMatch(/^[0-9a-f]{64}$/);
    const b = newLog();
    const out2 = await verifyCandidate(await opts(root, b, { baseline: null }), deps(b, { runTests: async () => testRun([{ id: 'x', status: 'skipped' }]) }));
    expect(b.steps).toEqual(['copy', 'baseline', 'patch']);
    expect(out2.attempt.heldBecause).toEqual(['tests.unavailable']);
    expect(out2.newText).toBe('');
  });

  it('F-17 the PATCHED run unusable (runner null, timed out, or the seam throws): held [tests.unavailable] WITH the diff and the new text (the user can still see the change)', async () => {
    const root = await project();
    for (const bad of [() => testRun([{ id: 'a', status: 'pass' }], { runner: null as any }), () => testRun([{ id: 'a', status: 'pass' }], { timedOut: true }), () => Promise.reject(new Error('boom'))]) {
      const a = newLog();
      let n = 0;
      const out = await verifyCandidate(await opts(root, a), deps(a, { runTests: async () => (++n === 1 ? bad() : OK()) }));
      expect(out.attempt.heldBecause).toEqual(['tests.unavailable']);
      expect(out.attempt.diff.length).toBeGreaterThan(0);
      expect(out.newText).toContain('res.status === 204');
      expect(a.records).toHaveLength(0);
    }
  });
});

describe('A-M4.4-12 clean() and the compare step (mutants V50 V68)', () => {
  it('A-M4.4-12 a test id with DEL (U+007F), C1 controls, bidi marks and a NUL is cleaned before it goes into heldBecause; the parts stay in order', async () => {
    const root = await project();
    const a = newLog();
    const id = 'a.test.js::x\u007fy\u0085z‮q⁦r\u0000s';
    const base = testRun([{ id, status: 'pass' }, { id: 'a.test.js::ok', status: 'pass' }]);
    const after = testRun([{ id, status: 'fail' }, { id: 'a.test.js::ok', status: 'pass' }]);
    const out = await verifyCandidate(await opts(root, a, { baseline: base }), deps(a, { runTests: async () => after }));
    expect(out.attempt.heldBecause).toEqual(['tests.broke:a.test.js::xyzqrs']);
  });

  it('A-M4.4-12 a flow id with control characters and bidi marks is cleaned the same way and cut at 150', async () => {
    const root = await project();
    const rec = await copingRecording();
    const flow = rec.flows[0]!;
    const bad = { ...flow, flowId: `request:\u007f${'q'.repeat(300)}‮`, clientErrors: [...flow.clientErrors, ...(await goldenRecording()).flows.flatMap((f) => f.clientErrors).slice(0, 1)] };
    rec.flows[0] = bad as any;
    const a = newLog();
    const out = await verifyCandidate(await opts(root, a), deps(a, { recordApp: async () => rec }));
    const e = out.attempt.heldBecause.find((h) => h.startsWith('recording.newError:'))!;
    expect(e).toBeDefined();
    expect(e).toBe(`recording.newError:request:${'q'.repeat(150 - 'request:'.length)}`);
  });

  it('F-17 the finding is judged by its ID: another finding of the SAME rule that is still there does not make the attempt `held` (V68)', async () => {
    const root = await project();
    const a = newLog();
    const finding = await teamChatFinding();
    const other = { ...finding, id: `${finding.rule}:client/src/other.js:7`, file: 'client/src/other.js', line: 7 };
    const out = await verifyCandidate(await opts(root, a), deps(a, { findFindings: () => ({ findings: [other] }) }));
    expect(out.attempt.result).toBe('verified');
    const again = newLog();
    const held = await verifyCandidate(await opts(root, again), deps(again, { findFindings: () => ({ findings: [other, finding] }) }));
    expect(held.attempt.heldBecause).toContain('finding.remains');
  });
});

describe('E205 abort (mutants V88 V89)', () => {
  it('E205 a signal that is already aborted: verifyCandidate rejects with `aborted` BEFORE anything: no step, no copy, no seam', async () => {
    const root = await project();
    const a = newLog();
    const ac = new AbortController();
    ac.abort();
    const err = await verifyCandidate(await opts(root, a, { signal: ac.signal }), deps(a)).catch((e) => e);
    expect(err).toBeInstanceOf(AtlasError);
    expect(err.code).toBe('aborted');
    expect(a.steps).toEqual([]);
    expect(a.copies).toEqual([]);
    expect(a.tests).toEqual([]);
  });

  it('E205 an abort that arrives DURING the copy: rejects with `aborted`, no later step is announced, no seam runs, the copy is removed', async () => {
    const root = await project();
    const a = newLog();
    const ac = new AbortController();
    const d = deps(a);
    const realCopy = d.copyProject;
    d.copyProject = async (r: string, b: string) => {
      const res = await realCopy(r, b);
      ac.abort();
      return res;
    };
    const err = await verifyCandidate(await opts(root, a, { signal: ac.signal }), d).catch((e) => e);
    expect(err.code).toBe('aborted');
    expect(a.steps).toEqual(['copy']);
    expect(a.tests).toEqual([]);
    expect(a.records).toEqual([]);
    for (const b of a.copies) expect(existsSync(b)).toBe(false);
  });

  it('E205 abort in every seam (tests, record, analyze, findFindings) rejects `aborted` (never a verdict) and removes the copy; the user folder is byte-identical', async () => {
    const root = await project();
    const before = await treeHash(root);
    for (const which of ['runTests', 'recordApp', 'analyze', 'findFindings'] as const) {
      const a = newLog();
      const ac = new AbortController();
      const d = deps(a);
      const orig = d[which];
      d[which] = async (...args: any[]) => {
        ac.abort();
        return orig(...args);
      };
      const err = await verifyCandidate(await opts(root, a, { signal: ac.signal }), d).catch((e) => e);
      expect(err?.code, which).toBe('aborted');
      for (const b of a.copies) expect(existsSync(b), `${which}: copy removed`).toBe(false);
    }
    expect(await treeHash(root)).toBe(before);
  });
});

describe('P2-fixer parallel and hostile runs', () => {
  it('E206 ten verifications of the same project at once: every one is verified, each has its own id, the user folder is byte-identical, every copy is gone', async () => {
    const root = await project();
    const before = await treeHash(root);
    const logs = Array.from({ length: 10 }, newLog);
    const outs = await Promise.all(logs.map(async (l) => verifyCandidate(await opts(root, l), deps(l))));
    expect(new Set(outs.map((o) => o.attempt.id)).size).toBe(10);
    for (const o of outs) expect(o.attempt.result).toBe('verified');
    expect(await treeHash(root)).toBe(before);
    for (const l of logs) for (const b of l.copies) expect(existsSync(b)).toBe(false);
  });

  it('E213 the seam may return a `tests` list with hostile ids (prototype names, 100 000 characters, duplicates): nothing throws and the reasons are cut at 150 characters', async () => {
    const root = await project();
    const ids = ['__proto__', 'constructor', 'toString', 'x'.repeat(100_000), 'dup', 'dup'];
    const base = testRun(ids.map((id) => ({ id, status: 'pass' as const })));
    const after = testRun(ids.map((id) => ({ id, status: 'fail' as const })));
    const a = newLog();
    const out = await verifyCandidate(await opts(root, a, { baseline: base }), deps(a, { runTests: async () => after }));
    expect(out.attempt.result).toBe('held');
    for (const h of out.attempt.heldBecause) expect(h.length).toBeLessThanOrEqual('tests.broke:'.length + 150);
    expect(out.attempt.heldBecause[0]).toBe('tests.broke:__proto__');
  });

  it('A-M4.4-22 the overlay the seams get is the candidate text EXACTLY (BOM and CRLF files keep them), once per run, and the seam is not given a path of the copy', async () => {
    const root = await project();
    const crlf = (await readFile(TEAM_CHAT_API, 'utf8')).replace(/\n/g, '\r\n');
    await writeFile(join(root, API_FILE), `\uFEFF${crlf}`);
    const a = newLog();
    const out = await verifyCandidate(await opts(root, a), deps(a));
    expect(out.attempt.result, JSON.stringify(out.attempt.heldBecause)).toBe('verified');
    const text = a.tests[0]!.overlay[0].text as string;
    expect(text.startsWith('﻿')).toBe(true);
    expect(text).toContain('\r\n  if (res.status === 204) return null;\r\n');
    expect(text.split('\n').every((l, i, all) => i === all.length - 1 || l.endsWith('\r'))).toBe(true);
    for (const c of a.copies) {
      expect(JSON.stringify(a.tests)).not.toContain(c);
      expect(JSON.stringify(a.records)).not.toContain(c);
    }
    expect(a.tests[0]!.rootDir).toBe(root);
    expect((await readdir(root)).sort()).toEqual(['client', 'package.json']);
  });
});

describe('A-M4.4-17/22/23 mutation pass 2 killers (survivors V25 V31 V33 V34 V35 V36 of the reduced pass)', () => {
  it('A-M4.4-22 (V25) the baseline run (no baseline given) and the patched run are both called with trust: true', async () => {
    const root = await project();
    const log = newLog();
    const trusts: unknown[] = [];
    const d = deps(log, { runTests: async (o: any) => (trusts.push(o.trust), OK()) });
    await verifyCandidate(await opts(root, log, { baseline: null }), d);
    expect(trusts).toEqual([true, true]);
  });

  it('A-M4.4-23 (V31) a target file that is not valid UTF-8 is never rewritten: candidate.notApplicable, no test run, no recording', async () => {
    const root = await project();
    const orig = await readFile(join(root, API_FILE));
    const nl = orig.indexOf(0x0a); // an invalid byte inside a trailing comment of line 1: every line number stays the same
    await (await import('node:fs/promises')).writeFile(join(root, API_FILE), Buffer.concat([orig.subarray(0, nl), Buffer.from(' // '), Buffer.from([0xff, 0xfe]), orig.subarray(nl)]));
    const log = newLog();
    const out = await verifyCandidate(await opts(root, log), deps(log));
    expect(out.attempt.heldBecause).toEqual(['candidate.notApplicable']);
    expect(out.attempt.result).toBe('held');
    expect(log.tests).toHaveLength(0);
    expect(log.records).toHaveLength(0);
  });

  it('A-M4.4-17 (V33) verifyFinding tries a candidate id listed twice only ONCE', async () => {
    const root = await project();
    const log = newLog();
    const f = await teamChatFinding();
    const c = f.candidates[0]!;
    const o = await opts(root, log, { finding: { ...f, candidates: [c, c] }, baseline: testRun([]), candidateId: undefined });
    const outs = await verifyFinding(o, deps(log));
    expect(outs).toHaveLength(1);
  });

  it('A-M4.4-17 (V34) a candidate id that the finding does not list is candidate.notApplicable BEFORE anything is copied', async () => {
    const root = await project();
    const log = newLog();
    const f = await teamChatFinding();
    const out = await verifyCandidate(await opts(root, log, { finding: { ...f, candidates: [] } }), deps(log));
    expect(out.attempt.heldBecause).toEqual(['candidate.notApplicable']);
    expect(log.copies).toHaveLength(0);
    expect(log.tests).toHaveLength(0);
  });

  it('A-M4.4-17 (V35) a missing project folder is the library error folder.notFound (thrown), not a held verdict', async () => {
    const root = await project();
    const log = newLog();
    const err = await thrown(verifyCandidate(await opts(join(root, 'does-not-exist'), log), deps(log)));
    expect(err?.code).toBe('folder.notFound');
    expect(log.copies).toHaveLength(0);
  });

  it('A-M4.4-17 (V36) a test id whose 150th UTF-16 unit would cut an emoji in half is cut BEFORE the emoji: no lone surrogate in heldBecause', async () => {
    const root = await project();
    const log = newLog();
    const id = `${'a'.repeat(149)}\u{1F600}`;
    const base = testRun([{ id, status: 'pass' }]);
    const d = deps(log, { runTests: async () => testRun([{ id, status: 'fail' }]) });
    const out = await verifyCandidate(await opts(root, log, { baseline: base }), d);
    const r = out.attempt.heldBecause.find((x: string) => x.startsWith('tests.broke:'));
    expect(r).toBe(`tests.broke:${'a'.repeat(149)}`);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(r ?? '')).toBe(false);
  });
});
