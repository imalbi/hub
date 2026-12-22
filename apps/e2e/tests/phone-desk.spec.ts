import { clean, seed } from './calendar-data.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

async function expectNoHorizontalOverflow(page: import('@playwright/test').Page, label: string) {
  const fit = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    fit.scrollWidth,
    `${label}: scrollWidth=${fit.scrollWidth} > clientWidth=${fit.clientWidth}`,
  ).toBeLessThanOrEqual(fit.clientWidth);
}

test.beforeEach(async ({ page, pc }) => {
  await page.setViewportSize(PHONE);
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await seed(pc);
});

test.afterEach(async ({ pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  await clean(pc);
});

test('B1: four core public phone pages and Desk zones have zero horizontal overflow at 390x844', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('heading', { level: 1, name: 'Oggi' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk');

  await page.goto('/desk/calendar');
  await expect(page.getByRole('heading', { level: 1, name: 'Calendario' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/calendar');

  await page.goto('/desk/system');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/system');

  await page.goto('/desk/media');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/media');

  await page.goto('/desk/devices');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/devices');

  await page.goto('/desk/assistant');
  await expect(page.getByRole('tab', { name: 'Chat' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/assistant?tab=chat');

  await page.getByRole('tab', { name: /Inbox/ }).click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox/);
  await expectNoHorizontalOverflow(page, '/desk/assistant?tab=inbox');
});

test('Nav C: bottom pill opens page Sheet without visible X, closes on Escape, and has no music controls', async ({
  page,
}) => {
  await page.goto('/desk');
  const pill = page.locator('nav[aria-label="Zone"]');
  await expect(pill).toBeVisible();
  await expect(pill.getByRole('button', { name: /Riproduci|Pausa/i })).toHaveCount(0);

  await pill.getByRole('button', { name: 'Cambia pagina: Oggi' }).click();
  const sheet = page.getByRole('dialog', { name: 'Pagine' });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-sheet-grip]')).toBeVisible();

  const closeButton = sheet.getByRole('button', { name: 'Chiudi' });
  await expect(closeButton).toHaveCount(1);
  const closeBox = await closeButton.boundingBox();
  expect(closeBox?.width ?? 0).toBeLessThanOrEqual(2);
  expect(closeBox?.height ?? 0).toBeLessThanOrEqual(2);

  await sheet.getByRole('link', { name: 'Calendario' }).click();
  await expect(page).toHaveURL(/\/desk\/calendar/);
  await expect(sheet).toHaveCount(0);

  await pill.getByRole('button', { name: 'Cambia pagina: Calendario' }).click();
  await expect(page.getByRole('dialog', { name: 'Pagine' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Pagine' })).toHaveCount(0);
});

test('Nav D: the page Sheet ends with Deck, which opens the deck layout', async ({ page }, testInfo) => {
  await page.goto('/desk');
  const pill = page.locator('nav[aria-label="Zone"]');
  await pill.getByRole('button', { name: 'Cambia pagina: Oggi' }).click();
  const sheet = page.getByRole('dialog', { name: 'Pagine' });
  await expect(sheet).toBeVisible();
  const links = sheet.getByRole('link');
  await expect(links.last()).toHaveText('Deck');
  // Sistema stays a desk page: on the phone the menu leaves it out (owner, 2026-12-22).
  await expect(sheet.getByRole('link', { name: 'Impostazioni' })).toBeVisible();
  await expect(sheet.getByRole('link', { name: 'Sistema' })).toHaveCount(0);
  await expect(links.last()).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('sheet.png') });
  await links.last().click();
  await expect(page).toHaveURL(/\/deck$/);
  await expect(sheet).toHaveCount(0);
});

test('Decision 8: EventDialog morphs between bottom Sheet and centered Dialog across 48rem resize preserving input', async ({
  page,
}) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();

  const dialog = page.getByRole('dialog', { name: 'Nuovo evento' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toBeVisible();

  const titleInput = dialog.getByRole('textbox').first();
  await titleInput.fill('Prova resize mantenuta');

  await page.setViewportSize(DESKTOP);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toHaveCount(0);
  await expect(titleInput).toHaveValue('Prova resize mantenuta');

  await page.setViewportSize(PHONE);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toBeVisible();
  await expect(titleInput).toHaveValue('Prova resize mantenuta');
});

test('Decisions 9-10: /chat redirects to /desk/assistant and typing in Inbox pill switches to Chat', async ({
  page,
}) => {
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/desk\/assistant/);

  await page.goto('/desk/assistant?tab=inbox');
  const pillComposer = page.locator('nav[aria-label="Zone"]').getByPlaceholder('Chiedi a Hub');
  await expect(pillComposer).toBeVisible();

  await pillComposer.fill('Ciao dal telefono');
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=chat/);
  await expect(page.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
  await expect(pillComposer).toHaveValue('Ciao dal telefono');
});

test('a long phone Calendario agenda scrolls and its last day clears the bottom pill', async ({ page, pc }) => {
  const days = Array.from({ length: 15 }, (_, index) => `2026-11-${String(15 + index).padStart(2, '0')}`);
  for (const [index, day] of days.entries()) {
    await pc.post('/trpc/calendar.add', {
      data: { title: `Lungo ${index}`, day, start: '10:00' },
      headers: { 'content-type': 'application/json' },
    });
  }
  await page.goto('/desk/calendar?day=2026-11-15');
  const last = page.getByText('Lungo 14', { exact: true });
  await expect(last).toBeAttached();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  const box = await last.boundingBox();
  if (!box) throw new Error('last agenda row has no box');
  const covered = await page.evaluate(
    ({ x, y }) => !document.elementFromPoint(x, y)?.textContent?.includes('Lungo 14'),
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  expect(covered).toBe(false);
});

test('phone Oggi lists each today Post-it once, keeps empty-state false, and keeps upcoming Post-its', async ({
  page,
  pc,
}) => {
  await clean(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  const now = new Date();
  const localIso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = localIso(now);
  const tomorrowDate = new Date(now);
  tomorrowDate.setDate(now.getDate() + 1);
  const tomorrow = localIso(tomorrowDate);

  const json = { 'content-type': 'application/json' };
  await pc.post('/trpc/notes.add', { data: { text: 'Solo oggi telefono', forDay: today }, headers: json });
  await pc.post('/trpc/notes.add', { data: { text: 'Nota domani telefono', forDay: tomorrow }, headers: json });

  await page.goto('/desk');
  const todaySection = page.locator('section', { has: page.getByRole('heading', { name: 'In programma' }) });
  await expect(todaySection.getByText('Solo oggi telefono')).toHaveCount(1);
  await expect(todaySection.getByText('Niente in programma per oggi.')).toHaveCount(0);

  const upcomingSection = page.locator('section', { has: page.getByRole('heading', { name: 'Prossimi giorni' }) });
  await expect(upcomingSection.getByText('Nota domani telefono')).toHaveCount(1);
});
