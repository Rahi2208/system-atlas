// M4.3b tests-first: E158 and rules 1/8 on the BUILT bundle: the map is really in it, JS <= 250 KB gzip (expected about 125 KB), React's own code lives in the one
// `vendor-<hash>.js` chunk (A-M4.3a-4) and OUR chunks have none of the forbidden names (now also `foreignObject`), no inline script/style, no remote URL.
// It builds the UI once into its own temp folder (like build.test.ts), so it never races with `pnpm build`.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { WEB } from './helpers.ts';
import { viteBuild } from './vite-build.ts';

let outDir = '';
let work = '';
let built: Promise<void> | undefined;
const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort().flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)])) : []);
const files = (): string[] => walk(outDir).map((p) => relative(outDir, p).split(sep).join('/'));
const read = (f: string): string => readFileSync(join(outDir, ...f.split('/')), 'utf8');
const isVendor = (f: string): boolean => /(^|\/)vendor-[^/]+\.js$/.test(f);

beforeEach(async () => {
  built ??= (async () => {
    // the map needs its sources: without them the build would "pass" as the old UI and the test would prove nothing, so it is red until they exist
    for (const need of ['src/map/model.ts', 'src/map/layout.ts', 'src/ui/AtlasMap.tsx', 'src/styles/map.css']) {
      if (!existsSync(join(WEB, ...need.split('/')))) throw new Error(`not implemented: packages/web/${need} is missing`);
    }
    work = await mkdtemp(join(tmpdir(), 'atlas-web-mapbuild-'));
    outDir = join(work, 'dist');
    await viteBuild(outDir);
  })();
  await built;
}, 170_000);
afterAll(async () => {
  if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
});

describe('E158 bundle', () => {
  it('E158 all JavaScript together is at most 250 KB gzip and it is bigger than the M4.3a bundle (111.6 KB): the map is in it', () => {
    const sizes = files().filter((f) => f.endsWith('.js')).map((f) => [f, gzipSync(readFileSync(join(outDir, ...f.split('/'))), { level: 9 }).length] as const);
    const total = sizes.reduce((n, [, s]) => n + s, 0);
    expect(total, JSON.stringify(sizes)).toBeLessThanOrEqual(250 * 1024);
    expect(total, `the map code must add something: ${JSON.stringify(sizes)}`).toBeGreaterThan(114_000);
  });

  it('E158 the map code and its texts are in our own chunks (not in vendor): i18n keys of the map, the three orientations, the node/edge test ids', () => {
    const ours = files().filter((f) => f.endsWith('.js') && !isVendor(f));
    expect(ours.length).toBeGreaterThan(0);
    const all = ours.map(read).join('\n');
    for (const needle of ['map.tooBig', 'map.fit', 'map.tier.other', 'horizontal', 'vertical', 'map-node', 'map-stage', 'flow-picker']) expect(all.includes(needle), needle).toBe(true);
  });

  it('A-M4.3a-4 / rule 8 React stays in one vendor chunk; every other chunk has none of the forbidden names (innerHTML, outerHTML, dangerouslySetInnerHTML, insertAdjacentHTML, setHTMLUnsafe, foreignObject, srcdoc, document.write, eval(, new Function, javascript:)', () => {
    const js = files().filter((f) => f.endsWith('.js'));
    expect(js.filter(isVendor).length).toBe(1);
    const forbidden = [/dangerouslySetInnerHTML/, /innerHTML/, /outerHTML/, /insertAdjacent(HTML|Element|Text)/, /setHTMLUnsafe|parseHTMLUnsafe/, /foreignObject/, /srcdoc/i, /document\s*\.\s*write/, /(^|[^.\w])eval\s*\(/, /new\s+Function\b/, /javascript:/i];
    for (const f of js.filter((x) => !isVendor(x))) for (const re of forbidden) expect(re.test(read(f)), `${f}: ${String(re)}`).toBe(false);
  });

  it('rule 8 / rule 2 still holds with the map: index.html has no inline script or style, the CSS has no remote url() or @import, the bundle has no http(s) URL except XML namespaces', () => {
    const html = read('index.html');
    expect(html).not.toMatch(/<style\b|\sstyle\s*=|\son[a-z]+\s*=|<script\b(?![^>]*\bsrc=)/i);
    for (const f of files().filter((x) => x.endsWith('.css'))) expect(read(f), f).not.toMatch(/@import|url\(\s*["']?(https?:|\/\/)/i);
    for (const f of files().filter((x) => x.endsWith('.js') && !isVendor(x))) {
      const bad = [...read(f).matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]).filter((u) => !/^https?:\/\/(www\.w3\.org|localhost|127\.0\.0\.1)/.test(u));
      expect(bad, f).toEqual([]);
    }
  });

  it('the server can still serve this build: at most 200 files, each at most 4 MB, only the fixed type table', () => {
    const f = files();
    expect(f.length).toBeLessThanOrEqual(200);
    for (const x of f) {
      expect(['html', 'js', 'css', 'woff2', 'svg', 'json', 'ico']).toContain(x.split('.').pop());
      expect(statSync(join(outDir, ...x.split('/'))).size).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
  });
});
