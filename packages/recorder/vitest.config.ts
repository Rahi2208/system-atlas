import { defineConfig } from 'vitest/config';

// The recorder tests start real Vite and Express child processes (fixtures), so they get long timeouts and
// run one file at a time (the fixtures use fixed ports).
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    sequence: { groupOrder: 1 },
    passWithNoTests: true,
  },
});
