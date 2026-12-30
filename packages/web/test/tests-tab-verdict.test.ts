// M4.3c u22 r3 (spec 5.2b (2)): the green line "Semua test lulus" only for a run that is really clean; neutral lines otherwise. Rendered with the real component (static markup).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TestCase, TestRun } from '@system-atlas/schema';
import { dictionaries } from '../src/i18n/index.ts';
import type { Lang } from '../src/i18n/index.ts';
import type { AppState } from '../src/state/store.ts';
import { TestsTab } from '../src/ui/TestsTab.tsx';

const tc = (file: string, status: TestCase['status'], attempts: TestCase['attempts'] = []): TestCase => ({ id: `${file}::t`, file, fullName: 't', ancestors: [], title: 't', status, attempts });
function run(tests: TestCase[], over: Partial<TestRun> = {}): TestRun {
  const files = over.files ?? [...new Set(tests.map((t) => t.file))].map((file) => ({ file, status: 'passed' as const }));
  return {
    schemaVersion: 1,
    runner: 'vitest',
    isolation: 'none',
    limits: { timeoutMs: 1, maxOutputBytes: 1, cpuEnforced: false, memoryEnforced: false },
    exitCode: 0,
    timedOut: false,
    truncated: false,
    durationMs: 10,
    totals: { files: files.length, tests: tests.length, pass: tests.filter((t) => t.status === 'pass').length, flaky: tests.filter((t) => t.status === 'flaky').length, fail: tests.filter((t) => t.status === 'fail').length, skipped: tests.filter((t) => t.status === 'skipped').length, todo: tests.filter((t) => t.status === 'todo').length },
    tests,
    diagnostics: [],
    ...over,
    files,
  } as TestRun;
}
const html = (r: TestRun, lang: Lang = 'id'): string => renderToStaticMarkup(createElement(TestsTab, { lang, state: { tests: { status: 'ready', data: { apiVersion: 1, tests: r }, error: null }, recording: { status: 'idle', data: null, error: null }, graph: { status: 'idle', data: null, error: null }, job: null } as unknown as AppState, onOpenWork() {}, onSelectFlow() {}, onShowFlow() {} }));
const green = (h: string): boolean => h.includes('data-testid="tests-allpass"');
const neutral = (h: string): string | null => /data-testid="tests-neutral" data-kind="([a-zA-Z]+)"/.exec(h)?.[1] ?? null;
const pass = (): TestCase[] => [tc('a.ts', 'pass'), tc('b.ts', 'pass')];

describe('the green line only for a clean run', () => {
  it('clean run: the green line, no neutral line', () => {
    const h = html(run(pass()));
    expect(green(h)).toBe(true);
    expect(neutral(h)).toBeNull();
    expect(h).toContain(dictionaries.id['ui.tests.allPass']);
  });
  const cases: [string, TestRun, string][] = [
    ['a failed file with no failed TestCase (hook)', run(pass(), { files: [{ file: 'a.ts', status: 'failed', message: 'afterAll threw' }, { file: 'b.ts', status: 'passed' }], exitCode: 1 }), 'failed'],
    ['an error file', run(pass(), { files: [{ file: 'a.ts', status: 'error', message: 'x' }, { file: 'b.ts', status: 'passed' }], exitCode: 1 }), 'failed'],
    ['timedOut', run(pass(), { timedOut: true }), 'notClean'],
    ['truncated', run(pass(), { truncated: true }), 'notClean'],
    ['exitCode 1 without a failed test', run(pass(), { exitCode: 1 }), 'notClean'],
    ['exitCode null', run(pass(), { exitCode: null }), 'notClean'],
    ['all skipped', run([tc('a.ts', 'skipped'), tc('a.ts', 'todo')]), 'nothing'],
    ['0 tests', run([]), 'nothing'],
  ];
  for (const [name, r, kind] of cases) {
    it(`${name}: NO green line`, () => {
      const h = html(r);
      expect(green(h), name).toBe(false);
      expect(h).not.toContain(dictionaries.id['ui.tests.allPass']!);
      if (kind === 'failed') expect(h).toContain('data-testid="tests-failure"');
      else expect(neutral(h), name).toBe(kind);
    });
  }
  it('the failed hook file is in the failure list with its message', () => {
    const h = html(run(pass(), { files: [{ file: 'a.ts', status: 'failed', message: 'afterAll threw' }, { file: 'b.ts', status: 'passed' }], exitCode: 1 }));
    expect(h).toContain('afterAll threw');
    expect(h).toContain(dictionaries.id['ui.tests.fail.fileFailed']!);
  });
  it('the neutral lines exist in id, en and es and are different words from the green line', () => {
    for (const l of ['id', 'en', 'es'] as const) {
      for (const k of ['ui.tests.neutral.notClean', 'ui.tests.neutral.nothing', 'ui.tests.fail.fileFailed']) expect(dictionaries[l][k], `${l} ${k}`).toBeTypeOf('string');
      expect(html(run(pass(), { timedOut: true }), l)).toContain(dictionaries[l]['ui.tests.neutral.notClean']!);
      expect(html(run([]), l)).toContain(dictionaries[l]['ui.tests.neutral.nothing']!);
    }
  });
});
