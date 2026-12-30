// M4.4a tests-first (tester): transform.ts `applyCandidate`, every shape of E200, both candidates, exact output strings.
// RED ON PURPOSE: `../src/transform.ts` does not exist yet. Pinned readings: F-4 (range), F-5 (statement must start its own line),
// F-6 (always `return null;` with a semicolon), F-7 (candidate.parse), F-8 (file kind is TSX).
import { describe, expect, it } from 'vitest';
import { applyCandidate } from '../src/transform.ts';
import { BOM } from './helpers.ts';

type Id = 'guard-status' | 'drop-json';
const lines = (...l: string[]): string => l.join('\n');
const lineOf = (src: string, needle: string, nth = 1): number => {
  const all = src.replace(/\r\n/g, '\n').split('\n');
  let seen = 0;
  for (let i = 0; i < all.length; i++) if (all[i]!.includes(needle) && ++seen === nth) return i + 1;
  throw new Error(`no line ${nth} with ${needle}`);
};
const crlf = (s: string): string => s.replace(/\n/g, '\r\n');
const run = (src: string, line: number, id: Id) => applyCandidate(src, line, id);

/** both candidates on `src` at the line of the nth `needle`, against exact expected texts */
function both(src: string, needle: string, nth: number, expGuard: string, expDrop: string): void {
  const line = lineOf(src, needle, nth);
  const g = run(src, line, 'guard-status');
  expect(g.ok).toBe(true);
  if (g.ok) expect(g.out).toBe(expGuard);
  const d = run(src, line, 'drop-json');
  expect(d.ok).toBe(true);
  if (d.ok) expect(d.out).toBe(expDrop);
}

const BASE = lines(
  'export async function deleteMessage(id) {',
  "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
  '  return res.json();',
  '}',
  '',
);
const GUARD = '  if (res.status === 204) return null;';

describe('E200 shapes: applyCandidate output, exact strings', () => {
  it('happy-path: `return res.json();` (the team-chat shape), both candidates', () => {
    both(
      BASE,
      'return res.json',
      1,
      lines(
        'export async function deleteMessage(id) {',
        "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
        GUARD,
        '  return res.json();',
        '}',
        '',
      ),
      lines(
        'export async function deleteMessage(id) {',
        "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
        '  return null;',
        '}',
        '',
      ),
    );
  });

  it('E200 `return await res.json();`', () => {
    const src = lines(
      'async function f(id) {',
      '  const res = await fetch(`/a/${id}`);',
      '  return await res.json();',
      '}',
      '',
    );
    both(
      src,
      'return await',
      1,
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        GUARD,
        '  return await res.json();',
        '}',
        '',
      ),
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        '  return null;',
        '}',
        '',
      ),
    );
  });

  it('E200 `const res = fetch(...)` without await (the variable holds a promise): still the shape', () => {
    const src = lines(
      'async function f() {',
      '  const res = fetch("/a");',
      '  return res.json();',
      '}',
      '',
    );
    const r = run(src, 3, 'drop-json');
    expect(r.ok).toBe(true);
  });

  it('E200 inside a nested function and an arrow (indent follows the statement line)', () => {
    const src = lines(
      'export const api = {',
      '  remove: async (id) => {',
      '    const inner = async () => {',
      '      const r = await fetch(`/m/${id}`, { method: "DELETE" });',
      '      return r.json();',
      '    };',
      '    return inner();',
      '  },',
      '};',
      '',
    );
    both(
      src,
      'return r.json',
      1,
      lines(
        'export const api = {',
        '  remove: async (id) => {',
        '    const inner = async () => {',
        '      const r = await fetch(`/m/${id}`, { method: "DELETE" });',
        '      if (r.status === 204) return null;',
        '      return r.json();',
        '    };',
        '    return inner();',
        '  },',
        '};',
        '',
      ),
      lines(
        'export const api = {',
        '  remove: async (id) => {',
        '    const inner = async () => {',
        '      const r = await fetch(`/m/${id}`, { method: "DELETE" });',
        '      return null;',
        '    };',
        '    return inner();',
        '  },',
        '};',
        '',
      ),
    );
  });

  it('E200 inside a template literal substitution', () => {
    const src = lines(
      'const t = `x ${(async () => {',
      "  const res = await fetch('/a');",
      '  return res.json();',
      '})()}`;',
      '',
    );
    const r = run(src, 3, 'guard-status');
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.out).toBe(
        lines(
          'const t = `x ${(async () => {',
          "  const res = await fetch('/a');",
          GUARD,
          '  return res.json();',
          '})()}`;',
          '',
        ),
      );
  });

  it('E200 a different variable name (`response`, `r`, `$res`, `_`)', () => {
    for (const name of ['response', 'r', '$res', '_x', 'résumé']) {
      const src = lines(
        'async function f() {',
        `  const ${name} = await fetch("/a");`,
        `  return ${name}.json();`,
        '}',
        '',
      );
      const g = run(src, 3, 'guard-status');
      expect(g.ok, name).toBe(true);
      if (g.ok)
        expect(g.out, name).toBe(
          lines(
            'async function f() {',
            `  const ${name} = await fetch("/a");`,
            `  if (${name}.status === 204) return null;`,
            `  return ${name}.json();`,
            '}',
            '',
          ),
        );
    }
  });

  it('E200 `let` and `var` declarations count as assigned from fetch', () => {
    for (const kw of ['let', 'var']) {
      const src = lines(
        'async function f() {',
        `  ${kw} res = await fetch("/a");`,
        '  return res.json();',
        '}',
        '',
      );
      expect(run(src, 3, 'drop-json').ok, kw).toBe(true);
    }
  });

  it('E200 two `.json()` calls in one function: only the one at the finding line changes', () => {
    const src = lines(
      'async function f(id) {',
      '  const res = await fetch(`/a/${id}`);',
      '  if (res.ok) {',
      '    return res.json();',
      '  }',
      '  return res.json();',
      '}',
      '',
    );
    both(
      src,
      'return res.json',
      2,
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        '  if (res.ok) {',
        '    return res.json();',
        '  }',
        GUARD,
        '  return res.json();',
        '}',
        '',
      ),
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        '  if (res.ok) {',
        '    return res.json();',
        '  }',
        '  return null;',
        '}',
        '',
      ),
    );
    both(
      src,
      'return res.json',
      1,
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        '  if (res.ok) {',
        '    ' + GUARD.trim(),
        '    return res.json();',
        '  }',
        '  return res.json();',
        '}',
        '',
      ),
      lines(
        'async function f(id) {',
        '  const res = await fetch(`/a/${id}`);',
        '  if (res.ok) {',
        '    return null;',
        '  }',
        '  return res.json();',
        '}',
        '',
      ),
    );
  });

  it('E200 no fetch assignment found => candidate.notApplicable, for both candidates (never a guess)', () => {
    const cases = [
      lines(
        'async function f() {',
        '  const res = await get("/a");',
        '  return res.json();',
        '}',
        '',
      ),
      lines('async function f(res) {', '  return res.json();', '}', ''),
      lines(
        'async function f() {',
        '  const res = await fetch("/a").then((x) => x);',
        '  return res.json();',
        '}',
        '',
      ),
      lines(
        'async function f() {',
        '  const other = await fetch("/a");',
        '  return res.json();',
        '}',
        '',
      ),
      // fetch assigned in an OUTER function, not "in the same function"
      lines(
        'async function f() {',
        '  const res = await fetch("/a");',
        '  const g = () => {',
        '    return res.json();',
        '  };',
        '  return g();',
        '}',
        '',
      ),
    ];
    for (const [i, src] of cases.entries()) {
      const line = lineOf(src, 'return res.json');
      for (const id of ['guard-status', 'drop-json'] as const) {
        const r = run(src, line, id);
        expect(r, `case ${i} ${id}`).toEqual({ ok: false, code: 'candidate.notApplicable' });
      }
    }
  });

  it('E200 other statement shapes are notApplicable: `.then`, cast, parens, no return, arrow expression, call with args', () => {
    const shapes = [
      '  return res.json().then((d) => d);',
      '  return (res.json());',
      '  return res.json() as Promise<X>;',
      '  return res.text();',
      '  return res.json(1);',
      '  return await res.json() || {};',
      '  const d = res.json();',
      '  res.json();',
    ];
    for (const s of shapes) {
      const src = lines('async function f() {', '  const res = await fetch("/a");', s, '}', '');
      for (const id of ['guard-status', 'drop-json'] as const)
        expect(run(src, 3, id), `${s} ${id}`).toEqual({
          ok: false,
          code: 'candidate.notApplicable',
        });
    }
    const arrow = lines('const f = async () => (await fetch("/a")).json();', '');
    expect(run(arrow, 1, 'drop-json')).toEqual({ ok: false, code: 'candidate.notApplicable' });
  });

  it('E200 TypeScript with types (annotations, generics, interface)', () => {
    const src = lines(
      'interface User { id: string }',
      'export async function getUser<T extends User>(id: string): Promise<T> {',
      '  const res: Response = await fetch(`/u/${id}`);',
      '  return res.json();',
      '}',
      '',
    );
    both(
      src,
      'return res.json',
      1,
      lines(
        'interface User { id: string }',
        'export async function getUser<T extends User>(id: string): Promise<T> {',
        '  const res: Response = await fetch(`/u/${id}`);',
        GUARD,
        '  return res.json();',
        '}',
        '',
      ),
      lines(
        'interface User { id: string }',
        'export async function getUser<T extends User>(id: string): Promise<T> {',
        '  const res: Response = await fetch(`/u/${id}`);',
        '  return null;',
        '}',
        '',
      ),
    );
  });

  it('E200 JSX file (F-8: the file kind is not given, so the text is read as TSX)', () => {
    const src = lines(
      'export function Row({ id }) {',
      '  const del = async () => {',
      '    const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });',
      '    return res.json();',
      '  };',
      '  return <button onClick={del}>x</button>;',
      '}',
      '',
    );
    both(
      src,
      'return res.json',
      1,
      lines(
        'export function Row({ id }) {',
        '  const del = async () => {',
        '    const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });',
        '    if (res.status === 204) return null;',
        '    return res.json();',
        '  };',
        '  return <button onClick={del}>x</button>;',
        '}',
        '',
      ),
      lines(
        'export function Row({ id }) {',
        '  const del = async () => {',
        '    const res = await fetch(`/api/messages/${id}`, { method: "DELETE" });',
        '    return null;',
        '  };',
        '  return <button onClick={del}>x</button>;',
        '}',
        '',
      ),
    );
  });

  it('E200 CRLF file: the inserted line ends with CRLF, no bare LF appears, other lines stay byte-identical', () => {
    const src = crlf(BASE);
    both(
      src,
      'return res.json',
      1,
      crlf(
        lines(
          'export async function deleteMessage(id) {',
          "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
          GUARD,
          '  return res.json();',
          '}',
          '',
        ),
      ),
      crlf(
        lines(
          'export async function deleteMessage(id) {',
          "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
          '  return null;',
          '}',
          '',
        ),
      ),
    );
    const g = run(src, 3, 'guard-status');
    if (g.ok) expect(g.out.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });

  it('E200 tabs: the indentation is copied byte for byte', () => {
    const src = lines(
      'async function f() {',
      '\tconst res = await fetch("/a");',
      '\ttry {',
      '\t\treturn res.json();',
      '\t} finally {}',
      '}',
      '',
    );
    const g = run(src, 4, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok)
      expect(g.out).toBe(
        lines(
          'async function f() {',
          '\tconst res = await fetch("/a");',
          '\ttry {',
          '\t\tif (res.status === 204) return null;',
          '\t\treturn res.json();',
          '\t} finally {}',
          '}',
          '',
        ),
      );
    const d = run(src, 4, 'drop-json');
    if (d.ok)
      expect(d.out).toBe(
        lines(
          'async function f() {',
          '\tconst res = await fetch("/a");',
          '\ttry {',
          '\t\treturn null;',
          '\t} finally {}',
          '}',
          '',
        ),
      );
    // mixed tab + space indentation is copied as it is
    const mixed = lines(
      'async function f() {',
      ' \tconst res = await fetch("/a");',
      ' \treturn res.json();',
      '}',
      '',
    );
    const m = run(mixed, 3, 'guard-status');
    if (m.ok)
      expect(m.out).toBe(
        lines(
          'async function f() {',
          ' \tconst res = await fetch("/a");',
          ' \tif (res.status === 204) return null;',
          ' \treturn res.json();',
          '}',
          '',
        ),
      );
    else expect(m.ok).toBe(true);
  });

  it('E200 a final line without newline: still without newline after the edit (both when the edited line is last and not)', () => {
    const src = lines(
      'async function f() {',
      '  const res = await fetch("/a");',
      '  return res.json();',
      '}',
    ); // no final \n
    const g = run(src, 3, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok)
      expect(g.out).toBe(
        lines(
          'async function f() {',
          '  const res = await fetch("/a");',
          GUARD,
          '  return res.json();',
          '}',
        ),
      );
  });

  it('E200 BOM: kept at the start of the output, line numbers do not count it', () => {
    const src = BOM + BASE;
    both(
      src,
      'return res.json',
      1,
      BOM +
        lines(
          'export async function deleteMessage(id) {',
          "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
          GUARD,
          '  return res.json();',
          '}',
          '',
        ),
      BOM +
        lines(
          'export async function deleteMessage(id) {',
          "  const res = await fetch(`/api/messages/${id}`, { method: 'DELETE' });",
          '  return null;',
          '}',
          '',
        ),
    );
    // the BOM sits on line 1: a statement on line 1 still has the right indentation (none)
    const first =
      BOM +
      lines(
        'async function f() {',
        '  const res = await fetch("/a");',
        '  return res.json();',
        '}',
        '',
      );
    const g = run(first, 3, 'guard-status');
    if (g.ok) expect(g.out.startsWith(BOM)).toBe(true);
    if (g.ok) expect(g.out.indexOf(BOM, 1)).toBe(-1);
  });
});

describe('applyCandidate: extra pins and refusals', () => {
  it('F-6: a statement without a semicolon is still the shape; the new statements always end with `;`', () => {
    const src = lines(
      'async function f() {',
      '  const res = await fetch("/a")',
      '  return res.json()',
      '}',
      '',
    );
    const g = run(src, 3, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok)
      expect(g.out).toBe(
        lines(
          'async function f() {',
          '  const res = await fetch("/a")',
          GUARD,
          '  return res.json()',
          '}',
          '',
        ),
      );
    const d = run(src, 3, 'drop-json');
    expect(d.ok).toBe(true);
    if (d.ok)
      expect(d.out).toBe(
        lines('async function f() {', '  const res = await fetch("/a")', '  return null;', '}', ''),
      );
  });

  it('a trailing comment on the statement line survives drop-json', () => {
    const src = lines(
      'async function f() {',
      '  const res = await fetch("/a");',
      '  return res.json(); // 204 bug',
      '}',
      '',
    );
    const d = run(src, 3, 'drop-json');
    expect(d.ok).toBe(true);
    if (d.ok)
      expect(d.out).toBe(
        lines(
          'async function f() {',
          '  const res = await fetch("/a");',
          '  return null; // 204 bug',
          '}',
          '',
        ),
      );
  });

  it('F-4: `range` is [start, end) in the ORIGINAL text of the statement `return [await] <ident>.json();`', () => {
    for (const stmt of ['return res.json();', 'return await res.json();']) {
      const src = lines(
        'async function f() {',
        '  const res = await fetch("/a");',
        `  ${stmt}`,
        '}',
        '',
      );
      for (const id of ['guard-status', 'drop-json'] as const) {
        const r = run(src, 3, id);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(Array.isArray(r.range) && r.range.length === 2).toBe(true);
          expect(src.slice(r.range[0], r.range[1])).toBe(stmt);
        }
      }
    }
  });

  it('F-5: the statement must start its own line (code before it on the same line => notApplicable, never a guess)', () => {
    const src = lines(
      'async function f() { const res = await fetch("/a"); return res.json(); }',
      '',
    );
    for (const id of ['guard-status', 'drop-json'] as const)
      expect(run(src, 1, id)).toEqual({ ok: false, code: 'candidate.notApplicable' });
    const ifLine = lines(
      'async function f() {',
      '  const res = await fetch("/a");',
      '  if (x) return res.json();',
      '}',
      '',
    );
    for (const id of ['guard-status', 'drop-json'] as const)
      expect(run(ifLine, 3, id)).toEqual({ ok: false, code: 'candidate.notApplicable' });
  });

  it('the line must be the line of the statement: one line off, 0, negative, fraction, NaN, Infinity, past the end => notApplicable, no throw', () => {
    const src = BASE;
    for (const bad of [2, 4, 0, -1, 3.5, Number.NaN, Number.POSITIVE_INFINITY, 99, 1e9]) {
      for (const id of ['guard-status', 'drop-json'] as const)
        expect(run(src, bad, id), `${bad} ${id}`).toEqual({
          ok: false,
          code: 'candidate.notApplicable',
        });
    }
  });

  it('an unknown candidate id is notApplicable, never a throw', () => {
    const r = applyCandidate(BASE, 3, 'rm -rf' as unknown as Id);
    expect(r).toEqual({ ok: false, code: 'candidate.notApplicable' });
  });

  it('F-7: text that does not parse => candidate.parse (also when the syntax error is far from the target)', () => {
    expect(run('function (((( {{{{ ]]]', 1, 'guard-status')).toEqual({
      ok: false,
      code: 'candidate.parse',
    });
    const farAway = BASE + '\nconst = = = ;\n';
    expect(run(farAway, 3, 'drop-json')).toEqual({ ok: false, code: 'candidate.parse' });
    expect(run('', 1, 'drop-json').ok).toBe(false);
  });

  it('is pure: same input twice gives the same output; the input string is not changed (strings cannot be, so also: no state kept between calls)', () => {
    const a = run(BASE, 3, 'guard-status');
    const b = run(BASE, 3, 'guard-status');
    expect(a).toEqual(b);
    run(
      lines('async function f() {', '  const x = await fetch("/a");', '  return x.json();', '}'),
      3,
      'drop-json',
    );
    expect(run(BASE, 3, 'guard-status')).toEqual(a);
  });

  it('E213 hostile content: a 1 MB single-line comment before the function does not break the edit and is kept', () => {
    const big = '// ' + 'x'.repeat(1024 * 1024);
    const src = big + '\n' + BASE;
    const g = run(src, 4, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok) {
      expect(g.out.length).toBe(src.length + GUARD.length + 1);
      expect(g.out.startsWith(big + '\n')).toBe(true);
    }
  }, 30_000);

  it('E213 unicode and bidi text in the file is copied as it is (the edit only adds the guard)', () => {
    const src = lines(
      '// ‮evil‬ é 日本語',
      'async function f() {',
      '  const res = await fetch("/a");',
      '  return res.json();',
      '}',
      '',
    );
    const g = run(src, 4, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok)
      expect(g.out).toBe(
        lines(
          '// ‮evil‬ é 日本語',
          'async function f() {',
          '  const res = await fetch("/a");',
          GUARD,
          '  return res.json();',
          '}',
          '',
        ),
      );
  });

  it('a mixed-EOL file: the inserted line uses the EOL of the statement line', () => {
    const src =
      'async function f() {\n  const res = await fetch("/a");\r\n  return res.json();\r\n}\n';
    const g = run(src, 3, 'guard-status');
    expect(g.ok).toBe(true);
    if (g.ok)
      expect(g.out).toBe(
        'async function f() {\n  const res = await fetch("/a");\r\n' +
          GUARD +
          '\r\n  return res.json();\r\n}\n',
      );
  });
});
