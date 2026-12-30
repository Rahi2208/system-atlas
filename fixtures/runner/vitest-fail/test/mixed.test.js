import { describe, expect, it } from 'vitest';

describe('mixed', () => {
  it('passes one', () => {
    expect(1).toBe(1);
  });

  it('passes two', () => {
    expect('a' + 'b').toBe('ab');
  });

  // fails on purpose, every time
  it('always fails', () => {
    expect(1 + 1).toBe(3);
  });
});
