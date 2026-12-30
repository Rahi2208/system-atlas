import { killTree, removeMirrorLinks, removeTree } from '@system-atlas/runner';
import type { ChildProcess } from 'node:child_process';
import { accepts } from './ready.ts';

// stop (M3-1): kill every process tree, newest first, then remove the working copy.
// POSIX: the group is killed and checked gone (killTree). Windows: taskkill /T; a process that already
// ended on its own leaves orphans there (A-13, said out loud).

export interface Started {
  child: ChildProcess;
  port?: number;
}

const PORT_GONE_MAX_MS = 5000; // bounded: never wait forever for a port
const PORT_GONE_POLL_MS = 50;

/** Windows: taskkill returns before the system has closed the dying process's sockets, so wait (bounded) until the port refuses. */
async function waitPortRefuses(port: number): Promise<void> {
  const until = Date.now() + PORT_GONE_MAX_MS;
  while (Date.now() < until && (await accepts(port, '127.0.0.1'))) {
    await new Promise((r) => setTimeout(r, PORT_GONE_POLL_MS));
  }
}

export function makeStop(started: Started[], copyBase: string, copyDir: string): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => {
    done ??= (async () => {
      for (const s of [...started].reverse()) await killTree(s.child).catch(() => undefined);
      // all stop() calls share this one promise, so every caller waits for the ports to be really free
      for (const s of started) if (s.port !== undefined) await waitPortRefuses(s.port);
      // the mirror links first, one by one, so a recursive delete can never reach the user's node_modules
      const clean = await removeMirrorLinks(copyDir).catch(() => false);
      if (clean) await removeTree(copyBase).catch(() => undefined);
    })();
    return done;
  };
}
