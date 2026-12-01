import { dockOf, paletteField } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

test.beforeEach(async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeVisible();
});
test.afterEach(async ({ pc }) => {
  await voiceEnabled(pc, false);
});

test('button runs one complete voice turn and keeps the editable transcript', async ({ page }) => {
  await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Ti ascolto…');
  await expect(dialog.getByRole('status')).toHaveText('Trascrizione in corso…');
  await expect(dialog.getByRole('status')).toHaveText('Risposta vocale in corso…');
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(dialog.getByRole('textbox', { name: 'Richiesta modificabile' })).toHaveValue('abbassa il volume');
  await expect(dialog.getByRole('button', { name: 'Invia richiesta' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeFocused();
});

test('shortcut cancels, mute blocks submission, and focus and repeat guards prevent activation', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', ctrlKey: true, shiftKey: true, repeat: true })),
  );
  await expect(page.getByRole('dialog', { name: 'Parla a Hub' })).not.toBeVisible();
  await page.keyboard.press('Control+Shift+Space');
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Ti ascolto…');
  await dialog.getByRole('button', { name: 'Interrompi', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await dialog.getByRole('button', { name: 'Silenzia voce' }).click();
  await expect(dialog.getByRole('button', { name: 'Silenzia voce' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('textbox').fill('test');
  await expect(dialog.getByRole('button', { name: 'Invia richiesta' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Inizia ascolto' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await page.keyboard.press('Control+k');
  const field = paletteField(dockOf(page));
  await field.focus();
  await page.keyboard.press('Control+Shift+Space');
  await expect(dialog).not.toBeVisible();
  await expect(field).toBeVisible();
});

test('missing runtime has a sanitized error and text requires explicit submit', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { missing: true } });
  await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('alert')).toContainText('Audio non disponibile');
  const text = dialog.getByRole('textbox', { name: 'Richiesta modificabile' });
  await text.fill('abbassa il volume');
  expect((await (await pc.get('/trpc/voice.state')).json()).result.data.answer).toBeNull();
  await dialog.getByRole('button', { name: 'Invia richiesta' }).click();
  await expect.poll(async () => (await (await pc.get('/trpc/voice.state')).json()).result.data.answer).not.toBeNull();
  await expect(text).toHaveValue('abbassa il volume');
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { missing: false } });
  await dialog.getByRole('button', { name: 'Inizia ascolto' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare', { timeout: 15000 });
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});

test('paired Deck at 375x812 has no microphone trigger or voice shortcut', async ({ browser }) => {
  const context = await browser.newContext({ storageState: DECK_STATE, viewport: { width: 375, height: 812 } });
  try {
    const page = await context.newPage();
    await page.goto(`${PHONE_URL}/deck`);
    await expect(page.getByRole('navigation', { name: 'Pagine' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Parla a Hub', exact: true })).toHaveCount(0);
    await page.keyboard.press('Control+Shift+Space');
    await expect(page.getByRole('dialog', { name: 'Parla a Hub' })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
