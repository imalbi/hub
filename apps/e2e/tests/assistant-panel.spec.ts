import { dockOf, paletteField, settled } from './dock.ts';
import { expect, test, type APIRequestContext } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function readSystemCalls(pc: APIRequestContext): Promise<unknown[]> {
  const res = await pc.get(`${SERVER_URL}/__fake/system`);
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  return isRecord(body) && Array.isArray(body.calls) ? body.calls : [];
}

test('A5: desk Assistente panel shares /chat conversation across pages and continues palette/voice turns', async ({
  browser,
  page,
  pc,
}) => {
  test.slow();
  const deviceName = `iPhone Panel ${Date.now()}`;
  const phoneContext = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const phonePage = await phoneContext.newPage();

  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    // 1. Pair phone browser on /chat as owner-desk and send turn 1.
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await phonePage.goto('/chat');
    await phonePage.getByLabel('Codice').fill(code);
    await phonePage.getByLabel('Nome del dispositivo').fill(deviceName);
    await phonePage.getByRole('button', { name: 'Abbina' }).click();
    await expect(phonePage.getByPlaceholder('Chiedi a Hub')).toBeVisible();

    await phonePage.getByPlaceholder('Chiedi a Hub').fill('segna compra il latte');
    await phonePage.getByRole('button', { name: 'Invia' }).click();
    await expect(phonePage.getByText('Post-it aggiunto per oggi: "compra il latte".')).toBeVisible();

    // 2. Open /desk at 4K: Assistente chip opens 560px glass panel with phone turn 1, dock shifts left, page stays mounted.
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();

    const dock = dockOf(page);
    const chip = dock.getByRole('button', { name: 'Assistente', exact: true });
    await expect(chip).toBeVisible();
    await chip.click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    const panelTabs = panel.getByRole('tablist', { name: 'Assistente' });
    await expect(panelTabs).toBeVisible();
    await expect(panelTabs.getByRole('tab', { name: 'Chat' })).toBeVisible();
    await expect(panelTabs.getByRole('tab', { name: /Inbox/ })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Nuova conversazione', exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Chiudi', exact: true })).toBeVisible();
    await expect(panel.getByText('Post-it aggiunto per oggi: "compra il latte".')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
    await expect(panel.getByPlaceholder('Chiedi a Hub')).toBeFocused();

    await settled(page);
    const panelBox4k = (await panel.boundingBox())!;
    const dockBox4k = (await dock.boundingBox())!;
    const dockPill4k = (await dock.locator('> div').boundingBox())!;
    expect(Math.round(panelBox4k.width)).toBe(560);
    expect(dockBox4k.x + dockBox4k.width).toBeLessThan(panelBox4k.x);
    expect(dockPill4k.x + dockPill4k.width).toBeLessThan(panelBox4k.x);

    // 3. Escape closes panel and returns focus to Assistente chip.
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();

    // 4. Open from a second desk page (/desk/media), verify 420px width at 1440, and continue conversation.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/desk/media');
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();
    await chip.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Post-it aggiunto per oggi: "compra il latte".')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();

    await settled(page);
    const panelBox1440 = (await panel.boundingBox())!;
    const dockBox1440 = (await dock.boundingBox())!;
    expect(Math.round(panelBox1440.width)).toBe(420);
    expect(dockBox1440.x + dockBox1440.width).toBeLessThan(panelBox1440.x);

    await panel.getByPlaceholder('Chiedi a Hub').fill('segna quanto ho chiesto prima');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await expect(panel.getByText('Post-it aggiunto per oggi: "Prima: segna compra il latte".')).toBeVisible();

    // Regression: Escape on /desk/media closes the panel rather than folding the default-expanded Media dock.
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();
    await chip.click();
    await expect(panel).toBeVisible();

    await phonePage.reload();
    await expect(phonePage.getByText('Post-it aggiunto per oggi: "Prima: segna compra il latte".')).toBeVisible();

    // 5. Inline danger confirmation inside panel (no duplicate modal).
    const beforeCalls = (await readSystemCalls(pc)).length;
    await panel.getByPlaceholder('Chiedi a Hub').fill('spegni il pc');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await expect(panel.getByRole('button', { name: 'Tieni premuto per confermare' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Richiesta di conferma' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(panel.getByText('Annullato', { exact: true }).first()).toBeVisible();
    expect((await readSystemCalls(pc)).slice(beforeCalls)).toEqual([]);

    // 6. Close panel, ask in Command Palette, then click "Apri l'Assistente" to view it in the same thread.
    await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await expect(panel).toHaveCount(0);

    await page.keyboard.press('Control+k');
    const field = paletteField(dock);
    await field.fill('segna prendi il pane');
    await dock.getByRole('option', { name: 'Chiedi a Hub: «segna prendi il pane»' }).click();
    await expect(dock.getByText('Post-it aggiunto per oggi: "prendi il pane".')).toBeVisible();
    await dock.getByRole('button', { name: "Apri l'Assistente", exact: true }).click();

    await expect(field).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Post-it aggiunto per oggi: "prendi il pane".')).toBeVisible();

    // 7. Voice turn lands in the same conversation and offers "Apri l'Assistente".
    await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await voiceEnabled(pc, true);
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: 'segna chiama marco', delay: 50 } });
    await page.reload();
    await expect(dock.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeVisible();
    await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const voiceDialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    await expect(voiceDialog.getByText('Post-it aggiunto per oggi: "chiama marco".')).toBeVisible();
    await voiceDialog.getByRole('button', { name: "Apri l'Assistente", exact: true }).click();

    await expect(voiceDialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Post-it aggiunto per oggi: "chiama marco".')).toBeVisible();

    // 8. "Nuova conversazione" resets panel context.
    await panel.getByRole('button', { name: 'Nuova conversazione', exact: true }).click();
    await expect(panel.getByText('Chiedi qualcosa a Hub')).toBeVisible();
    await panel.getByPlaceholder('Chiedi a Hub').fill('segna quanto ho chiesto prima');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await expect(panel.getByText('Post-it aggiunto per oggi: "Nessun turno precedente".')).toBeVisible();
  } finally {
    await voiceEnabled(pc, false).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await revokeDevices(pc, deviceName);
    await phoneContext.close();
  }
});

test('B3: desk dock Assistente chip and panel Inbox tab sync unread count live at 4K', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  const seedRes = await pc.post(`${SERVER_URL}/__fake/inbox`, {
    data: {
      mode: 'seed',
      items: [
        {
          writer: 'brief',
          title: 'Brief del mattino',
          summary: 'Controllo scadenze e lavori in coda.',
          link: '/desk/system?tab=jobs',
          dedupeKey: `e2e-desk-b3-1-${Date.now()}`,
        },
        {
          writer: 'lavoro',
          title: 'Aggiornamento letto',
          summary: 'Nessuna novità urgente.',
          link: null,
          dedupeKey: `e2e-desk-b3-2-${Date.now()}`,
          readAtMs: Date.now() - 3_600_000,
        },
      ],
    },
  });
  expect(seedRes.ok()).toBe(true);

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();

    const dock = dockOf(page);
    const unreadChip = dock.getByRole('button', { name: 'Assistente, 1 da leggere', exact: true });
    await expect(unreadChip).toBeVisible();
    await expect(unreadChip).toContainText('1');
    await unreadChip.click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    const inboxTab = panel.getByRole('tab', { name: /Inbox/ });
    await expect(inboxTab).toContainText('1');

    await inboxTab.click();
    await expect(panel.getByRole('button', { name: 'Nuova conversazione' })).toHaveCount(0);
    await expect(panel.getByText('Brief del mattino')).toBeVisible();
    await expect(panel.getByText('Aggiornamento letto')).toBeVisible();

    await panel.getByRole('button', { name: /Brief del mattino/ }).click();
    await expect(panel.getByRole('button', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(panel.getByText('Controllo scadenze e lavori in coda.')).toBeVisible();

    await expect(dock.getByRole('button', { name: 'Assistente', exact: true })).toBeVisible();
    await expect(inboxTab).not.toContainText('1');

    await panel.getByRole('link', { name: 'Apri pagina' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(/\/desk\/system\?tab=jobs/);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } }).catch(() => {});
  }
});
