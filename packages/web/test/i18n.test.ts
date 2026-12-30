// M4.3a tests-first: E114 and exit criterion 5 (i18n completeness for ID/EN/ES), plus the text rules of B6 (code + args, never finished text).
// The dictionaries are flat JSON files `src/i18n/{id,en,es}.json` with dotted keys; the tests read the FILES, so they do not depend on the
// code of `src/i18n/index.ts` (that part has its own tests below).
// Key namespace pinned here (03-tests.md F24..F26): `code.<code>` for every API/diagnostic/library error code, `msg.<code>` for finding messages
// (`rule.noJson204`, `fix.guard204`, `fix.dropJson`), `rule.<rule>`, `step.<step>`, `status.<status>`, `severity.<x>`, `confidence.<x>`,
// `source.<x>`, and `ui.*` for the screens. Placeholders are `{0}` `{1}` (as the prototype).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_ERROR_CODES, DIAGNOSTIC_CODES, FINDING_RULES, JOB_STATUSES } from '@system-atlas/schema';
import { MESSAGE_CODES } from '../../findings/src/messages.ts';
import { LANGS, describe as describeCode, dictionaries, format, loadLang, pickLang, saveLang, t, translate } from '../src/i18n/index.ts';
import { FakeStorage, WEB } from './helpers.ts';

const read = (lang: string): Record<string, string> => JSON.parse(readFileSync(join(WEB, 'src', 'i18n', `${lang}.json`), 'utf8'));
const dict = { id: read('id'), en: read('en'), es: read('es') } as const;
const LANG_LIST = ['id', 'en', 'es'] as const;

// codes a job can fail with that are not in the two tables above: thrown by the libraries (AtlasErrorCode), and the one the web itself makes (E103)
const LIBRARY_CODES = ['folder.notFound', 'folder.notDirectory', 'folder.unreadable', 'aborted'];
const WEB_CODES = ['network.down'];
const ALL_CODES = [...new Set<string>([...API_ERROR_CODES, ...DIAGNOSTIC_CODES, ...LIBRARY_CODES, ...WEB_CODES])];
const STEPS = ['detect', 'read', 'tests', 'record', 'link'];

/** the exact words the spec quotes (Indonesian is the language of the spec text) and the keys the browser tests read */
const PINNED_ID: Record<string, string> = {
  'ui.job.analyze': 'Analisis',
  'ui.job.test': 'Jalankan test',
  'ui.job.record': 'Rekam',
  'ui.finding.ignore': 'Bukan bug',
  'ui.finding.undo': 'Batalkan',
  'ui.notes': 'Catatan',
  'ui.trust.reason': 'trust belum diberikan: jalankan CLI dengan --trust atau jawab y',
};
const REQUIRED_UI = [
  ...Object.keys(PINNED_ID),
  'ui.job.cancel',
  'ui.record.needsRunJson',
  'ui.screen.noToken.title',
  'ui.screen.noToken.body',
  'ui.screen.ended.title',
  'ui.screen.ended.body',
  'ui.screen.unsupported.title',
  'ui.screen.unsupported.body',
  'ui.findings.title',
  'ui.findings.empty',
  'ui.findings.loading',
  'ui.findings.ignoredGroup',
  'ui.finding.where',
  'ui.finding.evidence',
  'ui.finding.candidates',
  'ui.conn.connecting',
  'ui.conn.live',
  'ui.conn.down',
  'ui.lang',
  'ui.theme.toDark',
  'ui.theme.toLight',
];
const placeholders = (s: string): string[] => [...new Set([...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]!))].sort();

describe('E114 completeness: every code the server can emit has a text in all three languages', () => {
  it('E114 the three files exist, are flat objects of non-empty strings, and have exactly the same keys', () => {
    expect(readdirSync(join(WEB, 'src', 'i18n')).sort()).toEqual(expect.arrayContaining(['en.json', 'es.json', 'id.json', 'index.ts']));
    for (const l of LANG_LIST) {
      const d = dict[l];
      expect(Object.keys(d).length, `${l} is not empty`).toBeGreaterThan(50);
      for (const [k, v] of Object.entries(d)) {
        expect(typeof v, `${l}:${k}`).toBe('string');
        expect(v.trim(), `${l}:${k} is empty`).not.toBe('');
        expect(v, `${l}:${k} has stray spaces`).toBe(v.trim());
        expect(k, `key shape ${k}`).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      }
    }
    expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.id).sort());
    expect(Object.keys(dict.es).sort()).toEqual(Object.keys(dict.id).sort());
  });

  it('E114 every API error code (API_ERROR_CODES) has `code.<code>` in id, en and es', () => {
    expect(API_ERROR_CODES.length).toBeGreaterThan(20);
    for (const c of API_ERROR_CODES) for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
  });

  it('E114 every diagnostic code (the DIAGNOSTIC_SEVERITY table) has `code.<code>` in id, en and es', () => {
    expect(DIAGNOSTIC_CODES.length).toBeGreaterThan(30);
    for (const c of DIAGNOSTIC_CODES) for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
  });

  it('E114 the library codes a failed job can carry (folder.*, aborted) and the web\'s own `network.down` have texts too', () => {
    for (const c of [...LIBRARY_CODES, ...WEB_CODES]) for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
  });

  it('E114 every code the server SOURCE puts into an error (sendError / new ApiError / code:) is in the code tables, so it has a text (no code can slip past the table)', () => {
    const dir = join(WEB, '..', 'server', 'src');
    const found = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      for (const m of text.matchAll(/(?:sendError\([^,]+,[^,]+,\s*|new ApiError\(\s*|code:\s*)'([a-z][A-Za-z]*\.[A-Za-z]+)'/g)) found.add(m[1]!);
    }
    expect(found.size).toBeGreaterThan(15);
    for (const c of found) {
      expect(ALL_CODES, `server emits ${c}`).toContain(c);
      for (const l of LANG_LIST) expect(dict[l][`code.${c}`], `${l}: code.${c}`).toBeTruthy();
    }
  });

  it('E114 finding message codes (MESSAGE_CODES of the findings engine) have `msg.<code>` in all three, and they use their arguments', () => {
    const codes = Object.values(MESSAGE_CODES);
    expect(codes.length).toBe(3);
    for (const c of codes) {
      for (const l of LANG_LIST) {
        const text = dict[l][`msg.${c}`];
        expect(text, `${l}: msg.${c}`).toBeTruthy();
        expect(placeholders(text!), `${l}: msg.${c} must show both arguments`).toEqual(['0', '1']);
      }
    }
  });

  it('E114 every finding rule has `rule.<rule>`; every step, job status, severity, confidence and source has its word', () => {
    expect(FINDING_RULES.length).toBeGreaterThan(0);
    const keys = [
      ...FINDING_RULES.map((r) => `rule.${r}`),
      ...STEPS.map((s) => `step.${s}`),
      ...JOB_STATUSES.map((s) => `status.${s}`),
      ...['high', 'med', 'low'].flatMap((x) => [`severity.${x}`, `confidence.${x}`]),
      ...['rec', 'code', 'test'].map((x) => `source.${x}`),
    ];
    for (const k of keys) for (const l of LANG_LIST) expect(dict[l][k], `${l}: ${k}`).toBeTruthy();
  });

  it('E110 the words for `rec` (seen at runtime) and `code` (a guess from the code) differ in every language, so the badge says it in words and not only in colour', () => {
    for (const l of LANG_LIST) {
      expect(dict[l]['source.rec']).not.toBe(dict[l]['source.code']);
      expect(dict[l]['source.rec']).not.toBe(dict[l]['source.test']);
    }
  });

  it('E114 the UI keys the screens and the browser tests use exist in all three languages, and the spec\'s own words are exact in Indonesian', () => {
    for (const k of REQUIRED_UI) for (const l of LANG_LIST) expect(dict[l][k], `${l}: ${k}`).toBeTruthy();
    for (const [k, v] of Object.entries(PINNED_ID)) expect(dict.id[k], k).toBe(v);
  });

  it('E109 the empty state says what was and was NOT checked: the rule (204) is named; Indonesian says the guess-from-code part', () => {
    for (const l of LANG_LIST) expect(dict[l]['ui.findings.empty'], l).toContain('204');
    expect(dict.id['ui.findings.empty']).toMatch(/rekaman/i);
    expect(dict.id['ui.findings.empty']).toMatch(/tebakan/i);
  });

  it('E114 a placeholder used in one language is used in the others (a translation cannot drop an argument)', () => {
    expect(Object.keys(dict.id).length, 'the dictionary is not empty').toBeGreaterThan(50);
    for (const k of Object.keys(dict.id)) {
      const want = placeholders(dict.id[k]!);
      expect(placeholders(dict.en[k]!), `en:${k}`).toEqual(want);
      expect(placeholders(dict.es[k]!), `es:${k}`).toEqual(want);
    }
  });

  it('E114 the codes that carry arguments show them (the message is code + args, B6)', () => {
    const need: Record<string, string[]> = {
      'code.app.portBusy': ['0'],
      'code.app.startFailed': ['0'],
      'code.ignore.invalid': ['0'],
      'code.limit.hit': ['0', '1'],
      'code.net.blocked': ['0'],
      'code.popup.blocked': ['0'],
      'code.span.invalid': ['0'],
    };
    for (const [k, p] of Object.entries(need)) for (const l of LANG_LIST) for (const n of p) expect(placeholders(dict[l][k] ?? ''), `${l}:${k}`).toContain(n);
  });

  it('rule 1 no text contains markup (`<` or `>`): a translation cannot smuggle HTML in (the UI renders text nodes only)', () => {
    for (const l of LANG_LIST) {
      expect(Object.keys(dict[l]).length, `${l} is not empty`).toBeGreaterThan(50);
      for (const [k, v] of Object.entries(dict[l])) expect(v, `${l}:${k}`).not.toMatch(/[<>]/);
    }
  });

  it('E114 the three languages are really translated: most Indonesian and Spanish texts differ from the English one', () => {
    const keys = Object.keys(dict.en);
    for (const l of ['id', 'es'] as const) {
      const same = keys.filter((k) => dict[l][k] === dict.en[k]).length;
      expect(same / keys.length, `${l} copies English`).toBeLessThan(0.25);
    }
  });
});

describe('E114 the lookup code (src/i18n/index.ts)', () => {
  it('E114 happy-path: `translate` returns the text of the key with the arguments in; `dictionaries` are the files', () => {
    expect(LANGS).toEqual(['id', 'en', 'es']);
    expect(dictionaries.id).toEqual(dict.id);
    expect(dictionaries.en).toEqual(dict.en);
    expect(dictionaries.es).toEqual(dict.es);
    for (const l of LANG_LIST) expect(translate(l, 'step.read')).toBe(dict[l]['step.read']);
    expect(translate('en', 'code.app.portBusy', [3001])).toBe(dict.en['code.app.portBusy']!.replace(/\{0\}/g, '3001'));
    expect(translate('id', 'no.such.key')).toBeNull();
    expect(translate('es', '')).toBeNull();
  });

  it('a count of 1 uses the singular text, every other count the plural', () => {
    expect(t('en', 'ui.result.sum.some.title', [1])).toBe('1 active finding');
    expect(t('en', 'ui.result.sum.some.title', [2])).toBe('2 active findings');
    expect(t('en', 'ui.findings.count', [0])).toBe('0 open findings');
    expect(t('es', 'map.tier.count', [1])).toBe('1 componente');
    expect(t('id', 'map.tier.count', [1])).toBe('1 komponen');
  });

  it('E114 a key that is only an Object.prototype name is not a text (`constructor`, `__proto__`, `toString`, `hasOwnProperty`)', () => {
    for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(translate('en', k), k).toBeNull();
      expect(translate('en', `code.${k}`), k).toBeNull();
    }
  });

  it('E114 `describe(kind, code, args)` uses the namespace: code -> code.<code>, msg -> msg.<code>, rule, step, status, severity, confidence, source', () => {
    for (const l of LANG_LIST) {
      expect(describeCode(l, 'code', 'host.invalid')).toBe(dict[l]['code.host.invalid']);
      expect(describeCode(l, 'msg', 'rule.noJson204', ['DELETE /x', 'a.js:1'])).toBe(dict[l]['msg.rule.noJson204']!.replace('{0}', 'DELETE /x').replace('{1}', 'a.js:1'));
      expect(describeCode(l, 'rule', 'no-json-on-204')).toBe(dict[l]['rule.no-json-on-204']);
      expect(describeCode(l, 'step', 'link')).toBe(dict[l]['step.link']);
      expect(describeCode(l, 'status', 'cancelled')).toBe(dict[l]['status.cancelled']);
      expect(describeCode(l, 'severity', 'high')).toBe(dict[l]['severity.high']);
      expect(describeCode(l, 'confidence', 'low')).toBe(dict[l]['confidence.low']);
      expect(describeCode(l, 'source', 'rec')).toBe(dict[l]['source.rec']);
    }
  });

  it('E114 an unknown code is shown as the code itself, in every language and kind, and the arguments are never added (no raw args, no markup)', () => {
    const hostile = ['<img src=x onerror=alert(1)>', '</script>', 'javascript:alert(1)'];
    for (const l of LANG_LIST) {
      for (const kind of ['code', 'msg', 'rule', 'step', 'status', 'severity', 'confidence', 'source'] as const) {
        expect(describeCode(l, kind, 'weird.future.code', hostile)).toBe('weird.future.code');
        expect(describeCode(l, kind, 'constructor')).toBe('constructor');
        expect(describeCode(l, kind, '__proto__')).toBe('__proto__');
        expect(describeCode(l, kind, 'toString', ['x'])).toBe('toString');
      }
      expect(describeCode(l, 'code', '<b>x</b>')).toBe('<b>x</b>'); // a hostile CODE is just text too (React escapes it)
    }
  });

  it('E114 arguments are put in as plain text: markup, braces, `$&`, regex characters and numbers come out exactly as given', () => {
    const t = dict.en['msg.rule.noJson204']!;
    const out = describeCode('en', 'msg', 'rule.noJson204', ['<b>x</b>', '$& $1 $$ {0} {1} \\1']);
    expect(out).toBe(t.replace(/\{0\}/g, () => '<b>x</b>').replace(/\{1\}/g, () => '$& $1 $$ {0} {1} \\1'));
    expect(out).toContain('<b>x</b>');
  });

  it('E114 `format`: one pass (an argument is never scanned again), `$` is not special, numbers work, a missing argument leaves the placeholder, no placeholder = text unchanged', () => {
    expect(format('{0} and {1}', ['{1}', 'B'])).toBe('{1} and B');
    expect(format('{0}', ['$&'])).toBe('$&');
    expect(format('{0}{0}', ['$1'])).toBe('$1$1');
    expect(format('a {0} b {1}', [1, 2.5])).toBe('a 1 b 2.5');
    expect(format('x {2}', ['a'])).toBe('x {2}');
    expect(format('plain', ['a'])).toBe('plain');
    expect(format('{0}')).toBe('{0}');
    expect(format('{x} {} { 0 }', ['a'])).toBe('{x} {} { 0 }');
    expect(format('{0}', ['‮abc​'])).toBe('‮abc​'); // RTL / zero width kept as they are (the CSS handles the layout)
  });
});

describe('E114 language choice', () => {
  it('E114 pickLang: a stored choice wins when it is one of id/en/es', () => {
    expect(pickLang({ stored: 'es', navigator: ['id-ID'] })).toBe('es');
    expect(pickLang({ stored: 'en', navigator: ['id-ID'] })).toBe('en');
    expect(pickLang({ stored: 'id', navigator: ['en-US'] })).toBe('id');
  });

  it('E114 pickLang: a stored value that is not a language (junk, other case, long string, prototype name) is ignored', () => {
    for (const bad of ['xx', 'EN', 'en-US', '', ' id', 'constructor', '__proto__', 'x'.repeat(1000), '<script>']) expect(pickLang({ stored: bad, navigator: ['es-MX'] }), JSON.stringify(bad)).toBe('es');
  });

  it('Q4 pickLang: with no stored choice the first browser language we have wins (case and region do not matter); anything else is English', () => {
    expect(pickLang({ stored: null, navigator: ['id-ID', 'en'] })).toBe('id');
    expect(pickLang({ stored: null, navigator: ['id'] })).toBe('id');
    expect(pickLang({ stored: null, navigator: ['ES-mx'] })).toBe('es');
    expect(pickLang({ stored: null, navigator: ['en-GB'] })).toBe('en');
    expect(pickLang({ stored: null, navigator: ['fr-FR', 'es-ES', 'en'] })).toBe('es'); // the first one WE have
    expect(pickLang({ stored: null, navigator: ['fr-FR', 'de'] })).toBe('en');
    expect(pickLang({ stored: null, navigator: [] })).toBe('en');
    expect(pickLang({ stored: null, navigator: ['', 'ind'] })).toBe('en'); // `ind` is not `id`
  });

  it('E114 saveLang / loadLang round-trip through the storage they are given', () => {
    const s = new FakeStorage();
    expect(loadLang(s, ['fr'])).toBe('en');
    saveLang(s, 'es');
    expect(loadLang(s, ['id-ID'])).toBe('es');
    saveLang(s, 'id');
    expect(loadLang(s, ['en'])).toBe('id');
  });

  it('E114 a storage that throws (blocked, private mode) never breaks the page: load falls back to the browser language, save does nothing', () => {
    const s = new FakeStorage();
    s.throwOn = { get: true, set: true, remove: true };
    expect(() => saveLang(s, 'es')).not.toThrow();
    expect(loadLang(s, ['id-ID'])).toBe('id');
    expect(loadLang(s, [])).toBe('en');
  });

  it('E114 a tampered stored language is ignored by loadLang', () => {
    const s = new FakeStorage();
    saveLang(s, 'es');
    const key = s.sets[0]![0];
    for (const v of ['javascript:alert(1)', 'ES', '{"lang":"es"}']) {
      s.setItem(key, v);
      expect(loadLang(s, ['id-ID']), v).toBe('id');
    }
  });

  it('rule 4 the language choice goes to its own storage key and never holds anything else (no token in it)', () => {
    const s = new FakeStorage();
    saveLang(s, 'es');
    expect(s.values()).toEqual(['es']);
  });
});
