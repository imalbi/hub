import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

test('voice error and editable fallback match the 4K baseline', async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  try {
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { missing: true } });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    await expect(dialog.getByRole('alert')).toContainText('Audio non disponibile');
    await dialog.getByRole('textbox').fill('Abbassa il volume');
    await page.mouse.move(0, 0);
    await expect(dialog.locator('[data-modal-panel]')).toHaveScreenshot('voice-fallback-4k.png', {
      animations: 'disabled',
    });
  } finally {
    await voiceEnabled(pc, false);
  }
});
