import { API_VERSION, SCHEMA_VERSION } from '@system-atlas/schema';
import type { TestRun } from '@system-atlas/schema';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createApi } from '../src/api/client.ts';
import { createStore } from '../src/state/store.ts';
import type { AppState } from '../src/state/store.ts';
import { TestsTab } from '../src/ui/TestsTab.tsx';
import { deferred, fakeFetch, jsonResponse, newToken, session } from './helpers.ts';

const emptyRun: TestRun = {
  schemaVersion: SCHEMA_VERSION,
  runner: 'vitest',
  isolation: 'none',
  limits: { timeoutMs: 1000, maxOutputBytes: 2048, cpuEnforced: false, memoryEnforced: false },
  exitCode: 0,
  durationMs: 1234,
  timedOut: false,
  truncated: false,
  totals: { files: 0, tests: 0, pass: 0, fail: 0, flaky: 0, skipped: 0, todo: 0 },
  files: [],
  tests: [],
  diagnostics: [],
};

function setup(testsReply: Response | Promise<Response>) {
  const wire = fakeFetch(({ url }) => {
    if (url === '/api/session') return jsonResponse(200, session());
    if (url === '/api/tests') return testsReply;
    return jsonResponse(404, { error: { code: 'not.ready', args: [] } });
  });
  const store = createStore({
    api: createApi({ token: newToken(), fetch: wire.fetch }),
    events: () => ({ close() {}, stats: () => ({ ignored: 0 }) }),
    clearToken() {},
  });
  store.start();
  return {
    store,
    render: () => renderToStaticMarkup(createElement(TestsTab, { lang: 'id', state: store.getState(), onOpenWork() {}, onSelectFlow() {}, onShowFlow() {} })),
  };
}

it('renders loading while the initial GET /api/tests is pending, then the empty state for not.ready', async () => {
  const pending = deferred<Response>();
  const { store, render } = setup(pending.promise);
  try {
    await expect.poll(() => store.getState().tests.status).toBe('loading');
    expect(render()).toContain('data-testid="tests-loading"');
    pending.resolve(jsonResponse(404, { error: { code: 'not.ready', args: [] } }));
    await expect.poll(() => store.getState().tests.status).toBe('idle');
    expect(render()).toContain('data-testid="tests-open-work"');
    expect(render()).not.toContain('data-testid="error-box"');
  } finally {
    store.stop();
  }
});

it.each([
  ['server.error', 500, { error: { code: 'server.error', args: [] } }],
  ['response.invalid', 200, { apiVersion: API_VERSION, tests: { ...emptyRun, unexpected: true } }],
  ['response.invalid', 200, { apiVersion: API_VERSION, tests: { ...emptyRun, durationMs: -1 } }],
])('renders %s as an error alert for HTTP %s', async (code, status, payload) => {
  const { store, render } = setup(jsonResponse(status, payload));
  try {
    await expect.poll(() => store.getState().tests.status).toBe('error');
    expect(store.getState().tests.data).toBeNull();
    expect(render()).toContain(`role="alert" data-testid="error-box" data-code="${code}"`);
  } finally {
    store.stop();
  }
});

it('renders the mixed run from its initial API response with the latest failure and honest labels', async () => {
  const files: TestRun['files'] = [
    { file: 'a-ok.ts', status: 'passed' },
    { file: 'b-skipped.ts', status: 'skipped' },
    { file: 'c-flaky.ts', status: 'passed' },
    { file: 'd-failed.ts', status: 'failed' },
    { file: 'e-error.ts', status: 'error', message: 'Could not load file' },
  ];
  const tests: TestRun['tests'] = files.slice(0, 4).map(({ file }, index) => ({
    id: `${file}::case`,
    file,
    fullName: file,
    title: file,
    ancestors: [],
    status: (['pass', 'skipped', 'flaky', 'fail'] as const)[index]!,
    attempts: [],
  }));
  tests[0]!.attempts = [{ n: 1, status: 'passed', durationMs: 1 }];
  tests[2]!.attempts = [{ n: 1, status: 'failed', durationMs: 1 }, { n: 2, status: 'passed', durationMs: 1 }];
  tests[3]!.attempts = [
    { n: 1, status: 'failed', durationMs: 1, message: 'Earlier failure' },
    { n: 2, status: 'failed', durationMs: 1, message: 'Expected <value>\u202E' },
  ];
  const run: TestRun = {
    ...emptyRun,
    files,
    tests,
    totals: { files: 5, tests: 4, pass: 1, fail: 1, flaky: 1, skipped: 1, todo: 0 },
    exitCode: 1,
    timedOut: true,
    truncated: true,
    diagnostics: [{ code: 'run.timeout', severity: 'warn', args: [] }],
  };
  const { store, render } = setup(jsonResponse(200, { apiVersion: API_VERSION, tests: run }));
  try {
    await expect.poll(() => store.getState().tests.status).toBe('ready');
    const html = render();
    expect(html).toContain('data-pass="2" data-of="3">2 / 3');
    expect(html).toMatch(/data-testid="tests-num-actions"[^>]*>–<\/dd>/);
    expect(html).toContain('data-testid="tests-num-duration">1,2 s');
    const table = html.match(/<tbody>(.*?)<\/tbody>/)?.[1] ?? '';
    expect(table.match(/[a-e]-[a-z]+\.ts/g)).toEqual(['d-failed.ts', 'e-error.ts', 'c-flaky.ts', 'a-ok.ts', 'b-skipped.ts']);
    expect(html).toContain('Could not load file');
    expect(html).toContain('Expected &lt;value&gt;');
    expect(html).toContain('‹U+202E›');
    expect(html).not.toContain('Earlier failure');
    expect(html).toContain('gagal lalu lulus (2 percobaan)');
    const diagnostic = html.match(/<li\b[^>]*\bdata-testid="tests-diagnostic"[^>]*>[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(diagnostic).toContain('data-severity="warn"');
    expect(diagnostic).toContain('Test berjalan terlalu lama dan dihentikan.');
    expect(diagnostic).not.toContain('data-code=');
    for (const label of ['tanpa isolasi', 'CPU tidak dibatasi', 'RAM tidak dibatasi', 'kena batas waktu', 'hasil terpotong']) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('data-key="exit"');
  } finally {
    store.stop();
  }
});

it('renders only the first 200 sorted file rows from a 5,000-test response', async () => {
  const files = Array.from({ length: 1000 }, (_, index) => ({
    file: `test-${String(999 - index).padStart(3, '0')}.ts`,
    status: 'passed' as const,
  }));
  const tests = files.flatMap(({ file }) =>
    Array.from({ length: 5 }, (_, index) => ({
      id: `${file}::case ${index}`,
      file,
      fullName: `case ${index}`,
      title: `case ${index}`,
      ancestors: [],
      status: 'pass' as const,
      attempts: [{ n: 1, status: 'passed' as const, durationMs: 1 }],
    })),
  );
  const run: TestRun = { ...emptyRun, files, tests, totals: { ...emptyRun.totals, files: 1000, tests: 5000, pass: 5000 } };
  const reply: NonNullable<AppState['tests']['data']> = { apiVersion: API_VERSION, tests: run };
  const { store, render } = setup(jsonResponse(200, reply));
  try {
    await expect.poll(() => store.getState().tests.status).toBe('ready');
    const html = render();
    expect(html.match(/data-testid="tests-row"/g)).toHaveLength(200);
    expect(html).toContain('test-000.ts');
    expect(html).toContain('test-199.ts');
    expect(html).not.toContain('test-200.ts');
    expect(html).toContain('data-testid="tests-rows-more"');
  } finally {
    store.stop();
  }
});
