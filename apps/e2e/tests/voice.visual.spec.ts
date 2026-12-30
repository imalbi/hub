import { dockOf } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

test('voice choices state matches the 4K ink baseline', async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  try {
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: "metti su d'autobank", delay: 50 } });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const bar = dock.locator('[data-voice-bar]');
    await expect(bar.getByRole('status')).toHaveText('Aspetto la tua scelta');
    await expect(bar.getByRole('button', { name: "Apri l'Assistente", exact: true })).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(dock.locator('.desk-dock')).toHaveScreenshot('voice-choices-4k.png', {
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
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const bar = dock.locator('[data-voice-bar]');
    await expect(bar.getByText('Turno interrotto')).toBeVisible();
    await expect(bar.getByRole('alert')).toHaveText('Non ho riconosciuto una richiesta. Riprova o scrivila.');
    await page.mouse.move(0, 0);
    await expect(dock.locator('.desk-dock')).toHaveScreenshot('voice-error-4k.png', {
      animations: 'disabled',
    });
  } finally {
    await voiceEnabled(pc, false);
  }
});
