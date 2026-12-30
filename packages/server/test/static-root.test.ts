// M4.3b tests-first: rider R4-2 (E156). `DEFAULT_STATIC_ROOT` must be right when the server runs from `src/` AND from a compiled `dist/server/src/`.
// Contract pinned (03-tests.md F-R1): `resolveStaticRoot(fromUrl: string | URL): string | null` in `src/static.ts`, pure and sync, never throws: from the folder of `fromUrl` it walks UP
// to the nearest `package.json` whose `name` is exactly "@system-atlas/server" (a package.json without that name, e.g. a build marker in `dist/`, is passed over), and returns
// `<that folder>/../web/dist` (the folder need not exist: a missing one is the status page, as before). Anything else (no such package, a malformed package.json, another name) is `null`,
// and a `null` root means "no UI": the status page.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATIC_ROOT, resolveStaticRoot } from '../src/static.ts';
import { REPO, call, cleanupAfterAll, start, stop, tmp } from './helpers.ts';

cleanupAfterAll();
const OURS = JSON.stringify({ name: '@system-atlas/server', version: '0.0.0', type: 'module' });

async function layout(pkgJson: string | null, rel: string): Promise<{ root: string; pkg: string; from: URL }> {
  const root = await tmp('atlas-root-');
  const pkg = join(root, 'packages', 'server');
  await mkdir(join(pkg, ...rel.split('/').slice(0, -1)), { recursive: true });
  if (pkgJson !== null) await writeFile(join(pkg, 'package.json'), pkgJson);
  const file = join(pkg, ...rel.split('/'));
  await writeFile(file, '// stub');
  return { root, pkg, from: pathToFileURL(file) };
}
const same = (a: string | null, b: string): void => expect(a === null ? null : resolve(a)).toBe(resolve(b));

describe('E156 resolveStaticRoot: both layouts give the same folder', () => {
  it('happy-path: from src/static.ts the answer is <packages>/web/dist', async () => {
    const l = await layout(OURS, 'src/static.ts');
    same(resolveStaticRoot(l.from), join(l.root, 'packages', 'web', 'dist'));
  });

  it('E156 from a compiled dist/server/src/static.js it is the SAME folder (the old fixed ../../web/dist was wrong here)', async () => {
    const src = await layout(OURS, 'src/static.ts');
    const compiled = await layout(OURS, 'dist/server/src/static.js');
    same(resolveStaticRoot(compiled.from), join(compiled.root, 'packages', 'web', 'dist'));
    expect(resolve(resolveStaticRoot(compiled.from)!).replace(compiled.root, '')).toBe(resolve(resolveStaticRoot(src.from)!).replace(src.root, ''));
  });

  it('E156 the argument may be a URL object or the string of a file: URL; a path with spaces and non-ASCII letters works', async () => {
    const l = await layout(OURS, 'dist/server/src/static.js');
    same(resolveStaticRoot(l.from.href), join(l.root, 'packages', 'web', 'dist'));
    same(resolveStaticRoot(l.from), join(l.root, 'packages', 'web', 'dist'));
    const odd = await tmp('atlas root é ');
    const pkg = join(odd, 'my packages', 'server');
    await mkdir(join(pkg, 'src'), { recursive: true });
    await writeFile(join(pkg, 'package.json'), OURS);
    await writeFile(join(pkg, 'src', 'static.ts'), '//');
    same(resolveStaticRoot(pathToFileURL(join(pkg, 'src', 'static.ts'))), join(odd, 'my packages', 'web', 'dist'));
  });

  it('E156 a package.json without our name inside dist/ (a build marker, {"type":"module"}) is passed over: the walk continues to the real package', async () => {
    const l = await layout(OURS, 'dist/server/src/static.js');
    await writeFile(join(l.pkg, 'dist', 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(l.pkg, 'dist', 'server', 'package.json'), JSON.stringify({ name: 'something-else' }));
    same(resolveStaticRoot(l.from), join(l.root, 'packages', 'web', 'dist'));
  });

  it('E156 the real file: from this repo\'s src/static.ts it is packages/web/dist, and it equals DEFAULT_STATIC_ROOT', () => {
    const real = resolveStaticRoot(pathToFileURL(join(REPO, 'packages', 'server', 'src', 'static.ts')));
    same(real, join(REPO, 'packages', 'web', 'dist'));
    same(DEFAULT_STATIC_ROOT, join(REPO, 'packages', 'web', 'dist'));
    same(resolveStaticRoot(new URL('../src/static.ts', import.meta.url)), fileURLToPath(new URL('../../web/dist', import.meta.url)));
  });
});

describe('E156 a folder that is not our package falls back (null = the old status page)', () => {
  it('another package name (also a look-alike) gives null', async () => {
    for (const name of ['@system-atlas/web', '@system-atlas/server-evil', 'server', '@system-atlas/Server', '']) {
      const l = await layout(JSON.stringify({ name }), 'src/static.ts');
      expect(resolveStaticRoot(l.from), name).toBeNull();
    }
  });

  it('no package.json at all, a malformed one, a non-object one, a name that is not a string: null, never a throw', async () => {
    for (const body of [null, '{ not json', '[]', 'null', '"@system-atlas/server"', JSON.stringify({ name: 5 }), JSON.stringify({ name: ['@system-atlas/server'] })]) {
      const l = await layout(body, 'src/static.ts');
      expect(() => resolveStaticRoot(l.from), String(body)).not.toThrow();
      expect(resolveStaticRoot(l.from), String(body)).toBeNull();
    }
  });

  it('a path that does not exist, an empty string and a non-file URL give null, never a throw', () => {
    for (const v of ['', 'not a url', 'http://example.com/x.js', 'file:///definitely/not/there/static.js']) {
      expect(() => resolveStaticRoot(v), v).not.toThrow();
      expect(resolveStaticRoot(v), v).toBeNull();
    }
  });

  it('the answer is never a folder outside the sibling `web` of our package: the walk does not escape upward when the package is missing (a decoy ../web/dist next to a stranger stays unused)', async () => {
    const root = await tmp('atlas-root-');
    await mkdir(join(root, 'packages', 'stranger', 'src'), { recursive: true });
    await mkdir(join(root, 'packages', 'web', 'dist'), { recursive: true });
    await writeFile(join(root, 'packages', 'stranger', 'package.json'), JSON.stringify({ name: 'stranger' }));
    await writeFile(join(root, 'packages', 'stranger', 'src', 'static.ts'), '//');
    expect(resolveStaticRoot(pathToFileURL(join(root, 'packages', 'stranger', 'src', 'static.ts')))).toBeNull();
  });
});

describe('E156 the server really falls back to the status page when the root is not usable', () => {
  it('a server started with a staticRoot that does not exist serves the old status page at / (the null case ends here)', async () => {
    const s = await start({ deps: { staticRoot: join(await tmp('atlas-root-'), 'nowhere', 'dist') } });
    try {
      const r = await call({ port: s.srv.port, token: s.token }, { path: '/', token: null });
      expect(r.status).toBe(200);
      expect(r.body).not.toMatch(/<script\b[^>]*\bsrc=/i);
    } finally {
      await stop(s.srv);
    }
  });
});
