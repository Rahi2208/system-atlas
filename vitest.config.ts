import { defineConfig } from 'vitest/config';

// Each package under packages/ is one test project.
// Fixtures are data and never run as tests (api.test.js in team-chat fails on purpose, it is for M2).
//
// Recorder runs by itself in group 1. Server and web browser tests use the same
// fixture ports, so their groups run separately after the recorder.
export default defineConfig({
  test: {
    projects: [
      'packages/*',
      {
        test: {
          name: 'server-e2e',
          root: 'packages/server',
          include: ['test/e2e.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 120_000,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
      // M4.3a: the browser tests of the web UI (real headless Chromium). The team-chat one needs the same fixed ports 3001/5173, so this
      // project runs alone, in group 3 AFTER `server-e2e` (group 2), and its files one at a time.
      {
        test: {
          name: 'web-e2e',
          root: 'packages/web',
          include: ['test/e2e/*.e2e.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 200_000,
          fileParallelism: false,
          sequence: { groupOrder: 3 },
        },
      },
    ],
    passWithNoTests: true,
  },
});
