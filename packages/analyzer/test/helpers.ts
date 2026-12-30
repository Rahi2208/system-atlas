import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { analyze } from '../src/index.ts';
import type { AnalyzeOptions, AnalyzeResult } from '../src/index.ts';

export const FIXTURES = fileURLToPath(new URL('../../../fixtures/', import.meta.url));
export const fixture = (name: string): string => join(FIXTURES, name);

const made: string[] = [];

/** Make an empty temp dir. All temp dirs are removed after the test file. */
export async function tmp(prefix = 'atlas-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

export function cleanupTmpAfterAll(): void {
  afterAll(async () => {
    await Promise.all(made.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
}

/** Write files (relative posix path -> text) under root. */
export async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, ...rel.split('/'));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
}

/** Copy a fixture to a temp dir (without any .system-atlas cache). */
export async function copyFixture(name: string): Promise<string> {
  const dir = await tmp(`atlas-${name}-`);
  await cp(fixture(name), dir, {
    recursive: true,
    filter: (src) => !src.includes('.system-atlas') && !src.includes('node_modules'),
  });
  return dir;
}

export const clientPkg = JSON.stringify({ name: 'c', dependencies: { react: '^18.0.0' } });
export const serverPkg = JSON.stringify({ name: 's', dependencies: { express: '^4.0.0' } });

/** A tiny React + Express app in a temp dir: client/ + server/ layout. `files` are added on top. */
export async function tmpApp(files: Record<string, string>): Promise<string> {
  const root = await tmp('atlas-app-');
  await writeTree(root, { 'client/package.json': clientPkg, 'server/package.json': serverPkg, ...files });
  return root;
}

/** analyze with a cache dir outside the target, so tests never write into fixtures. */
export async function run(rootDir: string, extra: Partial<AnalyzeOptions> = {}): Promise<AnalyzeResult> {
  const cacheDir = extra.cacheDir ?? (await tmp('atlas-cache-'));
  return analyze({ rootDir, cacheDir, ...extra });
}

/** Result without `ms` (the only non-deterministic field) as one string. */
export const canonical = (r: AnalyzeResult): string =>
  JSON.stringify({ graph: r.graph, diagnostics: r.diagnostics, stats: { ...r.stats, ms: 0 } });

export const codes = (r: AnalyzeResult): string[] => r.diagnostics.map((d) => d.code);

/** All file paths below dir, posix, sorted. */
export async function listAll(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, prefix: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), rel);
      else out.push(rel);
    }
  }
  await walk(dir, '');
  return out.sort();
}
