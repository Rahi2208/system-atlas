// Round 5 semantics: A-6 file status after reruns, A-8 ordering / exitCode / tests.none / attempts, A-9 prototype keys in
// status words and file names that start with "-", redaction of the allowlisted values, hostile report content.
// Expected values come from the spec text (amendments A-6, A-8, A-9), not from runner output.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TestRun } from '@system-atlas/schema';
import {
  cleanupAfterAll,
  derivedSuccess,
  fakeProject,
  fakeReport,
  keptCopy,
  linkProblem,
  makeProject,
  runChecked,
  runnerFixture,
  safeRemove,
  tmp,
  vitestPkg,
  dirLink,
} from './helpers.ts';
import type { FakeFile } from './helpers.ts';

cleanupAfterAll();

const reportMissing = (run: TestRun) => run.diagnostics.filter((d) => d.code === 'run.reportMissing');
const failing = (name = 'test/a.test.js'): FakeFile => ({ name, status: 'failed', tests: [{ title: 't', status: 'failed', message: 'x' }] });

/** independent code point comparison (NOT the product's comparator): lexicographic over code points */
function cpCompare(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) as number);
  const y = Array.from(b, (c) => c.codePointAt(0) as number);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
}

/** every durationMs set to 0: the only field that differs between two runs of the same project */
const noTimes = (run: TestRun): string => JSON.stringify(run, (k, v) => (k === 'durationMs' ? 0 : v));

// ---------------------------------------------------------------- A-9: prototype keys
describe('A-9: status words from a report the project can write: "constructor", "__proto__", "hasOwnProperty" must not match through the prototype', () => {
  const words = ['constructor', '__proto__', 'hasOwnProperty', 'toString', 'valueOf', 'isPrototypeOf'];
  const mk = (testStatus: string, fileStatus: string): string =>
    JSON.stringify({
      testResults: [{ name: 'test/a.test.js', status: fileStatus, message: '', assertionResults: [{ ancestorTitles: [], title: 't', fullName: 't', status: testStatus, duration: 1, failureMessages: [] }] }],
    });

  for (const runner of ['jest', 'vitest'] as const) {
    for (const w of words) {
      it(`${runner}-style report with TEST status "${w}": run.reportMissing reason "invalid" (like any unknown word), no tests, valid TestRun, no throw`, async () => {
        const proj = await fakeProject({ runner, steps: [{ report: { raw: mk(w, 'passed') }, exit: 0 }] });
        const { run } = await runChecked(proj);
        expect(reportMissing(run).map((d) => [d.args[2], d.args[3]])).toEqual([['first', 'invalid']]);
        expect(run.tests).toEqual([]);
        expect(run.totals.tests).toBe(0);
        expect(derivedSuccess(run)).toBe(false);
      });

      it(`${runner}-style report with FILE status "${w}": run.reportMissing reason "invalid", files stay empty (the schema is not broken by a function value)`, async () => {
        const proj = await fakeProject({ runner, steps: [{ report: { raw: mk('passed', w) }, exit: 0 }] });
        const { run } = await runChecked(proj);
        expect(reportMissing(run).map((d) => [d.args[2], d.args[3]])).toEqual([['first', 'invalid']]);
        expect(run.files).toEqual([]);
      });
    }
  }

  it('control: titles, ancestors and file names called "constructor" / "__proto__" are ordinary strings and the run is a normal one', async () => {
    const report = fakeReport([
      { name: 'test/__proto__.test.js', status: 'passed', tests: [{ ancestors: ['constructor', '__proto__'], title: 'hasOwnProperty', status: 'passed' }] },
    ]);
    const { run } = await runChecked(await fakeProject({ steps: [{ report }] }));
    expect(run.diagnostics).toEqual([]);
    expect(run.tests.map((t) => [t.file, t.fullName, t.status])).toEqual([['test/__proto__.test.js', 'constructor __proto__ hasOwnProperty', 'pass']]);
  });

  it('a prototype word as the status on a RERUN is also "invalid" with where "rerun:1" and keeps attempt 1', async () => {
    const bad = { raw: mk('constructor', 'failed') };
    const proj = await fakeProject({ steps: [{ report: fakeReport([failing()]), exit: 1 }, { report: bad, exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(reportMissing(run).map((d) => [d.args[2], d.args[3]])).toEqual([['rerun:1', 'invalid']]);
    expect(run.tests[0]?.attempts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- A-9: names that start with "-"
describe('A-9: test file names that start with "-" are rerun correctly (Vitest "./name", Jest absolute path); a rerun does not run every file', () => {
  const vlog = (rel: string, name: string): string =>
    `import fs from 'node:fs';\nimport { expect, it } from 'vitest';\nfs.appendFileSync(new URL('${rel}${name}.log', import.meta.url), 'x');\n`;

  it('Vitest: root-level -x.test.js, nested test/-y.test.js and "--reporter=verbose.test.js" all fail always; ok.test.js passes: failing files run 3 times each, ok.test.js ONCE (not every file)', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        '-x.test.js': vlog('./', 'x') + `it('x fails', () => { expect(1).toBe(2); });\n`,
        'test/-y.test.js': vlog('../', 'y') + `it('y fails', () => { expect(1).toBe(2); });\n`,
        '--reporter=verbose.test.js': vlog('./', 'r') + `it('r fails', () => { expect(1).toBe(2); });\n`,
        'ok.test.js': vlog('./', 'ok') + `it('ok passes', () => { expect(1).toBe(1); });\n`,
      },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      for (const n of ['x', 'y', 'r']) expect((await readFile(join(copy, `${n}.log`), 'utf8')).length, `${n} ran`).toBe(3);
      expect((await readFile(join(copy, 'ok.log'), 'utf8')).length, 'the passing file ran ONCE: a rerun did not run every file').toBe(1);
      expect(run.tests.map((t) => [t.title, t.status, t.attempts.length]).sort()).toEqual([
        ['ok passes', 'pass', 1],
        ['r fails', 'fail', 3],
        ['x fails', 'fail', 3],
        ['y fails', 'fail', 3],
      ]);
      expect(run.diagnostics.map((d) => d.code)).toEqual([]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('Jest: -j.test.js fails always, ok.test.js passes: -j.test.js runs 3 times, ok.test.js once', async () => {
    const jlog = (name: string): string => `require('node:fs').appendFileSync(require('node:path').join(__dirname, '${name}.log'), 'x');\n`;
    const proj = await makeProject({
      files: {
        'package.json': JSON.stringify({ name: 'j', private: true, version: '1.0.0', scripts: { test: 'jest' }, devDependencies: { jest: '^30.5.2' } }),
        'jest.config.js': `module.exports = { testEnvironment: 'node' };\n`,
        '-j.test.js': jlog('j') + `it('j fails', () => { expect(1).toBe(2); });\n`,
        'ok.test.js': jlog('ok') + `it('ok passes', () => { expect(1).toBe(1); });\n`,
      },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    expect(run.runner).toBe('jest');
    const copy = await keptCopy(workRoot);
    try {
      expect((await readFile(join(copy, 'j.log'), 'utf8')).length).toBe(3);
      expect((await readFile(join(copy, 'ok.log'), 'utf8')).length).toBe(1);
      expect(run.tests.map((t) => [t.title, t.status, t.attempts.length]).sort()).toEqual([['j fails', 'fail', 3], ['ok passes', 'pass', 1]]);
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('(fake runner) the rerun arguments: Vitest gets "./-x.test.js" (never a bare "-x.test.js"); Jest gets --runTestsByPath and an ABSOLUTE path', async () => {
    const { readInvocations } = await import('./helpers.ts');
    for (const runner of ['vitest', 'jest'] as const) {
      const proj = await fakeProject({ runner, steps: [{ report: fakeReport([failing('-x.test.js')]), exit: 1 }, { report: fakeReport([{ name: '-x.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]), exit: 0 }] });
      const workRoot = await tmp('atlas-work-');
      await runChecked(proj, { keepCopy: true, workRoot });
      const copy = await keptCopy(workRoot);
      try {
        const rerun = (await readInvocations(copy))[1];
        expect(rerun, `${runner} rerun happened`).toBeDefined();
        const args = (rerun as { argv: string[] }).argv.slice(2);
        if (runner === 'vitest') {
          expect(args).toContain('./-x.test.js');
          expect(args).not.toContain('-x.test.js');
        } else {
          const i = args.indexOf('--runTestsByPath');
          expect(i).toBeGreaterThan(-1);
          expect(args[i + 1]).toBe(join(copy, '-x.test.js'));
        }
      } finally {
        await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
      }
    }
  });
});

// ---------------------------------------------------------------- A-6: file status after reruns
describe('A-6: a file status is the status of that file\'s LAST attempt; flaky exists only on tests', () => {
  it('a file whose only failing test turned flaky ends "passed" (and its message is gone); the test itself is "flaky"', async () => {
    const proj = await fakeProject({
      steps: [
        { report: fakeReport([{ name: 'test/a.test.js', status: 'failed', message: 'file failed attempt 1', tests: [{ title: 't', status: 'failed', message: 'x' }, { title: 'u', status: 'passed' }] }]), exit: 1 },
        { report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }, { title: 'u', status: 'passed' }] }]), exit: 0 },
      ],
    });
    const { run } = await runChecked(proj);
    expect(run.files).toEqual([{ file: 'test/a.test.js', status: 'passed' }]);
    expect(run.tests.map((t) => [t.title, t.status])).toEqual([['t', 'flaky'], ['u', 'pass']]);
    expect(run.totals).toMatchObject({ flaky: 1, pass: 1, fail: 0 });
    expect(derivedSuccess(run)).toBe(true);
  });

  it('a file that fails in EVERY attempt stays "failed" and carries the message of the LAST attempt', async () => {
    const f = (msg: string): FakeFile => ({ name: 'test/a.test.js', status: 'failed', message: msg, tests: [{ title: 't', status: 'failed', message: 'x' }] });
    const proj = await fakeProject({ steps: [{ report: fakeReport([f('first message')]), exit: 1 }, { report: fakeReport([f('second message')]), exit: 1 }, { report: fakeReport([f('third message')]), exit: 1 }] });
    const { run } = await runChecked(proj);
    expect(run.files).toEqual([{ file: 'test/a.test.js', status: 'failed', message: 'third message' }]);
  });

  it('files that were not rerun keep attempt 1; a file that passes in attempt 1 is "passed" and is not rerun', async () => {
    const proj = await fakeProject({
      steps: [
        { report: fakeReport([failing('test/a.test.js'), { name: 'test/b.test.js', status: 'passed', tests: [{ title: 'b', status: 'passed' }] }]), exit: 1 },
        { report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]), exit: 0 },
      ],
    });
    const { run } = await runChecked(proj);
    expect(run.files.map((f) => [f.file, f.status])).toEqual([['test/a.test.js', 'passed'], ['test/b.test.js', 'passed']]);
    expect(run.tests.find((t) => t.title === 'b')?.attempts).toHaveLength(1);
  });

  it('real Vitest, fixture vitest-flaky: the file ends "passed" while the test is "flaky" (the expected-run.json says so since A-6)', async () => {
    const { run } = await runChecked(await makeProject({ from: runnerFixture('vitest-flaky') }));
    expect(run.files).toEqual([{ file: 'test/flaky.test.js', status: 'passed' }]);
    expect(run.tests.map((t) => t.status).sort()).toEqual(['flaky', 'pass']);
  });
});

// ---------------------------------------------------------------- A-8: ordering
describe('A-8: ordering is deterministic (files by code point order, tests by file then report order, diagnostics by severity, code, args JSON)', () => {
  const names = ['b.test.js', 'a/z.test.js', 'a.test.js', 'B.test.js', '～.test.js', '\u{1F600}.test.js', 'é.test.js', 'A/b.test.js'];

  it('files are sorted by relative path in CODE POINT order (not UTF-16 order: U+FF5E sorts BEFORE U+1F600 here); tests by file, then report order inside a file', async () => {
    const report = fakeReport(names.map((n) => ({ name: n, status: 'passed' as const, tests: [{ title: 'zeta', status: 'passed' as const }, { title: 'alpha', status: 'passed' as const }] })));
    const { run } = await runChecked(await fakeProject({ steps: [{ report }] }));
    const expected = [...names].sort(cpCompare);
    expect(expected.indexOf('～.test.js')).toBeLessThan(expected.indexOf('\u{1F600}.test.js')); // the sample really tells the two orders apart
    expect(run.files.map((f) => f.file)).toEqual(expected);
    expect(run.tests.map((t) => `${t.file}|${t.title}`)).toEqual(expected.flatMap((n) => [`${n}|zeta`, `${n}|alpha`]));
    // (UTF-16 order would put U+1F600 before U+FF5E: this fails for the wrong comparator)
    expect(run.files.map((f) => f.file)).not.toEqual([...names].sort());
  });

  it('diagnostics: error before warn before info; same severity by code; same code by the JSON of the args', async () => {
    const two = [{ title: 'p1', status: 'passed' as const }, { title: 'p2', status: 'passed' as const }];
    const report = fakeReport([
      { name: 'test/b-broken.test.js', status: 'failed', message: 'cannot load', tests: [] },
      { name: 'test/a-broken.test.js', status: 'failed', message: 'cannot load', tests: [] },
      { name: 'test/ok.test.js', status: 'passed', tests: two },
    ]);
    const { run } = await runChecked(await fakeProject({ steps: [{ report }] }), {
      maxTests: 1, // -> limit.hit (warn)
      timeoutMs: -1, // -> option.invalid (info), emitted FIRST by the code
      maxReruns: 1.5, // -> option.invalid (info)
      env: { NODE_OPTIONS: '--x' }, // -> env.refused (info), emitted LAST by the code
    });
    expect(run.diagnostics.map((d) => [d.severity, d.code, JSON.stringify(d.args)])).toEqual([
      ['error', 'file.error', '["test/a-broken.test.js"]'],
      ['error', 'file.error', '["test/b-broken.test.js"]'],
      ['warn', 'limit.hit', '["tests",1]'],
      ['info', 'env.refused', '["NODE_OPTIONS"]'],
      ['info', 'option.invalid', '["maxReruns",1.5]'],
      ['info', 'option.invalid', '["timeoutMs",-1]'],
    ]);
  });

  it('every pair of neighbouring diagnostics of a mixed result is in rank order (severity first, then code)', async () => {
    const report = fakeReport([{ name: 'test/x.test.js', status: 'failed', message: 'm', tests: [] }, { name: 'test/y.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }, { title: 'u', status: 'passed' }] }]);
    const { run } = await runChecked(await fakeProject({ steps: [{ report }] }), { maxTests: 1, env: { NODE_OPTIONS: 'x' } });
    const rank = { error: 0, warn: 1, info: 2 } as const;
    for (let i = 1; i < run.diagnostics.length; i++) {
      const a = run.diagnostics[i - 1];
      const b = run.diagnostics[i];
      if (!a || !b) continue;
      expect(rank[a.severity]).toBeLessThanOrEqual(rank[b.severity]);
      if (a.severity === b.severity) expect(cpCompare(a.code, b.code)).toBeLessThanOrEqual(0);
    }
    expect(run.diagnostics.length).toBeGreaterThanOrEqual(3);
  });

  it('the same real project run twice gives the same JSON (all durations set to 0): 4 files with failures, reruns and a flaky test', async () => {
    const mk = (): Promise<string> =>
      makeProject({
        files: {
          'package.json': vitestPkg(),
          'test/d.test.js': `import { expect, it } from 'vitest';\nit('d1', () => { expect(1).toBe(1); });\nit('d2 fails', () => { expect(1).toBe(2); });\n`,
          'test/a.test.js': `import { expect, it } from 'vitest';\nit('a1', () => { expect(1).toBe(1); });\n`,
          'test/c.test.js': `import { expect, it } from 'vitest';\nit('c1 fails', () => { expect(1).toBe(2); });\nit.skip('c2 skipped', () => {});\n`,
          'test/b.test.js': `import { expect, it } from 'vitest';\nimport { existsSync, writeFileSync } from 'node:fs';\nconst f = new URL('../b.counter', import.meta.url);\nit('b flaky', () => { if (!existsSync(f)) { writeFileSync(f, '1'); expect.fail('once'); } });\n`,
        },
      });
    const one = await runChecked(await mk());
    const two = await runChecked(await mk());
    expect(noTimes(two.run)).toBe(noTimes(one.run));
    expect(one.run.files.map((f) => f.file)).toEqual(['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js']);
    expect(one.run.tests.map((t) => t.file)).toEqual(['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/c.test.js', 'test/d.test.js', 'test/d.test.js']);
    // not a trivial pass
    expect(one.run.totals).toMatchObject({ flaky: 1, fail: 2, skipped: 1, pass: 2 });
  });

  it('jest: the same fixture twice gives the same JSON', async () => {
    const a = await runChecked(await makeProject({ from: runnerFixture('jest-pass-fail') }));
    const b = await runChecked(await makeProject({ from: runnerFixture('jest-pass-fail') }));
    expect(noTimes(b.run)).toBe(noTimes(a.run));
    expect(a.run.files.map((f) => f.file)).toEqual(['test/calc.test.js', 'test/other.test.js']);
  });
});

// ---------------------------------------------------------------- A-8: small gaps
describe('A-8: exitCode null when nothing was started; no tests.none when every file failed to load; attempts [] for skipped and todo', () => {
  it('exitCode is null (and no process was started) for: runner.unsupported, deps.missing (no node_modules / runner package missing / ancestor)', async () => {
    const a = await runChecked(await makeProject({ from: runnerFixture('unsupported-runner') }));
    expect(a.run.diagnostics.map((d) => d.code)).toEqual(['runner.unsupported']);
    expect(a.run.exitCode).toBeNull();
    const b = await runChecked(await makeProject({ from: runnerFixture('deps-missing'), nodeModules: false }));
    expect(b.run.diagnostics.map((d) => d.code)).toEqual(['deps.missing']);
    expect(b.run.exitCode).toBeNull();
    // node_modules exists but has no vitest: deps.missing ['vitest']
    const c = await makeProject({ from: runnerFixture('deps-missing'), nodeModules: false, files: { 'node_modules/leftpad/index.js': 'x' } });
    const { run: rc } = await runChecked(c);
    expect(rc.diagnostics.map((d) => [d.code, d.args])).toEqual([['deps.missing', ['vitest']]]);
    expect(rc.exitCode).toBeNull();
  });

  it('exitCode is the first attempt\'s code when a process ran (control, also 0)', async () => {
    const { run } = await runChecked(await fakeProject({ steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]), exit: 0 }] }));
    expect(run.exitCode).toBe(0);
  });

  it('every file failed to load: two file.error, NO tests.none (file.error already says it), derived success false', async () => {
    const report = fakeReport([{ name: 'test/a.test.js', status: 'failed', message: 'Cannot find module', tests: [] }, { name: 'test/b.test.js', status: 'failed', message: 'SyntaxError', tests: [] }]);
    const { run } = await runChecked(await fakeProject({ steps: [{ report, exit: 1 }] }));
    expect(run.diagnostics.map((d) => d.code)).toEqual(['file.error', 'file.error']);
    expect(run.files.map((f) => f.status)).toEqual(['error', 'error']);
    expect(run.totals.tests).toBe(0);
    expect(derivedSuccess(run)).toBe(false);
  });

  it('controls for tests.none: a report with NO files, and a report with one file that PASSED but holds no tests, both still give tests.none (info)', async () => {
    for (const files of [[], [{ name: 'test/empty.test.js', status: 'passed' as const, tests: [] }]]) {
      const { run } = await runChecked(await fakeProject({ steps: [{ report: fakeReport(files), exit: 0 }] }));
      expect(run.diagnostics.map((d) => [d.code, d.severity])).toEqual([['tests.none', 'info']]);
    }
  });

  it('one file broken and one with no tests: the file.error is there, and tests.none IS emitted (not every file failed to load)', async () => {
    const report = fakeReport([{ name: 'test/a.test.js', status: 'failed', message: 'boom', tests: [] }, { name: 'test/empty.test.js', status: 'passed', tests: [] }]);
    const { run } = await runChecked(await fakeProject({ steps: [{ report, exit: 1 }] }));
    expect(run.diagnostics.map((d) => d.code).sort()).toEqual(['file.error', 'tests.none']);
  });

  it('real Vitest: skipped and todo tests have attempts [] even when their file is rerun because another test fails', async () => {
    const proj = await makeProject({
      files: {
        'package.json': vitestPkg(),
        'test/s.test.js': `import { expect, it } from 'vitest';
it('passes', () => { expect(1).toBe(1); });
it('fails', () => { expect(1).toBe(2); });
it.skip('is skipped', () => {});
it.todo('is a todo');
`,
      },
    });
    const { run } = await runChecked(proj);
    const by = (t: string) => run.tests.find((x) => x.title === t);
    expect(by('is skipped')).toMatchObject({ status: 'skipped', attempts: [] });
    expect(by('is a todo')).toMatchObject({ status: 'todo', attempts: [] });
    expect(by('fails')?.attempts).toHaveLength(3); // the file really was rerun
    expect(by('passes')?.attempts).toHaveLength(3);
  });

  it('(jest-style words) "pending" and "todo" statuses: attempts [] for both', async () => {
    const report = fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 'sk', status: 'pending' }, { title: 'td', status: 'todo' }, { title: 'ok', status: 'passed' }] }]);
    const { run } = await runChecked(await fakeProject({ runner: 'jest', steps: [{ report }] }));
    expect(run.tests.map((t) => [t.title, t.status, t.attempts.length])).toEqual([['sk', 'skipped', 0], ['td', 'todo', 0], ['ok', 'pass', 1]]);
  });
});

// ---------------------------------------------------------------- A-5: ignore list (more cases in copy.test.ts)
describe('A-5 + R-b: a project\'s own .atlas is not copied, so HOME stays an empty folder (and a hostile .atlas does not throw)', () => {
  it('project ships .atlas/home/secret.txt, .atlas/tmp/x, .atlas/report.json (a FOLDER), nested src/.atlas/y: none of it is in the copy, <copy>/.atlas/home and /tmp are EMPTY folders, the run succeeds', async () => {
    const proj = await fakeProject({
      steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }],
      files: { '.atlas/home/secret.txt': 'planted', '.atlas/tmp/x': 'planted', '.atlas/report.json/inner.txt': 'a folder, not a report', 'src/.atlas/y.txt': 'nested' },
    });
    const workRoot = await tmp('atlas-work-');
    const { run } = await runChecked(proj, { keepCopy: true, workRoot });
    const copy = await keptCopy(workRoot);
    try {
      expect(run.diagnostics).toEqual([]);
      expect(run.tests).toHaveLength(1);
      expect(await readdir(join(copy, '.atlas', 'home'))).toEqual([]);
      expect(await readdir(join(copy, '.atlas', 'tmp'))).toEqual([]);
      const srcNames = await readdir(join(copy, 'src')).catch(() => ['(no src folder)']);
      expect(srcNames).not.toContain('.atlas');
    } finally {
      await safeRemove(join(workRoot, (await readdir(workRoot))[0] ?? ''));
    }
  });

  it('project ships .atlas as a plain FILE: not copied, the run succeeds (no ENOTDIR throw)', async () => {
    const proj = await fakeProject({
      steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }],
      files: { '.atlas': 'I am a file' },
    });
    const { run } = await runChecked(proj);
    expect(run.diagnostics).toEqual([]);
    expect(run.tests).toHaveLength(1);
  });

  it('project ships .atlas as a LINK to a folder: skipped like everything named .atlas, no symlink.skipped is needed, the target is untouched', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      ctx.skip(why);
      console.warn(`SKIP .atlas link: ${why}`);
      return;
    }
    const target = await tmp('atlas-target-');
    const proj = await fakeProject({ steps: [{ report: fakeReport([{ name: 'test/a.test.js', status: 'passed', tests: [{ title: 't', status: 'passed' }] }]) }] });
    await dirLink(target, join(proj, '.atlas'));
    const { run } = await runChecked(proj);
    expect(run.tests).toHaveLength(1);
    expect(await readdir(target)).toEqual([]);
  });
});

// ---------------------------------------------------------------- S-2 redaction of allowlisted values
describe('S-2 redaction: the values of PATH, LANG, LC_ALL never appear in any string of the result', () => {
  it('LANG, LC_ALL and PATH set in the parent; a test that prints its whole env: none of the three values is in the result', async () => {
    const old = { LANG: process.env['LANG'], LC_ALL: process.env['LC_ALL'] };
    process.env['LANG'] = 'qq_QQ.UNIQUE-LANG-777';
    process.env['LC_ALL'] = 'rr_RR.UNIQUE-LCALL-888';
    try {
      const proj = await fakeProject({
        steps: [{ exit: 1, report: fakeReport([{ name: 'test/a.test.js', status: 'failed', message: 'file ENV=__ENV_JSON__', tests: [{ title: 'prints env', status: 'failed', message: 'ENV=__ENV_JSON__' }] }]) }],
      });
      const { run } = await runChecked(proj, { maxReruns: 0 });
      const text = JSON.stringify(run);
      expect(text, 'non-vacuous: the env was printed').toContain('ENV=');
      expect(text).not.toContain('UNIQUE-LANG-777');
      expect(text).not.toContain('UNIQUE-LCALL-888');
      const path = process.env['PATH'] ?? '';
      expect(path.length).toBeGreaterThan(4);
      expect(text).not.toContain(JSON.stringify(path).slice(1, -1));
      expect(text).toContain('<env:LANG>');
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('S-2 redaction of SystemRoot (Windows only variable): UNIT test under a platform STUB, since Windows cannot run here', () => {
  it('with process.platform = win32 the allowlist takes SystemRoot from the parent, and the redactor replaces its value by <env:SystemRoot>; on Linux SystemRoot is not taken', async () => {
    const { parentAllowlisted } = await import('../src/env.ts');
    const { createRedactor } = await import('../src/redact.ts');
    const parent = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32;C:\\tools', LANG: 'en_US.UTF-8', SECRET_TOKEN: 'not-allowlisted-123456' } as NodeJS.ProcessEnv;
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let allowed: Record<string, string>;
    try {
      allowed = parentAllowlisted(parent);
    } finally {
      if (desc) Object.defineProperty(process, 'platform', desc);
    }
    expect(Object.keys(allowed).sort()).toEqual(['LANG', 'PATH', 'SystemRoot']);
    expect(allowed['SECRET_TOKEN']).toBeUndefined();
    const redact = createRedactor({ copyDir: '/tmp/atlas-x/copy', rootDir: '/tmp/atlas-x/proj', env: undefined, parentEnv: allowed });
    expect(redact('crash in C:\\Windows\\x.dll')).toBe('crash in <env:SystemRoot>\\x.dll');
    // on the real platform (not win32 here) the variable is not part of the allowlist
    if (process.platform !== 'win32') expect(Object.keys(parentAllowlisted(parent)).sort()).toEqual(['LANG', 'PATH']);
  });
});
