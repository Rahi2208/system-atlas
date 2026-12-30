import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { applyResponse, fixesResponse } from '../fix-helpers.ts';
import { deferred } from '../helpers.ts';
import { openResultTab } from './helpers.ts';
import { nodeByTitle, rig, session, until, waitReady } from './maphelpers.ts';

const R = rig();

function seed(): void {
  const fake = R.fake();
  fake.replies['GET /api/session'] = { status: 200, body: session({ trust: { granted: true } }) };
  fake.replies['GET /api/fixes'] = { status: 200, body: fixesResponse() };
  fake.replies['POST /api/apply'] = { status: 200, body: applyResponse() };
}

async function openDialog(page: Page): Promise<void> {
  await openResultTab(page, 'changes');
  await page.getByTestId('fix-apply').click();
  await until(() => isFocused(page, 'apply-cancel'), 'Cancel has initial focus');
}

function isFocused(page: Page, testId: string): Promise<boolean> {
  return page.getByTestId(testId).evaluate((el) => el === document.activeElement);
}

async function clickBackdrop(page: Page): Promise<void> {
  // The overlay has 12 px of padding, keeping this point outside the dialog.
  await page.locator('.overlay').click({ position: { x: 4, y: 4 } });
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
}

describe('u09 Apply dialog keyboard and focus regressions', () => {
  it('Escape closes after a backdrop click, returns focus to the opener, and sends no Apply', async () => {
    seed();
    const { page, context } = await R.open();
    try {
      await openDialog(page);
      await clickBackdrop(page);
      await page.keyboard.press('Escape');
      await page.getByTestId('apply-dialog').waitFor({ state: 'detached' });
      expect(await isFocused(page, 'fix-apply')).toBe(true);
      expect(R.fake().count('POST', '/api/apply')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('Shift+Tab and Tab from body focus the last and first dialog controls respectively', async () => {
    seed();
    const { page, context } = await R.open();
    try {
      await openDialog(page);
      await clickBackdrop(page);
      await page.keyboard.press('Shift+Tab');
      expect(await isFocused(page, 'apply-confirm')).toBe(true);

      await clickBackdrop(page);
      await page.keyboard.press('Tab');
      expect(await isFocused(page, 'apply-diff')).toBe(true);
      expect(R.fake().count('POST', '/api/apply')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('Escape targeted at a selected map node closes the dialog and keeps the selection until the next Escape', async () => {
    seed();
    const { page, context } = await R.open();
    try {
      await waitReady(page);
      const node = nodeByTitle(page, 'deleteMessage()');
      await node.click();
      await until(async () => (await node.getAttribute('data-selected')) === 'true', 'map node selected');
      await openDialog(page);

      // Target the node directly so the event would reach the map handler if capture failed.
      // Focusing the node normally would trigger the dialog's focus trap.
      await node.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      await page.getByTestId('apply-dialog').waitFor({ state: 'detached' });
      expect(await node.getAttribute('data-selected')).toBe('true');
      expect(await isFocused(page, 'fix-apply')).toBe(true);

      await node.press('Escape');
      await until(async () => (await node.getAttribute('data-selected')) === 'false', 'map handles Escape after the dialog closes');
      expect(R.fake().count('POST', '/api/apply')).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('a click on non-focusable page text keeps focus on body while Apply is pending, then the opener regains focus', async () => {
    seed();
    const pending = deferred<void>();
    const fake = R.fake();
    fake.handlers.set('POST /api/apply', async () => {
      await pending.promise;
      return { status: 200, body: applyResponse() };
    });
    const { page, context } = await R.open();
    try {
      await openDialog(page);
      await page.getByTestId('apply-confirm').click();
      await until(() => fake.count('POST', '/api/apply') === 1, 'Apply request is pending');
      await page.keyboard.press('Escape');
      await page.getByTestId('apply-dialog').waitFor({ state: 'detached' });
      expect(await page.getByTestId('fix-apply').isDisabled()).toBe(true);
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);

      await page.locator('header .word').click();
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
      pending.resolve();
      await page.getByTestId('apply-result').waitFor();
      await until(() => isFocused(page, 'fix-apply'), 'the enabled opener regains focus');
      expect(fake.count('POST', '/api/apply')).toBe(1);
    } finally {
      pending.resolve();
      await context.close();
    }
  });
});
