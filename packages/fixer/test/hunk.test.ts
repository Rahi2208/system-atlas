// M4.4a tests-first (tester): hunk.ts `oneHunk`: one contiguous change, 3 lines of context, EOL, empty/identical input, huge line.
// RED ON PURPOSE: `../src/hunk.ts` does not exist yet. Pinned readings: F-9 (prefix/suffix trim; dels then adds), F-10 (line text has no EOL,
// a final-newline-only change is not a line change), F-11 (cut at 400 and at most 200 entries).
import { describe, expect, it } from 'vitest';
import { oneHunk } from '../src/hunk.ts';

type L = { kind: 'ctx' | 'add' | 'del'; text: string };
const ctx = (...t: string[]): L[] => t.map((text) => ({ kind: 'ctx', text }));
const add = (...t: string[]): L[] => t.map((text) => ({ kind: 'add', text }));
const del = (...t: string[]): L[] => t.map((text) => ({ kind: 'del', text }));
const nums = (n: number, from = 1): string[] =>
  Array.from({ length: n }, (_, i) => `line ${i + from}`);
const join = (l: string[], eol = '\n'): string => l.join(eol) + eol;

describe('oneHunk: shape', () => {
  it('happy-path: one added line in the middle of 20 gives 3 context lines, the add, 3 context lines', () => {
    const old = nums(20);
    const nw = [...old.slice(0, 10), 'NEW', ...old.slice(10)];
    expect(oneHunk(join(old), join(nw))).toEqual([
      ...ctx('line 8', 'line 9', 'line 10'),
      ...add('NEW'),
      ...ctx('line 11', 'line 12', 'line 13'),
    ]);
  });
  it('one replaced line: ctx x3, del, add, ctx x3', () => {
    const old = nums(20);
    const nw = old.map((l, i) => (i === 9 ? 'CHANGED' : l));
    expect(oneHunk(join(old), join(nw))).toEqual([
      ...ctx('line 7', 'line 8', 'line 9'),
      ...del('line 10'),
      ...add('CHANGED'),
      ...ctx('line 11', 'line 12', 'line 13'),
    ]);
  });
  it('one deleted line: ctx x3, del, ctx x3', () => {
    const old = nums(20);
    const nw = [...old.slice(0, 9), ...old.slice(10)];
    expect(oneHunk(join(old), join(nw))).toEqual([
      ...ctx('line 7', 'line 8', 'line 9'),
      ...del('line 10'),
      ...ctx('line 11', 'line 12', 'line 13'),
    ]);
  });
  it('the change at the very first line has no context before it; at the very last line none after it', () => {
    const old = nums(10);
    expect(oneHunk(join(old), join(['TOP', ...old]))).toEqual([
      ...add('TOP'),
      ...ctx('line 1', 'line 2', 'line 3'),
    ]);
    expect(oneHunk(join(old), join([...old, 'END']))).toEqual([
      ...ctx('line 8', 'line 9', 'line 10'),
      ...add('END'),
    ]);
  });
  it('fewer than 3 lines of context are available: only what exists is shown', () => {
    expect(oneHunk(join(['a', 'b', 'c']), join(['a', 'X', 'b', 'c']))).toEqual([
      ...ctx('a'),
      ...add('X'),
      ...ctx('b', 'c'),
    ]);
  });
  it('the team-chat edit: a guard line inserted before `return res.json();`', () => {
    const old =
      "export async function deleteMessage(id) {\n  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });\n  return res.json();\n}\n";
    const nw = old.replace(
      '  return res.json();',
      '  if (res.status === 204) return null;\n  return res.json();',
    );
    expect(oneHunk(old, nw)).toEqual([
      ...ctx(
        'export async function deleteMessage(id) {',
        "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
      ),
      ...add('  if (res.status === 204) return null;'),
      ...ctx('  return res.json();', '}'),
    ]);
  });
  it('F-9: two far-apart changes are ONE hunk from the first to the last difference (the middle is del then add)', () => {
    const old = nums(12);
    const nw = old.map((l, i) => (i === 2 || i === 8 ? l.toUpperCase() : l));
    const got = oneHunk(join(old), join(nw));
    expect(got).toEqual([
      ...ctx('line 1', 'line 2'),
      ...del('line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9'),
      ...add('LINE 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'LINE 9'),
      ...ctx('line 10', 'line 11', 'line 12'),
    ]);
  });
  it('multi-line replacement: all del first, then all add', () => {
    const got = oneHunk(join(['a', 'b', 'c', 'd', 'e']), join(['a', 'X', 'Y', 'e']));
    expect(got).toEqual([...ctx('a'), ...del('b', 'c', 'd'), ...add('X', 'Y'), ...ctx('e')]);
  });
  it('is deterministic and does not depend on call order', () => {
    const a = oneHunk(join(nums(5)), join(['line 1', 'x', ...nums(4, 2)]));
    oneHunk('zzz\n', 'yyy\n');
    expect(oneHunk(join(nums(5)), join(['line 1', 'x', ...nums(4, 2)]))).toEqual(a);
  });
});

describe('oneHunk: EOL', () => {
  it('F-10: CRLF files give the same lines (text never contains \\r or \\n)', () => {
    const old = nums(10);
    const nw = [...old.slice(0, 5), 'NEW', ...old.slice(5)];
    const lf = oneHunk(join(old), join(nw));
    const crlf = oneHunk(join(old, '\r\n'), join(nw, '\r\n'));
    expect(crlf).toEqual(lf);
    for (const l of crlf) expect(l.text).not.toMatch(/[\r\n]/);
  });
  it('F-10: a lone CR is NOT a line break (it stays inside the text of the line)', () => {
    const got = oneHunk('a\rb\nc\n', 'a\rb\nX\nc\n');
    expect(got).toEqual([...ctx('a\rb'), ...add('X'), ...ctx('c')]);
  });
  it('a mixed-EOL file is split on both LF and CRLF', () => {
    const got = oneHunk('a\r\nb\nc\r\n', 'a\r\nb\nZ\nc\r\n');
    expect(got).toEqual([...ctx('a', 'b'), ...add('Z'), ...ctx('c')]);
  });
  it('F-10: a missing final newline is not a line change: "a\\nb" vs "a\\nb\\n" gives []', () => {
    expect(oneHunk('a\nb', 'a\nb\n')).toEqual([]);
    expect(oneHunk('a\nb\n', 'a\nb')).toEqual([]);
  });
  it('a change on the last line of a file without final newline still shows that line', () => {
    expect(oneHunk('a\nb', 'a\nB')).toEqual([...ctx('a'), ...del('b'), ...add('B')]);
  });
  it('a BOM is part of the first line text', () => {
    expect(oneHunk('﻿a\nb\n', '﻿a\nX\nb\n')).toEqual([...ctx('﻿a'), ...add('X'), ...ctx('b')]);
  });
});

describe('oneHunk: empty and identical input', () => {
  it('identical text gives []', () => {
    expect(oneHunk('a\nb\n', 'a\nb\n')).toEqual([]);
  });
  it('both empty gives []', () => {
    expect(oneHunk('', '')).toEqual([]);
  });
  it('empty old: everything is added, no context; empty new: everything is deleted', () => {
    expect(oneHunk('', 'a\nb\n')).toEqual(add('a', 'b'));
    expect(oneHunk('a\nb\n', '')).toEqual(del('a', 'b'));
  });
  it('a blank line is a line (text "")', () => {
    expect(oneHunk('a\n\nb\n', 'a\n\n\nb\n')).toEqual([...ctx('a', ''), ...add(''), ...ctx('b')]);
  });
  it('same lines, only the EOL style differs (LF vs CRLF) gives []: line text is the same', () => {
    expect(oneHunk('a\nb\n', 'a\r\nb\r\n')).toEqual([]);
  });
});

describe('oneHunk: hostile size (E213)', () => {
  it('F-11: a line of 1 000 000 characters is cut to at most 400 characters (a prefix of the line), also in context lines', () => {
    const huge = 'x'.repeat(1_000_000);
    const old = `before\n${huge}\nafter\n`;
    const nw = `before\n${huge}\nNEW\nafter\n`;
    const got = oneHunk(old, nw);
    expect(got.map((l) => l.kind)).toEqual(['ctx', 'ctx', 'add', 'ctx']);
    for (const l of got) expect(l.text.length).toBeLessThanOrEqual(400);
    expect(got[1]!.text).toBe('x'.repeat(got[1]!.text.length));
    expect(got[1]!.text.length).toBeGreaterThanOrEqual(399); // cut, not emptied (399 allowed: never split a surrogate pair)
  });
  it('F-11: a changed huge line is cut in both del and add', () => {
    const got = oneHunk(`${'a'.repeat(5000)}\n`, `${'b'.repeat(5000)}\n`);
    expect(got.map((l) => l.kind)).toEqual(['del', 'add']);
    expect(got[0]!.text).toMatch(/^a{399,400}$/);
    expect(got[1]!.text).toMatch(/^b{399,400}$/);
  });
  it('F-11: a cut never leaves half a surrogate pair', () => {
    const line = '😀'.repeat(300); // 600 UTF-16 units
    const got = oneHunk('x\n', `x\n${line}\n`);
    const added = got.find((l) => l.kind === 'add')!;
    expect(added.text.length).toBeLessThanOrEqual(400);
    expect(added.text).toBe(line.slice(0, added.text.length));
    expect(/[\uD800-\uDBFF]$/.test(added.text)).toBe(false);
  });
  it('F-11: at most 200 entries (the FixAttempt schema limit), even when 1000 lines change', () => {
    const got = oneHunk(join(nums(1000)), join(nums(1000).map((l) => `${l}!`)));
    expect(got.length).toBeLessThanOrEqual(200);
    expect(got.length).toBeGreaterThan(0);
    expect(got[0]!.kind).toBe('del');
  });
  it('a 200 000 line file with one changed line is fast (linear trim, no quadratic diff)', () => {
    const old = nums(200_000);
    const nw = old.slice();
    nw[100_000] = 'CHANGED';
    const t0 = Date.now();
    const got = oneHunk(join(old), join(nw));
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(got.filter((l) => l.kind !== 'ctx')).toEqual([...del('line 100001'), ...add('CHANGED')]);
  }, 20_000);
  it('control characters and bidi marks in a line are kept as they are (the UI renders text, F6)', () => {
    const got = oneHunk('a\n', 'a\n‮evil\u0000x\tt\n');
    expect(got.find((l) => l.kind === 'add')!.text).toBe('‮evil\u0000x\tt');
  });
});
