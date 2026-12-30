import { beforeAll, describe, expect, it } from 'vitest';

describe('hook before', () => {
  // throws on purpose: the file fails, and no test of it ever runs
  beforeAll(() => {
    throw new Error('beforeAll failed on purpose');
  });

  it('first', () => {
    expect(1 + 1).toBe(2);
  });

  it('second', () => {
    expect(2 + 2).toBe(4);
  });
});
