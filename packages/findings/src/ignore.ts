import { constants } from 'node:fs';
import * as realFs from 'node:fs/promises';
import { join } from 'node:path';
import { IgnoreEntrySchema } from '@system-atlas/schema';
import type { Diagnostic, IgnoreEntry } from '@system-atlas/schema';

// `<rootDir>/.system-atlas/ignore.json` of the ORIGINAL project (B5). The ONLY file of this package that touches the file system.
// The file is UNTRUSTED: a regular file only, at most 64 KiB, at most 1000 entries, strict per-entry schema. It never throws,
// and no diagnostic holds a path or a piece of the file.
const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 1000;

const unreadable = (): { entries: IgnoreEntry[]; diagnostics: Diagnostic[] } => ({ entries: [], diagnostics: [{ code: 'ignore.unreadable', severity: 'warn', args: [] }] });

// Test seam (A-M4.1-18): NOT part of the public API. Tests give a fake `lstat`/`open` to act out a file swapped after the check.
export interface IgnoreFs {
  lstat?: (path: string, opts: { bigint: true }) => Promise<{ isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint | number; ino: bigint | number }>;
  open?: typeof realFs.open;
}

type Read = { kind: 'missing' } | { kind: 'bad' } | { kind: 'ok'; buf: Buffer };

const sameId = (a: bigint | number, b: bigint | number): boolean => BigInt(a) === BigInt(b);

async function readBounded(dir: string, path: string, fs: IgnoreFs): Promise<Read> {
  const lstat = fs.lstat ?? ((p: string, o: { bigint: true }) => realFs.lstat(p, o));
  const open = fs.open ?? realFs.open;
  // the `.system-atlas` folder itself must be a real folder: a link (also a dangling one) is refused (A-M4.1-14)
  try {
    const dst = await lstat(dir, { bigint: true });
    if (dst.isSymbolicLink() || !dst.isDirectory()) return { kind: 'bad' };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'bad' };
  }
  let st;
  try {
    st = await lstat(path, { bigint: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'bad' };
  }
  if (!st.isFile()) return { kind: 'bad' }; // a link (also a dangling one), directory, FIFO, device
  let fh;
  try {
    // O_NOFOLLOW: a link swapped in after the lstat is refused; O_NONBLOCK: a FIFO swapped in cannot hang the open.
    // Both are undefined on Windows (no effect there).
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return { kind: 'bad' };
  }
  try {
    const fst = await fh.stat({ bigint: true });
    // the handle must be the very file the lstat saw (swapped between lstat and open = refused). Works where the open flags are 0 (Windows).
    if (!sameId(fst.dev, st.dev) || !sameId(fst.ino, st.ino)) return { kind: 'bad' };
    if (!fst.isFile() || fst.size > BigInt(MAX_BYTES)) return { kind: 'bad' };
    const buf = Buffer.allocUnsafe(Math.min(MAX_BYTES, Number(fst.size)) + 1); // one byte more tells us the file grew past the cap
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total > MAX_BYTES ? { kind: 'bad' } : { kind: 'ok', buf: buf.subarray(0, total) };
  } catch {
    return { kind: 'bad' };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function readIgnore(rootDir: string, opts?: { fs?: IgnoreFs }): Promise<{ entries: IgnoreEntry[]; diagnostics: Diagnostic[] }> {
  try {
    // an empty root would make the path relative to the working directory; a NUL cannot be a path (A-M4.1-17 (6))
    if (typeof rootDir !== 'string' || rootDir === '' || rootDir.includes('\u0000')) return unreadable();
    const dir = join(rootDir, '.system-atlas');
    const got = await readBounded(dir, join(dir, 'ignore.json'), opts?.fs ?? {});
    if (got.kind === 'missing') return { entries: [], diagnostics: [] };
    if (got.kind === 'bad') return unreadable();
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(got.buf)); // invalid UTF-8 throws
    } catch {
      return unreadable();
    }
    if (!Array.isArray(parsed)) return unreadable();
    const entries: IgnoreEntry[] = [];
    let invalid = 0;
    for (const item of parsed as unknown[]) {
      const r = IgnoreEntrySchema.safeParse(item);
      if (!r.success) invalid++;
      else if (entries.length >= MAX_ENTRIES) invalid++; // A-M4.1-4: keep the first 1000, count the rest
      else entries.push(r.data);
    }
    return { entries, diagnostics: invalid > 0 ? [{ code: 'ignore.invalid', severity: 'warn', args: [invalid] }] : [] };
  } catch {
    return unreadable(); // never throws
  }
}
