export interface PromptIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
}

const PROMPT = "System Atlas will run this project's code (its tests, its server, a browser). This is NOT a sandbox. Run it? [y/N]";
const MAX_LINE = 4096;

/**
 * Print the trust prompt, read ONE line; true only for `y`/`Y`/`yes` (exact, nothing around it). EOF, a line without its newline, a very
 * long line, an error and a timeout (default 60 s) are all "not granted". Never throws. The grant is not stored anywhere.
 */
export function askTrust(io: PromptIo, opts: { timeoutMs?: number } = {}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  return new Promise<boolean>((resolve) => {
    let done = false;
    let buf = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (granted: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
      io.stdin.removeListener('data', onData);
      io.stdin.removeListener('end', onEnd);
      io.stdin.removeListener('error', onEnd);
      io.stdin.removeListener('close', onEnd);
      try {
        io.stdin.pause(); // let go of stdin so the process can exit
      } catch {
        /* nothing to do */
      }
      resolve(granted);
    };
    const onEnd = (): void => finish(false);
    const onData = (chunk: Buffer | string): void => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        if (buf.length > MAX_LINE) finish(false);
        return;
      }
      const line = buf.slice(0, nl).replace(/\r$/, '');
      finish(line === 'y' || line === 'Y' || line === 'yes');
    };
    try {
      io.stdout.write(`${PROMPT} `);
      io.stdin.on('data', onData);
      io.stdin.on('end', onEnd);
      io.stdin.on('error', onEnd);
      io.stdin.on('close', onEnd);
      timer = globalThis.setTimeout(() => finish(false), timeoutMs);
    } catch {
      finish(false);
    }
  });
}
