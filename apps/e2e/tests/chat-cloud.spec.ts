import { expect, test } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { addProposal } from './proposal.ts';

test('B5: an answer from the cloud model carries the "Modello cloud" note on /chat and in the desk panel', async ({
  browser,
  page: deskPage,
  pc,
}) => {
  const deviceName = `iPhone Cloud ${Date.now()}`;
  const context = await browser.newContext({ baseURL: PHONE_URL, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true, cloud: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;
    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();
    await page.getByPlaceholder('Chiedi a Hub').fill('ricordami di chiamare il dentista');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByText('Modello cloud')).toBeVisible();
    await addProposal(page, 'Aggiungi post-it', 'Chiamare il dentista');

    await deskPage.setViewportSize({ width: 3840, height: 2160 });
    await deskPage.goto('/desk');
    await deskPage.getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = deskPage.getByRole('complementary', { name: 'Assistente' });
    await panel.getByPlaceholder('Chiedi a Hub').fill('ricordami di chiamare il dentista');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await expect(panel.getByText('Modello cloud')).toBeVisible();
    await addProposal(panel, 'Aggiungi post-it', 'Chiamare il dentista');
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false, cloud: false } }).catch(() => {});
    await context.close();
  }
});
