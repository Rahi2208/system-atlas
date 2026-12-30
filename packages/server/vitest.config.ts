import { configDefaults, defineConfig } from 'vitest/config';

// The server tests start real listeners (ephemeral ports) and fake timers, so they run one file at a time.
// `test/e2e.test.ts` needs the FIXED ports 3001/5173 (the team-chat fixture), so it is its own project in the root config
// (`server-e2e`, group order 1: it runs alone after the rest) and is left out here.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    exclude: [...configDefaults.exclude, 'test/e2e.test.ts'],
    sequence: { groupOrder: 0 },
    passWithNoTests: true,
  },
});
