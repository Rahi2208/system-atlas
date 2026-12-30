import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The counter file lives next to this test, so it is inside the working copy and never in the
// user's folder. First run: the file is missing, the test creates it and fails. Rerun: it exists, passes.
const counter = fileURLToPath(new URL('../flaky.counter', import.meta.url));

describe('flaky', () => {
  it('always passes', () => {
    expect(true).toBe(true);
  });

  it('fails once, then passes', () => {
    if (!existsSync(counter)) {
      writeFileSync(counter, '1');
      expect.fail('first attempt fails on purpose');
    }
    expect(existsSync(counter)).toBe(true);
  });
});
