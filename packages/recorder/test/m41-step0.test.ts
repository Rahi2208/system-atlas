// M4.1 STEP 0 (N-3), tests-first (tester): the worst shape for cutJsonQuotes, 'JSON' + ' "'.repeat(4096), joins the 1 MB hostile timing list.
// NOTE: N-3 is a regression guard: it is GREEN already (cutJsonQuotes is linear today), so it is not part of the red list.
// The bound is a ceiling, never a wait. Linux only for now (CI unavailable). Pure function: no browser, no process.
import { describe, expect, it } from 'vitest';
import { cutJsonQuotes } from '../src/observe.ts';

const SHAPES: [string, string][] = [
  ["'JSON' + ' \"'.repeat(4096)  (the named worst shape, 8 KiB)", 'JSON' + ' "'.repeat(4096)],
  ["the same shape, 64 KiB (' \"' x 32768)", 'JSON' + ' "'.repeat(32_768)],
  ["the same shape at 1 MB (' \"' x 500000)", 'JSON' + ' "'.repeat(500_000)],
  ['JSON glued to quotes: JSON"JSON"JSON" ... (1 MB)', 'JSON"'.repeat(200_000)],
  ["'JSON' + ' \"' with an opening token before each: Unexpected token 'a', \"JSON \" x 4096", `Unexpected token 'a', "JSON `.repeat(4096)],
];

describe('N-3 cutJsonQuotes: the worst shapes take no real time and stay bounded', () => {
  for (const [name, text] of SHAPES) {
    it(`N-3 ${name}: under 500 ms, output at most 8192 characters, idempotent`, () => {
      const t0 = performance.now();
      const out = cutJsonQuotes(text);
      const ms = performance.now() - t0;
      expect(ms, `took ${ms} ms`).toBeLessThan(500);
      expect(out.length).toBeLessThanOrEqual(8192);
      expect(cutJsonQuotes(out)).toBe(out);
    });
  }
});
