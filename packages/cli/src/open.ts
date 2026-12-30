import { spawn as realSpawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';

/** The only shape of URL that is ever opened: loopback, a port, an empty path, and the token as a fragment (43 base64url characters). */
export const URL_PATTERN: RegExp = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/#t=[A-Za-z0-9_-]{43}$/;

export interface OpenDeps {
  spawn?: typeof realSpawn;
  platform?: NodeJS.Platform;
  /** where SystemRoot is read (default: process.env) */
  env?: NodeJS.ProcessEnv;
}

/**
 * Absolute path of cmd.exe. For a bare name Windows looks in the current folder first, and the CLI's current folder can be the project
 * being analyzed (a cmd.exe planted there would run). SystemRoot counts only as an absolute path with a drive letter; anything else
 * (empty, relative, root- or drive-relative, UNC) falls back to C:\Windows.
 */
function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  const root = env['SystemRoot'];
  const base = typeof root === 'string' && /^[A-Za-z]:[\\/]/.test(root) ? root : 'C:\\Windows';
  return win32.join(base, 'System32', 'cmd.exe');
}

/**
 * Open the default browser. Only a URL matching URL_PATTERN (and a port up to 65535) ever reaches `spawn`, and `spawn` never uses a shell.
 * Resolves true when a process was started, false otherwise. Never throws.
 */
export function openBrowser(url: unknown, deps: OpenDeps = {}): Promise<boolean> {
  try {
    if (typeof url !== 'string' || !URL_PATTERN.test(url)) return Promise.resolve(false);
    const port = Number(/^http:\/\/127\.0\.0\.1:([0-9]+)\//.exec(url)?.[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
    const platform = deps.platform ?? process.platform;
    const spawn = deps.spawn ?? realSpawn;
    const win = platform === 'win32';
    const [cmd, args]: [string, string[]] = win
      ? [windowsCmdPath(deps.env ?? process.env), ['/d', '/s', '/c', 'start', '', url]]
      : platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
    // Windows: also start from the temp folder, not from the (maybe analyzed) current folder
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, shell: false, ...(win ? { cwd: tmpdir() } : {}) });
    child.on('error', () => undefined); // xdg-open missing: a warning at most, never a crash
    child.unref();
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}
