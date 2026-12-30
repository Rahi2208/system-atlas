/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.2 tests-first (tester): the browser opener. Only a URL of the exact shape reaches `spawn`, never through a shell (E94).
import { spawn as realSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { URL_PATTERN, openBrowser } from '../src/open.ts';
import { IS_WINDOWS, TOKEN } from './helpers.ts';

const GOOD = `http://127.0.0.1:43210/#t=${TOKEN}`;
function fakeSpawn(): { spawn: any; child: EventEmitter & { unref: () => void }; calls: any[][] } {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  const calls: any[][] = [];
  const spawn = vi.fn((...a: any[]) => {
    calls.push(a);
    return child;
  });
  return { spawn, child, calls };
}

describe('E94 browser opener: the URL pattern guard', () => {
  it('E94: the pattern is exactly ^http://127.0.0.1:<1-5 digits>/#t=<43 base64url>$', () => {
    expect(URL_PATTERN.source).toBe('^http:\\/\\/127\\.0\\.0\\.1:[0-9]{1,5}\\/#t=[A-Za-z0-9_-]{43}$');
    expect(URL_PATTERN.test(GOOD)).toBe(true);
  });

  // u20: Windows used to get the bare name `cmd.exe`; for a bare name Windows looks in the current folder first, and the CLI's folder can be the
  // analyzed project (a planted cmd.exe would run). Now the absolute path under SystemRoot (no SystemRoot in this env: C:\Windows).
  it('E94 happy-path: Linux -> xdg-open <url>; macOS -> open <url>; Windows -> C:\\Windows\\System32\\cmd.exe /d /s /c start "" <url>; never a shell, stdio ignored, detached, windowsHide, unref', async () => {
    const want: Record<string, [string, string[]]> = {
      linux: ['xdg-open', [GOOD]],
      darwin: ['open', [GOOD]],
      win32: ['C:\\Windows\\System32\\cmd.exe', ['/d', '/s', '/c', 'start', '', GOOD]],
    };
    for (const [platform, [cmd, args]] of Object.entries(want)) {
      const f = fakeSpawn();
      expect(await openBrowser(GOOD, { spawn: f.spawn, platform: platform as NodeJS.Platform, env: {} }), platform).toBe(true);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]![0]).toBe(cmd);
      expect(f.calls[0]![1]).toEqual(args);
      const o = f.calls[0]![2] ?? {};
      expect(o.shell ?? false).toBe(false);
      expect(o.stdio).toBe('ignore');
      expect(o.detached).toBe(true);
      expect(o.windowsHide).toBe(true);
      expect(f.child.unref).toHaveBeenCalled();
    }
  });

  it('E94: a hostile or malformed string NEVER reaches spawn (also not on Windows): the result is false and nothing throws', async () => {
    const t = TOKEN;
    const hostile: unknown[] = [
      `${GOOD}&calc.exe`,
      `${GOOD} --new-window`,
      `${GOOD};id`,
      `${GOOD}|whoami`,
      `${GOOD}\n`,
      `${GOOD}\r\nstart evil`,
      `\n${GOOD}`,
      ` ${GOOD}`,
      `${GOOD} `,
      `${GOOD}"`,
      `${GOOD}^&calc`,
      `${GOOD}%0acalc`,
      `-${GOOD}`,
      `--app=${GOOD}`,
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}`, // 42 chars
      `http://127.0.0.1:43210/#t=${t}A`, // 44 chars
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}!`,
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}.`,
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}%`,
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}\u00e9`,
      `http://127.0.0.1:43210/#t=${t.slice(0, 42)}\uff21`, // full-width A
      `http://127.0.0.1:432100/#t=${t}`, // 6 digits
      `http://127.0.0.1:/#t=${t}`,
      `http://127.0.0.1/#t=${t}`,
      `http://127.0.0.1:4321a/#t=${t}`,
      `http://127.0.0.1:43210/?t=${t}`,
      `http://127.0.0.1:43210/x#t=${t}`,
      `http://127.0.0.1:43210#t=${t}`,
      `http://127.0.0.1:43210/#T=${t}`,
      `http://127.0.0.1:43210/#t=${t}#x`,
      `http://localhost:43210/#t=${t}`,
      `http://0.0.0.0:43210/#t=${t}`,
      `http://127.0.0.2:43210/#t=${t}`,
      `http://127.0.0.1.evil.example:43210/#t=${t}`,
      `http://127.0.0.1:43210@evil.example/#t=${t}`,
      `http://evil.example@127.0.0.1:43210/#t=${t}`,
      `https://127.0.0.1:43210/#t=${t}`,
      `HTTP://127.0.0.1:43210/#t=${t}`,
      `file:///etc/passwd`,
      `javascript:alert(1)`,
      `calc.exe`,
      `C:\\Windows\\System32\\calc.exe`,
      '',
      ' ',
      undefined,
      null,
      42,
      {},
      [],
      [GOOD],
      { toString: () => GOOD },
      new String(GOOD),
    ];
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      for (const h of hostile) {
        const f = fakeSpawn();
        const ok = await openBrowser(h, { spawn: f.spawn, platform });
        expect(ok, `${platform} ${JSON.stringify(String(h)).slice(0, 50)}`).toBe(false);
        expect(f.spawn, `${platform} ${JSON.stringify(String(h)).slice(0, 50)}`).not.toHaveBeenCalled();
      }
    }
  });

  it('E94: a spawn that throws, or a child that reports an error later (xdg-open missing), is swallowed: false / no unhandled error', async () => {
    const throwing = vi.fn(() => {
      throw Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' });
    });
    expect(await openBrowser(GOOD, { spawn: throwing as any, platform: 'linux' })).toBe(false);
    const f = fakeSpawn();
    await openBrowser(GOOD, { spawn: f.spawn, platform: 'linux' });
    expect(() => f.child.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }))).not.toThrow();
  });
});

// u20 (spec 12.10 item 2): on Windows cmd.exe is started by absolute path and from the temp folder, never found by a search that starts in the
// current folder. SystemRoot is used only when it is an absolute path with a drive letter.
describe('u20 browser opener on Windows: cmd.exe by absolute path, temp folder as cwd', () => {
  const winCall = async (env: NodeJS.ProcessEnv): Promise<[string, any]> => {
    const f = fakeSpawn();
    expect(await openBrowser(GOOD, { spawn: f.spawn, platform: 'win32', env })).toBe(true);
    expect(f.calls).toHaveLength(1);
    return [f.calls[0]![0], f.calls[0]![2] ?? {}];
  };

  it('u20: SystemRoot D:\\WinX -> D:\\WinX\\System32\\cmd.exe; a forward-slash drive path is normalized; cwd is the temp folder', async () => {
    expect((await winCall({ SystemRoot: 'D:\\WinX' }))[0]).toBe('D:\\WinX\\System32\\cmd.exe');
    expect((await winCall({ SystemRoot: 'c:/Windows' }))[0]).toBe('c:\\Windows\\System32\\cmd.exe');
    const [, o] = await winCall({ SystemRoot: 'C:\\Windows' });
    expect(o.cwd).toBe(tmpdir());
  });

  it('u20: a SystemRoot that is empty, relative, root-relative, drive-relative or UNC is not used: C:\\Windows\\System32\\cmd.exe', async () => {
    for (const bad of [undefined, '', ' ', 'Windows', '.\\Windows', '..\\x', '\\Windows', '/Windows', 'C:', 'C:Windows', '\\\\server\\share', '//server/share', '\\\\?\\C:\\Windows']) {
      const [cmd] = await winCall(bad === undefined ? {} : { SystemRoot: bad });
      expect(cmd, JSON.stringify(bad)).toBe('C:\\Windows\\System32\\cmd.exe');
    }
  });

  it('u20: Linux and macOS are unchanged: bare xdg-open / open, no cwd option', async () => {
    for (const [platform, cmd] of [['linux', 'xdg-open'], ['darwin', 'open']] as const) {
      const f = fakeSpawn();
      expect(await openBrowser(GOOD, { spawn: f.spawn, platform, env: { SystemRoot: 'D:\\WinX' } })).toBe(true);
      expect(f.calls[0]![0], platform).toBe(cmd);
      expect('cwd' in (f.calls[0]![2] ?? {}), platform).toBe(false);
    }
  });

  it.runIf(IS_WINDOWS)('u20 (Windows only): with the real environment the cmd.exe path exists and is absolute', async () => {
    const [cmd, o] = await winCall(process.env);
    expect(cmd).toMatch(/^[A-Za-z]:\\.+\\System32\\cmd\.exe$/i);
    expect(existsSync(cmd), cmd).toBe(true);
    expect(existsSync(o.cwd), o.cwd).toBe(true);
  });

  // reviewer r3 S1: a REAL start, with the opener's own path and options (cwd, detached, windowsHide, no shell). Only the arguments are swapped
  // for a harmless command, so no browser opens: cmd writes its current folder to a file there and exits with 7.
  it.runIf(IS_WINDOWS)('u20 (Windows only): the real cmd.exe starts with the opener options, runs in the temp folder and exits with its own code; no browser', async () => {
    const name = `atlas-u20-cwd-${process.pid}-${Date.now()}.txt`;
    const out = join(tmpdir(), name);
    let exited: Promise<string> | undefined;
    const swapArgs = (cmd: string, _args: string[], opts: any): any => {
      const child = realSpawn(cmd, ['/d', '/s', '/c', `cd > ${name} & exit 7`], opts);
      exited = new Promise((ok) => {
        child.on('error', (e: Error) => ok(`error ${e.message}`));
        child.on('exit', (code: number | null, sig: string | null) => ok(`exit ${String(code)} ${String(sig)}`));
      });
      return child;
    };
    try {
      expect(await openBrowser(GOOD, { spawn: swapArgs as any })).toBe(true);
      expect(exited, 'spawn was never called').toBeDefined();
      expect(await exited).toBe('exit 7 null');
      const where = readFileSync(out, 'utf8').trim();
      expect(realpathSync.native(where).toLowerCase(), where).toBe(realpathSync.native(tmpdir()).toLowerCase());
    } finally {
      rmSync(out, { force: true });
    }
  }, 30_000);
});
