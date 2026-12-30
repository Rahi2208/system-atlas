// u01 round 13 (U01-17): the `<A>?*` prefix exclude of the Vitest rerun must never hit another file that is asked in
// the same rerun (`test/a.test.js` and `test/a.test.js.extra.test.js` are both asked). The real-Vitest version of this
// is in rerun-extra-files.test.ts (tester); only the argv tests are here (round 14 item 3).
// U01: the argv budget for optional excludes is tested without spawning large commands.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { vitestArgs } from '../src/vitest-args.ts';
import { cleanupAfterAll, codesOf, derivedSuccess, fakeProject, fakeReport, keptCopy, readInvocations, runChecked, tmp } from './helpers.ts';

cleanupAfterAll();

const A = 'test/a.test.js';
const AX = 'test/a.test.js.extra.test.js';

/**
 * What an `--exclude` argument matches: `<path>?*` = every longer path with that prefix, otherwise exactly that path.
 * Compared lowercase on purpose (the Vitest filter ignores case, and a case-insensitive file system matches the glob too).
 */
function hits(arg: string, path: string): boolean {
  const glob = arg.slice('--exclude='.length).split('\\').join('/').toLocaleLowerCase();
  const low = path.toLocaleLowerCase();
  if (glob.endsWith('?*')) return low.startsWith(glob.slice(0, -2)) && low.length > glob.length - 2;
  return low === glob;
}

const t = (title: string, status: 'passed' | 'failed') => ({ title, status });
const copyPath = (copy: string, file: string): string => join(copy, ...file.split('/')).split('\\').join('/');

async function rerunArgv(files: string[], rerunFiles: string[]): Promise<{ argv: string[]; copy: string }> {
  const first = fakeReport(files.map((f) => ({ name: f, status: 'failed' as const, tests: [t(f, 'failed')] })));
  const rerun = fakeReport(rerunFiles.map((f) => ({ name: f, status: 'passed' as const, tests: [t(f, 'passed')] })));
  const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: rerun, exit: 0 }] });
  const workRoot = await tmp();
  await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
  const copy = await keptCopy(workRoot);
  return { argv: (await readInvocations(copy))[1]?.argv ?? [], copy };
}

describe('U01-17 argv: no --exclude hits a file that is asked', () => {
  it('a.test.js + a.test.js.extra.test.js: the longer file keeps its prefix exclude, the shorter one has none', async () => {
    const { argv, copy } = await rerunArgv([A, AX], [A, AX]);
    const excludes = argv.filter((a) => a.startsWith('--exclude='));
    for (const f of [A, AX]) {
      expect(argv).toContain(`./${f}`);
      expect(excludes.filter((e) => hits(e, copyPath(copy, f))), f).toEqual([]);
    }
    expect(excludes.filter((e) => hits(e, copyPath(copy, 'test/a.test.js.generated.test.js')))).toEqual([]);
    expect(excludes.filter((e) => hits(e, copyPath(copy, `${AX}.generated.test.js`)))).toHaveLength(1);
  });

  it('a different letter case does not bring the exclude back (the Vitest filter ignores case)', async () => {
    const upper = 'test/A.test.js.extra.test.js';
    const { argv, copy } = await rerunArgv([A, upper], [A, upper]);
    const excludes = argv.filter((a) => a.startsWith('--exclude='));
    for (const f of [A, upper]) expect(excludes.filter((e) => hits(e, copyPath(copy, f))), f).toEqual([]);
  });

  it('three files in a chain: only the longest keeps a prefix exclude', async () => {
    const mid = 'test/a.test.js.extra.test.js';
    const long = 'test/a.test.js.extra.test.js.more.test.js';
    const { argv, copy } = await rerunArgv([A, mid, long], [A, mid, long]);
    const excludes = argv.filter((a) => a.startsWith('--exclude='));
    for (const f of [A, mid, long]) expect(excludes.filter((e) => hits(e, copyPath(copy, f))), f).toEqual([]);
    expect(excludes).toHaveLength(1);
  });

  it('control: unrelated asked files still each exclude their longer paths', async () => {
    const { argv, copy } = await rerunArgv(['test/a.test.js', 'test/b.test.js'], ['test/a.test.js', 'test/b.test.js']);
    const excludes = argv.filter((a) => a.startsWith('--exclude='));
    expect(excludes).toHaveLength(2);
    expect(excludes.filter((e) => hits(e, copyPath(copy, 'test/b.test.js.generated.test.js')))).toHaveLength(1);
  });
});

function windowsQuote(arg: string): string {
  if (arg && !/[ \t"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

// Build the Windows command line itself, including the terminator, to measure the test cases.
const commandSize = (platform: NodeJS.Platform, argv: readonly string[]): number =>
  platform === 'win32'
    ? `${argv.map(windowsQuote).join(' ')}\0`.length
    : argv.reduce((size, arg) => size + Buffer.byteLength(arg, 'utf8') + 1, 0);

describe('U01 rerun argv budget', () => {
  it('spawns with a small filter list that fits both budgets and still detects an extra file', async () => {
    const files = [A, 'test/b.test.js'];
    const first = fakeReport(files.map((name) => ({ name, status: 'failed', tests: [t('x', 'failed')] })));
    const rerun = fakeReport([...files, AX].map((name) => ({ name, status: 'passed', tests: [t('x', 'passed')] })));
    const project = await fakeProject({ steps: [{ report: first, exit: 1 }, { report: rerun, exit: 0 }] });
    const workRoot = await tmp();
    const { run } = await runChecked(project, { maxReruns: 1, keepCopy: true, workRoot });
    const invocations = await readInvocations(await keptCopy(workRoot));
    expect(invocations).toHaveLength(2);
    const argv = invocations[1]?.argv ?? [];
    expect(argv.filter((a) => a.startsWith('--exclude='))).toHaveLength(2);
    expect(argv.filter((a) => a.startsWith('./test/'))).toEqual(files.map((f) => `./${f}`));
    expect(commandSize('linux', argv)).toBeLessThanOrEqual(100 * 1024);
    expect(commandSize('win32', argv)).toBeLessThanOrEqual(30_000);
    expect(codesOf(run)).not.toContain('run.reportMissing');
    expect(run.diagnostics.find(({ code }) => code === 'rerun.extraFile')?.args).toEqual([AX]);
    expect(run.tests.map(({ file, status }) => [file, status])).toEqual(files.map((file) => [file, 'flaky']));
    expect(derivedSuccess(run)).toBe(false);
  });

  describe.each([
    { platform: 'linux', budget: 100 * 1024, dir: '/copy', globDir: '/copy' },
    { platform: 'win32', budget: 30_000, dir: 'C:\\copy folder', globDir: 'C:/copy folder' },
  ] as const)('$platform argv budget without spawning', ({ platform, budget, dir, globDir }) => {
    const windows = platform === 'win32';
    const entry = windows ? 'C:\\tool folder\\vitest.mjs' : 'vitest.mjs';
    const file = windows ? 'test/café space.test.js' : 'test/café.test.js';
    // The synthetic Windows report has both a space and a backslash immediately before the closing quote.
    const reportPath = (padding = 0): string =>
      windows ? `${dir}\\report-📝${'z'.repeat(padding)}\\` : `report.json${'z'.repeat(padding)}`;
    const exclude = `--exclude=${globDir}/${file}?*`;
    const baseArgs = (report: string, files: readonly string[]): string[] =>
      ['run', '--reporter=json', `--outputFile=${report}`, ...files.map((f) => `./${f}`)];
    const size = (args: readonly string[]): number => commandSize(platform, [process.execPath, entry, ...args]);

    it.each([-1, 0, 1])('handles a candidate exclude ending at budget + %i', (offset) => {
      const report = reportPath(budget + offset - size([...baseArgs(reportPath(), [file]), exclude]));
      const args = vitestArgs(entry, report, dir, [file], [file], platform);
      const [run, reporter, output, filter] = baseArgs(report, [file]);
      expect(args).toEqual(offset <= 0 ? [run, reporter, output, exclude, filter] : [run, reporter, output, filter]);
    });

    it.each([-1, 0, 1])('keeps the full base argv at budget + %i when no exclude fits', (offset) => {
      const report = reportPath(budget + offset - size(baseArgs(reportPath(), [file])));
      expect(vitestArgs(entry, report, dir, [file], [file], platform)).toEqual(baseArgs(report, [file]));
    });

    it('keeps the sorted prefix of excludes that fits', () => {
      const files = [file, A];
      const first = `--exclude=${globDir}/${A}?*`;
      const report = reportPath(budget - size([...baseArgs(reportPath(), files), first]));
      const [run, reporter, output, ...filters] = baseArgs(report, files);
      expect(vitestArgs(entry, report, dir, files, files, platform)).toEqual([run, reporter, output, first, ...filters]);
    });

    it('keeps all 10,000 filters when the fixed argv exceeds the budget', () => {
      const files = Array.from({ length: 10_000 }, (_, i) => `test/${'d'.repeat(60)}/f${i}.test.js`);
      const report = 'report.json';
      expect(size(baseArgs(report, files))).toBeGreaterThan(budget);
      expect(vitestArgs(entry, report, dir, files, files, platform)).toEqual(baseArgs(report, files));
    });
  });
});
