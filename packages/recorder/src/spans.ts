import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { SpanSchema } from '@system-atlas/schema';
import type { Diagnostic, Span } from '@system-atlas/schema';

// readSpans (M3.2): reads the spans file the hook wrote. The file is UNTRUSTED: the app's own code runs in the same
// folder and can write to it. So: a regular file only (not a link, not a device), a bounded read, a strict Zod check
// per line, bad lines dropped and COUNTED (`span.invalid`), nothing else is believed.

export const MAX_SPANS_BYTES = 8 * 1024 * 1024; // A12 (guess), the same cap the hook writes with
const MAX_LINE_BYTES = 4096; // a real line is about 300 bytes

export interface SpansResult {
  spans: Span[];
  invalid: number; // lines dropped
  limitHit: boolean; // the hook stopped at the cap, or the file is bigger than the cap
  hookError: boolean; // the hook could not load: the app ran without tracing
  diagnostics: Diagnostic[];
}

const HOOK_CODE = /^[A-Za-z0-9._-]{1,64}$/;

const EMPTY = (): SpansResult => ({ spans: [], invalid: 0, limitHit: false, hookError: false, diagnostics: [] });

async function readBounded(path: string, max: number): Promise<{ text: string; tooBig: boolean } | undefined> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return undefined; // no file: the hook never wrote (spans: false, hook error before the first span)
  }
  if (!st.isFile()) return undefined;
  let fh;
  try {
    // O_NOFOLLOW: a link swapped in after the lstat is refused (no effect on Windows)
    // O_NONBLOCK: a FIFO swapped in cannot hang the open (the fstat below refuses it)
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) return undefined;
    const allowed = Math.min(max, fst.size);
    const buf = Buffer.allocUnsafe(allowed + 1); // one byte more than allowed tells us the file is bigger
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const tooBig = total > max;
    return { text: buf.subarray(0, Math.min(total, max)).toString('utf8'), tooBig };
  } catch {
    return undefined;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function readSpans(file: string): Promise<SpansResult> {
  const result = EMPTY();
  const got = await readBounded(file, MAX_SPANS_BYTES);
  if (got === undefined) return result;
  let text = got.text;
  if (got.tooBig) {
    // the app (or a bug) made the file bigger than the cap: keep only whole lines inside the cap
    result.limitHit = true;
    const cut = text.lastIndexOf('\n');
    text = cut >= 0 ? text.slice(0, cut) : '';
  }
  let hookCode: string | undefined;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      result.invalid++;
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      result.invalid++;
      continue;
    }
    // the hook's own marker lines: exactly {marker:'limit'} or {marker:'hookError', code:<short text>}
    if (json !== null && typeof json === 'object' && 'marker' in json) {
      const m = json as Record<string, unknown>;
      const keys = Object.keys(m).sort().join(',');
      if (m.marker === 'limit' && keys === 'marker') {
        result.limitHit = true;
        continue;
      }
      if (m.marker === 'hookError' && keys === 'code,marker' && typeof m.code === 'string' && m.code.length <= 64) {
        result.hookError = true;
        hookCode = HOOK_CODE.test(m.code) ? m.code : 'invalid'; // A-M3-23: the code is shown in a diagnostic, so only simple characters
        continue;
      }
      result.invalid++;
      continue;
    }
    const parsed = SpanSchema.safeParse(json);
    if (parsed.success) result.spans.push(parsed.data);
    else result.invalid++;
  }
  if (hookCode !== undefined) result.diagnostics.push({ code: 'hook.failed', severity: 'warn', args: [hookCode] });
  if (result.invalid > 0) result.diagnostics.push({ code: 'span.invalid', severity: 'info', args: [result.invalid] });
  if (result.limitHit) result.diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['spans', MAX_SPANS_BYTES] });
  return result;
}

export interface AllSpansResult extends SpansResult {
  sources: string[]; // sources[i] = the file spans[i] came from
}

/**
 * Read the spans file of every traced process (A-M3-17) and merge: spans sorted by `startNs` (stable), `sources`
 * says which file each span came from. ONE `span.invalid` (the sum), ONE `limit.hit` (any file capped, each file has
 * its own 8 MiB cap), `hook.failed` once PER FILE that has the marker. A file that does not exist is not an error
 * (the process may not have written yet): no diagnostic, no spans.
 */
export async function readAllSpans(files: string[] | Record<string, string>): Promise<AllSpansResult> {
  const list = Array.isArray(files) ? files : Object.values(files);
  const rows: { span: Span; source: string }[] = [];
  const out: AllSpansResult = { ...EMPTY(), sources: [] };
  const hookFailed: Diagnostic[] = [];
  for (const file of list) {
    const r = await readSpans(file);
    for (const span of r.spans) rows.push({ span, source: file });
    out.invalid += r.invalid;
    out.limitHit ||= r.limitHit;
    out.hookError ||= r.hookError;
    hookFailed.push(...r.diagnostics.filter((d) => d.code === 'hook.failed'));
  }
  rows.sort((a, b) => a.span.startNs - b.span.startNs); // Array.prototype.sort is stable
  out.spans = rows.map((x) => x.span);
  out.sources = rows.map((x) => x.source);
  out.diagnostics.push(...hookFailed);
  if (out.invalid > 0) out.diagnostics.push({ code: 'span.invalid', severity: 'info', args: [out.invalid] });
  if (out.limitHit) out.diagnostics.push({ code: 'limit.hit', severity: 'warn', args: ['spans', MAX_SPANS_BYTES] });
  return out;
}
