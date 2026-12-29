import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { clean } from './calendar-data.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
// Monday 16 November 2026, 09:00: week is 16 to 22 November, next week is 23 to 29 November.
const NOW = new Date(2026, 10, 16, 9, 0);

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

async function addEvent(
  pc: APIRequestContext,
  data: { title: string; day: string; start?: string; end?: string; place?: string; with?: string[] },
) {
  const res = await pc.post('/trpc/calendar.add', { data, headers: json });
  return createdId(res);
}

async function addWeeklySeries(
  pc: APIRequestContext,
  data: { title: string; weekday: number; fromDay: string; start: string; end: string },
) {
  const res = await pc.post('/trpc/calendar.addSeries', {
    data: {
      title: data.title,
      kind: 'event',
      person: null,
      days: [{ weekday: data.weekday, start: data.start, end: data.end }],
      fromDay: data.fromDay,
      untilDay: null,
    },
    headers: json,
  });
  return createdId(res);
}

async function openWeek(page: Page) {
  await page.goto('/desk/calendar');
  await page.getByRole('toolbar', { name: 'Vista' }).getByRole('button', { name: 'Settimana' }).click();
  await expect(page.getByRole('region', { name: '16 - 22 novembre' })).toBeVisible();
}

function dayColumn(page: Page, day: string): Locator {
  return page.locator(`section[data-day="${day}"]`);
}

async function centerOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Element has no bounding box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test.use({ viewport: { width: 1920, height: 1080 } });

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: NOW });
});
test.afterEach(async ({ pc }) => clean(pc));

test('a short click opens the event dialog instead of starting a drag', async ({ page, pc }) => {
  await addEvent(pc, { title: 'Visita dentista', day: '2026-11-18', start: '11:00' });
  await openWeek(page);
  const card = dayColumn(page, '2026-11-18').getByRole('button', { name: /Visita dentista/ });
  const start = await centerOf(card);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 3, start.y + 2);
  await page.mouse.up();
  await expect(page.getByRole('dialog', { name: 'Visita dentista' })).toBeVisible();
});

test('dragging highlights the target day with the time placeholder, Escape cancels with no write', async ({
  page,
  pc,
}) => {
  await addEvent(pc, { title: 'Visita dentista', day: '2026-11-18', start: '11:00', end: '12:00' });
  await openWeek(page);

  let wrote = false;
  await page.route('**/trpc/calendar.update*', async (route) => {
    wrote = true;
    await route.continue();
  });

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const card = wed.getByRole('button', { name: /Visita dentista/ });
  const from = await centerOf(card);
  const to = await centerOf(thu);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y + 4, { steps: 3 });
  await expect(card).toHaveCSS('border-top-style', 'dashed');
  await expect(card).toHaveCSS('opacity', '0.4');

  await page.mouse.move(to.x, to.y, { steps: 6 });
  await expect(thu).toHaveCSS('outline-style', 'solid');
  await expect(thu.getByTestId('calendar-drop-placeholder')).toContainText('11:00');

  await page.keyboard.press('Escape');
  await page.mouse.up();

  await expect(card).toHaveCSS('opacity', '1');
  await expect(thu).toHaveCSS('outline-style', 'none');
  await expect(thu.getByTestId('calendar-drop-placeholder')).toHaveCount(0);
  await expect(wed.getByRole('button', { name: /Visita dentista/ })).toBeVisible();
  expect(wrote).toBe(false);
});

test('moving an event preserves time, place and people, and Annulla restores it', async ({ page, pc }) => {
  await addEvent(pc, {
    title: 'Pranzo di progetto',
    day: '2026-11-18',
    start: '12:30',
    end: '14:00',
    place: 'Via delle Vigne 14',
    with: ['Tullio', 'Lidia'],
  });
  await openWeek(page);

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const card = wed.getByRole('button', { name: /Pranzo di progetto/ });
  const from = await centerOf(card);
  const to = await centerOf(thu);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();

  const moved = thu.getByRole('button', { name: /Pranzo di progetto/ });
  await expect(moved).toBeVisible();
  await expect(moved).toContainText('12:30');
  await expect(moved).toContainText('Via delle Vigne 14');
  await expect(moved).toContainText('Tullio');
  await expect(moved).toContainText('Lidia');
  await expect(wed.getByRole('button', { name: /Pranzo di progetto/ })).toHaveCount(0);

  const undo = page.getByRole('button', { name: 'Annulla: Pranzo di progetto' });
  await expect(undo).toBeVisible();
  await undo.click();

  const back = wed.getByRole('button', { name: /Pranzo di progetto/ });
  await expect(back).toBeVisible();
  await expect(back).toContainText('12:30');
  await expect(back).toContainText('Via delle Vigne 14');
  await expect(back).toContainText('Tullio');
  await expect(back).toContainText('Lidia');
  await expect(thu.getByRole('button', { name: /Pranzo di progetto/ })).toHaveCount(0);
});

test('moving a repeating event moves one occurrence only and Annulla restores both virtual and edited occurrences', async ({
  page,
  pc,
}) => {
  await addWeeklySeries(pc, {
    title: 'Corso di ceramica',
    weekday: 3, // Wednesday
    fromDay: '2026-11-18',
    start: '18:00',
    end: '19:30',
  });
  await openWeek(page);

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const fri = dayColumn(page, '2026-11-20');

  // Move virtual occurrence from Wednesday to Thursday.
  const fromWed = await centerOf(wed.getByRole('button', { name: /Corso di ceramica/ }));
  const toThu = await centerOf(thu);
  await page.mouse.move(fromWed.x, fromWed.y);
  await page.mouse.down();
  await page.mouse.move(toThu.x, toThu.y, { steps: 6 });
  await page.mouse.up();

  await expect(thu.getByRole('button', { name: /Corso di ceramica/ })).toBeVisible();
  await expect(wed.getByRole('button', { name: /Corso di ceramica/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Annulla: Corso di ceramica' }).click();
  await expect(wed.getByRole('button', { name: /Corso di ceramica/ })).toBeVisible();
  await expect(thu.getByRole('button', { name: /Corso di ceramica/ })).toHaveCount(0);

  // Move Wednesday -> Thursday, then drag the edited exception Thursday -> Friday, and undo back to Thursday.
  await page.mouse.move(fromWed.x, fromWed.y);
  await page.mouse.down();
  await page.mouse.move(toThu.x, toThu.y, { steps: 6 });
  await page.mouse.up();
  await expect(thu.getByRole('button', { name: /Corso di ceramica/ })).toBeVisible();

  // Participants of an occurrence that already has its own row must survive the next move.
  const input = encodeURIComponent(JSON.stringify({ from: '2026-11-19', to: '2026-11-19' }));
  const range = await (await pc.get(`/trpc/calendar.range?input=${input}`)).text();
  const edited = /"id":"([^"]+)","title":"Corso di ceramica"/.exec(range)?.[1];
  if (!edited) throw new Error('edited occurrence not found');
  expect(
    (await pc.post('/trpc/calendar.setWith', { data: { id: edited, people: ['Tullio'] }, headers: json })).ok(),
  ).toBe(true);
  await page.reload();
  await expect(thu.getByRole('button', { name: /Corso di ceramica/ })).toContainText('Tullio');

  const fromThu = await centerOf(thu.getByRole('button', { name: /Corso di ceramica/ }));
  const toFri = await centerOf(fri);
  await page.mouse.move(fromThu.x, fromThu.y);
  await page.mouse.down();
  await page.mouse.move(toFri.x, toFri.y, { steps: 6 });
  await page.mouse.up();

  await expect(fri.getByRole('button', { name: /Corso di ceramica/ })).toContainText('Tullio');
  await page.getByRole('button', { name: 'Annulla: Corso di ceramica' }).click();
  await expect(thu.getByRole('button', { name: /Corso di ceramica/ })).toBeVisible();
  await expect(fri.getByRole('button', { name: /Corso di ceramica/ })).toHaveCount(0);

  // Next week's Wednesday occurrence is untouched.
  await page.getByRole('button', { name: 'Settimana successiva' }).click();
  await expect(dayColumn(page, '2026-11-25').getByRole('button', { name: /Corso di ceramica/ })).toBeVisible();
});

test('non-own entries do not lift and keep their normal pointer', async ({ page, pc }) => {
  await pc.post('/trpc/notes.add', { data: { text: 'Controllare documenti', forDay: '2026-11-18' }, headers: json });
  await openWeek(page);
  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const noteCard = wed.getByText('Controllare documenti');
  await expect(noteCard).toBeVisible();
  await expect(noteCard).toHaveCSS('cursor', 'auto');

  const from = await centerOf(noteCard);
  const to = await centerOf(thu);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await expect(thu).toHaveCSS('outline-style', 'none');
  await expect(thu.getByTestId('calendar-drop-placeholder')).toHaveCount(0);
  await page.mouse.up();
});

test('a refused write restores the card and shows an error toast', async ({ page, pc }) => {
  await addEvent(pc, { title: 'Colloquio tecnico', day: '2026-11-18', start: '10:00' });
  await openWeek(page);

  await page.route('**/trpc/calendar.update*', async (route) => {
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { message: 'Salvataggio rifiutato', code: -32600, data: { code: 'BAD_REQUEST', httpStatus: 400 } },
      }),
    });
  });

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const from = await centerOf(wed.getByRole('button', { name: /Colloquio tecnico/ }));
  const to = await centerOf(thu);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();

  await expect(page.getByText('Salvataggio rifiutato')).toBeVisible();
  await expect(wed.getByRole('button', { name: /Colloquio tecnico/ })).toBeVisible();
  await expect(thu.getByRole('button', { name: /Colloquio tecnico/ })).toHaveCount(0);
});

test('a live update during drag does not break the move', async ({ page, pc }) => {
  await addEvent(pc, { title: 'Riunione mattina', day: '2026-11-18', start: '09:30' });
  await openWeek(page);

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const from = await centerOf(wed.getByRole('button', { name: /Riunione mattina/ }));
  const to = await centerOf(thu);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await expect(thu.getByTestId('calendar-drop-placeholder')).toBeVisible();

  await addEvent(pc, { title: 'Avviso improvviso', day: '2026-11-17', start: '15:00' });
  await expect(dayColumn(page, '2026-11-17').getByRole('button', { name: /Avviso improvviso/ })).toBeVisible();

  await page.mouse.up();
  await expect(thu.getByRole('button', { name: /Riunione mattina/ })).toBeVisible();
});

test('pointercancel, scroll and release outside the week all cancel without writing', async ({ page, pc }) => {
  await addEvent(pc, { title: 'Telefonata cliente', day: '2026-11-18', start: '14:00' });
  await openWeek(page);

  let wrote = false;
  await page.route('**/trpc/calendar.update*', async (route) => {
    wrote = true;
    await route.continue();
  });

  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const card = wed.getByRole('button', { name: /Telefonata cliente/ });
  const from = await centerOf(card);
  const to = await centerOf(thu);

  // 1. pointercancel
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await expect(thu.getByTestId('calendar-drop-placeholder')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })));
  await page.mouse.up();
  await expect(thu.getByTestId('calendar-drop-placeholder')).toHaveCount(0);

  // 2. scroll inside a day column
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await expect(thu.getByTestId('calendar-drop-placeholder')).toBeVisible();
  await page.evaluate(() => {
    const col = document.querySelector('section[data-day="2026-11-18"]');
    if (col) col.dispatchEvent(new Event('scroll', { bubbles: false }));
  });
  await page.mouse.up();
  await expect(thu.getByTestId('calendar-drop-placeholder')).toHaveCount(0);

  // 3. release outside the week
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(10, 10, { steps: 5 });
  await page.mouse.up();

  await expect(wed.getByRole('button', { name: /Telefonata cliente/ })).toBeVisible();
  expect(wrote).toBe(false);
});

test('settle animation uses 280 ms under normal motion and skips travel under reduced motion', async ({ page, pc }) => {
  await addEvent(pc, { title: 'Analisi dati', day: '2026-11-18', start: '16:00' });

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openWeek(page);
  const wed = dayColumn(page, '2026-11-18');
  const thu = dayColumn(page, '2026-11-19');
  const from = await centerOf(wed.getByRole('button', { name: /Analisi dati/ }));
  const to = await centerOf(thu);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();

  const settle = page.getByTestId('calendar-drag-settle');
  await expect(settle).toHaveCSS('transition-duration', '0.28s');
  await expect(thu.getByRole('button', { name: /Analisi dati/ })).toBeVisible();
  await expect(settle).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fri = dayColumn(page, '2026-11-20');
  const fromThu = await centerOf(thu.getByRole('button', { name: /Analisi dati/ }));
  const toFri = await centerOf(fri);
  await page.mouse.move(fromThu.x, fromThu.y);
  await page.mouse.down();
  await page.mouse.move(toFri.x, toFri.y, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByTestId('calendar-drag-settle')).toHaveCount(0);
  await expect(fri.getByRole('button', { name: /Analisi dati/ })).toBeVisible();
});
