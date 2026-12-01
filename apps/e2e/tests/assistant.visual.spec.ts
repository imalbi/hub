import { test, expect } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { dockOf } from './dock.ts';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk');
  await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
});

test('the assistant clarification matches the baseline', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = dockOf(page);
    await palette.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('prepara la scrivania');
    await palette.getByRole('option', { name: 'Chiedi a Hub: «prepara la scrivania»' }).click();
    await expect(palette.getByRole('textbox', { name: 'Risposta' })).toBeFocused();
    await page.mouse.move(0, 0);
    await expect(palette.locator('form')).toHaveScreenshot('palette-assistant-clarification.png', {
      animations: 'disabled',
    });
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});
