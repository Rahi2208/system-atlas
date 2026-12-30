import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stderrLine } from './http.ts';

const OURS = /^atlas-idx-[A-Za-z0-9]+$/;
const MAX_AGE_MS = 60 * 60 * 1000;

/**
 * P3-1 / A-M4.4-20: an Apply that was killed leaves its temporary git index folder (`atlas-idx-<random>`) in the OS temp folder. At start-up
 * the server removes those that are older than one hour. ONLY a real directory with exactly that name, owned by the current user (where the
 * OS says who owns it); never a file, never a link (a link is not followed: `lstat`, and `rm` deletes a link itself, not its target).
 * A failure never stops the server: one warning line with a code, no path.
 */
export async function sweepStaleIndexDirs(): Promise<void> {
  let failed = false;
  try {
    const dir = tmpdir();
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const limit = Date.now() - MAX_AGE_MS;
    for (const name of await readdir(dir)) {
      if (!OURS.test(name)) continue;
      const p = join(dir, name);
      try {
        const st = await lstat(p);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (uid !== undefined && st.uid !== uid) continue;
        if (st.mtimeMs >= limit) continue;
        await rm(p, { recursive: true, force: true });
      } catch {
        failed = true;
      }
    }
  } catch {
    failed = true;
  }
  if (failed) stderrLine('sweep.failed');
}
