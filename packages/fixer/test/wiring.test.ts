// M4.4a tests-first (tester): the package wiring of `packages/fixer` (D-F1 A: no new third-party package).
// RED ON PURPOSE until the coder creates the package. Green on purpose: the root vitest glob, the analyzer's ts-morph range (they are facts the others compare to).
// `pnpm licenses list` unchanged is checked by the reviewer later (it needs the installed tree), not here.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO } from './helpers.ts';

const PKG = join(REPO, 'packages', 'fixer');
const readJson = async (p: string): Promise<any> => JSON.parse(await readFile(p, 'utf8')); // eslint-disable-line @typescript-eslint/no-explicit-any
const WORKSPACE_OK = new Set([
  '@system-atlas/schema',
  '@system-atlas/runner',
  '@system-atlas/analyzer',
  '@system-atlas/findings',
]);

describe('packages/fixer package.json (D-F1 A)', () => {
  it('happy-path: same shape as the sibling libraries (name, private, license, type, exports, scripts)', async () => {
    const p = await readJson(join(PKG, 'package.json'));
    const sib = await readJson(join(REPO, 'packages', 'findings', 'package.json'));
    expect(p.name).toBe('@system-atlas/fixer');
    expect(p.version).toBe('0.0.0');
    expect(p.private).toBe(true);
    expect(p.license).toBe('MIT');
    expect(p.type).toBe('module');
    expect(p.exports).toEqual(sib.exports);
    expect(p.scripts).toEqual(sib.scripts);
  });
  it('dependencies: only workspace packages (workspace:*) and ts-morph at the SAME range as the analyzer', async () => {
    const p = await readJson(join(PKG, 'package.json'));
    const analyzer = await readJson(join(REPO, 'packages', 'analyzer', 'package.json'));
    expect(analyzer.dependencies['ts-morph']).toBe('^28.0.0'); // the fact we compare to (green on purpose)
    const deps: Record<string, string> = p.dependencies ?? {};
    expect(deps['@system-atlas/schema']).toBe('workspace:*');
    expect(deps['ts-morph']).toBe(analyzer.dependencies['ts-morph']);
    for (const [name, range] of Object.entries(deps)) {
      if (name.startsWith('@system-atlas/')) {
        expect(WORKSPACE_OK.has(name), `${name} is not a package the fixer may use`).toBe(true);
        expect(range, name).toBe('workspace:*');
      } else expect(name, 'no third-party package but ts-morph').toBe('ts-morph');
    }
  });
  it('no peerDependencies, optionalDependencies, bundledDependencies, install scripts; devDependencies are empty or workspace only', async () => {
    const p = await readJson(join(PKG, 'package.json'));
    for (const k of [
      'peerDependencies',
      'optionalDependencies',
      'bundledDependencies',
      'bundleDependencies',
      'overrides',
      'pnpm',
      'bin',
    ])
      expect(p[k], k).toBeUndefined();
    for (const s of ['preinstall', 'install', 'postinstall', 'prepare'])
      expect(p.scripts?.[s], s).toBeUndefined();
    for (const [n, r] of Object.entries<string>(p.devDependencies ?? {})) {
      expect(n.startsWith('@system-atlas/'), n).toBe(true);
      expect(r).toBe('workspace:*');
    }
  });
  it('the fixer is a leaf under the server: it does not depend on server, web, cli or recorder', async () => {
    const p = await readJson(join(PKG, 'package.json'));
    for (const n of [
      '@system-atlas/server',
      '@system-atlas/web',
      '@system-atlas/cli',
      '@system-atlas/recorder',
    ])
      expect(Object.keys(p.dependencies ?? {}), n).not.toContain(n);
  });
  it('tsconfig.json and tsconfig.build.json exist and equal the siblings', async () => {
    for (const f of ['tsconfig.json', 'tsconfig.build.json']) {
      expect(await readJson(join(PKG, f)), f).toEqual(
        await readJson(join(REPO, 'packages', 'findings', f)),
      );
    }
  });
});

describe('workspace, lockfile, root vitest', () => {
  it('green on purpose: packages/* is a workspace member glob and a vitest project glob (the fixer needs no extra line, or an explicit one)', async () => {
    expect(await readFile(join(REPO, 'pnpm-workspace.yaml'), 'utf8')).toMatch(/-\s*"packages\/\*"/);
    const cfg = await readFile(join(REPO, 'vitest.config.ts'), 'utf8');
    expect(/'packages\/\*'/.test(cfg) || /packages\/fixer/.test(cfg)).toBe(true);
  });
  it('the fixer folder has tests (so the vitest project is not empty) and a package.json', async () => {
    expect((await stat(join(PKG, 'package.json'))).isFile()).toBe(true);
    const tests = (await readdir(join(PKG, 'test'))).filter((f) => f.endsWith('.test.ts'));
    expect(tests.length).toBeGreaterThanOrEqual(5);
  });
  it('pnpm-lock.yaml gains ONLY a workspace importer for packages/fixer: same ts-morph version as the analyzer, workspace links for the rest', async () => {
    const lock = (await readFile(join(REPO, 'pnpm-lock.yaml'), 'utf8')).replace(/\r\n/g, '\n');
    const block = (name: string): string => {
      const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, 'm').exec(lock);
      return m?.[1] ?? '';
    };
    const fixer = block('packages/fixer');
    const analyzer = block('packages/analyzer');
    expect(fixer, 'importer packages/fixer is in pnpm-lock.yaml').not.toBe('');
    const tsm = (b: string): string =>
      /ts-morph:\n\s+specifier: (.*)\n\s+version: (.*)/.exec(b)?.slice(1, 3).join(' ') ?? '';
    expect(tsm(fixer)).toBe(tsm(analyzer));
    expect(tsm(fixer)).toBe('^28.0.0 28.0.0');
    const names = [...fixer.matchAll(/^ {6}('?[@\w/.-]+'?):$/gm)].map((m) =>
      m[1]!.replace(/'/g, ''),
    );
    for (const n of names)
      expect(n === 'ts-morph' || WORKSPACE_OK.has(n), `lock importer lists ${n}`).toBe(true);
    for (const m of fixer.matchAll(/specifier: workspace:\*\n\s+version: (link:.*)/g))
      expect(m[1]).toMatch(/^link:\.\.\/[a-z]+$/);
  });
});

describe('the source of the fixer', () => {
  it('index.ts exports the whole library API (functions)', async () => {
    const api = await import('../src/index.ts');
    for (const f of [
      'applyCandidate',
      'oneHunk',
      'verifyCandidate',
      'verifyFinding',
      'applyAttempt',
    ])
      expect(typeof (api as Record<string, unknown>)[f], f).toBe('function');
  });
  it('imports only node: built-ins, relative files, @system-atlas/{schema,runner,analyzer,findings} and ts-morph', async () => {
    const dir = join(PKG, 'src');
    const names = await readdir(dir);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names.filter((x) => /\.ts$/.test(x))) {
      const code = await readFile(join(dir, n), 'utf8');
      for (const m of code.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const spec = m[1]!;
        const ok =
          spec.startsWith('node:') ||
          spec.startsWith('./') ||
          spec.startsWith('../') ||
          spec === 'ts-morph' ||
          WORKSPACE_OK.has(spec);
        expect(ok, `${n} imports ${spec}`).toBe(true);
      }
    }
  });
});
