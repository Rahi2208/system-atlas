import { ts } from 'ts-morph';

// The ONLY supported shape (M4.4): a statement `return <ident>.json();` or `return await <ident>.json();` that starts its own line, where
// <ident> is declared in the SAME function from `fetch(...)` / `await fetch(...)`. Anything else is `candidate.notApplicable`, never a guess.
export type CandidateId = 'guard-status' | 'drop-json';
export type TransformResult =
  | { ok: true; out: string; range: [number, number] }
  | { ok: false; code: 'candidate.notApplicable' | 'candidate.parse' };

const NOT_APPLICABLE = { ok: false, code: 'candidate.notApplicable' } as const;
const PARSE = { ok: false, code: 'candidate.parse' } as const;
const BOM = '﻿';

const isFunctionLike = (n: ts.Node): boolean =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n);

/** `<ident>.json()` with no arguments, no `?.`, no type arguments: the identifier name, else null */
function jsonCallOn(e: ts.Expression): string | null {
  if (!ts.isCallExpression(e) || e.arguments.length !== 0 || e.typeArguments || e.questionDotToken) return null;
  const f = e.expression;
  if (!ts.isPropertyAccessExpression(f) || f.questionDotToken || f.name.text !== 'json') return null;
  return ts.isIdentifier(f.expression) ? f.expression.text : null;
}

/** `fetch(...)` or `await fetch(...)` */
function isFetchCall(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  const inner = ts.isAwaitExpression(e) ? e.expression : e;
  return ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === 'fetch';
}

/** a variable of `fn` (not of a nested function) named `name` that is declared before `before` from fetch */
function declaredFromFetch(fn: ts.Node, name: string, before: number): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (n !== fn && isFunctionLike(n)) return; // a nested function has its own variables
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.end <= before &&
      isFetchCall(n.initializer)
    )
      found = true;
    else ts.forEachChild(n, walk);
  };
  ts.forEachChild(fn, walk);
  return found;
}

export function applyCandidate(src: string, line: number, id: CandidateId): TransformResult {
  if (id !== 'guard-status' && id !== 'drop-json') return NOT_APPLICABLE;
  if (typeof src !== 'string') return NOT_APPLICABLE;
  const bom = src.startsWith(BOM) ? 1 : 0;
  const text = src.slice(bom); // the BOM is not part of line 1 and not parsed
  const sf = ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const diagnostics = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
  if (diagnostics === undefined || diagnostics.length > 0) return PARSE;
  if (!Number.isInteger(line) || line < 1) return NOT_APPLICABLE;

  // the line starts, by LF only (the same numbering the finding and the tests use)
  const lineStart = (pos: number): number => text.lastIndexOf('\n', pos - 1) + 1;
  const lineNo = (pos: number): number => {
    let n = 1;
    for (let i = text.indexOf('\n'); i !== -1 && i < pos; i = text.indexOf('\n', i + 1)) n++;
    return n;
  };

  let hit: { stmt: ts.ReturnStatement; ident: string; fn: ts.Node } | null = null;
  const walk = (n: ts.Node, fn: ts.Node | null): void => {
    if (hit) return;
    const here = isFunctionLike(n) ? n : fn;
    if (ts.isReturnStatement(n) && n.expression && here) {
      const start = n.getStart(sf);
      if (lineNo(start) === line) {
        const e = ts.isAwaitExpression(n.expression) ? n.expression.expression : n.expression;
        const ident = jsonCallOn(e);
        if (ident !== null) {
          hit = { stmt: n, ident, fn: here };
          return;
        }
      }
    }
    ts.forEachChild(n, (c) => walk(c, here));
  };
  walk(sf, null);
  if (!hit) return NOT_APPLICABLE;
  const { stmt, ident, fn } = hit as { stmt: ts.ReturnStatement; ident: string; fn: ts.Node };

  const par = stmt.parent;
  if (!(ts.isBlock(par) || ts.isSourceFile(par) || ts.isCaseClause(par) || ts.isDefaultClause(par))) return NOT_APPLICABLE; // braceless body
  const start = stmt.getStart(sf);
  const end = stmt.end;
  const ls = lineStart(start);
  const indent = text.slice(ls, start);
  if (!/^[ \t]*$/.test(indent)) return NOT_APPLICABLE; // code before it on the same line
  if (!declaredFromFetch(fn, ident, start)) return NOT_APPLICABLE;

  const range: [number, number] = [start + bom, end + bom];
  if (id === 'drop-json') {
    return { ok: true, out: src.slice(0, range[0]) + 'return null;' + src.slice(range[1]), range };
  }
  // the EOL of the statement's own line; if that line has none, the one before it; else LF
  const nl = text.indexOf('\n', start);
  let eol = '\n';
  if (nl !== -1) eol = text[nl - 1] === '\r' ? '\r\n' : '\n';
  else if (ls > 0) eol = text[ls - 2] === '\r' ? '\r\n' : '\n';
  const guard = `${indent}if (${ident}.status === 204) return null;${eol}`;
  return { ok: true, out: src.slice(0, ls + bom) + guard + src.slice(ls + bom), range };
}
