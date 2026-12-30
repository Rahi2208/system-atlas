import { isAbsolute, relative, sep } from 'node:path';

// Both Jest (--json) and Vitest (--reporter=json) write the same "Jest-compatible" report:
//   { testResults: [ { name, status, message, assertionResults: [ { ancestorTitles, fullName, title,
//     status, duration, failureMessages } ] } ] }
// This file holds the strict check and the conversion; parse-vitest.ts only says which status words
// Vitest uses. Anything that does not fit (not JSON, wrong shape, unknown status) is `ok: false`:
// the caller turns that into run.reportMissing and lists no tests (E30). Never a throw.

export type ParsedTestStatus = 'passed' | 'failed' | 'skipped' | 'todo';
export type ParsedFileStatus = 'passed' | 'failed' | 'skipped' | 'error';

export interface ParsedTest {
  file: string; // relative posix to the copy
  ancestors: string[];
  title: string;
  fullName: string;
  status: ParsedTestStatus;
  durationMs: number;
  message?: string; // failure messages joined, NOT redacted yet
}

export interface ParsedFile {
  file: string;
  status: ParsedFileStatus;
  message?: string; // NOT redacted yet
}

export type ParseResult = { ok: true; files: ParsedFile[]; tests: ParsedTest[] } | { ok: false; why: string };

export interface StatusWords {
  test: Record<string, ParsedTestStatus>;
  file: Record<string, 'passed' | 'failed' | 'skipped'>;
}

const JEST_WORDS: StatusWords = {
  test: {
    passed: 'passed',
    failed: 'failed',
    pending: 'skipped',
    skipped: 'skipped',
    disabled: 'skipped',
    todo: 'todo',
  },
  file: { passed: 'passed', failed: 'failed', pending: 'skipped', skipped: 'skipped', disabled: 'skipped', todo: 'skipped' },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

// status words come from a file the tested project can write: "constructor" must not match through the prototype
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function relToCopy(copyDir: string, name: string): string {
  if (!isAbsolute(name)) return name.split(sep).join('/').replace(/\\/g, '/');
  const r = relative(copyDir, name);
  if (r === '' || r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return name; // outside the copy: the redactor deals with it
  return r.split(sep).join('/');
}

export function parseJestFormat(text: string, copyDir: string, words: StatusWords = JEST_WORDS): ParseResult {
  if (text.trim() === '') return { ok: false, why: 'empty' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, why: 'notJson' };
  }
  if (!isObj(json) || !Array.isArray(json['testResults'])) return { ok: false, why: 'shape' };
  const files: ParsedFile[] = [];
  const tests: ParsedTest[] = [];
  for (const entry of json['testResults'] as unknown[]) {
    if (!isObj(entry) || !isStr(entry['name']) || !isStr(entry['status']) || !Array.isArray(entry['assertionResults'])) {
      return { ok: false, why: 'shape' };
    }
    const file = relToCopy(copyDir, entry['name']);
    const message = isStr(entry['message']) ? entry['message'] : '';
    const assertions = entry['assertionResults'] as unknown[];
    const fileWord = own(words.file, entry['status']);
    if (fileWord === undefined) return { ok: false, why: 'shape' };
    // failed with no test results = the file itself broke (import error, syntax error): status 'error'
    const status: ParsedFileStatus = fileWord === 'failed' && assertions.length === 0 ? 'error' : fileWord;
    files.push(message !== '' && status !== 'passed' ? { file, status, message } : { file, status });
    for (const a of assertions) {
      if (!isObj(a) || !isStr(a['title']) || !isStr(a['fullName']) || !isStr(a['status'])) return { ok: false, why: 'shape' };
      const anc = a['ancestorTitles'];
      if (!Array.isArray(anc) || !anc.every(isStr)) return { ok: false, why: 'shape' };
      const fm = a['failureMessages'];
      if (!Array.isArray(fm) || !fm.every(isStr)) return { ok: false, why: 'shape' };
      const word = own(words.test, a['status']);
      if (word === undefined) return { ok: false, why: 'shape' };
      const d = a['duration'];
      if (d !== undefined && d !== null && typeof d !== 'number') return { ok: false, why: 'shape' };
      const durationMs = typeof d === 'number' && Number.isFinite(d) && d >= 0 ? d : 0;
      const t: ParsedTest = { file, ancestors: anc as string[], title: a['title'], fullName: a['fullName'], status: word, durationMs };
      if ((fm as string[]).length > 0) t.message = (fm as string[]).join('\n');
      tests.push(t);
    }
  }
  return { ok: true, files, tests };
}

export function parseJest(text: string, copyDir: string): ParseResult {
  return parseJestFormat(text, copyDir);
}
