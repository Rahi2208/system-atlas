// M4.4b round 9 (tester): `overlay.invalid` (A-M4.4-22) needs a text in id, en and es. RED ON PURPOSE until the dictionaries have `code.overlay.invalid`.
// The code has args [] and no path: the text has no placeholder and says nothing about a path. Pinned readings: F-60 (not an API code, see 03-tests.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describe as describeCode } from '../src/i18n/index.ts';
import { WEB } from './helpers.ts';

const read = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${lang}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const LANGS = ['id', 'en', 'es'] as const;

describe('A-M4.4-22 i18n: code.overlay.invalid', () => {
  it('E114 `code.overlay.invalid` exists in id, en and es, is a plain non-empty trimmed string with no placeholder and no markup', () => {
    for (const l of LANGS) {
      const v = dict[l]['code.overlay.invalid'];
      expect(v, `${l}: code.overlay.invalid`).toBeTruthy();
      expect(v).toBe(v!.trim());
      expect(v, `${l} has a placeholder although args are []`).not.toMatch(/\{\d+\}/);
      expect(v, `${l} has markup`).not.toMatch(/[<>]/);
    }
  });

  it('E114 the three texts are three languages (id and es are not a copy of the English one)', () => {
    expect(dict.id['code.overlay.invalid']).not.toBe(dict.en['code.overlay.invalid']);
    expect(dict.es['code.overlay.invalid']).not.toBe(dict.en['code.overlay.invalid']);
    expect(dict.es['code.overlay.invalid']).not.toBe(dict.id['code.overlay.invalid']);
  });

  it('E114 describe(lang, "code", "overlay.invalid", []) gives the text, never the raw code', () => {
    for (const l of LANGS) {
      const out = describeCode(l, 'code', 'overlay.invalid', []);
      expect(out).toBe(dict[l]['code.overlay.invalid']);
      expect(out).not.toBe('overlay.invalid');
    }
  });

  it('E114 the three dictionaries still have exactly the same keys (the new key is in all of them)', () => {
    expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.id).sort());
    expect(Object.keys(dict.es).sort()).toEqual(Object.keys(dict.id).sort());
  });
});
