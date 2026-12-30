import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Diagnostic } from '@system-atlas/schema';

export type RunnerName = 'vitest' | 'jest';

export interface RunnerInfo {
  runner: RunnerName | null;
  entry: string | null;
  reasons: Diagnostic[];
}

const MAX_PACKAGE_JSON_BYTES = 1_048_576;
// Test runners we know by name but do not run (runner.unsupported names them).
const OTHER_RUNNERS = ['react-scripts', 'mocha', 'ava', 'tap', 'jasmine', 'karma', 'playwright', 'cypress', 'uvu', 'tape'];

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Does `<rootDir>/node_modules` exist? If not: does any parent folder have one (workspace layout, E32)? */
export async function nodeModulesState(rootAbs: string): Promise<'here' | 'ancestor' | 'none'> {
  if (await isDir(join(rootAbs, 'node_modules'))) return 'here';
  let dir = rootAbs;
  for (;;) {
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
    if (await isDir(join(dir, 'node_modules'))) return 'ancestor';
  }
  return 'none';
}

interface PackageJson {
  deps: Set<string>;
  testScript: string;
}

async function readPackageJson(rootAbs: string): Promise<PackageJson | undefined> {
  let text: string;
  try {
    const path = join(rootAbs, 'package.json');
    const s = await stat(path);
    if (!s.isFile() || s.size > MAX_PACKAGE_JSON_BYTES) return undefined;
    text = await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const o = json as Record<string, unknown>;
  const deps = new Set<string>();
  for (const field of ['dependencies', 'devDependencies']) {
    const v = o[field];
    if (typeof v === 'object' && v !== null) for (const k of Object.keys(v)) deps.add(k);
  }
  const scripts = o['scripts'];
  const test = typeof scripts === 'object' && scripts !== null ? (scripts as Record<string, unknown>)['test'] : undefined;
  return { deps, testScript: typeof test === 'string' ? test : '' };
}

function unsupported(name: string): RunnerInfo {
  return { runner: null, entry: null, reasons: [{ code: 'runner.unsupported', severity: 'error', args: [name] }] };
}

/** Which of vitest / jest does the project use? Reads package.json only. Never installs, never runs anything. */
function pick(pkg: PackageJson): RunnerName | { unsupported: string } {
  // CRA's wrapper hides jest behind its own config: not supported, whatever else is declared
  if (pkg.deps.has('react-scripts')) return { unsupported: 'react-scripts' };
  const hasVitest = pkg.deps.has('vitest');
  const hasJest = pkg.deps.has('jest');
  if (hasVitest && hasJest) {
    // the one named in scripts.test (first mention wins), else vitest (A7)
    const v = pkg.testScript.search(/\bvitest\b/);
    const j = pkg.testScript.search(/\bjest\b/);
    return j !== -1 && (v === -1 || j < v) ? 'jest' : 'vitest';
  }
  if (hasVitest) return 'vitest';
  if (hasJest) return 'jest';
  const other = OTHER_RUNNERS.find((n) => pkg.deps.has(n));
  if (other) return { unsupported: other };
  const word = pkg.testScript.match(/^\s*([\w@./-]+)/)?.[1];
  return { unsupported: word ?? 'none' };
}

/** Resolve the JS entry of the runner from the target's own node_modules (bin of its package.json). */
async function resolveEntry(rootAbs: string, runner: RunnerName): Promise<string | null> {
  const pkgDir = join(rootAbs, 'node_modules', runner);
  try {
    const json: unknown = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
    if (typeof json !== 'object' || json === null) return null;
    const bin = (json as Record<string, unknown>)['bin'];
    const rel = typeof bin === 'string' ? bin : typeof bin === 'object' && bin !== null ? (bin as Record<string, unknown>)[runner] : undefined;
    if (typeof rel !== 'string' || rel === '') return null;
    const entry = resolve(pkgDir, rel);
    const r = relative(pkgDir, entry);
    if (r === '' || r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return null; // bin must stay inside the package
    return (await stat(entry)).isFile() ? entry : null;
  } catch {
    return null;
  }
}

export async function detectRunner(rootDir: string, forced?: RunnerName): Promise<RunnerInfo> {
  const rootAbs = resolve(rootDir);
  let runner: RunnerName;
  if (forced) {
    runner = forced;
  } else {
    const pkg = await readPackageJson(rootAbs);
    if (!pkg) return unsupported('none');
    const picked = pick(pkg);
    if (typeof picked !== 'string') return unsupported(picked.unsupported);
    runner = picked;
  }
  const entry = await resolveEntry(rootAbs, runner);
  if (entry === null && (await isDir(join(rootAbs, 'node_modules')))) {
    // node_modules is there but the runner package is not
    return { runner, entry: null, reasons: [{ code: 'deps.missing', severity: 'error', args: [runner] }] };
  }
  return { runner, entry, reasons: [] };
}

