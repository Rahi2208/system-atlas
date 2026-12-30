/* eslint-disable @typescript-eslint/no-explicit-any */
// A-M4.3b-10: the contrast helper itself must work (it silently returned undefined before). Known colours, known ratios; a throwing path for non-numbers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contrastOf, launchBrowser } from './helpers.ts';

let browser: any;
beforeAll(async () => {
  browser = await launchBrowser();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

describe('contrast helper (A-M4.3b-10)', () => {
  it('happy-path: black on white is 21, #777 on white is about 4.48, translucent and named colours resolve, never undefined', async () => {
    const page = await browser.newPage();
    await page.setContent(
      '<body style="margin:0;background:#fff"><p id=a style="color:#000">a</p><p id=b style="color:#777">b</p><div style="background:#000"><p id=c style="color:rgba(255,255,255,0.5)">c</p></div><p id=d style="color:white;background:rebeccapurple">d</p><p id=e style="color:oklch(0.2 0 0);background:white">e</p></body>',
    );
    expect(await contrastOf(page.locator('#a'))).toBeCloseTo(21, 1);
    expect(await contrastOf(page.locator('#b'))).toBeCloseTo(4.48, 1);
    const c = await contrastOf(page.locator('#c'));
    expect(c).toBeGreaterThan(5);
    expect(c).toBeLessThan(10);
    expect(await contrastOf(page.locator('#d'))).toBeGreaterThan(7);
    expect(await contrastOf(page.locator('#e'))).toBeGreaterThan(10);
    await page.close();
  });

  it('mutant guard: a clearly low ratio is reported as low (so "< 4.5" tests can fail), and #767676 (4.54) is above 4.5', async () => {
    const page = await browser.newPage();
    await page.setContent('<body style="background:#fff"><p id=a style="color:#aaa">a</p><p id=b style="color:#767676">b</p></body>');
    expect(await contrastOf(page.locator('#a'))).toBeLessThan(2.5);
    expect(await contrastOf(page.locator('#b'))).toBeGreaterThanOrEqual(4.5);
    await page.close();
  });

  it('contrastOf throws (does not return) when the evaluated function gives a non-number', async () => {
    const fake = { evaluate: async () => undefined };
    await expect(contrastOf(fake, 'fake')).rejects.toThrow(/not a real ratio/);
    await expect(contrastOf({ evaluate: async () => NaN }, 'nan')).rejects.toThrow(/not a real ratio/);
  });
});
