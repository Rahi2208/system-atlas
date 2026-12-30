import { describe, expect, it } from 'vitest';

describe('late error', () => {
  it('schedules an error that nobody catches', () => {
    setTimeout(() => {
      throw new Error('late');
    }, 0);
    expect(1 + 1).toBe(2);
  });

  it('waits, so the late error fires while the file is still running', async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(2 + 2).toBe(4);
  });
});
