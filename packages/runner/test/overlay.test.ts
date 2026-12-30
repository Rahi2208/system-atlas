// M4.4b round 9 (tester): `RunTestsOptions.overlay` of A-M4.4-22. RED ON PURPOSE until the runner has the option.
// Spec ids: A-M4.4-22 (what the overlay is, where it is applied, the validation rules, `overlay.invalid` with args [] before any child starts),
// A-M4.4-22 "user's folder byte-identical" (E8 of M2 as well).
// The fixture is tiny: `src/add.js` has a bug, `test/add.test.js` fails on it. With the overlay (a fixed `src/add.js`) the same test passes,
// so a green run PROVES the tests saw the patched text. Pinned readings: F-55 .. F-59 in 03-tests.md ("M4.4b round 9 tests").
import { readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runTests } from '../src/index.ts';
import type { RunTestsOptions } from '../src/index.ts';
import { IS_WINDOWS, cleanupAfterAll, diffListings, keptCopy, makeProject, runChecked, snapshotTree, tmp, vitestPkg } from './helpers.ts';

cleanupAfterAll();

const BUGGY = 'export function add(a, b) {\n  return a - b;\n}\n';
const FIXED = 'export function add(a, b) {\n  return a + b;\n}\n';
const TEST = `import { expect, it } from 'vitest';\nimport { add } from '../src/add.js';\nit('adds', () => {\n  expect(add(2, 3)).toBe(5);\n});\n`;

type Overlay = { rel: string; text: string }[];
/** the option is not in the type yet: the cast keeps this file compiling before AND after the coder adds it */
const withOverlay = (o: Record<string, unknown>): RunTestsOptions => o as unknown as RunTestsOptions;

async function project(extra: Record<string, string> = {}): Promise<string> {
  return makeProject({
    files: { 'package.json': vitestPkg(), 'src/add.js': BUGGY, 'src/other.js': 'export const x = 1;\n', 'test/add.test.js': TEST, ...extra },
  });
}
async function thrownBy(p: Promise<unknown>): Promise<{ code: string; args: unknown[]; message: string; name: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { name?: string; code?: string; args?: unknown[]; message?: string };
    return { name: String(x.name), code: String(x.code), args: x.args ?? [], message: String(x.message) };
  }
}

describe('A-M4.4-22 happy path: the tests see the patched text', () => {
  it('happy-path: without the overlay the test FAILS, with the overlay it PASSES (tests really see the patched file)', async () => {
    const proj = await project();
    const before = await runChecked(proj);
    expect(before.run.totals).toMatchObject({ tests: 1, pass: 0, fail: 1 });
    const overlay: Overlay = [{ rel: 'src/add.js', text: FIXED }];
    const after = await runChecked(proj, { overlay } as Partial<RunTestsOptions>);
    expect(after.run.totals).toMatchObject({ tests: 1, pass: 1, fail: 0 });
    expect(after.run.exitCode).toBe(0);
    expect(after.run.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it("A-M4.4-22: the user's folder is byte-identical after a run with an overlay (tree hash of every file, folder and link)", async () => {
    const proj = await project();
    const before = await snapshotTree(proj);
    const workRoot = await tmp('atlas-work-');
    await runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay: [{ rel: 'src/add.js', text: FIXED }] }));
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    expect(await readFile(join(proj, 'src', 'add.js'), 'utf8')).toBe(BUGGY);
    expect(await readdir(workRoot), 'the copy is removed').toEqual([]);
  });

  it('A-M4.4-22: the overlay lands ONLY in the runner copy (kept with keepCopy), AFTER the copy: other files are the originals', async () => {
    const proj = await project();
    const workRoot = await tmp('atlas-work-');
    await runTests(withOverlay({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay: [{ rel: 'src/add.js', text: FIXED }] }));
    const copy = await keptCopy(workRoot);
    expect(await readFile(join(copy, 'src', 'add.js'), 'utf8')).toBe(FIXED);
    expect(await readFile(join(copy, 'src', 'other.js'), 'utf8')).toBe('export const x = 1;\n');
    expect(await readFile(join(proj, 'src', 'add.js'), 'utf8')).toBe(BUGGY);
  });

  it('A-M4.4-22: up to 5 entries are accepted (here 3 files patched at once), all of them applied', async () => {
    const proj = await project({
      'src/b.js': 'export const b = 0;\n',
      'src/c.mjs': 'export const c = 0;\n',
      'test/multi.test.js': `import { expect, it } from 'vitest';\nimport { b } from '../src/b.js';\nimport { c } from '../src/c.mjs';\nit('multi', () => {\n  expect(b + c).toBe(3);\n});\n`,
    });
    const without = await runChecked(proj);
    expect(without.run.totals.fail).toBe(2);
    const overlay: Overlay = [
      { rel: 'src/add.js', text: FIXED },
      { rel: 'src/b.js', text: 'export const b = 1;\n' },
      { rel: 'src/c.mjs', text: 'export const c = 2;\n' },
    ];
    const run = (await runChecked(proj, { overlay } as Partial<RunTestsOptions>)).run;
    expect(run.totals).toMatchObject({ tests: 2, pass: 2, fail: 0 });
  });

  it('A-M4.4-22: an empty overlay ([]) or none is the same as before (the test still fails, nothing is thrown)', async () => {
    const proj = await project();
    const run = (await runChecked(proj, { overlay: [] } as Partial<RunTestsOptions>)).run;
    expect(run.totals).toMatchObject({ pass: 0, fail: 1 });
  });

  it('A-M4.4-22: the exact size limits: 1 MiB of text is fine, 5 entries are fine', async () => {
    const proj = await project();
    const pad = (n: number): string => FIXED + '//' + 'x'.repeat(n - FIXED.length - 3) + '\n';
    const big = pad(1024 * 1024);
    expect(Buffer.byteLength(big)).toBe(1024 * 1024);
    const run = (await runChecked(proj, { overlay: [{ rel: 'src/add.js', text: big }] } as Partial<RunTestsOptions>)).run;
    expect(run.totals.pass).toBe(1);
  });

  it('A-M4.4-22: exactly 5 entries (the limit) are accepted', async () => {
    const proj = await project({ 'src/b.js': 'export const b = 0;\n', 'src/c.mjs': 'export const c = 0;\n', 'src/d.cjs': 'module.exports = 0;\n' });
    const overlay: Overlay = [
      { rel: 'src/add.js', text: FIXED },
      { rel: 'src/other.js', text: 'export const x = 2;\n' },
      { rel: 'src/b.js', text: 'export const b = 1;\n' },
      { rel: 'src/c.mjs', text: 'export const c = 1;\n' },
      { rel: 'src/d.cjs', text: 'module.exports = 1;\n' },
    ];
    const run = (await runChecked(proj, { overlay } as Partial<RunTestsOptions>)).run;
    expect(run.totals).toMatchObject({ pass: 1, fail: 0 });
  });
});

describe('A-M4.4-22 validation: every refusal is AtlasError `overlay.invalid`, args [], before any child starts', () => {
  const BAD_RELS: [string, string][] = [
    ['empty', ''],
    ['dotdot at the start', '../add.js'],
    ['dotdot in the middle', 'src/../src/add.js'],
    ['dotdot escaping', 'src/../../add.js'],
    ['absolute posix', '/etc/passwd.js'],
    ['absolute with the project path', 'ABS'],
    ['drive letter', 'C:src/add.js'],
    ['url start', 'file:///x/add.js'],
    ['backslash', 'src\\add.js'],
    ['newline', 'src/add\n.js'],
    ['NUL', 'src/add\u0000.js'],
    ['DEL', 'src/add\u007f.js'],
    ['C1 control', 'src/add\u0085.js'],
    ['.git', '.git/hooks/x.js'],
    ['.system-atlas', '.system-atlas/x.js'],
    ['node_modules at the top', 'node_modules/x.js'],
    ['node_modules deeper', 'src/node_modules/x.js'],
    ['.GIT upper case', '.GIT/x.js'],
    ['empty segment', 'src//add.js'],
    ['dot segment', 'src/./add.js'],
    ['extension json', 'package.json'],
    ['extension md', 'README.md'],
    ['no extension', 'src/add'],
    ['extension upper case (F1 is lower case only)', 'src/ADD.JS'],
    ['a file that does not exist (no creation)', 'src/new-file.js'],
    ['a folder named like a file', 'src/dir.js'],
    ['longer than 512 characters', `src/${'a'.repeat(520)}.js`],
  ];

  for (const [name, rel0] of BAD_RELS) {
    it(`E-overlay ${name}: rejects with overlay.invalid, args [], no path in the message, no child ran, nothing left in workRoot, user folder untouched`, async () => {
      const markers = await tmp('atlas-marker-');
      const marker = join(markers, 'ran');
      const proj = await project({
        'src/dir.js/inner.txt': 'x',
        // if a test ever runs, it leaves a marker outside the copy
        'test/mark.test.js': `import { it } from 'vitest';\nimport { writeFileSync } from 'node:fs';\nit('mark', () => { writeFileSync(${JSON.stringify(marker)}, 'x'); });\n`,
      });
      const rel = rel0 === 'ABS' ? join(proj, 'src', 'add.js') : rel0;
      const workRoot = await tmp('atlas-work-');
      const before = await snapshotTree(proj);
      const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay: [{ rel, text: FIXED }] })));
      expect(e, 'expected a rejection').not.toBeNull();
      expect(e?.name).toBe('AtlasError');
      expect(e?.code).toBe('overlay.invalid');
      expect(e?.args).toEqual([]);
      expect(e?.message).not.toContain(proj);
      if (rel.length > 0 && !rel.includes('\u0000')) expect(e?.message).not.toContain(rel);
      expect(await readdir(markers), 'no test process started').toEqual([]);
      expect(await readdir(workRoot), 'the copy is removed').toEqual([]);
      expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
    });
  }

  it.skipIf(IS_WINDOWS)('E-overlay a LINK in the project is not in the copy, so naming it is overlay.invalid (never follows it)', async () => {
    const proj = await project();
    await symlink(join(proj, 'src', 'add.js'), join(proj, 'src', 'link.js'));
    const workRoot = await tmp('atlas-work-');
    const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay: [{ rel: 'src/link.js', text: FIXED }] })));
    expect(e?.code).toBe('overlay.invalid');
    expect(e?.args).toEqual([]);
    expect(await readFile(join(proj, 'src', 'add.js'), 'utf8')).toBe(BUGGY);
  });

  it('E-overlay more than 5 entries: overlay.invalid even when every entry is fine (6 x the same file is still 6)', async () => {
    const proj = await project();
    const workRoot = await tmp('atlas-work-');
    const six: Overlay = Array.from({ length: 6 }, () => ({ rel: 'src/add.js', text: FIXED }));
    const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay: six })));
    expect(e?.code).toBe('overlay.invalid');
    expect(e?.args).toEqual([]);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E-overlay one entry with text over 1 MB (1 MiB + 1 byte): overlay.invalid', async () => {
    const proj = await project();
    const workRoot = await tmp('atlas-work-');
    const text = FIXED + '//' + 'x'.repeat(1024 * 1024 - FIXED.length - 2); // 1 MiB + 1 byte with the newline below
    const over = text + '\n';
    expect(Buffer.byteLength(over)).toBe(1024 * 1024 + 1);
    const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay: [{ rel: 'src/add.js', text: over }] })));
    expect(e?.code).toBe('overlay.invalid');
    expect(e?.args).toEqual([]);
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E-overlay a bad entry anywhere in the list refuses the WHOLE call: the good entries are not applied, nothing runs', async () => {
    const markers = await tmp('atlas-marker-');
    const marker = join(markers, 'ran');
    const proj = await project({ 'test/mark.test.js': `import { it } from 'vitest';\nimport { writeFileSync } from 'node:fs';\nit('mark', () => { writeFileSync(${JSON.stringify(marker)}, 'x'); });\n` });
    const workRoot = await tmp('atlas-work-');
    const e = await thrownBy(
      runTests(withOverlay({ rootDir: proj, trust: true, workRoot, keepCopy: true, overlay: [{ rel: 'src/add.js', text: FIXED }, { rel: '../evil.js', text: 'x' }] })),
    );
    expect(e?.code).toBe('overlay.invalid');
    expect(await readdir(markers)).toEqual([]);
    expect(await readFile(join(proj, 'src', 'add.js'), 'utf8')).toBe(BUGGY);
    // F-56: even with keepCopy the refusal leaves no copy behind (nothing ran, there is nothing to look at)
    expect(await readdir(workRoot)).toEqual([]);
  });

  it('E-overlay entries of the wrong shape (not an object, rel/text not strings, a missing field, not an array) are overlay.invalid, not a TypeError', async () => {
    const proj = await project();
    const shapes: unknown[] = [
      'src/add.js',
      { rel: 'src/add.js', text: FIXED },
      [null],
      [{ rel: 5, text: FIXED }],
      [{ rel: 'src/add.js', text: 5 }],
      [{ rel: 'src/add.js' }],
      [{ text: FIXED }],
      [['src/add.js', FIXED]],
    ];
    for (const overlay of shapes) {
      const workRoot = await tmp('atlas-work-');
      const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, workRoot, overlay })));
      expect(e?.name, JSON.stringify(overlay)).toBe('AtlasError');
      expect(e?.code, JSON.stringify(overlay)).toBe('overlay.invalid');
      expect(e?.args).toEqual([]);
      expect(await readdir(workRoot)).toEqual([]);
    }
  });

  it('F-55: the trust gate comes first: trust false + a bad overlay is still trust.required', async () => {
    const proj = await project();
    const e = await thrownBy(runTests(withOverlay({ rootDir: proj, trust: false, overlay: [{ rel: '../x.js', text: 'x' }] })));
    expect(e?.code).toBe('trust.required');
  });

  it('E-overlay the overlay text is never run through anything but the copy: the user file keeps its mtime and hash after a refused AND an accepted call', async () => {
    const proj = await project();
    const before = await snapshotTree(proj);
    await thrownBy(runTests(withOverlay({ rootDir: proj, trust: true, overlay: [{ rel: 'src/missing.js', text: FIXED }] })));
    await runTests(withOverlay({ rootDir: proj, trust: true, overlay: [{ rel: 'src/add.js', text: FIXED }] }));
    expect(diffListings(before, await snapshotTree(proj))).toEqual([]);
  });
});
