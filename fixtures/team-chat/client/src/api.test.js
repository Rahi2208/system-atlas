import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteMessage, getMessages } from './api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api', () => {
  it('getMessages returns the list from the server', async () => {
    const rows = [{ id: 1, author: 'ana', text: 'hi' }];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => rows })));
    expect(await getMessages()).toEqual(rows);
  });

  // This test fails on purpose. The server answers 204 (no body) and deleteMessage calls res.json().
  // It is used in M2 to show a real failing test.
  it('deleteMessage works when the server answers 204', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 204,
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      })),
    );
    await expect(deleteMessage(1)).resolves.not.toThrow();
  });
});
