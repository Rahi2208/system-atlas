import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests of the web package: plain Vitest in the Node environment (spec Q5: NO jsdom / happy-dom).
// The browser tests (`test/e2e/*.e2e.test.ts`, real headless Chromium) are their own project in the root config (`web-e2e`): they start
// the team-chat fixture on the fixed ports 3001/5173 and must run alone, after the other projects.
export default defineConfig({
  test: {
    name: 'web',
    testTimeout: 120_000,
    hookTimeout: 120_000,
    exclude: [...configDefaults.exclude, 'test/e2e/**'],
    sequence: { groupOrder: 0 },
    passWithNoTests: true,
  },
});
