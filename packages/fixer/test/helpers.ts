// Test helpers for packages/fixer (tester, M4.4a, tests-first). Nothing here is production code.
// Imports of the schema/findings fixtures are RELATIVE on purpose: `packages/fixer` has no node_modules link yet (the coder runs `pnpm install`).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, vi } from 'vitest';
import { GraphSchema, RuntimeRecordingSchema, TestRunSchema } from '../../schema/src/index.ts';
import type { Graph, RuntimeRecording, TestRun } from '../../schema/src/index.ts';
import { findFindings } from '../../findings/src/index.ts';
import type { Finding } from '../../findings/src/index.ts';

export const IS_WINDOWS = process.platform === 'win32';
export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * u19 (Windows): the same path with forward slashes. git reads `\` as an escape in config files and in `includeIf "gitdir:"` patterns, and
 * the shell that runs fsmonitor / filter / hook commands eats it, so every path the tests write INTO git config goes through this.
 * Git for Windows takes `C:/x/y` as `C:\x\y`. On POSIX it changes nothing.
 */
export const fwd = (p: string): string => (IS_WINDOWS ? p.replace(/\\/g, '/') : p);
/**
 * u19 (Windows CI): one Apply takes about 1.3 s there (some 15 git starts; 0.1-0.3 s on Linux), so a test with three or four Applies passes
 * vitest's 5 s default. Called at the top of each real-git test file; a test with its own timeout keeps it. The per-call cap of git (20 s)
 * is a product limit with its own tests and does not change.
 */
export function windowsTimeouts(): void {
  if (IS_WINDOWS) vi.setConfig({ testTimeout: 30_000 });
}
/**
 * u19: the absolute path of the git the tests run, found WITHOUT the product's resolver (reviewer r3: a broken resolveGit must not move the
 * reference too): `command -v git` on POSIX, `where.exe git` (by its absolute path) on Windows; both run in the OS temp folder.
 */
export function realGitPath(): string {
  const out = IS_WINDOWS
    ? execFileSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'where.exe'), ['git'], { encoding: 'utf8', cwd: tmpdir() })
    : execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', cwd: tmpdir() });
  const first = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '');
  if (first === undefined || !isAbsolute(first)) throw new Error(`realGitPath: no absolute git path in ${JSON.stringify(out)}`);
  return first;
}
export const FIXER_SRC = join(REPO, 'packages', 'fixer', 'src');
export const FIXTURES = join(REPO, 'fixtures');
export const TEAM_CHAT_API = join(FIXTURES, 'team-chat', 'client', 'src', 'api.js');
export const BOM = '﻿';

export const sha256 = (v: string | Buffer): string => createHash('sha256').update(v).digest('hex');
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** Error thrown by a library call, as plain data. Never `instanceof` (the schema module may be loaded twice). */
export async function thrown(
  p: Promise<unknown>,
): Promise<{ name: string; code: string; message: string; args: unknown[] } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { name?: string; code?: string; message?: string; args?: unknown[] };
    return {
      name: String(x.name),
      code: String(x.code),
      message: String(x.message),
      args: x.args ?? [],
    };
  }
}

// ---------------------------------------------------------------- temp dirs
const made: string[] = [];
/** the OS temp folder at import time: tests later point TMPDIR at a private folder that must stay free of leftovers */
const BASE_TMP = tmpdir();
export async function tmp(prefix = 'atlas-fx-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(BASE_TMP, prefix)));
  made.push(dir);
  return dir;
}
afterAll(async () => {
  for (const d of made.splice(0))
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

// ---------------------------------------------------------------- tree hash (the user's folder must not change)
/** path -> "kind:hash" of everything under `dir` (links are NOT followed). */
export async function snapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const name of (await readdir(abs)).sort()) {
      const p = join(abs, name);
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = await lstat(p);
      if (st.isSymbolicLink()) out.set(r, `L:${await readlink(p)}`);
      else if (st.isDirectory()) {
        out.set(r, 'D');
        await walk(p, r);
      } else if (st.isFile())
        out.set(r, `F:${(st.mode & 0o111) !== 0 ? 'x' : '-'}:${sha256(await readFile(p))}`);
      else out.set(r, 'O');
    }
  };
  await walk(dir, '');
  return out;
}
export const treeHash = async (dir: string): Promise<string> =>
  sha256(JSON.stringify([...(await snapshot(dir)).entries()]));
export function diffSnapshots(
  a: Map<string, string>,
  b: Map<string, string>,
): { added: string[]; removed: string[]; modified: string[] } {
  const added = [...b.keys()].filter((k) => !a.has(k)).sort();
  const removed = [...a.keys()].filter((k) => !b.has(k)).sort();
  const modified = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k)).sort();
  return { added, removed, modified };
}

// ---------------------------------------------------------------- findings fixtures (the real engine on the team-chat golden)
const readJson = async (p: string): Promise<unknown> =>
  JSON.parse((await readFile(p, 'utf8')).replace(/\r\n/g, '\n'));
export async function teamChatGraph(): Promise<Graph> {
  return GraphSchema.parse(await readJson(join(FIXTURES, 'team-chat', 'expected-graph.json')));
}
export async function goldenRecording(): Promise<RuntimeRecording> {
  return RuntimeRecordingSchema.parse(
    await readJson(join(FIXTURES, 'team-chat', 'expected-recording.json')),
  );
}
export const DELETE_FLOW = 'request:DELETE /api/messages/:id';
export const DELETE_NODE = 'client:client/src/api.js#deleteMessage';
/** the golden where the app COPES (no client error on the DELETE flow, node ok): the finding is gone */
export async function copingRecording(): Promise<RuntimeRecording> {
  const rec = await goldenRecording();
  const f = rec.flows.find((x) => x.flowId === DELETE_FLOW);
  if (f) f.clientErrors = [];
  const h = rec.health.find((x) => x.nodeId === DELETE_NODE);
  if (h) h.status = 'ok';
  return rec;
}
/** exit criterion 2's finding: no-json-on-204 on deleteMessage, source rec, candidates guard-status then drop-json, line 18 */
export async function teamChatFinding(): Promise<Finding> {
  const res = findFindings({ graph: await teamChatGraph(), recording: await goldenRecording() });
  const f = res.findings.find((x) => x.nodeId === DELETE_NODE && x.candidates.length > 0);
  if (!f) throw new Error('the golden has no fixable finding (fixtures changed?)');
  return f;
}

// ---------------------------------------------------------------- TestRun fixtures
export function testRun(
  tests: { id: string; status: 'pass' | 'flaky' | 'fail' | 'skipped' | 'todo' }[],
  extra: Partial<TestRun> = {},
): TestRun {
  const n = (s: string) => tests.filter((t) => t.status === s).length;
  return TestRunSchema.parse({
    schemaVersion: 1,
    runner: 'vitest',
    isolation: 'none',
    limits: {
      timeoutMs: 300000,
      maxOutputBytes: 5242880,
      cpuEnforced: false,
      memoryEnforced: false,
    },
    exitCode: n('fail') > 0 ? 1 : 0,
    timedOut: false,
    truncated: false,
    durationMs: 10,
    totals: {
      files: 1,
      tests: tests.length,
      pass: n('pass'),
      flaky: n('flaky'),
      fail: n('fail'),
      skipped: n('skipped'),
      todo: n('todo'),
    },
    files: [{ file: 'a.test.js', status: n('fail') > 0 ? 'failed' : 'passed' }],
    tests: tests.map((t) => ({
      id: t.id,
      file: t.id.split('::')[0] ?? 'a.test.js',
      fullName: t.id.split('::')[1] ?? t.id,
      ancestors: [],
      title: t.id,
      status: t.status,
      attempts: [],
    })),
    diagnostics: [],
    ...extra,
  });
}

// ---------------------------------------------------------------- git (real repos in temp folders; Linux only for now)
export const HAS_GIT = spawnSync('git', ['--version']).status === 0;
if (!HAS_GIT)
  console.warn(
    '[fixer tests] `git --version` failed: the real-git tests are SKIPPED (not failed), install git to run them.',
  );
export const GIT_SKIP_REASON =
  'git is not installed (`git --version` failed): the real-git tests of the fixer are skipped';

export interface Sandbox {
  home: string;
  tmpdir: string;
}
/** Per test file: an EMPTY HOME (no user.name, no global hooks), a private TMPDIR (the temp index must vanish from it), no GIT_* from the parent. */
export function useCleanGitEnv(): {
  box: () => Sandbox;
  set: (k: string, v: string | undefined) => void;
  setTmp: (dir: string) => void;
} {
  const saved = new Map<string, string | undefined>();
  let box: Sandbox | undefined;
  const set = (k: string, v: string | undefined): void => {
    if (!saved.has(k)) saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  /** os.tmpdir() reads TMPDIR on POSIX and TEMP / TMP on Windows */
  const setTmp = (dir: string): void => {
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) set(k, dir);
  };
  beforeAll(async () => {
    box = { home: await tmp('atlas-home-'), tmpdir: await tmp('atlas-tmpdir-') };
    for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) set(k, undefined);
    set('HOME', box.home);
    set('XDG_CONFIG_HOME', join(box.home, '.config'));
    setTmp(box.tmpdir);
  });
  afterAll(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return {
    box: () => {
      if (!box) throw new Error('useCleanGitEnv: used before beforeAll');
      return box;
    },
    set,
    setTmp,
  };
}

const SETUP_ENV = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'] ?? '',
  HOME: home,
  LANG: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Setup',
  GIT_AUTHOR_EMAIL: 'setup@example.test',
  GIT_COMMITTER_NAME: 'Setup',
  GIT_COMMITTER_EMAIL: 'setup@example.test',
});
/** run git for the TEST (setup and checks), never through the fixer */
export function git(
  cwd: string,
  args: string[],
  opts: { input?: string | Buffer; env?: Record<string, string> } = {},
): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    input: opts.input,
    env: { ...SETUP_ENV(process.env['HOME'] ?? ''), ...opts.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}
export const gitBuf = (cwd: string, args: string[]): Buffer =>
  execFileSync('git', args, {
    cwd,
    env: SETUP_ENV(process.env['HOME'] ?? ''),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

export const API_V1 =
  "export async function deleteMessage(id) {\n  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });\n  return res.json();\n}\n";
export const API_V1_GUARD = API_V1.replace(
  '  return res.json();',
  '  if (res.status === 204) return null;\n  return res.json();',
);
export const API_V1_DROP = API_V1.replace('  return res.json();', '  return null;');
export const API_FILE = 'client/src/api.js';

export interface MakeRepo {
  /** files relative to the PROJECT folder */
  files?: Record<string, string | Buffer>;
  /** project folder inside the repo ('' = the repo root) */
  sub?: string;
  /** commit everything (default true); false = unborn HEAD */
  commit?: boolean;
  /** `user.name` + `user.email` in the repo config (default true) */
  identity?: boolean;
  config?: Record<string, string>;
  /** hooks to install (executable), name -> script text */
  hooks?: Record<string, string>;
  /** paths (relative to the project) that get the executable bit before the commit */
  exec?: string[];
}
export interface Repo {
  /** repo top level (realpath) */
  repo: string;
  /** the project folder (rootAbs), `repo` or `repo/<sub>` */
  root: string;
  g: (...args: string[]) => string;
}
export async function makeRepo(o: MakeRepo = {}): Promise<Repo> {
  const base = await tmp('atlas-repo-');
  const repo = join(base, 'r');
  await mkdir(repo, { recursive: true });
  const home = process.env['HOME'] ?? base;
  const g = (...args: string[]): string => git(repo, args, { env: { HOME: home } });
  g('init', '-q', '-b', 'main');
  if (o.identity !== false) {
    g('config', 'user.name', 'Test User');
    g('config', 'user.email', 'test@example.test');
  }
  // gpgsign is set AFTER the setup commit (A-M4.4-5): the setup commit must not try to sign
  const late = (k: string): boolean => /gpgsign$/i.test(k);
  for (const [k, v] of Object.entries(o.config ?? {})) if (!late(k)) g('config', k, v);
  const root = o.sub ? join(repo, o.sub) : repo;
  await mkdir(root, { recursive: true });
  const files = o.files ?? { [API_FILE]: API_V1, 'package.json': '{"name":"x"}\n' };
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, text);
  }
  for (const rel of o.exec ?? []) await chmod(join(root, rel), 0o755);
  for (const [name, text] of Object.entries(o.hooks ?? {})) {
    const p = join(repo, '.git', 'hooks', name);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, text);
    await chmod(p, 0o755);
  }
  if (o.commit !== false) {
    g('add', '-A');
    // u19 (Windows): chmod does nothing there and git sets core.filemode=false, so the executable bit is set in the index (what a Windows user does)
    if (IS_WINDOWS) for (const rel of o.exec ?? []) g('update-index', '--chmod=+x', '--', o.sub ? `${o.sub}/${rel}` : rel);
    g('commit', '-q', '--no-verify', '-m', 'init');
  }
  for (const [k, v] of Object.entries(o.config ?? {})) if (late(k)) g('config', k, v);
  return { repo: await realpath(repo), root: await realpath(root), g };
}

/** the options of `applyAttempt` for the standard file */
export function applyOpts(
  r: Repo,
  over: Record<string, unknown> = {},
): {
  rootAbs: string;
  file: string;
  newText: string;
  baseSha256: string;
  candidateId: string;
  ruleId: string;
} & Record<string, unknown> {
  return {
    rootAbs: r.root,
    file: API_FILE,
    newText: API_V1_GUARD,
    baseSha256: sha256(API_V1),
    candidateId: 'guard-status',
    ruleId: 'no-json-on-204',
    ...over,
  };
}

/** `.git` snapshot: everything but git objects and the new branch ref must be byte-identical after Apply */
export const ALLOWED_NEW = (rel: string): boolean =>
  rel === 'objects' ||
  rel.startsWith('objects/') ||
  rel === 'refs/heads/atlas' ||
  rel.startsWith('refs/heads/atlas/') ||
  rel === 'logs/refs/heads/atlas' ||
  rel.startsWith('logs/refs/heads/atlas/');

export async function snapRepo(
  repo: string,
): Promise<{ git: Map<string, string>; work: Map<string, string> }> {
  const all = await snapshot(repo);
  const gitMap = new Map<string, string>();
  const work = new Map<string, string>();
  for (const [k, v] of all) {
    if (k === '.git') continue;
    if (k.startsWith('.git/')) gitMap.set(k.slice(5), v);
    else work.set(k, v);
  }
  return { git: gitMap, work };
}

export async function copyDir(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    force: true,
    errorOnExist: false,
    mode: constants.COPYFILE_FICLONE,
  });
}
export { lstat, readFile, rm, writeFile, mkdir, chmod };

// ---------------------------------------------------------------- M4.4b round 9 (A-M4.4-22..24): what a seam sees of the finding's file
/** the overlay of the options of runTests/recordApp (A-M4.4-22): `[{ rel, text }]`, relative to the seam's own `rootDir` */
export interface SeenOverlay {
  rel: string;
  text: string;
}
/**
 * The text of `client/src/api.js` as a seam would see it. The seams get the USER's folder plus an overlay, so the overlay entry
 * (its `rel` is a tail of `client/src/api.js`: `src/api.js` for the tests root `client`, `client/src/api.js` for the project root) wins;
 * without an overlay the file is read from `rootDir` (the baseline, or `analyze` on its small copy).
 */
export async function seenText(o: { rootDir: string; overlay?: readonly SeenOverlay[] }): Promise<string> {
  const hit = (o.overlay ?? []).find((e) => API_FILE === e.rel || API_FILE.endsWith(`/${e.rel}`));
  if (hit) return hit.text;
  try {
    return await readFile(join(o.rootDir, API_FILE), 'utf8');
  } catch {
    return readFile(join(o.rootDir, 'src', 'api.js'), 'utf8');
  }
}
