import * as realFs from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import type { Socket } from 'node:net';
import { analyze } from '@system-atlas/analyzer';
import { findFindings, readIgnore } from '@system-atlas/findings';
import { applyAttempt, verifyCandidate } from '@system-atlas/fixer';
import { recordApp } from '@system-atlas/recorder';
import { runTests } from '@system-atlas/runner';

/** The `.system-atlas/ignore.json` writer's file-system seam (tests make `rename`/`open` fail). Everything not given is the real `node:fs/promises`. */
export interface WriteFs {
  open?: typeof FsPromises.open;
  rename?: typeof FsPromises.rename;
  mkdir?: typeof FsPromises.mkdir;
  lstat?: typeof FsPromises.lstat;
  rm?: typeof FsPromises.rm;
}

/** Fakes for tests. Names and signatures are the real library functions; defaults are the real libraries. */
export interface Deps {
  analyze: typeof analyze;
  runTests: typeof runTests;
  recordApp: typeof recordApp;
  findFindings: typeof findFindings;
  readIgnore: typeof readIgnore;
  /** M4.4b (F-37): the fixer's two entry points; the server runs the B7 loop itself and hands over its OWN seams as `vdeps` */
  verifyCandidate: typeof verifyCandidate;
  applyAttempt: typeof applyAttempt;
  fs: WriteFs;
  /** bytes waiting in the socket's write buffer; default `socket.writableLength`. The SSE writer drops a client when this is MORE than 256 KiB. */
  bufferedBytes: (socket: Socket) => number;
  /** M4.3a (D-W3): the folder with the built web UI; default `packages/web/dist`. A missing folder or `index.html` means the status page. */
  staticRoot?: string;
}

export interface ResolvedDeps extends Omit<Deps, 'fs'> {
  fs: Required<WriteFs>;
}

/** Test seams only (A-M4.2-1, A-M4.2-2): nothing in a request can reach them. A key that is missing or `undefined` keeps the real default. */
export function resolveDeps(given: Partial<Deps> = {}): ResolvedDeps {
  const fs = given.fs ?? {};
  return {
    analyze: given.analyze ?? analyze,
    runTests: given.runTests ?? runTests,
    recordApp: given.recordApp ?? recordApp,
    findFindings: given.findFindings ?? findFindings,
    readIgnore: given.readIgnore ?? readIgnore,
    verifyCandidate: given.verifyCandidate ?? verifyCandidate,
    applyAttempt: given.applyAttempt ?? applyAttempt,
    bufferedBytes: given.bufferedBytes ?? ((s: Socket) => s.writableLength),
    ...(given.staticRoot === undefined ? {} : { staticRoot: given.staticRoot }),
    fs: {
      open: fs.open ?? realFs.open,
      rename: fs.rename ?? realFs.rename,
      mkdir: fs.mkdir ?? realFs.mkdir,
      lstat: fs.lstat ?? realFs.lstat,
      rm: fs.rm ?? realFs.rm,
    },
  };
}
