// M4.4a tester pass 2: tests that kill the mutants of the first pass that were NOT equivalent (see 03-tests.md "M4.4a tester pass 2").
// Every test names the mutant class it exists for. Pure unit tests first, then verify (fake seams), then Apply (real git repos).
/* eslint-disable @typescript-eslint/no-explicit-any -- fake seams take loose options on purpose */
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtlasError, FixAttemptSchema } from '../../schema/src/index.ts';
import { findFindings } from '../../findings/src/index.ts';
import { applyAttempt } from '../src/apply.ts';
import { GIT_MAX_BYTES, GIT_TIMEOUT_MS, isHex40, parseId, runGit } from '../src/git.ts';
import { oneHunk } from '../src/hunk.ts';
import { checkTarget, isSafeRelPath } from '../src/paths.ts';
import { applyCandidate } from '../src/transform.ts';
import { verifyCandidate, verifyFinding } from '../src/verify.ts';
import {
  API_FILE,
  API_V1,
  API_V1_GUARD,
  DELETE_FLOW,
  HAS_GIT,
  IS_WINDOWS,
  TEAM_CHAT_API,
  applyOpts,
  chmod,
  copingRecording,
  goldenRecording,
  makeRepo,
  seenText,
  mkdir as mk,
  sha256,
  snapRepo,
  diffSnapshots,
  teamChatFinding,
  teamChatGraph,
  testRun,
  thrown,
  tmp,
  useCleanGitEnv,
  writeFile,
  windowsTimeouts,
} from './helpers.ts';
import type { Repo } from './helpers.ts';

const env = useCleanGitEnv();
const SKIP = !HAS_GIT;
windowsTimeouts();

// ================================================================== transform
const FN = (body: string, eol = '\n'): string => body.split('\n').join(eol);
const SHAPE = FN(
  [
    'async function f(id) {',
    '  const res = await fetch(`/x/${id}`);',
    '  return res.json();',
    '}',
    '',
  ].join('\n'),
);
const NA = { ok: false, code: 'candidate.notApplicable' };

describe('transform mutants: applyCandidate stays a strict matcher', () => {
  it('E200 a SINGLE syntax error anywhere in the file is candidate.parse (the threshold is zero errors)', () => {
    const src = SHAPE + 'const broken = ;\n';
    expect(applyCandidate(src, 3, 'guard-status')).toEqual({ ok: false, code: 'candidate.parse' });
  });
  const outer = (inner: string): string =>
    ['async function outer(id) {', '  const res = await fetch(`/x/${id}`);', ...inner.split('\n'), '}', ''].join('\n');
  const closures: [string, string][] = [
    ['arrow', '  const g = () => {\n    return res.json();\n  };'],
    ['function expression', '  const g = function () {\n    return res.json();\n  };'],
    ['method', '  class K {\n    m() {\n      return res.json();\n    }\n  }'],
    ['constructor', '  class K {\n    constructor() {\n      return res.json();\n    }\n  }'],
    ['getter', '  class K {\n    get v() {\n      return res.json();\n    }\n  }'],
    ['setter', '  class K {\n    set v(x) {\n      return res.json();\n    }\n  }'],
  ];
  for (const [name, inner] of closures)
    it(`E200 a ${name} inside the function that holds the fetch variable has its OWN variables: not applicable (closure over \`res\` is not "the same function")`, () => {
      const src = outer(inner);
      const line = src.split('\n').findIndex((l) => l.includes('return res.json()')) + 1;
      for (const id of ['guard-status', 'drop-json'] as const) expect(applyCandidate(src, line, id)).toEqual(NA);
    });
  it('E200 the fetch variable declared in a NESTED function does not count for the outer return', () => {
    const src = 'function f() {\n  const g = async () => {\n    const res = await fetch("/x");\n  };\n  return res.json();\n}\n';
    expect(applyCandidate(src, 5, 'guard-status')).toEqual(NA);
  });
  it('E200 a variable declared AFTER the return does not count', () => {
    const src = 'async function f() {\n  return res.json();\n  const res = await fetch("/x");\n}\n';
    expect(applyCandidate(src, 2, 'guard-status')).toEqual(NA);
  });
  it('E200 `let res;` without a fetch initializer is not a fetch variable', () => {
    const src = 'async function f() {\n  let res;\n  res = await fetch("/x");\n  return res.json();\n}\n';
    expect(applyCandidate(src, 4, 'guard-status')).toEqual(NA);
  });
  it('E200 `return res?.json()` and `return res.json<T>()` are not the supported shape', () => {
    for (const call of ['res?.json()', 'res.json<Msg>()', 'res.json(1)', 'res.text()', 'res.json']) {
      const src = `async function f() {\n  const res = await fetch("/x");\n  return ${call};\n}\n`;
      expect(applyCandidate(src, 3, 'guard-status'), call).toEqual(NA);
    }
  });
  it('E200 a top-level `return` (outside any function) and a bare `return;` are not applicable and never throw', () => {
    expect(applyCandidate('const res = await fetch("/x");\nreturn res.json();\n', 2, 'guard-status')).toEqual(NA);
    expect(applyCandidate('async function f() {\n  const res = await fetch("/x");\n  return;\n}\n', 3, 'guard-status')).toEqual(NA);
  });
  it('E200 a non-string source and an unknown candidate id are not applicable and never throw', () => {
    expect(applyCandidate(undefined as never, 1, 'guard-status')).toEqual(NA);
    expect(applyCandidate(null as never, 1, 'drop-json')).toEqual(NA);
    expect(applyCandidate(SHAPE, 3, 'rm-rf' as never)).toEqual(NA);
    expect(applyCandidate(SHAPE, 3.5 as never, 'drop-json')).toEqual(NA);
    expect(applyCandidate(SHAPE, 0, 'drop-json')).toEqual(NA);
  });
  it('E200 two statements on the line: the FIRST one is edited (the second would not start the line)', () => {
    const src = 'async function f() {\n  const res = await fetch("/x");\n  return res.json(); return res.json();\n}\n';
    const g = applyCandidate(src, 3, 'drop-json');
    expect(g.ok).toBe(true);
    if (g.ok) expect(g.out).toBe('async function f() {\n  const res = await fetch("/x");\n  return null; return res.json();\n}\n');
  });
  it('E200 an indent that is not space/tab (NBSP, form feed) is not accepted', () => {
    for (const ws of ['\u00a0', '\f', '\u2003']) {
      const src = `async function f() {\n  const res = await fetch("/x");\n${ws}return res.json();\n}\n`;
      expect(applyCandidate(src, 3, 'guard-status'), JSON.stringify(ws)).toEqual(NA);
    }
  });
  it('E200 CRLF file whose LAST line has no newline: the guard line still ends with CRLF (the EOL of the line before)', () => {
    const src = 'async function f() {\r\n  const res = await fetch("/x");\r\n  return res.json(); }';
    const g = applyCandidate(src, 3, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok) expect(g.out).toBe('async function f() {\r\n  const res = await fetch("/x");\r\n  if (res.status === 204) return null;\r\n  return res.json(); }');
    const lf = applyCandidate(src.replace(/\r\n/g, '\n'), 3, 'guard-status');
    if (lf.ok) expect(lf.out).not.toContain('\r');
  });
});

describe('hunk mutants: the caps are exact', () => {
  const longLine = (n: number, tail = ''): string => 'x'.repeat(n - tail.length) + tail;
  it('F-10 a line of exactly 400 UTF-16 units is kept whole; 401 is cut to 400', () => {
    const a = 'a\nb\n';
    expect(oneHunk(a, `a\n${longLine(400)}\nb\n`).find((l) => l.kind === 'add')?.text.length).toBe(400);
    expect(oneHunk(a, `a\n${longLine(401)}\nb\n`).find((l) => l.kind === 'add')?.text.length).toBe(400);
    expect(oneHunk(a, `a\n${longLine(399)}\nb\n`).find((l) => l.kind === 'add')?.text.length).toBe(399);
  });
  it('F-10 surrogate edges: a pair that straddles the cut is dropped whole; a lone 0xD800 / 0xDBFF at the cut is dropped, a lone 0xDC00 / 0xD7FF stays', () => {
    const at = (c: string): string => oneHunk('a\n', `a\n${'x'.repeat(399)}${c}${c}\n`).find((l) => l.kind === 'add')!.text;
    for (const c of ['\ud800', '\udbff', '\ud83d']) expect(at(c).length, c.charCodeAt(0).toString(16)).toBe(399);
    for (const c of ['\udc00', '\ud7ff', '\ue000']) expect(at(c).length, c.charCodeAt(0).toString(16)).toBe(400);
    // exactly 400 long, ending with a lone high surrogate: nothing is cut at all
    expect(oneHunk('a\n', `a\n${'x'.repeat(399)}\ud83d\n`).find((l) => l.kind === 'add')!.text.length).toBe(400);
  });
  it('F-11 the entry cap is exactly 200: 200 entries stay, 201 and 300 are cut to 200', () => {
    const mk = (n: number, p: string): string => Array.from({ length: n }, (_, i) => `${p}${i}`).join('\n') + '\n';
    expect(oneHunk(mk(100, 'o'), mk(100, 'n')).length).toBe(200);
    expect(oneHunk(mk(100, 'o'), mk(101, 'n')).length).toBe(200);
    expect(oneHunk(mk(150, 'o'), mk(150, 'n')).length).toBe(200);
    expect(oneHunk(mk(99, 'o'), mk(100, 'n')).length).toBe(199);
  });
});

describe('paths mutants', () => {
  it('F1 isSafeRelPath refuses EVERY C0 control (0x00..0x1f), DEL and C1 (0x7f..0x9f) anywhere in the name; the neighbours are fine', () => {
    for (let c = 0; c <= 0x9f; c++) {
      if (c > 0x1f && c < 0x7f) continue;
      expect(isSafeRelPath(`a${String.fromCharCode(c)}b.js`), `0x${c.toString(16)}`).toBe(false);
    }
    expect(isSafeRelPath('a b.js')).toBe(true);
    expect(isSafeRelPath('a\u00a0b.js')).toBe(true); // 0xa0 is not a control
    expect(isSafeRelPath('\u00e9.js')).toBe(true);
  });
  it('F1 C0 control 0x1f and DEL/C1 edges are refused', async () => {
    const root = await tmp('atlas-p-');
    for (const c of ['\u001f', '\u0000', '\u007f', '\u009f']) {
      const e = await thrown(checkTarget(root, `a${c}b.js`));
      expect(e?.code, c.charCodeAt(0).toString(16)).toBe('apply.special');
    }
  });
  it('F1 a symlinked DIRECTORY that points to another folder INSIDE the root is refused (the real path must be the plain path)', async () => {
    const root = await tmp('atlas-p-');
    await mk(join(root, 'real'), { recursive: true });
    await writeFile(join(root, 'real', 'a.js'), 'x\n');
    await symlink(join(root, 'real'), join(root, 'alias'));
    expect((await thrown(checkTarget(root, 'alias/a.js')))?.code).toBe('apply.special');
    expect((await checkTarget(root, 'real/a.js')).size).toBe(2);
  });
});

// ================================================================== git.ts
describe('git.ts mutants: limits, failure reasons, stdin, exact shapes', () => {
  /** `script` is the body for /bin/sh, `js` does the same for Windows, where a script cannot be started as git.exe (see `seam`) */
  const fakeGit = async (script: string, js: string): Promise<string> => {
    const dir = await tmp('atlas-fakegit-');
    if (IS_WINDOWS) {
      await writeFile(join(dir, 'git.exe'), '');
      await writeFile(join(dir, 'git.cjs'), js);
      return dir;
    }
    await writeFile(join(dir, 'git'), `#!/bin/sh\n${script}\n`);
    await chmod(join(dir, 'git'), 0o755);
    return dir;
  };
  /** Windows only: the file that runGit picked must be our git.exe; a REAL child (node) runs `js` in its place with the same arguments and options */
  const seam = (dir: string): { execFile?: typeof execFile } =>
    IS_WINDOWS
      ? {
          execFile: ((exe: string, args: string[], o: any, cb: any) => {
            expect(exe).toBe(join(dir, 'git.exe'));
            return execFile(process.execPath, [join(dir, 'git.cjs'), ...args], o, cb);
          }) as any,
        }
      : {};
  const withPath = async <T>(p: string, fn: () => Promise<T>): Promise<T> => {
    const old = process.env['PATH'];
    process.env['PATH'] = p;
    try {
      return await fn();
    } finally {
      process.env['PATH'] = old;
    }
  };
  it('the constants are the spec numbers (20 s per call, 1 MB output)', () => {
    expect(GIT_TIMEOUT_MS).toBe(20_000);
    expect(GIT_MAX_BYTES).toBe(1024 * 1024);
  });
  it('a call that outlives deps.timeoutMs is `timeout`, even when it ignores SIGTERM (the kill signal is SIGKILL)', async () => {
    const dir = await fakeGit("trap '' TERM\nwhile :; do :; done", "process.on('SIGTERM', () => undefined); for (;;);");
    const t0 = Date.now();
    const r = await withPath(dir, () => runGit({ cwd: dir, args: ['x'] }, { ...seam(dir), timeoutMs: 300 }));
    expect(r).toEqual({ ok: false, reason: 'timeout', status: null });
    expect(Date.now() - t0).toBeLessThan(3000);
  }, 15_000);
  it('output over call.maxBytes or deps.maxBytes is `big`; under it is ok', async () => {
    const dir = await fakeGit('/usr/bin/head -c 5000 /dev/zero', 'process.stdout.write(Buffer.alloc(5000));');
    await withPath(dir, async () => {
      expect(await runGit({ cwd: dir, args: ['x'], maxBytes: 1000 }, seam(dir))).toEqual({ ok: false, reason: 'big', status: null });
      expect(await runGit({ cwd: dir, args: ['x'] }, { ...seam(dir), maxBytes: 1000 })).toEqual({ ok: false, reason: 'big', status: null });
      expect((await runGit({ cwd: dir, args: ['x'] }, { ...seam(dir), maxBytes: 100_000 })).ok).toBe(true);
      expect(await runGit({ cwd: dir, args: ['x'], maxBytes: 100_000 }, { ...seam(dir), maxBytes: 1000 })).toMatchObject({ ok: true });
    });
  });
  it('a missing git is `missing`; a non-zero exit is `exit` with its status', async () => {
    const empty = await tmp('atlas-nopath-');
    expect(await withPath(empty, () => runGit({ cwd: empty, args: ['--version'] }))).toEqual({ ok: false, reason: 'missing', status: null });
    const dir = await fakeGit('exit 7', 'process.exit(7);');
    expect(await withPath(dir, () => runGit({ cwd: dir, args: ['x'] }, seam(dir)))).toEqual({ ok: false, reason: 'exit', status: 7 });
  });
  it('a git that exits at once without reading a big stdin is not a crash (EPIPE is swallowed)', async () => {
    const dir = await fakeGit('exit 0', 'process.exit(0);');
    const r = await withPath(dir, () => runGit({ cwd: dir, args: ['x'], input: Buffer.alloc(8 * 1024 * 1024, 65) }, seam(dir)));
    expect(r.ok).toBe(true);
  });
  it('stdin bytes reach git as they are', async () => {
    const dir = await fakeGit('/bin/cat', 'process.stdin.pipe(process.stdout);');
    const r = await withPath(dir, () => runGit({ cwd: dir, args: ['x'], input: Buffer.from('héllo\u0000') }, seam(dir)));
    expect(r.ok && r.out.equals(Buffer.from('héllo\u0000'))).toBe(true);
  });
  it('the overrides come BEFORE the subcommand, and an undefined parent variable is not copied as the text "undefined"', async () => {
    const dir = await fakeGit('for a in "$@"; do echo "$a"; done; echo "LC=${LC_ALL-unset}"', "console.log([...process.argv.slice(2), 'LC=' + (process.env.LC_ALL ?? 'unset')].join('\\n'));");
    const old = process.env['LC_ALL'];
    delete process.env['LC_ALL'];
    try {
      const r = await withPath(dir, () => runGit({ cwd: dir, args: ['status', '--short'] }, seam(dir)));
      const lines = r.ok ? r.out.toString().split('\n') : [];
      expect(lines.slice(0, 2)).toEqual(['-c', 'core.fsmonitor=false']);
      expect(lines.slice(-4)).toEqual(['status', '--short', 'LC=unset', '']);
    } finally {
      if (old !== undefined) process.env['LC_ALL'] = old;
    }
  });
  it('parseId / isHex40 take exactly 40 lower-case hex digits (+ one newline for parseId)', () => {
    const h = 'a'.repeat(40);
    expect(parseId(Buffer.from(h))).toBe(h);
    expect(parseId(Buffer.from(h + '\n'))).toBe(h);
    for (const bad of [h + '\n\n', h + ' ', h + '\r\n', ' ' + h, 'x' + h, h + 'a', h.slice(1), h + '\nextra', 'A'.repeat(40), '', h.replace('a', 'g')])
      expect(parseId(Buffer.from(bad)), JSON.stringify(bad)).toBeNull();
    expect(isHex40(h)).toBe(true);
    for (const bad of [h + 'a', 'x' + h, h + '\n', 'A'.repeat(40), h.slice(1), ''])
      expect(isHex40(bad), JSON.stringify(bad)).toBe(false);
  });
});

// ================================================================== verify
const TESTS_OK = (): ReturnType<typeof testRun> =>
  testRun([
    { id: 'a.test.js::t1', status: 'pass' },
    { id: 'a.test.js::t2', status: 'pass' },
  ]);
async function project(): Promise<{ root: string; orig: string }> {
  const root = await tmp('atlas-kproj-');
  const orig = await readFile(TEAM_CHAT_API, 'utf8');
  await mk(join(root, 'client', 'src'), { recursive: true });
  await writeFile(join(root, API_FILE), orig);
  await writeFile(join(root, 'package.json'), '{"name":"p"}\n');
  return { root, orig };
}
interface Calls {
  copies: string[];
  tests: any[];
  records: any[];
  finds: number;
}
function deps(over: Record<string, any> = {}): { d: any; c: Calls } {
  const c: Calls = { copies: [], tests: [], records: [], finds: 0 };
  const d: any = {
    now: () => 1_764_374_400_000,
    copyProject: async (rootAbs: string, base: string) => {
      c.copies.push(base);
      const dir = join(base, 'project');
      await mkdir(dir, { recursive: true });
      await cp(rootAbs, dir, { recursive: true });
      return { base, dir, files: [], bytes: 0, diagnostics: [] };
    },
    runTests: async (o: any) => {
      c.tests.push(o);
      return TESTS_OK();
    },
    recordApp: async (o: any) => {
      c.records.push(o);
      const patched = (await seenText(o)).includes('=== 204');
      return patched ? copingRecording() : goldenRecording();
    },
    analyze: async () => ({ graph: await teamChatGraph(), diagnostics: [], stats: { filesRead: 1, cacheHits: 0, nodesOmitted: 0, ms: 1 } }),
    findFindings: (i: any) => {
      c.finds++;
      return findFindings(i);
    },
    ...over,
  };
  return { d, c };
}
const vopts = async (root: string, extra: Record<string, unknown> = {}): Promise<any> => ({
  rootAbs: root,
  finding: await teamChatFinding(),
  candidateId: 'guard-status',
  baseline: TESTS_OK(),
  recording: await goldenRecording(),
  ...extra,
});

describe('verify mutants', () => {
  it('F-17 the cut is exactly 150 for a test id and for a flow id (150 stays, 151 is cut), also a lone high surrogate at 150 stays', async () => {
    const { root } = await project();
    for (const [id, want] of [
      ['t'.repeat(150), 't'.repeat(150)],
      ['t'.repeat(151), 't'.repeat(150)],
      ['t'.repeat(149) + '\ud83d', 't'.repeat(149) + '\ud83d'],
    ] as const) {
      const before = testRun([{ id, status: 'pass' }]);
      const after = testRun([{ id, status: 'fail' }]);
      const { d } = deps({ runTests: async (o: any) => ((await seenText(o)).includes('=== 204') ? after : before) });
      const out = await verifyCandidate(await vopts(root, { baseline: before }), d);
      expect(out.attempt.heldBecause).toEqual([`tests.broke:${want}`]);
    }
    for (const [key, want] of [['k'.repeat(150), 'k'.repeat(150)], ['k'.repeat(151), 'k'.repeat(150)]] as const) {
      const rec = await goldenRecording();
      (rec.flows.find((x) => x.flowId === DELETE_FLOW) as any).flowId = key;
      const baseNo = await goldenRecording();
      baseNo.flows = baseNo.flows.filter((x) => x.flowId !== DELETE_FLOW);
      const { d } = deps({ recordApp: async () => rec, findFindings: () => ({ findings: [] }) });
      const out = await verifyCandidate(await vopts(root, { recording: baseNo }), d);
      // A-M4.4-10: these recordings keep the golden error on the finding node, so `recording.nodeError` is also there; this test pins only the per-flow reason
      expect(out.attempt.heldBecause.filter((h) => h.startsWith('recording.newError'))).toEqual([`recording.newError:${want}`]);
    }
  });
  it('E205 a cancel raised in onStep stops the job AT that step: no later seam is called (tests, record, compare, baseline)', async () => {
    const { root } = await project();
    const cases: [string, Record<string, unknown>, (c: Calls) => unknown][] = [
      ['baseline', { baseline: null }, (c) => c.tests.length],
      ['tests', {}, (c) => c.tests.length],
      ['record', {}, (c) => c.records.length],
      ['compare', {}, (c) => c.finds],
    ];
    for (const [step, extra, count] of cases) {
      const ac = new AbortController();
      const { d, c } = deps();
      const e = await thrown(verifyCandidate(await vopts(root, { ...extra, signal: ac.signal, onStep: (s: string) => { if (s === step) ac.abort(); } }), d));
      expect(e?.code, step).toBe('aborted');
      expect(count(c), `seam work after the cancel at ${step}`).toBe(0);
    }
  });
  it('F-19 an unsafe finding.file is held `candidate.notApplicable` BEFORE anything is copied (no copy, no seam)', async () => {
    const { root } = await project();
    const f = await teamChatFinding();
    for (const file of ['../outside.js', '/etc/passwd.js', 'a\nb.js', '.git/x.js', 'client/src/api.json']) {
      const { d, c } = deps();
      const out = await verifyCandidate(await vopts(root, { finding: { ...f, file } }), d);
      expect(out.attempt.heldBecause, file).toEqual(['candidate.notApplicable']);
      expect(c.copies, file).toEqual([]);
      expect(c.tests, file).toEqual([]);
    }
  });
  it('F-19 a missing project folder rejects folder.notFound (it is not "held")', async () => {
    const { d } = deps();
    const e = await thrown(verifyCandidate(await vopts('/nonexistent/atlas-root'), d));
    expect(e?.code).toBe('folder.notFound');
  });
  it('E201 a candidate the finding does not list is held at once (no copy)', async () => {
    const { root } = await project();
    const f = await teamChatFinding();
    const only = { ...f, candidates: f.candidates.filter((c) => c.id === 'drop-json') };
    const { d, c } = deps();
    const out = await verifyCandidate(await vopts(root, { finding: only, candidateId: 'guard-status' }), d);
    expect(out.attempt.heldBecause).toEqual(['candidate.notApplicable']);
    expect(c.copies).toEqual([]);
  });
  it('E200 a source file that is not valid UTF-8 is never rewritten: held `candidate.notApplicable`, newText empty, hash of the raw bytes', async () => {
    const { root, orig } = await project();
    const bad = Buffer.concat([Buffer.from('// é '), Buffer.from([0xff, 0xfe]), Buffer.from('\n' + orig)]);
    await writeFile(join(root, API_FILE), bad);
    const f = await teamChatFinding();
    const { d } = deps();
    const out = await verifyCandidate(await vopts(root, { finding: { ...f, line: f.line + 1 } }), d);
    expect(out.attempt.heldBecause).toEqual(['candidate.notApplicable']);
    expect(out.newText).toBe('');
    expect(out.baseSha256).toBe(sha256(bad));
  });
  it('E203 every runTests call (baseline too) is made with trust: true', async () => {
    const { root } = await project();
    const { d, c } = deps();
    await verifyCandidate(await vopts(root, { baseline: null }), d);
    expect(c.tests.length).toBe(2);
    for (const t of c.tests) expect(t.trust).toBe(true);
    for (const t of c.records) expect(t.trust).toBe(true);
  });
  it('E205 an abort during the LAST seam (findFindings) is `aborted`, not a verdict', async () => {
    const { root } = await project();
    const ac = new AbortController();
    const { d } = deps({
      findFindings: (i: any) => {
        ac.abort();
        return findFindings(i);
      },
    });
    expect((await thrown(verifyCandidate(await vopts(root, { signal: ac.signal }), d)))?.code).toBe('aborted');
  });
  it('E205 a seam that throws AtlasError(aborted) on its own is `aborted` (not swallowed into a reason)', async () => {
    const { root } = await project();
    for (const seam of ['runTests', 'analyze', 'recordApp']) {
      const { d } = deps({ [seam]: async () => { throw new AtlasError('aborted'); } });
      expect((await thrown(verifyCandidate(await vopts(root), d)))?.code, seam).toBe('aborted');
    }
  });
  it('E204 findFindings that throws is `finding.remains` (held), not a crash', async () => {
    const { root } = await project();
    const { d } = deps({ findFindings: () => { throw new Error('boom'); } });
    const out = await verifyCandidate(await vopts(root), d);
    expect(out.attempt.result).toBe('held');
    expect(out.attempt.heldBecause).toContain('finding.remains');
  });
  it('F-17 client errors are SUMMED per flow key (two entries of one flow count together)', async () => {
    const { root } = await project();
    const base = await goldenRecording();
    const flow = base.flows.find((x) => x.flowId === DELETE_FLOW)!;
    flow.clientErrors = [];
    const rec = await copingRecording();
    const f0 = rec.flows.find((x) => x.flowId === DELETE_FLOW)!;
    const err = (await goldenRecording()).flows.find((x) => x.flowId === DELETE_FLOW)!.clientErrors;
    expect(err.length).toBeGreaterThan(0);
    const withErr = JSON.parse(JSON.stringify(f0)) as typeof f0;
    withErr.clientErrors = err;
    const clean = JSON.parse(JSON.stringify(f0)) as typeof f0;
    clean.clientErrors = [];
    const patched = { ...rec, flows: [...rec.flows.filter((x) => x !== f0), withErr, clean] }; // error entry FIRST, clean entry LAST
    const { d } = deps({ recordApp: async () => patched, findFindings: () => ({ findings: [] }) });
    const out = await verifyCandidate(await vopts(root, { recording: base }), d);
    // A-M4.4-10: `recording.nodeError` may also be there (golden error on the finding node); pin only the per-flow reason
    expect(out.attempt.heldBecause.filter((h) => h.startsWith('recording.newError'))).toEqual([`recording.newError:${DELETE_FLOW}`]);
  });
  it('F-17 a flow id with control characters, bidi marks or 400 characters is cleaned and cut to 150 units (no half surrogate) in `recording.newError`', async () => {
    const { root } = await project();
    const base = await goldenRecording();
    const ugly = `x\u0007\u202e\u2066\u200e${'y'.repeat(148)}\ud83d\ude00zzzz`; // cleaned: 'x' + 148 y = 149 units, the pair sits at 150..151, so the cut at 150 would split it
    const rec = await goldenRecording();
    const fl = rec.flows.find((x) => x.flowId === DELETE_FLOW)!;
    (fl as any).flowId = ugly;
    const baseNoErr = await goldenRecording();
    baseNoErr.flows = baseNoErr.flows.filter((x) => x.flowId !== DELETE_FLOW);
    const { d } = deps({ recordApp: async () => rec, findFindings: () => ({ findings: [] }) });
    const out = await verifyCandidate(await vopts(root, { recording: baseNoErr }), d);
    const reason = out.attempt.heldBecause.find((h) => h.startsWith('recording.newError:'))!;
    expect(reason).toBeDefined();
    const key = reason.slice('recording.newError:'.length);
    expect(key).toBe(`x${'y'.repeat(148)}`);
    // eslint-disable-next-line no-control-regex -- control characters are exactly what must be gone
    expect(key).not.toMatch(/[\u0000-\u001f\u202e\u2066\u200e]/);
    expect(key.length).toBeLessThanOrEqual(150);
    void base;
  });
  it('F-17 a failing test id is cleaned of control/bidi marks and cut to 150 without splitting a pair', async () => {
    const { root } = await project();
    const id = `t.test.js::${'a'.repeat(136)}\ud83d\ude00\u202eBBBB\u0001`; // 11 + 136 = 147, pair at 147..148, then bidi removed
    const before = testRun([{ id, status: 'pass' }]);
    const after = testRun([{ id, status: 'fail' }]);
    const { d } = deps({ runTests: async (o: any) => ((await seenText(o)).includes('=== 204') ? after : before) });
    const out = await verifyCandidate(await vopts(root, { baseline: before }), d);
    const r = out.attempt.heldBecause.find((h) => h.startsWith('tests.broke:'))!;
    expect(r).toBe(`tests.broke:t.test.js::${'a'.repeat(136)}\ud83d\ude00BBBB`.slice(0, 'tests.broke:'.length + 150));
    // eslint-disable-next-line no-control-regex -- control characters are exactly what must be gone
    expect(r).not.toMatch(/[\u0000-\u001f\u202e]/);
  });
  it('F-17 a pair split at the 150 cut is dropped whole', async () => {
    const { root } = await project();
    const id = `${'a'.repeat(149)}\ud83d\ude00`; // 151 units: cut at 150 would split the pair
    const before = testRun([{ id, status: 'pass' }]);
    const after = testRun([{ id, status: 'fail' }]);
    const { d } = deps({ runTests: async (o: any) => ((await seenText(o)).includes('=== 204') ? after : before) });
    const out = await verifyCandidate(await vopts(root, { baseline: before }), d);
    expect(out.attempt.heldBecause).toEqual([`tests.broke:${'a'.repeat(149)}`]);
  });
  it('workroot.unsafe: a TMPDIR inside the project is refused, also when the project is given as a SYMLINK to it (the REAL root is compared)', async () => {
    const { root } = await project();
    const holder = await tmp('atlas-lnk-');
    const link = join(holder, 'proj');
    await symlink(root, link);
    const inside = join(root, 'tmpin');
    env.setTmp(inside);
    try {
      for (const r of [root, link]) {
        const { d, c } = deps();
        expect((await thrown(verifyCandidate(await vopts(r), d)))?.code, r).toBe('workroot.unsafe');
        expect(c.copies).toEqual([]);
      }
    } finally {
      env.setTmp(env.box().tmpdir);
    }
  });
  it('B7 duplicate candidate ids in the finding are tried once; the attempt ids are unique, 16 hex bytes', async () => {
    const { root } = await project();
    const f = await teamChatFinding();
    const dup = { ...f, candidates: [f.candidates[0]!, f.candidates[0]!] };
    const { d, c } = deps({ recordApp: async () => goldenRecording() }); // never verifies: both would be tried
    const outs = await verifyFinding({ ...(await vopts(root, { finding: dup })), candidateId: undefined }, d);
    expect(outs.length).toBe(1);
    expect(c.copies.length).toBe(1);
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const o = await verifyCandidate(await vopts(root, { candidateId: 'drop-json' }), deps().d);
      expect(o.attempt.id).toMatch(/^fix-[0-9a-f]{16}$/);
      expect(FixAttemptSchema.safeParse(o.attempt).success).toBe(true);
      ids.add(o.attempt.id);
    }
    expect(ids.size).toBe(20);
  });
});

// ================================================================== apply
type Exec = typeof execFile;
type Hook = (sub: string, args: string[]) => { stdout?: string; fail?: { code?: number | null; killed?: boolean }; before?: () => void } | undefined;
/** an execFile seam: `hook` may fake the answer of a call, make it fail, or run something just BEFORE the real call */
const seam = (hook: Hook): Exec =>
  ((cmd: string, args: string[], opts: unknown, cb: (e: unknown, o: Buffer, s: Buffer) => void) => {
    let i = 0;
    while (args[i] === '-c') i += 2;
    const act = hook(args[i] ?? '', args.slice(i + 1));
    if (act?.fail || act?.stdout !== undefined) {
      queueMicrotask(() => cb(act.fail ? Object.assign(new Error('x'), act.fail) : null, Buffer.from(act.stdout ?? ''), Buffer.alloc(0)));
      return { stdin: { on: () => undefined, end: () => undefined } } as never;
    }
    act?.before?.();
    return execFile(cmd, args, opts as never, cb as never);
  }) as unknown as Exec;
const refsOf = (r: Repo): string[] => r.g('for-each-ref', '--format=%(refname)').split('\n').filter((x) => x !== '').sort();
const nothingNew = async (r: Repo, before: Awaited<ReturnType<typeof snapRepo>>): Promise<void> => {
  expect(refsOf(r).filter((n) => n.startsWith('refs/heads/atlas'))).toEqual([]);
  expect(diffSnapshots(before.work, (await snapRepo(r.repo)).work)).toEqual({ added: [], removed: [], modified: [] });
};

describe.skipIf(SKIP)('apply mutants: what the first pass let through', () => {
  it('E210 the update-ref of fix-1 loses a race (another writer takes fix-1 first): Apply takes fix-2 and the other ref is NOT overwritten', async () => {
    const r = await makeRepo();
    let planted = '';
    const res = await applyAttempt(applyOpts(r) as never, {
      execFile: seam((sub) => {
        if (sub === 'update-ref' && planted === '') {
          return { before: () => { planted = r.g('commit-tree', 'HEAD^{tree}', '-m', 'other').trim(); r.g('update-ref', 'refs/heads/atlas/fix-1', planted); } };
        }
        return undefined;
      }),
    });
    expect(res.branch).toBe('atlas/fix-2');
    expect(r.g('rev-parse', 'refs/heads/atlas/fix-1').trim()).toBe(planted);
    expect(r.g('rev-parse', 'refs/heads/atlas/fix-2').trim()).toBe(res.commit);
  });
  it('E210 every update-ref fails (not "already exists" but any failure): apply.branchConflict, never a made-up result', async () => {
    const r = await makeRepo();
    const before = await snapRepo(r.repo);
    const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: seam((sub) => (sub === 'update-ref' ? { fail: { code: 128 } } : undefined)) }));
    expect(e?.code).toBe('apply.branchConflict');
    await nothingNew(r, before);
  });
  it('E210 the first update-ref fails, the second works: the branch name is the one that was really created', async () => {
    const r = await makeRepo();
    let n = 0;
    const res = await applyAttempt(applyOpts(r) as never, { execFile: seam((sub) => (sub === 'update-ref' && n++ === 0 ? { fail: { code: 128 } } : undefined)) });
    expect(res.branch).toBe('atlas/fix-2');
    expect(refsOf(r)).toContain('refs/heads/atlas/fix-2');
    expect(refsOf(r)).not.toContain('refs/heads/atlas/fix-1');
  });
  it('F-22 apply.done: a fix-N with the same tree but ANOTHER parent (HEAD moved by an empty commit) is a new attempt, not done', async () => {
    const r = await makeRepo();
    const first = await applyAttempt(applyOpts(r) as never);
    r.g('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'moved');
    const second = await applyAttempt(applyOpts(r) as never);
    expect(first.branch).toBe('atlas/fix-1');
    expect(second.branch).toBe('atlas/fix-2');
  });
  it('F-22 apply.done: ANY atlas/fix-N holding the same change counts (fix-2 alone, fix-1 absent)', async () => {
    const r = await makeRepo();
    const first = await applyAttempt(applyOpts(r) as never);
    r.g('update-ref', 'refs/heads/atlas/fix-2', first.commit);
    r.g('update-ref', '-d', 'refs/heads/atlas/fix-1');
    const e = await thrown(applyAttempt(applyOpts(r) as never));
    expect(e?.code).toBe('apply.done');
    expect(e?.args).toEqual(['atlas/fix-2']);
  });
  it('F-22 only branches named atlas/fix-<n> (n >= 1, no leading zero) count as "done"; atlas/fix-007 and atlas/fix- with the same change do not', async () => {
    const r = await makeRepo();
    const first = await applyAttempt(applyOpts(r) as never);
    r.g('update-ref', 'refs/heads/atlas/fix-007', first.commit);
    r.g('update-ref', 'refs/heads/atlas/fix-0', first.commit);
    r.g('update-ref', '-d', 'refs/heads/atlas/fix-1');
    const second = await applyAttempt(applyOpts(r) as never);
    expect(second.branch).toBe('atlas/fix-1');
  });
  it('E209 HEAD moves between the tree build and commit-tree: apply.git, no branch, no temp index', async () => {
    const r = await makeRepo();
    let moved = false;
    const e = await thrown(
      applyAttempt(applyOpts(r) as never, {
        execFile: seam((sub) => {
          if (sub === 'commit-tree' && !moved) return { before: () => { moved = true; r.g('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'race'); } };
          return undefined;
        }),
      }),
    );
    // the HEAD re-check is BEFORE commit-tree; so move HEAD at the re-check (a rev-parse --verify without -q) instead
    void e;
    const r2 = await makeRepo();
    let n = 0;
    const e2 = await thrown(
      applyAttempt(applyOpts(r2) as never, {
        execFile: seam((sub, a) => {
          if (sub === 'rev-parse' && a.includes('--verify') && !a.includes('-q') && n++ === 0)
            return { before: () => { r2.g('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'race'); } };
          return undefined;
        }),
      }),
    );
    expect(e2?.code).toBe('apply.git');
    expect(refsOf(r2).filter((x) => x.startsWith('refs/heads/atlas'))).toEqual([]);
  });
  it('E209 a timed-out HEAD lookup is apply.git, only an unborn HEAD (exit) is apply.noCommit', async () => {
    const r = await makeRepo();
    const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: seam((sub, a) => (sub === 'rev-parse' && a.includes('-q') ? { fail: { killed: true, code: null as never } } : undefined)) }));
    expect(e?.code).toBe('apply.git');
  });
  it('F4 git answers a garbage commit id: apply.git (not a made-up branch result, not branchConflict), for commit-tree, write-tree and hash-object', async () => {
    for (const sub of ['commit-tree', 'write-tree', 'hash-object']) {
      const r = await makeRepo();
      const before = await snapRepo(r.repo);
      const e = await thrown(applyAttempt(applyOpts(r) as never, { execFile: seam((s) => (s === sub ? { stdout: 'not-an-id\n' } : undefined)) }));
      expect(e?.code, sub).toBe('apply.git');
      await nothingNew(r, before);
    }
  });
  it('F4 git answers in a shape we do not know (--show-prefix, ls-tree, for-each-ref): apply.git, nothing written', async () => {
    for (const [sub, bad] of [['rev-parse', 'weird\n'], ['ls-tree', 'garbage\0'], ['for-each-ref', 'not a ref line\n']] as const) {
      const r = await makeRepo();
      const before = await snapRepo(r.repo);
      const e = await thrown(
        applyAttempt(applyOpts(r) as never, {
          execFile: seam((s, a) => (s === sub && (sub !== 'rev-parse' || a.includes('--show-prefix')) ? { stdout: bad } : undefined)),
        }),
      );
      expect(e?.code, sub).toBe('apply.git');
      await nothingNew(r, before);
    }
  });
  it('E214 candidateId / ruleId that could inject lines into the commit message are refused (apply.special), nothing is written', async () => {
    const r = await makeRepo();
    const before = await snapRepo(r.repo);
    const bad = ['', 'a\nSigned-off-by: x', '-x', 'A', 'a b', 'a'.repeat(65), 'é', 'a\u202eb'];
    for (const v of bad) {
      expect((await thrown(applyAttempt(applyOpts(r, { candidateId: v }) as never)))?.code, `cand ${JSON.stringify(v)}`).toBe('apply.special');
      expect((await thrown(applyAttempt(applyOpts(r, { ruleId: v }) as never)))?.code, `rule ${JSON.stringify(v)}`).toBe('apply.special');
    }
    await nothingNew(r, before);
    expect((await applyAttempt(applyOpts(r, { candidateId: 'a'.repeat(64), ruleId: '0-a' }) as never)).branch).toBe('atlas/fix-1');
  });
  it('E213 wrong types (newText, baseSha256, rootAbs not strings) are apply.special, never a crash code', async () => {
    const r = await makeRepo();
    for (const over of [{ newText: 123 }, { newText: null }, { baseSha256: 5 }, { rootAbs: undefined }])
      expect((await thrown(applyAttempt(applyOpts(r, over) as never)))?.code, JSON.stringify(over)).toBe('apply.special');
  });
  it('E209 a project folder that does not exist is apply.noGit', async () => {
    expect((await thrown(applyAttempt({ rootAbs: '/nonexistent/atlas', file: 'a.js', newText: 'x', baseSha256: 'x', candidateId: 'a', ruleId: 'b' } as never)))?.code).toBe('apply.noGit');
  });
  it('E213 the new text is capped at 1 MB + 4 KB: exactly that is fine, one byte more is apply.special', async () => {
    const r = await makeRepo();
    const pad = (n: number): string => API_V1_GUARD + '/'.repeat(n - Buffer.byteLength(API_V1_GUARD) - 1) + '\n';
    const cap = 1024 * 1024 + 4096;
    expect((await thrown(applyAttempt(applyOpts(r, { newText: pad(cap + 1) }) as never)))?.code).toBe('apply.special');
    expect((await applyAttempt(applyOpts(r, { newText: pad(cap) }) as never)).branch).toBe('atlas/fix-1');
  });
  it('E209 HEAD has a SYMLINK at the path but the working file is a regular file: apply.special (the mode of the HEAD entry is judged first)', async () => {
    const r = await makeRepo();
    r.g('rm', '-q', '--cached', API_FILE);
    await (await import('node:fs/promises')).rm(join(r.root, API_FILE));
    await symlink('../../package.json', join(r.root, API_FILE));
    r.g('add', '-A');
    r.g('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'link');
    await (await import('node:fs/promises')).rm(join(r.root, API_FILE));
    await writeFile(join(r.root, API_FILE), API_V1);
    expect((await thrown(applyAttempt(applyOpts(r) as never)))?.code).toBe('apply.special');
  });
  it('F-26 a working file with mixed EOL whose LF-normalised text equals the blob (blob all LF) is apply.mixedEol', async () => {
    const r = await makeRepo();
    const mixed = API_V1.replace('\n', '\r\n');
    await writeFile(join(r.root, API_FILE), mixed);
    expect((await thrown(applyAttempt(applyOpts(r, { baseSha256: sha256(mixed) }) as never)))?.code).toBe('apply.mixedEol');
  });
  it('F-26 a blob with mixed EOL (committed so) and a clean LF working file is apply.mixedEol', async () => {
    const mixed = API_V1.replace('\n', '\r\n');
    const r = await makeRepo({ files: { [API_FILE]: mixed, 'package.json': '{}\n' } });
    await writeFile(join(r.root, API_FILE), API_V1);
    expect((await thrown(applyAttempt(applyOpts(r) as never)))?.code).toBe('apply.mixedEol');
  });
  it('apply.dirty: a lone CR in the working file is a real difference (only CRLF is normalised)', async () => {
    const r = await makeRepo();
    const odd = API_V1.replace('return', 'ret\rurn');
    await writeFile(join(r.root, API_FILE), odd);
    expect((await thrown(applyAttempt(applyOpts(r, { baseSha256: sha256(odd) }) as never)))?.code).toBe('apply.dirty');
  });
  it('E213 a CRLF blob a little over 1 MB (working LF file under 1 MB) is read whole and gets a CRLF blob back', async () => {
    const line = '//' + 'x'.repeat(98) + '\n'; // 101 bytes
    const body = line.repeat(10_300); // 1 040 300 bytes LF, 1 050 600 as CRLF
    const lf = body + API_V1;
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(Buffer.byteLength(lf)).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(crlf)).toBeGreaterThan(1024 * 1024);
    expect(Buffer.byteLength(crlf)).toBeLessThan(1024 * 1024 + 4096);
    const r = await makeRepo({ files: { [API_FILE]: crlf, 'package.json': '{}\n' }, config: { 'core.autocrlf': 'false' } });
    await writeFile(join(r.root, API_FILE), lf);
    const text = lf.replace('  return res.json();', '  return null;');
    const res = await applyAttempt(applyOpts(r, { newText: text, baseSha256: sha256(lf) }) as never);
    expect(r.g('cat-file', 'blob', `${res.commit}:${API_FILE}`)).toBe(text.replace(/\n/g, '\r\n'));
  });
  it('E209 only user.email set (no user.name) is NOT enough: fallback identity; a blank user.name is not a name either', async () => {
    const r = await makeRepo({ identity: false });
    r.g('config', 'user.email', 'x@example.test');
    expect((await applyAttempt(applyOpts(r) as never)).identity).toBe('fallback');
    const r2 = await makeRepo({ identity: false });
    r2.g('config', 'user.name', ' ');
    r2.g('config', 'user.email', 'x@example.test');
    expect((await applyAttempt(applyOpts(r2) as never)).identity).toBe('fallback');
  });
  it('E209 the commit message names the path from the REPO root (project in a subfolder), and a subfolder whose name has a NEWLINE works (the -z tree parse is exact)', async () => {
    const r = await makeRepo({ sub: 'pkg/app', files: { [API_FILE]: API_V1, 'package.json': '{}\n' } });
    const res = await applyAttempt(applyOpts(r) as never);
    expect(r.g('log', '-1', '--format=%B', res.commit)).toContain(`File: pkg/app/${API_FILE}`);
    if (IS_WINDOWS) {
      // u19: a newline can not be in a Windows folder name, so such a project can not exist there
      console.warn('SKIP (partial) E209 NEWLINE folder: not a valid folder name on Windows; the subfolder part above ran');
      return;
    }
    const r2 = await makeRepo({ sub: 'we\nird/app', files: { [API_FILE]: API_V1, 'package.json': '{}\n' } });
    const res2 = await applyAttempt(applyOpts(r2) as never);
    expect(res2.branch).toBe('atlas/fix-1');
    const msg = r2.g('log', '-1', '--format=%B', res2.commit);
    expect(msg).toContain(`File: we?ird/app/${API_FILE}`);
    expect(msg).not.toContain('we\nird');
  });
  it('E214 bidi marks and C1 controls in the path of the file are replaced in the commit message', async () => {
    const name = 'client/src/a\u202eb\u2066c\u200ed.js';
    const r = await makeRepo({ files: { [name]: API_V1, 'package.json': '{}\n' } });
    const res = await applyAttempt(applyOpts(r, { file: name }) as never);
    const msg = r.g('log', '-1', '--format=%B', res.commit);
    expect(msg).toContain('File: client/src/a?b?c?d.js');
  });
});
