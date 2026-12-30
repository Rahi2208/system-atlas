import type { IncomingMessage, ServerResponse } from 'node:http';
import { SseHeartbeatSchema, SseHelloSchema, SseJobEventSchema } from '@system-atlas/schema';
import { fixedHeaders } from './http.ts';

const MAX_CLIENTS = 4;
const MAX_BUFFERED = 256 * 1024;
const HEARTBEAT_MS = 10_000;
const LS = new RegExp(String.fromCharCode(0x2028), 'g');
const PS = new RegExp(String.fromCharCode(0x2029), 'g');

/** Server-sent events. Events: hello, job, heartbeat, bye. One `event:` line and one single-line JSON `data:` line per frame. */
export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(private readonly o: { now: () => number; bufferedBytes: (socket: NonNullable<ServerResponse['socket']>) => number }) {}

  /** a frame can never hold a newline: JSON.stringify escapes them, and the two line separators are escaped here too */
  private frame(event: string, data: unknown): string {
    const json = JSON.stringify(data).replace(LS, '\\u2028').replace(PS, '\\u2029');
    return `event: ${event}\ndata: ${json}\n\n`;
  }

  private prune(): void {
    for (const c of this.clients) if (c.destroyed || c.writableEnded) this.clients.delete(c);
  }

  get full(): boolean {
    this.prune();
    return this.clients.size >= MAX_CLIENTS;
  }

  /** false when the hub is full or shutting down (the caller answers 429) */
  add(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.closed || this.full) return false;
    res.writeHead(200, { ...fixedHeaders(), 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    this.clients.add(res);
    res.once('close', () => {
      this.clients.delete(res);
      this.stopTimerIfIdle();
    });
    req.socket.setNoDelay(true);
    req.socket.once('end', () => res.destroy()); // the client went away (half-open sockets are allowed, so Node would not close it for us)
    this.write(res, this.frame('hello', SseHelloSchema.parse({ apiVersion: 1 })));
    this.startTimer();
    return true;
  }

  private write(res: ServerResponse, text: string): void {
    if (res.destroyed || res.writableEnded) return;
    const socket = res.socket;
    if (socket && this.o.bufferedBytes(socket) > MAX_BUFFERED) {
      // a slow client is dropped, never waited for
      this.clients.delete(res);
      res.destroy();
      return;
    }
    res.write(text);
  }

  private broadcast(event: string, data: unknown): void {
    if (this.closed) return;
    const text = this.frame(event, data);
    for (const c of [...this.clients]) this.write(c, text);
  }

  job(data: { jobId: string; kind: string; status: string; step: string | null }): void {
    const checked = SseJobEventSchema.safeParse(data);
    if (checked.success) this.broadcast('job', checked.data);
  }

  private startTimer(): void {
    if (this.timer !== undefined || this.closed) return;
    this.timer = globalThis.setInterval(() => this.broadcast('heartbeat', SseHeartbeatSchema.parse({ t: this.o.now() })), HEARTBEAT_MS);
  }

  private stopTimerIfIdle(): void {
    if (this.clients.size === 0 && this.timer !== undefined) {
      globalThis.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** shutdown: `bye` to everyone, end every stream, no timer left */
  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== undefined) {
      globalThis.clearInterval(this.timer);
      this.timer = undefined;
    }
    const bye = this.frame('bye', {});
    const ends: Promise<void>[] = [];
    for (const c of this.clients) {
      if (c.destroyed || c.writableEnded) continue;
      ends.push(new Promise<void>((ok) => c.end(bye, () => ok())));
    }
    this.clients.clear();
    await Promise.all(ends);
  }
}
