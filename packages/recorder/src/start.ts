import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AtlasError,
  applyOverlay,
  assertDirectory,
  buildChildEnv,
  copyProject,
  createRedactor,
  createWorkBase,
  effectivePath,
  isInside,
  killTree,
  mirrorNodeModules,
  parentRedactable,
  validateOverlay,
  type OverlayFile,
} from '@system-atlas/runner';
import { atlasRoots } from './atlas-root.ts';
import { planStart } from './plan.ts';
import type { StartPlan } from './plan.ts';
import { isPortFree, waitReady } from './ready.ts';
import { makeStop } from './stop.ts';
import type { Started } from './stop.ts';

// The recorder hook (M3.2). Passed to Node as a file URL: a plain `C:\\...` path in --import fails on Windows (A-M3-10).
const HOOK_URL = pathToFileURL(fileURLToPath(new URL('./hook/register.mjs', import.meta.url))).href;
const DEFAULT_READY_TIMEOUT_MS = 30_000; // A11 (guess)
const WINDOWS = process.platform === 'win32';
const TAIL_BYTES = 4096; // kept per process
const STDERR_TAIL_IN_ERROR = 1024;
const REDACT_ROOM = 64 * 1024; // redact() cuts at its max: leave room so the whole 4 KiB tail is redacted before our own cut

/** the last `max` bytes of a string, not cut in the middle of a character */
function lastBytes(text: string, max: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= max) return text;
  let start = buf.length - max;
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

export interface RunningApp {
  plan: StartPlan;
  copyDir: string; // the working copy (the app runs here, never in the user's folder)
  spansFiles: Record<string, string>; // process name -> `<copy>/.atlas/spans-<index>.jsonl` (A-M3-17/19: the file name uses the process INDEX, never the name). Only traced processes; {} when spans is false. Read with readAllSpans()
  stop(): Promise<void>;
}

export interface StartOpts {
  rootDir: string; // the user's project; never modified
  trust: true; // must be true, else AtlasError('trust.required')
  workRoot?: string; // parent of the run folder; default os.tmpdir(). Inside the project = ignored
  env?: Record<string, string>; // extra variables; NODE_OPTIONS is refused (M2-4)
  readyTimeoutMs?: number; // per process, default 30,000
  signal?: AbortSignal;
  overlay?: ReadonlyArray<OverlayFile>; // M4.4b: up to 5 existing files of the copy whose text is replaced (copy only); bad = AtlasError('overlay.invalid')
  spans?: boolean; // default true: load the span hook into every app process (M3.2). false = plain start, no `--import`
}

interface Live extends Started {
  child: ChildProcess;
  exited: boolean;
  spawnError?: string;
  tail: Buffer;
}

/** `process.execPath` + the JS entry, no shell. POSIX: own process group, so one kill reaches the whole tree. */
function launch(entry: string, args: string[], cwd: string, env: Record<string, string>, hook: boolean): Live {
  const live = { exited: false, tail: Buffer.alloc(0) } as Live;
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [...(hook ? ['--import', HOOK_URL] : []), entry, ...args], {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !WINDOWS,
      windowsHide: true,
    });
  } catch (e) {
    live.exited = true;
    live.spawnError = (e as NodeJS.ErrnoException).code ?? 'unknown';
    live.child = { pid: undefined } as ChildProcess;
    return live;
  }
  live.child = child;
  child.stdout?.resume(); // read and throw away, so the app never blocks on a full pipe
  child.stderr?.on('data', (c: Buffer) => {
    live.tail = Buffer.concat([live.tail, c]);
    if (live.tail.length > TAIL_BYTES) live.tail = live.tail.subarray(live.tail.length - TAIL_BYTES);
  });
  child.on('error', (e) => {
    live.exited = true;
    live.spawnError = (e as NodeJS.ErrnoException).code ?? 'unknown';
  });
  child.on('exit', () => {
    live.exited = true;
    // the leader is gone: whatever is left in its group goes too (POSIX; same rule as the runner)
    if (!WINDOWS) void killTree(child);
  });
  return live;
}

export async function startApp(opts: StartOpts): Promise<RunningApp> {
  if ((opts.trust as boolean) !== true) {
    throw new AtlasError('trust.required', "startApp runs the project's own code: pass trust: true");
  }
  const signal = opts.signal;
  const checkAbort = (): void => {
    if (signal?.aborted) throw new AtlasError('aborted');
  };
  checkAbort();
  const rootAbs = resolve(opts.rootDir);
  await assertDirectory(rootAbs);
  const overlay = validateOverlay(opts.overlay); // pure rules, before the plan, the ports or any copy

  // 1. the plan (reads only), then the ports, before anything is created or started (E9)
  const plan = await planStart(rootAbs);
  if ('code' in plan) throw new AtlasError('app.unsupported', plan.code, plan.args);
  for (const p of plan.processes) {
    if (!(await isPortFree(p.port))) throw new AtlasError('app.portBusy', 'app.portBusy', [p.port]);
  }
  checkAbort();

  // 2. working copy + shallow mirror (same pieces as runTests)
  const realRoot = await realpath(rootAbs);
  let parent = tmpdir();
  if (opts.workRoot !== undefined) {
    const wanted = resolve(opts.workRoot);
    if (!isInside(realRoot, await effectivePath(wanted))) parent = wanted;
  }
  if (isInside(realRoot, await effectivePath(parent))) throw new AtlasError('workroot.unsafe', 'workroot.unsafe', ['tmpInsideProject']);
  const work = await createWorkBase(parent, realRoot);
  if (!work.ok) throw new AtlasError('workroot.unsafe', 'workroot.unsafe', [work.step]);
  const copyBase = work.base;

  const started: Live[] = [];
  let copyDir = join(copyBase, 'project');
  const stop = makeStop(started, copyBase, copyDir);
  try {
    let copy;
    try {
      copy = await copyProject(realRoot, copyBase);
    } catch {
      throw new AtlasError('workroot.unsafe', 'workroot.unsafe', ['runDir']);
    }
    copyDir = copy.dir;
    const redact = createRedactor({
      copyDir: copy.dir,
      copyDirAlt: join(work.given, 'project'),
      rootDir: rootAbs,
      env: opts.env,
      parentEnv: parentRedactable(),
      atlasRoots: atlasRoots(),
    });
    if (copy.tooLarge) throw new AtlasError('copy.tooLarge', 'copy.tooLarge', [copy.tooLarge.what, copy.tooLarge.limit]);
    checkAbort();
    await applyOverlay(copy.dir, overlay); // after the copy, before anything runs
    checkAbort();

    // an app with no dependencies has no node_modules: nothing to mirror (if it needs one, the start fails and says so)
    const hasModules = await lstat(join(rootAbs, 'node_modules')).then(
      () => true,
      () => false,
    );
    if (hasModules) {
      const failure = await mirrorNodeModules(rootAbs, copy.dir);
      if (failure) throw new AtlasError('mirror.failed', 'mirror.failed', [redact(failure.entry), failure.reason]);
    }
    checkAbort();

    let childEnv;
    try {
      childEnv = await buildChildEnv(copy.dir, opts.env);
    } catch {
      throw new AtlasError('workroot.unsafe', 'workroot.unsafe', ['envDir']);
    }

    // 3. start in run.json order; each one ready before the next
    const readyTimeoutMs =
      opts.readyTimeoutMs !== undefined && Number.isSafeInteger(opts.readyTimeoutMs) && opts.readyTimeoutMs > 0
        ? opts.readyTimeoutMs
        : DEFAULT_READY_TIMEOUT_MS;
    // A-M3-3: the app is not a test run. The runner env says NODE_ENV=test and CI=true; the app gets development and no CI.
    // (Only here: runTests keeps its own env.)
    const appEnv: Record<string, string> = { ...childEnv.env, NODE_ENV: 'development' };
    for (const k of Object.keys(appEnv)) if (k.toUpperCase() === 'CI') delete appEnv[k];
    const hook = opts.spans !== false;
    const spansEntries: [string, string][] = []; // turned into an object with fromEntries: a process named __proto__ stays a plain key
    for (const p of plan.processes) {
      // every process is a Node process (process.execPath + a JS entry), so every one gets the hook
      const traced = hook && p.trace;
      const spansFile = join(copy.dir, '.atlas', `spans-${plan.processes.indexOf(p)}.jsonl`); // one file per process: two processes never append to one file
      if (traced) spansEntries.push([p.name, spansFile]);
      const env = { ...appEnv, HOST: '127.0.0.1', PORT: String(p.port), BROWSER: 'none', ...(traced ? { ATLAS_SPANS_FILE: spansFile } : {}) };
      const live = launch(join(copy.dir, ...p.entry.split('/')), p.args, join(copy.dir, ...p.cwd.split('/').filter(Boolean)), env, traced);
      live.port = p.port;
      started.push(live);
      const result = await waitReady({
        port: p.port,
        readyPath: p.readyPath,
        timeoutMs: readyTimeoutMs,
        hasExited: () => live.exited,
        signal,
      });
      if (result === 'aborted') throw new AtlasError('aborted');
      if (result !== 'ok') {
        // A-M3-1: redact the WHOLE captured tail (max 4 KiB) first, then keep the last 1 KiB. Never cut before redacting.
        const raw = live.spawnError !== undefined ? `spawn failed: ${live.spawnError}` : live.tail.toString('utf8');
        throw new AtlasError('app.startFailed', 'app.startFailed', [p.name, result, lastBytes(redact(raw, REDACT_ROOM), STDERR_TAIL_IN_ERROR)]);
      }
    }
    return { plan, copyDir: copy.dir, spansFiles: Object.fromEntries(spansEntries), stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
