import { request } from 'node:http';
import { connect, createServer } from 'node:net';

// Port check and readiness (M3-3). The HTTP ready check goes to 127.0.0.1; the port check looks at loopback and wildcard.

const POLL_MS = 100;
const TRY_TIMEOUT_MS = 1000;

const CONNECT_TIMEOUT_MS = 300;
const NO_FAMILY = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL']);

/** Does something accept a TCP connection on this address? Closed at once, nothing is sent. */
export function accepts(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const sock = connect({ port, host });
    sock.setTimeout(CONNECT_TIMEOUT_MS);
    sock.once('connect', () => {
      sock.destroy();
      done(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      done(false);
    });
    sock.once('error', () => {
      sock.destroy();
      done(false);
    });
  });
}

/** Can we listen here? A family the box does not have (EAFNOSUPPORT, EADDRNOTAVAIL) does not count as busy. */
function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((done) => {
    const srv = createServer();
    srv.once('error', (err: NodeJS.ErrnoException) => done(NO_FAMILY.has(err.code ?? '')));
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => done(true));
    });
  });
}

/**
 * Is this port free? Busy if something accepts a connection on 127.0.0.1 or ::1, or if we cannot listen
 * on loopback or on the wildcard addresses. A listener without a host (`app.listen(3001)`) sits on `::`
 * or 0.0.0.0, and on macOS binding 127.0.0.1 still works then, so one address is not enough (E9).
 */
export async function isPortFree(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '::1']) if (await accepts(port, host)) return false;
  for (const host of ['127.0.0.1', '::1', '::', '0.0.0.0']) if (!(await canBind(port, host))) return false;
  return true;
}

type Try = 'answered' | 'refused' | 'silent';

/** One GET. 'answered' = any HTTP status. 'refused' = nobody listens. 'silent' = a connection, but no HTTP answer. */
function tryOnce(port: number, path: string): Promise<Try> {
  return new Promise((done) => {
    let connected = false;
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false, timeout: TRY_TIMEOUT_MS }, (res) => {
      res.resume();
      res.destroy();
      done('answered');
    });
    req.on('socket', (s) => {
      if (s.connecting) s.once('connect', () => (connected = true));
      else connected = true;
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(connected ? 'silent' : 'refused'));
    req.end();
  });
}

export type ReadyResult = 'ok' | 'exit' | 'timeout' | 'notListening' | 'aborted';

/**
 * Poll until the port answers with any HTTP status.
 * 'exit' = the process ended first. 'notListening' = time ran out and nothing ever accepted a connection.
 * 'timeout' = time ran out and something accepted a connection but never answered HTTP.
 */
export async function waitReady(opts: {
  port: number;
  readyPath: string;
  timeoutMs: number;
  hasExited: () => boolean;
  signal?: AbortSignal | undefined;
}): Promise<ReadyResult> {
  const deadline = Date.now() + opts.timeoutMs;
  let everConnected = false;
  for (;;) {
    if (opts.signal?.aborted) return 'aborted';
    if (opts.hasExited()) return 'exit';
    const r = await tryOnce(opts.port, opts.readyPath);
    if (r === 'answered') return opts.hasExited() ? 'exit' : 'ok';
    if (r === 'silent') everConnected = true;
    if (Date.now() >= deadline) return everConnected ? 'timeout' : 'notListening';
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}
