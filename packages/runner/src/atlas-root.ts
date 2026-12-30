import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// N-6 (M4.1): the same as packages/recorder/src/atlas-root.ts, for the package `@system-atlas/runner`. If no root is found there is no rule (fails open).
// A-M3-51: the absolute root of the tool's OWN install. The hook's dependencies (`require-in-the-middle`, ...) show up in an
// app's stderr stack, and those frames hold absolute paths of this machine. The redactor turns that root into `<atlas>`.
// Computed from `import.meta.url` of this module (never from `process.cwd()`).

/** pure part (testable): from the runner package root to the install root. */
export function installRootOf(pkgRoot: string): string {
  const norm = pkgRoot.replace(/\\/g, '/');
  const at = norm.indexOf('/node_modules/');
  // installed as a dependency: the OUTERMOST `node_modules` folder (the pnpm store lives under it too)
  if (at > 0) return pkgRoot.slice(0, at + '/node_modules'.length);
  // a workspace checkout: `<root>/packages/runner` -> `<root>`
  const m = pkgRoot.match(/^(.*?)[\\/]packages[\\/][^\\/]+[\\/]?$/);
  return m?.[1] !== undefined && m[1] !== '' ? m[1] : pkgRoot;
}

function packageRoot(from: string): string | undefined {
  let dir = from;
  for (let i = 0; i < 12; i++) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      try {
        if ((JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown }).name === '@system-atlas/runner') return dir;
      } catch {
        // not readable: keep walking
      }
    }
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
  return undefined;
}

let cached: string[] | undefined;
/** the install root to redact (the redactor adds its realpath itself); empty when it cannot be found */
export function atlasRoots(): string[] {
  if (cached) return cached;
  let out: string[] = [];
  try {
    const pkg = packageRoot(dirname(fileURLToPath(import.meta.url)));
    if (pkg !== undefined) out = [installRootOf(pkg)];
  } catch {
    // no root known: no rule
  }
  cached = out;
  return out;
}
