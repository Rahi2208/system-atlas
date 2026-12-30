// u18 (reviewer round 5): what E95 says about Chromium when the hostile page never reports. Only fixed fields go into the failure message:
// exit code, signal, the spawn error CODE, how much stderr there was, and which words of a fixed list it mentioned. No byte of the
// stderr text or of a spawn error message is quoted, because a POSIX name can hold a space, a quote and even a newline, so no scrub of
// free text can be trusted to leave no piece of a machine path behind (rounds 1-5 each found a new shape).

/** words worth knowing when a headless browser does not start; only these constants can ever reach the message */
export const CHROME_WORDS = [
  'sandbox',
  'permission denied',
  'access is denied',
  'no such file',
  'shared libraries',
  'cannot open display',
  'out of memory',
  'crash',
] as const;
const KEEP = Math.max(...CHROME_WORDS.map((w) => w.length)) - 1; // enough of the previous chunk to find a word split between chunks

export interface ChromeWatch {
  stderr(chunk: string): void;
  spawnError(e: NodeJS.ErrnoException): void;
  note(exitCode: number | null, signal: NodeJS.Signals | null): string;
}

export function chromeWatch(): ChromeWatch {
  let bytes = 0;
  let lines = 0;
  let spawn = 'none';
  let tail = '';
  const seen = new Set<string>();
  return {
    stderr(chunk: string): void {
      bytes += Buffer.byteLength(chunk);
      for (const c of chunk) if (c === '\n') lines++;
      const hay = tail + chunk.toLowerCase();
      for (const w of CHROME_WORDS) if (hay.includes(w)) seen.add(w);
      tail = hay.slice(-KEEP);
    },
    spawnError(e: NodeJS.ErrnoException): void {
      spawn = typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(e.code) ? e.code : 'other';
    },
    note(exitCode: number | null, signal: NodeJS.Signals | null): string {
      const exit = typeof exitCode === 'number' && Number.isInteger(exitCode) ? String(exitCode) : 'null';
      const sig = signal === null ? 'null' : /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : 'other';
      const words = CHROME_WORDS.filter((w) => seen.has(w)).join(', ');
      return `chrome exit ${exit}, signal ${sig}, spawn error ${spawn}, stderr ${bytes} bytes / ${lines} lines, mentions [${words}] (stderr text is not quoted: it can hold machine paths)`;
    },
  };
}
