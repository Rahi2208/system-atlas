/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.3b tests-first: security rules 7 and 8 on the SOURCE, the lint scope, and D-M3 "no new dependency".
// (Rule 9, the hostile graph in a real browser, and the CSP event are in `test/e2e/map.hostile.e2e.test.ts`; the model/layout side of rule 7 is in `map-model` and `map-layout`.)
// The M4.3a greps in `security.test.ts` already walk the WHOLE of `packages/web/src`, so the new map files are inside them as soon as they exist; this file proves
// the files exist (so the greps are not empty), that ESLint's rule 1 really applies to them, and adds the rules that are new in 3b.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { REPO, WEB } from './helpers.ts';

const MAP_FILES = ['model', 'layout', 'viewport', 'nav'].map((n) => `src/map/${n}.ts`);
const UI_FILES = ['AtlasMap', 'MapNode', 'MapEdges', 'MapControls', 'FlowPicker', 'NodePanel', 'Legend'].map((n) => `src/ui/${n}.tsx`);
const ALL = [...MAP_FILES, ...UI_FILES];
const src = (rel: string): string => readFileSync(join(WEB, ...rel.split('/')), 'utf8');
const strip = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

describe('the files of the M4.3b spec exist (so every grep below has something to read)', () => {
  it('M4.3b files: src/map/{model,layout,viewport,nav}.ts, the seven ui components and src/styles/map.css', () => {
    const missing = [...ALL, 'src/styles/map.css'].filter((f) => !existsSync(join(WEB, ...f.split('/'))));
    expect(missing).toEqual([]);
  });

  it('src/map has no React and no DOM: the four modules are pure (no import of react, no `document`, `window`, `navigator`, `localStorage`)', () => {
    for (const f of MAP_FILES) {
      const code = strip(src(f));
      expect(code, f).not.toMatch(/from\s+['"]react|require\(\s*['"]react|\bdocument\b|\bwindow\b|\bnavigator\b|\blocalStorage\b|\bsessionStorage\b|\bResizeObserver\b|\bfetch\s*\(/);
    }
    expect(readdirSync(join(WEB, 'src', 'map')).filter((n) => /\.(tsx|jsx)$/.test(n))).toEqual([]);
  });
});

describe('rule 8: the map is inside the lint scope of rule 1', () => {
  const eslint = new ESLint({ cwd: REPO });
  const lintText = async (rel: string, code: string): Promise<string[]> => {
    const r = await eslint.lintText(code, { filePath: join(WEB, ...rel.split('/')) });
    return r.flatMap((x) => x.messages.filter((m) => m.severity === 2).map((m) => `${m.ruleId}: ${m.message}`));
  };

  it('rule 8 ESLint applies the restricted-syntax rule to every new file (config resolved per file)', async () => {
    for (const f of ALL) {
      const cfg: any = await eslint.calculateConfigForFile(join(WEB, ...f.split('/')));
      expect(cfg, f).toBeTruthy();
      expect(JSON.stringify(cfg.rules['no-restricted-syntax']?.[0]), f).toBe('2');
      expect(cfg.rules['no-eval']?.[0], f).toBe(2);
    }
  });

  it('rule 8 and rule 1: innerHTML, outerHTML, dangerouslySetInnerHTML, a javascript: URL, an href built from data are lint ERRORS in src/map and in the new ui files', async () => {
    const bad: [string, string][] = [
      ['src/map/model.ts', 'export const f = (e: HTMLElement, s: string) => { e.innerHTML = s; };'],
      ['src/map/layout.ts', "export const f = (e: HTMLElement, s: string) => { e['outerHTML'] = s; };"],
      ['src/map/nav.ts', "export const u = 'javascript:alert(1)';"],
      ['src/ui/AtlasMap.tsx', 'export const A = (p: { h: string }) => <div dangerouslySetInnerHTML={{ __html: p.h }} />;'],
      ['src/ui/MapNode.tsx', 'export const A = (p: { u: string }) => <a href={p.u}>x</a>;'],
      ['src/ui/MapEdges.tsx', 'export const A = (p: { u: string }) => <iframe srcDoc={p.u} />;'],
      ['src/ui/NodePanel.tsx', 'export const f = (s: string) => eval(s);'],
    ];
    for (const [f, code] of bad) expect((await lintText(f, code)).length, `${f} must be rejected`).toBeGreaterThan(0);
  });
});

describe('rule 7 / rule 8 on the source of the map and its components (comments removed)', () => {
  // a missing file throws (ENOENT) so these greps can never pass on an empty tree
  const codes = (): [string, string][] => ALL.map((f) => [f, strip(src(f))]);

  it('rule 7 no DOM lookup by selector or id: no querySelector(All), getElementById, getElementsBy..., CSS.escape, document.all', () => {
    expect(codes().length).toBe(ALL.length);
    const hits: string[] = [];
    for (const [f, c] of codes()) if (/querySelector(All)?\b|getElementById|getElementsBy(Class|Tag|Name)|document\s*\.\s*all\b|CSS\s*\.\s*escape/.test(c)) hits.push(f);
    expect(hits).toEqual([]);
  });

  it('rule 7 a node id is never a DOM id or an id reference: no `id={...}`, `htmlFor={...}`, `aria-controls|labelledby|describedby|owns|activedescendant={...}`, `<use href>`, no `url(#` with a template or a variable', () => {
    const hits: string[] = [];
    for (const [f, c] of codes()) {
      if (!f.endsWith('.tsx')) continue;
      if (/\bid\s*=\s*\{/.test(c)) hits.push(`${f}: id={}`);
      if (/\bhtmlFor\s*=\s*\{/.test(c)) hits.push(`${f}: htmlFor={}`);
      if (/aria-(controls|labelledby|describedby|owns|activedescendant|details|errormessage|flowto)\s*=\s*\{/.test(c)) hits.push(`${f}: aria id reference`);
      if (/<use\b/.test(c)) hits.push(`${f}: <use>`);
      if (/url\(\s*#\s*(\$\{|["'`]\s*\+)/.test(c) || /url\(#["'`]\s*\+/.test(c)) hits.push(`${f}: url(#...) built from a value`);
      if (/\bid\s*=\s*["'][^"']*\$\{/.test(c)) hits.push(`${f}: id with a template`);
      if (/\.setAttribute\s*\(\s*['"`](id|style|href|src|d|class)/.test(c)) hits.push(`${f}: setAttribute`);
    }
    expect(hits).toEqual([]);
  });

  it('rule 8 no foreignObject, no <image>, no <img>, no <a href>, no <iframe>/<object>/<embed>/<script>, no `style="..."` string, no style from a variable or a template, no cssText', () => {
    const hits: string[] = [];
    for (const [f, c] of codes()) {
      if (/foreignObject/i.test(c)) hits.push(`${f}: foreignObject`);
      if (/<image\b|<img\b|<iframe\b|<object\b|<embed\b|<script\b|<a\s[^>]*href/i.test(c)) hits.push(`${f}: a tag that loads or links`);
      if (/\bstyle\s*=\s*["']/.test(c)) hits.push(`${f}: style="string"`);
      if (/\bstyle\s*=\s*\{(?!\s*\{)/.test(c)) hits.push(`${f}: style={variable}`);
      if (/\bstyle\s*=\s*\{\{[^}]*`/.test(c)) hits.push(`${f}: style with a template string`);
      if (/cssText|\.style\s*\.\s*setProperty|insertRule|adoptedStyleSheets|createElement\(\s*['"`]style/.test(c)) hits.push(`${f}: runtime CSS`);
      if (/xlink:href|xlinkHref/.test(c)) hits.push(`${f}: xlink:href`);
    }
    expect(hits).toEqual([]);
  });

  it('rule 7 marker ids are constants: every <marker> has a literal `id="..."` made of letters, digits and dashes, and `markerEnd`/`markerStart`/`url(#...)` only use such literals', () => {
    const markers: string[] = [];
    const uses: string[] = [];
    for (const [, c] of codes()) {
      for (const m of c.matchAll(/<marker\b[^>]*?\bid\s*=\s*"([^"]*)"/g)) markers.push(m[1]!);
      for (const m of c.matchAll(/url\(#([^)]*)\)/g)) uses.push(m[1]!);
      expect(/<marker\b(?![^>]*\bid\s*=\s*")/.test(c), 'a <marker> without a literal id').toBe(false);
    }
    expect(markers.length, 'the map draws arrowheads from markers').toBeGreaterThan(0);
    for (const m of markers) expect(m).toMatch(/^[A-Za-z][A-Za-z0-9-]*$/);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(markers, `url(#${u}) points at a literal marker id`).toContain(u);
  });

  it('rule 7 `d` of an SVG path is set from the layout numbers: the components never build a `d` from a template or a string concatenation of data', () => {
    for (const [f, c] of codes()) {
      if (!f.endsWith('.tsx')) continue;
      expect(/\bd\s*=\s*\{\s*`/.test(c), `${f}: d={\`...\`}`).toBe(false);
      expect(/\bd\s*=\s*\{[^}]*\+\s*(title|label|id|name|file)/i.test(c), `${f}: d built from text`).toBe(false);
    }
  });

  it('rule 7 / E152 text of the graph is shown through Safe (or mark() for attributes) in every component that prints a title, a file, a flow name or a label', () => {
    for (const f of ['src/ui/MapNode.tsx', 'src/ui/NodePanel.tsx', 'src/ui/FlowPicker.tsx']) {
      const c = strip(src(f));
      expect(/\bSafe\b|\bmark\b/.test(c), `${f} uses Safe/mark`).toBe(true);
    }
  });

  it('rule 8 the map CSS has no remote url(), no @import, no `expression(`, and no `behavior:`', () => {
    const css = readFileSync(join(WEB, 'src', 'styles', 'map.css'), 'utf8');
    expect(css).not.toMatch(/@import|url\(\s*['"]?(https?:|\/\/)|expression\(|behavior\s*:/i);
    expect(css.length).toBeGreaterThan(200);
  });
});

describe('D-M3 / exit criterion 1: no new dependency, schema unchanged', () => {
  it('D-M3 A packages/web/package.json has exactly the M4.3a dependencies: no d3-*, no panzoom, no react-flow, nothing new', () => {
    const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8'));
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@system-atlas/schema']);
    expect(Object.keys(pkg.devDependencies).sort()).toEqual(
      ['@fontsource/red-hat-display', '@fontsource/red-hat-mono', '@fontsource/red-hat-text', '@types/react', '@types/react-dom', '@vitejs/plugin-react', 'playwright-core', 'react', 'react-dom', 'vite'].sort(),
    );
    expect(Object.keys(pkg.optionalDependencies ?? {})).toEqual([]);
    expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([]);
  });

  it('exit 1 packages/schema is unchanged since the spec was locked (851bff4..6cc41dd, the M4.3b review head; M4.4 changes the schema on purpose, A-M4.4-3) and so are the auth and SSE code of the server (the API does not change)', () => {
    try {
      execFileSync('git', ['cat-file', '-e', '851bff4^{commit}'], { cwd: REPO, stdio: 'ignore' });
      execFileSync('git', ['cat-file', '-e', '6cc41dd^{commit}'], { cwd: REPO, stdio: 'ignore' });
    } catch {
      return; // a clone without that commit (shallow CI checkout): the reviewer checks the diff instead
    }
    const changed = execFileSync('git', ['diff', '--name-only', '851bff4', '6cc41dd', '--', 'packages/schema', 'packages/server/src/sse.ts', 'packages/server/src/auth.ts'], { cwd: REPO, encoding: 'utf8' }).trim();
    expect(changed).toBe('');
  });
});
