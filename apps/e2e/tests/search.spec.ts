import type { Page } from '@playwright/test';
import { answerQueries } from './desktop.ts';
import { dockOf } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

test.use({ cleanServer: true });

const examples = process.env.HUB_EXAMPLE_MODULES === '1';
const PHONE = { width: 375, height: 812 };
const json = { 'content-type': 'application/json' };
const SHOTS = process.env.HUB_SHOTS;

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const found = (rows: { id: string; title: string; href: string }[]) => ({
  'search.all': {
    total: rows.length,
    incomplete: false,
    rows: rows.map((row) => ({ module: 'calendar', excerpt: '', day: '2026-11-20', ...row })),
  },
});

async function openPalette(page: Page) {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(field).toBeFocused();
  return { dock, field };
}

async function openPhoneSearch(page: Page) {
  await page.setViewportSize(PHONE);
  await page.goto('/desk');
  const pill = page.locator('nav[aria-label="Zone"]');
  await pill.getByRole('button', { name: 'Cambia pagina: Home' }).click();
  await page.getByRole('dialog', { name: 'Pagine' }).getByRole('button', { name: 'Cerca in Hub' }).click();
  const sheet = page.getByRole('dialog', { name: 'Cerca in Hub' });
  const field = sheet.getByRole('searchbox', { name: 'Cerca in Hub' });
  await expect(field).toBeFocused();
  await expect(page.getByRole('dialog', { name: 'Pagine' })).toHaveCount(0);
  return { sheet, field };
}

test('the palette lists what Hub has under In Hub and opens its page', async ({ page, pc }) => {
  await pc.post('/trpc/calendar.add', { data: { title: 'Gita al faro', day: '2026-11-20' }, headers: json });
  await page.setViewportSize({ width: 3840, height: 2160 });
  const { dock, field } = await openPalette(page);
  await field.fill('faro');
  const group = dock.getByRole('group', { name: /In Hub/ });
  const row = group.getByRole('option', { name: /Gita al faro/ });
  await expect(row).toContainText('20/11/2026 · Calendario');
  await expect(group).toContainText('1');
  await shot(page, 'desk-palette');
  await field.fill('');
  await expect(group).toHaveCount(0);
  await field.fill('faro');
  await row.click();
  await expect(page).toHaveURL(/\/desk\/calendar\?/);
});

test('a failed search adds nothing to the palette', async ({ page }) => {
  await answerQueries(page, {}, ['search.all']);
  const { dock, field } = await openPalette(page);
  const failed = page.waitForResponse(/search\.all/);
  await field.fill('zzzz');
  await failed;
  await expect(dock.getByRole('status')).toContainText('Nessun risultato');
  await expect(dock.getByRole('group', { name: /In Hub/ })).toHaveCount(0);
});

test('a row a module record already shows is not repeated under In Hub', async ({ page }) => {
  test.skip(!examples, 'the records are the example module');
  await answerQueries(
    page,
    found([
      { id: 'same', title: 'Doppione', href: '/desk/hello' },
      { id: 'other', title: 'Solo in Hub', href: '/desk/calendar' },
    ]),
  );
  const { dock, field } = await openPalette(page);
  await field.fill('bu');
  await expect(dock.getByRole('group', { name: /Saluti/ }).getByRole('option')).toHaveCount(2);
  const group = dock.getByRole('group', { name: /In Hub/ });
  await expect(group.getByRole('option')).toHaveCount(1);
  await expect(group.getByRole('option')).toContainText('Solo in Hub');
});

test('on the phone: open the search, type, tap a result, arrive with the sheet closed', async ({ page, pc }) => {
  await pc.post('/trpc/calendar.add', { data: { title: 'Gita al faro', day: '2026-11-20' }, headers: json });
  const { sheet, field } = await openPhoneSearch(page);
  await expect(sheet.getByText('Eventi, note, mail, studio e lavoro')).toBeVisible();
  expect(await field.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
  await expect(field).toHaveAttribute('enterkeyhint', 'search');
  await shot(page, 'phone-search-empty');
  await field.fill('faro');
  await expect(sheet.getByRole('button', { name: 'Cancella' })).toBeVisible();
  const row = sheet.getByRole('button', { name: /Gita al faro/ });
  await expect(row).toContainText('Calendario · 20/11/2026');
  expect((await row.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await shot(page, 'phone-search-results');
  await row.click();
  await expect(page).toHaveURL(/\/desk\/calendar\?/);
  await expect(sheet).toHaveCount(0);
});

test('on the phone: no result, then an error that Riprova clears', async ({ page }) => {
  const { sheet, field } = await openPhoneSearch(page);
  await field.fill('zzzz');
  await expect(sheet.getByText('Niente con queste parole')).toBeVisible();
  await shot(page, 'phone-search-none');
  await answerQueries(page, {}, ['search.all']);
  await field.fill('faro');
  await expect(sheet.getByText('Ricerca non riuscita')).toBeVisible();
  await shot(page, 'phone-search-error');
  await page.unrouteAll({ behavior: 'wait' });
  await sheet.getByRole('button', { name: 'Riprova' }).click();
  await expect(sheet.getByText('Niente con queste parole')).toBeVisible();
});

test('a long specialist name stays on one line in the phone placeholder', async ({ page, pc }) => {
  const writer = 'ricerca-lavoro-nelle-aziende-lontane';
  const name = 'Chiedi a Ricerca lavoro nelle aziende lontane';
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post(`${SERVER_URL}/__fake/inbox`, {
    data: { mode: 'seed', specialists: [{ name: writer, description: 'Cerca annunci' }], items: [] },
  });
  await page.setViewportSize(PHONE);
  await page.goto(`/desk/assistant?tab=inbox&writer=${writer}`);
  const composer = page.locator('nav[aria-label="Zone"]').getByRole('textbox', { name, exact: true });
  await expect(composer).toBeVisible();
  const shown = page.locator('nav[aria-label="Zone"] form span', { hasText: name });
  await expect(shown).toHaveCSS('text-overflow', 'ellipsis');
  await expect(shown).toHaveCSS('white-space', 'nowrap');
  expect(await shown.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  const height = async () => (await composer.boundingBox())?.height ?? 0;
  const empty = await height();
  await expect.poll(() => composer.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
  await shot(page, 'phone-placeholder');
  await composer.fill('una domanda lunga '.repeat(12));
  await expect(shown).toHaveCount(0);
  expect(await height()).toBeGreaterThan(empty);
  // Six lines at most (board ChatBoxA), then the field scrolls.
  expect(await height()).toBeLessThanOrEqual(164);
});
