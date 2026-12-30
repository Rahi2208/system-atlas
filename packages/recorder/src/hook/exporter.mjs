// The span exporter of the recorder hook (M3.2). Plain JavaScript: Node loads it directly through `--import` (A-M3-10).
// One JSON line per ended span, appended at once (no batching), to the file in ATLAS_SPANS_FILE.
// It is a WHITELIST (A-M3-11, E7): only the fields below are written, mapped from the new semantic conventions.
// The raw attributes carry url.query, user_agent.original and more: they are never copied. No bodies, no headers,
// no cookies, no query strings, no SQL parameter values.
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_SPANS_BYTES = 8 * 1024 * 1024; // A12 (guess): 8 MiB
const MARKER_ROOM = 256; // always keep room for the closing marker line

const isWordStart = (c) => /[A-Za-z_\u0080-\uffff]/.test(c);
const isWordChar = (c) => /[A-Za-z0-9_$\u0080-\uffff]/.test(c);
const isDigit = (c) => c >= '0' && c <= '9';

/**
 * The SHAPE of a SQL statement (E7): a small scanner, not a chain of regexes. It drops the content of single-quoted
 * strings (doubled quote AND backslash escapes), dollar-quoted strings, "quoted" and `quoted` identifiers, numbers in
 * every form, and comments (block comments may nest). `?`, `$1`, `:name` stay. FAIL CLOSED: anything it cannot close
 * (string, identifier, comment, dollar quote) drops everything up to the end and leaves one `?`.
 * Spaces are collapsed, max 200 chars.
 */
export function shape(sql) {
  const s = String(sql);
  const n = s.length;
  let out = '';
  let i = 0;
  let eString = false; // the string that starts next had an E/e prefix
  while (i < n) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '-' && next === '-') {
      const e = s.indexOf('\n', i);
      if (e < 0) break; // a line comment to the end: nothing more to say
      out += ' ';
      i = e + 1;
    } else if (c === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (s[j] === '/' && s[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (s[j] === '*' && s[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) return finish(out + '?'); // unterminated
      out += ' ';
      i = j;
    } else if (c === "'") {
      // A-M3-20: a backslash is an escape only in E'..'. In a plain string standard SQL/SQLite/Postgres end the string at
      // the quote after it, MySQL does not. The scanner cannot know, so FAIL CLOSED: a backslash right before a quote in a
      // plain string drops everything from the start of that string to the end.
      const escapes = eString;
      eString = false;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (s[j] === '\\') {
          if (escapes) j += 2; // E'..': the backslash escapes the next character
          else if (s[j + 1] === "'") return finish(out + '?');
          else j++;
        } else if (s[j] === "'") {
          if (s[j + 1] === "'") j += 2;
          else {
            closed = true;
            break;
          }
        } else j++;
      }
      if (!closed) return finish(out + '?');
      out += '?';
      i = j + 1;
    } else if (c === '"' || c === '`') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (s[j] === c) {
          if (s[j + 1] === c) j += 2;
          else {
            closed = true;
            break;
          }
        } else j++;
      }
      if (!closed) return finish(out + '?');
      out += '?';
      i = j + 1;
    } else if (c === '$') {
      if (isDigit(next ?? '')) {
        let j = i + 1; // $1 stays
        while (j < n && isDigit(s[j])) j++;
        out += s.slice(i, j);
        i = j;
      } else {
        let j = i + 1;
        if (j < n && isWordStart(s[j])) while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(s[j])) j++;
        if (s[j] === '$') {
          const tag = s.slice(i, j + 1); // $$ or $tag$
          const e = s.indexOf(tag, j + 1);
          if (e < 0) return finish(out + '?');
          out += '?';
          i = e + tag.length;
        } else {
          out += '$'; // a lone dollar: not a quote
          i++;
        }
      }
    } else if (isDigit(c) || (c === '.' && isDigit(next ?? ''))) {
      // a number in any form: digits, dot, letters (hex, exponent), and a sign right after an exponent e/E
      const hex = c === '0' && (next === 'x' || next === 'X');
      let j = i + 1;
      while (j < n) {
        const d = s[j];
        if (isWordChar(d) || d === '.') j++;
        else if ((d === '+' || d === '-') && !hex && (s[j - 1] === 'e' || s[j - 1] === 'E')) j++;
        else break;
      }
      out += '?';
      i = j;
    } else if (isWordStart(c)) {
      let j = i + 1;
      while (j < n && isWordChar(s[j])) j++;
      const word = s.slice(i, j);
      // a one-letter string prefix (x'..', E'..', b'..', n'..') goes with its string
      if (!(word.length === 1 && 'xXeEbBnN'.includes(word) && s[j] === "'")) out += word;
      else eString = word === 'e' || word === 'E';
      i = j;
    } else {
      out += c;
      i++;
    }
  }
  return finish(out);
}

function finish(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

const pick = (a, ...keys) => {
  for (const k of keys) if (a[k] !== undefined && a[k] !== null) return a[k];
  return undefined;
};
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v) => (Number.isInteger(v) ? v : undefined);

/** The one allowed shape of a written line. `span` is an OTel ReadableSpan. */
export function toLine(span, errorCode) {
  const a = span.attributes ?? {};
  const ctx = span.spanContext();
  const line = {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    parentId: span.parentSpanContext?.spanId ?? null,
    name: String(span.name).slice(0, 200),
    kind: span.kind,
    startNs: span.startTime[0] * 1e9 + span.startTime[1],
    durationMs: span.duration[0] * 1e3 + span.duration[1] / 1e6,
    status: span.status?.code === errorCode ? 'error' : 'ok',
  };
  const method = str(pick(a, 'http.request.method', 'http.method'), 16);
  // A-M3-14 (E7): ONLY a real route (http.route) is written. No url.path fallback: a path segment can hold an id or a token.
  // No route = the field is absent (the linker treats such a span as unmapped).
  const route = str(a['http.route'], 512);
  const code = num(pick(a, 'http.response.status_code', 'http.status_code'));
  const system = str(pick(a, 'db.system.name', 'db.system'), 32);
  const stmt = pick(a, 'db.query.text', 'db.statement');
  if (method !== undefined) line['http.method'] = method;
  if (route !== undefined) line['http.route'] = route;
  if (code !== undefined) line['http.status_code'] = code;
  if (system !== undefined) line['db.system'] = system;
  if (typeof stmt === 'string') line['db.statement'] = shape(stmt);
  return line;
}

/** Append one line; never throws (tracing must never break the user's app). */
function append(file, text) {
  try {
    appendFileSync(file, text);
    return true;
  } catch {
    return false;
  }
}

/** An error line, no message text (it could hold a path): only a short code. */
export function writeHookError(file, err) {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    /* the append below fails too, and that is fine */
  }
  const code = String(err?.code ?? err?.name ?? 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  append(file, JSON.stringify({ marker: 'hookError', code }) + '\n');
}

/** SpanExporter for SimpleSpanProcessor. `errorCode` is SpanStatusCode.ERROR. */
export function createExporter(file, errorCode, maxBytes = MAX_SPANS_BYTES) {
  let written = 0;
  let closed = false;
  if (file) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      written = statSync(file).size;
    } catch {
      /* new file */
    }
  }
  return {
    export(spans, done) {
      for (const s of spans) {
        if (!file || closed) break;
        let text;
        try {
          text = JSON.stringify(toLine(s, errorCode)) + '\n';
        } catch {
          continue;
        }
        const n = Buffer.byteLength(text);
        if (written + n > maxBytes - MARKER_ROOM) {
          closed = true; // the cap (A12): stop writing, say so once
          append(file, JSON.stringify({ marker: 'limit' }) + '\n');
          break;
        }
        if (append(file, text)) written += n;
      }
      done({ code: 0 });
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
}
