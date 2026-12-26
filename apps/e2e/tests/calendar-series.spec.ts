import type { Locator, Page } from '@playwright/test';
import { clean } from './calendar-data.ts';
import { pickDay } from './day-field.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
// Sunday 15 November 2026, 10:00: the next week starts on Monday the 16th.
const NOW = new Date(2026, 10, 15, 10, 0);

// HUB_E2E_SHOTS=<dir> keeps the dialog pictures for the side-by-side check with the board.
async function shot(card: Locator, name: string) {
  const dir = process.env.HUB_E2E_SHOTS;
  if (dir) await card.locator('xpath=..').screenshot({ path: `${dir}/${name}.png` });
}

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: NOW });
});
test.afterEach(async ({ pc }) => clean(pc));

async function openNewShift(page: Page) {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('switch', { name: 'Turno' }).click();
  await card.getByRole('textbox', { name: 'Persona' }).fill('Persona C');
  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
  return card;
}

async function nextWeek(page: Page) {
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
}

test.use({ viewport: { width: 3840, height: 2160 } });
test('a cycle series with a split day is created and edited from the desk', async ({ page }) => {
  const card = await openNewShift(page);
  await card.getByRole('button', { name: 'Ogni N giorni' }).click();
  await expect(card.getByRole('group', { name: 'Ciclo di' })).toContainText('6');
  await pickDay(card, 'Dal (giorno 1)', '2026-11-16');
  await card.getByLabel('G1 · lun 16, dalle').fill('07:00');
  await card.getByLabel('G1 · lun 16, alle').fill('15:00');
  await card.getByRole('button', { name: 'G2', exact: true }).click();
  await card.getByRole('button', { name: 'G3', exact: true }).click();
  await card.getByRole('button', { name: /^\+ Altra fascia: G3/ }).click();
  await card.getByLabel('G3 · mer 18, dalle').first().fill('07:00');
  await card.getByLabel('G3 · mer 18, alle').first().fill('10:00');
  await card.getByLabel('G3 · mer 18, dalle').last().fill('15:00');
  await card.getByLabel('G3 · mer 18, alle').last().fill('20:00');
  await expect(card.getByText('G4, G5, G6: riposo')).toBeVisible();
  await expect(card.getByRole('list').getByRole('listitem')).toHaveCount(12);
  await shot(card, 'cycle');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);

  await nextWeek(page);
  const wednesday = page.getByRole('region', { name: 'mercoledì 18 novembre' });
  await expect(wednesday.getByText('Turno 7-10 · Persona C')).toBeVisible();
  await expect(wednesday.getByText('Turno 15-20 · Persona C')).toBeVisible();
  await expect(page.getByRole('region', { name: 'giovedì 19 novembre' }).getByText('Persona C')).toHaveCount(0);

  await wednesday.getByRole('button', { name: /Turno 7-10/ }).click();
  const edit = page.getByRole('dialog', { name: 'Turno' });
  await edit.getByRole('button', { name: 'Tutta la serie' }).click();
  await expect(edit.getByRole('button', { name: 'Ogni N giorni' })).toHaveAttribute('aria-pressed', 'true');
  await expect(edit.getByRole('group', { name: 'Ciclo di' })).toContainText('6');
  await expect(edit.getByRole('button', { name: 'G3', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(edit.getByRole('button', { name: 'G4', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(edit.getByLabel('G3 · mer 18, alle').first()).toHaveValue('10:00');
  await expect(edit.getByLabel('G3 · mer 18, alle').last()).toHaveValue('20:00');
  // Down to a 5 day cycle, so G6 is gone and the split day stays.
  await edit.getByRole('button', { name: 'Un giorno in meno' }).click();
  await expect(edit.getByRole('button', { name: 'G6', exact: true })).toHaveCount(0);
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(edit).toHaveCount(0);
  // Day 6 of the old cycle (Sat 21) was a rest day; with 5 days, Sat 21 is day 1 again and works.
  await expect(page.getByRole('region', { name: 'sabato 21 novembre' }).getByText('Turno 7-15')).toBeVisible();
  await expect(wednesday.getByText('Turno 15-20 · Persona C')).toBeVisible();
});

test('overlapping pairs on one day show a red message and block saving', async ({ page }) => {
  const card = await openNewShift(page);
  await card.getByRole('button', { name: 'Ogni N giorni' }).click();
  await card.getByLabel('G1 · dom 15, dalle').fill('07:00');
  await card.getByLabel('G1 · dom 15, alle').fill('15:00');
  await card.getByRole('button', { name: /^\+ Altra fascia: G1/ }).click();
  await card.getByLabel('G1 · dom 15, dalle').last().fill('14:00');
  await card.getByLabel('G1 · dom 15, alle').last().fill('20:00');
  await expect(card.getByRole('alert').filter({ hasText: 'G1: le fasce si sovrappongono' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Salva' })).toBeDisabled();
  await shot(card, 'error');
  await card.getByLabel('G1 · dom 15, dalle').last().fill('16:00');
  await expect(card.getByRole('button', { name: 'Salva' })).toBeEnabled();
});

test('a weekly series takes a second pair on a weekday', async ({ page }) => {
  const card = await openNewShift(page);
  await card.getByRole('button', { name: 'Lunedì', exact: true }).click();
  await card.getByRole('button', { name: 'Domenica', exact: true }).click();
  await card.getByLabel('Lunedì, dalle').fill('07:00');
  await card.getByLabel('Lunedì, alle').fill('10:00');
  await card.getByRole('button', { name: /^\+ Altra fascia: Lunedì/ }).click();
  await card.getByLabel('Lunedì, dalle').last().fill('15:00');
  await card.getByLabel('Lunedì, alle').last().fill('20:00');
  await pickDay(card, 'Dal', '2026-11-16');
  await expect(card.getByText('Prossimi giorni')).toHaveCount(0);
  await shot(card, 'weekly');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);
  await nextWeek(page);
  const monday = page.getByRole('region', { name: 'lunedì 16 novembre' });
  await expect(monday.getByText('Turno 7-10 · Persona C')).toBeVisible();
  await expect(monday.getByText('Turno 15-20 · Persona C')).toBeVisible();
});

test("a cycle series is a dashed muted card in the week, like someone else's shifts", async ({ page, pc }) => {
  const response = await pc.post('/trpc/calendar.addSeries', {
    data: {
      title: 'Turno',
      kind: 'shift',
      person: 'Persona C',
      every: 6,
      days: [
        { offset: 0, start: '07:00', end: '15:00' },
        { offset: 1, start: '15:00', end: '23:00' },
      ],
      fromDay: '2026-11-16',
      untilDay: null,
    },
    headers: json,
  });
  expect(response.ok()).toBe(true);
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/calendar');
  await nextWeek(page);
  const shift = page.getByRole('region', { name: 'lunedì 16 novembre' }).getByRole('button', { name: /Turno 7-15/ });
  await expect(shift).toHaveCSS('border-top-style', 'dashed');
  await expect(page.getByRole('region', { name: 'mercoledì 18 novembre' }).getByText('Persona C')).toHaveCount(0);
});

test('on the phone the seven weekdays share one row', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const card = await openNewShift(page);
  const pills = card.getByRole('group', { name: 'Giorni' }).getByRole('button');
  await expect(pills).toHaveCount(7);
  const tops = await pills.evaluateAll((all) => all.map((pill) => Math.round(pill.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
});
