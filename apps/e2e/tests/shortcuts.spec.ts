import type { Page } from '@playwright/test';

import { expect, test } from './fixtures.ts';

const sheet = (page: Page) => page.getByRole('dialog', { name: 'Scorciatoie da tastiera' });

/** The Italian layout types "?" with Shift on the key a US keyboard calls Minus; Playwright only knows the US one. */
const italianQuestionMark = (page: Page) =>
  page.evaluate(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: '?', code: 'Minus', shiftKey: true, bubbles: true, cancelable: true }),
    );
  });

async function open(page: Page, path = '/desk') {
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
}

test('the digits do not change zone while a dialog is open', async ({ page }) => {
  await open(page);
  await page.keyboard.press('n');
  const card = page.getByRole('dialog');
  await expect(card).toBeVisible();
  // The card's field takes the focus: leave it, or the digit would only be typing.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('2');
  await page.waitForTimeout(300);
  expect(new URL(page.url()).pathname).toBe('/desk');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await page.keyboard.press('2');
  await expect(page).not.toHaveURL(/\/desk\/?$/);
});

test('"?" shows the live shortcuts from the Italian layout, and Escape closes the sheet', async ({ page }) => {
  await open(page);
  await italianQuestionMark(page);
  await expect(sheet(page)).toBeVisible();
  await expect(sheet(page).getByRole('heading', { name: 'Ovunque' })).toBeVisible();
  await expect(sheet(page).getByRole('listitem').filter({ hasText: 'Nuovo post-it' })).toContainText('N');
  await expect(sheet(page).getByRole('listitem').filter({ hasText: 'Panoramica' })).toContainText('1');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
});

test('"?" is only text while typing in a field', async ({ page }) => {
  await open(page);
  await page.keyboard.press('n');
  const field = page.getByRole('dialog').getByRole('textbox').first();
  await field.focus();
  await field.press('Shift+?');
  await italianQuestionMark(page);
  await expect(sheet(page)).toHaveCount(0);
});

test('the sheet opens from the command palette too', async ({ page }) => {
  await open(page);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('scorciatoie');
  await page.getByRole('option', { name: /Scorciatoie da tastiera/ }).click();
  await expect(sheet(page)).toBeVisible();
});

test('V then a letter goes to a zone, shown beside its digit', async ({ page }) => {
  await open(page);
  await italianQuestionMark(page);
  await expect(sheet(page).getByRole('listitem').filter({ hasText: 'Sistema' })).toContainText('VS');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await page.keyboard.press('v');
  await page.keyboard.press('s');
  await expect(page).toHaveURL(/\/desk\/system$/);
});
