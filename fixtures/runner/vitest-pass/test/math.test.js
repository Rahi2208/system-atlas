import { describe, expect, it } from 'vitest';

describe('math', () => {
  it('adds', () => {
    expect(1 + 2).toBe(3);
  });

  describe('nested', () => {
    it('multiplies', () => {
      expect(3 * 4).toBe(12);
    });

    describe('deeper', () => {
      it('subtracts', () => {
        expect(5 - 2).toBe(3);
      });
    });
  });
});
