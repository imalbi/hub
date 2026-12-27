import { clean, seed } from './calendar-data.ts';
import { expect, test, type Page } from './fixtures.ts';

const json = { 'content-type': 'application/json' };
const NOW = new Date(2026, 10, 15, 10, 0);

/** Counts the calls to `calendar.range` this page makes from now on. */
function rangeReads(page: Page) {
  let reads = 0;
  page.on('request', (request) => {
    if (request.url().includes('calendar.range')) reads++;
  });
  return () => reads;
}

/** Resolves when the server's first, empty message arrives: from then on the page hears every change. */
function listensForChanges(page: Page) {
  return new Promise<void>((resolve) => {
    // Vite's own socket opens first; only Hub's carries the subscription.
    page.on('websocket', (socket) => {
      let id: number | undefined;
      socket.on('framesent', ({ payload }) => {
        const sent: unknown = /^[[{]/.test(String(payload)) ? JSON.parse(String(payload)) : [];
        const messages: unknown[] = [sent].flat();
        for (const message of messages) {
          if (!JSON.stringify(message).includes('changes.onData')) continue;
          if (typeof message === 'object' && message && 'id' in message && typeof message.id === 'number')
            id = message.id;
        }
      });
      socket.on('framereceived', ({ payload }) => {
        if (String(payload).startsWith(`{"id":${id},`) && String(payload).includes('"data":[]')) resolve();
      });
    });
  });
}

async function openCalendar(page: Page) {
  await page.clock.install({ time: NOW });
  const listening = listensForChanges(page);
  // The text alone may come from the copy a first page left on the device, before this page's own read.
  const read = page.waitForResponse((response) => response.url().includes('calendar.range'));
  await page.goto('/desk/calendar');
  await listening;
  await read;
  await expect(page.getByRole('region', { name: 'novembre 2026' })).toContainText('16:30 Dentista');
}

test.beforeEach(async ({ pc }) => seed(pc));
test.afterEach(async ({ pc }) => clean(pc));

test('an event added on one page appears on another left open, which reads it once', async ({ page, context }) => {
  const other = await context.newPage();
  await openCalendar(page);
  await openCalendar(other);
  const month = page.getByRole('region', { name: 'novembre 2026' });
  const [here, there] = [rangeReads(page), rangeReads(other)];

  await other.getByRole('button', { name: 'Nuovo evento' }).click();
  const card = other.getByRole('dialog', { name: 'Nuovo evento' });
  await card.getByRole('textbox', { name: 'Titolo' }).fill('Prova del coro');
  await card.getByRole('textbox', { name: 'Titolo' }).press('Enter');
  await expect(card).toHaveCount(0);

  await expect(month.locator('[data-day="2026-11-15"]').getByText('Prova del coro')).toBeVisible();
  // Past the server's joining window: a second read by either page would have started by now.
  await other.waitForTimeout(1000);
  expect([here(), there()]).toEqual([1, 1]);
});

test('a dialog with unsaved text keeps it while the page behind follows', async ({ page, pc }) => {
  await openCalendar(page);
  const month = page.getByRole('region', { name: 'novembre 2026' });
  await month.getByRole('button', { name: 'Modifica evento: Dentista' }).click();
  const title = page.getByRole('dialog', { name: 'Dentista' }).getByRole('textbox', { name: 'Titolo' });
  await title.fill('Dentista, porta le lastre');

  const range = { from: '2026-11-15', to: '2026-11-15', who: 'all' };
  const found = await pc.get(`/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify(range))}`);
  const [event]: Array<{ id: string }> = (await found.json()).result.data;
  await pc.post('/trpc/calendar.update', {
    data: { id: event?.id, title: 'Dentista', day: '2026-11-15', start: '17:00' },
    headers: json,
  });
  await pc.post('/trpc/calendar.add', { data: { title: 'Ritiro pacco', day: '2026-11-18' }, headers: json });

  await expect(month.locator('[data-day="2026-11-18"]')).toContainText('Ritiro pacco');
  await expect(month).toContainText('17:00 Dentista');
  await expect(title).toHaveValue('Dentista, porta le lastre');
});

test('after the connection comes back the open calendar is read once', async ({ page }) => {
  await openCalendar(page);
  const reads = rangeReads(page);
  // What coming back to the page does: `lib/trpc.ts` drops the socket and the client subscribes again.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(reads).toBe(1);
  await page.waitForTimeout(1000);
  expect(reads()).toBe(1);
});
