import { mkdir } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import type { Diagnostic } from '@system-atlas/schema';

// The child gets exactly this environment (M2-4, R-b). Everything else is dropped.
// Values of the parent's allowlisted variables are never stored in a result.

export interface ChildEnv {
  env: Record<string, string>;
  diagnostics: Diagnostic[];
}

const FROM_PARENT = ['PATH', 'SystemRoot', 'LANG', 'LC_ALL'] as const;

/** The allowlisted variables that really come from the parent (their values must never show up in a result). */
export function parentAllowlisted(parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FROM_PARENT) {
    if (name === 'SystemRoot' && process.platform !== 'win32') continue;
    const v = parentEnv[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}

// A-17: on Windows the OS adds identity variables to every child and the runner cannot remove them
// (SYSTEMDRIVE, WINDIR, USERNAME, USERDOMAIN, LOGONSERVER; on macOS __CF_USER_TEXT_ENCODING).
// HOMEDRIVE and HOMEPATH we set ourselves, so tools that read them instead of USERPROFILE land in the copy.
const WIN_IDENTITY = ['USERNAME', 'USERDOMAIN', 'LOGONSERVER'] as const;

/** Parent values that must be redacted: the allowlisted ones, plus (Windows only) the identity ones. Never passed to the child. */
export function parentRedactable(parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out = parentAllowlisted(parentEnv);
  if (process.platform === 'win32') {
    for (const name of WIN_IDENTITY) {
      const v = parentEnv[name];
      if (v !== undefined) out[name] = v;
    }
  }
  return out;
}

/** Split a Windows path into HOMEDRIVE ("C:") and HOMEPATH ("\\x\\y"). Returns undefined for UNC or drive-less paths. */
export function homeDriveAndPath(dir: string): { homeDrive: string; homePath: string } | undefined {
  try {
    const { root } = win32.parse(dir);
    if (!/^[A-Za-z]:[\\/]?$/.test(root)) return undefined;
    const homeDrive = root.slice(0, 2);
    const rest = dir.slice(homeDrive.length);
    if (!/^[\\/]/.test(rest)) return undefined;
    return { homeDrive, homePath: rest.replace(/\//g, '\\') };
  } catch {
    return undefined;
  }
}

export async function buildChildEnv(
  copyDir: string,
  callerEnv: Record<string, string> | undefined,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<ChildEnv> {
  const home = join(copyDir, '.atlas', 'home');
  const tmp = join(copyDir, '.atlas', 'tmp');
  await mkdir(home, { recursive: true });
  await mkdir(tmp, { recursive: true });

  const env: Record<string, string> = {};
  Object.assign(env, parentAllowlisted(parentEnv));
  env['NODE_ENV'] = 'test';
  env['CI'] = 'true';
  env['NO_COLOR'] = '1';
  env['FORCE_COLOR'] = '0';
  env['HOME'] = home;
  env['USERPROFILE'] = home;
  if (process.platform === 'win32') {
    const hd = homeDriveAndPath(home);
    if (hd) {
      env['HOMEDRIVE'] = hd.homeDrive;
      env['HOMEPATH'] = hd.homePath;
    }
  }
  env['TMPDIR'] = tmp;
  env['TEMP'] = tmp;
  env['TMP'] = tmp;

  const diagnostics: Diagnostic[] = [];
  for (const [name, value] of Object.entries(callerEnv ?? {})) {
    // NODE_OPTIONS can load code (--require, --import): never passed, whatever the case (Windows names are case-insensitive)
    if (name.toUpperCase() === 'NODE_OPTIONS') {
      diagnostics.push({ code: 'env.refused', severity: 'info', args: ['NODE_OPTIONS'] });
      continue;
    }
    env[name] = value;
  }
  return { env, diagnostics };
}
