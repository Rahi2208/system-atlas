import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

export const DEFAULT_MAX_FILE_BYTES = 1_048_576;

// readLimited refuses on purpose with one of these kinds. Any other error is a plain fs error
// (has an errno `code` such as ENOENT or EACCES).
export type ReadRefusal = 'symlink' | 'notFile' | 'changed' | 'tooLarge';
export class ReadRefused extends Error {
  kind: ReadRefusal;
  constructor(kind: ReadRefusal, message: string) {
    super(message);
    this.name = 'ReadRefused';
    this.kind = kind;
  }
}

// Read a regular file with a hard byte limit. Never follows a final symlink, on every OS:
//  1. lstat first and refuse a symlink (Node reports Windows symlinks and junctions this way).
//     This is unconditional, because Windows has no O_NOFOLLOW (the flag would be 0 there).
//  2. open with O_NOFOLLOW where the OS has it.
//  3. fstat the open handle: must be a regular file, and (not on Windows, where ino can be
//     unreliable) must be the same dev/ino that lstat saw, so a swap in between is caught.
// The size is checked on the open handle, so a swap after a path check cannot bypass it.
// Throws on anything odd: callers treat that as "cannot read".
export async function readLimited(path: string, maxBytes: number): Promise<Buffer> {
  // A bad limit (NaN, negative, fractional, Infinity) must not make every read throw (review R3).
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) maxBytes = DEFAULT_MAX_FILE_BYTES;
  const before = await lstat(path, { bigint: true });
  if (before.isSymbolicLink()) throw new ReadRefused('symlink', 'symlink not followed');
  if (!before.isFile()) throw new ReadRefused('notFile', 'not a regular file');
  const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) throw new ReadRefused('notFile', 'not a regular file');
    if (process.platform !== 'win32' && (st.dev !== before.dev || st.ino !== before.ino)) {
      throw new ReadRefused('changed', 'file changed while opening');
    }
    if (Number(st.size) > maxBytes) throw new ReadRefused('tooLarge', 'file too large');
    const buf = Buffer.alloc(Math.min(Number(st.size), maxBytes) + 1);
    let len = 0;
    while (len < buf.length) {
      const { bytesRead } = await fh.read(buf, len, buf.length - len, len);
      if (bytesRead === 0) break;
      len += bytesRead;
    }
    if (len > maxBytes) throw new ReadRefused('tooLarge', 'file too large'); // it grew while we read
    return buf.subarray(0, len);
  } finally {
    await fh.close();
  }
}

// A short code for "why could this file not be read": the errno code (ENOENT, EACCES, ...), or
// notFile / changed for a refusal, or 'unknown'. Goes into diagnostic args, never a sentence.
export function errorReason(err: unknown): string {
  if (err instanceof ReadRefused) return err.kind;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unknown';
}
