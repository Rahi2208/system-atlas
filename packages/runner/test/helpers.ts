// Test helpers for packages/runner (tester run 2). Nothing here is production code.
//
// Layout of a test project: <tmp>/<id>/proj (a copy of a fixture + extra files) with
//   proj/node_modules -> link to a "farm": a THROWAWAY node_modules whose entries are links to this repo's real
//   packages (vitest, jest, ...). The farm is the "original node_modules" of the mirror test. The cache
//   folders (.vite, .vite-temp, .vitest-cache, .cache) are real folders inside the farm with a seed file, so a
//   runner that wrote into them would be seen. The outer vitest process (the one running these tests) writes its
//   own cache into the REAL repo node_modules/.vite, which the farm does not link, so it cannot disturb a listing.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect } from 'vitest';
import { TestRunSchema } from '@system-atlas/schema';
import type { Diagnostic, TestRun } from '@system-atlas/schema';
import { runTests } from '../src/index.ts';
import type { RunTestsOptions } from '../src/index.ts';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
export const FIXTURES = join(REPO, 'fixtures');
export const runnerFixture = (name: string): string => join(FIXTURES, 'runner', name);
export const IS_WINDOWS = process.platform === 'win32';

// ---------------------------------------------------------------- temp dirs
const made: string[] = [];

export async function tmp(prefix = 'atlas-rt-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

/** Remove a folder that may hold links: unlink every link first (never follow), then remove the rest. */
export async function safeRemove(dir: string): Promise<void> {
  const walk = async (d: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = await lstat(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) await unlink(p).catch(() => rm(p, { recursive: false, force: true }).catch(() => undefined));
      else if (st.isDirectory()) await walk(p);
    }
  };
  await walk(dir);
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function cleanupAfterAll(): void {
  afterAll(async () => {
    for (const d of made.splice(0)) await safeRemove(d);
  });
}

// ---------------------------------------------------------------- links
/** Can this machine make links? Returns a reason string when it cannot. */
export async function linkProblem(): Promise<string | null> {
  const base = await tmp('atlas-linkcheck-');
  try {
    await mkdir(join(base, 'target'));
    await symlink(join(base, 'target'), join(base, 'link'), IS_WINDOWS ? 'junction' : 'dir');
    return null;
  } catch (e) {
    return `${(e as NodeJS.ErrnoException).code ?? 'error'}: ${(e as Error).message}`;
  }
}

export async function dirLink(target: string, path: string): Promise<void> {
  await symlink(target, path, IS_WINDOWS ? 'junction' : 'dir');
}

// ---------------------------------------------------------------- the node_modules farm
const CACHE_NAMES = ['.vite', '.vite-temp', '.vitest-cache', '.cache'];
let farmPromise: Promise<string> | undefined;

/** A throwaway node_modules (one per test file). Returns its path. */
export function nodeModulesFarm(): Promise<string> {
  farmPromise ??= buildFarm();
  return farmPromise;
}

/** build a NEW throwaway farm (the mirror test control uses its own, so a naive write never touches the shared one) */
export async function buildFarm(): Promise<string> {
  return (async () => {
    const base = await tmp('atlas-farm-');
    const nm = join(base, 'node_modules');
    await mkdir(nm);
    const add = async (name: string, src: string): Promise<void> => {
      const real = await realpath(src);
      const st = await lstat(real);
      if (st.isDirectory()) await dirLink(real, join(nm, name));
      else if (IS_WINDOWS) await copyFile(real, join(nm, name));
      else await symlink(real, join(nm, name));
    };
    for (const name of await readdir(join(REPO, 'node_modules'))) {
      if (CACHE_NAMES.includes(name)) continue;
      await add(name, join(REPO, 'node_modules', name));
    }
    // jest lives in packages/runner/node_modules (pnpm), not in the root one
    await add('jest', join(REPO, 'packages', 'runner', 'node_modules', 'jest'));
    for (const c of CACHE_NAMES) {
      await mkdir(join(nm, c));
      await writeFile(join(nm, c, 'seed.txt'), 'seed');
    }
    return nm;
  })();
}

// ---------------------------------------------------------------- listings
export interface Listing {
  entries: Map<string, string>;
}

/**
 * A REAL listing of a tree: every entry with type, size and mtime. Symlinks are recorded as links AND followed
 * (each real folder once), so a write into a package behind a link is seen. Deeper than one level on purpose.
 */
export async function listTree(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const walk = async (virtual: string, real: string): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(real)).sort();
    } catch (e) {
      out.set(`${virtual}/<readdir ${(e as NodeJS.ErrnoException).code}>`, '');
      return;
    }
    for (const n of names) {
      const v = `${virtual}/${n}`;
      const p = join(real, n);
      let l;
      try {
        l = await lstat(p);
      } catch {
        out.set(v, 'gone');
        continue;
      }
      if (l.isSymbolicLink()) {
        let target: string;
        try {
          target = await realpath(p);
        } catch {
          out.set(v, 'dangling');
          continue;
        }
        const s = await stat(target);
        out.set(v, `link->${relative(root, target).split(sep).join('/')} ${s.isDirectory() ? 'dir' : `file ${s.size} ${s.mtimeMs}`}`);
        if (s.isDirectory() && !seen.has(target)) {
          seen.add(target);
          out.set(`${v}/.`, `dir ${s.mtimeMs}`);
          await walk(v, target);
        }
      } else if (l.isDirectory()) {
        out.set(v, `dir ${l.mtimeMs}`);
        await walk(v, p);
      } else {
        out.set(v, `file ${l.size} ${l.mtimeMs}`);
      }
    }
  };
  await walk('', root);
  return out;
}

export function diffListings(a: Map<string, string>, b: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of b) {
    if (!a.has(k)) out.push(`ADDED ${k} (${v})`);
    else if (a.get(k) !== v) out.push(`CHANGED ${k}: ${a.get(k)} -> ${v}`);
  }
  for (const k of a.keys()) if (!b.has(k)) out.push(`REMOVED ${k}`);
  return out;
}

/**
 * CHEAP check of the farm (fix pass, item 4: the deep listing of ~24,000 entries per runner test was too slow for NTFS).
 * Top level only (type, link target, size, mtime of every entry) plus a DEEP listing of the four cache folders (small,
 * real folders with a seed file: the place a bad mirror writes to). A write deep inside a mirrored package is NOT seen
 * here; that is what the deep listing in mirror.test.ts is for (`deepFarm: true` runs it in runChecked too).
 */
export async function quickFarmListing(farm: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const n of (await readdir(farm)).sort()) {
    const p = join(farm, n);
    let l;
    try {
      l = await lstat(p);
    } catch {
      out.set(`/${n}`, 'gone');
      continue;
    }
    if (l.isSymbolicLink()) out.set(`/${n}`, `link->${await readlink(p).catch(() => '?')}`);
    else if (l.isDirectory()) out.set(`/${n}`, 'dir');
    else out.set(`/${n}`, `file ${l.size} ${l.mtimeMs}`);
  }
  for (const c of CACHE_NAMES) {
    for (const [k, v] of await listTree(join(farm, c))) out.set(`/${c}${k}`, v);
  }
  return out;
}

/** Source tree snapshot: folders (also empty ones), files with SHA-256, links with their target. node_modules is skipped. */
export async function snapshotTree(root: string, light = false): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const n of (await readdir(dir)).sort()) {
      if (rel === '' && n === 'node_modules') continue;
      const p = join(dir, n);
      const r = rel === '' ? n : `${rel}/${n}`;
      const l = await lstat(p);
      if (l.isSymbolicLink()) out.set(r, `link ${await readlinkSafe(p)}`);
      else if (l.isDirectory()) {
        out.set(r, 'dir');
        await walk(p, r);
      } else out.set(r, light ? `file ${l.size}` : `file ${l.size} ${createHash('sha256').update(await readFile(p)).digest('hex')}`);
    }
  };
  await walk(root, '');
  return out;
}

async function readlinkSafe(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return 'dangling';
  }
}

// ---------------------------------------------------------------- projects
export interface ProjectOptions {
  /** absolute folder to copy (a fixture) */
  from?: string;
  /** extra files, relative posix path -> text. Written after the copy. */
  files?: Record<string, string>;
  /** link node_modules to the farm (default true) */
  nodeModules?: boolean;
}

const SKIP_COPY = new Set(['expected-run.json', 'expected-tests.json', 'node_modules', '.system-atlas', 'README.md']);

async function copyDir(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const e of await readdir(from, { withFileTypes: true })) {
    if (SKIP_COPY.has(e.name)) continue;
    const s = join(from, e.name);
    const d = join(to, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else if (e.isFile()) await copyFile(s, d, constants.COPYFILE_EXCL);
  }
}

export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
}

/** A project in its own temp folder (so no ancestor has a node_modules). Returns the project folder. */
export async function makeProject(opts: ProjectOptions = {}): Promise<string> {
  const base = await tmp('atlas-proj-');
  const proj = join(base, 'proj');
  await mkdir(proj);
  if (opts.from) await copyDir(opts.from, proj);
  if (opts.files) await writeFiles(proj, opts.files);
  if (opts.nodeModules !== false) await dirLink(await nodeModulesFarm(), join(proj, 'node_modules'));
  return proj;
}

/** package.json text for a hand made project */
export const vitestPkg = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ name: 'tmp-proj', private: true, version: '1.0.0', type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.1' }, ...extra }, null, 2);

// ---------------------------------------------------------------- running with the shared assertions
export interface Checked {
  run: TestRun;
  workRoot: string;
  project: string;
}

export interface CheckedOptions extends Partial<Omit<RunTestsOptions, 'rootDir' | 'trust' | 'workRoot'>> {
  /** the test itself changes the source on purpose (E8 test): skip the "source unchanged" assertion */
  sourceMayChange?: boolean;
  workRoot?: string;
  /** run the deep listing of the whole farm (~24,000 entries, slow). Default: cheap top-level check (see quickFarmListing). */
  deepFarm?: boolean;
  /** huge source trees (20,000 files): compare names and sizes instead of SHA-256 (the run itself still hashes) */
  lightSnapshot?: boolean;
}

/**
 * runTests + the assertions that must hold after EVERY runner test:
 *  - E8: the source tree (files by hash, folders, links) is byte-identical,
 *  - the original node_modules (real listing with size + mtime, followed through links) has zero new/changed entries,
 *  - the result is a valid TestRun with isolation 'none' and cpu/memory not enforced,
 *  - no path of the copy or of the project leaks into the result (E7),
 *  - no copy is left in workRoot (unless keepCopy).
 */
export async function runChecked(project: string, opts: CheckedOptions = {}): Promise<Checked> {
  const { sourceMayChange, workRoot: wr, deepFarm, lightSnapshot, ...rest } = opts;
  const workRoot = wr ?? (await tmp('atlas-work-'));
  const farm = await nodeModulesFarm();
  const listFarm = deepFarm ? listTree : quickFarmListing;
  const srcBefore = await snapshotTree(project, lightSnapshot);
  const nmBefore = await listFarm(farm);
  const run = await runTests({ rootDir: project, trust: true, workRoot, ...rest });

  const parsed = TestRunSchema.safeParse(run);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  expect(run.isolation).toBe('none');
  expect(run.limits.cpuEnforced).toBe(false);
  expect(run.limits.memoryEnforced).toBe(false);

  if (!sourceMayChange) {
    expect(diffListings(srcBefore, await snapshotTree(project, lightSnapshot)), 'E8: source tree changed').toEqual([]);
  }
  expect(diffListings(nmBefore, await listFarm(farm)), 'original node_modules changed').toEqual([]);

  const text = JSON.stringify(run);
  for (const p of [workRoot, await realpath(workRoot), project, await realpath(project)]) {
    expect(text.includes(p), `result leaks the path ${p}`).toBe(false);
    expect(text.includes(p.replace(/\\/g, '/')), `result leaks the path ${p}`).toBe(false);
  }
  if (!opts.keepCopy) expect(await readdir(workRoot), 'copy not removed').toEqual([]);
  return { run, workRoot, project };
}

/** The `<workRoot>/<random>/project` of a kept copy */
export async function keptCopy(workRoot: string): Promise<string> {
  const names = await readdir(workRoot);
  expect(names, 'exactly one kept copy').toHaveLength(1);
  return join(workRoot, names[0] as string, 'project');
}

export const derivedSuccess = (run: TestRun): boolean =>
  run.totals.fail === 0 && !run.files.some((f) => f.status === 'error') && !run.diagnostics.some((d) => d.severity === 'error');

export const codesOf = (run: TestRun): string[] => run.diagnostics.map((d) => d.code);

// ---------------------------------------------------------------- expected-run.json
export interface ExpectedDiag {
  code: string;
  severity: 'error' | 'warn' | 'info';
  args?: (string | number)[];
  count?: number;
}
export interface Expected {
  runner?: 'vitest' | 'jest' | null;
  exitCode?: number | null;
  timedOut?: boolean;
  truncated?: boolean;
  totals?: TestRun['totals'];
  files?: { file: string; status: string }[];
  tests?: {
    id: string;
    file: string;
    fullName: string;
    ancestors: string[];
    title: string;
    status: string;
    attempts: string[];
    attemptNumbers?: number[];
  }[];
  diagnostics?: { exact?: ExpectedDiag[]; include?: ExpectedDiag[]; forbidSeverities?: string[]; forbidCodes?: string[] };
  derivedSuccess?: boolean;
  maxElapsedMs?: number;
}

export async function readExpected(path: string): Promise<Expected> {
  return JSON.parse(await readFile(path, 'utf8')) as Expected;
}

const view = (d: Diagnostic): ExpectedDiag => ({ code: d.code, severity: d.severity, args: d.args });

/** Compare a run with an expectation that was written from the spec (never from runner output). */
export function matchExpected(run: TestRun, exp: Expected): void {
  expect(run.isolation).toBe('none');
  if ('runner' in exp) expect(run.runner).toBe(exp.runner);
  if ('exitCode' in exp) expect(run.exitCode).toBe(exp.exitCode);
  if (exp.timedOut !== undefined) expect(run.timedOut).toBe(exp.timedOut);
  if (exp.truncated !== undefined) expect(run.truncated).toBe(exp.truncated);
  if (exp.totals) expect(run.totals).toEqual(exp.totals);
  if (exp.files) expect(run.files.map((f) => ({ file: f.file, status: f.status }))).toEqual(exp.files);
  if (exp.tests) {
    expect(
      run.tests.map((t) => ({
        id: t.id,
        file: t.file,
        fullName: t.fullName,
        ancestors: t.ancestors,
        title: t.title,
        status: t.status,
        attempts: t.attempts.map((a) => a.status),
        attemptNumbers: t.attempts.map((a) => a.n),
      })),
    ).toEqual(exp.tests.map((test) => ({
      ...test,
      attemptNumbers: test.attemptNumbers ?? test.attempts.map((_, i) => i + 1),
    })));
  }
  const d = exp.diagnostics;
  if (d?.exact) expect(run.diagnostics.map(view)).toEqual(d.exact.map((x) => ({ code: x.code, severity: x.severity, args: x.args ?? [] })));
  for (const inc of d?.include ?? []) {
    const hits = run.diagnostics.filter((x) => x.code === inc.code && (inc.args === undefined || JSON.stringify(x.args) === JSON.stringify(inc.args)));
    if (inc.count !== undefined) expect(hits, `diagnostic ${inc.code} count`).toHaveLength(inc.count);
    else expect(hits.length, `diagnostic ${inc.code} present`).toBeGreaterThan(0);
    for (const h of hits) expect(h.severity).toBe(inc.severity);
  }
  for (const s of d?.forbidSeverities ?? []) {
    expect(run.diagnostics.filter((x) => x.severity === s).map((x) => x.code), `no ${s} diagnostics`).toEqual([]);
  }
  for (const c of d?.forbidCodes ?? []) expect(codesOf(run), `no ${c}`).not.toContain(c);
  if (exp.derivedSuccess !== undefined) expect(derivedSuccess(run)).toBe(exp.derivedSuccess);
}

// ---------------------------------------------------------------- process state (E28)
export type ProcState = 'gone' | 'zombie' | 'alive';

/**
 * State of a PID. A zombie counts as gone (the box has a PID 1 that does not reap, so a killed child can stay
 * as a zombie; `kill(pid, 0)` says "alive" for it).
 */
export async function processState(pid: number): Promise<ProcState> {
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      return state === 'Z' || state === 'X' ? 'zombie' : 'alive';
    } catch {
      return 'gone';
    }
  }
  if (process.platform === 'darwin') {
    const { execFile } = await import('node:child_process');
    return await new Promise<ProcState>((resolve) => {
      execFile('ps', ['-o', 'stat=', '-p', String(pid)], (err, stdout) => {
        const s = String(stdout).trim();
        if (err || s === '') resolve('gone');
        else resolve(s.startsWith('Z') ? 'zombie' : 'alive');
      });
    });
  }
  // Windows: no zombies; kill(pid, 0) throws when the process does not exist
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'alive' : 'gone';
  }
}

/** Linux only: PIDs of live (not zombie) processes whose current folder is inside `dir`. [] elsewhere. */
export async function liveProcessesIn(dir: string): Promise<number[]> {
  if (process.platform !== 'linux') return [];
  const out: number[] = [];
  for (const n of await readdir('/proc')) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const cwd = await (await import('node:fs/promises')).readlink(`/proc/${n}/cwd`);
      if (cwd === dir || cwd.startsWith(dir + sep)) {
        const st = await readFile(`/proc/${n}/stat`, 'utf8');
        const s = st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3);
        if (s !== 'Z' && s !== 'X') out.push(Number(n));
      }
    } catch {
      // process ended while we looked, or no rights
    }
  }
  return out;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** poll until fn returns a value (not undefined) or the time is over */
export async function waitFor<T>(fn: () => Promise<T | undefined>, ms: number, stepMs = 100): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) return undefined;
    await sleep(stepMs);
  }
}

// ---------------------------------------------------------------- fake runner
// A tiny script that stands in for vitest or jest: the project gets its OWN node_modules/<runner> whose bin is
// this script. It logs how it was started (argv, execPath, cwd, full env) into <cwd>/.atlas/invocations.jsonl
// and then does what the step says (write a report, write garbage, hang, exit with a code).
export interface FakeStep {
  exit?: number;
  /** exit by signal after writing the report (POSIX) */
  terminate?: boolean;
  stderr?: string;
  stdout?: string;
  /** write small test messages directly to fd 1 or 2 */
  syncOutput?: boolean;
  /** an object is written as JSON; {raw} is written as is (also ''); null = write no report */
  report?: unknown;
  sleepBeforeMs?: number;
  /** after writing the report, never exit */
  hangAfter?: boolean;
  /** start a normal sleeping child (not detached) and write its PID to <cwd>/child-<attempt index>.pid */
  spawnChild?: boolean;
  /** make the report path something that is not a regular file (POSIX: fifo, symlink; any OS: dir) */
  reportKind?: 'fifo' | 'symlink' | 'dir';
  /** pad a JSON report with trailing spaces to exactly this many bytes */
  padTo?: number;
}

export interface FakeTest {
  ancestors?: string[];
  title: string;
  status: 'passed' | 'failed' | 'pending' | 'todo';
  message?: string;
}
export interface FakeFile {
  name: string;
  status: 'passed' | 'failed';
  message?: string;
  tests: FakeTest[];
}

/** a Jest-compatible report; relative file names are made absolute against the cwd by the fake runner */
export function fakeReport(files: FakeFile[]): unknown {
  return {
    testResults: files.map((f) => ({
      name: f.name,
      status: f.status,
      message: f.message ?? '',
      assertionResults: f.tests.map((t) => ({
        ancestorTitles: t.ancestors ?? [],
        title: t.title,
        fullName: [...(t.ancestors ?? []), t.title].join(' '),
        status: t.status,
        duration: 3,
        failureMessages: t.message === undefined ? [] : [t.message],
      })),
    })),
  };
}

const FAKE_SCRIPT = `import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
const cwd = process.cwd();
const cfg = JSON.parse(fs.readFileSync(path.join(cwd, 'fake.json'), 'utf8'));
const args = process.argv.slice(2);
const log = path.join(cwd, '.atlas', 'invocations.jsonl');
fs.mkdirSync(path.dirname(log), { recursive: true });
let n = 0;
try { n = fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).length; } catch {}
fs.appendFileSync(log, JSON.stringify({ n, argv: process.argv, execPath: process.execPath, cwd, env: process.env }) + '\\n');
const step = cfg.steps[Math.min(n, cfg.steps.length - 1)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (step.sleepBeforeMs) await sleep(step.sleepBeforeMs);
if (step.spawnChild) {
  // a NORMAL child (same process group) that outlives this process; its pid goes next to the invocation log
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(cwd, 'child-' + n + '.pid'), String(child.pid));
  child.unref();
}
const outArg = args.find((a) => a.startsWith('--outputFile='));
const out = outArg ? outArg.slice('--outputFile='.length) : null;
// wait until the data is flushed: process.exit() would cut pending pipe writes
if (step.syncOutput) {
  if (step.stdout) fs.writeFileSync(1, step.stdout.replaceAll('__CWD__', cwd));
  if (step.stderr) fs.writeFileSync(2, step.stderr.replaceAll('__CWD__', cwd));
} else {
  if (step.stdout) await new Promise((r) => process.stdout.write(step.stdout, r));
  if (step.stderr) await new Promise((r) => process.stderr.write(step.stderr, r));
}
if (out && step.reportKind) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (step.reportKind === 'fifo') execFileSync('mkfifo', [out]);
  else if (step.reportKind === 'dir') fs.mkdirSync(out);
  else if (step.reportKind === 'symlink') {
    // a perfectly valid report, but behind a link
    const real = path.join(path.dirname(out), 'real-report.json');
    fs.writeFileSync(real, JSON.stringify({ testResults: [] }));
    fs.symlinkSync(real, out);
  }
} else if (out && step.report !== null && step.report !== undefined) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (step.report && typeof step.report === 'object' && 'raw' in step.report) fs.writeFileSync(out, step.report.raw);
  else {
    const rep = JSON.parse(JSON.stringify(step.report));
    for (const f of rep.testResults || []) if (typeof f.name === 'string' && !path.isAbsolute(f.name)) f.name = path.join(cwd, f.name);
    // the token __ENV_JSON__ in any string becomes the child's whole environment (JSON), __CWD__ becomes the cwd
    const envText = JSON.stringify(JSON.stringify(process.env)).slice(1, -1);
    const cwdText = JSON.stringify(cwd).slice(1, -1);
    let text = JSON.stringify(rep).split('__ENV_JSON__').join(envText).split('__CWD__').join(cwdText);
    // padTo: valid JSON, made exactly this many bytes long with trailing spaces (size limit tests)
    if (step.padTo) text = text + ' '.repeat(Math.max(0, step.padTo - Buffer.byteLength(text)));
    fs.writeFileSync(out, text);
  }
}
if (step.hangAfter) await sleep(600000);
if (step.terminate) process.kill(process.pid, 'SIGTERM');
process.exit(step.exit ?? 0);
`;

export interface FakeOptions {
  runner?: 'vitest' | 'jest';
  steps: FakeStep[];
  files?: Record<string, string>;
  /** replace the package.json text */
  packageJson?: string;
}

export async function fakeProject(opts: FakeOptions): Promise<string> {
  const runner = opts.runner ?? 'vitest';
  const proj = await makeProject({ nodeModules: false });
  const bin = runner === 'vitest' ? 'vitest.mjs' : 'bin/jest.js';
  const pkgDir = join(proj, 'node_modules', runner);
  await writeFiles(pkgDir, {
    'package.json': JSON.stringify({ name: runner, version: '0.0.0-fake', type: 'module', bin: { [runner]: `./${bin}` } }),
    [bin]: FAKE_SCRIPT,
  });
  await writeFiles(proj, {
    'package.json':
      opts.packageJson ??
      JSON.stringify({ name: 'fake-proj', private: true, version: '1.0.0', scripts: { test: runner }, devDependencies: { [runner]: '^1.0.0' } }),
    'fake.json': JSON.stringify({ steps: opts.steps }),
    ...opts.files,
  });
  return proj;
}

export async function readInvocations(copyDir: string): Promise<
  { n: number; argv: string[]; execPath: string; cwd: string; env: Record<string, string> }[]
> {
  const text = await readFile(join(copyDir, '.atlas', 'invocations.jsonl'), 'utf8');
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { n: number; argv: string[]; execPath: string; cwd: string; env: Record<string, string> });
}

/** all strings inside a value (deep), for "this secret appears nowhere" checks */
export function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (typeof v === 'object' && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allStrings(x, out);
    }
  }
  return out;
}
