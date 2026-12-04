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

test('listening, working and ready states show only their own controls', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Ti ascolto');
  await expect(dialog.locator('[data-voice-levels]')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Silenzia voce', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Interrompi', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Fine registrazione', exact: true })).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Fine registrazione', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Trascrizione in corso');
  await expect(dialog.locator('[data-voice-skeleton]')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Interrompi', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Fine registrazione', exact: true })).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Interrompi', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(dialog.getByRole('button', { name: 'Interrompi', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Fine registrazione', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Inizia ascolto', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Invia', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: /Dì o scrivi una richiesta/ })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeFocused();
});

test('choices state lets the user pick a song, edit understood text, or redo with Non ho detto questo', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: "metti su d'autobank", delay: 50 } });
  await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Aspetto la tua scelta');
  await expect(dialog.getByRole('button', { name: "Ho capito: metti su d'autobank" })).toBeVisible();
  await expect(dialog.getByText('Quale brano vuoi riprodurre?')).toBeVisible();
  const choices = [
    'Autobahn (2009 Remaster) Kraftwerk',
    'Stigmates SCH',
    'sorrido alla banca Vlonedelinquente',
    'UNA MACCHINA Decesso',
    'Decesso Driver.b',
  ];
  for (const choice of choices) {
    const btn = dialog.getByRole('button', { name: choice, exact: true });
    await expect(btn).toBeVisible();
    await expect(btn).not.toHaveAttribute('aria-pressed', 'true');
  }
  await expect(dialog.getByRole('button', { name: 'Non ho detto questo', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Invia di nuovo', exact: true })).toBeEnabled();

  await dialog.getByRole('button', { name: 'Autobahn (2009 Remaster) Kraftwerk', exact: true }).click();
  await expect(dialog.getByText('Riproduco "Autobahn (2009 Remaster)" di Kraftwerk.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Stigmates SCH', exact: true })).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Modifica', exact: true }).click();
  const field = dialog.getByRole('textbox', { name: 'Ho capito' });
  await expect(field).toBeFocused();
  await field.fill("metti su d'autobank");
  await dialog.getByRole('button', { name: 'Invia di nuovo', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Aspetto la tua scelta');

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  await dialog.getByRole('button', { name: 'Non ho detto questo', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Ti ascolto');
  await dialog.getByRole('button', { name: 'Interrompi', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(dialog.getByRole('button', { name: /Dì o scrivi una richiesta/ })).toBeVisible();
});

test('unsupported action, long text, speech error, audio error and mute states', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: 'accendi il forno', delay: 50 } });
  await page.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(dialog.getByRole('button', { name: 'Ho capito: accendi il forno' })).toBeVisible();
  await expect(dialog.getByText('Non so ancora farlo: accendi il forno')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Riprova a voce', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Invia di nuovo', exact: true })).toBeEnabled();

  const longRequest =
    'metti su quella canzone dei Kraftwerk che parla delle autostrade tedesche e che dura più di venti minuti nella versione remasterizzata del duemilanove';
  await dialog.getByRole('button', { name: 'Ho capito: accendi il forno' }).click();
  const field = dialog.getByRole('textbox', { name: 'Ho capito' });
  await field.fill(longRequest);
  await dialog.getByRole('button', { name: 'Invia di nuovo', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Aspetto la tua scelta');
  await expect(dialog.getByRole('button', { name: `Ho capito: ${longRequest}` })).toBeVisible();
  const longOption = dialog.getByRole('button', {
    name: 'Autobahn (2009 Remaster) - versione estesa dal vivo a Düsseldorf Kraftwerk',
    exact: true,
  });
  await expect(longOption).toBeVisible();
  const overflow = await longOption.evaluate((el) => {
    const title = el.querySelector('span');
    return title
      ? title.scrollWidth >= title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis'
      : false;
  });
  expect(overflow).toBe(true);

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { silence: true, delay: 50 } });
  await dialog.getByRole('button', { name: 'Riparla', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Turno interrotto');
  await expect(dialog.getByRole('alert')).toHaveText('Non ho riconosciuto una richiesta. Riprova o scrivila.');
  await expect(dialog.getByRole('button', { name: 'Riprova a voce', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Invia', exact: true })).toBeDisabled();

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { silence: false, missing: true, delay: 50 } });
  await dialog.getByRole('button', { name: 'Riprova a voce', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Audio non disponibile');
  await dialog.getByRole('button', { name: 'Modifica', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Ho capito' }).fill('abbassa il volume');
  expect((await (await pc.get('/trpc/voice.state')).json()).result.data.answer).toBeNull();
  await dialog.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect.poll(async () => (await (await pc.get('/trpc/voice.state')).json()).result.data.answer).not.toBeNull();

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { missing: false } });
  await dialog.getByRole('button', { name: 'Silenzia voce', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Voce silenziata');
  await expect(dialog.getByRole('button', { name: 'Silenzia voce', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(dialog.getByRole('button', { name: 'Riattiva voce', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Invia', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Riattiva voce', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(dialog.getByRole('button', { name: 'Silenzia voce', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

test('shortcut opens, focus and repeat guards prevent activation, and paired Deck excludes voice', async ({
  page,
  pc,
  browser,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', ctrlKey: true, shiftKey: true, repeat: true })),
  );
  await expect(page.getByRole('dialog', { name: 'Parla a Hub' })).not.toBeVisible();
  await page.keyboard.press('Control+Shift+Space');
  const dialog = page.getByRole('dialog', { name: 'Parla a Hub' });
  await expect(dialog.getByRole('status')).toHaveText('Ti ascolto');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();

  await page.keyboard.press('Control+k');
  const field = paletteField(dockOf(page));
  await field.focus();
  await page.keyboard.press('Control+Shift+Space');
  await expect(dialog).not.toBeVisible();
  await expect(field).toBeVisible();

  const context = await browser.newContext({ storageState: DECK_STATE, viewport: { width: 375, height: 812 } });
  try {
    const deckPage = await context.newPage();
    await deckPage.goto(`${PHONE_URL}/deck`);
    await expect(deckPage.getByRole('navigation', { name: 'Pagine' })).toBeVisible();
    await expect(deckPage.getByRole('button', { name: 'Parla a Hub', exact: true })).toHaveCount(0);
    await deckPage.keyboard.press('Control+Shift+Space');
    await expect(deckPage.getByRole('dialog', { name: 'Parla a Hub' })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
