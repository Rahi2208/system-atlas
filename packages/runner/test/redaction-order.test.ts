// A-18 tests (redaction order). Linux-runnable. Expected values come from the spec text of A-18:
//   paths first (via markers), then values (longest first, 4-character rule), then markers become <copy> / <project>.
// process.platform is stubbed to 'win32' like win-env.test.ts / semantics.test.ts do, and always restored.
// These prove the logic only. The real Windows run is proven by the Windows CI job, not here.
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parentRedactable } from '../src/env.ts';
import { createRedactor } from '../src/redact.ts';
import { cleanupAfterAll, fakeProject, fakeReport, runChecked, tmp } from './helpers.ts';
import type { TestRun } from '@system-atlas/schema';

cleanupAfterAll();

async function onWin32<T>(fn: () => Promise<T> | T): Promise<T> {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

const USER = 'runneradmin';
const parentWith = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ PATH: '/usr/bin:/bin', USERNAME: USER, ...extra }) as NodeJS.ProcessEnv;
const back = (p: string): string => p.replace(/\//g, '\\');
const fwd = (p: string): string => p.replace(/\\/g, '/');

// fake Windows-looking paths (strings only: they do not exist, which is the "given form" case)
const WIN_COPY = `C:\\Users\\${USER}\\AppData\\Local\\Temp\\atlas-work-X1\\system-atlas-Y2`;
const WIN_PROJ = `C:\\Users\\${USER}\\work\\proj`;

describe('A-18 (1) a USERNAME that is a segment of the copy path and the project path', () => {
  it('A-18 1: given form, backslash spelling: paths give <copy>/<project>, bare user= still gives <env:USERNAME>', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith()));
    const redact = createRedactor({ copyDir: WIN_COPY, rootDir: WIN_PROJ, env: undefined, parentEnv });
    expect(redact(`at ${WIN_COPY}\\src\\x.js`)).toBe('at <copy>\\src\\x.js');
    expect(redact(`at ${WIN_PROJ}\\src\\y.js`)).toBe('at <project>\\src\\y.js');
    expect(redact(`user=${USER}`)).toBe('user=<env:USERNAME>');
    expect(redact(`${WIN_COPY}\\a ${USER} ${WIN_PROJ}\\b user=${USER}`)).toBe('<copy>\\a <env:USERNAME> <project>\\b user=<env:USERNAME>');
  });

  it('A-18 1: given form, forward-slash spelling and mixed spelling', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith()));
    const redact = createRedactor({ copyDir: WIN_COPY, rootDir: WIN_PROJ, env: undefined, parentEnv });
    expect(redact(`at ${fwd(WIN_COPY)}/src/x.js`)).toBe('at <copy>/src/x.js');
    expect(redact(`at ${fwd(WIN_PROJ)}/src/y.js`)).toBe('at <project>/src/y.js');
    expect(redact(`at ${WIN_COPY}/src/x.js`)).toBe('at <copy>/src/x.js'); // backslash dir + forward tail
    expect(redact(`user=${USER} at ${fwd(WIN_COPY)}/q`)).toBe('user=<env:USERNAME> at <copy>/q');
  });

  it('A-18 1: real-path form (a link to the folder): the given path and the real path both give the marker, both spellings', async () => {
    const base = await tmp('atlas-ro-');
    const userDir = join(base, USER, 'Temp');
    const realCopy = join(userDir, 'real-copy');
    const realProj = join(userDir, 'real-proj');
    await mkdir(realCopy, { recursive: true });
    await mkdir(realProj, { recursive: true });
    const linkCopy = join(userDir, 'link-copy');
    const linkProj = join(userDir, 'link-proj');
    await symlink(realCopy, linkCopy, 'dir');
    await symlink(realProj, linkProj, 'dir');
    const parentEnv = await onWin32(() => parentRedactable(parentWith()));
    const redact = createRedactor({ copyDir: linkCopy, rootDir: linkProj, env: undefined, parentEnv });
    for (const [spell, name] of [[(x: string) => x, 'as is'], [back, 'backslash'], [fwd, 'forward']] as const) {
      expect(redact(`1 ${spell(linkCopy)}${spell('/a')} 2 ${spell(realCopy)}${spell('/b')}`), name).toBe(`1 <copy>${spell('/a')} 2 <copy>${spell('/b')}`);
      expect(redact(`1 ${spell(linkProj)}${spell('/a')} 2 ${spell(realProj)}${spell('/b')}`), name).toBe(`1 <project>${spell('/a')} 2 <project>${spell('/b')}`);
    }
    expect(redact(`user=${USER}`)).toBe('user=<env:USERNAME>');
  });
});

describe('A-18 (2) a CALLER env value that is part of the copy path', () => {
  it('A-18 2: values `atlas` and `system` (inside atlas-work-X/system-atlas-Y): path is still <copy>, the value elsewhere is <env:NAME>', () => {
    const copy = '/tmp/atlas-work-X1/system-atlas-Y2';
    const root = '/home/dev/atlas/system/proj';
    const redact = createRedactor({ copyDir: copy, rootDir: root, env: { WORD_A: 'atlas', WORD_S: 'system' }, parentEnv: undefined });
    expect(redact(`at ${copy}/src/x.js`)).toBe('at <copy>/src/x.js');
    expect(redact(`at ${root}/src/y.js`)).toBe('at <project>/src/y.js');
    expect(redact('a=atlas s=system')).toBe('a=<env:WORD_A> s=<env:WORD_S>');
    expect(redact(`${copy}/a and atlas and ${root}/b and system`)).toBe('<copy>/a and <env:WORD_A> and <project>/b and <env:WORD_S>');
  });
});

describe('A-18 (3) a value equal to a word (or a piece) of the markers', () => {
  it('A-18 3: USERNAME `copy`, caller values `project`, `<cop`, `ject>`: markers stay exactly <copy> and <project>', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith({ USERNAME: 'copy' })));
    expect(parentEnv['USERNAME']).toBe('copy');
    const copy = '/tmp/x/copy/c1';
    const root = '/home/u/project/p1';
    const redact = createRedactor({
      copyDir: copy,
      rootDir: root,
      env: { P: 'project', C1: '<cop', C2: 'ject>' },
      parentEnv,
    });
    const out = redact(`${copy}/a ${root}/b word copy and project end`);
    expect(out).toBe('<copy>/a <project>/b word <env:USERNAME> and <env:P> end');
    const markers = out.match(/<(?:copy|project)>/g);
    expect(markers).toEqual(['<copy>', '<project>']);
    expect(out).not.toMatch(/<<env|<env:[A-Z0-9]+>>/); // nothing wrapped around or inside a marker
  });

  it('A-18 3 corner (characterization, see 03-tests.md): a value that matches a piece of an <env:NAME> LABEL rewrites that label (values run one after the other)', () => {
    const redact = createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env: { TOKEN: 'abcdef', WHO: 'TOKEN' }, parentEnv: undefined });
    // nothing leaks, but the label is garbled; paths and <copy>/<project> are not affected
    expect(redact('abcdef TOKEN /tmp/c/a')).toBe('<env:<env:WHO>> <env:WHO> <copy>/a');
  });

  it('A-18 3: a value of 3 characters (`env`) is not redacted at all (4-character rule), markers untouched', () => {
    const redact = createRedactor({ copyDir: '/tmp/e/c', rootDir: '/tmp/e/p', env: { V: 'env' }, parentEnv: undefined });
    expect(redact('/tmp/e/c/a env /tmp/e/p/b')).toBe('<copy>/a env <project>/b');
  });

  it('A-18 3: text that already holds private-use characters is kept and the markers still come out right', () => {
    const redact = createRedactor({ copyDir: '/tmp/e/c', rootDir: '/tmp/e/p', env: { V: 'wxyz' }, parentEnv: undefined });
    const odd = '\ue000\ue001\ue002 /tmp/e/c/a wxyz /tmp/e/p/b \uf8ff';
    expect(redact(odd)).toBe('\ue000\ue001\ue002 <copy>/a <env:V> <project>/b \uf8ff');
  });
});

describe('A-18 (4) values: longest first, 4-character rule', () => {
  it('A-18 4: one value contains the other: the longer one wins, whatever the order they were given in', () => {
    const copy = '/tmp/c';
    for (const env of [{ SHORT: 'abcd', LONG: 'abcdefgh' }, { LONG: 'abcdefgh', SHORT: 'abcd' }]) {
      const redact = createRedactor({ copyDir: copy, rootDir: '/tmp/p', env, parentEnv: undefined });
      expect(redact('x abcdefgh y abcd z abcdefghabcd')).toBe('x <env:LONG> y <env:SHORT> z <env:LONG><env:SHORT>');
    }
  });

  it('A-18 4: a caller value that contains the parent USERNAME, and the other way round', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith({ USERNAME: 'admin' })));
    const redact = createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env: { LONGER: 'superadmin' }, parentEnv });
    expect(redact('superadmin and admin')).toBe('<env:LONGER> and <env:USERNAME>');
  });

  it('A-18 4: values of 3 characters or fewer are not redacted; exactly 4 is', () => {
    const redact = createRedactor({ copyDir: '/tmp/c', rootDir: '/tmp/p', env: { T3: 'abc', T4: 'wxyz', T1: 'q' }, parentEnv: undefined });
    expect(redact('abc q wxyz')).toBe('abc q <env:T4>');
  });

  it('A-18 4: a 3-character USERNAME on win32 is not redacted, even when it is a path segment', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith({ USERNAME: 'bob' })));
    const redact = createRedactor({ copyDir: 'C:\\Users\\bob\\T\\c', rootDir: 'C:\\Users\\bob\\p', env: undefined, parentEnv });
    expect(redact('C:\\Users\\bob\\T\\c\\a bob')).toBe('<copy>\\a bob');
  });
});

describe('A-18 (5) idempotence and determinism', () => {
  const copy = WIN_COPY;
  const root = WIN_PROJ;
  const make = async () =>
    createRedactor({ copyDir: copy, rootDir: root, env: { TOKEN: 'atlas-token-1' }, parentEnv: await onWin32(() => parentRedactable(parentWith())) });
  const inputs = [
    `at ${copy}\\src\\x.js user=${USER}`,
    `${fwd(root)}/a ${fwd(copy)}/b tok=atlas-token-1`,
    'nothing to redact here',
    '',
  ];

  it('A-18 5: redacting an already redacted string does not change it (no literal marker, no value that is a marker word)', async () => {
    const redact = await make();
    for (const s of inputs) {
      const once = redact(s);
      expect(redact(once), s).toBe(once);
    }
  });

  it('A-18 5: the same input gives the same output, also from two redactors', async () => {
    const a = await make();
    const b = await make();
    for (const s of inputs) {
      expect(a(s)).toBe(a(s));
      expect(b(s)).toBe(a(s));
    }
  });

  it('A-18 5 corner (characterization, see 03-tests.md): a LITERAL <copy> in the input is plain text; with a value `copy` its word is replaced like any value', async () => {
    const parentEnv = await onWin32(() => parentRedactable(parentWith({ USERNAME: 'copy' })));
    const redact = createRedactor({ copyDir: '/tmp/c/copy', rootDir: '/tmp/p', env: undefined, parentEnv });
    const once = redact('/tmp/c/copy/a');
    expect(once).toBe('<copy>/a');
    // second pass over the already redacted string: not idempotent when a value equals a marker word
    expect(redact(once)).toBe('<<env:USERNAME>>/a');
    // without such a value the literal marker is left alone
    const plainRedact = createRedactor({ copyDir: '/tmp/c/copy', rootDir: '/tmp/p', env: { K: 'wxyz' }, parentEnv: undefined });
    expect(plainRedact('<copy>/a <project>/b')).toBe('<copy>/a <project>/b');
  });
});

describe('A-18 (6) end to end on Linux with a win32 stub: real runTests, real redactor, USERNAME inside the temp path', () => {
  const noTimes = (run: TestRun): string => JSON.stringify(run, (k, v) => (k === 'durationMs' ? 0 : v));

  async function oneRun(): Promise<{ text: string; json: string; copyHint: string[]; workRoot: string; project: string }> {
    // temp layout: <tmp>/<USER>/Temp/atlas-work (workRoot) and <tmp>/<USER>/proj-base/proj (project): USERNAME is a path segment of both
    const base = await tmp('atlas-a18-');
    const workRoot = join(base, USER, 'Temp', 'atlas-work');
    await mkdir(workRoot, { recursive: true });
    const proj0 = await fakeProject({ steps: [{ exit: 1, report: null }] }); // placeholder, replaced below
    const projDir = join(base, USER, 'proj-base', 'proj');
    await mkdir(join(base, USER, 'proj-base'), { recursive: true });
    await rename(proj0, projDir);
    const msg = (extra: string): string => `at __CWD__/src/x.js | at __CWD__\\src\\x.js | src PROJECT_PATH_HERE/src/y.js | src PROJECT_BACK_HERE\\src\\y.js | user=${USER} | ${extra}`;
    const report = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: `t ${USER}`, status: 'failed', message: msg('end') }] }]);
    await writeFile(join(projDir, 'fake.json'), JSON.stringify({ steps: [{ exit: 1, report }] }));
    const fakeJson = join(projDir, 'fake.json');
    const jsonEscaped = (p: string): string => p.replace(/\\/g, '\\\\');
    await writeFile(
      fakeJson,
      (await readFile(fakeJson, 'utf8')).replace('PROJECT_PATH_HERE', jsonEscaped(projDir)).replace('PROJECT_BACK_HERE', jsonEscaped(back(projDir))),
    );
    const oldUser = process.env['USERNAME'];
    process.env['USERNAME'] = USER;
    try {
      const { run } = await onWin32(() => runChecked(projDir, { maxReruns: 0, workRoot }));
      return { text: JSON.stringify(run), json: noTimes(run), copyHint: [], workRoot, project: projDir };
    } finally {
      if (oldUser === undefined) delete process.env['USERNAME'];
      else process.env['USERNAME'] = oldUser;
    }
  }

  it('A-18 6: the whole serialized result has no raw copy path, no raw project path, no USERNAME value; two runs give identical JSON', async () => {
    const one = await oneRun();
    const two = await oneRun();
    for (const r of [one, two]) {
      // the temp layout words that are NOT the user name must not survive either (they are part of the paths)
      expect(r.text).not.toContain(USER);
      expect(r.text).not.toContain(r.workRoot);
      expect(r.text).not.toContain(fwd(r.workRoot));
      expect(r.text).not.toContain(r.project);
      expect(r.text).not.toContain(JSON.stringify(r.project).slice(1, -1));
      expect(r.text).not.toMatch(/system-atlas-[A-Za-z0-9]{4,}/); // the random copy folder name
      expect(r.text).not.toContain('atlas-a18-');
      expect(r.text).toContain('<copy>');
      expect(r.text).toContain('<project>');
      expect(r.text).toContain('user=<env:USERNAME>');
    }
    // the random parts differ between the two runs (so the equality below means something)
    expect(two.project).not.toBe(one.project);
    expect(two.json).toBe(one.json);
    const msg = (JSON.parse(one.json) as TestRun).tests[0]?.attempts[0]?.message;
    expect(msg).toBe('at <copy>/src/x.js | at <copy>\\src\\x.js | src <project>/src/y.js | src <project>\\src\\y.js | user=<env:USERNAME> | end');
  });
});
