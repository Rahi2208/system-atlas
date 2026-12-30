// A-17 unit tests (Linux-runnable). Expected values come from the spec text of A-17, not from the code.
// process.platform is stubbed to 'win32' the same way semantics.test.ts and taskkill.test.ts do, and always restored.
// These prove the logic only. The real Windows child env is proven by the Windows CI job, not here.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildChildEnv, homeDriveAndPath, parentRedactable } from '../src/env.ts';
import { createRedactor } from '../src/redact.ts';

async function onPlatform<T>(platform: string, fn: () => Promise<T> | T): Promise<T> {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

describe('A-17 (b) homeDriveAndPath (pure, fake Windows paths)', () => {
  it('A-17b: backslash path gives drive with colon and the rest starting with a backslash', () => {
    expect(homeDriveAndPath('C:\\Users\\x\\.atlas\\home')).toEqual({ homeDrive: 'C:', homePath: '\\Users\\x\\.atlas\\home' });
  });
  it('A-17b: forward slashes are accepted and HOMEPATH comes out with backslashes', () => {
    expect(homeDriveAndPath('D:/a/b')).toEqual({ homeDrive: 'D:', homePath: '\\a\\b' });
  });
  it('A-17b: lower-case drive letter is kept as given', () => {
    expect(homeDriveAndPath('c:\\users\\x')).toEqual({ homeDrive: 'c:', homePath: '\\users\\x' });
  });
  it('A-17b: spaces and unicode in the path survive', () => {
    expect(homeDriveAndPath('E:\\Users\\Zoë Müller\\My Projects\\日本\\.atlas\\home')).toEqual({
      homeDrive: 'E:',
      homePath: '\\Users\\Zoë Müller\\My Projects\\日本\\.atlas\\home',
    });
  });
  for (const [label, input] of [
    ['UNC path', '\\\\server\\share\\x'],
    ['UNC path with forward slashes', '//server/share/x'],
    ['drive-less absolute path', '\\foo\\bar'],
    ['relative path', 'foo\\bar'],
    ['relative posix path', 'a/b/c'],
    ['drive-relative path (C:foo)', 'C:foo'],
    ['empty string', ''],
    ['weird chars', '\0\u0001:::'],
  ] as const) {
    it(`A-17b: ${label} gives undefined and does not throw`, () => {
      expect(() => homeDriveAndPath(input)).not.toThrow();
      expect(homeDriveAndPath(input)).toBeUndefined();
    });
  }
});

describe('A-17 (c) parentRedactable and the redaction on a stubbed win32 platform', () => {
  const parent = {
    PATH: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    USERNAME: 'runneradmin',
    USERDOMAIN: 'FANCYBOX',
    LOGONSERVER: '\\\\FANCYBOX',
    SECRET_TOKEN: 'not-allowlisted-123456',
  } as NodeJS.ProcessEnv;

  it('A-17c: on win32 USERNAME, USERDOMAIN, LOGONSERVER (4+ chars) are redacted in a stored string; other secrets are not read', async () => {
    const redactable = await onPlatform('win32', () => parentRedactable(parent));
    expect(redactable['USERNAME']).toBe('runneradmin');
    expect(redactable['USERDOMAIN']).toBe('FANCYBOX');
    expect(redactable['LOGONSERVER']).toBe('\\\\FANCYBOX');
    expect(redactable['SECRET_TOKEN']).toBeUndefined();
    const redact = createRedactor({ copyDir: '/tmp/atlas-x/copy', rootDir: '/tmp/atlas-x/proj', env: undefined, parentEnv: redactable });
    const out = redact('user runneradmin on FANCYBOX logon \\\\FANCYBOX');
    expect(out).not.toContain('runneradmin');
    expect(out).not.toContain('FANCYBOX');
    expect(out).toContain('<env:USERNAME>');
    expect(out).toContain('<env:USERDOMAIN>');
    expect(out).toContain('<env:LOGONSERVER>');
  });

  it('A-17c: values shorter than 4 characters are not redacted', async () => {
    const short = { USERNAME: 'bob', USERDOMAIN: 'AB', LOGONSERVER: '\\\\X' } as NodeJS.ProcessEnv;
    const redactable = await onPlatform('win32', () => parentRedactable(short));
    const redact = createRedactor({ copyDir: '/tmp/atlas-x/copy', rootDir: '/tmp/atlas-x/proj', env: undefined, parentEnv: redactable });
    expect(redact('bob at AB via \\\\X')).toBe('bob at AB via \\\\X');
  });

  it('A-17c: a 4-character value is redacted (boundary)', async () => {
    const redactable = await onPlatform('win32', () => parentRedactable({ USERNAME: 'jane' } as NodeJS.ProcessEnv));
    const redact = createRedactor({ copyDir: '/tmp/atlas-x/copy', rootDir: '/tmp/atlas-x/proj', env: undefined, parentEnv: redactable });
    expect(redact('hello jane')).toBe('hello <env:USERNAME>');
  });

  it('A-17c: on a non-win32 platform the three names are NOT read and NOT redacted', async () => {
    for (const platform of [process.platform === 'win32' ? 'linux' : process.platform, 'darwin', 'linux']) {
      const redactable = await onPlatform(platform, () => parentRedactable(parent));
      expect(Object.keys(redactable).sort(), platform).toEqual(['PATH']);
      const redact = createRedactor({ copyDir: '/tmp/atlas-x/copy', rootDir: '/tmp/atlas-x/proj', env: undefined, parentEnv: redactable });
      expect(redact('user runneradmin on FANCYBOX')).toBe('user runneradmin on FANCYBOX');
    }
  });

  it('A-17c: the identity values are only redacted, never copied into the child (parentRedactable is not what buildChildEnv passes)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atlas-winenv-'));
    try {
      const { env } = await onPlatform('win32', () => buildChildEnv(dir, undefined, parent));
      for (const k of ['USERNAME', 'USERDOMAIN', 'LOGONSERVER', 'SECRET_TOKEN']) expect(Object.keys(env), k).not.toContain(k);
      expect(Object.values(env).join('\n')).not.toContain('runneradmin');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('A-17 (b) buildChildEnv sets HOMEDRIVE / HOMEPATH only on Windows', () => {
  it('A-17b: on a stubbed win32 platform HOMEDRIVE and HOMEPATH are set from the copy home (fake Windows-looking copy dir)', async () => {
    // On Linux a name like C:\\x is just a odd relative folder name, so mkdir makes it in the cwd. The home is then
    // join(copy, '.atlas', 'home') = "C:\\atlas-winenv-N/.atlas/home" and the spec says: drive with colon, rest with backslashes.
    const copy = `C:\\atlas-winenv-${process.pid}-${Date.now()}`;
    try {
      const { env } = await onPlatform('win32', () => buildChildEnv(copy, undefined, {} as NodeJS.ProcessEnv));
      expect(env['HOMEDRIVE']).toBe('C:');
      expect(env['HOMEPATH']).toBe(`\\atlas-winenv-${copy.split('atlas-winenv-')[1]}\\.atlas\\home`);
      expect(env['HOMEPATH']?.startsWith('\\')).toBe(true);
      expect(env['HOMEPATH']).not.toContain('/');
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  it('A-17b: on the real (non-win32) platform HOMEDRIVE and HOMEPATH are not set', async () => {
    if (process.platform === 'win32') return; // Windows sets them: covered by env.test.ts on the Windows job
    const dir = await mkdtemp(join(tmpdir(), 'atlas-winenv-'));
    try {
      const { env } = await buildChildEnv(dir, undefined, {} as NodeJS.ProcessEnv);
      expect(Object.keys(env)).not.toContain('HOMEDRIVE');
      expect(Object.keys(env)).not.toContain('HOMEPATH');
      expect(env['HOME']).toBe(join(dir, '.atlas', 'home'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
