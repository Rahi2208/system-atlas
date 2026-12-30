// isPortFree (E9, M3.1 fix pass 2): an app that listens without a host sits on `::` or 0.0.0.0, and on macOS
// binding 127.0.0.1 still works then. Each address family the box lacks is skipped.
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isPortFree } from '../src/ready.ts';

const open: Server[] = [];

/** Listen on host with port 0. Returns the port, or null when the box has no such address. */
function listen(host: string, port = 0): Promise<number | null> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once('error', () => done(null));
    srv.listen({ port, host }, () => {
      open.push(srv);
      done((srv.address() as { port: number }).port);
    });
  });
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('isPortFree', () => {
  it('a really free port is free', async () => {
    const p = await listen('127.0.0.1');
    expect(p).not.toBeNull();
    await new Promise((r) => open.pop()?.close(r));
    expect(await isPortFree(p as number)).toBe(true);
  });

  for (const host of ['::', '0.0.0.0', '127.0.0.1', '::1']) {
    it(`a listener on ${host} makes the port busy`, async (ctx) => {
      const p = await listen(host);
      if (p === null) return ctx.skip();
      expect(await isPortFree(p)).toBe(false);
    });
  }

  it('the port is free again after the listener closes', async () => {
    const p = await listen('0.0.0.0');
    expect(p).not.toBeNull();
    expect(await isPortFree(p as number)).toBe(false);
    await new Promise((r) => open.pop()?.close(r));
    expect(await isPortFree(p as number)).toBe(true);
  });
});
