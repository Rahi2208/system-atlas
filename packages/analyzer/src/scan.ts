import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Diagnostic } from '@system-atlas/schema';
import { AtlasError } from './errors.ts';
import { cmp, hasSourceExtension, SKIP_DIRS } from './paths.ts';
import { errorReason } from './safe-read.ts';

export interface ScannedFile {
  rel: string; // relative posix
  abs: string;
}

export interface ScanOptions {
  maxFiles: number;
  maxFileBytes: number;
  signal?: AbortSignal | undefined;
}

// Walk rootDir. Never reads .env* files, never follows symlinks, never enters skipped folders.
export async function scanFiles(
  rootAbs: string,
  opts: ScanOptions,
): Promise<{ files: ScannedFile[]; diagnostics: Diagnostic[] }> {
  const files: ScannedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  let stopped = false;

  const walk = async (abs: string, rel: string): Promise<void> => {
    if (opts.signal?.aborted) throw new AtlasError('aborted');
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (rel === '') {
        // the root itself must be readable
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new AtlasError('folder.notFound', `folder not found: ${abs}`);
        throw new AtlasError('folder.unreadable', `folder not readable: ${abs}`);
      }
      return; // unreadable sub folder: skip it
    }
    entries.sort((a, b) => cmp(a.name, b.name));
    for (const e of entries) {
      if (stopped) return;
      if (e.name.startsWith('.env')) continue; // E7: secrets are never read
      const childRel = rel === '' ? e.name : `${rel}/${e.name}`;
      const childAbs = join(abs, e.name);
      if (e.isSymbolicLink()) {
        diagnostics.push({ code: 'symlink.skipped', severity: 'info', file: childRel, args: [] });
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(childAbs, childRel);
      } else if (e.isFile() && hasSourceExtension(e.name)) {
        let s;
        try {
          s = await lstat(childAbs);
        } catch (err) {
          // vanished (or became unreadable) between readdir and lstat (review R6, R4)
          diagnostics.push({ code: 'file.unreadable', severity: 'warn', file: childRel, args: [errorReason(err)] });
          continue;
        }
        if (s.size > opts.maxFileBytes) {
          diagnostics.push({
            code: 'file.tooLarge',
            severity: 'warn',
            file: childRel,
            args: [s.size, opts.maxFileBytes],
          });
          continue;
        }
        if (files.length >= opts.maxFiles) {
          diagnostics.push({ code: 'limit.maxFiles', severity: 'warn', args: [opts.maxFiles] });
          stopped = true;
          return;
        }
        files.push({ rel: childRel, abs: childAbs });
      }
    }
  };
  await walk(rootAbs, '');
  return { files, diagnostics };
}
