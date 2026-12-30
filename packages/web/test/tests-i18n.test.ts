// M4.3c u22 (C12): every `ui.tests.*` key the Test tab can ask for exists in id, en and es, with the same placeholders; the dynamic ones are listed here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WEB } from './helpers.ts';

const read = (l: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${l}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const src = readFileSync(join(WEB, 'src', 'ui', 'TestsTab.tsx'), 'utf8');
const literal = [...src.matchAll(/'(ui\.tests\.[A-Za-z.]+)'/g)].map((m) => m[1]!);
const dynamic = [
  ...['isolation', 'cpu', 'ram', 'timedOut', 'truncated', 'exit', 'killed'].map((k) => `ui.tests.honest.${k}`),
  ...['passed', 'failed', 'skipped', 'error'].map((k) => `ui.tests.file.status.${k}`),
  ...['notClean', 'nothing'].map((k) => `ui.tests.neutral.${k}`),
];
const keys = [...new Set([...literal, ...dynamic])];
const holes = (s: string): string[] => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();

describe('the Test tab dictionary', () => {
  it('the source asks for keys (the scan found them)', () => {
    expect(literal.length).toBeGreaterThan(20);
  });
  for (const l of ['id', 'en', 'es'] as const) {
    it(`${l}: every key exists and is not empty`, () => {
      for (const k of keys) expect(dict[l][k], `${l} ${k}`).toBeTypeOf('string');
      for (const k of keys) expect(dict[l][k]!.length, `${l} ${k}`).toBeGreaterThan(0);
    });
  }
  it('the same placeholders in the three languages', () => {
    for (const k of keys) {
      expect(holes(dict.en[k]!), k).toEqual(holes(dict.id[k]!));
      expect(holes(dict.en[k]!), k).toEqual(holes(dict.es[k]!));
    }
  });
});
