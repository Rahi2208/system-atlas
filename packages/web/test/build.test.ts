// M4.3a tests-first: exit criteria 4 and (with security.test.ts) 3: the REAL production build (`vite build`, own temp outDir, so it never
// races with `pnpm build`): the bundle budget, no inline script/style in index.html (rule 2), fonts in dist (offline, B12), rule 1 on the
// BUNDLE, and that the built folder fits the static handler of the server (type table, 200 files, 4 MB).
// Pinned readings (03-tests.md F36..F39): React + ReactDOM live in a chunk called `vendor-<hash>.js` (React's own production code legitimately
// contains `dangerouslySetInnerHTML`, `innerHTML` and `javascript:`: only THAT chunk may); no `.woff` (fontsource css lists woff next to woff2,
// the server's table has no `woff`), no source maps in dist.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { WEB } from './helpers.ts';
import { viteBuild } from './vite-build.ts';

const BUDGET = 250 * 1024; // spec: JS <= 250 KB gzip
const TYPES = new Set(['html', 'js', 'css', 'woff2', 'svg', 'json', 'ico']); // the server's fixed table (D-W3)
let outDir = '';
let work = '';
let buildLog = '';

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
const files = (): string[] => walk(outDir).map((p) => relative(outDir, p).split(sep).join('/'));
const text = (rel: string): string => readFileSync(join(outDir, ...rel.split('/')), 'utf8');
const js = (): string[] => files().filter((f) => f.endsWith('.js'));
const isVendor = (f: string): boolean => /(^|\/)vendor-[^/]+\.js$/.test(f);

let built: Promise<void> | undefined;
/** the build runs once; a failure is reported by EVERY test (so a missing file shows as red tests, not as skipped ones) */
function build(): Promise<void> {
  built ??= (async () => {
    for (const need of ['index.html', 'src/main.tsx']) {
      if (!existsSync(join(WEB, ...need.split('/')))) throw new Error(`not implemented: packages/web/${need} is missing (the input of the production build)`);
    }
    work = await mkdtemp(join(tmpdir(), 'atlas-web-build-'));
    outDir = join(work, 'dist');
    buildLog = await viteBuild(outDir);
  })();
  return built;
}
beforeEach(async () => {
  await build();
}, 170_000);
afterAll(async () => {
  if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
});

describe('the production build', () => {
  it('happy-path: `vite build` succeeds and gives index.html, at least one JS chunk and one CSS file under /assets/, and no build warning about a missing file', () => {
    const f = files();
    expect(f).toContain('index.html');
    expect(f.some((x) => /^assets\/.+\.js$/.test(x))).toBe(true);
    expect(f.some((x) => /^assets\/.+\.css$/.test(x))).toBe(true);
    expect(buildLog).not.toMatch(/error|could not resolve|unresolved/i);
  });

  it('D-W3 the built folder fits the static handler: only the fixed type table, at most 200 files, each at most 4 MB, no dotfile, no source map, no `.woff`', () => {
    const f = files();
    expect(f.length).toBeLessThanOrEqual(200);
    for (const x of f) {
      const ext = x.split('.').pop() ?? '';
      expect(TYPES.has(ext), `${x}: type "${ext}" is not served by the static handler`).toBe(true);
      expect(x.split('/').some((seg) => seg.startsWith('.')), `${x} is a dotfile`).toBe(false);
      expect(statSync(join(outDir, ...x.split('/'))).size, x).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(f.filter((x) => x.endsWith('.map'))).toEqual([]);
  });

  it('D-W3 every hashed asset sits under /assets/ with a hash in its name (so the immutable cache is safe), and index.html is the only top-level page', () => {
    for (const x of files().filter((n) => n.startsWith('assets/'))) expect(x, x).toMatch(/-[A-Za-z0-9_-]{6,}\.(js|css|woff2|svg|json|ico)$/);
    expect(files().filter((x) => !x.startsWith('assets/') && x.endsWith('.html'))).toEqual(['index.html']);
  });
});

describe('exit criterion 4: the bundle budget', () => {
  it('exit-4 all JavaScript together is at most 250 KB gzip (the sizes are in the message)', () => {
    const sizes = js().map((f) => [f, gzipSync(readFileSync(join(outDir, ...f.split('/'))), { level: 9 }).length] as const);
    const total = sizes.reduce((n, [, s]) => n + s, 0);
    expect(sizes.length).toBeGreaterThan(0);
    expect(total, `gzip bytes per file: ${JSON.stringify(sizes)}`).toBeLessThanOrEqual(BUDGET);
  });
});

describe('rule 2: nothing inline in the built index.html (the CSP has no unsafe-inline)', () => {
  it('rule 2 every <script> has a src and an empty body; there is no <style>, no style="", no on...= handler, no javascript: URL, no <base>, no <form>', () => {
    const html = text('index.html');
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
    expect(scripts.length, 'there is a module script').toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs, 'script src').toMatch(/\bsrc\s*=\s*["']\/assets\/[^"']+\.js["']/);
      expect(body!.trim(), 'inline script body').toBe('');
    }
    expect(/<script\b[^>]*\/>/i.test(html)).toBe(false);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    expect(html).not.toMatch(/<base\b/i);
    expect(html).not.toMatch(/<form\b/i);
    expect(html).not.toMatch(/<iframe\b|<object\b|<embed\b/i);
  });

  it('rule 2 every reference in index.html is a root-absolute path into /assets/ (or the page itself): no other origin, no protocol-relative, no data: URL; every referenced file exists', () => {
    const html = text('index.html');
    const refs = [...html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(1);
    for (const r of refs) {
      expect(r, r).not.toMatch(/^(https?:)?\/\//i);
      expect(r, r).not.toMatch(/^(data|javascript|blob):/i);
      if (r.startsWith('/assets/')) expect(files(), `${r} is referenced but missing`).toContain(r.slice(1));
      else expect(r, `an unexpected reference ${r}`).toMatch(/^\/(favicon\.(svg|ico))?$|^#/);
    }
  });

  it('E117/E118 the page is a real document for a phone: lang, charset, a viewport meta, a title, a #root', () => {
    const html = text('index.html');
    expect(html).toMatch(/<!doctype html>/i);
    expect(html).toMatch(/<html[^>]*\slang=/i);
    expect(html).toMatch(/<meta[^>]*charset=/i);
    expect(html).toMatch(/<meta[^>]*name=["']viewport["'][^>]*width=device-width/i);
    expect(html).toMatch(/<title>[^<]+<\/title>/i);
    expect(html).toMatch(/id=["']root["']/);
  });

  it('rule 2 the CSS has no inline `url(data:)` font, no remote url, no @import of another origin; the JS has no `new Worker`/`importScripts` of a blob (nothing the CSP would block)', () => {
    for (const f of files().filter((x) => x.endsWith('.css'))) {
      const css = text(f);
      expect(css, f).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
      expect(css, f).not.toMatch(/@import\s+(url\()?\s*["']?(https?:)?\/\//i);
      expect(css, f).not.toMatch(/url\(\s*["']?data:[^)]*font/i);
    }
    for (const f of js()) expect(text(f), f).not.toMatch(/importScripts|new\s+Worker\s*\(/);
  });
});

describe('B12: fonts are bundled (offline)', () => {
  it('B12 dist has woff2 files for Red Hat Display, Red Hat Text and Red Hat Mono, and the CSS points at them with relative or /assets/ urls', () => {
    const woff = files().filter((x) => x.endsWith('.woff2'));
    for (const fam of ['red-hat-display', 'red-hat-text', 'red-hat-mono']) expect(woff.some((x) => x.includes(fam)), `a ${fam} woff2 in dist (got ${JSON.stringify(woff)})`).toBe(true);
    const css = files().filter((x) => x.endsWith('.css')).map(text).join('\n');
    expect(css).toMatch(/@font-face/);
    expect(css).toMatch(/Red Hat Display/);
    expect(css).toMatch(/Red Hat Text/);
    expect(css).toMatch(/Red Hat Mono/);
    for (const w of woff) expect(css, `${w} is used by the CSS`).toContain(w.split('/').pop()!);
    expect(css).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
});

describe('rule 1: the BUNDLE has none of the forbidden APIs (React\'s own chunk excepted)', () => {
  // these strings are not in React 19's production code (checked in node_modules): none of them may be in ANY chunk
  const EVERYWHERE: [string, RegExp][] = [
    ['outerHTML', /outerHTML/],
    ['insertAdjacentHTML', /insertAdjacentHTML/],
    ['document.write', /document\s*\.\s*write(ln)?\b/],
    ['eval(', /(^|[^.\w$])eval\s*\(/],
    ['new Function', /new\s+Function\b/],
    ['srcdoc', /srcdoc/],
    ['importScripts', /importScripts/],
    ['EventSource', /EventSource/],
    ['XMLHttpRequest', /XMLHttpRequest/],
    ['WebSocket', /WebSocket/],
    ['sendBeacon', /sendBeacon/],
  ];
  // React DOM does contain these (it implements `dangerouslySetInnerHTML` for others): only the vendor chunk may
  const APP_ONLY: [string, RegExp][] = [
    ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
    ['innerHTML', /innerHTML/],
    ['javascript: url', /javascript:/i],
    ['a data:text/html url', /data:text\/html/i],
  ];

  it('E-rule1 the bundle has a `vendor-<hash>.js` chunk with React in it, and an app chunk that is not the vendor chunk', () => {
    const v = js().filter(isVendor);
    expect(v, 'chunk named vendor-<hash>.js (spec gap F41)').toHaveLength(1);
    expect(text(v[0]!)).toMatch(/react\.dev\/errors|react\.transitional\.element/);
    expect(js().filter((f) => !isVendor(f)).length).toBeGreaterThan(0);
  });

  it('E-rule1 no chunk contains outerHTML, insertAdjacentHTML, document.write, eval(, new Function, srcdoc, importScripts, EventSource, XMLHttpRequest, WebSocket or sendBeacon', () => {
    expect(js().length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const f of js()) for (const [name, re] of EVERYWHERE) if (re.test(text(f))) hits.push(`${f}: ${name}`);
    expect(hits).toEqual([]);
  });

  it('E-rule1 the APP chunks (everything except vendor) have no dangerouslySetInnerHTML, innerHTML, javascript: or data:text/html', () => {
    const app = js().filter((f) => !isVendor(f));
    expect(app.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const f of app) for (const [name, re] of APP_ONLY) if (re.test(text(f))) hits.push(`${f}: ${name}`);
    expect(hits).toEqual([]);
  });

  it('rule 3 the only absolute addresses inside the JS are XML namespaces of w3.org, the React error decoder text and the JSON-schema ids inside zod (nothing that could be a request)', () => {
    const hits: string[] = [];
    for (const f of js()) for (const m of text(f).matchAll(/https?:\/\/[A-Za-z0-9.-]+/g)) if (!/^https?:\/\/(www\.w3\.org|react\.dev|json-schema\.org)$/.test(m[0])) hits.push(`${f}: ${m[0]}`);
    expect([...new Set(hits)]).toEqual([]);
  });

  it('rule 4 the bundle holds no token, no storage key of a token and nothing that reads a cookie', () => {
    for (const f of js()) {
      expect(text(f), f).not.toMatch(/document\.cookie/);
      expect(text(f), f).not.toMatch(/localStorage\.(set|get)Item\([^)]*token/i);
    }
  });
});
