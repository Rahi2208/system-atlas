import { expect, it, vi } from 'vitest';
import { resolveGit } from '../src/git.ts';
import { isSafeRelPath } from '../src/paths.ts';

const gitDir = 'C:\\Program Files\\Git\\cmd';

it('keeps the 512-character limit and refuses a trailing dot or space at that boundary', () => {
  const dir = 'a'.repeat(253);
  const path = `${dir}/${dir}/b.js`;
  expect(path).toHaveLength(512);
  expect(isSafeRelPath(path)).toBe(true);
  expect(isSafeRelPath(`a${path}`)).toBe(false);
  for (const suffix of ['.', ' ', '. ']) {
    const invalid = `${dir.slice(suffix.length)}${suffix}/${dir}/b.js`;
    expect(invalid).toHaveLength(512);
    expect(isSafeRelPath(invalid)).toBe(false);
  }
});

it('skips an unmatched quote before a valid quoted directory', () => {
  const executable = `${gitDir}\\git.exe`;
  const existsFile = vi.fn((path: string) => path === executable);
  expect(resolveGit(`C:\\missing";"${gitDir}"`, 'win32', existsFile)).toBe(executable);
  expect(existsFile.mock.calls).toEqual([[executable]]);
});

it('handles adjacent quote pairs and preserves spaces outside the quotes', () => {
  const executable = `${gitDir}\\git.exe`;
  expect(resolveGit('"C:\\Program ""Files\\Git\\cmd"', 'win32', (path) => path === executable)).toBe(executable);
  const spacedExecutable = `${gitDir} \\git.exe`;
  expect(resolveGit(`"${gitDir}" `, 'win32', (path) => path === spacedExecutable)).toBe(spacedExecutable);
});

it('a `;` inside quotes that wrap only a part of the entry still splits the entry (accepted limit: skipped, never a wrong folder)', () => {
  const asked: string[] = [];
  const yes = (path: string): boolean => (asked.push(path), true);
  expect(resolveGit('"C:\\a;b"\\sub', 'win32', yes)).toBeNull();
  expect(resolveGit('C:\\x"a;b"', 'win32', yes)).toBeNull();
  expect(asked).toEqual([]);
});
