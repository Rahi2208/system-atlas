import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { rawHeaderValues } from './http.ts';

export type Refusal = { status: number; code: string };

/**
 * The checks in the order the spec fixes: (1) Host, (2) method, (3) Origin. The token (4) is judged last, in `tokenOk`.
 * Returns the refusal, or null when the request may go on.
 */
export function checkRequest(req: IncomingMessage, port: number): Refusal | null {
  // a doubled Host is refused too (Node keeps only the first one and would not tell us)
  if (rawHeaderValues(req, 'host').length !== 1 || req.headers.host !== `127.0.0.1:${port}`) return { status: 421, code: 'host.invalid' };
  const method = req.method ?? '';
  if (method === 'OPTIONS') return { status: 403, code: 'origin.invalid' }; // no CORS answer of any kind
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return { status: 405, code: 'method.invalid' };
  const origins = rawHeaderValues(req, 'origin');
  const want = `http://127.0.0.1:${port}`;
  if (origins.length > 1) return { status: 403, code: 'origin.invalid' };
  if (origins.length === 1 && origins[0] !== want) return { status: 403, code: 'origin.invalid' };
  if (origins.length === 0 && method !== 'GET') return { status: 403, code: 'origin.invalid' };
  return null;
}

/** Only `Authorization: Bearer <token>` (exact case, one header, one space). A length mismatch is a plain false: no timing leak of the content. */
export function tokenOk(req: IncomingMessage, token: Buffer): boolean {
  const values = rawHeaderValues(req, 'authorization');
  if (values.length !== 1) return false;
  const v = values[0] ?? '';
  if (!v.startsWith('Bearer ')) return false;
  const given = Buffer.from(v.slice(7), 'utf8');
  if (given.length !== token.length) return false;
  return timingSafeEqual(given, token);
}
