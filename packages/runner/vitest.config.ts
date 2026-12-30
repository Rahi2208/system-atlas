import { defineConfig } from 'vitest/config';

// The runner tests start real Vitest and Jest child processes (fixtures), so they get long timeouts and
// run one file at a time: the hang and noisy tests measure time, and parallel files would only add noise.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    passWithNoTests: true,
  },
});
