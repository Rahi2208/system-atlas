// folder.unreadable for runTests by fault injection (this box runs as root, so a real chmod 000 cannot be tested).
// node:fs/promises `readdir` is wrapped and throws for ONE path; everything else is the real code.
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ target: '', code: 'EACCES', hits: 0 }));

vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (state.target !== '' && String(args[0]) === state.target) {
        state.hits++;
        throw Object.assign(new Error(`${state.code}: injected`), { code: state.code });
      }
      return actual.readdir(...args);
    }) as typeof actual.readdir,
  };
});

const { runTests, AtlasError } = await import('../src/index.ts');
const { cleanupAfterAll, makeProject, runnerFixture } = await import('./helpers.ts');
cleanupAfterAll();

describe('folder.unreadable (fault injection on readdir of the root)', () => {
  it('EACCES on the root -> AtlasError folder.unreadable (not folder.notFound)', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-pass') });
    state.target = proj;
    state.code = 'EACCES';
    try {
      const e = await runTests({ rootDir: proj, trust: true }).then(() => null, (x: unknown) => x);
      expect(state.hits).toBeGreaterThanOrEqual(1);
      expect(e).toBeInstanceOf(AtlasError);
      expect((e as InstanceType<typeof AtlasError>).code).toBe('folder.unreadable');
    } finally {
      state.target = '';
    }
  });

  it('ENOENT on the root (vanished after stat) -> folder.notFound', async () => {
    const proj = await makeProject({ from: runnerFixture('vitest-pass') });
    state.target = proj;
    state.code = 'ENOENT';
    try {
      const e = await runTests({ rootDir: proj, trust: true }).then(() => null, (x: unknown) => x);
      expect((e as InstanceType<typeof AtlasError>).code).toBe('folder.notFound');
    } finally {
      state.target = '';
    }
  });
});
