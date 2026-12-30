import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Start one runner process and watch it (M2-3, M2-8).
// spawn(process.execPath, [entry, ...args]): the JS entry of the runner, never a .cmd shim, never a shell,
// arguments always an array. POSIX: its own process group (detached), so one kill reaches the whole tree.
// The group is killed after EVERY attempt, not only on timeout or abort (A-3): what a test started and did
// not clean up must not survive.
// Windows (A-13): taskkill.exe /T walks the parent/child links, and it runs ONLY on timeout and abort. After a
// normal exit there is no kill: the pid is free by then and can be reused (taskkill could hit an unrelated
// process), and /T cannot find orphans through a dead pid. So an orphan left by a normal run on Windows
// survives: documented gap, Job Objects (a native component) would be the fix, M3 or later.
// A grandchild that starts its OWN session or process group on purpose (detached, setsid, a daemon) is not
// reached on any OS: documented gap, not a promise.

const WINDOWS = process.platform === 'win32';
const TAIL_BYTES = 4096;
const CLOSE_GRACE_MS = 2000;
const GONE_POLL_MS = 20;
const GONE_MAX_MS = 1000;

export interface ExecOptions {
  entry: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** time this attempt may still use (the total budget is shared by all attempts) */
  timeoutMs: number;
  /** per stream; the rest is read and thrown away so the process never blocks on a full pipe */
  maxOutputBytes: number;
  signal?: AbortSignal | undefined;
}

export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** output cap hit on stdout or stderr */
  truncated: boolean;
  /** last bytes of stderr (for run.reportMissing and run.exitNonZero); not redacted yet */
  stderrTail: string;
  /** last bytes of stdout (fallback for run.exitNonZero when stderr is empty); not redacted yet */
  stdoutTail: string;
  /** the start of that stream was dropped (it is longer than the tail buffer): see redactedTail */
  stderrCut: boolean;
  stdoutCut: boolean;
  /** spawn itself failed (bad cwd, bad env value, ...) */
  spawnError?: string;
}

class Collector {
  total = 0;
  truncated = false;
  private tail: Buffer = Buffer.alloc(0);
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    // we keep nothing but the tail: the report is a file, not stdout
    this.total += chunk.length;
    if (this.total > this.max) this.truncated = true;
    this.tail = Buffer.concat([this.tail, chunk]);
    if (this.tail.length > TAIL_BYTES) this.tail = this.tail.subarray(this.tail.length - TAIL_BYTES);
  }
  /** the start of the stream is not in the tail */
  get cut(): boolean {
    return this.total > this.tail.length;
  }
  tailText(): string {
    // a cut can land inside a multi-byte character: those leftover bytes are not text
    let start = 0;
    if (this.cut) while (start < this.tail.length && ((this.tail[start] as number) & 0xc0) === 0x80) start++;
    return this.tail.subarray(start).toString('utf8');
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Absolute path of taskkill.exe: Windows looks in the current folder first for a bare name (A-9). */
function taskkillPath(): string {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  return join(root, 'System32', 'taskkill.exe');
}

/**
 * Kill the whole tree of `child`. Resolves when the kill was sent (and, on POSIX, the group is gone or 1 s passed).
 * POSIX: the group of a detached child has the pid of the leader; ESRCH (nobody left) is fine, and there is no
 * fallback to the bare pid (the leader may be gone and the number reused).
 */
export async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    await new Promise<void>((done) => {
      // an .exe by absolute path, not a shell; args as an array; own cwd and an env of only SystemRoot, so nothing
      // from the target project or the parent's secrets can reach it
      execFile(
        taskkillPath(),
        ['/pid', String(pid), '/T', '/F'],
        { windowsHide: true, cwd: tmpdir(), env: { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows' } },
        () => done(),
      );
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // ESRCH: nobody left in the group. Anything else (EPERM) cannot be helped.
  }
  const until = Date.now() + GONE_MAX_MS;
  while (Date.now() < until && groupAlive(pid)) {
    await new Promise((r) => setTimeout(r, GONE_POLL_MS));
  }
}

export function runProcess(opts: ExecOptions): Promise<ExecResult> {
  return new Promise<ExecResult>((resolvePromise) => {
    const out = new Collector(opts.maxOutputBytes);
    const err = new Collector(opts.maxOutputBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killing: Promise<void> | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [opts.entry, ...opts.args], {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !WINDOWS,
        windowsHide: true,
      });
    } catch (e) {
      resolvePromise({
        exitCode: null,
        timedOut: false,
        aborted: false,
        truncated: false,
        stderrTail: '',
        stdoutTail: '',
        stderrCut: false,
        stdoutCut: false,
        spawnError: (e as NodeJS.ErrnoException).code ?? 'unknown',
      });
      return;
    }

    const kill = (): void => {
      killing ??= killTree(child);
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        kill();
      },
      Math.max(1, opts.timeoutMs),
    );
    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      // after a kill: wait until the kill is done (and the group is gone) before we report back (E28)
      if (killing) void killing.then(() => done(exitCode, spawnError));
      else done(exitCode, spawnError);
    };
    const done = (exitCode: number | null, spawnError?: string): void => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const result: ExecResult = {
        exitCode,
        timedOut,
        aborted,
        truncated: out.truncated || err.truncated,
        stderrTail: err.tailText(),
        stdoutTail: out.tailText(),
        stderrCut: err.cut,
        stdoutCut: out.cut,
      };
      if (spawnError !== undefined) result.spawnError = spawnError;
      resolvePromise(result);
    };

    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => finish(null, (e as NodeJS.ErrnoException).code ?? 'unknown'));
    // 'close' = process ended AND both pipes ended. A grandchild that kept a pipe open can delay it,
    // so after 'exit' we wait a short while and then stop waiting.
    child.on('close', (code) => finish(timedOut || aborted ? null : code));
    child.on('exit', (code) => {
      // A-3: the leader is done; whatever is still in its group goes now (POSIX).
      // Windows: once the leader is gone its pid is free (it can be reused), and taskkill /T cannot find orphans
      // by it. So there is no kill after a normal exit there: documented gap (Job Objects would be the fix).
      if (!WINDOWS) kill();
      graceTimer = setTimeout(() => finish(timedOut || aborted ? null : code), CLOSE_GRACE_MS);
    });

    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
