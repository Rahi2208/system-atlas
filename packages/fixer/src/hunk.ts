// One contiguous change with up to 3 lines of context (F-9..F-11). No diff library: the common start and end are cut off, what is left
// in the middle is ONE hunk (all `del` first, then all `add`). Linear time.
export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  text: string;
}
const CONTEXT = 3;
const MAX_LINE = 400;
const MAX_ENTRIES = 200;

function lines(text: string): string[] {
  if (text === '') return [];
  const out = text.split(/\r?\n/); // only LF and CRLF break a line (a lone CR stays in the text)
  if (out[out.length - 1] === '') out.pop(); // a final newline (or its absence) is not a change
  return out;
}

function cut(s: string): string {
  if (s.length <= MAX_LINE) return s;
  let end = MAX_LINE;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--; // never half a surrogate pair
  return s.slice(0, end);
}

export function oneHunk(oldText: string, newText: string): DiffLine[] {
  const a = lines(oldText);
  const b = lines(newText);
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p === a.length && p === b.length) return [];
  const out: DiffLine[] = [];
  for (let i = Math.max(0, p - CONTEXT); i < p; i++) out.push({ kind: 'ctx', text: cut(a[i] ?? '') });
  for (let i = p; i < a.length - s; i++) out.push({ kind: 'del', text: cut(a[i] ?? '') });
  for (let i = p; i < b.length - s; i++) out.push({ kind: 'add', text: cut(b[i] ?? '') });
  const tail = Math.min(CONTEXT, s);
  for (let i = 0; i < tail; i++) out.push({ kind: 'ctx', text: cut(a[a.length - s + i] ?? '') });
  return out.length > MAX_ENTRIES ? out.slice(0, MAX_ENTRIES) : out;
}
