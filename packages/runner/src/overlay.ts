import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AtlasError } from '@system-atlas/schema';

// The overlay (M4.4b, A-M4.4-22): a few files whose text is replaced INSIDE a working copy, never in the user's folder.
// One helper for the runner and the recorder, so the rules cannot drift apart.

export interface OverlayFile {
  rel: string; // relative posix, an existing regular file of the copy
  text: string;
}
export const MAX_OVERLAY_ENTRIES = 5;
export const MAX_OVERLAY_BYTES = 1024 * 1024;

const BANNED_SEGMENTS = new Set(['.git', '.system-atlas', 'node_modules']);
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const EXTENSION = /^.+\.(?:js|jsx|ts|tsx|mjs|cjs)$/; // lower case only

const invalid = (): AtlasError => new AtlasError('overlay.invalid'); // args [], no path, no text

function safeRel(rel: string): boolean {
  if (rel.length === 0 || rel.length > 512) return false;
  if (CONTROL.test(rel) || rel.includes('\\') || rel.startsWith('/')) return false;
  const segments = rel.split('/');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(segments[0] ?? '')) return false; // `C:a.js`, `file:///x`
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') return false;
    if (BANNED_SEGMENTS.has(s.toLowerCase())) return false;
  }
  return EXTENSION.test(segments[segments.length - 1] ?? '');
}

/** The pure rules: shape, at most 5 entries, each text at most 1 MiB of UTF-8, each `rel` safe. Throws `overlay.invalid`. `undefined` = no overlay. */
export function validateOverlay(overlay: unknown): OverlayFile[] {
  if (overlay === undefined) return [];
  if (!Array.isArray(overlay) || overlay.length > MAX_OVERLAY_ENTRIES) throw invalid();
  const out: OverlayFile[] = [];
  for (const e of overlay as unknown[]) {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw invalid();
    const { rel, text } = e as { rel?: unknown; text?: unknown };
    if (typeof rel !== 'string' || typeof text !== 'string') throw invalid();
    if (!safeRel(rel) || Buffer.byteLength(text, 'utf8') > MAX_OVERLAY_BYTES) throw invalid();
    out.push({ rel, text });
  }
  return out;
}

/** Write the (already validated) entries into the copy. Every `rel` must name an EXISTING regular file of the copy (no creation, no links). */
export async function applyOverlay(copyDir: string, files: readonly OverlayFile[]): Promise<void> {
  const targets: string[] = [];
  for (const f of files) {
    const abs = join(copyDir, ...f.rel.split('/'));
    try {
      if (!(await lstat(abs)).isFile()) throw invalid();
    } catch {
      throw invalid();
    }
    targets.push(abs);
  }
  // all checked first: a bad entry anywhere writes nothing
  for (const [i, f] of files.entries()) await writeFile(targets[i] as string, f.text, 'utf8');
}
