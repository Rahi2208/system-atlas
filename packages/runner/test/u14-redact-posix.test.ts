// u14 round 2 (reviewer): on POSIX a backslash is a legal character of a folder name. Node prints it as %5C in a file:// frame.
// Red on bc12fde.
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRedactor } from '../src/redact.ts';

const COPY = '/tmp/u14 co\\py';
const PROJECT = '/home/u14/pro\\ject é';
const ATLAS = '/opt/u14 to\\ols/atlas';

describe.skipIf(process.platform === 'win32')('u14 redact: a backslash inside a POSIX folder name', () => {
  const r = createRedactor({ copyDir: COPY, rootDir: PROJECT, env: undefined, atlasRoots: [ATLAS] });
  const frame = (dir: string): string => `at ${pathToFileURL(`${dir}/src/a.mjs`).href}:1:2`;

  it('the file:// spelling is replaced and keeps file:// in front of the label (N-2)', () => {
    expect(r(frame(COPY))).toBe('at file://<copy>/src/a.mjs:1:2');
    expect(r(frame(PROJECT))).toBe('at file://<project>/src/a.mjs:1:2');
    expect(r(frame(ATLAS))).toBe('at file://<atlas>/src/a.mjs:1:2');
  });

  it('the plain spelling is replaced too, and no piece of the folder is left', () => {
    for (const dir of [COPY, PROJECT, ATLAS]) {
      const out = r(`x ${dir}/src/a.mjs y ${frame(dir)}`);
      for (const piece of ['u14', '%5C', '\\', 'co', 'ject', 'ols']) expect(out.replace(/<copy>|<project>/g, ''), piece).not.toContain(piece);
    }
  });

  it('a neighbour folder with a longer encoded name is not treated as the atlas root', () => {
    const text = `at ${pathToFileURL(`${ATLAS} old/a.mjs`).href}`;
    expect(r(text)).toBe(text);
  });
});
