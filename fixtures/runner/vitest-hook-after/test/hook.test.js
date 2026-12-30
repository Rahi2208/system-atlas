import { afterAll, describe, expect, it } from 'vitest';

describe('hook after', () => {
  // throws on purpose: the test passes, then the file fails
  afterAll(() => {
    throw new Error('afterAll failed on purpose');
  });

  it('passes', () => {
    expect(1 + 1).toBe(2);
  });
});
