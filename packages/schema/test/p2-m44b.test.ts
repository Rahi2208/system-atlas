// M4.4b tester pass 2: killer for the survivor S32 (the branch rule in ApplyResponseSchema is exactly atlas/fix-1..50).
import { describe, expect, it } from 'vitest';
import { ApplyResponseSchema } from '../src/index.ts';

const mk = (branch: string): unknown => ({ apiVersion: 1, branch, commit: 'a'.repeat(40), identity: 'user' });
describe('A-M4.4-6 (S32) the branch in the Apply answer is atlas/fix-N with N from 1 to 50 only', () => {
  it('accepts 1, 9, 10, 49, 50', () => {
    for (const n of [1, 9, 10, 49, 50]) expect(ApplyResponseSchema.safeParse(mk(`atlas/fix-${n}`)).success, String(n)).toBe(true);
  });
  it('rejects 0, 51, 59, 60, 099, 01 and a branch with a prefix or suffix', () => {
    for (const b of ['atlas/fix-0', 'atlas/fix-51', 'atlas/fix-59', 'atlas/fix-60', 'atlas/fix-099', 'atlas/fix-01', 'xatlas/fix-1', 'atlas/fix-1x', 'atlas/fix-1\n'])
      expect(ApplyResponseSchema.safeParse(mk(b)).success, b).toBe(false);
  });
});
