import type { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAtlasServer } from '@system-atlas/server';
import type { AtlasServer, AtlasServerOptions } from '@system-atlas/server';
import { openBrowser } from './open.ts';
import { askTrust } from './prompt.ts';

export interface CliIo {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream;
}
export interface CliDeps {
  createAtlasServer: (opts: AtlasServerOptions) => Promise<AtlasServer>;
  askTrust: (io: Pick<CliIo, 'stdin' | 'stdout'>) => Promise<boolean>;
  openBrowser: (url: string) => Promise<boolean> | boolean | void;
  /** where SIGINT / SIGTERM (SIGHUP on POSIX, SIGBREAK on win32) arrive; default `process` */
  signals: Pick<EventEmitter, 'on' | 'off' | 'listenerCount'>;
  homedir: () => string;
  platform: NodeJS.Platform;
}

const USAGE = `Usage: system-atlas <folder> [--port <n>] [--trust] [--no-open] [--help] [--version]

  <folder>     the project to look at
  --port <n>   port on 127.0.0.1 (0..65535, default 0 = the system picks a free one)
  --trust      allow this session to run the project's code (its tests, its server, a browser).
               This is NOT a sandbox. Without it you are asked in this terminal.
  --no-open    do not open the browser
  --help       show this text
  --version    show the version
`;

const out = (s: { write(t: string): unknown }, text: string): void => {
  try {
    s.write(text);
  } catch {
    /* a closed pipe must not turn into a crash */
  }
};

async function version(): Promise<string> {
  try {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Only whole decimal numbers 0..65535: no sign, no exponent, no hex, no other digits */
function parsePort(text: string | undefined): number | undefined | 'bad' {
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,5}$/.test(text)) return 'bad';
  const n = Number(text);
  return n >= 0 && n <= 65535 ? n : 'bad';
}

type FolderResult = { ok: true; path: string } | { ok: false; message: string };

/** a readable directory; the filesystem root (a drive root) and the user's home directory itself are refused (`folder.tooBroad`) */
async function checkFolder(arg: string, home: string): Promise<FolderResult> {
  if (arg === '') return { ok: false, message: 'the folder is empty' };
  let real: string;
  try {
    real = await realpath(resolve(arg));
    if (!(await stat(real)).isDirectory()) return { ok: false, message: 'that is not a folder (folder.notDirectory)' };
    await access(real, constants.R_OK | constants.X_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, message: code === 'ENOENT' || code === 'ENOTDIR' ? 'folder not found (folder.notFound)' : 'folder not readable (folder.unreadable)' };
  }
  if (parse(real).root === real) return { ok: false, message: 'that folder is too broad (folder.tooBroad)' };
  let realHome: string;
  try {
    realHome = await realpath(home);
  } catch {
    realHome = resolve(home);
  }
  if (real === realHome) return { ok: false, message: 'your home folder is too broad: pick a project inside it (folder.tooBroad)' };
  return { ok: true, path: real };
}

/** Resolves with the exit code (0 ok, 2 usage/folder error, 1 unexpected, 130 second signal). `bin.ts` calls `process.exit` with it. */
export async function run(argv: string[], io: CliIo, given: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = {
    createAtlasServer: given.createAtlasServer ?? createAtlasServer,
    askTrust: given.askTrust ?? ((p) => askTrust(p)),
    openBrowser: given.openBrowser ?? ((url) => openBrowser(url)),
    signals: given.signals ?? process,
    homedir: given.homedir ?? homedir,
    platform: given.platform ?? process.platform,
  };
  const usageError = (message: string): number => {
    out(io.stderr, `system-atlas: ${message}\n${USAGE}`);
    return 2;
  };

  // (1) the command line (strict: an unknown option is an error)
  let values;
  let positionals: string[];
  try {
    const p = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { port: { type: 'string' }, trust: { type: 'boolean' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean' }, version: { type: 'boolean' } },
    });
    values = p.values;
    positionals = p.positionals;
  } catch {
    return usageError('unknown or incomplete option');
  }
  if (values.help) {
    out(io.stdout, USAGE);
    return 0;
  }
  if (values.version) {
    out(io.stdout, `${await version()}\n`);
    return 0;
  }
  if (positionals.length !== 1) return usageError(positionals.length === 0 ? 'a folder is needed' : 'only one folder is allowed');
  const port = parsePort(values.port);
  if (port === 'bad') return usageError('--port must be a whole number from 0 to 65535');

  // (2) the folder
  const folder = await checkFolder(positionals[0] ?? '', deps.homedir());
  if (!folder.ok) {
    out(io.stderr, `system-atlas: ${folder.message}\n`);
    return 2;
  }

  // signals are caught from here on: the first one stops everything, a second one exits at once
  let server: AtlasServer | undefined;
  let stopping = false;
  let finish!: (code: number) => void;
  const finished = new Promise<number>((ok) => (finish = ok));
  const shutdown = async (): Promise<void> => {
    try {
      await server?.close();
      finish(0);
    } catch {
      finish(1);
    }
  };
  const onSignal = (): void => {
    if (stopping) {
      finish(130);
      return;
    }
    stopping = true;
    if (server) void shutdown();
  };
  const names = deps.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const n of names) deps.signals.on(n, onSignal);
  const cleanup = (): void => {
    for (const n of names) deps.signals.off(n, onSignal);
  };

  try {
    // (3) the trust prompt (terminal only; fail closed)
    let trust = values.trust === true;
    if (!trust) {
      if (io.stdin.isTTY === true && io.stdout.isTTY === true) {
        try {
          trust = (await deps.askTrust({ stdin: io.stdin, stdout: io.stdout })) === true;
        } catch {
          trust = false;
        }
      }
      if (!trust) out(io.stderr, 'System Atlas: trust is not granted, so only the analysis works (no tests, no recording).\n');
    }
    if (stopping) return 0; // a signal came while the prompt waited

    // (4) the server (127.0.0.1 only; it picks the token itself and starts the automatic analysis)
    try {
      server = await deps.createAtlasServer({ rootDir: folder.path, trust, port: port ?? 0 });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      out(io.stderr, `system-atlas: could not start the server${typeof code === 'string' && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ''}\n`);
      return 1;
    }
    if (stopping) {
      await shutdown();
      return await finished;
    }

    // (5) the URL: always on stdout, the token only here
    const url = `${server.url}/#t=${server.token}`;
    out(io.stdout, `System Atlas: ${url}\n`);

    // (6) the browser, unless --no-open: failing to open it is a warning
    if (values['no-open'] !== true) {
      try {
        if ((await deps.openBrowser(url)) === false) out(io.stderr, 'System Atlas: could not open the browser; open the address above yourself.\n');
      } catch {
        out(io.stderr, 'System Atlas: could not open the browser; open the address above yourself.\n');
      }
    }
    return await finished;
  } catch {
    out(io.stderr, 'system-atlas: unexpected error\n');
    return 1;
  } finally {
    cleanup();
  }
}
