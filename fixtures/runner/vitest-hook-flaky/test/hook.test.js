import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

// The marker file lives next to this test, so it is inside the working copy and never in the user's
// folder. First run: it is missing, beforeAll creates it and throws. Rerun: it exists, beforeAll passes.
const marker = fileURLToPath(new URL('../hook.marker', import.meta.url));

describe('hook flaky', () => {
  beforeAll(() => {
    if (!existsSync(marker)) {
      writeFileSync(marker, '1');
      throw new Error('first attempt: beforeAll fails on purpose');
    }
  });

  it('first', () => {
    expect(1 + 1).toBe(2);
  });

  it('second', () => {
    expect(2 + 2).toBe(4);
  });
});
