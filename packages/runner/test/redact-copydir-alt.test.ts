// M3.0 test debt: the GIVEN spelling of the copy dir (`copyDirAlt`) becomes `<copy>`, also when it differs from the
// real path (a linked TMPDIR). The spec named `redact.test.ts`; that file did not exist, this is its home.
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRedactor } from '../src/redact.ts';
import { cleanupAfterAll, dirLink, linkProblem, tmp } from './helpers.ts';

cleanupAfterAll();

describe('copyDirAlt (given spelling of the copy dir) -> <copy>', () => {
  it('M3.0 happy-path: copyDir and copyDirAlt (two spellings that do not exist) both give <copy>', () => {
    const copyDir = join('x', 'real', 'work', 'system-atlas-AAAAAA', 'project');
    const alt = join('x', 'given', 'work', 'system-atlas-AAAAAA', 'project');
    const redact = createRedactor({ copyDir, copyDirAlt: alt, rootDir: join('x', 'proj'), env: undefined });
    expect(redact(`at ${join(copyDir, 'a.js')}`)).toBe(`at ${join('<copy>', 'a.js')}`);
    expect(redact(`at ${join(alt, 'a.js')}`)).toBe(`at ${join('<copy>', 'a.js')}`);
  });

  it('M3.0 E-no-alt: without copyDirAlt the given spelling is NOT redacted (so the option is what does the work)', () => {
    const copyDir = join('x', 'real', 'work', 'system-atlas-BBBBBB', 'project');
    const alt = join('x', 'given', 'work', 'system-atlas-BBBBBB', 'project');
    const redact = createRedactor({ copyDir, rootDir: join('x', 'proj'), env: undefined });
    expect(redact(`at ${alt}`)).toContain(alt);
  });

  it('M3.0 E-alt-backslash: the other slash spelling of the given path is redacted too', () => {
    const alt = 'C:\\Users\\u\\Temp\\system-atlas-CCCCCC\\project';
    const redact = createRedactor({ copyDir: 'D:\\real\\system-atlas-CCCCCC\\project', copyDirAlt: alt, rootDir: 'D:\\proj', env: undefined });
    expect(redact(`at ${alt}\\a.js`)).toBe('at <copy>\\a.js');
    expect(redact(`at ${alt.replace(/\\/g, '/')}/a.js`)).toBe('at <copy>/a.js');
  });

  it('M3.0 E-linked-tmpdir: copyDirAlt through a link (differs from the real path): the link spelling gives <copy>', async (ctx) => {
    const why = await linkProblem();
    if (why) {
      console.warn(`SKIP linked TMPDIR: this machine cannot make links (${why})`);
      ctx.skip(why);
      return;
    }
    const realWork = await tmp('atlas-alt-real-');
    const holder = await tmp('atlas-alt-holder-');
    const linkWork = join(holder, 'tmp-link');
    await dirLink(realWork, linkWork);
    const realCopy = join(await realpath(realWork), 'system-atlas-DDDDDD', 'project');
    await mkdir(realCopy, { recursive: true });
    await writeFile(join(realCopy, 'a.js'), 'x');
    const givenCopy = join(linkWork, 'system-atlas-DDDDDD', 'project');
    expect(givenCopy).not.toBe(realCopy);
    const redact = createRedactor({ copyDir: realCopy, copyDirAlt: givenCopy, rootDir: join(holder, 'proj'), env: undefined });
    expect(redact(`Error at ${join(givenCopy, 'a.js')}:1`)).toBe(`Error at ${join('<copy>', 'a.js')}:1`);
    expect(redact(`Error at ${join(realCopy, 'a.js')}:1`)).toBe(`Error at ${join('<copy>', 'a.js')}:1`);
    // and the link spelling is gone for good
    expect(redact(`${givenCopy} ${realCopy}`)).not.toContain(holder);
  });
});
