// One shared way for every test-side `vite build` (build.test.ts, map-bundle.test.ts, e2e/helpers.ts).
// Vite refuses to run two builds of the same project at once ("Found another Vite build process for this project"), even with different
// outDirs. Vitest runs test files in parallel workers (and the gate can run two vitest processes), so the builds take a cross-process lock:
// a lock DIRECTORY in the OS temp dir (mkdir is atomic). It holds the owner PID; a lock whose owner is dead, or older than STALE_MS, is stolen.
// The wait is bounded (WAIT_MS), so a stuck lock turns into a clear error instead of a hang.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEB } from './helpers.ts';

const LOCK = join(tmpdir(), 'atlas-web-vite-build.lock');
const STALE_MS = 170_000; // longer than one build (timeout 150 s)
const WAIT_MS = 120_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stale(): boolean {
  try {
    const pid = Number(readFileSync(join(LOCK, 'pid'), 'utf8'));
    if (Number.isInteger(pid) && pid > 0 && !alive(pid)) return true;
    return Date.now() - statSync(LOCK).mtimeMs > STALE_MS;
  } catch {
    return false; // the owner is between mkdir and writing the pid, or it just released: try again
  }
}

async function acquire(): Promise<void> {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    try {
      mkdirSync(LOCK);
      writeFileSync(join(LOCK, 'pid'), String(process.pid));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (stale()) rmSync(LOCK, { recursive: true, force: true });
    else if (Date.now() > end) throw new Error(`vite build lock ${LOCK} was not free after ${WAIT_MS / 1000} s`);
    else await new Promise((ok) => setTimeout(ok, 150 + Math.random() * 150));
  }
}

/** `vite build` of packages/web into `outDir`, one at a time on the whole machine. Resolves with stdout + stderr. */
export async function viteBuild(outDir: string): Promise<string> {
  await acquire();
  try {
    const vite = join(WEB, 'node_modules', 'vite', 'bin', 'vite.js');
    return await new Promise<string>((ok, bad) => {
      execFile(process.execPath, [vite, 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], { cwd: WEB, timeout: 150_000, env: { ...process.env, NODE_ENV: 'production' } }, (err, stdout, stderr) => {
        if (err) bad(new Error(`vite build failed: ${String(stderr || stdout || err.message).slice(0, 1500)}`));
        else ok(`${stdout}\n${stderr}`);
      });
    });
  } finally {
    rmSync(LOCK, { recursive: true, force: true });
  }
}
