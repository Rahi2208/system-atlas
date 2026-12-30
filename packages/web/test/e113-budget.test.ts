import { describe, expect, it } from 'vitest';
import { browserRenderBudgetMs, e113BudgetMs } from './e2e/e113-budget.ts';

describe('E113 render budget', () => {
  it('uses 300 ms on Linux in local and CI runs', () => {
    expect(e113BudgetMs('linux', {})).toBe(300);
    expect(e113BudgetMs('linux', { CI: 'true' })).toBe(300);
  });

  it('uses 300 ms on Windows CI and 200 ms on macOS and local Windows', () => {
    expect(e113BudgetMs('win32', { CI: 'true' })).toBe(300);
    expect(e113BudgetMs('darwin', { CI: 'true' })).toBe(200);
    expect(e113BudgetMs('darwin', {})).toBe(200);
    for (const ci of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      expect(e113BudgetMs('win32', ci === undefined ? {} : { CI: ci }), JSON.stringify(ci)).toBe(200);
    }
  });
});

describe('C7 and C10 render budget', () => {
  it('keeps Linux at 200 ms and Windows CI at 300 ms', () => {
    expect(browserRenderBudgetMs('linux', {})).toBe(200);
    expect(browserRenderBudgetMs('linux', { CI: 'true' })).toBe(200);
    expect(browserRenderBudgetMs('win32', { CI: 'true' })).toBe(300);
  });
});
