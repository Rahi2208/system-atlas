import { execFile } from 'node:child_process';
import type { ExecFileOptionsWithBufferEncoding } from 'node:child_process';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

// The one place that runs git (M4.4, F3..F5). `execFile` only (no shell), a fixed argument list per call, an ALLOW-LIST environment,
// a time limit and an output cap per call, and the same safety overrides on EVERY call. git's own output (stdout of a failed call, stderr)
// is untrusted and never leaves this file: the caller gets a Buffer on success, or a short reason code on failure.

export const GIT_TIMEOUT_MS = 20_000;
export const GIT_MAX_BYTES = 1024 * 1024;

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
/** `-c` overrides in front of the subcommand of every call */
export const GIT_OVERRIDES: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.untrackedCache=false',
  // B3 (A-M4.4-29): with a split index git writes `.git/sharedindex.<sha>` even when the index is a temp file (GIT_INDEX_FILE); F3 allows only objects + one ref
  '-c',
  'core.splitIndex=false',
  '-c',
  'core.sshCommand=',
  '-c',
  'protocol.allow=never',
];
/** the only variables copied from the parent process; nothing else (no GIT_*, no secrets) */
const ENV_ALLOW = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'] as const;

/** `hooks` = (only from runGitGuarded) the list of config hooks could not be read for certain, so the call was NOT started */
export type GitFailure = 'missing' | 'exit' | 'timeout' | 'big' | 'other' | 'hooks';
export type GitResult = { ok: true; out: Buffer } | { ok: false; reason: GitFailure; status: number | null };

/** test seam: the real `execFile` by default */
export interface GitDeps {
  execFile?: typeof execFile;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface GitCall {
  /** the folder git runs in */
  cwd: string;
  /** the subcommand and its arguments (the overrides are put in front here) */
  args: readonly string[];
  /** bytes for stdin */
  input?: Buffer;
  /** extra variables WE set (index file, identity); never anything from the parent beyond the allow-list */
  extraEnv?: Readonly<Record<string, string>>;
  maxBytes?: number;
}

export function gitEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_OPTIONAL_LOCKS'] = '0';
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  return env;
}

/**
 * I-1: the entries of a Windows PATH. Paired double quotes are removed. A `;` between quotes belongs to the folder name only when the
 * quotes wrap the whole entry, so a stray quote cannot pair up with a quote of a later entry.
 * An entry with a quote that has no partner is dropped (a Windows name cannot hold a quote); the entries after it are still read.
 */
const winPathEntries = (pathEnv: string): string[] =>
  (pathEnv.match(/(?<=^|;)"[^"]*"(?=;|$)|(?:"[^";]*"|[^;])+/g) ?? []).map((e) => e.replace(/"([^"]*)"/g, '$1')).filter((e) => !e.includes('"'));

/**
 * M-5: the absolute path of git, from the absolute entries of PATH only (empty, `.`, `..` and relative entries are skipped, so a
 * `git` / `git.exe` in the project folder is never picked). An `existsFile` that throws means "not here". null = not found.
 */
export function resolveGit(pathEnv: string | undefined, platform: NodeJS.Platform, existsFile: (p: string) => boolean): string | null {
  if (!pathEnv) return null;
  const win = platform === 'win32';
  const p = win ? win32 : posix;
  const names = win ? ['git.exe', 'git.com'] : ['git'];
  for (const entry of win ? winPathEntries(pathEnv) : pathEnv.split(':')) {
    if (entry === '' || entry === '.' || entry === '..') continue;
    if (win ? !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry) : !entry.startsWith('/')) continue;
    for (const name of names) {
      const candidate = p.join(entry, name);
      try {
        if (existsFile(candidate)) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

const isFile = (f: string): boolean => {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
};
const gitCache = new Map<string, string | null>(); // keyed by the PATH string
function gitPath(): string | null {
  const key = process.env['PATH'] ?? '';
  if (!gitCache.has(key)) gitCache.set(key, resolveGit(key, process.platform, isFile));
  return gitCache.get(key) ?? null;
}

export function runGit(call: GitCall, deps: GitDeps = {}): Promise<GitResult> {
  const run = deps.execFile ?? execFile;
  const options: ExecFileOptionsWithBufferEncoding = {
    cwd: call.cwd,
    env: gitEnv(call.extraEnv),
    encoding: 'buffer',
    timeout: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: call.maxBytes ?? deps.maxBytes ?? GIT_MAX_BYTES,
    killSignal: 'SIGKILL',
    windowsHide: true,
  };
  const exe = gitPath();
  if (exe === null) return Promise.resolve({ ok: false, reason: 'missing', status: null });
  return new Promise((resolve) => {
    let child;
    try {
      child = run(exe, [...GIT_OVERRIDES, ...call.args], options, (err, stdout) => {
        if (!err) {
          resolve({ ok: true, out: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        if (e.code === 'ENOENT') resolve({ ok: false, reason: 'missing', status: null });
        else if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ ok: false, reason: 'big', status: null });
        else if (e.killed === true) resolve({ ok: false, reason: 'timeout', status: null });
        else if (typeof e.code === 'number') resolve({ ok: false, reason: 'exit', status: e.code });
        else resolve({ ok: false, reason: 'other', status: null });
      });
    } catch {
      resolve({ ok: false, reason: 'other', status: null });
      return;
    }
    child.stdin?.on('error', () => undefined); // git may exit before it reads stdin
    child.stdin?.end(call.input);
  });
}

/**
 * u10 (F3): since git 2.54 a hook can be defined in CONFIG (`hook.<name>.event` + `hook.<name>.command`), and `core.hooksPath` does not
 * stop it; only `hook.<name>.enabled=false` does. So before a call the names are read from the effective config of `cwd` (includes and
 * includeIf followed, all scopes), by this same git through `runGit` (same allow-list env, same overrides), and each one is switched off in
 * the env of the real call with `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` (not `-c`: a name with `=`, a space, a
 * dot or unicode stays one key). Read again for every call and never cached, so a list is never reused for another repo or another
 * call. This is NOT a lock: a config change by another process between this read and the real call is not covered (outside F3, whose
 * threat is the static content of the user's repo and config; a process that can write the config can already run anything as the user).
 *
 * u16 (T6, macOS): ALL keys are listed (`--list`) and the hook keys are picked here, byte by byte. The old read (`--get-regexp '^hook\.'`)
 * left the choice to the system's pattern matcher, and its exit 1 meant "no hook". On macOS (git 2.56.1, CI run 47321403566) that search
 * answers exit 1 for a hook whose name holds an overlong UTF-8 encoding, while `--list` shows the key, so that hook stayed on. Now any exit code other
 * than 0 stops the call (`hooks`), and the list must hold the keys of our own `-c` overrides: a sanity check that git answered with the
 * full list (it can not prove that every scope was read).
 */
export const HOOK_LIST_ARGS: readonly string[] = ['config', '--null', '--name-only', '--list'];
/** the keys of our `-c` overrides as git lists them (section and variable in lower case) */
export const OVERRIDE_KEYS: readonly string[] = GIT_OVERRIDES.filter((_, i) => i % 2 === 1).map((kv) => kv.slice(0, kv.indexOf('=')).toLowerCase());
const HOOK_KEY = 'hook.';
const HOOK_PREFIX = Buffer.from(HOOK_KEY);
async function hookOffEnv(cwd: string, deps: GitDeps): Promise<{ env: Record<string, string> } | { fail: GitResult }> {
  const r = await runGit({ cwd, args: HOOK_LIST_ARGS }, deps);
  if (!r.ok) return { fail: r.reason === 'missing' ? r : { ok: false, reason: 'hooks', status: null } };
  const bad = { fail: { ok: false, reason: 'hooks', status: null } } as const;
  const out = r.out;
  if (out.length === 0 || out[out.length - 1] !== 0) return bad;
  const keys: Buffer[] = [];
  for (let start = 0, i = 0; i < out.length; i++) {
    if (out[i] === 0) {
      keys.push(out.subarray(start, i));
      start = i + 1;
    }
  }
  const listed = new Set(keys.map((k) => k.toString('latin1')));
  if (!OVERRIDE_KEYS.every((k) => listed.has(k))) return bad;
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const names = new Set<string>();
  for (const raw of keys) {
    if (!raw.subarray(0, HOOK_PREFIX.length).equals(HOOK_PREFIX)) continue; // another key: not ours to read, whatever its bytes
    // a name that is not valid UTF-8 can not be written exactly as an env string, so it can not be switched off for certain: stop (B1)
    let key: string;
    try {
      key = utf8.decode(raw);
    } catch {
      return bad;
    }
    // `hook.<name>.<variable>`; a key with one dot only (`hook.jobs`) names no hook; the name may hold dots, `=`, spaces, unicode
    const last = key.lastIndexOf('.');
    if (last > HOOK_PREFIX.length - 1) names.add(key.slice(HOOK_PREFIX.length, last));
  }
  const env: Record<string, string> = {};
  let n = 0;
  for (const name of names) {
    env[`GIT_CONFIG_KEY_${n}`] = `hook.${name}.enabled`;
    env[`GIT_CONFIG_VALUE_${n}`] = 'false';
    n++;
  }
  if (n > 0) env['GIT_CONFIG_COUNT'] = String(n);
  return { env };
}

/** every git call of the fixer that can write (and so fire a hook) goes through this, never through `runGit` directly (wiring test) */
export async function runGitGuarded(call: GitCall, deps: GitDeps = {}): Promise<GitResult> {
  const off = await hookOffEnv(call.cwd, deps);
  if ('fail' in off) return off.fail;
  // ours are set last, and no other GIT_CONFIG_* of a caller is passed: nothing can undo the switch-off
  const extra = Object.fromEntries(Object.entries(call.extraEnv ?? {}).filter(([k]) => !k.startsWith('GIT_CONFIG_')));
  return runGit({ ...call, extraEnv: { ...extra, ...off.env } }, deps);
}

export const isHex40 = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);
/** exactly one 40-hex id and a newline; anything else is not trusted */
export function parseId(out: Buffer): string | null {
  const m = out.toString('latin1').match(/^([0-9a-f]{40})\n?$/);
  return m ? m[1]! : null;
}
