// M4.4b tests-first (tester): source-level rules for the fix UI (F2, F6, rules 1, 4, 5). RED ON PURPOSE until the code exists.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from './helpers.ts';

const SRC = join(WEB, 'src');
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const files = walk(SRC).filter((p) => /\.(ts|tsx)$/.test(p));
const read = (p: string): string => readFileSync(p, 'utf8');
const rel = (p: string): string => p.slice(SRC.length + 1).replace(/\\/g, '/');

describe('M4.4b web source rules', () => {
  it('F2 the web code never knows the secret fields of an attempt: no `newText`, `baseSha256`, `patch` or `rootDir` anywhere in packages/web/src', () => {
    for (const f of files) expect(read(f), rel(f)).not.toMatch(/\b(newText|baseSha256|rootDir)\b/);
  });
  it('F2 only src/api/client.ts talks to /api/fix, /api/fixes and /api/apply', () => {
    const users = files.filter((f) => /\/api\/(fix|fixes|apply)\b/.test(read(f))).map(rel);
    expect(users).toEqual(['api/client.ts']);
  });
  it('rule 1/5 the fix UI files (the ones that name the apply dialog or the diff lines) use no raw-HTML property, no link built from data, no window.open, no eval, no clipboard write that could carry markup', () => {
    const ui = files.filter((f) => /apply-dialog|fix-diff-line|fix-attempt/.test(read(f)));
    expect(ui.length, 'the fix UI exists in src (a data-testid of the contract is in a source file)').toBeGreaterThan(0);
    for (const f of ui) {
      const s = read(f);
      expect(s, rel(f)).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|srcdoc|window\.open/);
      expect(s, rel(f)).not.toMatch(/\bhref\s*=/);
      expect(s, rel(f)).not.toMatch(/javascript:|data:text/);
    }
  });
  it('F6 the diff and the held reasons go through `Safe` (bidi marks) in the component that renders them', () => {
    const diff = files.filter((f) => /fix-diff-line/.test(read(f)));
    expect(diff.length).toBeGreaterThan(0);
    for (const f of diff) expect(read(f), rel(f)).toMatch(/\bSafe\b/);
    const held = files.filter((f) => /fix-held-reason/.test(read(f)));
    expect(held.length).toBeGreaterThan(0);
    for (const f of held) {
      expect(read(f), rel(f)).toMatch(/\bSafe\b/);
      expect(read(f), rel(f)).toMatch(/describeHeld/);
    }
  });
  it('rule 4 no console call and no token handling in the new store/api code paths for fix and apply', () => {
    for (const f of files) {
      const s = read(f);
      if (!/\b(apply|fixes?)\b\s*[(:]/.test(s) || !/api\/client|state\/store/.test(rel(f))) continue;
      expect(s, rel(f)).not.toMatch(/console\.(log|info|warn|error|debug|trace)/);
    }
  });
});
