import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_ERROR_STATUS, ApiErrorBodySchema } from '@system-atlas/schema';
import type { ApiErrorCode } from '@system-atlas/schema';

/** the one thing we need of a schema (the strict Zod schemas of `@system-atlas/schema`): the server needs no `zod` dependency of its own */
export interface Checker {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false };
}

/** An error with a code and a status that is safe to show (code + args only, B6). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly args: (string | number)[];
  constructor(code: ApiErrorCode, args: (string | number)[] = [], status?: number) {
    super(code);
    this.name = 'ApiError';
    this.code = code;
    this.args = args;
    this.status = status ?? API_ERROR_STATUS[code];
  }
}

export const BODY_LIMIT = 64 * 1024;

const FIXED = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
} as const;
const CSP = "default-src 'none'; frame-ancestors 'none'";
const CSP_PAGE = "default-src 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'";

/** The headers every response carries. NEVER an `Access-Control-*` header. */
export function fixedHeaders(statusPage = false): Record<string, string> {
  return { ...FIXED, 'Content-Security-Policy': statusPage ? CSP_PAGE : CSP };
}

export function stderrLine(text: string): void {
  try {
    process.stderr.write(`${text}\n`);
  } catch {
    /* a closed stderr must not take the server down */
  }
}

function canWrite(res: ServerResponse): boolean {
  return !res.headersSent && !res.writableEnded && !res.destroyed;
}

function sendText(res: ServerResponse, status: number, type: string, text: string, extra: Record<string, string> = {}, statusPage = false): void {
  if (!canWrite(res)) return;
  res.writeHead(status, { ...fixedHeaders(statusPage), 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(text)), ...extra });
  res.end(text);
}

/** Validate against the strict schema, then send. A body that fails its own schema is 500 `response.invalid`: never the raw object. */
export function sendJson(res: ServerResponse, status: number, body: unknown, schema: Checker, extra: Record<string, string> = {}): void {
  let text: string;
  try {
    const checked = schema.safeParse(body);
    if (!checked.success) {
      stderrLine('response.invalid');
      sendError(res, 500, 'response.invalid');
      return;
    }
    text = JSON.stringify(checked.data);
  } catch {
    stderrLine('response.invalid');
    sendError(res, 500, 'response.invalid');
    return;
  }
  sendText(res, status, 'application/json; charset=utf-8', text, extra);
}

export function sendError(res: ServerResponse, status: number, code: string, args: (string | number)[] = [], extra: Record<string, string> = {}): void {
  const body = { error: { code, args } };
  const ok = ApiErrorBodySchema.safeParse(body);
  const text = JSON.stringify(ok.success ? ok.data : { error: { code: 'server.error', args: [] } });
  sendText(res, status, 'application/json; charset=utf-8', text, extra);
}

export function sendApiError(res: ServerResponse, e: ApiError, extra: Record<string, string> = {}): void {
  sendError(res, e.status, e.code, e.args, extra);
}

export function sendHtml(res: ServerResponse, html: string): void {
  sendText(res, 200, 'text/html; charset=utf-8', html, {}, true);
}

/** The CSP of the built UI (M4.3a rule 2): no `unsafe-inline`, no `unsafe-eval`, only this origin. */
const UI_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A file of the built UI from the allowlist (D-W3): fixed headers, the UI CSP, the file's own cache rule. `If-None-Match` with its ETag is a 304. */
export function sendStatic(res: ServerResponse, file: { bytes: Buffer; type: string; etag: string; cache: string }, ifNoneMatch: string | undefined): void {
  if (!canWrite(res)) return;
  const head = { ...FIXED, 'Content-Security-Policy': UI_CSP, 'Cache-Control': file.cache, ETag: file.etag };
  if (ifNoneMatch !== undefined && ifNoneMatch === file.etag) {
    res.writeHead(304, head);
    res.end();
    return;
  }
  res.writeHead(200, { ...head, 'Content-Type': file.type, 'Content-Length': String(file.bytes.length) });
  res.end(file.bytes);
}

/** the NAME of an exception and nothing else: never its message, never its stack */
export function errorName(e: unknown): string {
  const n = e instanceof Error ? e.name : typeof e;
  return /^[A-Za-z0-9_]{1,40}$/.test(n) ? n : 'Error';
}

export type BodyResult = { kind: 'ok'; data: Buffer } | { kind: 'tooLarge' } | { kind: 'aborted' };

/** Read at most `limit` bytes. Past the limit the rest is thrown away as it arrives (never buffered), and the caller answers 413. */
export function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const cl = req.headers['content-length'];
    if (cl !== undefined && /^[0-9]+$/.test(cl) && Number(cl) > limit) {
      req.resume();
      resolve({ kind: 'tooLarge' });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (r: BodyResult): void => {
      if (done) return;
      done = true;
      req.off('end', onEnd);
      req.off('error', onGone);
      req.off('close', onGone);
      if (r.kind !== 'tooLarge') req.off('data', onData);
      resolve(r);
    };
    const onData = (c: Buffer): void => {
      if (done) return; // after `tooLarge` the data is only drained
      total += c.length;
      if (total > limit) {
        chunks.length = 0;
        finish({ kind: 'tooLarge' });
        return;
      }
      chunks.push(c);
    };
    const onEnd = (): void => finish({ kind: 'ok', data: Buffer.concat(chunks) });
    const onGone = (): void => finish({ kind: 'aborted' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onGone);
    req.on('close', onGone);
  });
}

/** `application/json` with an optional charset and nothing else */
export function isJsonType(value: string | undefined): boolean {
  if (value === undefined) return false;
  return (value.split(';')[0] ?? '').trim().toLowerCase() === 'application/json';
}

/** Parse a JSON body: undefined when it is not valid UTF-8 or not valid JSON (a BOM is NOT skipped, so it is invalid). */
export function parseJson(data: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** the raw values of every header called `name` (Node would merge or drop a doubled one) */
export function rawHeaderValues(req: IncomingMessage, name: string): string[] {
  const out: string[] = [];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) if ((raw[i] ?? '').toLowerCase() === name) out.push(raw[i + 1] ?? '');
  return out;
}

/** a request-log safe version of a path: no query, only printable ASCII, cut. `_` replaces anything else. */
export function logPath(url: string): string {
  const q = url.indexOf('?');
  const p = q < 0 ? url : url.slice(0, q);
  return p.slice(0, 200).replace(/[^\x21-\x7e]/g, '_');
}
