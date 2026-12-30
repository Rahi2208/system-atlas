// M3.3a dependency and CI proofs (tester). Spec ids: M3.3-1 (exact pin, Apache-2.0, no install script, Chromium only, CI install + cache),
// M3-6, A-M3-16 (onlyBuiltDependencies stays [better-sqlite3]), M3-7 (timeouts 20 / 30), M3.3-7 (cache per OS keyed by the Playwright version).
// Reads real files of the repo as text with CRLF normalized (a Windows checkout has CRLF). It never edits `.github`.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const text = (p: string): string => readFileSync(root(p), 'utf8').replace(/\r\n/g, '\n');

describe('playwright-core: exact pin, license, no install script (M3.3-1, M3-6)', () => {
  const recorder = JSON.parse(text('packages/recorder/package.json')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const installed = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('playwright-core/package.json'), 'utf8')) as {
    version: string;
    license: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
  };

  it('M3.3-1: packages/recorder/package.json pins playwright-core to exactly 1.65.1 (no ^ ~ range)', () => {
    expect(recorder.dependencies['playwright-core']).toBe('1.65.1');
    expect(recorder.devDependencies['playwright-core']).toBeUndefined();
  });

  it('M3.3-1: the installed playwright-core is 1.65.1, Apache-2.0, with no install/preinstall/postinstall script and no dependencies', () => {
    expect(installed.version).toBe('1.65.1');
    expect(installed.license).toBe('Apache-2.0');
    for (const s of ['install', 'preinstall', 'postinstall', 'prepare']) expect(installed.scripts?.[s], s).toBeUndefined();
    expect(Object.keys(installed.dependencies ?? {})).toEqual([]);
  });

  it('M3.3-1 (Chromium only): neither `playwright` nor `@playwright/test` nor a browser-bundling package is a dependency of any workspace package', () => {
    const dirs = readdirSync(root('packages'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    for (const d of ['.', ...dirs.map((x) => `packages/${x}`)]) {
      const f = `${d}/package.json`;
      if (!existsSync(root(f))) continue;
      const pkg = JSON.parse(text(f)) as Record<string, Record<string, string> | undefined>;
      const all = { ...(pkg['dependencies'] ?? {}), ...(pkg['devDependencies'] ?? {}), ...(pkg['optionalDependencies'] ?? {}) };
      for (const bad of ['playwright', '@playwright/test', 'puppeteer', 'puppeteer-core', 'chromium', 'electron']) expect(all[bad], `${f}: ${bad}`).toBeUndefined();
    }
  });

  it('M3-6/A-M3-16: onlyBuiltDependencies is still exactly [better-sqlite3]', () => {
    const lines = text('pnpm-workspace.yaml').split('\n');
    const at = lines.findIndex((l) => l === 'onlyBuiltDependencies:');
    expect(at).toBeGreaterThanOrEqual(0);
    const items: string[] = [];
    for (const l of lines.slice(at + 1)) {
      const m = /^\s+-\s+(.+?)\s*$/.exec(l);
      if (!m) break;
      items.push(m[1] as string);
    }
    expect(items).toEqual(['better-sqlite3']);
  });

  it('M3-6: `grep -c requiresBuild pnpm-lock.yaml` is 0 (no package with an install script)', () => {
    expect(text('pnpm-lock.yaml').split('\n').filter((l) => l.includes('requiresBuild')).length).toBe(0);
  });

  it('M3.3-1: the lockfile has playwright-core 1.65.1 once (importer + package), and no other playwright package', () => {
    const lock = text('pnpm-lock.yaml');
    expect(lock.split('\n').filter((l) => /^ {2}playwright-core@1\.65\.1:/.test(l))).toHaveLength(2); // `packages:` and `snapshots:`
    expect(lock).toMatch(/packages\/recorder:[\s\S]*?\n {6}playwright-core:\n {8}specifier: 1\.65\.1\n {8}version: 1\.65\.1\n/);
    expect(lock.split('\n').filter((l) => /^ {2}'?(playwright|@playwright\/test)@/.test(l))).toEqual([]);
  });
});

describe('.github/workflows/ci.yml: Chromium install and cache in ALL jobs, timeouts 40/30 (M3.3-1, M3.3-7, M3-7)', () => {
  const ci = text('.github/workflows/ci.yml');
  const at = (re: RegExp): number => ci.search(re);
  const linux = ci.slice(at(/^ {2}linux:/m), at(/^ {2}windows-macos:/m));
  const winmac = ci.slice(at(/^ {2}windows-macos:/m));

  it('M3.3-1: both jobs exist, and there are exactly these two', () => {
    expect(linux.length).toBeGreaterThan(100);
    expect(winmac.length).toBeGreaterThan(100);
    expect([...ci.matchAll(/^ {2}([a-z0-9-]+):\s*$/gm)].map((m) => m[1]).filter((n) => ['linux', 'windows-macos'].includes(n as string))).toEqual(['linux', 'windows-macos']);
  });

  it('M3-7: the timeouts are kept: 40 minutes on Linux, 30 on Windows/macOS', () => {
    expect(linux).toMatch(/^ {4}timeout-minutes: 40$/m);
    expect(winmac).toMatch(/^ {4}timeout-minutes: 30$/m);
    expect([...ci.matchAll(/timeout-minutes:\s*(\d+)/g)].map((m) => m[1])).toEqual(['40', '30']);
  });

  for (const [name, job] of [['linux', () => linux], ['windows-macos', () => winmac]] as const) {
    it(`M3.3-1/M3.3-7: ${name}: Chromium is installed with the PINNED playwright-core of the workspace (not npx latest), after the dependency install`, () => {
      const j = job();
      expect(j).toMatch(/pnpm --filter @system-atlas\/recorder exec playwright-core install( --with-deps)? chromium/);
      expect(j).not.toMatch(/npx\s+playwright/);
      expect(j.indexOf('pnpm install --frozen-lockfile')).toBeGreaterThanOrEqual(0);
      expect(j.indexOf('pnpm install --frozen-lockfile')).toBeLessThan(j.indexOf('playwright-core install'));
      expect(j.indexOf('playwright-core install')).toBeLessThan(j.indexOf('run: pnpm test'));
      // chromium only: no firefox, webkit or "all browsers"
      expect(j).not.toMatch(/install[^\n]*\b(firefox|webkit)\b/);
    });

    it(`M3.3-7: ${name}: the browser folder is cached with a key made of the OS and the Playwright version, and the version is read from package.json`, () => {
      const j = job();
      expect(j).toMatch(/uses: actions\/cache@v\d+/);
      const keys = [...j.matchAll(/^\s+key: (.+)$/gm)].map((m) => m[1]);
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) expect(k).toBe('playwright-${{ runner.os }}-${{ steps.pw.outputs.version }}');
      expect(j).toMatch(/id: pw/);
      expect(j).toContain("require('./packages/recorder/package.json').dependencies['playwright-core']");
      // the cache step comes before the install step
      expect(j.indexOf('actions/cache@')).toBeLessThan(j.indexOf('playwright-core install'));
    });
  }

  it('M3.3-1: Linux installs the system libraries (--with-deps); Windows/macOS do not (no apt there)', () => {
    expect(linux).toContain('playwright-core install --with-deps chromium');
    expect(winmac).toContain('playwright-core install chromium');
    expect(winmac).not.toContain('--with-deps');
  });

  it('M3.3-7: the cache path is the Playwright browser folder of each OS (Linux, macOS, Windows)', () => {
    expect(linux).toContain('path: ~/.cache/ms-playwright');
    expect(winmac).toContain('path: ~/Library/Caches/ms-playwright');
    expect(winmac).toContain('path: ~\\AppData\\Local\\ms-playwright');
    expect(winmac.match(/if: runner\.os == '(macOS|Windows)'/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('M3.3-2: CI never sets ATLAS_NO_SANDBOX or ATLAS_CHROMIUM_PATH (the sandbox stays ON, the pinned browser is used)', () => {
    expect(ci).not.toContain('ATLAS_NO_SANDBOX');
    expect(ci).not.toContain('ATLAS_CHROMIUM_PATH');
    expect(ci).not.toMatch(/--no-sandbox/);
  });

  it('M3.3-2: the tests of this slice neither set nor hard-code the two local env vars (they pass with and without them)', () => {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    for (const f of readdirSync(dir).filter((n) => /^(guard|driver|lifecycle|browser-ci)\.test\.ts$/.test(n))) {
      const src = readFileSync(`${dir}${f}`, 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
      expect(src, f).not.toMatch(/ATLAS_NO_SANDBOX['"\]]*\s*(=(?!=)|:\s*['"])/);
      expect(src, f).not.toMatch(/\/opt\/pw-browsers/);
    }
  });
});
