/* eslint-disable @typescript-eslint/no-explicit-any */
// M4.4b tests-first (tester): E216 i18n completeness for the fix UI (ID/EN/ES). RED ON PURPOSE until the dictionaries and `describeHeld` exist.
// PINNED KEYS (F-46): `step.copy|baseline|patch|compare` (tests and record exist), `held.<code>` for every heldBecause code (the part before the first `:`),
// `ui.fix.*`, `ui.apply.*`, `code.<new code>`; `describeHeld(lang, entry)` in `src/i18n/index.ts` = the text of one heldBecause entry.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_ERROR_CODES } from '@system-atlas/schema';
import * as i18n from '../src/i18n/index.ts';
import { REPO, WEB } from './helpers.ts';

const read = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${lang}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const LANG_LIST = ['id', 'en', 'es'] as const;
const placeholders = (s: string): string[] => [...new Set([...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]!))].sort();

const NEW_CODES = ['fix.needsRecording', 'finding.unknown', 'finding.ignored', 'attempt.unknown', 'attempt.notVerified'];
const NEW_STEPS = ['copy', 'baseline', 'patch', 'tests', 'record', 'compare'];
const HELD_WITH_ARG = ['tests.broke', 'tests.broke.more', 'recording.newError', 'recording.newError.more'];
const HELD_PLAIN = ['finding.remains', 'recording.failed', 'recording.nodeError', 'recording.unplacedError', 'candidate.notApplicable', 'tests.unavailable'];
const UI_KEYS = [
  'ui.fix.button',
  'ui.fix.apply',
  'ui.fix.title',
  'ui.fix.result.verified',
  'ui.fix.result.held',
  'ui.fix.candidate.guard-status',
  'ui.fix.candidate.drop-json',
  'ui.fix.reason.trust',
  'ui.fix.reason.busy',
  'ui.fix.reason.ignored',
  'ui.fix.diff',
  'ui.fix.heldTitle',
  'ui.apply.title',
  'ui.apply.branchRule',
  'ui.apply.safeNote',
  'ui.apply.confirm',
  'ui.apply.cancel',
  'ui.apply.merge',
  'ui.apply.switch',
  'ui.apply.resultTitle',
  'ui.apply.fallbackNote',
  'ui.job.kind.fix',
];

describe('E216 the new API codes and the steps', () => {
  it('E216 the five new API error codes are in API_ERROR_CODES and have `code.<code>` in id, en, es', () => {
    for (const c of NEW_CODES) {
      expect(API_ERROR_CODES, c).toContain(c);
      for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
    }
  });
  it('E216 every apply.* code has a text; apply.done shows the branch ({0}) in all three languages', () => {
    for (const c of API_ERROR_CODES.filter((x) => x.startsWith('apply.'))) for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
    for (const l of LANG_LIST) expect(placeholders(dict[l]['code.apply.done']!), l).toEqual(['0']);
  });
  it('E216 the six fix steps have `step.<name>` in all three languages and differ from each other', () => {
    for (const l of LANG_LIST) {
      const texts = NEW_STEPS.map((s) => {
        expect(dict[l][`step.${s}`], `${l}: step.${s}`).toBeTruthy();
        return dict[l][`step.${s}`];
      });
      expect(new Set(texts).size, `${l}: six different words`).toBe(6);
    }
  });
  it('E216 the keys of the fix UI exist in all three languages; the spec words are exact in Indonesian; the branch rule names atlas/fix-N everywhere; the safe note says the working files are not changed', () => {
    for (const k of UI_KEYS) for (const l of LANG_LIST) expect(dict[l][k], `${l}: ${k}`).toBeTruthy();
    expect(dict.id['ui.fix.button']).toBe('Coba perbaiki');
    expect(dict.id['ui.fix.apply']).toBe('Terapkan');
    expect(dict.id['ui.apply.safeNote']).toContain('tidak mengubah file kerjamu');
    for (const l of LANG_LIST) {
      expect(dict[l]['ui.apply.branchRule'], l).toContain('atlas/fix-N');
      expect(dict[l]['ui.apply.merge'], l).toContain('git merge');
      expect(dict[l]['ui.apply.switch'], l).toContain('git switch');
    }
  });
});

describe('E216 heldBecause: every code the fixer can produce has a text; describeHeld shows it', () => {
  it('E216 guard: every heldBecause code found in packages/fixer/src/verify.ts is in the two lists above (a new code cannot slip past the table)', () => {
    const src = readFileSync(join(REPO, 'packages', 'fixer', 'src', 'verify.ts'), 'utf8');
    const found = new Set<string>();
    for (const m of src.matchAll(/['"`]((?:finding|tests|recording|candidate)\.[A-Za-z]+(?:\.[A-Za-z]+)?)(?::|['"`])/g)) found.add(m[1]!);
    expect(found.size).toBeGreaterThanOrEqual(HELD_WITH_ARG.length + HELD_PLAIN.length - 1);
    for (const c of found) expect([...HELD_WITH_ARG, ...HELD_PLAIN], c).toContain(c);
  });
  it('E216 `held.<code>` exists in id, en, es for every code; the ones with an argument use {0} (and only {0}), the others use none', () => {
    for (const c of [...HELD_WITH_ARG, ...HELD_PLAIN]) {
      for (const l of LANG_LIST) {
        const text = dict[l][`held.${c}`];
        expect(text, `${l}: held.${c}`).toBeTruthy();
        expect(placeholders(text!), `${l}: held.${c}`).toEqual(HELD_WITH_ARG.includes(c) ? ['0'] : []);
      }
    }
  });
  it('E216 describeHeld: the code before the first `:` picks the text, everything after it is the argument (an id with colons stays whole)', () => {
    const f = (i18n as any).describeHeld as (l: string, e: string) => string;
    expect(typeof f).toBe('function');
    for (const l of LANG_LIST) {
      expect(f(l, 'finding.remains')).toBe(dict[l]['held.finding.remains']);
      expect(f(l, 'tests.broke:a.test.js::deletes a:b:c')).toBe(dict[l]['held.tests.broke']!.replace('{0}', 'a.test.js::deletes a:b:c'));
      expect(f(l, 'tests.broke.more:3')).toBe(dict[l]['held.tests.broke.more']!.replace('{0}', '3'));
      expect(f(l, 'recording.newError:request:DELETE /api/messages/:id')).toBe(dict[l]['held.recording.newError']!.replace('{0}', 'request:DELETE /api/messages/:id'));
      expect(f(l, 'recording.newError.more:2')).toBe(dict[l]['held.recording.newError.more']!.replace('{0}', '2'));
    }
  });
  it('E216/E213 describeHeld is plain text: a hostile id with {0}, $&, <img onerror> and bidi is put in once, never expanded again, never turned into markup by the function', () => {
    const f = (i18n as any).describeHeld as (l: string, e: string) => string;
    const evil = '{0}$&<img src=x onerror=alert(1)>‮{1}';
    for (const l of LANG_LIST) {
      const out = f(l, `tests.broke:${evil}`);
      expect(out).toBe(dict[l]['held.tests.broke']!.replace('{0}', () => evil));
      expect(out.split(evil)).toHaveLength(2); // exactly once
    }
  });
  it('E216 an unknown or hostile entry is shown as it is (text), never as a lookup of an Object.prototype name; an empty entry is an empty-safe string', () => {
    const f = (i18n as any).describeHeld as (l: string, e: string) => string;
    for (const e of ['mystery.code:7', 'constructor', '__proto__:x', 'toString', 'tests.broke.evil:1', '<b>x</b>']) expect(f('en', e), e).toBe(e);
    expect(typeof f('en', '')).toBe('string');
  });
  it('E216 the new texts name no markup (`<`, `>`) and the three languages are not copies of English for the fix words', () => {
    for (const l of LANG_LIST) for (const [k, v] of Object.entries(dict[l])) if (/^(ui\.fix|ui\.apply|held\.|step\.(copy|baseline|patch|compare))/.test(k)) expect(v, `${l}:${k}`).not.toMatch(/[<>]/);
    for (const l of ['id', 'es'] as const) {
      const keys = UI_KEYS.filter((k) => k !== 'ui.apply.merge' && k !== 'ui.apply.switch');
      const same = keys.filter((k) => dict[l][k] === dict.en[k]).length;
      expect(same / keys.length, `${l} copies English`).toBeLessThan(0.3);
    }
  });
});
