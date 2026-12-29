import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { answerQueries } from './desktop.ts';
import { expect, test } from './fixtures.ts';

const PHONE = { width: 375, height: 812 };
const json = { 'content-type': 'application/json' };
const SHOTS_DIR = process.env.HUB_E2E_SHOTS;

async function addNote(
  pc: APIRequestContext,
  text: string,
  forDay: string,
  about?: { source: string; id: string; title: string },
) {
  await pc.post('/trpc/notes.add', { data: { text, forDay, about }, headers: json });
}

async function clearNotes(pc: APIRequestContext) {
  const open: Array<{ id: string }> = (await (await pc.get('/trpc/notes.open')).json()).result.data;
  for (const { id } of open) await pc.post('/trpc/notes.remove', { data: { id }, headers: json });
}

async function rowPoint(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('row has no bounding box');
  return { box, x: box.x + box.width * 0.6, y: box.y + box.height / 2 };
}

async function setThemeForShot(page: Page, theme: 'ink' | 'paper') {
  await page.evaluate((next) => {
    document.documentElement.style.transition = 'none';
    document.documentElement.setAttribute('data-theme', next);
    document.documentElement.setAttribute('data-theme-mode', next === 'paper' ? 'light' : 'dark');
  }, theme);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function holdRow(page: Page, row: Locator, ms = 560) {
  const { x, y } = await rowPoint(row);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  return { x, y };
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(PHONE);
  // Evening local hour so both today and tomorrow cards render on phone Home.
  await page.clock.setFixedTime(new Date(2026, 10, 14, 20, 0));
});

test.afterEach(async ({ pc }) => {
  await clearNotes(pc);
});

test.describe('phone Post-it hold motion', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('lights up at 120 ms, opens sheet at 500 ms once, lift does not click, and iOS selection is scoped to row', async ({
    page,
    pc,
  }) => {
    const longText =
      'Portare in copisteria la planimetria piegata in quattro e chiedere due copie a colori prima delle diciotto.';
    await addNote(pc, longText, '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: longText });
    await expect(row).toBeVisible();
    const holdWrapper = row.locator('xpath=ancestor::*[@data-hold-row][1]');
    await expect(holdWrapper).toBeVisible();

    // Chromium omits -webkit-touch-callout from computed styles and CSSOM; hold-row.test.ts asserts the CSS declaration.
    const userSelect = await holdWrapper.evaluate((el) => getComputedStyle(el).userSelect);
    expect(userSelect).toBe('none');

    const { x, y } = await rowPoint(row);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(160);
    await expect(holdWrapper).toHaveAttribute('data-down', 'true');
    // Transition runs from 120 ms over 380 ms ease-out, so mid-hold scale is moving toward 0.985.
    const scale = await row.locator('[data-swipe-face]').evaluate((el) => {
      const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
      return m.a;
    });
    expect(scale).toBeLessThan(0.999);
    expect(scale).toBeGreaterThanOrEqual(0.9849);

    if (SHOTS_DIR) {
      await setThemeForShot(page, 'ink');
      await page.screenshot({ path: `${SHOTS_DIR}/hold-postit-down-ink-375.png` });
    }

    await page.waitForTimeout(420);
    const dialog = page.getByRole('dialog', { name: 'Azioni' });
    await expect(dialog).toHaveCount(1);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(longText);
    await expect(dialog).toContainText('Post-it di oggi');

    const sheetSelect = await dialog.evaluate((el) => getComputedStyle(el).userSelect);
    expect(sheetSelect).not.toBe('none');

    if (SHOTS_DIR) {
      await setThemeForShot(page, 'ink');
      await page.screenshot({ path: `${SHOTS_DIR}/hold-postit-sheet-ink-375.png`, animations: 'disabled' });
      await setThemeForShot(page, 'paper');
      await page.screenshot({ path: `${SHOTS_DIR}/hold-postit-sheet-paper-375.png`, animations: 'disabled' });
      await setThemeForShot(page, 'ink');
    }

    // Slight drift before lifting must not arm a swipe or dismiss the dialog.
    await page.mouse.move(x - 18, y);
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    await expect(row).not.toHaveAttribute('data-open');
    await expect(row).not.toHaveAttribute('data-moving');
  });

  test('plain tap on a Post-it row changes nothing and does not open the sheet', async ({ page, pc }) => {
    let edits = 0;
    await page.route('**/trpc/notes.edit*', async (route) => {
      edits += 1;
      await route.continue();
    });
    await addNote(pc, 'Controllare ricevuta affitto', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Controllare ricevuta affitto' });
    await expect(row).toBeVisible();
    const { x, y } = await rowPoint(row);
    await page.mouse.click(x, y);
    await page.waitForTimeout(200);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(edits).toBe(0);
  });

  test('moving 7 px cancels the hold and swipe still works afterwards', async ({ page, pc }) => {
    await addNote(pc, 'Comprare fogli protocollo', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Comprare fogli protocollo' });
    await expect(row).toBeVisible();
    const holdWrapper = row.locator('xpath=ancestor::*[@data-hold-row][1]');
    const { box, x, y } = await rowPoint(row);

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(160);
    await expect(holdWrapper).toHaveAttribute('data-down', 'true');
    await page.mouse.move(x - 9, y, { steps: 3 });
    await expect(holdWrapper).not.toHaveAttribute('data-down');
    await page.waitForTimeout(450);
    await page.mouse.up();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Swipe still works right after the cancelled hold.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - box.width * 0.72, y, { steps: 8 });
    await page.mouse.up();
    await expect(row).toHaveCount(0);
    await expect(page.locator('[data-toast-region] [data-toast]')).toContainText('Post-it staccato');
  });

  test('vertical drag cancels hold and scrolls the page', async ({ page, pc }) => {
    for (let i = 0; i < 16; i += 1) await addNote(pc, `Promemoria scorrimento ${i}`, '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Promemoria scorrimento 0' });
    await expect(row).toBeVisible();
    const { x, y } = await rowPoint(row);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.move(x, y - 40, { steps: 4 });
    await page.waitForTimeout(450);
    await page.mouse.up();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Holding the last row after scrolling works too.
    const lastRow = page.getByRole('group', { name: 'Promemoria scorrimento 15' });
    await lastRow.scrollIntoViewIfNeeded();
    await expect(lastRow).toBeVisible();
    await holdRow(page, lastRow);
    await page.mouse.up();
    const dialog = page.getByRole('dialog', { name: 'Azioni' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Promemoria scorrimento 15');
  });

  test('Modifica opens the capture dialog prefilled and saves the edited text', async ({ page, pc }) => {
    await addNote(pc, 'Nota iniziale di prova', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Nota iniziale di prova' });
    await expect(row).toBeVisible();
    await holdRow(page, row);
    await page.mouse.up();

    const actions = page.getByRole('dialog', { name: 'Azioni' });
    await actions.getByRole('button', { name: 'Modifica' }).click();
    await expect(actions).toHaveCount(0);

    const editDialog = page.getByRole('dialog', { name: 'Modifica post-it' });
    await expect(editDialog).toBeVisible();
    const field = editDialog.getByRole('textbox', { name: 'Testo del post-it' });
    await expect(field).toHaveValue('Nota iniziale di prova');
    await field.fill('Nota aggiornata di prova');
    await editDialog.getByRole('button', { name: 'Salva' }).click();

    await expect(editDialog).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Nota aggiornata di prova' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Nota iniziale di prova' })).toHaveCount(0);
  });

  test('Sposta a domani moves the note, Annulla restores it, and tomorrow hides Sposta a domani', async ({
    page,
    pc,
  }) => {
    await addNote(pc, 'Spedire lettera', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Spedire lettera' });
    await expect(row).toBeVisible();
    await holdRow(page, row);
    await page.mouse.up();

    const actions = page.getByRole('dialog', { name: 'Azioni' });
    await actions.getByRole('button', { name: 'Sposta a domani' }).click();
    await expect(actions).toHaveCount(0);

    const tomorrowSection = page.locator('section').filter({ hasText: 'Post-it di domani' });
    await expect(tomorrowSection.getByRole('group', { name: 'Spedire lettera' })).toBeVisible();

    const toast = page.locator('[data-toast-region] [data-toast]');
    await expect(toast).toContainText('Post-it spostato a domani');

    // Holding a tomorrow note hides "Sposta a domani".
    await holdRow(page, tomorrowSection.getByRole('group', { name: 'Spedire lettera' }));
    await page.mouse.up();
    await expect(actions).toBeVisible();
    await expect(actions.getByRole('button', { name: 'Sposta a domani' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(actions).toHaveCount(0);

    // Annulla moves the note back to today.
    await toast.getByRole('button', { name: 'Annulla: Spedire lettera' }).click();
    const todaySection = page.locator('section').filter({ hasText: 'In programma' });
    await expect(todaySection.getByRole('group', { name: 'Spedire lettera' })).toBeVisible();
  });

  test('Apri shows only when the note resolves to a /desk link', async ({ page, pc }) => {
    await answerQueries(page, {
      'calendar.brief.latest': { status: 'ready', day: '2026-11-14', summary: 'Giornata tranquilla' },
    });
    await addNote(pc, 'Nota con collegamento', '2026-11-14', {
      source: 'brief',
      id: '2026-11-14',
      title: 'Riassunto',
    });
    await addNote(pc, 'Nota senza collegamento', '2026-11-14');
    await page.goto('/desk');

    const linkedRow = page.getByRole('group', { name: 'Nota con collegamento' });
    await expect(linkedRow).toBeVisible();
    await holdRow(page, linkedRow);
    await page.mouse.up();
    const actions = page.getByRole('dialog', { name: 'Azioni' });
    await expect(actions.getByRole('button', { name: 'Apri' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(actions).toHaveCount(0);

    const plainRow = page.getByRole('group', { name: 'Nota senza collegamento' });
    await holdRow(page, plainRow);
    await page.mouse.up();
    await expect(actions).toBeVisible();
    await expect(actions.getByRole('button', { name: 'Apri' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  test('failed Sposta a domani shows an error toast and keeps the note on today', async ({ page, pc }) => {
    await page.route('**/trpc/notes.edit*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        json: [{ error: { message: 'boom', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } } }],
      }),
    );
    await addNote(pc, 'Nota errore rete', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Nota errore rete' });
    await expect(row).toBeVisible();
    await holdRow(page, row);
    await page.mouse.up();

    const actions = page.getByRole('dialog', { name: 'Azioni' });
    await actions.getByRole('button', { name: 'Sposta a domani' }).click();
    await expect(page.getByRole('alert')).toContainText('Non riesco a salvare');
    const todaySection = page.locator('section').filter({ hasText: 'In programma' });
    await expect(todaySection.getByRole('group', { name: 'Nota errore rete' })).toBeVisible();
  });

  test('keyboard Tab reaches Azioni, opens the sheet, and Escape restores focus', async ({ page, pc }) => {
    await addNote(pc, 'Nota da tastiera', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Nota da tastiera' });
    const holdWrapper = row.locator('xpath=ancestor::*[@data-hold-row][1]');
    const trigger = holdWrapper.getByRole('button', { name: 'Azioni: Nota da tastiera' });
    await trigger.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');

    const actions = page.getByRole('dialog', { name: 'Azioni' });
    await expect(actions).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(actions).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
});

test('reduced motion shows no scale while pressed and opens the sheet cleanly', async ({ page, pc }) => {
  await addNote(pc, 'Nota senza movimento', '2026-11-14');
  await page.goto('/desk');

  const row = page.getByRole('group', { name: 'Nota senza movimento' });
  await expect(row).toBeVisible();
  const holdWrapper = row.locator('xpath=ancestor::*[@data-hold-row][1]');
  const { x, y } = await rowPoint(row);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(160);
  await expect(holdWrapper).toHaveAttribute('data-down', 'true');
  const transform = await row.locator('[data-swipe-face]').evaluate((el) => getComputedStyle(el).transform);
  expect(transform).toBe('none');

  await page.waitForTimeout(420);
  await page.mouse.up();
  await expect(page.getByRole('dialog', { name: 'Azioni' })).toBeVisible();
});
