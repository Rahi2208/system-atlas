import { copyFile, lstat, mkdir, readdir, realpath, rmdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';

// Shallow mirror of node_modules (R-a).
// `<copy>/node_modules` is a REAL folder. Each entry of the original is a link to the entry's real path.
// A scope folder (@x) is a real folder whose children are links. Cache folders are not mirrored, so the
// tools create them inside the copy and never write into the user's node_modules.
// Windows: junction for folders (no admin rights needed), plain files are copied.

const NOT_MIRRORED = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache']);
const WINDOWS = process.platform === 'win32';

export interface MirrorFailure {
  entry: string;
  reason: string;
}

async function linkOne(real: string, dest: string, isDir: boolean): Promise<void> {
  if (WINDOWS) {
    if (isDir) await symlink(real, dest, 'junction');
    else await copyFile(real, dest);
  } else {
    await symlink(real, dest);
  }
}

async function mirrorEntry(srcDir: string, dstDir: string, name: string, relName: string): Promise<MirrorFailure | undefined> {
  const src = join(srcDir, name);
  let real: string;
  let isDir: boolean;
  try {
    real = await realpath(src);
    isDir = (await lstat(real)).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // dangling link: nothing to resolve to
    return { entry: relName, reason: errCode(err) };
  }
  try {
    if (name.startsWith('@') && isDir) {
      // scope folder: a real folder with links to the children
      const dst = join(dstDir, name);
      await mkdir(dst);
      for (const child of (await readdir(real)).sort()) {
        const failure = await mirrorEntry(real, dst, child, `${relName}/${child}`);
        if (failure) return failure;
      }
      return undefined;
    }
    await linkOne(real, join(dstDir, name), isDir);
  } catch (err) {
    return { entry: relName, reason: errCode(err) };
  }
  return undefined;
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unknown';
}

/** Build `<copyDir>/node_modules` from `<rootAbs>/node_modules`. Returns the first failure, or undefined. */
export async function mirrorNodeModules(rootAbs: string, copyDir: string): Promise<MirrorFailure | undefined> {
  const srcNm = join(rootAbs, 'node_modules');
  const dstNm = join(copyDir, 'node_modules');
  try {
    await mkdir(dstNm);
    const names = (await readdir(srcNm)).sort();
    for (const name of names) {
      if (NOT_MIRRORED.has(name)) continue;
      const failure = await mirrorEntry(srcNm, dstNm, name, name);
      if (failure) return failure;
    }
  } catch (err) {
    return { entry: 'node_modules', reason: errCode(err) };
  }
  return undefined;
}

/**
 * Remove every link we made, one by one (unlink / rmdir of a junction removes the link, never the target).
 * Returns true when no link is left anywhere under `<copyDir>/node_modules`, so a recursive delete of the
 * copy can not reach the user's folders.
 */
export async function removeMirrorLinks(copyDir: string): Promise<boolean> {
  let clean = true;
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return; // not there
    }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try {
        st = await lstat(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          await unlink(p);
        } catch {
          try {
            await rmdir(p); // a Windows junction can need rmdir
          } catch {
            clean = false;
          }
        }
      } else if (st.isDirectory()) {
        // a real folder: a scope folder, or a cache a tool made. Links can sit below a scope folder only.
        if (dir.endsWith('node_modules') && !name.startsWith('@')) continue;
        await walk(p);
      }
    }
  };
  await walk(join(copyDir, 'node_modules'));
  return clean;
}
