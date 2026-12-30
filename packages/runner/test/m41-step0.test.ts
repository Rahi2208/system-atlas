// M4.1 STEP 0 tests-first (tester): machine paths never reach a UI. RED ON PURPOSE until the coder does step 0.
//   N-2 the percent-encoded file:/// spelling of the path, for <atlas>, <copy> and <project> (path with a space / a non-ASCII character;
//       the Windows file:///C:/Program%20Files/... form is tested as a STRING on Linux).
//   N-5 <copy> and <project> fold case on win32 and darwin like <atlas> does, and NOT on linux (the platform is stubbed like redaction-order.test.ts does).
//   N-6 the M2 runner's own redactor also replaces the tool's install root by <atlas> (end to end with a fake test file).
// Linux only for now (CI unavailable). No path of this machine is in an expectation; the paths are built here from strings or from REPO.
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRedactor } from '../src/redact.ts';
import type { RedactorInput } from '../src/redact.ts';
import { REPO, cleanupAfterAll, fakeProject, fakeReport, runChecked } from './helpers.ts';
import type { TestRun } from '@system-atlas/schema';

cleanupAfterAll();

const enc = (p: string): string => pathToFileURL(p).pathname; // what Node prints in an ESM stack frame after file://
const mk = (over: Partial<RedactorInput>) => createRedactor({ copyDir: '/q/copy', rootDir: '/q/proj', env: undefined, ...over });

describe('N-2 percent-encoded file:/// spelling: <atlas>', () => {
  it('N-2 atlas happy-path: a root with a space and a non-ASCII character, as it shows in an ESM stack frame, becomes <atlas>; no piece of the root is left', () => {
    const root = '/opt/my tools/atlas é';
    expect(enc(root)).toContain('%20'); // the premise: the frame spelling really differs from the plain path
    const r = mk({ atlasRoots: [root] });
    const out = r(`at file://${enc(root)}/node_modules/a.mjs:1:1`);
    expect(out).toMatch(/^at file:\/\/\/?<atlas>\/node_modules\/a\.mjs:1:1$/);
    expect(out).not.toMatch(/%20|%C3|tools|atlas é/);
  });
  it('N-2 atlas: the plain spelling (a space) still works, and so does a path that has nothing to encode', () => {
    const root = '/opt/my tools/atlas';
    expect(mk({ atlasRoots: [root] })(`at ${root}/n/a.js`)).toBe('at <atlas>/n/a.js');
    expect(mk({ atlasRoots: ['/opt/tools/atlas'] })('at file:///opt/tools/atlas/n/a.mjs')).toMatch(/^at file:\/\/\/?<atlas>\/n\/a\.mjs$/);
  });
  it('N-2 atlas: other characters that are encoded (#, ?, %, +, unicode emoji) in the root', () => {
    const root = '/opt/a#b?c%d+e/😀 x/atlas';
    const out = mk({ atlasRoots: [root] })(`at file://${enc(root)}/n.mjs`);
    expect(out).toMatch(/^at file:\/\/\/?<atlas>\/n\.mjs$/);
  });
  it('N-2 atlas Windows form as a string: file:///C:/Program%20Files/Atlas/... gives <atlas> (root given with backslashes)', () => {
    const r = mk({ atlasRoots: ['C:\\Program Files\\Atlas'] });
    expect(r('at file:///C:/Program%20Files/Atlas/node_modules/a.mjs:2:3')).toBe('at file:///<atlas>/node_modules/a.mjs:2:3');
    expect(r('at file:///C:/Program%20Files/Atlas')).toBe('at file:///<atlas>');
  });
  it('N-2 atlas Windows non-ASCII user name: file:///C:/Users/Jos%C3%A9%20N/atlas/... gives <atlas>', () => {
    const r = mk({ atlasRoots: ['C:\\Users\\José N\\atlas'] });
    expect(r('at file:///C:/Users/Jos%C3%A9%20N/atlas/node_modules/a.mjs')).toBe('at file:///<atlas>/node_modules/a.mjs');
  });
  it('N-2 atlas component rule still holds for the encoded spelling: a longer name or a name that goes on is NOT matched', () => {
    const r = mk({ atlasRoots: ['/opt/my tools/atlas'] });
    for (const s of ['at file:///opt/my%20tools/atlas2/a.mjs', 'at file:///opt/my%20tools/atlas-old/a.mjs', 'at file:///opt/my%20tools/atlas.bak/a.mjs', 'at file:///mnt/opt/my%20tools/atlas/a.mjs']) expect(r(s), s).toBe(s);
  });
  it('N-2 atlas: both spellings in one string, several times, are all replaced', () => {
    const root = '/opt/my tools/atlas';
    const out = mk({ atlasRoots: [root] })(`${root}/a.js | file://${enc(root)}/b.mjs | ${root}/c.js | file://${enc(root)}/d.mjs`);
    expect(out).not.toMatch(/tools|%20/);
    expect(out.match(/<atlas>/g)).toHaveLength(4);
  });
});

describe('N-2 percent-encoded file:/// spelling: <copy> and <project>', () => {
  const copy = '/tmp/my work/system-atlas-AbCdEf/project';
  const alt = '/tmp/my given/system-atlas-AbCdEf/project';
  const root = '/home/josé/my proj/app';
  it('N-2 copy happy-path: the copy dir with a space, as a file:// frame, becomes <copy>', () => {
    const r = mk({ copyDir: copy, rootDir: root });
    expect(enc(copy)).toContain('%20');
    expect(r(`at file://${enc(copy)}/src/a.js:3:4`)).toMatch(/^at file:\/\/\/?<copy>\/src\/a\.js:3:4$/);
    expect(r(`at ${copy}/src/a.js`)).toBe('at <copy>/src/a.js');
  });
  it('N-2 copyDirAlt (the given spelling) as a file:// frame also becomes <copy>', () => {
    const r = mk({ copyDir: copy, copyDirAlt: alt, rootDir: root });
    expect(r(`at file://${enc(alt)}/src/a.js`)).toMatch(/^at file:\/\/\/?<copy>\/src\/a\.js$/);
  });
  it('N-2 project happy-path: a project path with a space AND an accent, as a file:// frame, becomes <project>; nothing of it is left', () => {
    const r = mk({ copyDir: copy, rootDir: root });
    expect(enc(root)).toContain('%C3%A9');
    const out = r(`at file://${enc(root)}/src/b.js:9:9`);
    expect(out).toMatch(/^at file:\/\/\/?<project>\/src\/b\.js:9:9$/);
    expect(out).not.toMatch(/%20|%C3|jos|my proj/);
    expect(r(`at ${root}/src/b.js`)).toBe('at <project>/src/b.js');
  });
  it('N-2 copy and project Windows forms as strings: file:///C:/Users/Jos%C3%A9%20N/... gives <project>, file:///C:/Temp%20Dir/... gives <copy>', () => {
    const r = mk({ copyDir: 'C:\\Temp Dir\\system-atlas-AbCdEf\\project', rootDir: 'C:\\Users\\José N\\proj' });
    expect(r('at file:///C:/Users/Jos%C3%A9%20N/proj/src/a.js:1:2')).toBe('at file:///<project>/src/a.js:1:2');
    expect(r('at file:///C:/Temp%20Dir/system-atlas-AbCdEf/project/x.js')).toBe('at file:///<copy>/x.js');
  });
  it('N-2 copy and project: the longest-first order still holds with encoded spellings (a project inside the copy dir keeps its label)', () => {
    const r = mk({ copyDir: '/w w/copy', rootDir: '/w w/copy/inner proj' });
    expect(r(`${'file://' + enc('/w w/copy/inner proj')}/a.js ${'file://' + enc('/w w/copy')}/b.js`)).toMatch(/<project>\/a\.js .*<copy>\/b\.js/);
  });
  it('N-2 redaction stays idempotent and plain() does it too', () => {
    const r = mk({ copyDir: copy, rootDir: root, atlasRoots: ['/opt/my tools/atlas'] });
    const text = `file://${enc(copy)}/a file://${enc(root)}/b file://${enc('/opt/my tools/atlas')}/c`;
    const once = r.plain(text);
    expect(once).not.toMatch(/%20|%C3/);
    expect(r.plain(once)).toBe(once);
    expect(r(text)).toBe(once);
  });
});

async function onPlatform<T>(platform: NodeJS.Platform, fn: () => T | Promise<T>): Promise<T> {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

describe('N-5 <copy> and <project> fold case on win32 and darwin like <atlas> does; on linux they do not (platform stubbed, restored after)', () => {
  const WIN = { copyDir: 'C:\\Work\\Temp\\System-Atlas-AbC\\project', rootDir: 'C:\\Users\\Me\\Proj' };
  const MAC = { copyDir: '/Users/Me/Work/Copy1/project', rootDir: '/Users/Me/Proj' };
  it('N-5 win32: other-case spellings of the copy dir and the project dir (both slash styles) give <copy> and <project>', async () => {
    await onPlatform('win32', () => {
      const r = mk(WIN);
      expect(r('at c:\\work\\temp\\system-atlas-abc\\project\\a.js')).toBe('at <copy>\\a.js');
      expect(r('at C:/WORK/TEMP/SYSTEM-ATLAS-ABC/PROJECT/a.js')).toBe('at <copy>/a.js');
      expect(r('at c:\\users\\me\\proj\\src\\b.js')).toBe('at <project>\\src\\b.js');
      expect(r('at C:/USERS/ME/PROJ/src/b.js')).toBe('at <project>/src/b.js');
    });
  });
  it('N-5 darwin: other-case spellings of the copy dir and the project dir give <copy> and <project>', async () => {
    await onPlatform('darwin', () => {
      const r = mk(MAC);
      expect(r('at /users/me/work/copy1/project/a.js')).toBe('at <copy>/a.js');
      expect(r('at /USERS/ME/PROJ/src/b.js')).toBe('at <project>/src/b.js');
    });
  });
  it('N-5 win32 and darwin: the same for copyDirAlt, and for the percent-encoded file:/// spelling in another case', async () => {
    await onPlatform('win32', () => {
      const r = mk({ ...WIN, copyDirAlt: 'D:\\Given\\Dir\\project' });
      expect(r('at d:\\given\\dir\\project\\a.js')).toBe('at <copy>\\a.js');
      expect(r('at file:///c:/users/me/proj/a.js')).toBe('at file:///<project>/a.js');
    });
  });
  it('N-5 <atlas> keeps folding under the same stub (the model the other two follow)', async () => {
    await onPlatform('darwin', () => {
      expect(mk({ atlasRoots: ['/Opt/Tools/Atlas'] })('at /opt/tools/atlas/n/a.js')).toBe('at <atlas>/n/a.js');
    });
    await onPlatform('win32', () => {
      expect(mk({ atlasRoots: ['C:\\Tools\\Atlas'] })('at c:\\tools\\atlas\\n\\a.js')).toBe('at <atlas>\\n\\a.js');
    });
  });
  it('N-5 linux: case matters for all three (a different case is NOT redacted), also under an explicit linux stub', async () => {
    await onPlatform('linux', () => {
      const r = mk({ copyDir: '/Work/Copy1/project', rootDir: '/Users/Me/Proj', atlasRoots: ['/Opt/Tools/Atlas'] });
      expect(r('/work/copy1/project/a.js /users/me/proj/b.js /opt/tools/atlas/c.js')).toBe('/work/copy1/project/a.js /users/me/proj/b.js /opt/tools/atlas/c.js');
      expect(r('/Work/Copy1/project/a.js /Users/Me/Proj/b.js /Opt/Tools/Atlas/c.js')).toBe('<copy>/a.js <project>/b.js <atlas>/c.js');
    });
  });
  it('N-5 folding does not eat unrelated text: on win32 a different folder with a similar name stays', async () => {
    await onPlatform('win32', () => {
      const r = mk(WIN);
      expect(r('c:\\users\\me\\other\\a.js')).toBe('c:\\users\\me\\other\\a.js');
    });
  });
});

describe('N-6 the M2 runner redactor replaces the tool install root by <atlas> (end to end: a fake test file prints a stack frame from our install)', () => {
  it('N-6 happy-path: the failure message of a fake test run has <atlas>/node_modules/... and the install root is nowhere in the result', async () => {
    const atlas = REPO.replace(/[\\/]+$/, '');
    const frame = `${atlas}/node_modules/.pnpm/rim@8.1.0/node_modules/rim/index.js:186:34`;
    const frameUrl = `file://${enc(atlas)}/packages/runner/src/x.mjs:5:6`;
    const report = fakeReport([{ name: 'test/a.test.js', status: 'failed', tests: [{ title: 't', status: 'failed', message: `Error: boom\n    at x (${frame})\n    at y (${frameUrl})` }] }]);
    const project = await fakeProject({ steps: [{ exit: 1, report }] });
    const { run } = await runChecked(project, { maxReruns: 0 });
    const text = JSON.stringify(run);
    const msg = (JSON.parse(text) as TestRun).tests[0]?.attempts[0]?.message ?? '';
    expect(msg).toContain('<atlas>/node_modules/.pnpm/rim@8.1.0/node_modules/rim/index.js:186:34');
    expect(msg).toMatch(/<atlas>\/packages\/runner\/src\/x\.mjs:5:6/);
    expect(text).not.toContain(atlas);
    expect(text).not.toContain(atlas.replace(/\//g, '\\\\'));
    expect(text).not.toContain(REPO.replace(/[\\/]+$/, '').split(/[\\/]/).slice(-1)[0] + '/node_modules'); // not even the folder name in front of node_modules
  });
});
