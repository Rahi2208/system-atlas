import { posix, relative, sep } from 'node:path';

export const SOURCE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];

// Folders the analyzer never looks into.
export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.system-atlas',
  'coverage',
]);

export function toPosix(p: string): string {
  return sep === '\\' ? p.split(sep).join('/') : p;
}

export function relPosix(root: string, abs: string): string {
  return toPosix(relative(root, abs));
}

export function isUnder(file: string, dir: string): boolean {
  return dir === '.' || file === dir || file.startsWith(`${dir}/`);
}

export function hasSourceExtension(name: string): boolean {
  return SOURCE_EXTENSIONS.some((e) => name.endsWith(e));
}

// Plain string compare, same result on every OS and locale.
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function dirOf(file: string): string {
  const d = posix.dirname(file);
  return d === '' ? '.' : d;
}
