/* eslint-disable @typescript-eslint/no-explicit-any */
// Test helpers for packages/cli (tester, M4.2, tests-first). Nothing here is production code.
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, vi } from 'vitest';
import type { AtlasServer, AtlasServerOptions } from '@system-atlas/server';
import type { CliDeps, CliIo } from '../src/cli.ts';

export const IS_WINDOWS = process.platform === 'win32';
export const realSetTimeout = globalThis.setTimeout;
export const realClearTimeout = globalThis.clearTimeout;

const made: string[] = [];
export async function tmp(prefix = 'atlas-cli-t-'): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}
afterAll(async () => {
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

export async function project(): Promise<string> {
  const d = join(await tmp(), 'proj');
  await mkdir(d, { recursive: true });
  await writeFile(join(d, 'package.json'), '{ "name": "proj" }\n');
  return d;
}
export async function linkProblem(): Promise<string | undefined> {
  const d = await tmp('atlas-link-');
  try {
    await mkdir(join(d, 'a'));
    await symlink(join(d, 'a'), join(d, 'b'), 'junction');
    return undefined;
  } catch (e) {
    return `this machine cannot make directory links (${(e as NodeJS.ErrnoException).code ?? 'error'})`;
  }
}

export const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'; // 43 chars of base64url
export const PORT = 43210;
export const URL_LINE = `System Atlas: http://127.0.0.1:${PORT}/#t=${TOKEN}`;

export interface Fake {
  io: CliIo & { stdin: PassThrough & { isTTY?: boolean }; stdout: PassThrough & { isTTY?: boolean }; stderr: PassThrough };
  out: () => string;
  err: () => string;
  signals: EventEmitter;
  log: string[];
  serverOpts: AtlasServerOptions[];
  closes: { n: number };
  opened: string[];
  asked: { n: number };
  deps: Partial<CliDeps>;
  /** resolves once the fake server was created and the URL line is on stdout */
  started: Promise<void>;
}
export interface FakeOpts {
  tty?: boolean;
  stdinTty?: boolean;
  stdoutTty?: boolean;
  answer?: boolean | (() => Promise<boolean>);
  closeNever?: boolean;
  createThrows?: unknown;
  openImpl?: (url: string) => any;
  home?: string;
  platform?: NodeJS.Platform;
}
const norm = (s: string): string => s.replace(/\r\n/g, '\n');

export function fake(o: FakeOpts = {}): Fake {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  const stderr = new PassThrough();
  stdin.isTTY = o.stdinTty ?? o.tty ?? false;
  stdout.isTTY = o.stdoutTty ?? o.tty ?? false;
  let outText = '';
  let errText = '';
  stdout.on('data', (d) => (outText += String(d)));
  stderr.on('data', (d) => (errText += String(d)));
  const signals = new EventEmitter();
  const log: string[] = [];
  const serverOpts: AtlasServerOptions[] = [];
  const closes = { n: 0 };
  const opened: string[] = [];
  const asked = { n: 0 };
  let startedOk!: () => void;
  const started = new Promise<void>((ok) => (startedOk = ok));
  const deps: Partial<CliDeps> = {
    createAtlasServer: async (opts: AtlasServerOptions): Promise<AtlasServer> => {
      log.push('createServer');
      serverOpts.push(opts);
      if (o.createThrows !== undefined) throw o.createThrows;
      const srv: AtlasServer = {
        url: `http://127.0.0.1:${PORT}`,
        token: TOKEN,
        port: PORT,
        close: () => {
          closes.n++;
          return o.closeNever ? new Promise<void>(() => undefined) : Promise.resolve();
        },
      };
      realSetTimeout(function check() {
        if (norm(outText).includes(URL_LINE)) startedOk();
        else realSetTimeout(check, 1);
      }, 0);
      return srv;
    },
    askTrust: async () => {
      log.push('askTrust');
      asked.n++;
      return typeof o.answer === 'function' ? o.answer() : (o.answer ?? false);
    },
    openBrowser: async (url: string) => {
      log.push('open');
      opened.push(url);
      return o.openImpl ? o.openImpl(url) : true;
    },
    signals: signals as any,
    homedir: () => o.home ?? join(tmpdir(), 'no-such-home-dir-for-tests'),
    platform: o.platform ?? process.platform,
  };
  stdout.on('data', (d) => {
    if (norm(String(d)).includes('System Atlas: http')) log.push('print');
  });
  return { io: { stdin, stdout, stderr } as Fake['io'], out: () => norm(outText), err: () => norm(errText), signals, log, serverOpts, closes, opened, asked, deps, started };
}

export const spy = vi.fn;
