// Strings that come from user code (node ids, titles, paths) are cut and cleaned, never trusted for length and never dropped (E62).
const CONTROL_CHARS = /\p{Cc}/gu;

/** remove control characters, then cut to `max` UTF-16 units without leaving half a surrogate pair */
export function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  let s = value.replace(CONTROL_CHARS, '');
  if (s.length > max) {
    s = s.slice(0, max);
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  }
  return s;
}

/** "<file>:<line>" of a graph node -> file and a line that is always an integer >= 1 */
export function splitFileLine(raw: unknown): { file: string; line: number } {
  const s = typeof raw === 'string' ? raw : '';
  const at = s.lastIndexOf(':');
  if (at >= 0 && /^\d+$/.test(s.slice(at + 1))) {
    const n = Number(s.slice(at + 1));
    return { file: s.slice(0, at), line: Number.isSafeInteger(n) && n >= 1 ? n : 1 };
  }
  return { file: s, line: 1 };
}
