import { Project, SyntaxKind, ts } from 'ts-morph';
import type { Identifier, Node, ObjectLiteralExpression, SourceFile } from 'ts-morph';
import { emptyFacts } from './facts.ts';
import type {
  AxiosCallFact,
  FileFacts,
  FnFact,
  HandlerFact,
  MountTarget,
  NetFact,
  RequestFact,
  SqlFact,
  SqlVerb,
} from './facts.ts';

// parseFile: facts about ONE file. Static only. It reads text, it never runs it.

let project: Project | undefined;
function getProject(): Project {
  project ??= new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    compilerOptions: {
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      noLib: true,
      noResolve: true,
    },
  });
  return project;
}

const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options']);
const ROUTE_VERBS = new Set([...HTTP_VERBS, 'all']);
const ABSOLUTE_URL = /^https?:\/\//;
const SQL_CALLS = new Set(['prepare', 'exec', 'run', 'all', 'get']);

const SQL_PATTERNS: [RegExp, SqlVerb][] = [
  [/^\s*SELECT\b[\s\S]*?\bFROM\s+[`"'[]?(\w+)/i, 'SELECT'],
  [/^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+[`"'[]?(\w+)/i, 'INSERT'],
  [/^\s*UPDATE\s+(?:OR\s+\w+\s+)?[`"'[]?(\w+)/i, 'UPDATE'],
  [/^\s*DELETE\s+FROM\s+[`"'[]?(\w+)/i, 'DELETE'],
];

export function parseSql(text: string): SqlFact | null {
  for (const [re, verb] of SQL_PATTERNS) {
    const m = re.exec(text);
    const table = m?.[1];
    if (table && !table.toLowerCase().startsWith('sqlite_')) return { verb, table };
  }
  return null;
}

function unwrap(n: Node): Node {
  let cur = n;
  for (;;) {
    if (
      cur.isKind(SyntaxKind.ParenthesizedExpression) ||
      cur.isKind(SyntaxKind.AsExpression) ||
      cur.isKind(SyntaxKind.NonNullExpression) ||
      cur.isKind(SyntaxKind.SatisfiesExpression) ||
      cur.isKind(SyntaxKind.TypeAssertionExpression)
    ) {
      cur = cur.getExpression();
    } else {
      return cur;
    }
  }
}

function isFnLike(n: Node): boolean {
  return (
    n.isKind(SyntaxKind.ArrowFunction) ||
    n.isKind(SyntaxKind.FunctionExpression) ||
    n.isKind(SyntaxKind.FunctionDeclaration)
  );
}

// A function value, also when wrapped in memo(...) / forwardRef(...)
function fnValue(init: Node): Node | undefined {
  const n = unwrap(init);
  if (isFnLike(n)) return n;
  if (n.isKind(SyntaxKind.CallExpression)) {
    const callee = n.getExpression().getText();
    if (['memo', 'forwardRef', 'React.memo', 'React.forwardRef'].includes(callee)) {
      const first = n.getArguments()[0];
      if (first) {
        const inner = unwrap(first);
        if (isFnLike(inner)) return inner;
      }
    }
  }
  return undefined;
}

function stringValue(n: Node): string | undefined {
  const u = unwrap(n);
  if (u.isKind(SyntaxKind.StringLiteral) || u.isKind(SyntaxKind.NoSubstitutionTemplateLiteral)) {
    return u.getLiteralText();
  }
  return undefined;
}

function staticPropertyName(key: Node): string | undefined {
  const computed = key.isKind(SyntaxKind.ComputedPropertyName);
  const name = computed ? unwrap(key.getExpression()) : key;
  if (name.isKind(SyntaxKind.NumericLiteral)) return String(name.getLiteralValue());
  if (computed) return stringValue(name);
  return name.isKind(SyntaxKind.Identifier) ? name.compilerNode.text : stringValue(name) ?? name.getText();
}

function staticMemberAccess(node: Node): { receiver: Node; name: string; optional: boolean } | undefined {
  if (node.isKind(SyntaxKind.PropertyAccessExpression)) {
    return {
      receiver: unwrap(node.getExpression()),
      name: node.getNameNode().compilerNode.text,
      optional: node.hasQuestionDotToken(),
    };
  }
  if (node.isKind(SyntaxKind.ElementAccessExpression)) {
    const key = node.getArgumentExpression();
    const name = key && stringValue(key);
    if (name !== undefined) {
      return { receiver: unwrap(node.getExpression()), name, optional: node.hasQuestionDotToken() };
    }
  }
  return undefined;
}

type Part = { lit: string } | { dyn: true };
function toParts(n: Node): Part[] {
  const e = unwrap(n);
  if (e.isKind(SyntaxKind.StringLiteral) || e.isKind(SyntaxKind.NoSubstitutionTemplateLiteral)) {
    return [{ lit: e.getLiteralText() }];
  }
  if (e.isKind(SyntaxKind.TemplateExpression)) {
    const parts: Part[] = [{ lit: e.getHead().getLiteralText() }];
    for (const span of e.getTemplateSpans()) {
      parts.push({ dyn: true }, { lit: span.getLiteral().getLiteralText() });
    }
    return parts;
  }
  if (e.isKind(SyntaxKind.BinaryExpression) && e.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
    return [...toParts(e.getLeft()), ...toParts(e.getRight())];
  }
  return [{ dyn: true }];
}

function patternText(parts: Part[]): string {
  return parts.map((p) => ('lit' in p ? p.lit : ':param')).join('');
}

function normalizePattern(text: string, isUrl: boolean, allowRelative = false): string | null {
  let out = text;
  if (isUrl) {
    if (!allowRelative && !out.startsWith('/') && !ABSOLUTE_URL.test(out)) return null;
    out = out.replace(/^https?:\/\/[^/?#]+/, '');
    // cut at the first ? or # with plain string code (a regex here was quadratic, review F5)
    const q = out.indexOf('?');
    const h = out.indexOf('#');
    const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
    if (cut !== -1) out = out.slice(0, cut);
    if (out === '') out = '/';
  } else if (!out.startsWith('/')) {
    return null;
  }
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

// "/api/x/${id}" -> "/api/x/:param". null = dynamic (starts with something we cannot read).
// isUrl: client URL (absolute origin and query are cut off). Otherwise an Express route path.
export function pathPattern(n: Node, isUrl: boolean): string | null {
  return normalizePattern(patternText(toParts(n)), isUrl);
}

function normalizeAxiosScheme(text: string): string {
  return text.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase());
}

function axiosCall(
  receiver: string,
  method: string,
  line: number,
  first: Node | undefined,
  namespace?: string,
): AxiosCallFact {
  const parts = first ? toParts(first) : [];
  const start = parts.find((p) => 'dyn' in p || p.lit !== '');
  const text = first && !(start && 'dyn' in start) ? normalizeAxiosScheme(patternText(parts)) : null;
  return {
    kind: 'axios-candidate',
    receiver,
    ...(namespace === undefined ? {} : { namespace }),
    method,
    line,
    url: text === null ? null : normalizePattern(text, true, true),
    absolute: text !== null && ABSOLUTE_URL.test(text),
  };
}

function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

type CallBindingKind = 'axios-import' | 'axios-require' | 'candidate' | 'namespace' | 'object-literal';
interface CallBinding {
  kind: CallBindingKind;
  declaration: Identifier;
}
type CallBindings = ReadonlyMap<string, CallBinding>;

function resolveReceiver(receiver: Identifier, bindings: CallBindings): CallBindingKind | undefined {
  const binding = bindings.get(receiver.getText());
  // Only ask the checker about names that could resolve during link.
  if (!binding) return undefined;
  const symbol = receiver.getSymbol();
  return symbol && symbol === binding.declaration.getSymbol() ? binding.kind : undefined;
}

interface BodyScan {
  hasJsx: boolean;
  renders: string[];
  calls: string[];
  requests: RequestFact[];
  parsesJson: boolean;
  statuses: number[];
  sql: SqlFact[];
}

function scanBody(root: Node, bindings: CallBindings): BodyScan {
  const out: BodyScan = {
    hasJsx: false,
    renders: [],
    calls: [],
    requests: [],
    parsesJson: false,
    statuses: [],
    sql: [],
  };
  const visit = (n: Node): void => {
    if (n.isKind(SyntaxKind.JsxElement) || n.isKind(SyntaxKind.JsxFragment)) out.hasJsx = true;
    if (n.isKind(SyntaxKind.JsxSelfClosingElement)) out.hasJsx = true;
    if (n.isKind(SyntaxKind.JsxOpeningElement) || n.isKind(SyntaxKind.JsxSelfClosingElement)) {
      const tag = n.getTagNameNode().getText();
      if (/^[A-Z]/.test(tag) || tag.includes('.')) out.renders.push(tag);
    }
    if (n.isKind(SyntaxKind.CallExpression)) scanCall(n, out, bindings);
    n.forEachChild(visit);
  };
  visit(root);
  out.renders = uniq(out.renders);
  out.calls = uniq(out.calls);
  out.statuses = uniq(out.statuses).sort((a, b) => a - b);
  const seen = new Set<string>();
  out.sql = out.sql.filter((s) => {
    const k = `${s.verb} ${s.table}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return out;
}

function scanCall(call: Node, out: BodyScan, bindings: CallBindings): void {
  if (!call.isKind(SyntaxKind.CallExpression)) return;
  const callee = unwrap(call.getExpression());
  const args = call.getArguments();
  const line = startLine(call);

  if (callee.isKind(SyntaxKind.Identifier)) {
    const name = callee.getText();
    if (name === 'fetch') {
      out.requests.push({ kind: 'network', ...fetchFact(args, line) });
    } else {
      out.calls.push(name);
    }
    return;
  }
  if (!callee.isKind(SyntaxKind.PropertyAccessExpression)) return;
  const name = callee.getName();
  const objNode = unwrap(callee.getExpression());
  const receiver = objNode.isKind(SyntaxKind.Identifier) ? objNode : undefined;
  const receiverKind = receiver && resolveReceiver(receiver, bindings);

  if (HTTP_VERBS.has(name)) {
    const method = name.toUpperCase();
    const first = args[0];
    if (receiver) {
      if (receiverKind === 'axios-import' || receiverKind === 'axios-require') {
        out.requests.push({ kind: 'network', method, url: first ? pathPattern(first, true) : null, line });
        return;
      }
      if (receiverKind === 'candidate') {
        out.requests.push(axiosCall(receiver.getText(), method, line, first));
      }
    } else if (objNode.isKind(SyntaxKind.PropertyAccessExpression)) {
      const ns = unwrap(objNode.getExpression());
      if (ns.isKind(SyntaxKind.Identifier) && resolveReceiver(ns, bindings) === 'namespace') {
        out.requests.push(axiosCall(objNode.getName(), method, line, first, ns.getText()));
      }
    }
  }
  if (receiver && receiverKind) out.calls.push(`${receiver.getText()}.${name}`);
  if (name === 'json' && args.length === 0) out.parsesJson = true;
  if ((name === 'status' || name === 'sendStatus') && args[0]) {
    const a = unwrap(args[0]);
    if (a.isKind(SyntaxKind.NumericLiteral)) out.statuses.push(a.getLiteralValue());
  }
  if (SQL_CALLS.has(name) && args[0]) {
    const text = stringValue(args[0]);
    if (text !== undefined) {
      const sql = parseSql(text);
      if (sql) out.sql.push(sql);
    }
  }
}

function fetchFact(args: Node[], line: number): NetFact {
  const first = args[0];
  const url = first ? pathPattern(first, true) : null;
  let method: string | null = 'GET';
  const opts = args[1];
  if (opts) {
    const o = unwrap(opts);
    method = null;
    if (o.isKind(SyntaxKind.ObjectLiteralExpression)) {
      const prop = o.getProperty('method');
      if (!prop) {
        method = 'GET';
      } else if (prop.isKind(SyntaxKind.PropertyAssignment)) {
        const init = prop.getInitializer();
        const text = init ? stringValue(init) : undefined;
        method = text === undefined ? null : text.toUpperCase();
      }
    }
  }
  return { method, url, line };
}

function fnFact(scan: BodyScan, line: number, kind: FnFact['kind'], isComponent: boolean): FnFact {
  return {
    kind,
    line,
    component: isComponent,
    renders: scan.renders,
    calls: scan.calls,
    requests: scan.requests,
    parsesJson: scan.parsesJson,
    statuses: scan.statuses,
    sql: scan.sql,
  };
}

const isCapitalized = (name: string): boolean => /^[A-Z]/.test(name);

function addFn(facts: FileFacts, key: string, node: Node, line: number, kind: FnFact['kind'], bindings: CallBindings): void {
  const scan = scanBody(node, bindings);
  facts.fns[key] = fnFact(scan, line, kind, kind === 'top-level' && isCapitalized(key) && scan.hasJsx);
}

function handlerFacts(args: Node[], bindings: CallBindings): HandlerFact[] {
  const out: HandlerFact[] = [];
  for (const raw of args) {
    const a = unwrap(raw);
    if (isFnLike(a)) {
      const s = scanBody(a, bindings);
      out.push({ kind: 'inline', statuses: s.statuses, sql: s.sql });
    } else if (a.isKind(SyntaxKind.Identifier)) {
      out.push({ kind: 'ref', name: a.getText() });
    } else if (a.isKind(SyntaxKind.PropertyAccessExpression)) {
      const obj = unwrap(a.getExpression());
      if (obj.isKind(SyntaxKind.Identifier)) {
        out.push({ kind: 'ref', obj: obj.getText(), name: a.getName() });
      }
    } else if (a.isKind(SyntaxKind.CallExpression)) {
      // wrapper such as asyncHandler(async (req, res) => {...})
      for (const inner of a.getArguments()) {
        const i = unwrap(inner);
        if (isFnLike(i)) {
          const s = scanBody(i, bindings);
          out.push({ kind: 'inline', statuses: s.statuses, sql: s.sql });
        }
      }
    }
  }
  return out;
}

// Names that mean the express module in this file: `express` always, plus the local name of
// `import e from 'express'`, `import * as e from 'express'` and `const e = require('express')`.
type ExpressNames = ReadonlySet<string>;

function expressNames(sf: import('ts-morph').SourceFile): ExpressNames {
  const names = new Set<string>(['express']);
  for (const st of sf.getStatements()) {
    if (st.isKind(SyntaxKind.ImportDeclaration)) {
      if (st.isTypeOnly() || st.getModuleSpecifierValue() !== 'express') continue;
      const def = st.getDefaultImport();
      if (def) names.add(def.getText());
      const ns = st.getNamespaceImport();
      if (ns) names.add(ns.getText());
    } else if (st.isKind(SyntaxKind.VariableStatement)) {
      for (const decl of st.getDeclarations()) {
        const init = decl.getInitializer();
        const nameNode = decl.getNameNode();
        if (!init || !nameNode.isKind(SyntaxKind.Identifier)) continue;
        const req = requireSource(unwrap(init));
        if (req && req.source === 'express' && req.member === undefined) names.add(nameNode.getText());
      }
    }
  }
  return names;
}

function mountTarget(raw: Node, names: ExpressNames): MountTarget | undefined {
  const t = unwrap(raw);
  if (t.isKind(SyntaxKind.Identifier)) return { kind: 'ident', name: t.getText() };
  if (t.isKind(SyntaxKind.PropertyAccessExpression)) {
    const obj = unwrap(t.getExpression());
    if (obj.isKind(SyntaxKind.Identifier)) {
      return { kind: 'member', obj: obj.getText(), name: t.getName() };
    }
    return undefined;
  }
  if (t.isKind(SyntaxKind.CallExpression)) {
    const callee = unwrap(t.getExpression());
    if (callee.isKind(SyntaxKind.Identifier) && callee.getText() === 'require') {
      const src = t.getArguments()[0];
      const text = src ? stringValue(src) : undefined;
      return text === undefined ? undefined : { kind: 'require', source: text };
    }
    // express.static(...), express.json() are middleware, not mounts
    if (
      callee.isKind(SyntaxKind.PropertyAccessExpression) &&
      names.has(unwrap(callee.getExpression()).getText())
    ) {
      return undefined;
    }
    return { kind: 'call' };
  }
  return undefined;
}

function requireSource(init: Node): { source: string; member?: string } | undefined {
  const n = unwrap(init);
  const access = staticMemberAccess(n);
  const call = access?.receiver ?? n;
  if (!call.isKind(SyntaxKind.CallExpression)) return undefined;
  const callee = unwrap(call.getExpression());
  if (!callee.isKind(SyntaxKind.Identifier) || callee.getText() !== 'require') return undefined;
  const arg = call.getArguments()[0];
  const source = arg ? stringValue(arg) : undefined;
  if (source === undefined) return undefined;
  return access ? { source, member: access.name } : { source };
}

function isAxiosCreate(callee: Node, bindings: CallBindings): boolean {
  if (!callee.isKind(SyntaxKind.PropertyAccessExpression) || callee.getName() !== 'create') return false;
  const owner = unwrap(callee.getExpression());
  return owner.isKind(SyntaxKind.Identifier) && bindings.get(owner.getText())?.kind === 'axios-import';
}

function collectCallBindings(sf: SourceFile): CallBindings {
  const bindings = new Map<string, CallBinding>();
  const add = (name: Node, kind: CallBindingKind): void => {
    if (name.isKind(SyntaxKind.Identifier)) {
      bindings.set(name.getText(), { kind, declaration: name });
    }
  };
  for (const st of sf.getImportDeclarations()) {
    if (st.isTypeOnly()) continue;
    const fromAxios = st.getModuleSpecifierValue() === 'axios';
    const ns = st.getNamespaceImport();
    if (ns) add(ns, 'namespace');
    const def = st.getDefaultImport();
    if (def) add(def, fromAxios ? 'axios-import' : 'candidate');
    for (const named of st.getNamedImports()) {
      if (named.isTypeOnly()) continue;
      const kind = fromAxios && named.getName() === 'default' ? 'axios-import' : 'candidate';
      add(named.getAliasNode() ?? named.getNameNode(), kind);
    }
  }
  for (const decl of sf.getVariableDeclarations()) {
    const init = decl.getInitializer();
    if (!init) continue;
    const name = decl.getNameNode();
    const value = unwrap(init);
    const req = requireSource(value);
    if (req && name.isKind(SyntaxKind.Identifier)) {
      const direct = name.getText() === 'axios' && req.source === 'axios' && req.member === undefined;
      add(name, direct ? 'axios-require' : 'candidate');
    } else if (req && req.member === undefined && name.isKind(SyntaxKind.ObjectBindingPattern)) {
      for (const el of name.getElements()) add(el.getNameNode(), 'candidate');
    } else if (value.isKind(SyntaxKind.CallExpression) && isAxiosCreate(unwrap(value.getExpression()), bindings)) {
      add(name, 'candidate');
    } else if (value.isKind(SyntaxKind.ObjectLiteralExpression)) {
      add(name, 'object-literal');
    }
  }
  return bindings;
}

// Line of a node's start, from a line table built once per file. ts-morph's own getStartLineNumber
// counts newlines from the start of the file on every call, which is quadratic on big files (a
// 20,000-line file took many seconds). Same numbers: lines are counted by "\n", first line is 1.
let lineStarts: number[] = [0];
function startLine(n: Node): number {
  const pos = n.getStart();
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] as number) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function parseFile(text: string, fileName: string): FileFacts {
  const ext = /\.[^./\\]+$/.exec(fileName)?.[0] ?? '.js';
  const sf = getProject().createSourceFile(`/atlas-parse${ext}`, text, { overwrite: true });
  const full = sf.getFullText();
  lineStarts = [0];
  for (let i = full.indexOf('\n'); i !== -1; i = full.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  try {
    return parseSourceFile(sf);
  } finally {
    lineStarts = [0];
    sf.forget();
  }
}

interface CommonJsExports {
  exportsAliasActive: boolean;
}

function parseSourceFile(sf: SourceFile): FileFacts {
  const facts = emptyFacts();
  const names = expressNames(sf);

  const diags = (sf.compilerNode as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] })
    .parseDiagnostics;
  const firstDiag = diags?.[0];
  if (firstDiag) {
    facts.failed = {
      line: sf.getLineAndColumnAtPos(firstDiag.start).line,
      code: firstDiag.code,
    };
    return facts;
  }

  const bindings = collectCallBindings(sf);
  const commonJs: CommonJsExports = { exportsAliasActive: true };

  for (const st of sf.getStatements()) {
    if (st.isKind(SyntaxKind.ImportDeclaration)) {
      if (st.isTypeOnly()) continue;
      const source = st.getModuleSpecifierValue();
      const def = st.getDefaultImport();
      if (def) facts.imports.push({ local: def.getText(), source, imported: 'default' });
      const ns = st.getNamespaceImport();
      if (ns) facts.imports.push({ local: ns.getText(), source, imported: '*' });
      const namedImports = st.getNamedImports();
      if (source === 'axios' && namedImports.length === 0) facts.importsAxios = true;
      for (const named of namedImports) {
        if (named.isTypeOnly()) continue;
        const local = named.getAliasNode()?.getText() ?? named.getName();
        facts.imports.push({ local, source, imported: named.getName() });
      }
    } else if (st.isKind(SyntaxKind.ExportDeclaration)) {
      const reexport = st.hasModuleSpecifier();
      for (const spec of st.getNamedExports()) {
        const exported = spec.getAliasNode()?.getText() ?? spec.getName();
        if (!reexport) facts.exports[exported] = spec.getName();
        if (exported === 'default' && !st.isTypeOnly() && !spec.isTypeOnly()) {
          facts.esmDefault = reexport ? null : spec.getName();
        }
      }
    } else if (st.isKind(SyntaxKind.ExportAssignment)) {
      if (!st.isExportEquals()) {
        const e = unwrap(st.getExpression());
        facts.esmDefault = e.isKind(SyntaxKind.Identifier) ? e.getText() : null;
        if (facts.esmDefault !== null) facts.exports['default'] = facts.esmDefault;
      }
    } else if (st.isKind(SyntaxKind.FunctionDeclaration)) {
      const name = st.getName();
      const isDefault = st.isDefaultExport();
      if (isDefault) facts.esmDefault = name ?? null;
      if (!name) continue;
      addFn(facts, name, st, startLine(st.getNameNode() ?? st), 'top-level', bindings);
      if (isDefault) facts.exports['default'] = name;
      else if (st.isExported()) facts.exports[name] = name;
    } else if (st.isKind(SyntaxKind.ClassDeclaration)) {
      const name = st.getName();
      const isDefault = st.isDefaultExport();
      if (isDefault) facts.esmDefault = name ?? null;
      if (!name) continue;
      const ext = st.getExtends()?.getText() ?? '';
      if (/(^|\.)(Pure)?Component\b/.test(ext)) {
        addFn(facts, name, st, startLine(st.getNameNode() ?? st), 'top-level', bindings);
        // a class component is a component when its name is capitalized, even if JSX is in a method
        const fn = facts.fns[name];
        if (fn) fn.component = isCapitalized(name);
      }
      if (isDefault) facts.exports['default'] = name;
      else if (st.isExported()) facts.exports[name] = name;
    } else if (st.isKind(SyntaxKind.VariableStatement)) {
      for (const decl of st.getDeclarations()) {
        parseVariable(facts, decl, st.isExported(), names, bindings);
      }
    } else if (st.isKind(SyntaxKind.ExpressionStatement)) {
      parseExpressionStatement(facts, unwrap(st.getExpression()), names, bindings, commonJs, startLine(st));
    }
  }

  // Expose only the final CommonJS bindings to named imports and require(), preserving ESM bindings.
  if (facts.esmDefault === undefined && facts.commonJsDefault !== undefined) {
    facts.exports['default'] = facts.commonJsDefault;
  }
  for (const [name, key] of Object.entries(facts.commonJsMembers)) {
    if (key === null) continue;
    if (name === 'default' && facts.esmDefault !== undefined) continue;
    if (!Object.hasOwn(facts.exports, name)) facts.exports[name] = key;
  }

  const axiosImports = new Set(facts.imports.filter((imp) => imp.source === 'axios').map((imp) => imp.local));
  facts.importsAxios ||= axiosImports.size > 0;
  const unfollowedLines = new Set<number>();
  // entry component: JSX inside any `.render(...)` call (ReactDOM.createRoot(el).render(<App />))
  sf.forEachDescendant((n) => {
    if (!n.isKind(SyntaxKind.CallExpression)) return;
    const callee = unwrap(n.getExpression());
    if (!callee.isKind(SyntaxKind.PropertyAccessExpression)) return;
    const method = callee.getName();
    if (ROUTE_VERBS.has(method)) {
      const receiver = unwrap(callee.getExpression());
      const [first, handler] = n.getArguments();
      if (!receiver.isKind(SyntaxKind.Identifier) || axiosImports.has(receiver.getText()) || !first || !handler) return;
      const path = stringValue(first);
      if (!path?.startsWith('/') || !insideFunctionBody(n.compilerNode)) return;
      const line = startLine(n);
      if (!unfollowedLines.has(line)) {
        unfollowedLines.add(line);
        facts.unfollowedRoutes.push({ method: method.toUpperCase(), path, line });
      }
      return;
    }
    if (method !== 'render') return;
    for (const arg of n.getArguments()) {
      const tags = [arg, ...arg.getDescendants()].filter(
        (d) => d.isKind(SyntaxKind.JsxOpeningElement) || d.isKind(SyntaxKind.JsxSelfClosingElement),
      );
      for (const t of tags) {
        if (t.isKind(SyntaxKind.JsxOpeningElement) || t.isKind(SyntaxKind.JsxSelfClosingElement)) {
          const tag = t.getTagNameNode().getText();
          if (/^[A-Z]/.test(tag) || tag.includes('.')) facts.rootRenders.push(tag);
        }
      }
    }
  });
  facts.rootRenders = uniq(facts.rootRenders);
  return facts;
}

function axiosBaseURL(arg: Node | undefined): string | null {
  if (!arg) return '';
  const config = unwrap(arg);
  if (!config.isKind(SyntaxKind.ObjectLiteralExpression)) return null;
  // Later entries can override a baseURL supplied earlier in the object.
  for (const prop of config.getProperties().reverse()) {
    if (prop.isKind(SyntaxKind.SpreadAssignment)) return null;
    const name = staticPropertyName(prop.getNameNode());
    if (name === undefined) return null;
    if (name !== 'baseURL') continue;
    const value = prop.isKind(SyntaxKind.PropertyAssignment) ? prop.getInitializer() : undefined;
    const text = value && stringValue(value);
    if (text === undefined) return null;
    return text === '' ? '' : normalizePattern(normalizeAxiosScheme(text), true);
  }
  return '';
}

function serviceMethods(object: ObjectLiteralExpression): { name: string; fn: Node; line: number }[] {
  // Walk right to left so a later property shadows earlier definitions, even if it is not a function.
  // Keep pending properties on a stack so nested literal spreads take linear work without recursion.
  const pending = object.getProperties();
  const seen = new Set<string>();
  const methods: { name: string; fn: Node; line: number }[] = [];
  for (let prop = pending.pop(); prop; prop = pending.pop()) {
    if (prop.isKind(SyntaxKind.SpreadAssignment)) {
      const spread = unwrap(prop.getExpression());
      if (spread.isKind(SyntaxKind.ObjectLiteralExpression)) {
        for (const entry of spread.getProperties()) pending.push(entry);
      }
      continue;
    }

    const key = prop.getNameNode();
    const member = staticPropertyName(key);
    // The existing direct-method fallback does not establish a key for a spread.
    if (member === undefined && prop.getParent() !== object) continue;
    // A literal prototype setter changes the prototype without defining an own property.
    if (
      member === '__proto__' &&
      prop.isKind(SyntaxKind.PropertyAssignment) &&
      !key.isKind(SyntaxKind.ComputedPropertyName)
    ) continue;
    if (member !== undefined) {
      if (seen.has(member)) continue;
      seen.add(member);
    }

    const init = prop.isKind(SyntaxKind.PropertyAssignment) ? prop.getInitializer() : undefined;
    const fn = prop.isKind(SyntaxKind.MethodDeclaration) ? prop : init && fnValue(init);
    if (fn) methods.push({ name: member ?? key.getText(), fn, line: startLine(key) });
  }
  return methods.reverse();
}

function parseVariable(
  facts: FileFacts,
  decl: import('ts-morph').VariableDeclaration,
  exported: boolean,
  names: ExpressNames,
  bindings: CallBindings,
): void {
  const nameNode = decl.getNameNode();
  const init = decl.getInitializer();
  if (!init) return;
  const value = unwrap(init);

  // const x = require('y'), const { a, b: c } = require('y'), const x = require('y').z
  const req = requireSource(value);
  if (req) {
    if (nameNode.isKind(SyntaxKind.Identifier)) {
      facts.imports.push({
        local: nameNode.getText(),
        source: req.source,
        imported: req.member ?? 'default',
        requireKind: req.member === undefined ? 'bare' : 'member',
      });
    } else if (nameNode.isKind(SyntaxKind.ObjectBindingPattern) && req.member === undefined) {
      for (const el of nameNode.getElements()) {
        const local = el.getNameNode().getText();
        const imported = el.getPropertyNameNode()?.getText() ?? local;
        facts.imports.push({ local, source: req.source, imported, requireKind: 'member' });
      }
    }
    return;
  }
  if (!nameNode.isKind(SyntaxKind.Identifier)) return;
  const name = nameNode.getText();
  const line = startLine(nameNode);

  const fn = fnValue(value);
  if (fn) {
    addFn(facts, name, fn, line, 'top-level', bindings);
    if (exported) facts.exports[name] = name;
    return;
  }
  if (value.isKind(SyntaxKind.CallExpression)) {
    const callee = unwrap(value.getExpression());
    if (isAxiosCreate(callee, bindings)) {
      facts.axiosInstances[name] = axiosBaseURL(value.getArguments()[0]);
      if (exported) facts.exports[name] = name;
      return;
    }
    const calleeText = callee.getText();
    // express() or require('express')() (exactly 'express', review F9)
    const calleeReq = requireSource(callee);
    const isRequireCall = calleeReq !== undefined && calleeReq.member === undefined;
    if (names.has(calleeText) || (isRequireCall && calleeReq.source === 'express')) {
      facts.apps.push({ name, line });
      if (exported) facts.exports[name] = name;
      return;
    }
    // const knex = require('knex')({...}): a call made directly on require('pkg') counts as an
    // import of that package (review F1). Only packages, not relative files: the value is the
    // RESULT of the call, so it must not look like the default export of a local file.
    if (isRequireCall && !calleeReq.source.startsWith('.') && nameNode.isKind(SyntaxKind.Identifier)) {
      facts.imports.push({ local: name, source: calleeReq.source, imported: 'default' });
      return;
    }
    // express.Router(), Router(), e.Router() (e = the express import) and require('express').Router()
    const dot = calleeText.lastIndexOf('.');
    const isExpressRouter =
      calleeText === 'Router' ||
      (dot !== -1 && calleeText.slice(dot + 1) === 'Router' && names.has(calleeText.slice(0, dot))) ||
      (calleeReq !== undefined && calleeReq.source === 'express' && calleeReq.member === 'Router');
    if (isExpressRouter) {
      facts.routers.push({ name, line });
      if (exported) facts.exports[name] = name;
    }
    return;
  }
  if (value.isKind(SyntaxKind.ObjectLiteralExpression)) {
    for (const method of serviceMethods(value)) {
      addFn(facts, `${name}.${method.name}`, method.fn, method.line, 'object-literal-method', bindings);
    }
    if (exported) facts.exports[name] = name;
  }
}

function isModuleExports(node: Node): boolean {
  const access = staticMemberAccess(node);
  return (
    access?.name === 'exports' &&
    !access.optional &&
    access.receiver.isKind(SyntaxKind.Identifier) &&
    access.receiver.getText() === 'module'
  );
}

function recordCommonJsMember(
  facts: FileFacts,
  name: string,
  value: Node | undefined,
  location: Node,
  bindings: CallBindings,
): void {
  const expr = value && unwrap(value);
  if (expr?.isKind(SyntaxKind.Identifier)) {
    facts.commonJsMembers[name] = expr.getText();
    return;
  }
  const fn = expr?.isKind(SyntaxKind.MethodDeclaration) ? expr : expr && fnValue(expr);
  if (!fn) {
    facts.commonJsMembers[name] = null;
    return;
  }
  const key = `exports.${name}`;
  addFn(facts, key, fn, startLine(location), 'commonjs-member', bindings);
  facts.commonJsMembers[name] = key;
}

function insideFunctionBody(node: ts.Node): boolean {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isFunctionLike(parent) && 'body' in parent && parent.body === child) return true;
  }
  return false;
}

function parseRouteChain(facts: FileFacts, expr: Node, line: number, bindings: CallBindings): void {
  const methods: { method: string; args: Node[] }[] = [];
  let call = expr;
  while (call.isKind(SyntaxKind.CallExpression)) {
    const callee = unwrap(call.getExpression());
    if (!callee.isKind(SyntaxKind.PropertyAccessExpression)) return;
    const method = callee.getName();
    const receiver = unwrap(callee.getExpression());
    const args = call.getArguments();
    if (method === 'route') {
      const first = args[0];
      if (!receiver.isKind(SyntaxKind.Identifier) || !first) return;
      const owner = receiver.getText();
      const path = pathPattern(first, false);
      for (const entry of methods.reverse()) {
        if (entry.args.length === 0) continue;
        facts.routes.push({ owner, method: entry.method, path, line, handlers: handlerFacts(entry.args, bindings) });
      }
      return;
    }
    if (!ROUTE_VERBS.has(method)) return;
    methods.push({ method: method.toUpperCase(), args });
    call = receiver;
  }
}

function parseExpressionStatement(
  facts: FileFacts,
  expr: Node,
  names: ExpressNames,
  bindings: CallBindings,
  commonJs: CommonJsExports,
  statementLine: number,
): void {
  if (expr.isKind(SyntaxKind.CallExpression)) {
    const callee = unwrap(expr.getExpression());
    if (!callee.isKind(SyntaxKind.PropertyAccessExpression)) return;
    const owner = unwrap(callee.getExpression());
    if (!owner.isKind(SyntaxKind.Identifier)) {
      if (ROUTE_VERBS.has(callee.getName())) parseRouteChain(facts, expr, statementLine, bindings);
      return;
    }
    const verb = callee.getName();
    const args = expr.getArguments();
    const line = startLine(expr);
    if (ROUTE_VERBS.has(verb) && args.length >= 2 && args[0]) {
      facts.routes.push({
        owner: owner.getText(),
        method: verb.toUpperCase(),
        path: pathPattern(args[0], false),
        line,
        handlers: handlerFacts(args.slice(1), bindings),
      });
    } else if (verb === 'use' && args.length >= 1) {
      parseMount(facts, owner.getText(), args, line, names);
    }
    return;
  }
  if (expr.isKind(SyntaxKind.BinaryExpression) && expr.getOperatorToken().getKind() === SyntaxKind.EqualsToken) {
    const left = unwrap(expr.getLeft());
    const right = unwrap(expr.getRight());
    const rightIsExportsAlias = right.isKind(SyntaxKind.Identifier) && right.getText() === 'exports';
    if (left.isKind(SyntaxKind.Identifier) && left.getText() === 'exports') {
      if (!rightIsExportsAlias) commonJs.exportsAliasActive = isModuleExports(right);
      return;
    }
    if (isModuleExports(left)) {
      if (isModuleExports(right) || (commonJs.exportsAliasActive && rightIsExportsAlias)) return;
      // Replacing module.exports detaches the alias if it was pointing at the previous object.
      commonJs.exportsAliasActive = false;
      delete facts.commonJsDefault;
      for (const name of Object.keys(facts.commonJsMembers)) delete facts.commonJsMembers[name];

      // module.exports = require('knex')({...}): a call made directly on require('pkg') counts as an
      // import of that package, so db.unknown can see it. Same rule as the variable form (review F1).
      const rightCall = right.isKind(SyntaxKind.CallExpression) ? requireSource(unwrap(right.getExpression())) : undefined;
      if (rightCall && rightCall.member === undefined && !rightCall.source.startsWith('.')) {
        facts.imports.push({ local: 'module.exports', source: rightCall.source, imported: 'default' });
      } else if (right.isKind(SyntaxKind.Identifier)) {
        facts.commonJsDefault = right.getText();
      } else if (right.isKind(SyntaxKind.ObjectLiteralExpression)) {
        for (const prop of right.getProperties()) {
          if (prop.isKind(SyntaxKind.SpreadAssignment)) continue;
          const key = prop.getNameNode();
          const name = staticPropertyName(key);
          if (name === undefined) continue;
          let value: Node | undefined = prop;
          if (prop.isKind(SyntaxKind.PropertyAssignment)) value = prop.getInitializer();
          else if (prop.isKind(SyntaxKind.ShorthandPropertyAssignment)) value = key;
          recordCommonJsMember(facts, name, value, key, bindings);
        }
      }
      return;
    }
    const access = staticMemberAccess(left);
    if (access && !access.optional) {
      const { receiver, name } = access;
      const isActiveAlias =
        commonJs.exportsAliasActive && receiver.isKind(SyntaxKind.Identifier) && receiver.getText() === 'exports';
      if (!isActiveAlias && !isModuleExports(receiver)) return;
      recordCommonJsMember(facts, name, right, left, bindings);
    }
  }
}

function parseMount(facts: FileFacts, owner: string, args: Node[], line: number, names: ExpressNames): void {
  const last = args[args.length - 1];
  if (!last) return;
  const target = mountTarget(last, names);
  if (!target) return;
  const first = args[0];
  if (!first) return;
  let prefix: string | null = '';
  if (args.length >= 2) {
    const f = unwrap(first);
    const looksLikePath =
      stringValue(f) !== undefined ||
      f.isKind(SyntaxKind.TemplateExpression) ||
      f.isKind(SyntaxKind.BinaryExpression) ||
      f.isKind(SyntaxKind.Identifier) ||
      f.isKind(SyntaxKind.PropertyAccessExpression);
    if (looksLikePath) prefix = pathPattern(f, false);
  } else if (target.kind === 'call') {
    return; // app.use(cors()): middleware, not a mount
  }
  facts.mounts.push({ owner, prefix, target, line });
}
