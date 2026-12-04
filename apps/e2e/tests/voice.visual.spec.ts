import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

test('voice choices state matches the 4K ink baseline', async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  try {
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: "metti su d'autobank", delay: 50 } });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    await expect(dialog.getByRole('status')).toHaveText('Aspetto la tua scelta');
    await expect(dialog.getByRole('button', { name: 'Decesso Driver.b', exact: true })).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(dialog.locator('[data-modal-panel]')).toHaveScreenshot('voice-choices-4k.png', {
      animations: 'disabled',
    });
  } finally {
    await voiceEnabled(pc, false);
  }
});

test('voice speech error state matches the 4K ink baseline', async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  try {
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { silence: true, delay: 50 } });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    await expect(dialog.getByRole('status')).toHaveText('Turno interrotto');
    await expect(dialog.getByRole('alert')).toHaveText('Non ho riconosciuto una richiesta. Riprova o scrivila.');
    await page.mouse.move(0, 0);
    await expect(dialog.locator('[data-modal-panel]')).toHaveScreenshot('voice-error-4k.png', {
      animations: 'disabled',
    });
  } finally {
    await voiceEnabled(pc, false);
  }
});
