import { expect, test } from './fixtures.ts';
import { contrastRatio, glassRatios, worstCoverRatios } from './contrast.ts';
import { PC_URL } from './hosts.ts';
import { freezePomodoro } from './pomodoro-visual.ts';

test('phone order moves by keyboard, crosses pages, persists and resets without new tiles', async ({
  page,
  browser,
}) => {
  await freezePomodoro(page);
  await page.goto('/deck');
  await page.getByRole('button', { name: 'Vai a Sistema' }).click();
  await page.getByRole('button', { name: 'Ordine dei comandi', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Ordine dei comandi', exact: true });
  const after = dialog.getByRole('button', { name: 'Sposta dopo Hub', exact: true });
  await after.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('status')).toHaveText('Ordine aggiornato');
  await expect(dialog.getByRole('button', { name: 'Sposta prima Hub', exact: true })).toBeEnabled();
  await dialog.getByRole('combobox', { name: 'Pagina di Blocca' }).selectOption('system');
  await expect(dialog.getByRole('combobox', { name: 'Pagina di Blocca' })).toHaveValue('system');
  await expect(dialog.getByRole('combobox', { name: 'Pagina di Blocca' })).toBeFocused();
  await expect(dialog.getByRole('button', { name: /Sposta.*Monitor/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Chiudi', exact: true }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Ordine dei comandi', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: 'Pagina di Blocca' })).toHaveValue('system');
  await expect(dialog.getByRole('button', { name: 'Sposta prima Hub', exact: true })).toBeEnabled();
  const desk = await browser.newContext({ baseURL: PC_URL, viewport: { width: 3840, height: 2160 } });
  try {
    const other = await desk.newPage();
    await other.goto('/desk');
    expect(await other.evaluate(() => localStorage.getItem('hub.deck.order'))).toBeNull();
    await other.screenshot({ path: test.info().outputPath('desk-4k.png') });
  } finally {
    await desk.close();
  }
  await dialog.getByRole('button', { name: 'Ripristina ordine', exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: 'Pagina di Blocca' })).toHaveValue('desk');
  await dialog.getByRole('button', { name: 'Chiudi', exact: true }).click();
  await page.getByRole('button', { name: 'Vai a Scrivania' }).click();
  const tiles = page.getByRole('region', { name: 'Scrivania', exact: true }).locator('.deck-tile-grid > *');
  await expect(tiles.first()).toContainText('Hub');
  await expect(
    page.getByRole('button', { name: /Post-it|Calendario|Studio|Lavoro|Per te|Scanner|Download|Voce/ }),
  ).toHaveCount(0);
});

test('phone appearance persists, fits, respects reduced motion and keeps WCAG contrast', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    // Reflect.apply below preserves the element receiver for both native overloads.
    // oxlint-disable-next-line typescript/unbound-method
    const original = Element.prototype.scrollTo;
    Element.prototype.scrollTo = function (options?: ScrollToOptions | number, y?: number) {
      if (typeof options === 'object') document.documentElement.dataset.deckScrollBehavior = options.behavior;
      Reflect.apply(original, this, typeof options === 'number' ? [options, y] : [options]);
    };
  });
  await freezePomodoro(page);
  await page.goto('/deck');
  await page.getByRole('button', { name: 'Vai a Sistema' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-deck-scroll-behavior', 'instant');
  await page.getByRole('button', { name: 'Aspetto', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Aspetto', exact: true });
  await dialog.getByRole('combobox', { name: 'Angoli' }).selectOption('soft');
  await dialog.getByRole('checkbox', { name: 'Vetro', exact: true }).uncheck();
  await dialog.getByRole('combobox', { name: 'Sfondo' }).selectOption('cover');
  await expect(page.locator('.desk-backdrop img')).toBeVisible();
  for (const theme of ['ink', 'paper', 'moss', 'stone', 'night', 'ember', 'lagoon']) {
    await dialog.getByRole('combobox', { name: 'Aspetto', exact: true }).selectOption(theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect
      .poll(() => contrastRatio(dialog.getByRole('combobox', { name: 'Sfondo' })))
      .toBeGreaterThanOrEqual(4.5);
    for (const glass of [true, false]) {
      await dialog.getByRole('checkbox', { name: 'Vetro', exact: true }).setChecked(glass);
      const ratios = await glassRatios(page);
      expect(ratios.foreground, theme).toBeGreaterThanOrEqual(4.5);
      expect(ratios.muted, theme).toBeGreaterThanOrEqual(4.5);
    }
    const cover = await worstCoverRatios(page);
    expect(cover.foreground, theme).toBeGreaterThanOrEqual(4.5);
    expect(cover.muted, theme).toBeGreaterThanOrEqual(4.5);
  }
  await page.screenshot({ path: test.info().outputPath('deck-appearance.png') });
  await dialog.getByRole('button', { name: 'Chiudi', exact: true }).click();
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-radius', 'soft');
  await expect(page.locator('html')).toHaveAttribute('data-glass', 'off');
  await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'cover');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Aspetto', exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('deck-system.png') });
});
