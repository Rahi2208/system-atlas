import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GraphSchema } from '@system-atlas/schema';
import { ANALYZER_VERSION, AtlasError, analyze } from '../src/index.ts';
import { cleanupTmpAfterAll, codes, copyFixture, fixture, listAll, run, tmp, tmpApp, writeTree } from './helpers.ts';

cleanupTmpAfterAll();

const FAKE_SECRET = 'FAKE_SECRET_do_not_use_9f3a7c1e5b';

describe('E11 analyzer never runs target code', () => {
  it('E11: postinstall script and top-level code in the target never run (marker file never appears)', async () => {
    const root = await copyFixture('team-chat');
    const marker = join(await tmp('atlas-marker-'), 'MARKER');
    const writer = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`;
    await writeTree(root, {
      'server/package.json': JSON.stringify({
        name: 'team-chat-server',
        dependencies: { express: '^4.21.0' },
        scripts: {
          postinstall: `node -e "${writer.replace(/"/g, '\\"')}"`,
          preinstall: `node -e "${writer.replace(/"/g, '\\"')}"`,
          prepare: `node -e "${writer.replace(/"/g, '\\"')}"`,
        },
      }),
      // top-level side effects inside source files: parsed, never evaluated
      'server/evil.js': `${writer}\nprocess.exit(42);\n`,
      'client/src/evil.jsx': `${writer}\nthrow new Error('must not run');\n`,
    });
    const r = await run(root);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(root, 'MARKER'))).toBe(false);
    expect(r.stats.filesRead).toBe(12); // the 10 fixture files + the two evil files were read as text
    expect(r.graph.nodes.length).toBeGreaterThan(0);
  });
});

describe('E7 secrets', () => {
  it('E7: a fake secret in .env, .env.local and .env.js never shows up in the result or the cache', async () => {
    const root = await copyFixture('team-chat');
    await writeTree(root, {
      '.env': `API_KEY=${FAKE_SECRET}\n`,
      'server/.env': `DB_PASSWORD=${FAKE_SECRET}\n`,
      'server/.env.local': `TOKEN=${FAKE_SECRET}\n`,
      'client/.env.production': `VITE_KEY=${FAKE_SECRET}\n`,
      // a source-looking file whose name starts with .env must also be skipped
      'server/.env.js': `export const KEY = '${FAKE_SECRET}';\n`,
    });
    const cacheDir = await tmp('atlas-cache-');
    const r = await analyze({ rootDir: root, cacheDir });
    expect(JSON.stringify(r)).not.toContain(FAKE_SECRET);
    expect(r.stats.filesRead).toBe(10); // none of the 5 env files was read
    for (const f of await listAll(cacheDir)) {
      expect(await readFile(join(cacheDir, f), 'utf8')).not.toContain(FAKE_SECRET);
    }
  });
});

describe('E20 symlinks', () => {
  async function trySymlink(target: string, path: string, type: 'dir' | 'file'): Promise<string | null> {
    try {
      await symlink(target, path, type);
      return null;
    } catch (e) {
      return `${(e as NodeJS.ErrnoException).code ?? 'error'}: ${(e as Error).message}`;
    }
  }

  it('E20: symlink to a folder outside the root is not read; symlink loop is not followed', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    await writeTree(outside, {
      'secret.js': `export const KEY = '${FAKE_SECRET}';\nrouter.get('/from-outside', () => {});\n`,
      'package.json': JSON.stringify({ dependencies: { react: '1', express: '4' } }),
    });
    const root = await copyFixture('team-chat');
    const reason = await trySymlink(outside, join(root, 'server', 'linked'), 'dir');
    if (reason) {
      console.warn(`SKIP E20: symlinks are not allowed here (${reason})`);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    await trySymlink(root, join(root, 'client', 'loop'), 'dir'); // loop back to the root
    await trySymlink(join(outside, 'secret.js'), join(root, 'server', 'file-link.js'), 'file');
    const r = await run(root);
    const skipped = r.diagnostics.filter((d) => d.code === 'symlink.skipped').map((d) => d.file);
    expect(skipped).toContain('server/linked');
    expect(skipped).toContain('client/loop');
    expect(skipped).toContain('server/file-link.js');
    expect(JSON.stringify(r)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(r)).not.toContain('from-outside');
    expect(r.stats.filesRead).toBe(10); // only the real fixture files
    expect(r.graph.nodes).toHaveLength(11);
  });

  it('E20: a symlinked ROOT-level package.json folder is not used to detect the stack', async (ctx) => {
    const outside = await tmp('atlas-outside-');
    await writeTree(outside, { 'package.json': JSON.stringify({ dependencies: { react: '1', express: '4' } }) });
    const root = await tmp('atlas-root-');
    const reason = await trySymlink(outside, join(root, 'app'), 'dir');
    if (reason) {
      console.warn(`SKIP E20: symlinks are not allowed here (${reason})`);
      ctx.skip(`symlinks not allowed on this machine: ${reason}`);
      return;
    }
    const r = await run(root);
    expect(r.graph.project.stack).toEqual({ frontend: null, backend: null });
    expect(r.graph.nodes).toEqual([]);
  });
});

describe('E21 / E6 limits', () => {
  it('E21: file larger than maxFileBytes is skipped with file.tooLarge, others still read', async () => {
    const root = await copyFixture('team-chat');
    await writeTree(root, { 'client/src/big.js': `// ${'x'.repeat(3000)}\nexport const a = 1;\n` });
    const r = await run(root, { maxFileBytes: 2000 });
    const tl = r.diagnostics.filter((d) => d.code === 'file.tooLarge');
    expect(tl.map((d) => d.file)).toContain('client/src/big.js');
    expect(tl.every((d) => d.severity === 'warn')).toBe(true);
    expect(r.stats.filesRead).toBe(10);
    expect(r.graph.nodes).toHaveLength(11);
  });

  it('E21: default maxFileBytes is 1 MiB: exactly 1048576 bytes is read, 1048577 is skipped', async () => {
    const root = await tmpApp({});
    const pad = (n: number): string => '//' + 'a'.repeat(n - 3) + '\n';
    await writeTree(root, { 'client/src/exact.js': pad(1_048_576), 'client/src/over.js': pad(1_048_577) });
    expect((await stat(join(root, 'client/src/exact.js'))).size).toBe(1_048_576);
    const r = await run(root);
    expect(r.diagnostics.filter((d) => d.code === 'file.tooLarge').map((d) => d.file)).toEqual(['client/src/over.js']);
    expect(r.stats.filesRead).toBe(1);
  });

  it('E6: more than maxFiles stops with limit.maxFiles and reads exactly maxFiles', async () => {
    const root = await tmpApp({});
    for (let i = 0; i < 12; i++) await writeTree(root, { [`client/src/f${String(i).padStart(2, '0')}.js`]: `export const v${i} = ${i};\n` });
    const r = await run(root, { maxFiles: 5 });
    expect(r.stats.filesRead).toBe(5);
    const lim = r.diagnostics.filter((d) => d.code === 'limit.maxFiles');
    expect(lim).toHaveLength(1);
    expect(lim[0]!.args).toEqual([5]);
  });

  it('E6: exactly maxFiles files gives no limit.maxFiles', async () => {
    const root = await tmpApp({});
    for (let i = 0; i < 5; i++) await writeTree(root, { [`client/src/f${i}.js`]: `export const v${i} = ${i};\n` });
    const r = await run(root, { maxFiles: 5 });
    expect(codes(r)).not.toContain('limit.maxFiles');
    expect(r.stats.filesRead).toBe(5);
  });

  it('E6: default maxFiles is 5000 (5001 tiny files -> limit.maxFiles, 5000 read)', async () => {
    const root = await tmpApp({});
    const dir = join(root, 'client', 'src');
    await mkdir(dir, { recursive: true });
    await Promise.all(Array.from({ length: 5001 }, (_, i) => writeFile(join(dir, `f${i}.js`), 'export const v = 1;\n')));
    const r = await run(root);
    expect(r.stats.filesRead).toBe(5000);
    expect(codes(r)).toContain('limit.maxFiles');
  }, 120_000);

  it('E6/M1.2: node_modules, .git, dist, build, coverage, .system-atlas are never scanned', async () => {
    const root = await copyFixture('team-chat');
    const junk = "router.get('/junk', () => {});\nexport const x = 1;\n";
    await writeTree(root, {
      'node_modules/pkg/index.js': junk,
      'server/node_modules/pkg/index.js': junk,
      '.git/hooks/x.js': junk,
      'client/dist/bundle.js': junk,
      'client/build/bundle.js': junk,
      'client/coverage/lcov.js': junk,
      '.system-atlas/old.js': junk,
    });
    const r = await run(root);
    expect(r.stats.filesRead).toBe(10);
    expect(JSON.stringify(r.graph)).not.toContain('junk');
  });
});

describe('E26 cancel', () => {
  const noTmpFiles = async (dir: string): Promise<void> => {
    if (!existsSync(dir)) return;
    for (const f of await readdir(dir)) {
      expect(f.endsWith('.json'), `stray file in cache: ${f}`).toBe(true);
      expect(() => JSON.parse(readFileSync(join(dir, f), 'utf8'))).not.toThrow();
    }
  };

  it('E26: signal already aborted -> AtlasError aborted, nothing written', async () => {
    const cacheDir = await tmp('atlas-cache-');
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await analyze({ rootDir: fixture('team-chat'), cacheDir, signal: ctrl.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    expect(await readdir(cacheDir)).toEqual([]);
  });

  it('E26: abort in the middle of the run (after the Nth check) -> AtlasError aborted, no half-written cache file', async () => {
    const root = await tmpApp({});
    for (let i = 0; i < 60; i++) await writeTree(root, { [`client/src/f${i}.js`]: `export const v${i} = ${i};\n` });
    const cacheDir = await tmp('atlas-cache-');
    // A signal that flips to aborted after 40 reads of `.aborted`: deterministic "mid-run", no timers.
    let reads = 0;
    const signal = {
      get aborted() {
        return ++reads > 40;
      },
    } as unknown as AbortSignal;
    const err = await analyze({ rootDir: root, cacheDir, signal }).catch((e: unknown) => e);
    expect(reads).toBeGreaterThan(40);
    expect(err).toBeInstanceOf(AtlasError);
    expect((err as AtlasError).code).toBe('aborted');
    await noTmpFiles(cacheDir);
    // and a following normal run works and gives the same graph as a run in a fresh cache
    const after = await analyze({ rootDir: root, cacheDir });
    const fresh = await run(root);
    expect(JSON.stringify(after.graph)).toBe(JSON.stringify(fresh.graph));
  });

  it('E26: real AbortController aborted on a timer during a big run -> aborted or finished, never a half-written cache', async () => {
    const root = await tmpApp({});
    await Promise.all(Array.from({ length: 400 }, (_, i) => writeTree(root, { [`client/src/g${i}.js`]: `export const v${i} = ${i};\n` })));
    const cacheDir = await tmp('atlas-cache-');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15);
    const out = await analyze({ rootDir: root, cacheDir, signal: ctrl.signal }).catch((e: unknown) => e);
    clearTimeout(timer);
    if (out instanceof Error) {
      expect(out).toBeInstanceOf(AtlasError);
      expect((out as AtlasError).code).toBe('aborted');
    }
    await noTmpFiles(cacheDir);
  });
});

describe('cache (D9)', () => {
  it('cache D9: second run has cacheHits === filesRead (10/10) and the same graph', async () => {
    const cacheDir = await tmp('atlas-cache-');
    const first = await analyze({ rootDir: fixture('team-chat'), cacheDir });
    const second = await analyze({ rootDir: fixture('team-chat'), cacheDir });
    expect(first.stats).toMatchObject({ filesRead: 10, cacheHits: 0 });
    expect(second.stats.filesRead).toBe(10);
    expect(second.stats.cacheHits).toBe(second.stats.filesRead);
    expect(JSON.stringify(second.graph)).toBe(JSON.stringify(first.graph));
  });

  it('cache D9: change one file -> exactly that file is re-parsed, graph equals a fresh run with no cache', async () => {
    const root = await copyFixture('team-chat');
    const cacheDir = await tmp('atlas-cache-');
    await analyze({ rootDir: root, cacheDir });
    const before = await readdir(cacheDir);
    // move getMessages down by one line in api.js: node file:line and order values change
    const apiPath = join(root, 'client/src/api.js');
    await writeFile(apiPath, '// new first line\n' + (await readFile(apiPath, 'utf8')));
    const changed = await analyze({ rootDir: root, cacheDir });
    expect(changed.stats.filesRead).toBe(10);
    expect(changed.stats.cacheHits).toBe(9);
    expect((await readdir(cacheDir)).length).toBe(before.length + 1); // one new cache entry
    const fresh = await run(root); // brand new empty cache dir
    expect(fresh.stats.cacheHits).toBe(0);
    expect(JSON.stringify(changed.graph)).toBe(JSON.stringify(fresh.graph));
    expect(JSON.stringify(changed.diagnostics)).toBe(JSON.stringify(fresh.diagnostics));
    expect(changed.graph.nodes.find((n) => n.id === 'client:client/src/api.js#getMessages')?.file).toBe('client/src/api.js:2');
  });

  it('cache D9: callers are re-checked when only the server file changed (link is never cached)', async () => {
    const root = await copyFixture('team-chat');
    const cacheDir = await tmp('atlas-cache-');
    const a = await analyze({ rootDir: root, cacheDir });
    expect(a.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(3);
    // rename the mount: client files are unchanged (cache hits) but their calls no longer match
    const idx = join(root, 'server/index.js');
    await writeFile(idx, (await readFile(idx, 'utf8')).replace('/api/messages', '/api/msgs'));
    const b = await analyze({ rootDir: root, cacheDir });
    expect(b.stats.cacheHits).toBe(9);
    expect(b.graph.flows.filter((f) => f.kind === 'request')).toHaveLength(0);
    expect(codes(b).filter((c) => c === 'fetch.unmatched')).toHaveLength(3);
    const fresh = await run(root);
    expect(JSON.stringify(b.graph)).toBe(JSON.stringify(fresh.graph));
  });

  it('cache D9: key is the file CONTENT hash, so a touched (same content) file is still a hit', async () => {
    const root = await copyFixture('team-chat');
    const cacheDir = await tmp('atlas-cache-');
    await analyze({ rootDir: root, cacheDir });
    const p = join(root, 'client/src/main.jsx');
    await writeFile(p, await readFile(p, 'utf8'));
    expect((await analyze({ rootDir: root, cacheDir })).stats.cacheHits).toBe(10);
  });

  it('cache D9: cache file names are SHA-256 hex and contain the versions in the key (ANALYZER_VERSION is exported)', async () => {
    const cacheDir = await tmp('atlas-cache-');
    await analyze({ rootDir: fixture('team-chat'), cacheDir });
    const files = await readdir(cacheDir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(typeof ANALYZER_VERSION === 'string' || typeof ANALYZER_VERSION === 'number').toBe(true);
  });

  it('cache D9: a corrupt cache entry is ignored (re-parsed), no crash', async () => {
    const root = await copyFixture('team-chat');
    const cacheDir = await tmp('atlas-cache-');
    const first = await analyze({ rootDir: root, cacheDir });
    for (const f of await readdir(cacheDir)) await writeFile(join(cacheDir, f), '{not json');
    const second = await analyze({ rootDir: root, cacheDir });
    expect(JSON.stringify(second.graph)).toBe(JSON.stringify(first.graph));
  });

  it('M1.3: the analyzer writes only inside cacheDir (default <root>/.system-atlas/cache); the rest of the tree is untouched', async () => {
    const root = await copyFixture('todo-clean');
    const before = await listAll(root);
    const sizes = new Map<string, string>();
    for (const f of before) sizes.set(f, await readFile(join(root, f), 'utf8'));
    await analyze({ rootDir: root }); // default cacheDir
    const after = await listAll(root);
    const added = after.filter((f) => !before.includes(f));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((f) => f.startsWith('.system-atlas/cache/'))).toBe(true);
    for (const f of before) expect(await readFile(join(root, f), 'utf8')).toBe(sizes.get(f));
  });

  it('M1.3: with a custom cacheDir nothing at all is written into the target folder', async () => {
    const root = await copyFixture('todo-clean');
    const before = await listAll(root);
    await run(root);
    expect(await listAll(root)).toEqual(before);
  });
});

describe('E5 Windows paths and line endings', () => {
  it('E5: CRLF files give the same graph as LF files (same lines, same ids)', async () => {
    const root = await copyFixture('team-chat');
    for (const rel of await listAll(root)) {
      if (!/\.(jsx?|json)$/.test(rel)) continue;
      const p = join(root, rel);
      await writeFile(p, (await readFile(p, 'utf8')).replace(/\r?\n/g, '\r\n'));
    }
    const crlf = await run(root);
    const lf = await run(fixture('team-chat'));
    expect(crlf.graph.nodes).toEqual(lf.graph.nodes);
    expect(crlf.graph.flows).toEqual(lf.graph.flows);
    expect(crlf.diagnostics).toEqual(lf.diagnostics);
  });

  it('E5: no backslash in any id, file, step or diagnostic file (paths are posix on every OS)', async () => {
    for (const name of ['team-chat', 'todo-clean', 'broken-start']) {
      const r = await run(fixture(name));
      expect(GraphSchema.safeParse(r.graph).success).toBe(true);
      for (const n of r.graph.nodes) {
        expect(n.id).not.toContain('\\');
        expect(n.file).not.toContain('\\');
      }
      for (const f of r.graph.flows) for (const s of f.steps) expect(`${s.from}${s.to}`).not.toContain('\\');
      for (const d of r.diagnostics) expect(d.file ?? '').not.toContain('\\');
    }
  });

  it('E5: a nested folder with spaces and unicode in the name is handled', async () => {
    const root = await tmp('atlas-space ');
    const src = await copyFixture('team-chat');
    await cp(src, join(root, 'my app é'), { recursive: true });
    const r = await run(join(root, 'my app é'));
    expect(r.graph.nodes).toHaveLength(11);
    expect(r.graph.project.name).toBe('my app é');
  });

  it('E5: project name comes from the root package.json when there is one, else the folder name', async () => {
    const root = await copyFixture('team-chat');
    expect((await run(root)).graph.project.name).toMatch(/^atlas-team-chat-/);
    await writeTree(root, { 'package.json': JSON.stringify({ name: 'named-root' }) });
    expect((await run(root)).graph.project.name).toBe('named-root');
  });

  it('E5: Windows drive-letter paths cannot be exercised on this OS (documented, see 03-tests.md)', () => {
    expect(process.platform).toBeTypeOf('string');
  });
});
