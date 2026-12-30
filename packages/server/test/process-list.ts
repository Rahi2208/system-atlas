// u15: which processes run right now, on every system. A list that cannot be read is an ERROR, never "no process is left".
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { IS_WINDOWS, sleepReal } from './helpers.ts';

export interface Proc {
  pid: number;
  cmd: string;
}

/** stdout of `file`; a missing program, a timeout or an exit code other than 0 rejects */
const output = (file: string, args: string[]): Promise<string> =>
  new Promise((ok, no) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) no(new Error(`cannot list the processes: ${file}: ${err.message} ${stderr}`.trim()));
      else ok(stdout);
    });
  });

/** absolute path: Windows looks in the current folder first for a bare name */
const powershell = (): string => win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const WINDOWS_SCRIPT =
  "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress";

export function parsePs(out: string): Proc[] {
  return out.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), cmd: m[2] ?? '' }] : [];
  });
}
/** `CommandLine` is null for a process of another user */
export function parseCim(out: string): Proc[] {
  const rows = JSON.parse(out.replace(/^\ufeff/, '')) as { ProcessId: number; CommandLine: string | null }[];
  return rows.map((r) => ({ pid: r.ProcessId, cmd: r.CommandLine ?? '' }));
}

/** the list must hold THIS process: a list without it was not read properly */
export function checked(list: Proc[], me = process.pid): Proc[] {
  if (!list.some((p) => p.pid === me && p.cmd !== '')) throw new Error(`cannot list the processes: ${list.length} rows, and not this process (${me})`);
  return list;
}

export async function processes(): Promise<Proc[]> {
  return checked(IS_WINDOWS ? parseCim(await output(powershell(), ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT])) : parsePs(await output('ps', ['-axww', '-o', 'pid=,args='])));
}

/** Windows: `C:\A\b`, `C:\\A\\b` and `c:/a/b` are the same path */
const norm = (s: string, windows: boolean): string => (windows ? s.replace(/[\\/]+/g, '/').toLowerCase() : s);
/** the last folder or file name of a needle: what a failure message may show instead of a whole command line (u18, reviewer u15) */
const lastName = (needle: string): string => needle.split(/[\\/]/).filter((x) => x !== '').pop() ?? needle;
/** `<pid> (names <last name of the needle>)` per matching process. The command line itself is never returned: it can hold machine data. */
export function matching(list: Proc[], needles: string[], windows = IS_WINDOWS): string[] {
  return list.flatMap((p) => {
    const hit = needles.find((n) => norm(p.cmd, windows).includes(norm(n, windows)));
    return hit === undefined ? [] : [`${p.pid} (names ${lastName(hit)})`];
  });
}

/** waits until no process names one of `needles` in its command line; the error shows the PIDs that are STILL there (and which needle) */
export async function expectNoProcess(what: string, needles: string[], ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const left = matching(await processes(), needles);
    if (left.length === 0) return;
    if (Date.now() > end) throw new Error(`${what}: ${left.join(' | ')}`);
    await sleepReal(100);
  }
}
