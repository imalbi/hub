import { clean, seed, seedShifts } from './calendar-data.ts';
import { settled } from './dock.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
// Sunday 15 November 2026, 10:00: the week is 9 to 15 November, the next one 16 to 22.
const NOW = new Date(2026, 10, 15, 10, 0);

test.beforeEach(async ({ page, pc }) => {
  await page.clock.install({ time: NOW });
  await seed(pc);
});
test.afterEach(async ({ pc }) => clean(pc));

const view = (page: import('@playwright/test').Page, name: string) =>
  page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name });

test('empty days in the month and agenda use the empty state', async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'lunedì 30 novembre' }).click();
  await expect(page.getByRole('heading', { name: 'Niente in programma' })).toBeVisible();
  await expect(page.locator('[data-empty-scene="calendar"]')).toBeVisible();
  await view(page, 'Agenda').click();
  const mini = page.getByRole('region', { name: 'Mese per scegliere il giorno' });
  await mini.getByRole('button', { name: 'Mese dopo' }).click();
  await mini.getByRole('button', { name: 'giovedì 31 dicembre' }).click();
  await expect(page.getByRole('heading', { name: 'Niente in programma' })).toBeVisible();
  await expect(page.locator('[data-empty-scene="calendar"]')).toBeVisible();
});

test('the view switch picks Settimana and Agenda and the choice survives a reload', async ({ page }) => {
  await page.goto('/desk/calendar');
  await expect(view(page, 'Mese')).toHaveAttribute('aria-pressed', 'true');
  await view(page, 'Settimana').click();
  await expect(page.getByRole('region', { name: '9 - 15 novembre' })).toBeVisible();
  await page.reload();
  await expect(view(page, 'Settimana')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: '9 - 15 novembre' })).toBeVisible();
  await view(page, 'Agenda').click();
  await expect(page.getByRole('region', { name: 'Prossimi giorni' })).toBeVisible();
  await page.reload();
  await expect(view(page, 'Agenda')).toHaveAttribute('aria-pressed', 'true');
  await view(page, 'Mese').click();
  await expect(page.getByRole('region', { name: 'novembre 2026' })).toBeVisible();
});

test('a shift added through the card shows in the week, the agenda and the day panel, never as a month chip', async ({
  page,
  pc,
}) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  // An early event stays among the two month chips even with the example module's contributions.
  await pc.post('/trpc/calendar.add', { data: { title: 'Appuntamento', day: '2026-11-15', start: '09:00' } });
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('switch', { name: 'Turno' }).click();
  await expect(card.getByRole('textbox', { name: 'Titolo' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Salva' })).toBeDisabled();
  await card.getByRole('textbox', { name: 'Persona' }).fill('Persona A');
  await card.getByLabel('Dalle').fill('22:00');
  await card.getByLabel('Alle', { exact: true }).fill('06:00');
  // An overnight span is not an order error for a shift.
  await expect(card.getByText("L'ora di fine deve essere dopo quella di inizio")).toHaveCount(0);
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);

  // Month: in the chosen day's panel, not in the cell.
  const month = page.getByRole('region', { name: 'novembre 2026' });
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  await expect(panel.getByText('Turno 22-6')).toBeVisible();
  await expect(panel.getByText('Persona A', { exact: true })).toBeVisible();
  const cell = month.locator('[data-day="2026-11-15"]');
  await expect(cell.getByText('09:00 Appuntamento')).toBeVisible();
  await expect(cell.getByText('Persona A')).toHaveCount(0);
  await expect(cell.getByText(/22:00/)).toHaveCount(0);

  await view(page, 'Settimana').click();
  const column = page.getByRole('region', { name: 'domenica 15 novembre' });
  await expect(column.getByText('Turno 22-6')).toBeVisible();
  await expect(column.getByText('Persona A', { exact: true })).toBeVisible();

  await view(page, 'Agenda').click();
  const today = page.getByRole('listitem').filter({ hasText: 'Oggi' }).first();
  await expect(today.getByText('22:00 - 6:00')).toBeVisible();
  await expect(today.getByText('Persona A')).toBeVisible();

  // The shift opens its own card for editing.
  await today.getByRole('button', { name: /Persona A/ }).click();
  const edit = page.getByRole('dialog', { name: 'Turno' });
  await expect(edit.getByRole('switch', { name: 'Turno' })).toBeChecked();
  await expect(edit.getByRole('textbox', { name: 'Persona' })).toHaveValue('Persona A');
});

/** Sets one flag of a person through the owner's API and returns a function that puts every flag back. */
async function setPerson(pc: import('@playwright/test').APIRequestContext, name: string, flags: object) {
  const people: Array<{ id: string; name: string }> = (await (await pc.get('/trpc/calendar.people')).json()).result
    .data;
  const person = people.find((entry) => entry.name === name);
  if (!person) throw new Error(`No person ${name}`);
  const all = { showCalendar: true, showToday: true, showDeck: true, showOverview: true };
  await pc.post('/trpc/calendar.updatePerson', { data: { id: person.id, ...flags }, headers: json });
  return () => pc.post('/trpc/calendar.updatePerson', { data: { id: person.id, ...all }, headers: json });
}

test("a person's Calendario switch hides their shifts in the agenda and the week, and survives a reload", async ({
  page,
  pc,
}) => {
  await seedShifts(pc);
  const restore = await setPerson(pc, 'Persona B', {});
  try {
    await page.goto('/desk/calendar');
    await view(page, 'Agenda').click();
    const list = page.getByRole('region', { name: 'Prossimi giorni' });
    await expect(list.getByText('Persona B')).toBeVisible();
    await setPerson(pc, 'Persona B', { showCalendar: false });
    await page.reload();
    await expect(list.getByText('Persona B')).toHaveCount(0);
    await expect(list.getByText('Dentista')).toBeVisible();
    await expect(list.getByText('Persona A').first()).toBeVisible();
    await view(page, 'Settimana').click();
    await page.getByRole('button', { name: 'Settimana successiva' }).click();
    await expect(page.getByRole('region', { name: 'giovedì 19 novembre' }).getByText('Visita')).toBeVisible();
    await expect(page.getByText('Persona B')).toHaveCount(0);
  } finally {
    await restore();
  }
});

test('the week moves by week, returns with Oggi and names what comes after', async ({ page, pc }) => {
  await seedShifts(pc);
  await pc.post('/trpc/calendar.add', { data: { title: 'Esame', day: '2026-11-24' }, headers: json });
  await page.goto('/desk/calendar');
  await view(page, 'Settimana').click();
  await expect(page.getByRole('region', { name: '9 - 15 novembre' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'domenica 15 novembre' }).getByText('16:30 · Evento')).toBeVisible();
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
  const week = page.getByRole('region', { name: '16 - 22 novembre' });
  await expect(week).toBeVisible();
  await expect(week.getByRole('region', { name: 'martedì 17 novembre' }).getByText('Turno 22-6')).toBeVisible();
  await expect(
    week.getByRole('region', { name: 'martedì 17 novembre' }).getByText('Persona B', { exact: true }),
  ).toBeVisible();
  await expect(week.getByText('mar 24, Esame')).toBeVisible();
  await page.getByRole('button', { name: 'Settimana precedente' }).click();
  await page.getByRole('button', { name: 'Settimana precedente' }).click();
  await expect(page.getByRole('region', { name: '2 - 8 novembre' })).toBeVisible();
  await page.getByRole('button', { name: 'Oggi' }).click();
  await expect(page.getByRole('region', { name: '9 - 15 novembre' })).toBeVisible();
});

test('the agenda names Oggi and Domani and its small month jumps the list to a day', async ({ page, pc }) => {
  await seedShifts(pc);
  await page.goto('/desk/calendar');
  await view(page, 'Agenda').click();
  const list = page.getByRole('region', { name: 'Prossimi giorni' });
  await expect(list.getByText('Oggi', { exact: true })).toBeVisible();
  await expect(list.getByText('Domani', { exact: true })).toBeVisible();
  await expect(list.getByText('Riprendere step 55')).toBeVisible();
  const mini = page.getByRole('region', { name: 'Mese per scegliere il giorno' });
  await expect(mini.getByText('novembre 2026')).toBeVisible();
  await mini.getByRole('button', { name: 'giovedì 19 novembre' }).click();
  await expect(list.getByText('Visita')).toBeVisible();
  await expect(list.getByText('Riprendere step 55')).toHaveCount(0);
  await expect(list.getByText('Dentista')).toHaveCount(0);
  await mini.getByRole('button', { name: 'Mese dopo' }).click();
  await expect(mini.getByText('dicembre 2026')).toBeVisible();
});

test('all calendar views align their controls and the week aside navigates and filters', async ({ page, pc }) => {
  await seedShifts(pc);
  await pc.post('/trpc/calendar.add', { data: { title: 'Esame', day: '2026-11-24' } });
  await pc.post('/trpc/calendar.add', { data: { title: 'Fine anno', day: '2026-12-31' } });
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/calendar');
  const boxes = [];
  for (const name of ['Mese', 'Settimana', 'Agenda']) {
    await view(page, name).click();
    // The island morphs in on load: measure it settled.
    await settled(page);
    const toolbar = await page.getByRole('toolbar', { name: 'Vista' }).boundingBox();
    const add = await page.getByRole('button', { name: 'Nuovo evento' }).boundingBox();
    expect(toolbar).not.toBeNull();
    expect(add).not.toBeNull();
    boxes.push([toolbar!, add!]);
  }
  for (const pair of boxes.slice(1)) {
    for (const [index, box] of pair.entries()) {
      expect(Math.abs(box.x - boxes[0][index].x)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.width - boxes[0][index].width)).toBeLessThanOrEqual(1);
    }
  }
  await view(page, 'Settimana').click();
  const mini = page.getByRole('region', { name: 'Mese per scegliere il giorno' });
  await mini.getByRole('button', { name: 'martedì 17 novembre' }).click();
  const week = page.getByRole('region', { name: '16 - 22 novembre' });
  await expect(week).toBeVisible();
  await expect(mini.getByRole('button', { pressed: true })).toHaveCount(7);
  await expect(week.getByText('Persona B', { exact: true })).toBeVisible();
  await expect(week.getByText(/^Poi:/)).toBeVisible();
  await mini.getByRole('button', { name: 'Mese dopo' }).click();
  await expect(mini.getByRole('button', { name: 'giovedì 31 dicembre' })).toBeVisible();
  await expect(week.getByText(/Esame/)).toBeVisible();
  await expect(week.getByText(/Fine anno/)).toHaveCount(0);
});

test('shared scrolling reserves the agenda gutter but not month and week cells', async ({ page }) => {
  await page.goto('/desk/calendar');
  const monthCells = page.locator('aside .overflow-y-auto');
  await expect(monthCells).toHaveCount(1);
  for (const cell of await monthCells.all()) await expect(cell).toHaveCSS('scrollbar-gutter', 'auto');
  await view(page, 'Settimana').click();
  const weekCells = page.locator('[data-page-surface] .overflow-y-auto');
  await expect(weekCells.first()).toBeVisible();
  for (const cell of await weekCells.all()) await expect(cell).toHaveCSS('scrollbar-gutter', 'auto');
  await view(page, 'Agenda').click();
  await expect(page.getByRole('region', { name: 'Prossimi giorni' }).locator('ol')).toHaveCSS(
    'scrollbar-gutter',
    'stable',
  );
});

test('at 1440 the week cards do not break a word, and the week shows a skeleton while it loads', async ({
  page,
  pc,
}) => {
  for (const title of ['Allineamento dei gruppi', 'Pranzo di mezzogiorno', 'Astronomia'])
    await pc.post('/trpc/calendar.add', { data: { title, day: '2026-11-12', start: '12:00', end: '13:00' } });
  await page.setViewportSize({ width: 1440, height: 900 });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/calendar\.range/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/desk/calendar');
  await view(page, 'Settimana').click();
  const skeleton = page.getByRole('status', { name: 'Caricamento' });
  await expect(skeleton).toBeVisible();
  release();
  const thursday = page.getByRole('region', { name: 'giovedì 12 novembre' });
  await expect(thursday.getByText('Astronomia')).toBeVisible();
  await expect(skeleton).toHaveCount(0);

  const broken = await thursday.locator('button span').evaluateAll((spans) =>
    spans.flatMap((span) => {
      const text = span.firstChild;
      if (!text?.textContent) return [];
      return [...text.textContent.matchAll(/\p{L}+/gu)].flatMap((word) => {
        const range = document.createRange();
        range.setStart(text, word.index);
        range.setEnd(text, word.index + word[0].length);
        return range.getClientRects().length > 1 ? [word[0]] : [];
      });
    }),
  );
  expect(broken).toEqual([]);
});
