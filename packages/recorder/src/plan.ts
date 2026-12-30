import { lstat, open, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { RunConfigSchema } from '@system-atlas/schema';
import type { Diagnostic } from '@system-atlas/schema';

// planStart (M3-3): how to start the app. Reads `.system-atlas/run.json` from the user's ORIGINAL folder and
// package.json files next to it. It only reads files, it never runs anything.
// Everything is relative to the project root with "/" (posix), so the same plan works in the working copy.

export interface AppProcess {
  name: string;
  cwd: string; // relative to the project root
  entry: string; // JS file, relative to the project root. Started as `process.execPath <entry> ...args`
  args: string[];
  port: number;
  readyPath: string;
  trace: boolean; // false = started without the span hook (A-M3-13)
}
export interface StartPlan {
  processes: AppProcess[];
  baseUrl: string;
  source: 'run.json' | 'recipe';
}

const MAX_JSON_BYTES = 256 * 1024;
// a script token: plain letters, digits and a few signs. No quote, space, $, `, ;, |, &, <, >, (, ), *, ?, {, }, \, ~, !, #, %.
const TOKEN = /^[A-Za-z0-9_@+=:,./-]+$/;
const BIN_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const unsupported = (arg: string): Diagnostic => ({ code: 'app.unsupported', severity: 'error', args: [arg] });

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > MAX_JSON_BYTES) return undefined;
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

async function looksLikeNodeScript(path: string): Promise<boolean> {
  if (/\.(?:m?js|cjs)$/.test(path)) return true;
  let fh;
  try {
    fh = await open(path, 'r');
    const buf = Buffer.alloc(128);
    const { bytesRead } = await fh.read(buf, 0, 128, 0);
    const first = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? '';
    return first.startsWith('#!') && /\bnode\b/.test(first);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** `<bin> [args]`: the bin of a package in `<root>/node_modules` (the same folder the copy mirrors). */
async function resolveBin(rootDir: string, bin: string): Promise<string | undefined> {
  if (!BIN_NAME.test(bin)) return undefined;
  const pkgDir = join(rootDir, 'node_modules', ...bin.split('/'));
  const pkg = (await readJson(join(pkgDir, 'package.json'))) as { bin?: unknown } | undefined;
  if (pkg === undefined || pkg === null || typeof pkg !== 'object') return undefined;
  const short = bin.includes('/') ? bin.slice(bin.indexOf('/') + 1) : bin;
  const field = pkg.bin;
  const rel = typeof field === 'string' ? field : field !== null && typeof field === 'object' ? (field as Record<string, unknown>)[short] : undefined;
  if (typeof rel !== 'string' || rel === '' || rel.includes('\\')) return undefined;
  const clean = posix.normalize(rel);
  if (clean.startsWith('..') || posix.isAbsolute(clean)) return undefined;
  if (!(await isRegularFile(join(pkgDir, ...clean.split('/'))))) return undefined;
  if (!(await looksLikeNodeScript(join(pkgDir, ...clean.split('/'))))) return undefined;
  return posix.join('node_modules', ...bin.split('/'), clean);
}

/** Turn the script text into an entry + args, or undefined when it is not one of the two allowed forms. */
async function parseScript(
  rootDir: string,
  cwd: string,
  text: string,
): Promise<{ entry: string; args: string[] } | undefined> {
  if (/[\r\n]/.test(text)) return undefined; // A-M3-2: a line break is a shell form
  const tokens = text.trim().split(/\s+/);
  if (tokens.length === 0 || tokens.some((t) => !TOKEN.test(t))) return undefined;
  const [first, ...rest] = tokens as [string, ...string[]];
  if (first === 'node') {
    const [file, ...args] = rest;
    if (file === undefined || file.startsWith('-') || file.includes('=')) return undefined; // node flags can load code
    const entry = posix.normalize(posix.join(cwd, file));
    if (entry.startsWith('..') || posix.isAbsolute(entry) || file.startsWith('/')) return undefined;
    if (!(await isRegularFile(join(rootDir, ...entry.split('/'))))) return undefined;
    return { entry, args };
  }
  if (first.includes('=')) return undefined; // `NAME=value cmd` is a shell form
  const entry = await resolveBin(rootDir, first);
  return entry === undefined ? undefined : { entry, args: rest };
}

export async function planStart(rootDir: string): Promise<StartPlan | Diagnostic> {
  const raw = await readJson(join(rootDir, '.system-atlas', 'run.json'));
  if (raw === undefined) return unsupported('run.json');
  const parsed = RunConfigSchema.safeParse(raw);
  if (!parsed.success) return unsupported('run.json');
  const config = parsed.data;
  // A-M3-6: baseUrl is the browser origin allowlist later, so it is NOT a free URL: exactly http://127.0.0.1:<port of one process>.
  if (!config.processes.some((p) => config.baseUrl === `http://127.0.0.1:${p.port}`)) return unsupported('baseUrl');

  // A-M3-19: names are used as keys (RunningApp.spansFiles), so case-only twins are refused (the same name on Windows and macOS)
  if (new Set(config.processes.map((p) => p.name.toLowerCase())).size !== config.processes.length) return unsupported('name');

  const processes: AppProcess[] = [];
  for (const p of config.processes) {
    const cwd = posix.normalize(p.cwd.replace(/\\/g, '/')).replace(/^\.$/, '');
    const cwdOk = await lstat(join(rootDir, ...cwd.split('/').filter(Boolean))).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (!cwdOk) return unsupported('run.json');
    const pkg = (await readJson(join(rootDir, ...cwd.split('/').filter(Boolean), 'package.json'))) as
      | { scripts?: Record<string, unknown> }
      | undefined;
    const text = pkg?.scripts !== undefined && pkg.scripts !== null && typeof pkg.scripts === 'object' ? pkg.scripts[p.script] : undefined;
    if (typeof text !== 'string') return unsupported(p.script);
    const parsedScript = await parseScript(rootDir, cwd, text);
    if (parsedScript === undefined) return unsupported(p.script);
    processes.push({
      name: p.name,
      cwd,
      entry: parsedScript.entry,
      args: parsedScript.args,
      port: p.port,
      readyPath: p.readyPath ?? '/',
      trace: p.trace !== false,
    });
  }
  return { processes, baseUrl: config.baseUrl, source: 'run.json' };
}
