import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Diagnostic } from '@system-atlas/schema';

// Working copy (M2-5). Plain recursive copy with an ignore list and size limits.
// fs.copyFile on a name that the directory listing said is a regular file; links in the source are
// never followed, they are skipped with symlink.skipped. The user's folder is only ever read.

export const MAX_COPY_FILES = 20_000; // A6
export const MAX_COPY_BYTES = 200 * 1024 * 1024; // A6

// A-5: skipped at ANY depth (`.atlas` is the runner's own folder, so a project's own one is never copied).
// A-14: `.npmrc` and `.envrc` too: they often hold tokens, and the tests do not need them.
const IGNORED_ANYWHERE = new Set(['node_modules', '.git', '.system-atlas', '.atlas', '.npmrc', '.envrc']);
// skipped ONLY at the project root (`src/build/` is source and must be copied)
const IGNORED_AT_ROOT = new Set(['dist', 'build', 'coverage']);

function isIgnored(name: string, atRoot: boolean): boolean {
  if (IGNORED_ANYWHERE.has(name)) return true;
  if (atRoot && IGNORED_AT_ROOT.has(name)) return true;
  if (name === '.env') return true;
  return name.startsWith('.env.') && name !== '.env.example';
}

export interface CopiedFile {
  rel: string; // relative posix
  sha256: string;
}

export interface CopyResult {
  /** `<workRoot>/<random>`: the folder to delete at the end */
  base: string;
  /** `<base>/project`: the working copy, cwd of the test run */
  dir: string;
  files: CopiedFile[];
  bytes: number;
  diagnostics: Diagnostic[];
  /** set when a limit was hit: the copy is incomplete and the run must stop */
  tooLarge?: { what: 'files' | 'bytes'; limit: number };
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolveHash(h.digest('hex')));
  });
}

/** Is `inner` the same as or below `outer`? (both absolute, real) */
export function isInside(outer: string, inner: string): boolean {
  const r = relative(outer, inner);
  return r === '' || !(r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r));
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unknown';
}

/** Nearest existing ancestor of `p` (or `p` itself), as a real path, plus the part below it that does not exist yet. */
async function realAncestor(p: string): Promise<{ real: string; tail: string[] }> {
  const tail: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return { real: await realpath(cur), tail };
    } catch {
      const up = dirname(cur);
      if (up === cur) return { real: cur, tail };
      tail.unshift(basename(cur));
      cur = up;
    }
  }
}

/** The real path `p` would have, without creating anything (links in the existing part are resolved). */
export async function effectivePath(p: string): Promise<string> {
  const a = await realAncestor(p);
  return join(a.real, ...a.tail);
}

/** A-15: `step` says which check or disk step failed (it becomes the `args` of `workroot.unsafe`). */
export type WorkStep = 'tmpInsideProject' | 'link' | 'owner' | 'mode' | 'runDir' | 'realpath' | 'envDir' | 'reportRemove';
/** `base` is the REAL path of the run folder (use it for everything); `given` is the spelling mkdtemp returned (redaction only). */
export type WorkBase = { ok: true; base: string; given: string } | { ok: false; step: WorkStep };

/**
 * A-1 step 3: a unique run folder `<parent>/system-atlas-XXXXXX` made with mkdtemp. On POSIX it must be a real
 * directory (not a link), owned by the current user, with no group or other permission bits; if not, it is
 * removed again and the result is `ok: false`. The caller has already checked that `parent` is outside the project.
 * Windows: the temp folder is per user, so only the link and the "inside the project" checks apply.
 */
export async function createWorkBase(parent: string, realRoot: string): Promise<WorkBase> {
  let base: string;
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    base = await mkdtemp(join(parent, 'system-atlas-'));
  } catch {
    return { ok: false, step: 'runDir' };
  }
  let real: string;
  const bad = async (step: WorkStep): Promise<WorkBase> => {
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, step };
  };
  try {
    const st = await lstat(base, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) return await bad('link');
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) return await bad('owner');
      if ((st.mode & 0o077n) !== 0n) return await bad('mode');
    }
    real = await realpath(base); // the cwd of Vitest and Jest is the physical path, so everything uses this one
    const realStat = await lstat(real, { bigint: true });
    // N-8: the real path must be the very same folder we just checked; a swap in between stops the run
    if (!realStat.isDirectory() || realStat.dev !== st.dev || realStat.ino !== st.ino) return await bad('realpath');
    if (isInside(realRoot, real)) return await bad('tmpInsideProject');
  } catch {
    return await bad('runDir'); // lstat or realpath of our own new folder failed: a disk problem
  }
  return { ok: true, base: real, given: base };
}

/** `base` is the folder made by createWorkBase; the copy goes to `<base>/project`. */
export async function copyProject(rootAbs: string, base: string): Promise<CopyResult> {
  const dir = join(base, 'project');
  await mkdir(dir, { mode: 0o700 });
  const realBase = await realpath(base);
  const files: CopiedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  let bytes = 0;
  let tooLarge: CopyResult['tooLarge'];

  const walk = async (srcDir: string, dstDir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(srcDir, { withFileTypes: true });
    } catch (err) {
      // unreadable sub folder (the root was checked before): its files are missing in the copy, say so
      diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: rel === '' ? '.' : rel, args: [errCode(err)] });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (tooLarge) return;
      if (isIgnored(e.name, rel === '')) continue;
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
      const src = join(srcDir, e.name);
      const dst = join(dstDir, e.name);
      if (e.isSymbolicLink()) {
        diagnostics.push({ code: 'symlink.skipped', severity: 'info', file: childRel, args: [] });
      } else if (e.isDirectory()) {
        // never copy the work folder into itself when the project contains the temp folder
        if (isInside(realBase, resolve(src))) continue;
        try {
          await mkdir(dst, { mode: 0o700 });
        } catch (err) {
          // for example a case-insensitive temp folder with `Foo/` and `foo/` in the source: say so, go on
          diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: childRel, args: [errCode(err)] });
          continue;
        }
        await walk(src, dst, childRel);
      } else if (e.isFile()) {
        let st;
        try {
          st = await lstat(src);
        } catch (err) {
          diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: childRel, args: [errCode(err)] });
          continue;
        }
        if (!st.isFile()) continue; // swapped for a link between readdir and now
        if (files.length >= MAX_COPY_FILES) {
          tooLarge = { what: 'files', limit: MAX_COPY_FILES };
          return;
        }
        if (bytes + st.size > MAX_COPY_BYTES) {
          tooLarge = { what: 'bytes', limit: MAX_COPY_BYTES };
          return;
        }
        try {
          await copyFile(src, dst, constants.COPYFILE_EXCL);
          const sha256 = await sha256File(dst);
          bytes += st.size;
          files.push({ rel: childRel, sha256 });
        } catch (err) {
          diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: childRel, args: [errCode(err)] });
        }
      }
      // sockets, fifos and the like are not copied
    }
  };
  try {
    await walk(rootAbs, dir, '');
  } catch (err) {
    await removeTree(base).catch(() => undefined); // nothing was linked yet: safe to delete
    throw err;
  }
  return tooLarge ? { base, dir, files, bytes, diagnostics, tooLarge } : { base, dir, files, bytes, diagnostics };
}

/** E8: hash the copied files again, in the user's folder. Returns how many differ, vanished or cannot be read. */
export async function countChangedSources(rootAbs: string, files: CopiedFile[]): Promise<number> {
  let changed = 0;
  for (const f of files) {
    try {
      const abs = join(rootAbs, ...f.rel.split('/'));
      const st = await lstat(abs);
      if (!st.isFile()) {
        changed++;
        continue;
      }
      if ((await sha256File(abs)) !== f.sha256) changed++;
    } catch {
      changed++;
    }
  }
  return changed;
}

export async function removeTree(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
