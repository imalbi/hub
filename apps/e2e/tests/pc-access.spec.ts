import { expect, test } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { dockOf } from './dock.ts';
import { voiceEnabled } from './voice.ts';

// Needs the fake secondary node: run with HUB_E2E_NODE=1.
test.skip(process.env.HUB_E2E_NODE !== '1', 'needs HUB_E2E_NODE=1');
// Non-loopback host (`PHONE_URL`): a paired owner desk, like the Super+H window on the server's Desk.
test.use({ baseURL: PHONE_URL, storageState: { cookies: [], origins: [] } });

test('a paired desk reaches the PC microphone only after "Può usare il PC" is switched on', async ({ page, pc }) => {
  test.setTimeout(120_000);
  const deviceName = 'Super H desk e2e';
  try {
    // Enabling restarts the fake pair (assistant on the server, voice on the PC): wait until the PC is linked again.
    await voiceEnabled(pc, true);
    await expect
      .poll(
        async () => {
          try {
            const state = (await (await pc.get('/trpc/nodes.state')).json()).result?.data;
            return state?.peers?.some((peer: { online: boolean }) => peer.online);
          } catch {
            return false;
          }
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    // The server's assistant asks the PC's model; the fake PC answers with a fixed reply.
    await pc.post(`${SERVER_URL}/__fake/node`, { data: { localLlm: true, localLlmReply: 'Fatto dal PC.' } });
    await expect
      .poll(async () => (await (await pc.get('/trpc/nodes.state')).text()).includes('local-llm'), { timeout: 20_000 })
      .toBe(true);
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: 'che ore sono', delay: 50 } });
    const response = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    const { code } = (await response.json()).result.data;

    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();
    await expect(page.getByRole('navigation', { name: 'Zone' })).toBeVisible();

    // Without the permission the dock has no microphone.
    await expect(dockOf(page).getByRole('button', { name: 'Assistente', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Parla a Hub' })).toHaveCount(0);

    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Dispositivi' }).click();
    const phones = page.getByRole('region', { name: 'Telefoni e tablet' });
    const access = phones.getByRole('switch', { name: /Può usare il PC/ });
    await expect(phones.getByText('Microfono e moduli del PC')).toBeVisible();
    await expect(access).not.toBeChecked();
    await access.click();
    await expect(access).toBeChecked();

    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Panoramica' }).click();
    await page.getByRole('button', { name: 'Parla a Hub' }).click();
    const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    // The PC captured and understood the turn, and the server's assistant answered it (the answer opens the panel).
    await expect(dialog.getByRole('button', { name: 'Ho capito: che ore sono' })).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByRole('button', { name: "Apri l'Assistente" })).toBeVisible({ timeout: 20_000 });

    // Switching the permission off removes the microphone again, with no reload.
    await dialog.getByRole('button', { name: 'Chiudi e interrompi' }).click();
    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Dispositivi' }).click();
    await phones.getByRole('switch', { name: /Può usare il PC/ }).click();
    await expect(phones.getByRole('switch', { name: /Può usare il PC/ })).not.toBeChecked();
    await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Panoramica' }).click();
    await expect(page.getByRole('button', { name: 'Parla a Hub' })).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/node`, { data: { reset: true } });
    await voiceEnabled(pc, false);
  }
});
