import { dockOf, paletteField } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

async function barHeights(page: import('@playwright/test').Page) {
  return dockOf(page)
    .locator('[data-voice-levels] > span')
    .evaluateAll((spans) => spans.map((el) => Math.round(el.getBoundingClientRect().height)));
}

test.beforeEach(async ({ page, pc }) => {
  await voiceEnabled(pc, true);
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk');
  await expect(dockOf(page).getByRole('button', { name: 'Parla a Hub', exact: true })).toBeVisible();
});

test('A1: listening lives in the dock with no dialog, page behind stays clickable, and cancel restores focus', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000, level: 0 } });
  const dock = dockOf(page);
  const mic = dock.getByRole('button', { name: 'Parla a Hub', exact: true });
  await mic.click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  const bar = dock.locator('[data-voice-bar]');
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
  await expect(bar.locator('[data-voice-levels] > span')).toHaveCount(66);
  await expect(bar.getByRole('button', { name: 'Annulla', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Silenzia voce', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Fine registrazione', exact: true })).toBeVisible();

  // Page behind remains usable while capturing, and navigation keeps the turn open.
  await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Sistema' }).click();
  await expect(page).toHaveURL(/\/desk\/system$/);
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');

  await bar.getByRole('button', { name: 'Fine registrazione', exact: true }).click();
  await expect(bar.getByRole('status')).toHaveText('Trascrizione in corso');
  await expect(bar.getByRole('button', { name: 'Fine registrazione', exact: true })).toHaveCount(0);

  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(mic).toBeFocused();
});

test('A2: answer with choices opens Assistente with those options and long dictation offers Correggi', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: "metti su d'autobank", delay: 50 } });
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();

  const bar = dock.locator('[data-voice-bar]');
  await expect(bar.getByRole('status')).toHaveText('Aspetto la tua scelta');
  await expect(bar.getByText('Quale brano vuoi riprodurre?')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Riparla', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: "Apri l'Assistente", exact: true })).toBeVisible();

  const panel = page.getByRole('complementary', { name: 'Assistente' });
  await expect(panel).toBeVisible();
  const choices = [
    'Autobahn (2009 Remaster) Kraftwerk',
    'Stigmates SCH',
    'sorrido alla banca Vlonedelinquente',
    'UNA MACCHINA Decesso',
    'Decesso Driver.b',
  ];
  for (const choice of choices) {
    await expect(panel.getByRole('radio', { name: choice, exact: true })).toBeVisible();
  }
  await panel.getByRole('radio', { name: 'Autobahn (2009 Remaster) Kraftwerk', exact: true }).click();
  await expect(panel.getByText('Riproduco "Autobahn (2009 Remaster)" di Kraftwerk.')).toBeVisible();

  // Long dictation clamps to 2 lines during thinking and Correggi moves it to the Assistente composer without sending.
  await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();
  const longText =
    'risposta molto lenta Sposta la revisione della bozza a giovedi alle quattro, poi avvisa che i testi della pagina iniziale arrivano mercoledi sera, segna un post-it per scegliere le foto e metti in calendario una chiamata con il fornitore venerdi mattina prima delle undici se si puo altrimenti lunedi';
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: longText, delay: 50 } });
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();

  await expect(bar.getByRole('status')).toHaveText('Elaborazione della richiesta');
  const clamped = bar.locator('p').first();
  await expect(clamped).toHaveText(longText);
  const clampClass = await clamped.getAttribute('class');
  expect(clampClass).toContain('line-clamp-2');

  await bar.getByRole('button', { name: 'Correggi', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(panel).toBeVisible();
  const composer = panel.getByPlaceholder('Chiedi a Hub');
  await expect(composer).toHaveValue(longText);
  await expect(composer).toBeFocused();
});

test('A3: level bars move with server voice level and stay flat in silence', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 4000, level: 0 } });
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const bar = dock.locator('[data-voice-bar]');
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');

  // In silence all bars remain at the minimum flat height (<= 3px at 16px/24px scale).
  await expect.poll(async () => Math.max(...(await barHeights(page)))).toBeLessThanOrEqual(4);

  // When the server sends a strong level, bars grow visibly.
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { level: 0.85 } });
  await expect.poll(async () => Math.max(...(await barHeights(page)))).toBeGreaterThanOrEqual(16);

  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
  await expect(bar).toHaveCount(0);
});

test('done answer stays 8 seconds then folds without cancelling via page.clock', async ({ page, pc }) => {
  await page.clock.install();
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: 'accendi il forno', delay: 50 } });
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();

  const bar = dock.locator('[data-voice-bar]');
  await expect(bar.getByText('Non so ancora farlo: accendi il forno')).toBeVisible();
  await expect(bar.getByText('accendi il forno', { exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Riparla', exact: true })).toBeVisible();
  await expect(bar.getByRole('button', { name: "Apri l'Assistente", exact: true })).toBeVisible();

  await page.clock.runFor(7500);
  await expect(bar).toBeVisible();
  await page.clock.runFor(600);
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('speech error, audio error, Scrivi and muted icon states work cleanly', async ({ page, pc }) => {
  const dock = dockOf(page);
  const mic = dock.getByRole('button', { name: 'Parla a Hub', exact: true });
  const bar = dock.locator('[data-voice-bar]');
  const panel = page.getByRole('complementary', { name: 'Assistente' });

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { silence: true, delay: 50 } });
  await mic.click();
  await expect(bar.getByRole('alert')).toHaveText('Non ho riconosciuto una richiesta. Riprova o scrivila.');
  await expect(bar.getByText('Turno interrotto')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Riprova a voce', exact: true })).toBeEnabled();
  await bar.getByRole('button', { name: 'Scrivi', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(panel.getByPlaceholder('Chiedi a Hub')).toBeFocused();
  await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { silence: false, missing: true, delay: 50 } });
  await mic.click();
  await expect(bar.getByRole('alert')).toHaveText('Audio non disponibile. Controlla che il microfono sia collegato.');
  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { missing: false, delay: 3000 } });
  await mic.click();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
  await bar.getByRole('button', { name: 'Silenzia voce', exact: true }).click();
  await expect(bar).toHaveCount(0);
  await expect(mic).toHaveAttribute('title', 'Voce silenziata');

  await mic.click();
  await expect(bar.getByRole('status')).toHaveText('Voce silenziata');
  await expect(bar.getByText('Hub non ascolta, neanche se lo chiami')).toBeVisible();
  await bar.getByRole('button', { name: 'Riattiva voce', exact: true }).click();
  await expect(bar.getByRole('status')).toHaveText('Pronto ad ascoltare');
  await expect(mic).toHaveAttribute('title', 'Parla a Hub · Ctrl Maiusc Spazio');
});

test('the microphone button stays lit while recording behind another dock item, and brings the bar back', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 8000 } });
  const dock = dockOf(page);
  const mic = dock.getByRole('button', { name: 'Parla a Hub', exact: true });
  const bar = dock.locator('[data-voice-bar]');
  await mic.click();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');

  await dock.getByRole('button', { name: /Title/ }).first().click();
  await expect(bar).toHaveCount(0);
  await expect(mic).toHaveAttribute('aria-pressed', 'true');

  await mic.click();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
});

test('external wake-word start opens the dock voice bar automatically', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  const dock = dockOf(page);
  const bar = dock.locator('[data-voice-bar]');
  await expect(bar).toHaveCount(0);

  await pc.post('/trpc/voice.start', { data: {}, headers: { 'content-type': 'application/json' } });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');

  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
  await expect(bar).toHaveCount(0);
});

test('shortcut twice starts then stops, guards prevent hijack, Esc yields to typing, and Deck excludes voice', async ({
  page,
  pc,
  browser,
}) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000 } });
  const dock = dockOf(page);
  const bar = dock.locator('[data-voice-bar]');

  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', ctrlKey: true, shiftKey: true, repeat: true })),
  );
  await expect(bar).toHaveCount(0);

  await page.keyboard.press('Control+Shift+Space');
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
  await page.keyboard.press('Control+Shift+Space');
  await expect(bar.getByRole('status')).toHaveText('Trascrizione in corso');

  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(dock.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeFocused();

  await page.keyboard.press('Control+k');
  const field = paletteField(dock);
  await field.focus();
  await page.keyboard.press('Control+Shift+Space');
  await expect(bar).toHaveCount(0);
  await expect(field).toBeVisible();
  await page.keyboard.press('Escape');

  const context = await browser.newContext({ storageState: DECK_STATE, viewport: { width: 375, height: 812 } });
  try {
    const deckPage = await context.newPage();
    await deckPage.goto(`${PHONE_URL}/deck`);
    await expect(deckPage.getByRole('navigation', { name: 'Pagine' })).toBeVisible();
    await expect(deckPage.getByRole('button', { name: 'Parla a Hub', exact: true })).toHaveCount(0);
    await deckPage.keyboard.press('Control+Shift+Space');
    await expect(deckPage.locator('[data-voice-bar]')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('reduced motion stops spinner travel and updates the latest bar in place', async ({ page, pc }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 3000, level: 0 } });
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  const bar = dock.locator('[data-voice-bar]');
  await expect(bar.getByRole('status')).toHaveText('Ti ascolto');

  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { level: 0.9 } });
  await expect
    .poll(async () => {
      const heights = await barHeights(page);
      return heights[heights.length - 1] ?? 0;
    })
    .toBeGreaterThanOrEqual(16);
  const heights = await barHeights(page);
  expect(Math.max(...heights.slice(0, -1))).toBeLessThanOrEqual(4);

  await bar.getByRole('button', { name: 'Fine registrazione', exact: true }).click();
  await expect(bar.getByRole('status')).toHaveText('Trascrizione in corso');
  const hasSpin = await bar
    .locator('svg')
    .evaluateAll((svgs) => svgs.some((el) => el.getAttribute('class')?.includes('animate-spin')));
  expect(hasSpin).toBe(false);
  await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
});

test('dock width fits 1440 and caps at max-w-dock-voice on 3840', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 4000 } });
  const dock = dockOf(page);
  const panel = dock.locator('.desk-dock');

  await page.setViewportSize({ width: 1440, height: 900 });
  await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
  await expect(dock.locator('[data-voice-bar]')).toBeVisible();
  await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBeLessThanOrEqual(1095);

  await page.setViewportSize({ width: 3840, height: 2160 });
  await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBeLessThanOrEqual(1644);
  const width3840 = Math.round((await panel.boundingBox())?.width ?? 0);
  expect(width3840).toBeGreaterThan(1400);

  await dock.getByRole('button', { name: 'Annulla', exact: true }).click();
});
