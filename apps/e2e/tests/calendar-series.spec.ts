import type { Locator, Page } from '@playwright/test';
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

async function openNewShift(page: Page) {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('switch', { name: 'Turno' }).click();
  await card.getByRole('textbox', { name: 'Persona' }).fill('Persona C');
  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
  return card;
}

/** Picks an option of a house Select, named by its label. */
async function choose(scope: Locator, label: string, option: string) {
  const trigger = scope.getByRole('button', { name: `${label}: ` });
  await trigger.click();
  // PillSelect mounts its listbox collapsed at opacity 0 during its two-rAF opening phase.
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await scope.page().getByRole('option', { name: option, exact: true }).click();
}

const repeatSelect = (scope: Locator) => scope.getByRole('button', { name: 'Ripeti: ' });

async function nextWeek(page: Page) {
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
}

test.use({ viewport: { width: 3840, height: 2160 } });
test('a cycle series with a split day is created and edited from the desk', async ({ page }) => {
  const card = await openNewShift(page);
  await choose(card, 'Ripeti', 'Ogni N giorni');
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
  await expect(repeatSelect(edit)).toContainText('Ogni N giorni');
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
  await choose(card, 'Ripeti', 'Ogni N giorni');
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

async function openNewRepeated(page: Page, title: string) {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('textbox', { name: 'Titolo' }).fill(title);
  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
  return card;
}

test('a monthly series takes the day of the event and says its rule when opened', async ({ page }) => {
  const card = await openNewRepeated(page, 'Rata palestra');
  await choose(card, 'Ripeti', 'Ogni mese');
  await expect(card.getByRole('group', { name: 'Il giorno' })).toContainText('15');
  await card.getByRole('button', { name: 'Giorno successivo' }).click();
  await expect(card.getByText('Ogni mese, il 16')).toBeVisible();
  await shot(card, 'monthly');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);

  await nextWeek(page);
  await page
    .getByRole('region', { name: 'lunedì 16 novembre' })
    .getByRole('button', { name: /Rata palestra/ })
    .click();
  const edit = page.getByRole('dialog', { name: 'Rata palestra' });
  await expect(edit.getByText('Ogni mese, il 16')).toBeVisible();
  await shot(edit, 'monthly-occurrence');
  await edit.getByRole('button', { name: 'Tutta la serie' }).click();
  await expect(repeatSelect(edit)).toContainText('Ogni mese');
  await expect(edit.getByRole('group', { name: 'Il giorno' })).toContainText('16');
  await expect(edit.getByText('Ogni mese, il 16')).toHaveCount(1);
});

test('a yearly series is a day and a month', async ({ page }) => {
  const card = await openNewRepeated(page, 'Rinnovo tessera');
  await choose(card, 'Ripeti', 'Ogni anno');
  await expect(card.getByText('Ogni anno, il 15 novembre')).toBeVisible();
  await choose(card, 'Mese', 'febbraio');
  for (let day = 15; day < 29; day += 1) await card.getByRole('button', { name: 'Giorno successivo' }).click();
  await expect(card.getByText('Ogni anno, il 29 febbraio')).toBeVisible();
  await expect(card.getByText('Negli altri anni, il 28 febbraio.')).toBeVisible();
  await shot(card, 'yearly');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);
});

test('on the phone the monthly and yearly choices fit the drawer', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const card = await openNewRepeated(page, 'Rata palestra');
  await choose(card, 'Ripeti', 'Ogni anno');
  await shot(card, 'phone-yearly');
  const box = await repeatSelect(card).boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 375).toBe(true);
});

test('Dal moves the day and month of a new rule until they are picked by hand', async ({ page }) => {
  const card = await openNewRepeated(page, 'Rinnovo tessera');
  await choose(card, 'Ripeti', 'Ogni anno');
  await pickDay(card, 'Dal', '2026-12-08');
  await expect(card.getByText("Ogni anno, l'8 dicembre")).toBeVisible();
  await choose(card, 'Ripeti', 'Ogni mese');
  await pickDay(card, 'Dal', '2026-11-16');
  await expect(card.getByText('Ogni mese, il 16')).toBeVisible();
  await card.getByRole('button', { name: 'Giorno successivo' }).click();
  await pickDay(card, 'Dal', '2026-11-20');
  await expect(card.getByText('Ogni mese, il 17')).toBeVisible();
});

test('Dal leaves a month picked by hand, and the rule of a saved series', async ({ page }) => {
  const card = await openNewRepeated(page, 'Rata palestra');
  await choose(card, 'Ripeti', 'Ogni anno');
  await choose(card, 'Mese', 'marzo');
  await pickDay(card, 'Dal', '2026-12-08');
  await expect(card.getByText('Ogni anno, il 15 marzo')).toBeVisible();
  await choose(card, 'Ripeti', 'Ogni mese');
  await pickDay(card, 'Dal', '2026-11-16');
  // Still the 8th taken when the choice changed: after a hand pick Dal no longer moves the rule.
  await expect(card.getByText("Ogni mese, l'8")).toBeVisible();
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);

  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Agenda' }).click();
  await page
    .getByRole('button', { name: /Rata palestra/ })
    .first()
    .click();
  const edit = page.getByRole('dialog', { name: 'Rata palestra' });
  await edit.getByRole('button', { name: 'Tutta la serie' }).click();
  await pickDay(edit, 'Dal', '2026-11-23');
  await expect(edit.getByText("Ogni mese, l'8")).toBeVisible();
});

test('a switch and its label share one centre line', async ({ page }) => {
  const card = await openNewShift(page);
  for (const name of ['Turno', 'Ripeti']) {
    const track = await card.getByRole('switch', { name, exact: true }).boundingBox();
    const text = await card.locator('label').getByText(name, { exact: true }).boundingBox();
    if (!track || !text) throw new Error(`${name} is not on screen`);
    expect(Math.abs(track.y + track.height / 2 - (text.y + text.height / 2)), name).toBeLessThan(0.5);
  }
});
