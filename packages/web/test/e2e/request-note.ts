// u18 (reviewer round 1, B1): one line per API request for a failure message. Pure, so it is tested without a browser (u18-request-note.test.ts).
// The token never appears: every place it could show up (method, path) is scrubbed, and the Authorization header is only summarized.

export interface NotedRequest {
  method: string;
  path: string;
  auth: string | undefined;
}

export function requestNote(requests: readonly NotedRequest[], token: string): string[] {
  const scrub = (s: string): string => (token === '' ? s : s.split(token).join('<token>'));
  const auth = (a: string | undefined): string => (a === undefined ? 'none' : a === `Bearer ${token}` ? 'this-session' : 'other');
  return requests.map((q) => `${scrub(q.method)} ${scrub(q.path)} auth=${auth(q.auth)}`);
}
