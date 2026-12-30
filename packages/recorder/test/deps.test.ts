// Dependencies and install scripts (M3-6, A-M3-8, A-M3-9, A-M3-16). Spec ids: M3-6, A-M3-8, A-M3-9, A-M3-16.
// Reads the real files of the repo. A future change to any of these lists must change this test on purpose.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
// CRLF -> LF: a Windows checkout (git autocrlf) gives pnpm-lock.yaml and pnpm-workspace.yaml CRLF line ends, and the patterns below look for \n (CI run 45571167579)
const text = (p: string): string => readFileSync(root(p), 'utf8').replace(/\r\n/g, '\n');
const json = (p: string): Record<string, Record<string, string>> => JSON.parse(text(p)) as Record<string, Record<string, string>>;

/** the items of a top-level YAML list `key:` followed by `  - item` lines (the one shape pnpm-workspace.yaml uses) */
function yamlList(src: string, key: string): string[] {
  const lines = src.split(/\r?\n/);
  const at = lines.findIndex((l) => l === `${key}:`);
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    const m = /^\s+-\s+(.+?)\s*$/.exec(l);
    if (!m) break;
    out.push(m[1] as string);
  }
  return out;
}

describe('install scripts (M3-6c, A-M3-16)', () => {
  it('M3-6: pnpm-workspace.yaml onlyBuiltDependencies is exactly [better-sqlite3]', () => {
    expect(yamlList(text('pnpm-workspace.yaml'), 'onlyBuiltDependencies')).toEqual(['better-sqlite3']);
  });
  it('M3-6: no package in pnpm-lock.yaml has requiresBuild (so no new package carries an install script)', () => {
    const lock = text('pnpm-lock.yaml');
    const names: string[] = [];
    let current = '';
    for (const l of lock.split(/\r?\n/)) {
      const m = /^ {2}'?([^\s'][^']*?)'?:\s*$/.exec(l);
      if (m) current = m[1] as string;
      if (/^\s+requiresBuild:\s*true/.test(l)) names.push(current);
    }
    expect(names, `packages with requiresBuild: ${names.join(', ')}`).toEqual([]);
  });
  it('A-M3-16: the @opentelemetry/api override is pinned to 1.10.0 in the workspace file AND in the lockfile', () => {
    expect(text('pnpm-workspace.yaml')).toMatch(/overrides:\s*\n\s+"@opentelemetry\/api":\s*1\.10\.0\s*\n/);
    expect(text('pnpm-lock.yaml')).toMatch(/overrides:\s*\n\s+'@opentelemetry\/api':\s*1\.10\.0\s*\n/);
  });
  it('M3-6: no OTel network exporter, cloud detector or auto meta package is in the lockfile (no outbound telemetry)', () => {
    const lock = text('pnpm-lock.yaml');
    for (const bad of ['auto-instrumentations-node', 'exporter-trace-otlp', 'exporter-metrics-otlp', 'resource-detector', 'sdk-node', 'otlp-transformer', 'otlp-exporter-base']) {
      expect(lock, bad).not.toContain(bad);
    }
  });
});

describe('packages/recorder/package.json (A-M3-8, A-M3-9)', () => {
  const pkg = json('packages/recorder/package.json') as unknown as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    engines: Record<string, string>;
  };
  it('A-M3-8: dependencies are exactly the ten OTel/ITM packages (nine + core, A-M3-22) plus the two workspace packages', () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(
      [
        '@opentelemetry/api',
        '@opentelemetry/context-async-hooks',
        '@opentelemetry/core', // A-M3-22: the W3C propagator
        '@opentelemetry/instrumentation',
        '@opentelemetry/instrumentation-express',
        '@opentelemetry/instrumentation-http',
        '@opentelemetry/instrumentation-pg',
        '@opentelemetry/instrumentation-undici',
        '@opentelemetry/sdk-trace-base',
        '@system-atlas/runner',
        '@system-atlas/schema',
        'import-in-the-middle',
        'playwright-core', // M3.3-1 (M3.3a): the browser driver, used at run time by observeApp
      ].sort(),
    );
  });
  it('A-M3-8: the nine packages have EXACT pins (no ^, ~, range, tag), at the versions of the spike', () => {
    const exact = Object.fromEntries(Object.entries(pkg.dependencies).filter(([k]) => !k.startsWith('@system-atlas/')));
    expect(exact).toEqual({
      '@opentelemetry/api': '1.10.0',
      '@opentelemetry/context-async-hooks': '3.1.1',
      '@opentelemetry/core': '3.1.1',
      '@opentelemetry/instrumentation': '0.301.2',
      '@opentelemetry/instrumentation-express': '0.73.0',
      '@opentelemetry/instrumentation-http': '0.301.2',
      '@opentelemetry/instrumentation-pg': '0.78.0',
      '@opentelemetry/instrumentation-undici': '0.35.1',
      '@opentelemetry/sdk-trace-base': '2.12.1',
      'import-in-the-middle': '3.7.0',
      'playwright-core': '1.65.1',
    });
    for (const v of Object.values(exact)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('M3-6 / M3.3-1: playwright-core is a plain dependency (observeApp uses it at run time), @playwright/test is absent, and the fixture runtime packages are devDependencies only', () => {
    expect(JSON.stringify(pkg)).not.toContain('@playwright/test');
    expect(pkg.dependencies).not.toHaveProperty('playwright');
    expect(pkg.devDependencies).not.toHaveProperty('playwright-core');
    expect(Object.keys(pkg.devDependencies).sort()).toEqual(['better-sqlite3', 'express', 'react', 'react-dom', 'vite']);
    for (const k of ['better-sqlite3', 'express', 'react', 'react-dom', 'vite']) expect(pkg.dependencies).not.toHaveProperty(k);
  });
  it('A-M3-9: the recorder engines.node is >=22.15.0 and the ROOT engines stays >=22', () => {
    expect(pkg.engines).toEqual({ node: '>=22.15.0' });
    expect((json('package.json') as unknown as { engines: Record<string, string> }).engines).toEqual({ node: '>=22' });
  });
  it('A-M3-9: the running Node meets the recorder floor (22.15.0), else the hook tests would not be meaningful', () => {
    const [maj, min] = process.versions.node.split('.').map(Number) as [number, number];
    expect(maj > 22 || (maj === 22 && min >= 15), `Node ${process.versions.node}`).toBe(true);
  });
  it('A-M3-8: the lockfile importer for packages/recorder holds the same exact specifiers', () => {
    const lock = text('pnpm-lock.yaml');
    const at = lock.indexOf('\n  packages/recorder:');
    expect(at).toBeGreaterThan(0);
    const block = lock.slice(at, lock.indexOf('\n  packages/', at + 5));
    for (const [name, v] of Object.entries(pkg.dependencies)) {
      if (name.startsWith('@system-atlas/')) continue;
      expect(block, name).toMatch(new RegExp(`'?${name.replace(/[/@]/g, (c) => `\\${c}`)}'?:\\s*\\n\\s+specifier: ${v.replace(/\./g, '\\.')}\\n`));
    }
  });
});
