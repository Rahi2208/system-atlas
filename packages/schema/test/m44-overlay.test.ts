// M4.4b round 9 (tester): the schema side of A-M4.4-22: `overlay.invalid` is a new AtlasErrorCode (a library code, args []). RED ON PURPOSE until it exists.
// A type-level check would only show in `pnpm typecheck`; this file reads the SOURCE of the union, so the vitest run is red too.
// F-60: it is NOT an API code (no HTTP status): the fixer's seams turn any library error into a held reason (`tests.unavailable` / `recording.failed`),
// so no route can return it. If the coder wants a status, this test must change together with an i18n test.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { API_ERROR_CODES, AtlasError } from '../src/index.ts';

const SRC = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
const union = (): string => {
  const a = SRC.indexOf('export type AtlasErrorCode');
  const b = SRC.indexOf('export class AtlasError');
  expect(a).toBeGreaterThan(0);
  expect(b).toBeGreaterThan(a);
  return SRC.slice(a, b);
};

describe('A-M4.4-22 schema: overlay.invalid', () => {
  it("the AtlasErrorCode union lists 'overlay.invalid' (once)", () => {
    const u = union();
    expect(u.match(/'overlay\.invalid'/g) ?? []).toHaveLength(1);
  });

  it('an AtlasError with that code keeps code and the default empty args (no path, no text of the overlay)', () => {
    const e = new AtlasError('overlay.invalid' as never);
    expect(e.name).toBe('AtlasError');
    expect(e.code).toBe('overlay.invalid');
    expect(e.args).toEqual([]);
  });

  it('F-60: it is a library code, not an API code (API_ERROR_CODES unchanged: no route returns it)', () => {
    expect(API_ERROR_CODES as readonly string[]).not.toContain('overlay.invalid');
  });
});
