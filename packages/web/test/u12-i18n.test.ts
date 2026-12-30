// u12-error-place (spec 12.5, P2): the new held reason `recording.unplacedError` has a text in id, en and es, with no placeholder, and describeHeld finds it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as i18n from '../src/i18n/index.ts';
import { WEB } from './helpers.ts';

const read = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${lang}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const LANG_LIST = ['id', 'en', 'es'] as const;

describe('u12 P2: held.recording.unplacedError', () => {
  it('has a text in id, en, es; no placeholder, no markup; the three differ', () => {
    const texts = LANG_LIST.map((l) => dict[l]['held.recording.unplacedError']);
    for (const t of texts) {
      expect(t).toBeTruthy();
      expect(t).not.toMatch(/\{\d+\}|[<>]/);
    }
    expect(new Set(texts).size).toBe(3);
  });
  it('describeHeld shows that text, not the raw code', () => {
    for (const l of LANG_LIST) expect(i18n.describeHeld(l, 'recording.unplacedError')).toBe(dict[l]['held.recording.unplacedError']);
  });
});
