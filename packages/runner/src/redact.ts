import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

// E7, A-18 and F-1c: find path and env matches in the original text before substituting labels.
// The entire union of overlapping matches is removed. Paths keep priority over env labels, and
// caller and allowlisted parent env values (at least four characters) become <env:NAME>.
// Redaction precedes the UTF-8 byte limit.

export const MAX_STRING_BYTES = 2048;
const MIN_SECRET_LENGTH = 4;

export interface RedactorInput {
  copyDir: string;
  /** the same folder by another spelling (the given path before realpath); both are redacted */
  copyDirAlt?: string;
  rootDir: string;
  env: Record<string, string> | undefined;
  /** allowlisted variables taken from the parent environment (see `parentRedactable` in env.ts) */
  parentEnv?: Record<string, string> | undefined;
  /** A-M3-51: absolute root(s) of the tool's own install (given spelling; the real path is added). Each becomes <atlas>. */
  atlasRoots?: readonly string[];
  /** A-M4.1-9 (N-5): decides the case folding; read when `createRedactor` is called (not at import). Default `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface Redactor {
  /** redact + cut at maxBytes (default 2 KiB) */
  (text: string, maxBytes?: number): string;
  /** redact without a byte limit, optionally omitting the raw prefix from the output */
  plain(text: string, omitPrefix?: number): string;
  /** the values that are redacted (4 characters or more); see redactedTail */
  secretValues: readonly string[];
  /** the length of the rest of a cut path at the start of `text` (0 = none, or a whole path there gets its label). See redactedTail */
  cutPathLength(text: string): number;
}

// N-2: the percent-encoded spelling that Node prints in an ESM stack frame after `file://`.
// POSIX path -> `/opt/my%20tools/x` (the leading slash stays: the text before it is `file://`).
// Windows drive path -> `C:/Program%20Files/x` WITHOUT the leading slash (the frame has `file:///C:/...`, the third slash stays in the text).
// `%` is encoded first because the URL path setter leaves it alone while `pathToFileURL` does not.
function encodedForms(slashForm: string): string[] {
  const out: string[] = [];
  const drive = /^[A-Za-z]:\//.test(slashForm);
  if (!drive && !slashForm.startsWith('/')) return out;
  try {
    const u = new URL('file:///');
    u.pathname = (drive ? '/' : '') + slashForm.replace(/%/g, '%25');
    const name = u.pathname;
    out.push(drive ? name.slice(1) : name);
    if (!drive) out.push(pathToFileURL(slashForm).pathname); // the real thing, in case the two ever differ
  } catch {
    // not encodable: the plain forms are all we have
  }
  return out;
}

function variants(p: string, minEncodedPathLength = 0): string[] {
  const out = new Set<string>();
  const add = (x: string): void => {
    if (x.length === 0) return;
    out.add(x);
    out.add(x.replace(/\\/g, '/')); // Windows paths show up with forward slashes in some messages
    out.add(x.replace(/\//g, '\\'));
    if (x.replace(/[\\/]+$/, '').length < minEncodedPathLength) return;
    for (const e of encodedForms(x.replace(/\\/g, '/'))) if (e.length > 0) out.add(e);
    const windows = win32.isAbsolute(x) &&
      (!posix.isAbsolute(x) || (process.platform === 'win32' && x.startsWith('//')));
    if (!windows && !posix.isAbsolute(x)) return;
    try {
      const url = pathToFileURL(x, { windows });
      if (!url.href.includes('%')) return;
      // a network path (file://server/share/...) has no label form without the URL start; every other spelling keeps `file://` in front (N-2)
      if (url.host !== '') out.add(url.href);
      else out.add(windows ? url.pathname.slice(1) : url.pathname); // the spelling AS GIVEN: on POSIX a backslash is a name character (%5C)
    } catch {
      // Some filesystem spellings, such as device paths, have no file URL form.
    }
  };
  add(p);
  try {
    add(realpathSync(p)); // macOS: /var is really /private/var
  } catch {
    // path not there (any more): the plain form is all we have
  }
  return [...out];
}

const MIN_ATLAS_ROOT = 5; // guard: "/", "C:", "/opt" and the like never become a rule
// A-M3-51: a match must not start or end inside a longer path component (name characters, or a dot that goes on with a name).
// The patterns are plain escaped literals: no nested quantifiers, so a hostile string cannot make them slow.
const NAME = '[\\p{L}\\p{N}_-]';
// these file systems ignore case by default; decided per `createRedactor` call (A-M4.1-9), never at import
const foldsCase = (platform: NodeJS.Platform): boolean => platform === 'win32' || platform === 'darwin';
const escapeRe = (p: string): string => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function atlasPatterns(roots: readonly string[] | undefined, CASE_FOLD: boolean): [string, RegExp][] {
  const out = new Map<string, RegExp>();
  for (const root of roots ?? []) {
    for (const v of variants(root.replace(/[\\/]+$/, ''), MIN_ATLAS_ROOT)) {
      const p = v.replace(/[\\/]+$/, '');
      if (p.length < MIN_ATLAS_ROOT || /^[A-Za-z]:$/.test(p) || !/[\\/]/.test(p)) continue;
      const src = escapeRe(p);
      const encodedSuffix = p.includes('%') ? '|%(?:[\\da-fA-F]{2})' : ''; // an encoded spelling followed by %XX is a longer name
      out.set(p, new RegExp(`(?<!${NAME})${src}(?!${NAME}|\\.${NAME}${encodedSuffix})`, CASE_FOLD ? 'giu' : 'gu'));
    }
  }
  return [...out.entries()];
}

export function cutBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // do not cut in the middle of a multi-byte character
  while (end > 0 && ((buf[end] as number) & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** the length of the longest proper suffix of a value that `text` has at `at` (0 = none) */
function longestSuffixAt(text: string, at: number, values: readonly string[]): number {
  let longest = 0;
  for (const value of values) {
    for (let k = 1; k < value.length && value.length - k > longest; k++) {
      if (text.startsWith(value.slice(k), at)) {
        longest = value.length - k;
        break; // the first k for this value is its longest matching suffix
      }
    }
  }
  return longest;
}

// One key for all letters that the `iu` flags of the whole-path patterns treat as the same. A key can be longer than its
// letter, so keys are compared letter by letter. Letters that `iu` treats as the same also have the same UTF-16 length.
// u18: dotless ı (U+0131) is the one letter where the round trip joins letters that `iu` keeps apart ('ı'.toUpperCase() is 'I');
// simple case folding leaves it alone, so it keeps its own key. Checked (u18) over every code point that toLowerCase/toUpperCase changes,
// plus their one-letter images: 0 pairs joined that `iu` keeps apart, 0 kept apart that `iu` joins.
const foldKey = (letter: string): string => (letter === '\u0131' ? letter : letter.toLowerCase().toUpperCase().toLowerCase());

/** the length of the longest proper suffix of a path that `text` starts with (0 = none) */
function longestCutPath(text: string, paths: readonly string[], fold: boolean): number {
  const keys = (s: string): string[] => (fold ? Array.from(s, foldKey) : Array.from(s));
  const textKeys = keys(text);
  let longest = 0;
  for (const path of paths) {
    const pathKeys = keys(path);
    for (let k = 1; k < pathKeys.length; k++) {
      const n = pathKeys.length - k;
      let same = 0;
      while (same < n && pathKeys[k + same] === textKeys[same]) same++;
      if (same < n) continue;
      longest = Math.max(longest, Array.from(text).slice(0, n).join('').length);
      break; // the first k for this path is its longest matching suffix
    }
  }
  return longest;
}

/**
 * The END of an output (F-1c), safe to store. `cut` = the collector already dropped the start of the output, so
 * the text may begin with the tail of a secret or of a path whose beginning is gone (it cannot match any more). Such a piece is
 * always a proper suffix of one of those values at position 0 of the RAW text: while the text starts with one, the
 * longest is marked for omission (removing too much is safe). Redaction still matches against the full buffer
 * so an overlap crossing the omitted prefix retains its label. The last `maxBytes` bytes are kept, never
 * starting in the middle of a UTF-8 character.
 */
export function redactedTail(redact: Redactor, text: string, cut: boolean, maxBytes: number): string {
  let omitPrefix = 0;
  if (cut) {
    omitPrefix = redact.cutPathLength(text); // a cut path is only possible at position 0
    for (;;) {
      const drop = longestSuffixAt(text, omitPrefix, redact.secretValues);
      if (drop === 0) break;
      omitPrefix += drop;
    }
  }
  const buf = Buffer.from(redact.plain(text, omitPrefix), 'utf8');
  let start = Math.max(0, buf.length - maxBytes);
  if (start === 0) return buf.toString('utf8');
  while (start < buf.length && ((buf[start] as number) & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

interface Pattern {
  value: string;
  label: string;
  boundary?: RegExp;
  // Env patterns have their position in longest-first substitution order.
  envIndex?: number;
}

interface Match {
  pattern: Pattern;
  start: number;
  end: number;
  visible: boolean;
}

function nextMatch(text: string, pattern: Pattern, from: number): number {
  if (pattern.boundary === undefined) return text.indexOf(pattern.value, from);
  pattern.boundary.lastIndex = from;
  return text.matchAll(pattern.boundary).next().value?.index ?? -1;
}

/** Visit all matches by start, longest first on a tie, with one lookahead per pattern. */
function* matches(text: string, patterns: readonly Pattern[]): Generator<[Pattern, number]> {
  const positions = patterns.map((pattern) => nextMatch(text, pattern, 0));
  for (;;) {
    let first = -1;
    let start = Infinity;
    positions.forEach((position, i) => {
      if (position >= 0 && position < start) {
        first = i;
        start = position;
      }
    });
    const pattern = patterns[first];
    if (pattern === undefined) return;
    yield [pattern, start];
    positions[first] = nextMatch(text, pattern, start + 1);
  }
}

export function createRedactor(input: RedactorInput): Redactor {
  const fold = foldsCase(input.platform ?? process.platform);
  const secrets = [...Object.entries(input.env ?? {}), ...Object.entries(input.parentEnv ?? {})]
    .filter(([, value]) => value.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b[1].length - a[1].length); // longest first
  const envPatterns = secrets.map(([name, value], envIndex) => ({ value, label: `<env:${name}>`, envIndex }));
  // N-5: on win32/darwin <copy> and <project> fold case too (plain substring match, only case-insensitive)
  const pathPattern = (value: string, label: string): Pattern => (fold ? { value, label, boundary: new RegExp(escapeRe(value), 'giu') } : { value, label });
  const patterns: Pattern[] = [
    ...variants(input.copyDir).map((value) => pathPattern(value, '<copy>')),
    ...(input.copyDirAlt === undefined ? [] : variants(input.copyDirAlt).map((value) => pathPattern(value, '<copy>'))),
    ...variants(input.rootDir).map((value) => pathPattern(value, '<project>')),
    ...atlasPatterns(input.atlasRoots, fold).map(([value, boundary]) => ({ value, label: '<atlas>', boundary })),
    ...envPatterns,
  ].sort((a, b) => b.value.length - a.value.length);

  const render = (visible: Match[], extended: boolean): string => {
    visible.sort((a, b) => a.start - b.start);
    const paths = visible.filter(({ pattern }) => pattern.envIndex === undefined);
    let pathIndex = 0;
    let labels = '';
    for (const { pattern, start, end } of visible) {
      if (pattern.envIndex === undefined) {
        labels += pattern.label;
        continue;
      }
      while ((paths[pathIndex]?.end ?? Infinity) <= start) pathIndex++;
      if ((paths[pathIndex]?.start ?? Infinity) < end) continue;

      // A-18 preserves value substitution inside earlier env labels. Path labels stay literal.
      let label = pattern.label;
      for (let i = extended ? 0 : pattern.envIndex + 1; i < envPatterns.length; i++) {
        const later = envPatterns[i];
        if (later !== undefined) label = label.split(later.value).join(later.label);
      }
      labels += label;
    }
    return labels;
  };

  const plain = (text: string, omitPrefix = 0): string => {
    const latest = new Map<Pattern, Match>();
    const visible: Match[] = [];
    let output = '';
    let copied = omitPrefix;
    let groupStart = 0;
    let groupEnd = 0;
    let pathEnd = 0;
    let extended = false;
    const flush = (): void => {
      if (visible.length === 0) return;
      // Omit groups wholly inside the prefix. Keep the label for a group that crosses it.
      if (groupEnd > copied) {
        output += text.slice(copied, groupStart) + render(visible, extended);
        copied = groupEnd;
      }
      visible.length = 0;
      latest.clear();
      extended = false;
    };
    for (const [pattern, start] of matches(text, patterns)) {
      const end = start + pattern.value.length;
      if (start >= groupEnd) {
        flush();
        groupStart = start;
        groupEnd = start;
        pathEnd = start;
      } else if (end > groupEnd) {
        extended = true;
      }
      let match = latest.get(pattern);
      if (match === undefined || match.end <= start) {
        match = { pattern, start, end, visible: false };
        latest.set(pattern, match);
      }
      // A contained occurrence adds no label, but may be the start of a self-overlapping match.
      const isPath = pattern.envIndex === undefined;
      if (!match.visible && end > (isPath ? pathEnd : groupEnd)) {
        match.visible = true;
        visible.push(match);
      }
      match.end = end;
      groupEnd = Math.max(groupEnd, end);
      if (isPath) pathEnd = Math.max(pathEnd, end);
    }
    flush();
    return output + text.slice(copied);
  };
  const redact = ((text: string, maxBytes: number = MAX_STRING_BYTES): string =>
    cutBytes(plain(text), maxBytes)) as Redactor;
  redact.plain = plain;
  redact.secretValues = secrets.map(([, v]) => v);
  const pathPatterns = patterns.filter((p) => p.envIndex === undefined);
  redact.cutPathLength = (text) => {
    const piece = longestCutPath(text, pathPatterns.map((p) => p.value), fold);
    // a whole path counts only if its own pattern accepts it (the <atlas> patterns refuse a longer name)
    const whole = Math.max(0, ...pathPatterns.filter((p) => nextMatch(text, p, 0) === 0).map((p) => p.value.length));
    return piece > whole ? piece : 0;
  };
  return redact;
}
