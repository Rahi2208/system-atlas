// M4.3a tests-first: security rules 1 and 4 on the SOURCE (a grep of `packages/web/src`) and the ESLint rule of rule 1.
// (Rule 1 on the BUNDLE, rule 2 on the built index.html, the budget and the fonts are in `build.test.ts`; rules 3, 4 and 5 in the browser are in `test/e2e/`.)
// Every grep test first demands that the source tree EXISTS (the spec's file list), so none of them can pass on an empty tree.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { REPO, WEB } from './helpers.ts';

const SRC = join(WEB, 'src');

/** the files of the spec's "M4.3a: files" list (relative to packages/web) */
const EXPECTED_FILES = [
  'index.html',
  'vite.config.ts',
  'src/main.tsx',
  'src/app.tsx',
  'src/fonts.ts',
  ...['client', 'token', 'sse', 'schema'].map((n) => `src/api/${n}.ts`),
  ...['store', 'jobs'].map((n) => `src/state/${n}.ts`),
  ...['TopBar', 'NetBar', 'Jobs', 'FindingList', 'FindingItem', 'Evidence', 'Empty', 'ErrorBox', 'Toast'].map((n) => `src/ui/${n}.tsx`),
  'src/i18n/index.ts',
  'src/i18n/id.json',
  'src/i18n/en.json',
  'src/i18n/es.json',
  ...['tokens', 'base', 'components'].map((n) => `src/styles/${n}.css`),
];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
const rel = (p: string): string => relative(WEB, p).split(sep).join('/');
const sourceFiles = (): string[] => walk(SRC).filter((p) => /\.(ts|tsx|css|json)$/.test(p));

/** remove // and block comments, keep strings (so `'http://x'` and `"//"` are not mistaken for comments) */
function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let str: string | null = null;
  while (i < code.length) {
    const c = code[i]!;
    const n = code[i + 1];
    if (str) {
      out += c;
      if (c === '\\') {
        out += code[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (c === str) str = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      str = c;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
const code = (p: string): string => (/\.(ts|tsx)$/.test(p) ? stripComments(readFileSync(p, 'utf8')) : readFileSync(p, 'utf8'));

describe('the source tree of the spec exists (so the greps below are not empty)', () => {
  it('M4.3a files: every file of the spec list is there', () => {
    const missing = EXPECTED_FILES.filter((f) => !existsSync(join(WEB, ...f.split('/'))));
    expect(missing, 'missing files of "M4.3a: files"').toEqual([]);
  });
});

describe('rule 1: React text nodes only (grep of packages/web/src, comments removed)', () => {
  const FORBIDDEN: [string, RegExp][] = [
    ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
    ['innerHTML', /innerHTML/],
    ['outerHTML', /outerHTML/],
    ['insertAdjacentHTML', /insertAdjacentHTML/],
    ['insertAdjacentElement/Text from data is not needed either', /insertAdjacent(Element|Text)/],
    ['document.write', /document\s*\.\s*write(ln)?\b/],
    ['eval(', /(^|[^.\w])eval\s*\(/],
    ['new Function', /new\s+Function\b/],
    ['srcdoc', /srcdoc/i],
    ['createContextualFragment', /createContextualFragment/],
    ['DOMParser', /DOMParser/],
    ['a javascript:/data:/vbscript: URL in a string', /['"`]\s*(javascript|data|vbscript):/i],
    ['href/src/action/formAction/srcSet/xlinkHref/poster built from an expression', /\b(href|src|action|formAction|srcSet|xlinkHref|poster)\s*=\s*\{/],
    ['setTimeout/setInterval with a string', /\bset(Timeout|Interval)\s*\(\s*['"`]/],
    ['document.cookie', /document\s*\.\s*cookie/],
    ['EventSource (Q6: fetch streaming only)', /\bEventSource\b/],
    ['XMLHttpRequest', /XMLHttpRequest/],
    ['WebSocket', /WebSocket/],
    ['sendBeacon', /sendBeacon/],
    ['window.open', /window\s*\.\s*open\b/],
    ['postMessage', /postMessage/],
    ['importScripts', /importScripts/],
  ];

  it('E-rule1 the source has none of the forbidden APIs, in any .ts/.tsx file', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length, 'there is source to scan').toBeGreaterThanOrEqual(EXPECTED_FILES.filter((f) => /\.tsx?$/.test(f) && f.startsWith('src/')).length);
    const hits: string[] = [];
    for (const p of files) for (const [name, re] of FORBIDDEN) if (re.test(code(p))) hits.push(`${rel(p)}: ${name}`);
    expect(hits).toEqual([]);
  });

  it('E-rule1 there is no `console.*` call in the source (no console spam, nothing can print the token)', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    expect(files.filter((p) => /\bconsole\s*\./.test(code(p))).map(rel)).toEqual([]);
  });

  it('E-rule1 nobody switches the rule off: no `eslint-disable` and no `@ts-nocheck` in the source', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    expect(files.filter((p) => /eslint-(disable|enable)|@ts-nocheck/.test(readFileSync(p, 'utf8'))).map(rel)).toEqual([]);
  });

  it('rule 3 no address outside this origin in the source: the only `http(s)://` text allowed is an XML namespace of w3.org; CSS has no remote `url()` or @import; index.html has none', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(25);
    const hits: string[] = [];
    for (const p of files) {
      if (/\.json$/.test(p)) continue;
      const text = /\.css$/.test(p) ? readFileSync(p, 'utf8') : code(p);
      for (const m of text.matchAll(/https?:\/\/[^\s'"`)]+/g)) if (!/^https?:\/\/www\.w3\.org\//.test(m[0])) hits.push(`${rel(p)}: ${m[0].slice(0, 60)}`);
      if (/\.css$/.test(p) && /@import|url\(\s*['"]?\/\//.test(text)) hits.push(`${rel(p)}: @import or a protocol-relative url()`);
    }
    expect(hits).toEqual([]);
    const html = join(WEB, 'index.html');
    expect(existsSync(html), 'index.html exists').toBe(true);
    expect(readFileSync(html, 'utf8')).not.toMatch(/https?:\/\/(?!www\.w3\.org)|="\/\//);
  });
});

describe('rule 4: where the token may live (grep)', () => {
  it('rule 4 `Authorization` is only ever written in src/api/, `sessionStorage` only in the token/start-up code, `document.cookie` nowhere', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    const auth = files.filter((p) => /Authorization/i.test(code(p))).map(rel);
    expect(auth.filter((f) => !f.startsWith('src/api/'))).toEqual([]);
    expect(auth.length, 'the client does send the header').toBeGreaterThan(0);
    const session = files.filter((p) => /sessionStorage/.test(code(p))).map(rel);
    for (const f of session) expect(['src/main.tsx', 'src/app.tsx', 'src/api/token.ts', 'src/state/store.ts'], f).toContain(f);
  });

  it('rule 4 `localStorage` never touches the token (no line with both), and is not used for anything but the language and the theme choice', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const p of files) {
      const lines = code(p).split('\n').filter((l) => /localStorage/.test(l));
      for (const l of lines) expect(l, `${rel(p)}: ${l}`).not.toMatch(/token/i);
    }
    const using = files.filter((p) => /localStorage/.test(code(p))).map(rel);
    for (const f of using) expect(f, 'localStorage outside i18n/theme code').toMatch(/^src\/(i18n\/|ui\/|app\.tsx|main\.tsx|theme)/);
  });

  it('rule 4 / spec contract: `fetch(` is only called inside src/api/ (one place decides headers and credentials)', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    const direct = files.filter((p) => /(^|[^.\w])fetch\s*\(/.test(code(p)) && !rel(p).startsWith('src/api/')).map(rel);
    expect(direct).toEqual([]);
  });

  it('rule 4 nothing in the source puts `location.hash` / `location.href` / `location.search` into a request, a title or a log: the only reader is the token code', () => {
    const files = sourceFiles().filter((p) => /\.(ts|tsx)$/.test(p));
    expect(files.length).toBeGreaterThanOrEqual(15);
    const users = files.filter((p) => /location\s*\.\s*(hash|href|search)|\bloc\.(hash|href)/.test(code(p))).map(rel);
    expect(users.filter((f) => f !== 'src/api/token.ts')).toEqual([]);
  });
});

describe('rule 1: the ESLint rule (root eslint.config.js), run for real on probe code placed under packages/web/src', () => {
  const eslint = new ESLint({ cwd: REPO });
  const PROBE = join(REPO, 'packages', 'web', 'src', '__probe__.tsx');
  const RULES = new Set(['no-restricted-syntax', 'no-restricted-properties', 'no-restricted-globals', 'no-eval', 'no-new-func', 'no-implied-eval']);
  async function errorsOf(text: string, file = PROBE): Promise<string[]> {
    const [r] = await eslint.lintText(text, { filePath: file });
    const fatal = (r?.messages ?? []).find((m) => m.fatal);
    if (fatal) throw new Error(`the probe did not parse: ${fatal.message}`);
    return (r?.messages ?? []).filter((m) => m.severity === 2 && RULES.has(m.ruleId ?? '')).map((m) => m.ruleId ?? '');
  }

  const bad: [string, string][] = [
    ['dangerouslySetInnerHTML', 'export const A = (p: { x: string }) => <div dangerouslySetInnerHTML={{ __html: p.x }} />;'],
    ['innerHTML assignment', 'export function f(el: HTMLElement, x: string): void { el.innerHTML = x; }'],
    ['innerHTML read', 'export const f = (el: HTMLElement): string => el.innerHTML;'],
    ['innerHTML with brackets', "export function f(el: HTMLElement, x: string): void { el['innerHTML'] = x; }"],
    ['outerHTML', 'export function f(el: HTMLElement, x: string): void { el.outerHTML = x; }'],
    ['insertAdjacentHTML', "export function f(el: HTMLElement, x: string): void { el.insertAdjacentHTML('beforeend', x); }"],
    ['document.write', 'export function f(x: string): void { document.write(x); }'],
    ['eval', 'export const f = (x: string): unknown => eval(x);'],
    ['new Function', 'export const f = (x: string): unknown => new Function(x);'],
    ['srcDoc prop', 'export const A = (p: { x: string }) => <iframe srcDoc={p.x} />;'],
    ['srcdoc attribute', 'export const A = () => <iframe srcdoc="<b>x</b>" />;'],
    ['a javascript: url', "export const u = 'javascript:alert(1)';"],
    ['a javascript: template', 'export const u = (x: string): string => `javascript:${x}`;'],
    ['a data: url', "export const u = 'data:text/html,<b>x</b>';"],
    ['href from data', 'export const A = (p: { x: string }) => <a href={p.x}>t</a>;'],
  ];
  for (const [name, text] of bad) {
    it(`E-rule1 lint ERROR for: ${name}`, async () => {
      const ids = await errorsOf(text);
      expect(ids.length, `${name} must be an error of one of ${[...RULES].join(', ')}`).toBeGreaterThan(0);
    });
  }

  it('E-rule1 the same code in a plain .ts file under src is an error too (the rule is not only for .tsx)', async () => {
    expect((await errorsOf('export function f(el: HTMLElement, x: string): void { el.innerHTML = x; }', join(REPO, 'packages', 'web', 'src', '__probe__.ts'))).length).toBeGreaterThan(0);
  });

  it('E-rule1 safe code is not flagged: text nodes, a title prop, textContent, an href that is a fixed string', async () => {
    const ok = [
      'export const A = (p: { x: string }) => <p title={p.x}>{p.x}</p>;',
      "export function f(el: HTMLElement, x: string): void { el.textContent = x; }",
      "export const A = () => <a href=\"#main\">skip</a>;",
      "export const A = (p: { n: number }) => <ul>{[1, 2].map((i) => <li key={i}>{p.n}</li>)}</ul>;",
    ];
    for (const t of ok) expect(await errorsOf(t), t).toEqual([]);
  });
});
