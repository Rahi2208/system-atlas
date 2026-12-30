// A-9: on Windows `taskkill.exe` is called by its ABSOLUTE path (<SystemRoot>\System32\taskkill.exe, fallback C:\Windows),
// with cwd = the OS temp folder and an env of only SystemRoot; arguments are an array.
//
// HONEST LABEL: Windows cannot be run here. Two checks stand in for it:
//  1. a TEXT check of packages/runner/src/exec.ts (reads the source file);
//  2. the Windows branch of exec.ts run on Linux under a STUB: process.platform is set to 'win32' while the module is
//     loaded, and child_process.execFile is replaced by a recorder that kills the real child itself. This proves the call
//     shape (path, args, cwd, env), NOT that Windows accepts it. Real taskkill behaviour is only proven by the CI run on Windows.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPO } from './helpers.ts';

describe('TEXT check of exec.ts (not a run): taskkill is called by absolute path', () => {
  it('the source builds <SystemRoot>/System32/taskkill.exe, never passes a bare "taskkill.exe" name, sets cwd and a minimal env', async () => {
    const text = await readFile(join(REPO, 'packages', 'runner', 'src', 'exec.ts'), 'utf8');
    const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).toMatch(/join\(\s*root\s*,\s*'System32'\s*,\s*'taskkill\.exe'\s*\)/);
    expect(code).toMatch(/process\.env\['SystemRoot'\]\s*\?\?\s*'C:\\\\Windows'/);
    expect(code).toMatch(/execFile\(\s*taskkillPath\(\)/);
    expect(code, 'no execFile with a bare name').not.toMatch(/execFile\(\s*['"`]taskkill/);
    expect(code).toMatch(/cwd:\s*tmpdir\(\)/);
    expect(code).toMatch(/env:\s*\{\s*SystemRoot:/);
    expect(code).toMatch(/\['\/pid',\s*String\(pid\),\s*'\/T',\s*'\/F'\]/);
    // the only place 'taskkill.exe' appears as a literal is the join() above
    expect((code.match(/'taskkill\.exe'/g) ?? []).length).toBe(1);
  });
});

describe('A-13 TEXT check of the exec.ts header comment (not a run): Windows kills the tree only on timeout and abort', () => {
  it('the header (the comment block before the first statement after the imports) names A-13, says taskkill runs ONLY on timeout and abort, why (pid reuse, /T and a dead pid), that orphans of a normal run survive, and Job Objects', async () => {
    const text = await readFile(join(REPO, 'packages', 'runner', 'src', 'exec.ts'), 'utf8');
    const start = text.indexOf('// Start one runner process');
    const end = text.indexOf('const WINDOWS');
    expect(start, 'the header comment exists').toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const header = text.slice(start, end).replace(/\r?\n\/\/ ?/g, ' ');
    expect(header).toMatch(/A-13/);
    expect(header).toMatch(/Windows \(A-13\): taskkill\.exe \/T[\s\S]{0,80}ONLY on timeout and abort/);
    expect(header).toMatch(/pid is free/);
    expect(header).toMatch(/reused/);
    expect(header).toMatch(/\/T cannot find orphans through a dead pid/);
    expect(header).toMatch(/orphan left by a normal run on Windows\s+survives/);
    expect(header).toMatch(/Job Objects/);
    // the POSIX half of the sentence is there too: the group is killed after EVERY attempt
    expect(header).toMatch(/EVERY attempt/);
  });
});

interface Call {
  file: string;
  args: string[];
  opts: { cwd?: string; env?: Record<string, string>; windowsHide?: boolean };
}

const savedRoot = process.env['SystemRoot'];
afterEach(() => {
  if (savedRoot === undefined) delete process.env['SystemRoot'];
  else process.env['SystemRoot'] = savedRoot;
  vi.doUnmock('node:child_process');
  vi.resetModules();
});

/** load exec.ts as if on Windows; execFile is recorded and kills the real child (a stand-in for taskkill) */
async function loadAsWindows(calls: Call[]): Promise<typeof import('../src/exec.ts')> {
  vi.resetModules();
  vi.doMock('node:child_process', async (orig) => {
    const actual = await orig<typeof import('node:child_process')>();
    return {
      ...actual,
      execFile: (file: string, args: string[], opts: Call['opts'], cb?: () => void) => {
        calls.push({ file, args: [...args], opts });
        const pid = Number(args[args.indexOf('/pid') + 1]);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
        cb?.();
        return {};
      },
    };
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    return await import('../src/exec.ts');
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
}

/** what the child did, for the failure message */
const why = (r: { exitCode: number | null; stderrTail: string; spawnError?: string }): string => `exit ${r.exitCode}, spawn ${r.spawnError ?? 'ok'}, node ${process.version}, stderr: ${r.stderrTail.slice(-600)}`;

async function script(body: string): Promise<{ dir: string; entry: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-tk-'));
  const entry = join(dir, 'child.cjs');
  await writeFile(entry, body);
  return { dir, entry };
}

// u17 (T6): NOT on a real Windows. There the fake (or removed) SystemRoot of these tests reaches the real child, because env.ts passes
// SystemRoot on Windows, and Node 26.14 dies at start (exit 134, "Assertion failed: ncrypto::CSPRNG"). The real taskkill path is proven there
// by the E3/E28 vitest-hang test (timedOut, the sleeping child is gone).
describe.skipIf(process.platform === 'win32')('Windows branch of exec.ts under a platform STUB (Linux and macOS; proves the call shape only)', () => {
  it('on timeout: taskkill is called ONCE by absolute path <SystemRoot>/System32/taskkill.exe with ["/pid", pid, "/T", "/F"], cwd = OS temp folder, env = only SystemRoot', async () => {
    process.env['SystemRoot'] = 'Z:\\FakeWindows';
    const calls: Call[] = [];
    const { runProcess } = await loadAsWindows(calls);
    const { dir, entry } = await script('setTimeout(() => {}, 60000);\n');
    try {
      const res = await runProcess({ entry, args: [], cwd: dir, env: {}, timeoutMs: 400, maxOutputBytes: 1000 });
      expect(res.timedOut, why(res)).toBe(true);
      expect(calls).toHaveLength(1);
      const c = calls[0] as Call;
      expect(c.file).toBe(join('Z:\\FakeWindows', 'System32', 'taskkill.exe'));
      expect(c.file.startsWith('Z:\\FakeWindows')).toBe(true);
      expect(c.file).not.toBe('taskkill.exe');
      expect(c.args.slice(0, 1)).toEqual(['/pid']);
      expect(c.args[1]).toMatch(/^\d+$/);
      expect(c.args.slice(2)).toEqual(['/T', '/F']);
      expect(c.opts.cwd).toBe(tmpdir());
      expect(c.opts.env).toEqual({ SystemRoot: 'Z:\\FakeWindows' });
      expect(c.opts.windowsHide).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('SystemRoot not set: the fallback is C:\\Windows, still absolute', async () => {
    delete process.env['SystemRoot'];
    const calls: Call[] = [];
    const { runProcess } = await loadAsWindows(calls);
    const { dir, entry } = await script('setTimeout(() => {}, 60000);\n');
    try {
      const res = await runProcess({ entry, args: [], cwd: dir, env: {}, timeoutMs: 300, maxOutputBytes: 1000 });
      expect(calls, why(res)).toHaveLength(1);
      expect(calls[0]?.file).toBe(join('C:\\Windows', 'System32', 'taskkill.exe'));
      expect(calls[0]?.opts.env).toEqual({ SystemRoot: 'C:\\Windows' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('on abort: taskkill is called the same way', async () => {
    process.env['SystemRoot'] = 'Z:\\FakeWindows';
    const calls: Call[] = [];
    const { runProcess } = await loadAsWindows(calls);
    const { dir, entry } = await script('setTimeout(() => {}, 60000);\n');
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 300);
      const res = await runProcess({ entry, args: [], cwd: dir, env: {}, timeoutMs: 60_000, maxOutputBytes: 1000, signal: ac.signal });
      expect(res.aborted, why(res)).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.file).toBe(join('Z:\\FakeWindows', 'System32', 'taskkill.exe'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('after a NORMAL exit there is NO taskkill call on Windows (the documented gap accepted by the planner: pid reuse, /T cannot find orphans)', async () => {
    process.env['SystemRoot'] = 'Z:\\FakeWindows';
    const calls: Call[] = [];
    const { runProcess } = await loadAsWindows(calls);
    const { dir, entry } = await script('process.exit(0);\n');
    try {
      const res = await runProcess({ entry, args: [], cwd: dir, env: {}, timeoutMs: 20_000, maxOutputBytes: 1000 });
      expect(res.exitCode, why(res)).toBe(0);
      expect(res.timedOut).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
