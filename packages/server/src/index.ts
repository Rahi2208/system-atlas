import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_ERROR_STATUS } from '@system-atlas/schema';
import { createHandler } from './app.ts';
import { resolveDeps } from './deps.ts';
import type { Deps } from './deps.ts';
import { fixedHeaders, stderrLine } from './http.ts';
import { IgnoreWriter } from './ignore-write.ts';
import { JobManager } from './jobs.ts';
import { SseHub } from './sse.ts';
import { sweepStaleIndexDirs } from './sweep.ts';
import { DEFAULT_STATIC_ROOT, createStaticHandler } from './static.ts';

export type { Deps, WriteFs } from './deps.ts';

export interface AtlasServerOptions {
  rootDir: string;
  trust: boolean;
  token?: string;
  port?: number;
  deps?: Partial<Deps>;
  now?: () => number;
}
export interface AtlasServer {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

const CLIENT_ERRORS: Record<string, { status: number; code: keyof typeof API_ERROR_STATUS }> = {
  HPE_HEADER_OVERFLOW: { status: 431, code: 'header.tooLarge' },
};

/**
 * The local server (M4.2): `127.0.0.1` only, a per-run token, Host/Origin/token checks on every request, no CORS, strict limits, strict
 * schemas on every response. Node built-ins only. It starts the automatic static analysis itself right after it listens (A-M4.2-4).
 */
export async function createAtlasServer(opts: AtlasServerOptions): Promise<AtlasServer> {
  if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535)) throw new RangeError('port');
  const deps = resolveDeps(opts.deps);
  await sweepStaleIndexDirs(); // P3-1: leftovers of a killed Apply, before anything else; a failure only warns
  const now = opts.now ?? ((): number => Date.now());
  const token = opts.token ?? randomBytes(32).toString('base64url');
  // M4.3a (D-W3): the built UI is read once, here. No usable `dist` = the status page and one hint line (no path, no token).
  const statics = await createStaticHandler({ root: deps.staticRoot ?? DEFAULT_STATIC_ROOT });
  for (const w of statics.warnings) stderrLine(`UI: ${w}`); // A-M4.3a-10: names and counts only, no machine path
  if (!statics.hasIndex) stderrLine('UI: no built web UI found (packages/web/dist), so / shows the status page. Build it with: pnpm build');
  const base = await mkdtemp(join(tmpdir(), 'atlas-server-')); // the analysis cache lives here, never inside the user's project
  let port = 0;

  const sse = new SseHub({ now, bufferedBytes: (s: Socket) => deps.bufferedBytes(s) });
  const jobs = new JobManager({
    rootDir: opts.rootDir,
    cacheDir: join(base, 'analysis-cache'),
    trust: opts.trust,
    deps,
    now,
    onChange: (j) => sse.job({ jobId: j.id, kind: j.kind, status: j.status, step: j.step }),
  });
  const handler = createHandler({
    getPort: () => port,
    token: Buffer.from(token, 'utf8'),
    rootDir: opts.rootDir,
    trust: opts.trust,
    startedAt: now(),
    now,
    deps,
    jobs,
    sse,
    writer: new IgnoreWriter({ rootDir: opts.rootDir, deps, now }),
    ...(statics.hasIndex ? { statics } : {}),
  });

  const server = createServer(
    {
      maxHeaderSize: 8 * 1024,
      headersTimeout: 10_000,
      requestTimeout: 10_000,
      keepAliveTimeout: 5_000,
      connectionsCheckingInterval: 1_000, // Node looks at the timeouts only this often (A-M4.2-11)
    },
    handler,
  );
  server.maxConnections = 64;
  // A client that sends its request and half-closes at once (`nc`, a raw test client) still gets its answer: Node would otherwise abort the
  // request the moment it sees the FIN, before an `await` in a route finished. The handler ends the socket after the response (app.ts).
  (server as unknown as { httpAllowHalfOpen: boolean }).httpAllowHalfOpen = true;
  // a request Node itself refuses (too big a header, bad bytes, a timeout): an error body, never a stack, and no CORS header either
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    if (!socket.writable || socket.destroyed) {
      socket.destroy();
      return;
    }
    if (err.code === 'ERR_HTTP_REQUEST_TIMEOUT') {
      // a slow client (headers or body not finished in 10 s) is simply cut: no answer, so nothing is left for it to read
      socket.destroy();
      return;
    }
    const known = CLIENT_ERRORS[err.code ?? ''];
    const status = known?.status ?? 400;
    const text = JSON.stringify({ error: { code: known?.code ?? 'request.invalid', args: [] } });
    const head = Object.entries({ ...fixedHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)), Connection: 'close' })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.end(`HTTP/1.1 ${status} ${status === 431 ? 'Request Header Fields Too Large' : 'Bad Request'}\r\n${head}\r\n${text}`, () => socket.destroy());
  });

  try {
    await new Promise<void>((ok, bad) => {
      server.once('error', bad);
      server.listen(opts.port ?? 0, '127.0.0.1', () => {
        server.off('error', bad);
        ok();
      });
    });
  } catch (e) {
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  port = (server.address() as { port: number }).port;

  jobs.start('analyze'); // the automatic static analysis: it executes nothing of the project

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const closed = new Promise<void>((ok) => server.close(() => ok()));
      await sse.closeAll();
      await jobs.shutdown();
      server.closeAllConnections();
      await closed;
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    })();
    return closing;
  };

  return { url: `http://127.0.0.1:${port}`, token, port, close };
}
