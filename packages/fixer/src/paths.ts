import { lstat, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { AtlasError } from '@system-atlas/schema';

// Security rule F1 (M4.4): the one file a fix may touch. Text rules first (pure), then what the disk says.
export const MAX_TARGET_BYTES = 1024 * 1024;
const BANNED_SEGMENTS = new Set(['.git', '.system-atlas', 'node_modules']);
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const EXTENSION = /^.+\.(?:js|jsx|ts|tsx|mjs|cjs)$/; // lower case only

/** Pure text rules of F1: relative posix, normalised, no `..`, no absolute start, no `:`, no backslash, no control character,
 *  no segment that ends in a dot or a space, no `.git`/`.system-atlas`/`node_modules` segment, a source extension, at most 512 characters (the schema limit of `file`). */
export function isSafeRelPath(file: unknown): boolean {
  if (typeof file !== 'string') return false;
  if (file.length === 0 || file.length > 512) return false;
  if (CONTROL.test(file) || file.includes('\\')) return false;
  if (file.startsWith('/')) return false;
  const segments = file.split('/');
  if (file.includes(':')) return false; // L-4: a drive (`C:a.js`), a URL (`file:///x`), an NTFS stream (`a.js:b.js`)
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') return false;
    if (s.endsWith('.') || s.endsWith(' ')) return false; // L-4: Windows drops them, so `.git.` is `.git`
    if (BANNED_SEGMENTS.has(s.toLowerCase())) return false;
  }
  return EXTENSION.test(segments[segments.length - 1] ?? '');
}

const refuse = (): AtlasError => new AtlasError('apply.special');

/** The disk rules of F1: a regular file (not a link), no link in the way (the real path is the plain path under the real root), size <= 1 MB.
 *  Rejects with an AtlasError and never puts a path or an errno text into it. */
export async function checkTarget(rootAbs: string, file: string): Promise<{ abs: string; size: number }> {
  if (!isSafeRelPath(file)) throw refuse();
  let realRoot: string;
  try {
    realRoot = await realpath(rootAbs);
  } catch {
    throw new AtlasError('folder.notFound');
  }
  const abs = join(realRoot, ...file.split('/'));
  let size: number;
  try {
    const st = await lstat(abs);
    if (!st.isFile() || st.isSymbolicLink()) throw refuse();
    size = st.size;
    const real = await realpath(abs);
    if (real !== abs || !real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) throw refuse();
  } catch (e) {
    if (e instanceof AtlasError) throw e;
    throw refuse();
  }
  if (size > MAX_TARGET_BYTES) throw refuse();
  return { abs, size };
}
