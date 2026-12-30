import { parseJestFormat } from './parse-jest.ts';
import type { ParseResult, StatusWords } from './parse-jest.ts';

// Vitest's json reporter writes the Jest-compatible shape (checked on Vitest 5.1.1). Its status words:
const VITEST_WORDS: StatusWords = {
  test: {
    passed: 'passed',
    failed: 'failed',
    skipped: 'skipped',
    pending: 'skipped',
    disabled: 'skipped',
    todo: 'todo',
  },
  file: { passed: 'passed', failed: 'failed', skipped: 'skipped', pending: 'skipped', disabled: 'skipped', todo: 'skipped' },
};

export function parseVitest(text: string, copyDir: string): ParseResult {
  return parseJestFormat(text, copyDir, VITEST_WORDS);
}
