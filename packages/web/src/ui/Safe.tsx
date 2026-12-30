import type { ReactNode } from 'react';

// Unicode bidi controls: U+202A-202E, U+2066-2069, U+200E, U+200F, U+061C (A-M4.3a-7)
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
// Ordinary text needs neither flag tokenization nor bidi isolation.
const NEEDS_SCAN = new RegExp(`${BIDI.source}|--`);
const PIECE = new RegExp(`(${BIDI.source})|(?<![\\w-])--[A-Za-z][\\w-]*`, 'g');
const hex = (c: string): string => `\u2039U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}\u203A`;

/** the string with every bidi control written out as a visible mark like `‹U+202E›` (for attributes and labels: plain text) */
export function mark(s: string): string {
  return s.replace(BIDI, hex);
}

/**
 * Display text from the API. A bidi control is never silent and never acts on the layout: it is shown as a visible mark, and the raw
 * character stays only inside its own isolated `<bdi>` that holds nothing else, so it cannot reorder what is around it.
 */
export function Safe({ text }: { text: string }): ReactNode {
  return safeText(text);
}

/** The same safe text rendering for callers that already construct a large list of React nodes. */
export function safeText(text: string): ReactNode {
  if (!NEEDS_SCAN.test(text)) return text;
  const out: ReactNode[] = [];
  let last = 0;
  // a bidi control becomes a mark; a command-line flag like `--trust` never breaks at its hyphens (A-M4.3a-12)
  for (const m of text.matchAll(PIECE)) {
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    if (m[1] !== undefined) {
      out.push(
        <span key={at} className="bidi-mark">
          {hex(m[1])}
          <bdi className="bidi-raw" aria-hidden="true">
            {m[1]}
          </bdi>
        </span>,
      );
    } else {
      out.push(
        <code key={at} className="nw">
          {m[0]}
        </code>,
      );
    }
    last = at + m[0].length;
  }
  if (last === 0) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}
