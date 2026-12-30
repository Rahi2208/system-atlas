import en from './en.json';
import es from './es.json';
import id from './id.json';

export const LANGS = ['id', 'en', 'es'] as const;
export type Lang = (typeof LANGS)[number];
export type DescribeKind = 'code' | 'msg' | 'rule' | 'step' | 'status' | 'severity' | 'confidence' | 'source';

/** the flat dictionaries (`id.json`, `en.json`, `es.json`): key -> text with `{0}` `{1}` placeholders */
export const dictionaries: Record<Lang, Record<string, string>> = { id, en, es };

const LANG_KEY = 'atlas.lang';

/** `{0}` `{1}` replaced in ONE pass (an argument is never scanned again, `$&` is not special); a missing argument leaves the placeholder */
export function format(template: string, args: readonly (string | number)[] = []): string {
  if (args.length === 0) return template;
  return template.replace(/\{(\d+)\}/g, (whole, n: string) => {
    const v = args[Number(n)];
    return v === undefined ? whole : String(v);
  });
}

/** the text of `key` in `lang`, or null when there is none (no fallback to another language here) */
export function translate(lang: Lang, key: string, args: readonly (string | number)[] = []): string | null {
  const d = dictionaries[lang];
  if (!Object.hasOwn(d, key)) return null;
  const t = d[key];
  return typeof t === 'string' ? format(t, args) : null;
}

/** `kind` + `code` -> key `<kind>.<code>`; a code with no text in `lang` is shown as the code itself (E114), never the args as markup */
export function describe(lang: Lang, kind: DescribeKind, code: string, args: readonly (string | number)[] = []): string {
  return translate(lang, `${kind}.${code}`, args) ?? code;
}

/** UI text by key; a count of 1 uses `<key>.one` when there is one; a key with no text shows as the key itself (never the args as markup) */
export function t(lang: Lang, key: string, args: readonly (string | number)[] = []): string {
  const one = args[0] === 1 ? translate(lang, `${key}.one`, args) : null;
  return one ?? translate(lang, key, args) ?? key;
}

/**
 * One `heldBecause` entry of a fix attempt as text. The code is the part before the FIRST `:`; everything after it (colons included) is the
 * single argument. An unknown code, or a name that only exists on `Object.prototype`, is shown as the entry itself. The argument is put in
 * ONCE (never scanned again), and it stays plain text: the caller renders it through `Safe`.
 */
export function describeHeld(lang: Lang, entry: string): string {
  const at = entry.indexOf(':');
  const code = at < 0 ? entry : entry.slice(0, at);
  const args = at < 0 ? [] : [entry.slice(at + 1)];
  return translate(lang, `held.${code}`, args) ?? entry;
}

const isLang = (v: unknown): v is Lang => typeof v === 'string' && (LANGS as readonly string[]).includes(v);

/** the stored choice when it is one of `LANGS`, else the first of the browser's languages we have (`id`, `en`, `es`), else English */
export function pickLang(o: { stored: string | null; navigator: readonly string[] }): Lang {
  if (isLang(o.stored)) return o.stored;
  for (const n of o.navigator) {
    const base = n.toLowerCase().split('-')[0] ?? '';
    if (isLang(base)) return base;
  }
  return 'en';
}
export function loadLang(storage: Storage, navigatorLanguages: readonly string[]): Lang {
  let stored: string | null;
  try {
    stored = storage.getItem(LANG_KEY);
  } catch {
    stored = null;
  }
  return pickLang({ stored, navigator: navigatorLanguages });
}
export function saveLang(storage: Storage, lang: Lang): void {
  try {
    storage.setItem(LANG_KEY, lang);
  } catch {
    /* a blocked storage: the choice only lasts for this page */
  }
}
