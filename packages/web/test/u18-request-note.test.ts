// u18 (reviewer round 1, B1): the P2-TOKEN failure message names the requests that came in, and never the token.
import { describe, expect, it } from 'vitest';
import { requestNote } from './e2e/request-note.ts';

const TOKEN = 'u18TOKENabc_DEF-123456789';

describe('u18 requestNote', () => {
  it('names method, path and whose auth it was', () => {
    expect(
      requestNote(
        [
          { method: 'GET', path: '/api/session', auth: undefined },
          { method: 'POST', path: '/api/jobs', auth: `Bearer ${TOKEN}` },
          { method: 'GET', path: '/api/graph', auth: 'Bearer something-else' },
        ],
        TOKEN,
      ),
    ).toEqual(['GET /api/session auth=none', 'POST /api/jobs auth=this-session', 'GET /api/graph auth=other']);
  });

  it('a token in the path (a regression that puts it there) is scrubbed, every time it occurs', () => {
    const out = requestNote([{ method: 'GET', path: `/api/${TOKEN}/x/${TOKEN}`, auth: `Bearer ${TOKEN}` }], TOKEN);
    expect(out).toEqual(['GET /api/<token>/x/<token> auth=this-session']);
    expect(out.join('\n')).not.toContain(TOKEN);
  });

  it('a wrong header that carries the token is summarized, never printed', () => {
    const out = requestNote([{ method: 'GET', path: '/api/session', auth: `Basic ${TOKEN}` }], TOKEN);
    expect(out).toEqual(['GET /api/session auth=other']);
  });
});
