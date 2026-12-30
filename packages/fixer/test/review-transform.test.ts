// M4.4a review-fix tests (tester): M-1 / A-M4.4-9 (safe parent of the `return`).
// RED ON PURPOSE until transform.ts checks that the parent of the return is a Block, the SourceFile or a Case/Default clause.
import { describe, expect, it } from 'vitest';
import { applyCandidate } from '../src/transform.ts';

type Id = 'guard-status' | 'drop-json';
const IDS: Id[] = ['guard-status', 'drop-json'];
const lines = (...l: string[]): string => l.join('\n');
const lineOf = (src: string, needle: string): number => {
  const i = src.split('\n').findIndex((l) => l.includes(needle));
  if (i < 0) throw new Error(`no line with ${needle}`);
  return i + 1;
};
const FETCH = "  const res = await fetch('/api/x', { method: 'DELETE' });";
const wrap = (...body: string[]): string =>
  lines('export async function f(ok, list) {', FETCH, ...body, '}', '');

// the return is the BODY of a control statement, on its own line (so the old "own line" rule lets it through)
const BRACELESS: Record<string, string> = {
  'if (ok)': wrap('  if (ok)', '    return res.json();'),
  else: wrap('  if (ok) {', '    return null;', '  } else', '    return res.json();'),
  'else if': wrap(
    '  if (ok) {',
    '    return null;',
    '  } else if (list)',
    '    return res.json();',
  ),
  for: wrap('  for (const a of list)', '    return res.json();'),
  'for (;;)': wrap('  for (let i = 0; i < 3; i++)', '    return res.json();'),
  'for in': wrap('  for (const a in list)', '    return res.json();'),
  while: wrap('  while (ok)', '    return res.json();'),
  do: wrap('  do', '    return res.json();', '  while (ok);'),
  label: wrap('  lbl:', '    return res.json();'),
  'with-await': wrap('  if (ok)', '    return await res.json();'),
};

describe('M-1 / A-M4.4-9: a return that is the body of a braceless control statement is notApplicable', () => {
  for (const [name, src] of Object.entries(BRACELESS)) {
    for (const id of IDS) {
      it(`M-1 braceless ${name}, ${id}: candidate.notApplicable (no text is produced)`, () => {
        const r = applyCandidate(src, lineOf(src, 'res.json()'), id);
        expect(r).toEqual({ ok: false, code: 'candidate.notApplicable' });
      });
    }
  }

  it('M-1 control: the same statements WITH braces still apply (both candidates)', () => {
    const cases = [
      wrap('  if (ok) {', '    return res.json();', '  }'),
      wrap('  if (ok) {', '    return null;', '  } else {', '    return res.json();', '  }'),
      wrap('  for (const a of list) {', '    return res.json();', '  }'),
      wrap('  while (ok) {', '    return res.json();', '  }'),
      wrap('  do {', '    return res.json();', '  } while (ok);'),
      wrap('  lbl: {', '    return res.json();', '  }'),
    ];
    for (const src of cases)
      for (const id of IDS) {
        const r = applyCandidate(src, lineOf(src, 'res.json()'), id);
        expect(r.ok, `${id}\n${src}`).toBe(true);
      }
  });

  it('M-1 happy-path: a return in the plain function block still applies (guard line is inserted above it)', () => {
    const src = wrap('  return res.json();');
    const r = applyCandidate(src, lineOf(src, 'res.json()'), 'guard-status');
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.out).toBe(wrap('  if (res.status === 204) return null;', '  return res.json();'));
  });

  it('M-1 a switch `case` clause and the `default` clause still apply (their parent is a clause, not a block)', () => {
    const src = lines(
      'export async function f(k) {',
      FETCH,
      '  switch (k) {',
      '    case 1:',
      '      return res.json();',
      '    default:',
      '      return res.json();',
      '  }',
      '}',
      '',
    );
    for (const id of IDS) {
      const a = applyCandidate(src, 5, id);
      expect(a.ok, `case ${id}`).toBe(true);
      const b = applyCandidate(src, 7, id);
      expect(b.ok, `default ${id}`).toBe(true);
    }
    const g = applyCandidate(src, 5, 'guard-status');
    if (g.ok) expect(g.out.split('\n')[4]).toBe('      if (res.status === 204) return null;');
  });

  it('M-1 a switch case that is the body inside a braceless `if` is not the same thing: the return in the case still applies', () => {
    const src = lines(
      'export async function f(k) {',
      FETCH,
      '  if (k)',
      '    switch (k) {',
      '      case 1:',
      '        return res.json();',
      '    }',
      '}',
      '',
    );
    expect(applyCandidate(src, 6, 'guard-status').ok).toBe(true);
  });

  it('M-1 a return in a nested block of a braceless if is fine (parent is a Block)', () => {
    const src = lines(
      'export async function f(ok) {',
      FETCH,
      '  if (ok) {',
      '    return res.json();',
      '  }',
      '}',
      '',
    );
    for (const id of IDS) expect(applyCandidate(src, 4, id).ok).toBe(true);
  });

  it('M-1 top-level (SourceFile parent): not reachable as a function return, stays notApplicable (no enclosing function)', () => {
    const src = lines("const res = await fetch('/a');", 'return res.json();', '');
    const r = applyCandidate(src, 2, 'guard-status');
    expect(r.ok).toBe(false);
  });
});
