import { clean, seed } from './calendar-data.ts';
import { pickDay } from './day-field.ts';
import { expect, test } from './fixtures.ts';
import { answerQueries } from './desktop.ts';
import { contrastRatio } from './contrast.ts';
import { chooseTheme } from './themes.ts';

const json = { 'content-type': 'application/json' };
// Sunday 15 November 2026, 10:00: the month grid starts on Monday 26 October.
const NOW = new Date(2026, 10, 15, 10, 0);

test.beforeEach(async ({ page, pc }) => {
  await page.clock.install({ time: NOW });
  await seed(pc);
});
test.afterEach(async ({ pc }) => clean(pc));

test('day line places three overlapping events on separate tracks without overlap', async ({ page, pc }) => {
  await page.clock.setSystemTime(new Date(2026, 10, 15, 9, 0));
  await page.setViewportSize({ width: 3840, height: 2160 });
  await answerQueries(page, {
    'pomodoro.today': [
      {
        startedAt: new Date(2026, 10, 15, 8, 30).getTime(),
        endedAt: new Date(2026, 10, 15, 8, 55).getTime(),
        tag: null,
      },
    ],
  });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Turno prova', day: '2026-11-15', start: '10:00', end: '13:00' },
  });
  await pc.post('/trpc/calendar.add', { data: { title: 'Colloquio prova', day: '2026-11-15', start: '10:30' } });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Terzo appuntamento molto lungo', day: '2026-11-15', start: '10:31' },
  });
  await pc.post('/trpc/calendar.add', { data: { title: 'Fine giornata', day: '2026-11-15', start: '23:55' } });
  await page.goto('/desk');
  const ruler = page.locator('[data-day-ruler]');
  const pills = ruler.locator('[data-day-event]');
  const first = pills.filter({ hasText: '10:00 Turno prova' });
  const second = pills.filter({ hasText: '10:30 Colloquio prova' });
  const third = pills.filter({ hasText: '10:31 Terzo appuntamento molto lungo' });
  const edge = pills.filter({ hasText: '23:55 Fine giornata' });
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(third).toBeVisible();
  await expect(edge).toBeVisible();
  const r = await ruler.boundingBox();
  const b1 = await first.boundingBox();
  const b2 = await second.boundingBox();
  const b3 = await third.boundingBox();
  const edgeBox = await edge.boundingBox();
  if (!r || !b1 || !b2 || !b3 || !edgeBox) throw new Error('missing day line box');
  expect(Math.abs((b1.x - r.x) / r.width - 4 / 18)).toBeLessThan(0.005);
  expect(b1.width / r.width).toBeGreaterThanOrEqual(3 / 18 - 0.005);
  expect(new Set([Math.round(b1.y), Math.round(b2.y), Math.round(b3.y)]).size).toBe(3);
  expect(edgeBox.x + edgeBox.width).toBeLessThanOrEqual(r.x + r.width + 0.5);
  const boxes = await pills.evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    }),
  );
  expect(new Set(boxes.map((box) => Math.round(box.y))).size).toBeLessThanOrEqual(3);
  for (const [index, a] of boxes.entries())
    for (const b of boxes.slice(index + 1))
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
});

test('day line caps at 3 tracks, opens +2 popover, compacts past entries and labels other people', async ({
  page,
  pc,
}) => {
  await page.clock.setSystemTime(new Date(2026, 10, 15, 11, 0));
  await page.setViewportSize({ width: 3840, height: 2160 });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Visita mattina', day: '2026-11-15', start: '09:00' },
  });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Riunione mattina', day: '2026-11-15', start: '11:15', end: '13:00' },
  });
  await pc.post('/trpc/calendar.add', { data: { title: 'Chiamata veloce', day: '2026-11-15', start: '11:20' } });
  await pc.post('/trpc/calendar.add', { data: { title: 'Colloquio lungo', day: '2026-11-15', start: '11:25' } });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Visita', person: 'Persona A', day: '2026-11-15', start: '11:30' },
  });
  await pc.post('/trpc/calendar.add', { data: { title: 'Controllo posta', day: '2026-11-15', start: '11:35' } });
  await pc.post('/trpc/calendar.add', {
    data: { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-11-15', start: '14:00', end: '15:00' },
  });
  await page.goto('/desk');
  const ruler = page.locator('[data-day-ruler]');
  const pastPill = ruler.locator('[data-day-event][aria-label="09:00 Visita mattina"]');
  await expect(pastPill).toBeVisible();
  await expect(pastPill).toHaveText('09:00');
  await expect(pastPill).toHaveAttribute('title', '09:00 Visita mattina');
  await expect(pastPill).toHaveAttribute('data-past', '');
  await expect(ruler.locator('[data-day-event]').filter({ hasText: '14:00 Turno · Persona A' })).toBeVisible();
  const boxes = await ruler
    .locator('[data-day-event]')
    .evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().y)));
  expect(new Set(boxes).size).toBe(3);
  const more = ruler.getByRole('button', { name: '+2', exact: true });
  await expect(more).toBeVisible();
  await more.click();
  const dialog = page.getByRole('dialog', { name: 'Altri eventi di oggi' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('11:30')).toBeVisible();
  await expect(dialog.getByText('Visita')).toBeVisible();
  await expect(dialog.getByText('Persona A')).toBeVisible();
  await expect(dialog.getByText('11:35')).toBeVisible();
  await expect(dialog.getByText('Controllo posta')).toBeVisible();
});

test('the rail opens the month: events, a post-it, the chosen day and the months', async ({ page }) => {
  await page.goto('/desk');
  await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Calendario' }).click();
  const month = page.getByRole('region', { name: 'novembre 2026' });
  await expect(month).toBeVisible();
  // The post-it of the 16th and the dentist of today are chips on their days.
  await expect(month.locator('[data-day="2026-11-16"]').getByText('Riprendere step 55')).toBeVisible();
  const today = month.locator('[data-day="2026-11-15"]');
  if (process.env.HUB_EXAMPLE_MODULES === '1') {
    await expect(today.getByText('Senza orario esempio')).toBeVisible();
    await expect(today.getByLabel('Altri 2 il domenica 15 novembre')).toBeVisible();
  } else {
    await expect(today.getByText('16:30 Dentista')).toBeVisible();
  }
  // Today is chosen at first and the panel names it.
  const panel = page.getByRole('complementary', { name: 'domenica 15 novembre' });
  await expect(panel.getByText('16:30 · Evento')).toBeVisible();
  // A day with more events than fit shows its first ones and ends in "+N" (at 1920 a cell holds two rows: one chip and "+3").
  const busy = month.locator('[data-day="2026-11-19"]');
  await expect(busy.getByRole('button', { name: 'Modifica evento: Visita' })).toBeVisible();
  await expect(busy.getByLabel('Altri 3 il giovedì 19 novembre')).toBeVisible();
  // A click in the cell's corner: the middle may land on a chip, which opens the event.
  await month.getByRole('button', { name: 'giovedì 19 novembre' }).click({ position: { x: 20, y: 6 } });
  const chosen = page.getByRole('complementary', { name: 'giovedì 19 novembre' });
  await expect(chosen.getByText('Corso')).toBeVisible();
  await expect(chosen.getByText('Riunione')).toBeVisible();
  await page.getByRole('button', { name: 'Mese successivo' }).click();
  await expect(page.getByRole('region', { name: 'dicembre 2026' })).toBeVisible();
  await page.getByRole('button', { name: 'Oggi' }).click();
  await expect(page.getByRole('region', { name: 'novembre 2026' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'domenica 15 novembre' })).toBeVisible();
});

test('Nuovo evento takes an Italian day, saves with Invio; edit, Elimina and Annulla', async ({ page }) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  const title = card.getByRole('textbox', { name: 'Titolo' });
  await expect(title).toBeFocused();
  await title.fill('Fisioterapia');
  await card.getByRole('button', { name: /^Scegli un giorno/ }).click();
  await card.getByRole('textbox', { name: 'Oppure scrivi un giorno' }).fill('venerdì');
  await page.keyboard.press('Enter');
  await expect(card.getByRole('button', { name: /^Scegli un giorno: venerdì 20 novembre/ })).toBeVisible();
  await card.getByLabel('Dalle').fill('08:15');
  await card.getByLabel('Alle', { exact: true }).fill('09:00');
  await title.press('Enter');
  await expect(card).toHaveCount(0);
  const month = page.getByRole('region', { name: 'novembre 2026' });
  await expect(month.locator('[data-day="2026-11-20"]').getByText('08:15 Fisioterapia')).toBeVisible();
  // Saving selects the day it landed on.
  await expect(page.getByRole('complementary', { name: 'venerdì 20 novembre' })).toBeVisible();

  await month.getByRole('button', { name: 'Modifica evento: Fisioterapia' }).click();
  const edit = page.getByRole('dialog', { name: 'Fisioterapia' });
  await edit.getByRole('textbox', { name: 'Titolo' }).fill('Fisioterapia, studio');
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(month.getByText('08:15 Fisioterapia, studio')).toBeVisible();

  await month.getByRole('button', { name: 'Modifica evento: Fisioterapia, studio' }).click();
  await page.getByRole('dialog', { name: 'Fisioterapia, studio' }).getByRole('button', { name: 'Elimina' }).click();
  await expect(month.getByText('Fisioterapia, studio')).toHaveCount(0);
  await page.getByRole('button', { name: 'Annulla: Fisioterapia, studio' }).click();
  await expect(month.getByText('08:15 Fisioterapia, studio')).toBeVisible();
});

test('an end before the start is not saved', async ({ page }) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('textbox', { name: 'Titolo' }).fill('Prova');
  await card.getByLabel('Dalle').fill('10:00');
  await card.getByLabel('Alle', { exact: true }).fill('09:00');
  await expect(card.getByText("L'ora di fine deve essere dopo quella di inizio")).toBeVisible();
  await expect(card.getByRole('button', { name: 'Salva' })).toBeDisabled();
});

test('Oggi orders shifts among events, after all-day events', async ({ page, pc }) => {
  for (const data of [
    { title: 'Tutto il giorno', day: '2026-11-15' },
    { title: 'Visita', day: '2026-11-15', start: '08:00' },
    { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-11-15', start: '09:30', end: '17:00' },
  ])
    expect((await pc.post('/trpc/calendar.add', { data, headers: json })).ok()).toBe(true);
  await pc.post('/trpc/layout.save', {
    data: { zone: 'overview', items: [{ widget: 'today', size: 'full', x: 0, y: 0 }] },
    headers: json,
  });
  await page.goto('/desk');
  // Someone else's shift carries the person's name as its chip, not "Calendario".
  const lines = page
    .getByRole('list', { name: 'Righe di oggi' })
    .getByRole('link')
    .filter({ hasText: /Calendario|Persona A/ });
  await expect(lines).toHaveCount(4);
  await expect(lines).toContainText(['Tutto il giorno', '08:00 Visita', '09:30-17:00 Turno', '16:30 Dentista']);
});

test('Oggi shows a weekly shift except on a skipped occurrence', async ({ page, pc }) => {
  const response = await pc.post('/trpc/calendar.addSeries', {
    data: {
      title: 'Turno',
      kind: 'shift',
      person: 'Persona A',
      days: [{ weekday: 7, start: '09:30', end: '17:00' }],
      fromDay: '2026-11-15',
      untilDay: null,
    },
    headers: json,
  });
  expect(response.ok()).toBe(true);
  const { id } = (await response.json()).result.data;
  expect(
    (
      await pc.post('/trpc/calendar.editOccurrence', {
        data: { seriesId: id, day: '2026-11-22', fields: null },
        headers: json,
      })
    ).ok(),
  ).toBe(true);
  await pc.post('/trpc/layout.save', {
    data: { zone: 'overview', items: [{ widget: 'today', size: 'full', x: 0, y: 0 }] },
    headers: json,
  });
  await page.goto('/desk');
  await expect(page.getByRole('link', { name: /Persona A 09:30-17:00 Turno/ })).toBeVisible();
  await page.clock.setFixedTime(new Date(2026, 10, 22, 10));
  await page.reload();
  await expect(
    page.getByRole('list', { name: 'Righe di oggi' }).getByRole('link', { name: /Persona A.*Turno/ }),
  ).toHaveCount(0);
});

test('tomorrow with only a shift does not say there are no events', async ({ page, pc }) => {
  expect(
    (
      await pc.post('/trpc/calendar.add', {
        data: { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-11-16', start: '09:30', end: '17:00' },
        headers: json,
      })
    ).ok(),
  ).toBe(true);
  await pc.post('/trpc/layout.save', {
    data: { zone: 'overview', items: [{ widget: 'today', size: 'full', x: 0, y: 0 }] },
    headers: json,
  });
  await page.goto('/desk');
  const lines = page.getByRole('list', { name: 'Righe di domani' });
  await expect(lines.getByRole('link', { name: /Persona A 09:30-17:00 Turno/ })).toBeVisible();
  await expect(lines.getByText('Nessun evento tuo')).toHaveCount(0);
});

test('weekly shifts support editing a day, editing the series and removing one occurrence', async ({ page }) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('switch', { name: 'Turno' }).click();
  await card.getByRole('textbox', { name: 'Persona' }).fill('Persona A');
  await card.getByLabel('Dalle', { exact: true }).fill('09:00');
  await card.getByLabel('Alle', { exact: true }).fill('13:00');
  await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
  await card.getByRole('button', { name: 'Domenica', exact: true }).click();
  for (const name of ['Lunedì', 'Mercoledì', 'Venerdì']) await card.getByRole('button', { name, exact: true }).click();
  await card.getByLabel('Mercoledì, alle').fill('17:00');
  await card.getByLabel('Venerdì, dalle').fill('10:00');
  await pickDay(card, 'Dal', '2026-11-16');
  await card.getByRole('button', { name: 'Salva' }).click();
  await expect(card).toHaveCount(0);
  const month = page.getByRole('region', { name: 'novembre 2026' });
  for (const day of ['16', '18', '20'])
    await expect(month.locator(`[data-day="2026-11-${day}"]`).getByText('Persona A')).toHaveCount(0);
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
  const monday = page.getByRole('region', { name: 'lunedì 16 novembre' });
  const wednesday = page.getByRole('region', { name: 'mercoledì 18 novembre' });
  const friday = page.getByRole('region', { name: 'venerdì 20 novembre' });
  await expect(monday.getByText('Turno 9-13')).toBeVisible();
  await expect(wednesday.getByText('Turno 9-17')).toBeVisible();
  await expect(friday.getByText('Turno 10-13')).toBeVisible();
  await monday.getByRole('button', { name: /Persona A/ }).click();
  const edit = page.getByRole('dialog', { name: 'Turno' });
  await expect(edit.getByRole('button', { name: 'Salva' })).toBeDisabled();
  await edit.getByRole('button', { name: 'Solo questo giorno' }).click();
  await edit.getByRole('textbox', { name: 'Persona' }).fill('Persona B');
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(monday.getByText('Persona B', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
  await expect(
    page.getByRole('region', { name: 'lunedì 23 novembre' }).getByText('Persona A', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('region', { name: 'lunedì 23 novembre' })
    .getByRole('button', { name: /Persona A/ })
    .click();
  await edit.getByRole('button', { name: 'Tutta la serie' }).click();
  await edit.getByRole('textbox', { name: 'Persona' }).fill('Persona C');
  await edit.getByRole('button', { name: 'Salva' }).click();
  await expect(
    page.getByRole('region', { name: 'lunedì 23 novembre' }).getByText('Persona C', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Settimana precedente' }).click();
  await expect(monday.getByText('Persona B', { exact: true })).toBeVisible();
  await expect(wednesday.getByText('Persona C', { exact: true })).toBeVisible();
  await wednesday.getByRole('button', { name: /Persona C/ }).click();
  await edit.getByRole('button', { name: 'Solo questo giorno' }).click();
  await edit.getByRole('button', { name: 'Elimina' }).click();
  await expect(wednesday.getByText('Persona C', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
  await expect(
    page.getByRole('region', { name: 'mercoledì 25 novembre' }).getByText('Persona C', { exact: true }),
  ).toBeVisible();
});

for (const theme of ['Scuro', 'Chiaro']) {
  test(`the phone day strip keeps today marked and the chosen day readable (${theme})`, async ({ page }) => {
    await page.goto('/desk/settings/appearance');
    await chooseTheme(page, theme);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/desk/calendar?day=2026-11-15');
    const today = page.getByRole('button', { name: 'domenica 15 novembre' });
    const other = page.getByRole('button', { name: 'martedì 10 novembre' });
    const plain = page.getByRole('button', { name: 'mercoledì 11 novembre' });
    const letter = (day: typeof today) => day.locator('span').nth(0);
    const number = (day: typeof today) => day.locator('span').nth(1);
    const clear = 'rgba(0, 0, 0, 0)';
    const readable = async (day: typeof today) => {
      await expect.poll(() => contrastRatio(number(day))).toBeGreaterThanOrEqual(4.5);
      await expect.poll(() => contrastRatio(letter(day))).toBeGreaterThanOrEqual(4.5);
    };

    // Today chosen: both signs.
    await expect(today).toHaveAttribute('aria-pressed', 'true');
    await expect(today).not.toHaveCSS('background-color', clear);
    await expect(number(today)).not.toHaveCSS('background-color', clear);
    await readable(today);

    await other.click();
    await expect(other).toHaveAttribute('aria-pressed', 'true');
    await expect(number(today)).not.toHaveCSS('background-color', clear);
    await expect(today).toHaveCSS('background-color', clear);
    await expect(number(plain)).toHaveCSS('background-color', clear);
    await expect(other).not.toHaveCSS('background-color', clear);
    await readable(other);
    await readable(today);
  });
}

test('a new event keeps what was typed until saved, and a tapped day wins over the drafted one', async ({ page }) => {
  await page.goto('/desk/calendar');
  const month = page.getByRole('region', { name: 'novembre 2026' });
  const open = () => page.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = page.getByRole('dialog', { name: 'Nuovo evento' });
  const title = card.getByRole('textbox', { name: 'Titolo' });
  const day = card.getByRole('button', { name: /^Scegli un giorno/ });

  await open();
  await title.fill('Fisioterapia');
  await card.getByLabel('Dalle').fill('08:15');
  await pickDay(card, 'Scegli un giorno', '2026-11-20');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  await page.getByRole('link', { name: 'Sistema' }).click();
  await page.getByRole('link', { name: 'Calendario' }).click();
  await open();
  await expect(title).toHaveValue('Fisioterapia');
  await expect(card.getByLabel('Dalle')).toHaveValue('08:15');
  await expect(day).toHaveAccessibleName(/venerdì 20 novembre/);
  await page.keyboard.press('Escape');

  await month.locator('[data-day="2026-11-18"]').click();
  await open();
  await expect(title).toHaveValue('Fisioterapia');
  await expect(day).toHaveAccessibleName(/mercoledì 18 novembre/);
  await title.press('Enter');
  await expect(card).toHaveCount(0);
  await open();
  await expect(title).toHaveValue('');
  await expect(card.getByLabel('Dalle')).toHaveValue('');

  // Emptying the title gives the new event up.
  await card.getByLabel('Dalle').fill('10:00');
  await title.fill('Da lasciare');
  await title.fill('');
  await page.keyboard.press('Escape');
  await open();
  await expect(card.getByLabel('Dalle')).toHaveValue('');
});

test('an edited event keeps its own draft until saved, and Elimina drops it', async ({ page }) => {
  await page.goto('/desk/calendar');
  const month = page.getByRole('region', { name: 'novembre 2026' });
  const dentist = () => month.getByRole('button', { name: 'Modifica evento: Dentista' }).click();
  const card = page.getByRole('dialog', { name: 'Dentista' });
  const title = card.getByRole('textbox', { name: 'Titolo' });

  await dentist();
  await title.fill('Dentista, controllo');
  await page.keyboard.press('Escape');
  await month.getByRole('button', { name: 'Modifica evento: Cena da Marco' }).click();
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Titolo' })).toHaveValue('Cena da Marco');
  await page.keyboard.press('Escape');
  await dentist();
  await expect(title).toHaveValue('Dentista, controllo');

  await card.getByRole('button', { name: 'Elimina' }).click();
  await page.getByRole('button', { name: 'Annulla: Dentista' }).click();
  await dentist();
  await expect(title).toHaveValue('Dentista');
});

test('an open draft does not put back a field changed elsewhere meanwhile', async ({ page, pc }) => {
  await page.goto('/desk/calendar');
  const month = page.getByRole('region', { name: 'novembre 2026' });
  await month.getByRole('button', { name: 'Modifica evento: Dentista' }).click();
  const card = page.getByRole('dialog');
  await card.getByRole('textbox', { name: 'Titolo' }).fill('Dentista, mio testo');
  await card.getByLabel('Dalle').fill('17:00');
  await page.keyboard.press('Escape');

  const range = { from: '2026-11-15', to: '2026-11-15' };
  const input = encodeURIComponent(JSON.stringify(range));
  const [event] = (await (await pc.get(`/trpc/calendar.range?input=${input}`)).json()).result.data;
  await pc.post('/trpc/calendar.update', {
    data: { id: event.id, title: 'Dentista nuovo', day: event.day },
    headers: json,
  });
  // Saving another event refreshes the month without dropping the drafts.
  await month.getByRole('button', { name: 'Modifica evento: Cena da Marco' }).click();
  await card.getByRole('button', { name: 'Salva' }).click();
  await month.getByRole('button', { name: 'Modifica evento: Dentista nuovo' }).click();
  await expect(card.getByRole('textbox', { name: 'Titolo' })).toHaveValue('Dentista nuovo');
  await expect(card.getByLabel('Dalle')).toHaveValue('17:00');
});

test('on the phone an all-day row has no time and the month button is a full target', async ({ page, pc }) => {
  await pc.post('/trpc/calendar.add', { data: { title: 'Fiera', day: '2026-11-15' }, headers: json });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/desk/calendar');
  const row = page.getByRole('button', { name: /Fiera/ });
  await expect(row).toContainText('tutto il giorno');
  await expect(row.locator(':scope > span').first()).toHaveText('');

  const month = page.getByRole('button', { name: 'Novembre 2026' });
  const box = await month.boundingBox();
  if (!box) throw new Error('missing month button');
  expect(box.height).toBeLessThan(24);
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const hits = await month.evaluate(
    (button, at) => [-21, 21].map((dy) => button.contains(document.elementFromPoint(at.x, at.y + dy))),
    centre,
  );
  expect(hits).toEqual([true, true]);
});

test('a full day of the month keeps what has a time in sight before a post-it', async ({ page, pc }) => {
  const day = '2026-11-26';
  const json = { 'content-type': 'application/json' };
  await pc.post('/trpc/notes.add', { data: { text: 'Post-it senza orario', forDay: day }, headers: json });
  for (const start of ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00'])
    await pc.post('/trpc/calendar.add', { data: { title: 'Impegno di prova', day, start }, headers: json });
  await page.goto('/desk/calendar');
  const cell = page.getByRole('region', { name: 'novembre 2026' }).locator(`[data-day="${day}"]`);
  await expect(cell.getByText('09:00 Impegno di prova')).toBeVisible();
  await expect(cell.getByLabel(/^Altri \d+ il giovedì 26 novembre/)).toBeVisible();
  await expect(cell.getByText('Post-it senza orario')).toHaveCount(0);
});

test('the small month of Settimana follows the week shown', async ({ page }) => {
  await page.goto('/desk/calendar');
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  const picker = page.locator('aside section').first();
  await expect(picker.getByText('novembre 2026')).toBeVisible();
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Settimana successiva' }).click();
  await expect(picker.getByText('dicembre 2026')).toBeVisible();
  await expect(picker.locator('button[aria-pressed="true"]')).toHaveCount(7);
  await page.getByRole('button', { name: 'Oggi', exact: true }).click();
  await expect(picker.getByText('novembre 2026')).toBeVisible();
});
