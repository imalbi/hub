import type { APIRequestContext } from '@playwright/test';
import { clean } from './calendar-data.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
// Sunday 15 November 2026, 10:00.
const NOW = new Date(2026, 10, 15, 10, 0);

async function personId(pc: APIRequestContext, name: string) {
  const people: Array<{ id: string; name: string }> = (await (await pc.get('/trpc/calendar.people')).json()).result
    .data;
  const found = people.find((person) => person.name === name);
  if (!found) throw new Error(`No person ${name}`);
  return found.id;
}

test.beforeEach(async ({ page, pc }) => {
  await page.clock.install({ time: NOW });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Dentista', day: '2026-11-15', start: '16:30' },
    headers: json,
  });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-11-15', start: '09:00', end: '13:30' },
    headers: json,
  });
  await pc.post('/trpc/layout.save', {
    data: { zone: 'overview', items: [{ widget: 'today', size: 'full', x: 0, y: 0 }] },
    headers: json,
  });
});
test.afterEach(async ({ pc }) => {
  const id = await personId(pc, 'Persona A');
  await pc.post('/trpc/calendar.updatePerson', {
    data: { id, showCalendar: true, showToday: true, showDeck: true, showOverview: true },
    headers: json,
  });
  await clean(pc);
});

test('turning off Oggi for a person hides their shift in Oggi and keeps it in the month', async ({ page }) => {
  await page.goto('/desk/settings/calendar');
  const card = page.getByRole('group', { name: 'Persona A' });
  for (const name of ['Calendario', 'Oggi', 'Deck', 'Panoramica'])
    await expect(card.getByRole('switch', { name })).toBeChecked();
  await card.getByRole('switch', { name: 'Oggi' }).click();
  await expect(card.getByRole('switch', { name: 'Oggi' })).not.toBeChecked();
  await expect(card.getByRole('switch', { name: 'Calendario' })).toBeChecked();
  // The switch spins until the server has answered: reload only after it settles.
  await expect(card.getByRole('switch', { name: 'Oggi' })).not.toHaveAttribute('aria-busy', 'true');
  await page.reload();
  await expect(page.getByRole('group', { name: 'Persona A' }).getByRole('switch', { name: 'Oggi' })).not.toBeChecked();

  await page.goto('/desk');
  const lines = page.getByRole('list', { name: 'Righe di oggi' });
  await expect(lines.getByRole('link', { name: /16:30 Dentista/ })).toBeVisible();
  await expect(lines.getByText('Persona A')).toHaveCount(0);

  await page.goto('/desk/calendar');
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  await expect(panel.getByText('Turno 9-13:30 · Persona A')).toBeVisible();
});

test("someone else's shift is a dashed muted card, and its Oggi line is named and quiet", async ({ page }) => {
  await page.goto('/desk');
  const line = page.getByRole('list', { name: 'Righe di oggi' }).getByRole('link', { name: /Persona A/ });
  await expect(line).toContainText('09:00-13:30 Turno');
  await expect(line.getByText('Persona A', { exact: true })).toBeVisible();
  await expect(line.locator('.text-muted-foreground', { hasText: '09:00-13:30 Turno' }).first()).toBeVisible();

  await page.goto('/desk/calendar');
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  const column = page.getByRole('region', { name: 'domenica 15 novembre' });
  const shift = column.getByRole('button', { name: /Turno 9-13:30 · Persona A/ });
  await expect(shift).toHaveCSS('border-top-style', 'dashed');
  const own = column.getByRole('button', { name: /Dentista/ });
  await expect(own).toHaveCSS('border-top-style', 'solid');
});

test('the Calendario switch hides the person on the page and leaves Oggi alone', async ({ page, pc }) => {
  const id = await personId(pc, 'Persona A');
  await pc.post('/trpc/calendar.updatePerson', { data: { id, showCalendar: false }, headers: json });
  await page.goto('/desk/calendar');
  await expect(page.getByRole('complementary', { name: 'domenica 15 novembre' }).getByText('Dentista')).toBeVisible();
  await expect(page.getByText('Persona A')).toHaveCount(0);
  await page.goto('/desk');
  await expect(page.getByRole('list', { name: 'Righe di oggi' }).getByText('Persona A').first()).toBeVisible();
});
