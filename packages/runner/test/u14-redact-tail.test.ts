// u14 round 4 (reviewer): the collector drops the start of a long output. When the cut falls inside a path, the rest of that path must not stay.
// Red on cd26f9e.
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRedactor, redactedTail } from '../src/redact.ts';

const COPY = '/tmp/u14 cut/copy-dir';
const PROJECT = '/home/u14 user/próject';
const ATLAS = '/opt/u14 tools/atlas';

describe.skipIf(process.platform === 'win32')('u14 redactedTail: the cut falls inside a path', () => {
  const r = createRedactor({ copyDir: COPY, rootDir: PROJECT, env: undefined, atlasRoots: [ATLAS] });
  const spellings = [COPY, PROJECT, ATLAS].flatMap((p) => [p, pathToFileURL(p).pathname]);

  it('every cut position of every spelling: nothing of the path is left, the rest of the text stays', () => {
    for (const full of spellings) {
      for (let k = 1; k < full.length; k++) {
        const out = redactedTail(r, `${full.slice(k)}/src/a.mjs:1:2 END`, true, 1024);
        expect(out, `cut at ${k} of ${full}`).toBe('/src/a.mjs:1:2 END');
      }
    }
  });

  it('every cut position of a file:// spelling: only a piece of `file://` and the label can be left', () => {
    for (const [p, label] of [[COPY, '<copy>'], [PROJECT, '<project>'], [ATLAS, '<atlas>']] as const) {
      const full = pathToFileURL(p).href;
      for (let k = 1; k < full.length; k++) {
        const out = redactedTail(r, `${full.slice(k)}/src/a.mjs:1:2 END`, true, 1024);
        expect(['/src/a.mjs:1:2 END', ...Array.from({ length: 8 }, (_, n) => `${'file://'.slice(n)}${label}/src/a.mjs:1:2 END`)], `cut at ${k} of ${full}`).toContain(out);
      }
    }
  });

  it('a short whole path at the start does not hide a longer cut path', () => {
    const two = createRedactor({ copyDir: '/tmp/u14/a/secret-name', rootDir: '/a', env: undefined });
    expect(redactedTail(two, '/a/secret-name/x END', true, 1024)).toBe('/x END');
  });

  it('a path that the atlas rule refuses (longer name) does not hide a cut path (tester U14-R4-01)', () => {
    const two = createRedactor({ copyDir: '/u14z/opt/tools', rootDir: '/home/u14/p', env: undefined, atlasRoots: ['/opt/tools/atlas'] });
    expect(redactedTail(two, '/opt/tools/atlas-old/x END', true, 1024)).toBe('/atlas-old/x END');
  });

  it('win32 and darwin fold letters like the whole-path rule does (tester U14-R4-02)', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const two = createRedactor({ copyDir: 'C:\\U14\\\u039f\u0394\u039f\u03a3-x', rootDir: 'D:\\x1\\p', env: undefined, platform });
      for (const sigma of ['\u03a3', '\u03c3', '\u03c2']) {
        expect(redactedTail(two, `U14\\\u039f\u0394\u039f${sigma}-X/src END`, true, 1024), `${platform} ${sigma}`).toBe('/src END');
      }
    }
  });

  it('u18 (reviewer u14) negative cases: letters the whole-path rule (`iu`) does NOT treat as the same keep a look-alike text readable', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const two = createRedactor({ copyDir: 'C:\\U14\\fix-straße', rootDir: 'D:\\x1\\p', env: undefined, platform });
      // control: a cut of the real path, in other case, is removed
      expect(redactedTail(two, 'IX-STRASSE/src END', true, 1024), `${platform} control`).toBe('IX-STRASSE/src END'); // ß is not ss for `iu`
      expect(redactedTail(two, 'IX-STRAẞE/src END', true, 1024), `${platform} control ẞ`).toBe('/src END'); // ẞ is ß for `iu`
      // dotless ı (U+0131) is neither i nor I for `iu` (simple case folding), although 'ı'.toUpperCase() is 'I'
      expect(redactedTail(two, 'fıx-straße/src END', true, 1024), `${platform} ı`).toBe('fıx-straße/src END');
      expect(redactedTail(two, 'FIX-STRAßE/src END'.replace('I', 'ı'), true, 1024), `${platform} ı upper`).toBe('FıX-STRAßE/src END');
      // dotted İ (U+0130) is not i either
      expect(redactedTail(two, 'fİx-straße/src END', true, 1024), `${platform} İ`).toBe('fİx-straße/src END');
      // the same letter as the path is still removed
      expect(redactedTail(two, 'Fix-Straße/src END', true, 1024), `${platform} same`).toBe('/src END');
    }
  });

  it('a whole path at the start keeps its label', () => {
    expect(redactedTail(r, `${COPY}/x END`, true, 1024)).toBe('<copy>/x END');
  });

  it('win32 and darwin ignore case, so a cut path in other letters is removed too; linux does not fold', () => {
    const path = 'C:\\U14 Cut\\Copy-Dir';
    const mk = (platform: NodeJS.Platform) => createRedactor({ copyDir: path, rootDir: 'D:\\x1\\Proj', env: undefined, platform });
    for (let k = 1; k < path.length; k++) {
      const text = `${path.slice(k).toUpperCase()}/src END`;
      expect(redactedTail(mk('win32'), text, true, 1024), `cut at ${k}`).toBe('/src END');
      expect(redactedTail(mk('darwin'), text, true, 1024), `cut at ${k}`).toBe('/src END');
    }
    expect(redactedTail(mk('linux'), 'OPY-DIR/src END', true, 1024)).toBe('OPY-DIR/src END');
  });

  it('a hostile tail is handled quickly', () => {
    const long = createRedactor({ copyDir: `/${'r'.repeat(3000)}`, rootDir: '/home/u14/p', env: undefined, atlasRoots: [ATLAS] });
    const t = Date.now();
    redactedTail(long, 'r'.repeat(16_384), true, 1024);
    redactedTail(long, 'rp'.repeat(8_192), true, 1024);
    expect(Date.now() - t).toBeLessThan(5_000);
  });

  it('a text that was not cut keeps the same letters', () => {
    expect(redactedTail(r, 'dir/src/a.mjs END', false, 1024)).toBe('dir/src/a.mjs END');
  });
});
