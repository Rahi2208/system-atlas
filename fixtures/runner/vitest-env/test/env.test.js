import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Runs inside the working copy. The parent process has SECRET_TOKEN set and the test helper writes a
// .env with a fake value into the temp project before the run. None of that may reach this test.
const copy = process.cwd();
const inside = (p) => {
  const r = resolve(p);
  return r === copy || r.startsWith(copy + sep);
};

describe('scrubbed environment', () => {
  it('SECRET_TOKEN from the parent is not set', () => {
    expect(process.env.SECRET_TOKEN).toBeUndefined();
  });

  it('NODE_OPTIONS is not set', () => {
    expect(process.env.NODE_OPTIONS).toBeUndefined();
  });

  it('.env is not in the copy', () => {
    expect(existsSync(resolve(copy, '.env'))).toBe(false);
  });

  it('HOME points inside the copy', () => {
    expect(inside(process.env.HOME)).toBe(true);
  });

  it('TMPDIR points inside the copy', () => {
    expect(inside(process.env.TMPDIR)).toBe(true);
  });
});
