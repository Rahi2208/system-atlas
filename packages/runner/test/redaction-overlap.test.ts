// u01 round 14 (reviewer r11): redaction of values that OVERLAP in the text. The end of value A is the start of value B:
// replacing them one by one left `alpha-<env:TWO>` (the start of ONE stayed). Now the whole range is replaced.
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRedactor, redactedTail } from '../src/redact.ts';
import { cleanupAfterAll, derivedSuccess, fakeProject, fakeReport, runChecked, tmp } from './helpers.ts';

cleanupAfterAll();

const ONE = 'alpha-beta';
const TWO = 'beta-gamma-delta'; // the longer value: the old code replaced this one first and left `alpha-`
const TEXT = `start ${ONE.slice(0, -4)}${TWO} end`; // start alpha-beta-gamma-delta end
const make = (env: Record<string, string>): ReturnType<typeof createRedactor> =>
  createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env, parentEnv: undefined });

describe('U01 round 14: createRedactor with overlapping values', () => {
  it('the case of reviewer: no piece of either value stays, labels in order of their start (any order of the env)', () => {
    expect(TEXT).toBe('start alpha-beta-gamma-delta end');
    for (const env of [{ ONE, TWO }, { TWO, ONE }]) {
      const redact = make(env);
      expect(redact(TEXT)).toBe('start <env:ONE><env:TWO> end');
      expect(redact.plain(TEXT)).toBe('start <env:ONE><env:TWO> end');
    }
  });

  it('a value inside another value: only the outer label, nothing of either stays', () => {
    const redact = make({ OUTER: 'abcdefgh', INNER: 'cdef' });
    expect(redact('x abcdefgh y')).toBe('x <env:OUTER> y');
    expect(redact('x cdef y abcdefgh z')).toBe('x <env:INNER> y <env:OUTER> z');
  });

  it('a value inside another value, and a third value that overlaps the end of the outer one', () => {
    const redact = make({ OUTER: 'abcdefgh', INNER: 'cdef', THIRD: 'ghijkl' });
    expect(redact('x abcdefghijkl y')).toBe('x <env:OUTER><env:THIRD> y');
  });

  it('three values in a chain: one range, three labels in order of their start', () => {
    const A = 'aaaa-bbbb';
    const B = 'bbbb-cccc';
    const C = 'cccc-dddd';
    for (const env of [{ A, B, C }, { C, B, A }]) {
      const redact = make(env);
      expect(redact('x aaaa-bbbb-cccc-dddd y')).toBe('x <env:A><env:B><env:C> y');
      expect(redact('aaaa-bbbb-cccc-dddd')).toBe('<env:A><env:B><env:C>');
      expect(redact('x cccc-dddd y aaaa-bbbb-cccc z')).toBe('x <env:C> y <env:A><env:B> z');
    }
  });

  it('the same value overlapping itself is one range with one label', () => {
    const redact = make({ V: 'abab' });
    expect(redact('x ababab y')).toBe('x <env:V> y');
    expect(redact('abababab')).toBe('<env:V>');
  });

  it('coalesces overlapping occurrences even when a different label occurs between them', () => {
    const redact = make({ A: 'ababa', B: 'babab', INNER: 'baba' });
    expect(redact('abababa')).toBe('<env:A><env:B>');
    expect(redact('abababa / abababa')).toBe('<env:A><env:B> / <env:A><env:B>');
    expect(make({ A: 'abcde', B: 'dexyza' })('abcdexyzabcde')).toBe('<env:A><env:B><env:A>');
  });

  it('values that only touch stay two labels, values that do not overlap are untouched', () => {
    const redact = make({ A: 'abcd', B: 'efgh' });
    expect(redact('abcdefgh')).toBe('<env:A><env:B>');
    expect(redact('abcd efgh abcdabcd')).toBe('<env:A> <env:B> <env:A><env:A>');
  });

  it('the paths come first: an overlap next to a copy path still gives the labels', () => {
    const redact = make({ ONE, TWO });
    expect(redact(`/tmp/c/a ${TEXT} /tmp/p/b`)).toBe('<copy>/a start <env:ONE><env:TWO> end <project>/b');
  });

  it('keeps the path label when env matches cross either edge or contain the whole path', () => {
    const redact = createRedactor({
      copyDir: '/tmp/copy-dir',
      rootDir: '/tmp/sample-project',
      env: { LEFT: 'secret-/tmp', RIGHT: 'copy-dir-private', ENTIRE: '/tmp/sample-project-private' },
    });
    expect(redact('at secret-/tmp/copy-dir-private/file')).toBe('at <copy>/file');
    expect(redact('at /tmp/sample-project-private/file')).toBe('at <project>/file');
  });

  it('drops a partial env suffix before redaction and keeps the last complete UTF-8 characters', () => {
    const redact = createRedactor({
      copyDir: '/tmp/copy-dir',
      rootDir: '/tmp/sample-project',
      env: { PREFIX: 'hidden-end|', CROSSING: 'sample-project-private' },
    });
    const text = 'end|/tmp/sample-project-private';
    expect(redactedTail(redact, text, true, 1024)).toBe('<project>');
    const unicode = '🙂'.repeat(300);
    const tail = redactedTail(redact, `end|${unicode}/tmp/sample-project-private`, true, 1024);
    expect(tail).toBe(`${'🙂'.repeat(253)}<project>`);
    expect(Buffer.byteLength(tail)).toBe(1021);
  });

  it('redactedTail: whole range replaced, also when the start of the output was cut', () => {
    const redact = make({ ONE, TWO });
    expect(redactedTail(redact, TEXT, false, 1024)).toBe('start <env:ONE><env:TWO> end');
    expect(redactedTail(redact, TEXT, true, 1024)).toBe('start <env:ONE><env:TWO> end');
    const tail = redactedTail(redact, `${'x'.repeat(3000)}${TEXT}`, true, 1024);
    expect(tail.endsWith(' <env:ONE><env:TWO> end')).toBe(true);
    expect(tail).not.toMatch(/alpha|beta|gamma|delta/);
  });

  it('keeps the path label when trimming a suffix would split the path match', () => {
    const redact = createRedactor({
      copyDir: '/tmp/copy-dir',
      rootDir: '/tmp/sample-project',
      env: { PREFIX: 'dummy-/tmp', CROSSING: 'sample-project-private' },
    });
    expect(redactedTail(redact, '/tmp/sample-project-private/file', true, 1024)).toBe('<project>/file');
  });
});

const passed = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 'works', status: 'passed' }] }]);
const env = { ONE, TWO };
const expectClean = (text: string): void => {
  for (const piece of ['alpha', 'beta', 'gamma', 'delta']) expect(text, piece).not.toContain(piece);
};

describe('U01 round 14: the overlap is closed in both diagnostics that carry a tail', () => {
  it('run.exitNonZero: stderr tail has `<env:ONE><env:TWO>`, no `alpha-`', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: passed, stderr: `err ${TEXT}\n`, syncOutput: true }] });
    const { run } = await runChecked(project, { env });
    const d = run.diagnostics.find((x) => x.code === 'run.exitNonZero');
    expect(d?.args).toEqual([1, 'err start <env:ONE><env:TWO> end\n', 'first']);
    expectClean(JSON.stringify(run));
    expect(derivedSuccess(run)).toBe(false);
  });

  it('run.exitNonZero: the stdout fallback too', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: passed, stdout: `out ${TEXT}\n`, syncOutput: true }] });
    const { run } = await runChecked(project, { env });
    expect(run.diagnostics.find((x) => x.code === 'run.exitNonZero')?.args).toEqual([1, 'out start <env:ONE><env:TWO> end\n', 'first']);
    expectClean(JSON.stringify(run));
  });

  it('run.reportMissing: stderr tail has `<env:ONE><env:TWO>`, no `alpha-`', async () => {
    const project = await fakeProject({ steps: [{ exit: 1, report: null, stderr: `crash ${TEXT}\n`, syncOutput: true }] });
    const { run } = await runChecked(project, { env });
    const d = run.diagnostics.find((x) => x.code === 'run.reportMissing');
    expect(d?.args).toEqual([1, 'crash start <env:ONE><env:TWO> end\n', 'first', 'missing']);
    expectClean(JSON.stringify(run));
    expect(derivedSuccess(run)).toBe(false);
  });

  it.each([
    ['run.reportMissing', null, ['missing']],
    ['run.exitNonZero', passed, []],
  ] as const)('%s preserves a path and env overlap across the discarded suffix', async (code, report, extra) => {
    const projectName = 'sample-project';
    const project = join(await tmp(), projectName);
    const pathWithOverlap = `${project}-private-fragment`;
    const prefix = 'dummy:';
    const end = ' end\n';
    // The collector starts at the project path. Redacting the filler keeps the overlap in the final tail.
    const padding = 'x'.repeat(4096 - Buffer.byteLength(`${pathWithOverlap} ${end}`));
    const stderr = `${prefix}${pathWithOverlap} ${padding}${end}`;
    await rename(await fakeProject({ steps: [{ exit: 1, report, stderr, syncOutput: true }] }), project);
    const { run } = await runChecked(project, {
      env: {
        PREFIX: `${prefix}${project.slice(0, -projectName.length)}`,
        CROSSING: 'project-private-fragment',
        PADDING: padding,
      },
    });
    expect(run.diagnostics.find((d) => d.code === code)?.args).toEqual([1, '<project> <env:PADDING> end\n', 'first', ...extra]);
  });

  it.each([
    ['run.reportMissing', null, ['missing']],
    ['run.exitNonZero', passed, []],
  ] as const)('%s keeps the project label and removes the entire overlapping env value', async (code, report, extra) => {
    const project = join(await tmp(), 'sample-project');
    const unicode = '🙂'.repeat(1100);
    const fake = await fakeProject({
      steps: [{ exit: 1, report, stderr: `${unicode}${project}-private-fragment\n`, syncOutput: true }],
    });
    await rename(fake, project);
    const { run } = await runChecked(project, { env: { CROSSING: 'sample-project-private-fragment' } });
    const expectedTail = `${'🙂'.repeat(253)}<project>\n`;
    expect(run.diagnostics.find((d) => d.code === code)?.args).toEqual([1, expectedTail, 'first', ...extra]);
    expect(JSON.stringify(run)).not.toContain('private-fragment');
  });

  it('a test name and a failure message with the overlap are redacted in full too', async () => {
    const report = fakeReport([
      { name: 'test/a.test.js', status: 'failed', tests: [{ title: `t ${TEXT}`, status: 'failed', message: `boom ${TEXT}` }] },
    ]);
    const project = await fakeProject({ steps: [{ exit: 1, report }] });
    const { run } = await runChecked(project, { env, maxReruns: 0 });
    expect(run.tests[0]?.title).toBe('t start <env:ONE><env:TWO> end');
    expectClean(JSON.stringify(run));
  });

  it('uses the same path priority in test names and failure messages', async () => {
    const project = join(await tmp(), 'sample-project');
    const text = `${project}-private-fragment`;
    const report = fakeReport([
      { name: 'test/a.test.js', status: 'failed', tests: [{ title: `t ${text}`, status: 'failed', message: `boom ${text}` }] },
    ]);
    await rename(await fakeProject({ steps: [{ exit: 1, report }] }), project);
    const { run } = await runChecked(project, { env: { CROSSING: 'sample-project-private-fragment' }, maxReruns: 0 });
    expect(run.tests[0]?.title).toBe('t <project>');
    expect(run.tests[0]?.attempts[0]?.message).toBe('boom <project>');
  });
});
