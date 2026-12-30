import { it } from 'vitest';

// Blocks its worker for ever. Only the timeout of the runner can end this run.
it('spins', () => {
  while (true) {
    // busy loop on purpose
  }
});
