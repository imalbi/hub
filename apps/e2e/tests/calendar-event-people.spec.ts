import { clean } from './calendar-data.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
// Sunday 15 November 2026, 10:00.
const NOW = new Date(2026, 10, 15, 10, 0);

async function createdId(response: { json: () => Promise<unknown> }): Promise<string> {
  const body = await response.json();
  if (typeof body !== 'object' || body === null || !('result' in body)) throw new Error('Unexpected tRPC response');
  const result = body.result;
  if (typeof result !== 'object' || result === null || !('data' in result)) throw new Error('Unexpected tRPC result');
  const data = result.data;
  if (typeof data !== 'object' || data === null || !('id' in data) || typeof data.id !== 'string')
    throw new Error('Unexpected tRPC data');
  return data.id;
}

test.beforeEach(async ({ page, pc }) => {
  await page.clock.install({ time: NOW });
  // Seed two existing contacts so suggestions appear while typing.
  const first = await pc.post('/trpc/calendar.add', {
    data: { title: 'Seed', day: '2026-11-10', start: '09:00' },
    headers: json,
  });
  const firstId = await createdId(first);
  await pc.post('/trpc/calendar.setWith', { data: { id: firstId, people: ['Nives', 'Ottone'] }, headers: json });
  await pc.post('/trpc/calendar.remove', { data: { id: firstId }, headers: json });
});

test.afterEach(async ({ pc }) => clean(pc));

test('creates an event with two people, a new name and a place; shows in day panel, week and agenda; reopens, removes and undoes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });

  await card.getByRole('textbox', { name: 'Titolo' }).fill('Pranzo di domenica');
  await card.getByLabel('Dalle').fill('13:00');
  await card.getByLabel('Alle', { exact: true }).fill('16:30');

  // Opening "+ Con chi" focuses its combobox input.
  await card.getByRole('button', { name: 'Con chi' }).click();
  const combo = card.getByRole('combobox', { name: 'Con chi' });
  await expect(combo).toBeFocused();

  // Enter inside "Con chi" picks an existing contact and never saves the event.
  await combo.fill('ni');
  await page.getByRole('option', { name: 'Nives' }).waitFor();
  await combo.press('Enter');
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: 'Rimuovi Nives' })).toBeVisible();

  await combo.fill('ot');
  await page.getByRole('option', { name: 'Ottone' }).waitFor();
  await combo.press('Enter');
  await expect(card.getByRole('button', { name: 'Rimuovi Ottone' })).toBeVisible();

  // Backspace on empty text removes the last name; add it back afterwards.
  await combo.press('Backspace');
  await expect(card.getByRole('button', { name: 'Rimuovi Ottone' })).toHaveCount(0);
  await combo.fill('ot');
  await page.getByRole('option', { name: 'Ottone' }).waitFor();
  await combo.press('Enter');
  await expect(card.getByRole('button', { name: 'Rimuovi Ottone' })).toBeVisible();

  // Escape closes the suggestion list without closing the dialog.
  await combo.fill('cl');
  await expect(page.getByRole('listbox', { name: 'Con chi' })).toBeVisible();
  await combo.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Con chi' })).toHaveCount(0);
  await expect(card).toBeVisible();

  // A new name is created with Enter and never saves the event.
  await combo.fill('Clizia');
  await expect(page.getByRole('option', { name: 'Crea "Clizia"' })).toBeVisible();
  await combo.press('Enter');
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: 'Rimuovi Clizia' })).toBeVisible();

  // Opening "+ Luogo" focuses its field.
  await card.getByRole('button', { name: 'Luogo' }).click();
  const place = card.getByRole('textbox', { name: 'Luogo' });
  await expect(place).toBeFocused();
  await place.fill('Da Ottone');

  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);

  // Month grid chip stays plain (no place, no participants).
  const month = page.getByRole('region', { name: 'novembre 2026' });
  const chip = month
    .locator('[data-day="2026-11-15"]')
    .getByRole('button', { name: 'Modifica evento: Pranzo di domenica' });
  await expect(chip).toBeVisible();
  await expect(chip).not.toContainText('Da Ottone');
  await expect(chip).not.toContainText('Nives');

  // Mese day panel shows place, then "con A, B e C".
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  const panelRow = panel.getByRole('button', { name: /Pranzo di domenica/ });
  await expect(panelRow).toContainText('Da Ottone');
  await expect(panelRow).toContainText('con Nives, Ottone e Clizia');

  // Settimana card shows place, then "con A, B e C".
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  const weekCard = page
    .getByRole('region', { name: 'domenica 15 novembre' })
    .getByRole('button', { name: /Pranzo di domenica/ });
  await expect(weekCard).toContainText('Da Ottone');
  await expect(weekCard).toContainText('con Nives, Ottone e Clizia');

  // Agenda row shows "title · place · con A, B e C".
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Agenda' }).click();
  const agendaRow = page
    .getByRole('region', { name: 'Prossimi giorni' })
    .getByRole('button', { name: /Pranzo di domenica/ });
  await expect(agendaRow).toContainText('Pranzo di domenica');
  await expect(agendaRow).toContainText('· Da Ottone · con Nives, Ottone e Clizia');

  // Reopen: both fields start open with chips and place filled.
  await agendaRow.click();
  const edit = page.getByRole('dialog', { name: 'Pranzo di domenica' });
  await expect(edit.getByRole('combobox', { name: 'Con chi' })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Rimuovi Nives' })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Rimuovi Ottone' })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Rimuovi Clizia' })).toBeVisible();
  await expect(edit.getByRole('textbox', { name: 'Luogo' })).toHaveValue('Da Ottone');

  // Remove one person, save, verify updated line, then delete and Annulla.
  await edit.getByRole('button', { name: 'Rimuovi Ottone' }).click();
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(agendaRow).toContainText('· Da Ottone · con Nives e Clizia');

  await agendaRow.click();
  await edit.getByRole('button', { name: 'Elimina' }).click();
  await expect(agendaRow).toHaveCount(0);
  await page.getByRole('button', { name: 'Annulla: Pranzo di domenica' }).click();
  await expect(agendaRow).toContainText('· Da Ottone · con Nives e Clizia');
});

test('event saved without Con chi or Luogo keeps Enter to save; both hide under Turno and Ripeti', async ({ page }) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });

  await expect(card.getByRole('button', { name: 'Con chi' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Luogo' })).toBeVisible();

  await card.getByRole('switch', { name: 'Turno' }).click();
  await expect(card.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Luogo' })).toHaveCount(0);
  await card.getByRole('switch', { name: 'Turno' }).click();

  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Luogo' })).toHaveCount(0);
  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();

  const title = card.getByRole('textbox', { name: 'Titolo' });
  await title.fill('Dentista veloce');
  await title.press('Enter');
  await expect(card).toHaveCount(0);
  await expect(
    page.getByRole('complementary', { name: 'domenica 15 novembre' }).getByText('Dentista veloce'),
  ).toBeVisible();
});

test('failed setWith after event creation keeps dialog open and second save updates without duplicating', async ({
  page,
}) => {
  let addCalls = 0;
  let setWithCalls = 0;
  await page.route('**/trpc/calendar.add*', async (route) => {
    addCalls += 1;
    await route.continue();
  });
  await page.route('**/trpc/calendar.setWith*', async (route) => {
    setWithCalls += 1;
    if (setWithCalls === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Boom', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR' } } }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('textbox', { name: 'Titolo' }).fill('Evento unico');
  await card.getByRole('button', { name: 'Con chi' }).click();
  const combo = card.getByRole('combobox', { name: 'Con chi' });
  await combo.fill('Nives');
  await combo.press('Enter');

  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card.getByRole('alert')).toContainText('Evento salvato, ma non riesco a salvare le persone');
  await expect(card).toBeVisible();

  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);
  expect(addCalls).toBe(1);
  expect(setWithCalls).toBe(2);
  await expect(
    page.getByRole('complementary', { name: 'domenica 15 novembre' }).getByRole('button', { name: /Evento unico/ }),
  ).toHaveCount(1);
});

test('phone 403 hides Con chi and participant names with no error or retry loop, while Luogo works', async ({
  page,
  pc,
}) => {
  const created = await pc.post('/trpc/calendar.add', {
    data: { title: 'Cena', day: '2026-11-15', start: '20:00', place: 'Centro' },
    headers: json,
  });
  const id = await createdId(created);
  await pc.post('/trpc/calendar.setWith', { data: { id, people: ['Nives', 'Ottone'] }, headers: json });

  let contactsCalls = 0;
  let withPeopleCalls = 0;
  const forbiddenSlot = {
    error: { message: 'Owner desk only', code: -32003, data: { code: 'FORBIDDEN', httpStatus: 403 } },
  };
  await page.route('**/trpc/*', async (route, request) => {
    const url = new URL(request.url());
    const names = decodeURIComponent(url.pathname.replace('/trpc/', '')).split(',');
    const wantsContacts = names.includes('calendar.contacts');
    const wantsWithPeople = names.includes('calendar.withPeople');
    if (!wantsContacts && !wantsWithPeople) return route.fallback();
    if (wantsContacts) contactsCalls += 1;
    if (wantsWithPeople) withPeopleCalls += 1;
    if (names.length === 1 && !url.searchParams.has('batch')) {
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify(forbiddenSlot) });
      return;
    }
    const real = await (await route.fetch()).json();
    const results = Array.isArray(real) ? real : [];
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify(
        names.map((name, i) =>
          name === 'calendar.contacts' || name === 'calendar.withPeople' ? forbiddenSlot : results[i],
        ),
      ),
    });
  });

  await page.goto('/desk/calendar');
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  const row = panel.getByRole('button', { name: /Cena/ });
  await expect(row).toContainText('Centro');
  await expect(row).not.toContainText('Nives');
  await expect(page.getByRole('alert')).toHaveCount(0);

  await row.click();
  const edit = page.getByRole('dialog', { name: 'Cena' });
  await expect(edit.getByRole('textbox', { name: 'Luogo' })).toHaveValue('Centro');
  await expect(edit.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  await expect(edit.getByRole('combobox', { name: 'Con chi' })).toHaveCount(0);
  await expect(edit.getByRole('alert')).toHaveCount(0);
  // The dialog can be drawn before its request leaves.
  await expect.poll(() => contactsCalls).toBe(1);
  expect(withPeopleCalls).toBe(1);
});

test('turning an event into a shift clears place and participants; a series occurrence hides both', async ({
  page,
  pc,
}) => {
  const created = await pc.post('/trpc/calendar.add', {
    data: { title: 'Riunione', day: '2026-11-15', start: '10:00', end: '11:00', place: 'Ufficio' },
    headers: json,
  });
  const id = await createdId(created);
  await pc.post('/trpc/calendar.setWith', { data: { id, people: ['Nives'] }, headers: json });
  await pc.post('/trpc/calendar.addSeries', {
    data: {
      title: 'Corso settimanale',
      kind: 'event',
      person: null,
      days: [{ weekday: 7, start: '18:00', end: '19:00' }],
      fromDay: '2026-11-15',
      untilDay: null,
    },
    headers: json,
  });

  await page.goto('/desk/calendar');
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  await panel.getByRole('button', { name: /Riunione/ }).click();
  const edit = page.getByRole('dialog', { name: 'Riunione' });
  await expect(edit.getByRole('button', { name: 'Rimuovi Nives' })).toBeVisible();
  await expect(edit.getByRole('textbox', { name: 'Luogo' })).toHaveValue('Ufficio');

  await edit.getByRole('switch', { name: 'Turno' }).click();
  await expect(edit.getByRole('combobox', { name: 'Con chi' })).toHaveCount(0);
  await expect(edit.getByRole('textbox', { name: 'Luogo' })).toHaveCount(0);
  await edit.getByRole('textbox', { name: 'Persona' }).fill('Nives');
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(edit).toHaveCount(0);

  const rangeRes = await pc.get(
    `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: '2026-11-15', to: '2026-11-15', who: 'all' }))}`,
  );
  const withRes = await pc.get(
    `/trpc/calendar.withPeople?input=${encodeURIComponent(JSON.stringify({ from: '2026-11-15', to: '2026-11-15' }))}`,
  );
  const rangeText = await rangeRes.text();
  const withText = await withRes.text();
  expect(rangeText).not.toContain('Ufficio');
  expect(withText).not.toContain('Nives');

  await panel.getByRole('button', { name: /Corso settimanale/ }).click();
  const occ = page.getByRole('dialog', { name: 'Corso settimanale' });
  await expect(occ.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  await expect(occ.getByRole('button', { name: 'Luogo' })).toHaveCount(0);
  await occ.getByRole('button', { name: 'Solo questo giorno' }).click();
  await expect(occ.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  await expect(occ.getByRole('button', { name: 'Luogo' })).toHaveCount(0);
});

test('the closest name wins on Enter, and a name typed without Enter is saved too', async ({ page, pc }) => {
  // "Anives" comes first in the alphabet but only contains what is typed.
  const seed = await createdId(
    await pc.post('/trpc/calendar.add', { data: { title: 'Seme', day: '2026-11-10' }, headers: json }),
  );
  await pc.post('/trpc/calendar.setWith', { data: { id: seed, people: ['Anives'] }, headers: json });
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('textbox', { name: 'Titolo' }).fill('Merenda');
  await card.getByRole('button', { name: 'Con chi' }).click();
  const combo = card.getByRole('combobox', { name: 'Con chi' });
  await combo.fill('niv');
  await expect(page.getByRole('option')).toHaveText(['Nives', 'Anives', 'Crea "niv"']);
  await combo.press('Enter');
  await expect(card.getByRole('button', { name: 'Rimuovi Nives' })).toBeVisible();
  await combo.fill('Clizia');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText('con Nives e Clizia')).toBeVisible();
});

test('people already on an event cannot be replaced while they are still loading', async ({ page, pc }) => {
  const id = await createdId(
    await pc.post('/trpc/calendar.add', { data: { title: 'Lenta', day: '2026-11-15' }, headers: json }),
  );
  await pc.post('/trpc/calendar.setWith', {
    data: { id, people: ['Ottone', 'Berenice', 'Clizia', 'Nives'] },
    headers: json,
  });
  // The participants fail until released; the rest of the batch gets its real answer.
  let failing = true;
  await page.route(/calendar\.withPeople/, async (route) => {
    if (!failing) return route.continue();
    const names = decodeURIComponent(new URL(route.request().url()).pathname.replace('/trpc/', '')).split(',');
    const real: unknown = await (await route.fetch()).json();
    const results = Array.isArray(real) ? real : [real];
    const error = { message: 'busy', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } };
    const json = names.map((name, i) => (name === 'calendar.withPeople' ? { error } : results[i]));
    return route.fulfill({ status: 207, json });
  });
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: /Lenta/ }).first().click();
  const edit = page.getByRole('dialog', { name: 'Lenta' });
  await expect(edit.getByRole('button', { name: 'Luogo' })).toBeVisible();
  await expect(edit.getByRole('button', { name: 'Con chi' })).toHaveCount(0);
  failing = false;
  await page.clock.runFor(10_000);
  await expect(edit.getByRole('button', { name: 'Rimuovi Nives' })).toBeVisible();
  // At rest the empty input stays on the row of the names.
  const chip = await edit.getByRole('button', { name: 'Rimuovi Nives' }).boundingBox();
  const input = await edit.getByRole('combobox', { name: 'Con chi' }).boundingBox();
  expect(Math.abs((chip?.y ?? 0) - (input?.y ?? 0))).toBeLessThan(20);
});

test('a word longer than the column stays inside its week card', async ({ page, pc }) => {
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Incontro (Precipitevolissimevolmente)', day: '2026-11-15', start: '11:30' },
    headers: json,
  });
  await page.setViewportSize({ width: 1064, height: 1125 });
  await page.goto('/desk/calendar');
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  const card = page
    .getByRole('region', { name: 'domenica 15 novembre' })
    .getByRole('button', { name: /Precipitevolissimevolmente/ });
  await expect(card).toBeVisible();
  expect(await card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
});
