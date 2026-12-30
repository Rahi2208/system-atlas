// A-M3-51: the absolute root of the tool's own install becomes <atlas> (same path ordering as <copy>/<project>).
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRedactor } from '../src/redact.ts';
import { cleanupAfterAll, dirLink, linkProblem, tmp } from './helpers.ts';

cleanupAfterAll();

const mk = (atlasRoots: string[], more: Partial<Parameters<typeof createRedactor>[0]> = {}) =>
  createRedactor({ copyDir: join('x', 'copy'), rootDir: join('x', 'proj'), env: undefined, atlasRoots, ...more });

describe('atlasRoots -> <atlas>', () => {
  it('A-M3-51 happy-path: the root becomes <atlas>, the rest of the path stays (the node_modules part is the useful part)', () => {
    const r = mk(['/opt/tools/atlas']);
    expect(r('at x (/opt/tools/atlas/node_modules/.pnpm/rim@8/index.js:186:34)')).toBe('at x (<atlas>/node_modules/.pnpm/rim@8/index.js:186:34)');
    expect(r('/opt/tools/atlas')).toBe('<atlas>');
  });

  it('A-M3-51 slashes: Windows backslash and forward slash spellings, with a drive letter, both give <atlas>', () => {
    const r = mk(['C:\\Users\\me\\atlas']);
    expect(r('at C:\\Users\\me\\atlas\\node_modules\\a\\b.js:1:1')).toBe('at <atlas>\\node_modules\\a\\b.js:1:1');
    expect(r('at C:/Users/me/atlas/node_modules/a/b.js:1:1')).toBe('at <atlas>/node_modules/a/b.js:1:1');
    expect(r('at file:///C:/Users/me/atlas/node_modules/a.mjs')).toBe('at file:///<atlas>/node_modules/a.mjs');
  });

  it('A-M3-51 trailing slash: a root given with a trailing slash (or two) still matches', () => {
    expect(mk(['/opt/tools/atlas/'])('x /opt/tools/atlas/node_modules/a.js')).toBe('x <atlas>/node_modules/a.js');
    expect(mk(['C:\\a\\atlas\\\\'])('x C:\\a\\atlas\\n.js')).toBe('x <atlas>\\n.js');
  });

  it('redacts percent-encoded file URLs for Windows and POSIX roots', () => {
    const r = mk(['C:\\Program Files\\Atlás'], {
      copyDir: '/tmp/atlas copy',
      copyDirAlt: '\\\\server\\share\\atlas copy',
      rootDir: '/home/atlas#project',
    });
    expect(r('at file:///C:/Program%20Files/Atl%C3%A1s/node_modules/a.mjs:1:2')).toBe('at file:///<atlas>/node_modules/a.mjs:1:2');
    expect(r('at file:///tmp/atlas%20copy/src/a.mjs:1:2')).toBe('at file://<copy>/src/a.mjs:1:2');
    expect(r('at file://server/share/atlas%20copy/src/a.mjs:1:2')).toBe('at <copy>/src/a.mjs:1:2');
    expect(r('at file:///home/atlas%23project/src/a.mjs:1:2')).toBe('at file://<project>/src/a.mjs:1:2');
    expect(r('at file:///C:/Program%20Files/Atl%C3%A1s-old/a.mjs')).toBe('at file:///C:/Program%20Files/Atl%C3%A1s-old/a.mjs');
    expect(r('at file:///C:/Program%20Files/Atl%C3%A1s%20old/a.mjs')).toBe('at file:///C:/Program%20Files/Atl%C3%A1s%20old/a.mjs');
    expect(mk(['/a b'])('at file:///a%20b/a.mjs')).toBe('at file:///a%20b/a.mjs');
  });

  it('A-M3-51 component: a path that only STARTS with the same characters is not matched; a path that merely ENDS with them is not either', () => {
    const r = mk(['/opt/tools/atlas']);
    expect(r('/opt/tools/atlas-old/a.js')).toBe('/opt/tools/atlas-old/a.js');
    expect(r('/opt/tools/atlas2/a.js')).toBe('/opt/tools/atlas2/a.js');
    expect(r('/opt/tools/atlas.bak/a.js')).toBe('/opt/tools/atlas.bak/a.js');
    expect(r('/opt/tools/atlasé/a.js')).toBe('/opt/tools/atlasé/a.js');
    expect(r('/mnt/opt/tools/atlas/a.js')).toBe('/mnt/opt/tools/atlas/a.js');
    // but punctuation after it is fine
    expect(r('(/opt/tools/atlas:12:3) "/opt/tools/atlas" /opt/tools/atlas.')).toBe('(<atlas>:12:3) "<atlas>" <atlas>.');
  });

  it('A-M3-51 case: on Windows and macOS the case does not matter (those file systems ignore it); on Linux it does', () => {
    const r = mk(['/Opt/Tools/Atlas']);
    const folds = process.platform === 'win32' || process.platform === 'darwin';
    expect(r('/opt/tools/atlas/a.js')).toBe(folds ? '<atlas>/a.js' : '/opt/tools/atlas/a.js');
    expect(r('/Opt/Tools/Atlas/a.js')).toBe('<atlas>/a.js');
  });

  it('A-M3-51 guard: "/", a drive root and very short roots install no rule', () => {
    for (const root of ['/', '', 'C:\\', 'C:', '/opt', '\\']) expect(mk([root])('x /opt/a.js C:\\a.js /')).toBe('x /opt/a.js C:\\a.js /');
  });

  it('A-M3-51 order: the longest path wins; <project> or <copy> inside the install root keep their label; with a tie <project> wins', () => {
    const r = createRedactor({ copyDir: '/opt/tools/atlas/work/copy', rootDir: '/opt/tools/atlas/demo', env: undefined, atlasRoots: ['/opt/tools/atlas'] });
    expect(r('/opt/tools/atlas/work/copy/a.js | /opt/tools/atlas/demo/b.js | /opt/tools/atlas/node_modules/c.js')).toBe('<copy>/a.js | <project>/b.js | <atlas>/node_modules/c.js');
    const tie = createRedactor({ copyDir: '/q/copy', rootDir: '/opt/tools/atlas', env: undefined, atlasRoots: ['/opt/tools/atlas'] });
    expect(tie('/opt/tools/atlas/a.js')).toBe('<project>/a.js');
    // and the project is inside the atlas root but NOT the other way round: an install root inside the project keeps <atlas>
    const inner = createRedactor({ copyDir: '/q/copy', rootDir: '/p/app', env: undefined, atlasRoots: ['/p/app/node_modules'] });
    expect(inner('/p/app/node_modules/x/i.js /p/app/src/a.js')).toBe('<atlas>/x/i.js <project>/src/a.js');
  });

  it('A-M3-51 values after paths (A-18): an env value that is part of the install path does not break the path match', () => {
    const r = createRedactor({ copyDir: '/q/copy', rootDir: '/q/proj', env: { USERNAME_X: 'johndoe' }, atlasRoots: ['/home/johndoe/atlas'] });
    expect(r('/home/johndoe/atlas/node_modules/a.js by johndoe')).toBe('<atlas>/node_modules/a.js by <env:USERNAME_X>');
  });

  it('removes the whole environment value when it overlaps the end of the install path', () => {
    const redact = mk(['/opt/tools/atlas'], { env: { EXAMPLE: 'atlas/private' } });
    expect(redact('/opt/tools/atlas/private/file.js')).toBe('<atlas>/file.js');
  });

  it('A-M3-51 no private-use collision: the sentinels are not taken from the text', () => {
    const r = mk(['/opt/tools/atlas']);
    expect(r('\ue000\ue001\ue002 /opt/tools/atlas/a.js \ue000')).toBe('\ue000\ue001\ue002 <atlas>/a.js \ue000');
  });

  it('A-M3-51 plain and the 2 KiB cut: redact.plain also does it, and the cut comes after', () => {
    const r = mk(['/opt/tools/atlas']);
    expect(r.plain('/opt/tools/atlas/a.js')).toBe('<atlas>/a.js');
    expect(r('/opt/tools/atlas/'.repeat(500), 20).startsWith('<atlas>/<atlas>/')).toBe(true);
  });

  it('A-M3-51 no option: nothing changes', () => {
    const r = createRedactor({ copyDir: '/q/copy', rootDir: '/q/proj', env: undefined });
    expect(r('/opt/tools/atlas/a.js')).toBe('/opt/tools/atlas/a.js');
  });

  it('A-M3-51 real path: the realpath of a root that is reached through a link is redacted too (both spellings)', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP linked atlas root: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const realRoot = join(await realpath(await tmp('atlas-real-')), 'inst');
    await mkdir(realRoot, { recursive: true });
    const holder = await tmp('atlas-link-');
    const given = join(holder, 'inst-link');
    await dirLink(realRoot, given);
    const r = mk([given]);
    expect(r(`at ${join(given, 'n.js')}`)).toBe(`at ${join('<atlas>', 'n.js')}`);
    expect(r(`at ${join(realRoot, 'n.js')}`)).toBe(`at ${join('<atlas>', 'n.js')}`);
  });

  it('A-M3-51 hostile: a 1 MB string (dense near-matches, long runs of the first characters) runs fast', () => {
    const r = mk(['/opt/tools/atlas', 'C:\\Users\\me\\atlas']);
    const near = '/opt/tools/atlas-'.repeat(30_000); // ~510 KB of near misses
    const dense = '/opt/tools/atla'.repeat(30_000); // ~450 KB of almost-matches
    const t0 = Date.now();
    const out = r.plain(near + dense + ' /opt/tools/atlas/end.js');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.endsWith('<atlas>/end.js')).toBe(true);
    expect(out.length).toBeGreaterThan(900_000);
    const t1 = Date.now();
    r.plain('/opt/tools/atlas'.repeat(60_000));
    expect(Date.now() - t1).toBeLessThan(2000);
  });
});
