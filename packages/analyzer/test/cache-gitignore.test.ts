import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { analyze } from '../src/index.ts';
import { cleanupTmpAfterAll, tmp, tmpApp } from './helpers.ts';

cleanupTmpAfterAll();

const git = promisify(execFile);
const cachePath = (root: string): string => join(root, '.system-atlas', 'cache');
const project = () => tmpApp({ 'client/src/api.js': "export const load = () => fetch('/items');" });

it('ignores the default cache in Git, including after a warm analysis recreates the ignore file', async () => {
  const root = await project();
  const cache = cachePath(root);
  await git('git', ['init', '--quiet'], { cwd: root });
  const cold = await analyze({ rootDir: root });
  expect(await readFile(join(cache, '.gitignore'), 'utf8')).toBe('*\n');
  const { stdout } = await git('git', ['status', '--porcelain', '--untracked-files=all', '--', '.system-atlas'], { cwd: root });
  expect(stdout).toBe('');

  await rm(join(cache, '.gitignore'));
  const warm = await analyze({ rootDir: root });
  expect(warm.stats.cacheHits).toBe(cold.stats.filesRead);
  expect(await readFile(join(cache, '.gitignore'), 'utf8')).toBe('*\n');
});

it('leaves an existing ignore file untouched', async () => {
  const root = await project();
  const cache = cachePath(root);
  await mkdir(cache, { recursive: true });
  await writeFile(join(cache, '.gitignore'), '*.json\n');
  await analyze({ rootDir: root });
  expect(await readFile(join(cache, '.gitignore'), 'utf8')).toBe('*.json\n');
});

it('leaves an explicit cache directory untouched apart from facts, even at the default path', async () => {
  const root = await project();
  const cacheDir = cachePath(root);
  await analyze({ rootDir: root, cacheDir });
  expect(await readdir(cacheDir)).toEqual([expect.stringMatching(/\.json$/)]);
});

it('does not create a cache directory for a project with no source files', async () => {
  const root = await tmpApp({});
  await analyze({ rootDir: root });
  await expect(lstat(cachePath(root))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not write an ignore file when the default cache is disabled', async ({ skip }) => {
  const root = await project();
  const outside = await tmp();
  await mkdir(join(root, '.system-atlas'));
  try {
    await symlink(outside, cachePath(root), 'junction');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return skip('symlinks unavailable');
    throw err;
  }

  const result = await analyze({ rootDir: root });
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'cache.disabled' }));
  expect(await readdir(outside)).toEqual([]);
});

it('leaves an existing ignore symlink and its target unchanged', async ({ skip }) => {
  const root = await project();
  const cache = cachePath(root);
  const target = join(await tmp(), 'user-file');
  await mkdir(cache, { recursive: true });
  await writeFile(target, 'user content');
  const ignore = join(cache, '.gitignore');
  try {
    await symlink(target, ignore, 'file');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return skip('symlinks unavailable');
    throw err;
  }
  await analyze({ rootDir: root });
  expect((await lstat(ignore)).isSymbolicLink()).toBe(true);
  expect(await readFile(target, 'utf8')).toBe('user content');
});
